/**
 * Shared-window usage for pool accounts, measured outside this process and relayed to it.
 *
 * Routing holds an account whose reading is spent, so no request of this process reaches it and
 * its reading cannot change before the window resets. Upstream can restore the account earlier
 * (a reset grant spent elsewhere, a limit reset), and a setup token admits no usage probe. A
 * reader that still sends that account's own requests is then the only source of a newer reading.
 *
 * The Fable window is accepted too, and recorded exactly as a refused request's headers record it:
 * without it the pool learns a seat's Fable is spent only by sending to it, so one Fable turn walked
 * fifteen spent seats in three minutes (2026-12-08) while cswap already read every one at 100%.
 */
import { captureConfigGeneration } from "../../lib/state-store-sweeper";
import { anthropicModelQuotaFor } from "../../oauth/anthropic-model-quota";
import { anthropicRoutingFor, type AnthropicQuotaWindow } from "../../oauth/anthropic-routing";
import { getAccountSet } from "../../oauth/store";
import type { AnthropicInstanceId } from "../anthropic-instance-id";
import type { ProviderQuota, ProviderQuotaResetGrant, ProviderQuotaWindow } from "../quota-types";
import { parseAnthropicCedarEmberPayload } from "./anthropic-cedar-ember-parse";
import {
  getCachedProviderAccountQuota,
  recordAnthropicAccountQuotaObservation,
  recordAnthropicAccountResetGrantObservation,
  recordAnthropicFamilyQuotaObservation,
} from "./account-cache";

/**
 * `recorded`: the reading replaced the stored one. `stale`: the stored reading is as new or newer.
 * `unknown_account`: no single account holds that email. `invalid`: the entry is malformed, dated
 * in the future, or names a reset outside the window that follows the reading.
 */
export type AnthropicQuotaObservationStatus = "recorded" | "stale" | "unknown_account" | "invalid";

const HOUR_MS = 3_600_000;
const SHARED_WINDOWS = [
  { window: "five-hour", percent: "fiveHourPercent", resetAt: "fiveHourResetAt", spanMs: 5 * HOUR_MS },
  { window: "weekly", percent: "weeklyPercent", resetAt: "weeklyResetAt", spanMs: 7 * 24 * HOUR_MS },
] as const satisfies readonly { window: AnthropicQuotaWindow; percent: keyof ProviderQuota; resetAt: keyof ProviderQuota; spanMs: number }[];

type FableWindow = ProviderQuotaWindow & { observedAt: number };
type ParsedObservation = {
  email: string;
  quota: ProviderQuota;
  open: Set<AnthropicQuotaWindow>;
  spent: Map<AnthropicQuotaWindow, number>;
  fable?: FableWindow;
  resetGrant?: ProviderQuotaResetGrant;
};

