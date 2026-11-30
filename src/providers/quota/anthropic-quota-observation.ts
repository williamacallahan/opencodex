/**
 * Shared-window usage for pool accounts, measured outside this process and relayed to it.
 *
 * Routing holds an account whose reading is spent, so no request of this process reaches it and
 * its reading cannot change before the window resets. Upstream can restore the account earlier
 * (a reset grant spent elsewhere, a limit reset), and a setup token admits no usage probe. A
 * reader that still sends that account's own requests is then the only source of a newer reading.
 *
 * Only the shared five-hour and weekly windows are accepted. A model family's window keeps its
 * own request-driven revalidation.
 */
import { captureConfigGeneration } from "../../lib/state-store-sweeper";
import { anthropicRoutingFor, type AnthropicQuotaWindow } from "../../oauth/anthropic-routing";
import { getAccountSet } from "../../oauth/store";
import type { AnthropicInstanceId } from "../anthropic-instance-id";
import type { ProviderQuota } from "../quota-types";
import { recordAnthropicAccountQuotaObservation } from "./account-cache";

/**
 * `recorded`: the reading replaced the stored one. `stale`: the stored reading is as new or newer.
 * `unknown_account`: no single account holds that email. `invalid`: the entry is malformed, dated
 * in the future, or names a window that had already reset when it was read.
 */
export type AnthropicQuotaObservationStatus = "recorded" | "stale" | "unknown_account" | "invalid";

const SHARED_WINDOWS = [
  { window: "five-hour", percent: "fiveHourPercent", resetAt: "fiveHourResetAt" },
  { window: "weekly", percent: "weeklyPercent", resetAt: "weeklyResetAt" },
] as const satisfies readonly { window: AnthropicQuotaWindow; percent: keyof ProviderQuota; resetAt: keyof ProviderQuota }[];

type ParsedObservation = { email: string; quota: ProviderQuota; open: Set<AnthropicQuotaWindow> };

function parseObservation(raw: unknown, now: number): ParsedObservation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  const email = typeof entry.email === "string" ? entry.email.trim().toLowerCase() : "";
  const observedAt = entry.observedAt;
  if (!email || typeof observedAt !== "number" || !Number.isFinite(observedAt) || observedAt <= 0 || observedAt > now) return null;
  const quota: ProviderQuota = { updatedAt: observedAt };
  const open = new Set<AnthropicQuotaWindow>();
  for (const shared of SHARED_WINDOWS) {
    const percent = entry[shared.percent];
    const resetAt = entry[shared.resetAt];
    if (percent === undefined && resetAt === undefined) continue;
    // A percent without its reset would never expire, so the pair is required together.
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100
      || typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= observedAt) return null;
    quota[shared.percent] = percent;
    quota[shared.resetAt] = resetAt;
    if (percent < 100) open.add(shared.window);
  }
  return quota.weeklyPercent === undefined && quota.fiveHourPercent === undefined ? null : { email, quota, open };
}

/**
 * Record each relayed reading on the pool account that holds its email and lift a quota cooldown
 * the reading disproves: a 429 refusal older than the reading whose every named window reads open.
 */
export function recordAnthropicQuotaObservations(
  instance: AnthropicInstanceId,
  observations: readonly unknown[],
  now = Date.now(),
): AnthropicQuotaObservationStatus[] {
  const writerGeneration = captureConfigGeneration();
  const accounts = getAccountSet(instance)?.accounts ?? [];
  return observations.map(raw => {
    const parsed = parseObservation(raw, now);
    if (!parsed) return "invalid";
    const holders = accounts.filter(account => account.credential.email?.trim().toLowerCase() === parsed.email);
    if (holders.length !== 1) return "unknown_account";
    const accountId = holders[0]!.id;
    if (!recordAnthropicAccountQuotaObservation(instance, accountId, parsed.quota, writerGeneration)) return "stale";
    if (parsed.open.size) anthropicRoutingFor(instance).clearAnthropicAccountCooldownForReset(accountId, parsed.quota.updatedAt, parsed.open);
    return "recorded";
  });
}
