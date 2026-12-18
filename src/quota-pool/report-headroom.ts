/**
 * The quota pool's per-account capacity, attached to a dashboard quota report.
 *
 * The header's provider detail lists the accounts with capacity left, and the Anthropic report gains
 * the Fable chip's value. Both come from the pool this Home already assembles (`headroom.ts`), on the
 * dashboard's existing quota read: nothing here sends a request.
 */
import { isAntigravityGeminiWindow } from "../providers/antigravity-window-family";
import { CODEX_CAPACITY_MAX_QUOTA_AGE_MS, type CodexCapacityWindowAggregation } from "../providers/codex-capacity";
import { providerLabel, type ProviderQuotaReport } from "../providers/quota/report-cache";
import type { QuotaPool, QuotaPoolProvider } from "./contract";
import { antigravitySharedBlock } from "./headroom";
import { current, effectiveWindowMaxAgeMs } from "./pooled";

const FABLE_SCOPE = "family:fable";

/** Project the same Gemini pool Herdr reads into the existing dashboard capacity shape. */
export function antigravityDashboardReport(
  entry: QuotaPoolProvider,
  now: number,
  maxAgeMs = CODEX_CAPACITY_MAX_QUOTA_AGE_MS,
  staleAccountRefs?: ReadonlySet<string>,
  retainUntilResetMaxAgeMs?: number,
): ProviderQuotaReport | undefined {
  if (entry.accounts.length === 0) return undefined;
  const windows = entry.pooled.windows.filter(window => window.usedPercent !== undefined && isAntigravityGeminiWindow(window));
  const contributions = new Map<string, { count: number; resetAt?: string; resetsUsage: number }>(
    windows.map(window => [window.id, { count: 0, resetsUsage: 0 }]),
  );
  let pausedAccounts = 0;
  let reauthAccounts = 0;
  let staleQuotaAccounts = 0;
  let missingQuotaAccounts = 0;
  let partialWindowAccounts = 0;
  let includedAccounts = 0;
  let nextAccount: ProviderQuotaReport["nextAccount"];
  let validUntil = Infinity;
  for (const account of entry.accounts) {
    if (account.state === "paused") { pausedAccounts++; continue; }
    if (account.state === "reauth") { reauthAccounts++; continue; }
    let includedWindows = 0;
    let lastBlockingReset = 0;
    for (const window of account.windows) {
      const blockReset = antigravitySharedBlock(window, now);
      if (blockReset !== undefined) {
        lastBlockingReset = Math.max(lastBlockingReset, blockReset);
        validUntil = Math.min(validUntil, blockReset);
      }
      const aggregate = contributions.get(window.id);
      if (!aggregate || window.usedPercent === undefined || !current(window, now, maxAgeMs, retainUntilResetMaxAgeMs)) continue;
      const boundMs = effectiveWindowMaxAgeMs(window, maxAgeMs, retainUntilResetMaxAgeMs);
      const observationExpires = Date.parse(window.observedAt) + boundMs + 1;
      const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : Infinity;
      validUntil = Math.min(validUntil, observationExpires, Number.isFinite(resetMs) ? resetMs : Infinity);
      includedWindows++;
      aggregate.count++;
      if (!window.resetsAt || window.usedPercent <= 0) continue;
      if (aggregate.resetAt === undefined || window.resetsAt < aggregate.resetAt) {
        aggregate.resetAt = window.resetsAt;
        aggregate.resetsUsage = window.usedPercent;
      } else if (window.resetsAt === aggregate.resetAt) {
        aggregate.resetsUsage += window.usedPercent;
      }
    }
    const label = account.displayLabel ?? account.label;
    if (label && Number.isFinite(lastBlockingReset) && lastBlockingReset > now
      && (!nextAccount || lastBlockingReset < nextAccount.resetAt
        || (lastBlockingReset === nextAccount.resetAt && label < nextAccount.label))) {
      nextAccount = { label, resetAt: lastBlockingReset };
    }
    if (includedWindows === 0) {
      if (account.windows.some(isAntigravityGeminiWindow) || staleAccountRefs?.has(account.accountRef)) {
        staleQuotaAccounts++;
      } else {
        missingQuotaAccounts++;
      }
    } else {
      includedAccounts++;
      if (includedWindows < windows.length) partialWindowAccounts++;
    }
  }
  const excludedAccounts = staleQuotaAccounts + missingQuotaAccounts;
  const eligibleAccounts = includedAccounts + excludedAccounts;
  if (eligibleAccounts === 0) return undefined;
  const customWindows = windows.flatMap((window): Array<CodexCapacityWindowAggregation & { label: string }> => {
    const aggregate = contributions.get(window.id);
    if (!aggregate?.count || window.usedPercent === undefined) return [];
    return [{
      label: window.label,
      usedPercent: window.usedPercent,
      includedAccounts: aggregate.count,
      excludedAccounts: eligibleAccounts - aggregate.count,
      incomplete: aggregate.count < eligibleAccounts,
      updatedAt: Date.parse(window.observedAt),
      ...(aggregate.resetAt ? {
        nextRecoveryAt: Date.parse(aggregate.resetAt),
        nextRecoveryPercent: aggregate.resetsUsage / aggregate.count,
      } : {}),
    }];
  });
  const updatedAt = customWindows.reduce((oldest, window) => Math.min(oldest, window.updatedAt), now);
  return {
    provider: entry.provider,
    label: providerLabel(entry.provider),
    source: `${entry.provider}:agy-pool`,
    updatedAt,
    observed: true,
    ...(nextAccount ? { nextAccount } : {}),
    ...(Number.isFinite(validUntil) ? { validUntil } : {}),
    quota: { updatedAt, customWindows: windows.flatMap(window => window.usedPercent === undefined ? [] : [{
      label: window.label, percent: window.usedPercent,
      ...(window.resetsAt ? { resetAt: Date.parse(window.resetsAt) } : {}),
      ...(window.scopeModel ? { modelId: window.scopeModel } : {}),
    }]) },
    aggregation: {
      kind: "capacity-weighted-v1",
      scope: "routable-known",
      presentation: customWindows.length ? "aggregate" : "coverage-only",
      includedAccounts,
      excludedAccounts,
      unknownPlanAccounts: 0,
      pausedAccounts,
      reauthAccounts,
      staleQuotaAccounts,
      missingQuotaAccounts,
      partialWindowAccounts,
      incomplete: excludedAccounts > 0,
      customWindows,
    },
  };
}

