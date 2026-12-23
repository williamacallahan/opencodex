/**
 * What a local Codex account refusal says about time: when it is worth retrying, and whether a spent
 * usage window rather than a short hold is behind it.
 */
import { formatUsageLimitReachedResponse } from "../bridge";
import { attachModelHolds, formatReturnDate, modelHoldMessage, unnamedUsageHold, USAGE_LIMIT_RETRY_HORIZON_MS, type ModelHold } from "../lib/usage-limit";
import { codexUsageLimitResetAt } from "./account-credit-use";
import { hasSpendableCodexCredits } from "./quota-types";
import type {
  CodexAccountCooldownError, CodexMainAccountCreditsOffError, CodexMainAccountHardLockError, CodexPoolAccountCreditsOffError,
  CodexPoolQuotaHeldError,
} from "./auth-context";
import { MAIN_CODEX_ACCOUNT_ID } from "./account-id";
import { getAccountQuota } from "./quota";

/** Set when the lock also hides a spent window; below 100% it is the operator's own policy, not a usage limit. */
export function mainHardLockUsageHold(retryAt: number | null, now: number): ModelHold | undefined {
  return codexUsageLimitResetAt(getAccountQuota(MAIN_CODEX_ACCOUNT_ID), undefined, now) === undefined ? undefined : unnamedUsageHold(retryAt);
}

/**
 * The soonest a main hard-lock refusal is worth retrying: a sibling pool account's known
 * recovery when it comes first, otherwise main's own reset (#7046). A pool hint is held to at
 * least {@link MAIN_HARD_LOCK_MIN_POOL_RETRY_MS} so a hold about to lapse cannot turn the refusal
 * into a tight retry loop. Null when neither time is known and still in the future.
 */
export const MAIN_HARD_LOCK_MIN_POOL_RETRY_MS = 60_000;
export function mainHardLockRetryAt(err: CodexMainAccountHardLockError, now: number): number | null {
  const future = (value: number | undefined): number | null =>
    typeof value === "number" && Number.isFinite(value) && value > now ? value : null;
  const main = future(err.resetAt);
  const pool = future(err.poolRecoveryAt);
  const poolRetryAt = pool === null ? null : Math.max(pool, now + MAIN_HARD_LOCK_MIN_POOL_RETRY_MS);
  if (poolRetryAt !== null && (main === null || poolRetryAt < main)) return poolRetryAt;
  return main;
}

/**
 * The spent allowance behind a refusal, or undefined for a wait of another kind. A stale credit reading
 * is rechecked within minutes, so it carries that time and stays retryable.
 */
export function codexUsageLimitHold(err: CodexAccountCooldownError, now: number): ModelHold | undefined {
  switch (err.name) {
    case "CodexPoolAccountCreditsOffError":
    case "CodexMainAccountCreditsOffError": {
      const { resetAt, cooldownUntil } = err as CodexPoolAccountCreditsOffError | CodexMainAccountCreditsOffError;
      const until = resetAt !== undefined && resetAt > now ? resetAt : null;
      return unnamedUsageHold(until, cooldownUntil > now && cooldownUntil !== until ? cooldownUntil : undefined);
    }
    case "CodexPoolQuotaHeldError": {
      const { usageLimit } = err as CodexPoolQuotaHeldError;
      return usageLimit && unnamedUsageHold(usageLimit.resetsAt);
    }
    case "CodexAccountCooldownError": {
      // One selected account: its stored reading says whether the cooldown hides a spent window.
      const quota = getAccountQuota(err.accountId);
      // An account spending credits keeps serving with a full window, so its cooldown is only a cooldown.
      const reset = err.quotaScope === "reserve" || hasSpendableCodexCredits(quota, now) ? undefined : codexUsageLimitResetAt(quota, undefined, now);
      return reset === undefined ? undefined : unnamedUsageHold(reset);
    }
    default: return undefined;
  }
}

/** The usage-limit answer for a hold. Retry-After is the next local check when one comes before the reset. */
export function codexUsageLimitResponse(err: CodexAccountCooldownError, limit: ModelHold, now: number): Response {
  const dated = limit.until === null || err.name === "CodexPoolQuotaHeldError" ? "" : ` Next available ${formatReturnDate(limit.until, now)}.`;
  const message = err.name === "CodexAccountCooldownError" ? modelHoldMessage([{ ...limit, provider: "openai" }], now) : `${err.message}${dated}`;
  const retryAt = limit.recheckAt ?? limit.until;
  const response = formatUsageLimitReachedResponse(message, limit.until,
    retryAt === null ? null : Math.max(1, Math.ceil((retryAt - now) / 1000)));
  if (limit.recheckAt !== undefined && limit.recheckAt - now <= USAGE_LIMIT_RETRY_HORIZON_MS) response.headers.delete("x-should-retry");
  return attachModelHolds(response, [limit]);
}
