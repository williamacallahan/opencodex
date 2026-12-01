/**
 * Facade over the usage-ledger retention worker (#5063): trim, resolution, startup, totals and expiry. The scheduler in
 * `src/server/usage-ledger-scheduler.ts` decides when each runs; this module only opens the worker, on first use.
 */
import type { CatalogTotalsOutcome } from "./ledger-retention-catalog-totals";
import type { ArchiveExpiryOutcome } from "./ledger-retention-expiry";
import type { LedgerStartupOutcome } from "./ledger-retention-startup";
import { clearReplayGrant } from "./ledger-replay-grant";
import type * as Run from "./ledger-retention-run";
import { MIN_USAGE_LEDGER_MAX_BYTES } from "./retention-contract";

export type { LedgerTrimDeferReason, LedgerTrimOutcome, LedgerTrimTestOptions, ProvedLedgerResolution } from "./ledger-retention-run";
export type { LedgerStartupOutcome, LedgerStorageSample } from "./ledger-retention-startup";

/** Whether a configured limit is one the ledger would be held to: unset or below the floor is no limit. */
export function usageLedgerLimitApplies(maxBytes: number | undefined): maxBytes is number {
  return maxBytes !== undefined && Number.isSafeInteger(maxBytes) && maxBytes >= MIN_USAGE_LEDGER_MAX_BYTES;
}

/**
 * The trim itself lives in `ledger-retention-run.ts`, loaded on first use: importing this module for the
 * limit predicate opens no database and starts no thread.
 */
let run: typeof Run | undefined;
const loadRun = async (): Promise<typeof Run> => (run ??= await import("./ledger-retention-run"));

/** Every invocation is registered before the module it needs is loaded, so a shutdown that starts meanwhile still sees it. */
interface Invocation { cancelled: boolean; readonly done: Promise<unknown> }
const invocations = new Set<Invocation>();

function invoke<T>(cancelledOutcome: T, start: (loaded: typeof Run) => Promise<T>): Promise<T> {
  const invocation: Invocation = { cancelled: false, done: Promise.resolve() };
  const outcome = (async (): Promise<T> => {
    const loaded = await loadRun();
    return invocation.cancelled ? cancelledOutcome : start(loaded);
  })();
  const registered = Object.assign(invocation, { done: outcome.catch(() => undefined) });
  invocations.add(registered);
  void registered.done.then(() => invocations.delete(registered));
  return outcome;
}

/**
 * Trim the ledger of a bound home under its ceiling: stage and verify on a worker, freeze the appender for
 * one short cutover, swap the successor in, resume. Takes its own lease reference and gives it back only
 * after the worker has exited.
 */
export function runLedgerTrim(input: { home: string; maxBytes: number; maxPrefixBytes?: number }, test?: Run.LedgerTrimTestOptions): Promise<Run.LedgerTrimOutcome> {
  return invoke<Run.LedgerTrimOutcome>({ kind: "deferred", reason: "cancelled" }, loaded => loaded.runLedgerTrim(input, test));
}

/** Settle a trim a crashed process left behind; the worker hashes and decides, and a fence this process holds is resumed when the live file is proved. */
export function runLedgerTrimResolution(input: { home: string }, test?: Run.LedgerTrimTestOptions): Promise<Run.LedgerResolutionOutcome> {
  return invoke<Run.LedgerResolutionOutcome>({ kind: "refused", refusal: "cancelled" }, loaded => loaded.runLedgerTrimResolution(input, test));
}

/**
 * Startup for a home on the worker: an existing binding is always resolved and its held rows applied; a home with none is bound
 * only when `allowBind`, and otherwise left untouched (`unbound`). A `bound` outcome carries the grant for `activateFencedLedgerAppends(outcome.binding)`.
 */
export function runLedgerStartup(input: { home: string; allowBind: boolean }, test?: Run.LedgerTrimTestOptions): Promise<LedgerStartupOutcome> {
  // Before anything can return early (a cancellation, a busy admission): an earlier startup's unspent grant is withdrawn by this one.
  clearReplayGrant();
  return invoke<LedgerStartupOutcome>({ kind: "refused", reason: "cancelled" }, loaded => loaded.runLedgerStartup(input, test));
}

/** Build one published segment's totals object on the worker; `pending` unless this process holds the home's lease and nothing else is running. */
export function runCatalogTotals(input: { home: string; segmentId: string }, test?: Run.LedgerTrimTestOptions): Promise<CatalogTotalsOutcome> {
  return invoke<CatalogTotalsOutcome>({ kind: "pending" }, loaded => loaded.runCatalogTotals(input, test));
}

/**
 * Retire and remove archive segments whose expiry has passed, on the worker, under the home's lease. The run reads the wall clock itself once it holds the binding and the lease, never lets its cutoff run ahead of the
 * time it has itself observed passing, and never moves it backwards. Returns `busy` while a trim, a totals build or another pass runs.
 */
export function runArchiveExpiry(input: { home: string; permitted?: () => boolean }, test?: Run.LedgerTrimTestOptions): Promise<ArchiveExpiryOutcome> {
  return invoke<ArchiveExpiryOutcome>({ kind: "deferred", removed: 0, reason: "cancelled" }, loaded => loaded.runArchiveExpiry(input, test));
}

/** Withdraw the running expiry pass's permission to retire further segments (clearing the limit, a fence). */
export function withdrawArchiveExpiry(): void {
  run?.withdrawArchiveExpiry();
}

/** Resolves once every invocation, including one still loading, has finished and its lease reference is released. */
export async function settleLedgerTrim(): Promise<void> {
  await Promise.all([...invocations].map(invocation => invocation.done));
  await run?.settleLedgerTrim();
}

/**
 * For the shutdown path of the unit that enables trimming: an invocation that has not entered the coordinator
 * returns `cancelled`, and a running one stops at its next check.
 */
export function cancelLedgerTrim(): void {
  clearReplayGrant();
  for (const invocation of invocations) invocation.cancelled = true;
  run?.cancelLedgerTrim();
}