export interface ReportAccountHeadroom {
  label: string;
  remainingPercent?: number;
  fableRemainingPercent?: number;
}

export interface ReportHeadroom {
  /** Accounts automatic routing can pick (paused and reauth accounts are left out). */
  accounts?: ReportAccountHeadroom[];
  fable?: { usedPercent: number; resetAt?: number };
}

function fableResetMs(entry: QuotaPool["providers"][number], generatedAt: string): number | undefined {
  const fromAvailability = entry.pooled.windows.find(window => window.id === `availability:${FABLE_SCOPE}`)?.resetsAt;
  const fromPooled = entry.pooled.windows.find(window => window.id === FABLE_SCOPE)?.resetsAt;
  const pooledMs = [fromAvailability, fromPooled]
    .map(value => (value === undefined ? Number.NaN : Date.parse(value)))
    .find(Number.isFinite);
  if (pooledMs !== undefined) return pooledMs;
  const parsedGenerated = Date.parse(generatedAt);
  const now = Number.isFinite(parsedGenerated) ? parsedGenerated : Date.now();
  let earliest = Number.POSITIVE_INFINITY;
  for (const account of entry.accounts) {
    if (account.state !== "available" && account.state !== "exhausted") continue;
    for (const window of account.windows) {
      if (window.id !== FABLE_SCOPE || window.resetsAt === undefined) continue;
      const ms = Date.parse(window.resetsAt);
      if (Number.isFinite(ms) && ms > now && ms < earliest) earliest = ms;
    }
  }
  return Number.isFinite(earliest) ? earliest : undefined;
}

export function reportHeadroom(pool: QuotaPool | undefined, provider: string): ReportHeadroom {
  const entry = pool?.providers.find(candidate => candidate.provider === provider);
  if (!entry || !pool) return {};
  const accounts = entry.accounts.flatMap(account => {
    const label = account.displayLabel ?? account.label;
    if (!label || (account.state !== "available" && account.state !== "exhausted")) return [];
    const fable = account.familyRemainingPercent?.[FABLE_SCOPE];
    // No reading, or not routable (the pool attaches capacity to routable accounts only).
    if (account.remainingPercent === undefined && fable === undefined) return [];
    return [{
      label,
      ...(account.remainingPercent !== undefined ? { remainingPercent: account.remainingPercent } : {}),
      ...(fable !== undefined ? { fableRemainingPercent: fable } : {}),
    }];
  });
  const fableLeft = entry.pooled.familyRemainingPercent?.[FABLE_SCOPE];
  const resetAt = fableResetMs(entry, pool.generatedAt);
  return {
    ...(accounts.length > 0 ? { accounts } : {}),
    ...(fableLeft !== undefined ? {
      fable: { usedPercent: 100 - fableLeft, ...(resetAt !== undefined ? { resetAt } : {}) },
    } : {}),
  };
}
