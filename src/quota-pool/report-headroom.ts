/**
 * The quota pool's per-account capacity, attached to a dashboard quota report.
 *
 * The header's provider detail lists the accounts with capacity left, and the Anthropic report gains
 * the Fable chip's value. Both come from the pool this Home already assembles (`headroom.ts`), on the
 * dashboard's existing quota read: nothing here sends a request.
 */
import type { QuotaPool } from "./contract";

const FABLE_SCOPE = "family:fable";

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
