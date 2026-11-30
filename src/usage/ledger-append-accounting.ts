// Per-row append failure accounting, shared by the plain and the fenced appender.
/** One error line per this interval at most: a full disk fails every request's append. */
const USAGE_APPEND_FAILURE_LOG_INTERVAL_MS = 60_000;
let usageAppendFailures: { count: number; lastAt?: number; lastCode?: string; loggedAt?: number; unlogged: number } = { count: 0, unlogged: 0 };

export function recordUsageLedgerAppendFailure(error: unknown, now: number): void {
  recordFailure(error, now, false);
}

/**
 * The fenced appender's accounting: the warning interval is set before the logger runs and a
 * throwing logger is swallowed, so a held row's failure can never strand the rows behind it.
 */
export function recordFencedLedgerAppendFailure(error: unknown, now: number): void {
  recordFailure(error, now, true);
}

function recordFailure(error: unknown, now: number, guardedLogger: boolean): void {
  const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "unknown";
  const state = usageAppendFailures;
  state.count += 1;
  state.lastAt = now;
  state.lastCode = code;
  if (state.loggedAt !== undefined && now - state.loggedAt >= 0 && now - state.loggedAt < USAGE_APPEND_FAILURE_LOG_INTERVAL_MS) {
    state.unlogged += 1;
    return;
  }
  // The code and counts only: the row and the error message can carry request content and paths.
  const message = `[usage-ledger] a usage row could not be appended (${code}); ${state.count} append(s) failed since start${state.unlogged > 0 ? `, ${state.unlogged} not logged individually` : ""}`;
  if (!guardedLogger) {
    console.error(message);
    state.loggedAt = now;
    state.unlogged = 0;
    return;
  }
  state.loggedAt = now;
  state.unlogged = 0;
  try { console.error(message); } catch { /* the failure is counted; logging it is best-effort */ }
}

export function usageLedgerAppendFailureStats(): { count: number; lastAt?: string; lastCode?: string } {
  const { count, lastAt, lastCode } = usageAppendFailures;
  return { count, ...(lastAt !== undefined ? { lastAt: new Date(lastAt).toISOString() } : {}), ...(lastCode ? { lastCode } : {}) };
}

export function resetUsageLedgerAppendFailuresForTests(): void {
  usageAppendFailures = { count: 0, unlogged: 0 };
}