function parseObservation(raw: unknown, now: number): ParsedObservation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  const email = typeof entry.email === "string" ? entry.email.trim().toLowerCase() : "";
  const observedAt = entry.observedAt;
  if (!email || typeof observedAt !== "number" || !Number.isFinite(observedAt) || observedAt <= 0 || observedAt > now) return null;
  const quota: ProviderQuota = { updatedAt: observedAt };
  const open = new Set<AnthropicQuotaWindow>();
  const spent = new Map<AnthropicQuotaWindow, number>();
  for (const shared of SHARED_WINDOWS) {
    const percent = entry[shared.percent];
    const resetAt = entry[shared.resetAt];
    if (percent === undefined && resetAt === undefined) continue;
    // A percent whose reset is missing, or lies past the window's own length, would outlive its window.
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100
      || typeof resetAt !== "number" || !(resetAt > observedAt && resetAt <= observedAt + shared.spanMs)) return null;
    quota[shared.percent] = percent;
    quota[shared.resetAt] = resetAt;
    if (percent < 100) open.add(shared.window);
    else spent.set(shared.window, resetAt);
  }
  let fable: FableWindow | undefined;
  const fablePercent = entry.fablePercent;
  const fableResetAt = entry.fableResetAt;
  if (fablePercent !== undefined || fableResetAt !== undefined) {
    if (typeof fablePercent !== "number" || !Number.isFinite(fablePercent) || fablePercent < 0 || fablePercent > 100
      || typeof fableResetAt !== "number" || !(fableResetAt > observedAt && fableResetAt <= observedAt + 7 * 24 * HOUR_MS)) return null;
    // A spent window holds the seat for Fable as a 429's `7d_oi` rejection does; an open one lifts that hold.
    fable = { label: "Fable", scope: "model", percent: fablePercent, observedAt,
      resetAt: fableResetAt, ...(fablePercent >= 100 ? { rejected: true as const } : {}) };
  }
  let resetGrant: ProviderQuotaResetGrant | undefined;
  const rawResetGrant = entry.resetGrant ?? entry.cedarEmber ?? entry.cedar_ember ?? entry.unusedLimitResetStatusCache;
  if (rawResetGrant !== undefined) {
    const parsedGrant = parseAnthropicCedarEmberPayload({ unusedLimitResetStatusCache: rawResetGrant }, observedAt, "relay");
    if (!parsedGrant) return null;
    resetGrant = parsedGrant;
  }
  return quota.weeklyPercent === undefined && quota.fiveHourPercent === undefined && resetGrant === undefined
    ? null
    : { email, quota, open, spent, ...(fable ? { fable } : {}), ...(resetGrant ? { resetGrant } : {}) };
}

/** Looks up the one account of a pool instance that holds an email; undefined when none or several do. */
export function anthropicAccountByEmail(instance: AnthropicInstanceId): (email: string) => string | undefined {
  const accounts = getAccountSet(instance)?.accounts ?? [];
  return email => {
    const wanted = email.trim().toLowerCase();
    const holders = accounts.filter(account => account.credential.email?.trim().toLowerCase() === wanted);
    return wanted && holders.length === 1 ? holders[0]!.id : undefined;
  };
}

/**
 * Record each relayed reading on the pool account that holds its email and lift a quota cooldown
 * the reading disproves (`clearAnthropicAccountCooldownForReading`).
 */
export function recordAnthropicQuotaObservations(
  instance: AnthropicInstanceId,
  observations: readonly unknown[],
  now = Date.now(),
): AnthropicQuotaObservationStatus[] {
  const writerGeneration = captureConfigGeneration();
  const accountByEmail = anthropicAccountByEmail(instance);
  return observations.map(raw => {
    const parsed = parseObservation(raw, now);
    if (!parsed) return "invalid";
    const accountId = accountByEmail(parsed.email);
    if (accountId === undefined) return "unknown_account";
    const hasShared = parsed.quota.weeklyPercent !== undefined || parsed.quota.fiveHourPercent !== undefined;
    const shared = hasShared && recordAnthropicAccountQuotaObservation(instance, accountId, parsed.quota, writerGeneration);
    // The family window has its own clock: an account serving other models keeps advancing the shared row.
    const family = parsed.fable !== undefined && recordAnthropicFamilyQuotaObservation(instance, accountId, parsed.fable, writerGeneration);
    if (family) anthropicModelQuotaFor(instance).observeAnthropicFamilyQuota(accountId, [parsed.fable!], parsed.fable!.observedAt);
    const resetGrant = parsed.resetGrant !== undefined
      && recordAnthropicAccountResetGrantObservation(instance, accountId, parsed.resetGrant, writerGeneration);
    if (shared) anthropicRoutingFor(instance).clearAnthropicAccountCooldownForReading(accountId, parsed.quota.updatedAt, parsed.open);
    if (parsed.spent.size > 0 && (shared || (getCachedProviderAccountQuota(instance, accountId)?.updatedAt ?? 0) <= parsed.quota.updatedAt)) {
      anthropicRoutingFor(instance).recordAnthropicRelayedQuotaHold(accountId, parsed.quota.updatedAt, parsed.spent, now);
    }
    return shared || family || resetGrant ? "recorded" : "stale";
  });
}
