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

export function reportHeadroom(pool: QuotaPool | undefined, provider: string): ReportHeadroom {
  const entry = pool?.providers.find(candidate => candidate.provider === provider);
  if (!entry) return {};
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
  const fableReset = entry.pooled.windows.find(window => window.id === FABLE_SCOPE)?.resetsAt;
  const fableResetMs = fableReset === undefined ? undefined : Date.parse(fableReset);
  return {
    ...(accounts.length > 0 ? { accounts } : {}),
    ...(fableLeft !== undefined ? {
      fable: { usedPercent: 100 - fableLeft, ...(Number.isFinite(fableResetMs) ? { resetAt: fableResetMs } : {}) },
    } : {}),
  };
}
