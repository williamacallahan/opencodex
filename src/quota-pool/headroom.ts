/**
 * Capacity left per account and per model scope, from the account windows the pool already holds.
 *
 * An account's remaining capacity is 100 minus the fullest window that gates every model it serves;
 * an exhausted window leaves 0. A model scope (`family:fable`) is a sub-limit of that account, so its
 * remaining capacity is the smaller of its own and the account's: an account whose shared week is
 * spent serves no Fable however much of the Fable allowance it shows. A pooled average of the scoped
 * windows alone reads exactly that wrong (2026-12-09: Fable averaged 74% used while every account
 * that still had Fable allowance had spent its week).
 *
 * Pure. Only current readings count, by the same rule as the pooled windows (`pooled.ts`): a reading
 * past the capacity freshness bound or a window whose reset has passed is unknown, never capacity left,
 * so a reading taken after a usage-limit reset wins.
 */
import { CODEX_CAPACITY_MAX_QUOTA_AGE_MS } from "../providers/codex-capacity";
import { isAntigravityClaudeWindow, isAntigravityGeminiWindow } from "../providers/antigravity-window-family";
import { ANTIGRAVITY_OAUTH_STORE_KEY } from "../providers/antigravity-quota-identity";
import { POOL_RESERVE_LABEL } from "../codex/quota-types";
import { OPENAI_CODEX_PROVIDER_ID } from "../providers/openai-tiers-destination";
import type { QuotaPoolAccount, QuotaPoolWindow } from "./contract";
import { current } from "./pooled";

/** A recorded shared Gemini block outlives the freshness of its utilization reading. */
export function antigravitySharedBlock(window: QuotaPoolWindow, now: number): number | undefined {
  if (window.scopeModel !== undefined || window.exhausted !== true || !isAntigravityGeminiWindow(window)) return undefined;
  const resetAt = window.resetsAt ? Date.parse(window.resetsAt) : Infinity;
  return resetAt > now ? resetAt : undefined;
}

function left(window: QuotaPoolWindow): number | undefined {
  if (window.exhausted === true) return 0;
  return window.usedPercent === undefined ? undefined : Math.max(0, Math.min(100, 100 - window.usedPercent));
}

/**
 * Antigravity's headline is its Gemini pool; its Claude windows describe another model family. A Codex
 * seat's Luna Reserve window serves only `gpt-6-luna` on its own clock, so a spent Reserve leaves the
 * seat's ordinary capacity untouched.
 */
function gates(provider: string, window: QuotaPoolWindow): boolean {
  if (window.scopeModel !== undefined) return false;
  if (provider === ANTIGRAVITY_OAUTH_STORE_KEY) return !isAntigravityClaudeWindow(window);
  return !(provider === OPENAI_CODEX_PROVIDER_ID && window.label === POOL_RESERVE_LABEL);
}

export function accountHeadroom(
  provider: string,
  observed: readonly QuotaPoolWindow[],
  now: number,
  maxAgeMs = CODEX_CAPACITY_MAX_QUOTA_AGE_MS,
  retainUntilResetMaxAgeMs?: number,
):
  Pick<QuotaPoolAccount, "remainingPercent" | "familyRemainingPercent"> {
  const windows = observed.filter(window => current(window, now, maxAgeMs, retainUntilResetMaxAgeMs));
  const gating = windows.filter(window => gates(provider, window)).map(left).filter((value): value is number => value !== undefined);
  const blocked = provider === ANTIGRAVITY_OAUTH_STORE_KEY && observed.some(window => antigravitySharedBlock(window, now) !== undefined);
  const remainingPercent = blocked ? 0 : gating.length > 0 ? Math.min(...gating) : undefined;
  const families: Record<string, number> = {};
  for (const window of windows) {
    const own = window.scopeModel === undefined ? undefined : left(window);
    if (own === undefined) continue;
    // Two windows for one scope: the tighter one binds.
    families[window.scopeModel!] = Math.min(own, remainingPercent ?? 100, families[window.scopeModel!] ?? 100);
  }
  return {
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    ...(Object.keys(families).length > 0 ? { familyRemainingPercent: families } : {}),
  };
}

/** The mean of the routable accounts' scoped capacity left, per scope; accounts without that scope's reading stay out. */
export function pooledFamilyHeadroom(accounts: readonly { eligible: boolean; account: QuotaPoolAccount }[]): Record<string, number> | undefined {
  const sums = new Map<string, { total: number; count: number }>();
  for (const { eligible, account } of accounts) {
    if (!eligible) continue;
    for (const [scope, value] of Object.entries(account.familyRemainingPercent ?? {})) {
      const sum = sums.get(scope) ?? { total: 0, count: 0 };
      sum.total += value;
      sum.count += 1;
      sums.set(scope, sum);
    }
  }
  return sums.size > 0 ? Object.fromEntries([...sums].map(([scope, { total, count }]) => [scope, total / count])) : undefined;
}
