/**
 * When a bound usage ledger is trimmed and its expired archive segments are removed (#5063).
 *
 * The retention owner starts this once startup has proved a bound home and stops it with its last hold. One coalescing timer
 * decides about a trim, armed by a settings change and a landed append; the size is learned from landed offsets and worker
 * outcomes, never a stat per append. An unknown result is resolved in this process before another trim starts; a confirmed
 * journal loss or a contradictory identity fences the ledger instead of retrying.
 */
import {
  DEFAULT_ARCHIVE_COMPRESS_FIRST_MS, DEFAULT_ARCHIVE_COMPRESS_INTERVAL_MS, migrateNextLegacyArchiveSegment,
} from "../usage/archive-compress";
import { heldLedgerAppends, heldLedgerAppendsDrained, setLedgerAppenderListener } from "../usage/ledger-append";
import {
  cancelLedgerTrim, runArchiveExpiry, runLedgerTrim, runLedgerTrimResolution, usageLedgerLimitApplies, withdrawArchiveExpiry,
  type LedgerTrimOutcome, type LedgerTrimTestOptions,
} from "../usage/ledger-retention";
import { currentUsageLogRevision, setUsageLedgerAppendHook } from "../usage/log";
import {
  USAGE_LEDGER_STARTUP_REASONS, USAGE_LEDGER_TRIM_PREFIX_CAP_BYTES, type UsageLedgerRetentionStatus, type UsageLedgerStartupReason,
} from "../usage/retention-contract";
import { archiveTotalsPassIntervalMs, scheduleArchiveTotalsStartupBuild, wakeArchiveTotalsBuild } from "./usage-archive-totals-schedule";

export interface SchedulerTiming {
  /** The coalescing delay between a trigger and the attempt. */
  readonly tickMs: number;
  /** The most one trim archives; larger excesses are cut in several trims. */
  readonly prefixCapBytes: number;
  /** Retry delays after a transient deferral; the last one repeats, so there is at most one retry per that interval. */
  readonly retryDelaysMs: readonly number[];
  /** Each delay grows by a random fraction of up to this much, never shrinks. */
  readonly jitterRatio: number;
  /** The first expiry pass runs this long after startup proof. */
  readonly expiryFirstMs: number;
  /** The cadence when a pass leaves no known due candidates. */
  readonly expiryIdleMs: number;
  /** Wait between resolutions while one is owed for a frozen appender. */
  readonly owedRetryMs: number;
  /** The clock every delay is measured on. */
  readonly nowMs: () => number;
  /** Waits after a deferred pass (a reader holds a segment, the worker is busy); the last one repeats. */
  readonly expiryRetryMs: readonly number[];
  /** No timer sleeps longer than this: Bun fires a delay past its 32-bit limit after 1 ms, so a longer wait is taken in slices that recheck the due time. */
  readonly maxSleepMs: number;
  /** Delay after startup proof before checking for uncompressed legacy archive segments. */
  readonly compressFirstMs?: number;
  /** Delay between compressing individual legacy archive segments. */
  readonly compressIntervalMs?: number;
}

const MINUTE_MS = 60_000;
const DEFAULT_TIMING: SchedulerTiming = {
  tickMs: 1_000, prefixCapBytes: USAGE_LEDGER_TRIM_PREFIX_CAP_BYTES, retryDelaysMs: [MINUTE_MS, 5 * MINUTE_MS, 15 * MINUTE_MS], jitterRatio: 0.2,
  expiryFirstMs: MINUTE_MS, expiryIdleMs: 24 * 60 * MINUTE_MS, owedRetryMs: 5_000, nowMs: Date.now, expiryRetryMs: [MINUTE_MS, 5 * MINUTE_MS, 15 * MINUTE_MS],
  maxSleepMs: 12 * 60 * MINUTE_MS,
};
const OWED_ATTEMPT_MS = 2 * MINUTE_MS; // the attempt and drain deadline of a resolution owed for a frozen appender
let timing = DEFAULT_TIMING;
let testOptions: LedgerTrimTestOptions | undefined;

/** The retention owner's one test seam forwards here: worker factory and deadlines, and the delays and cap. */
export function setSchedulerTesting(options: LedgerTrimTestOptions | undefined, overrides?: Partial<SchedulerTiming>): void {
  testOptions = options;
  timing = { ...DEFAULT_TIMING, ...overrides };
}

/** A worker's refusal text as a closed code, or undefined for one this inventory does not know. */
const closedReason = (reason: string): UsageLedgerStartupReason | undefined => USAGE_LEDGER_STARTUP_REASONS.find(known => known === reason);
/** A result that says the ledger or its store is not the one this process proved: nothing a retry can change. */
const FENCING_REASONS: readonly UsageLedgerStartupReason[] = [
  "journal-lost", "binding-mismatch", "not-bound", "store-replaced", "home-replaced", "store-relocated", "foreign-store", "binding-invalid",
];

interface Running {
  readonly home: string;
  readonly fence: (reason: UsageLedgerStartupReason) => void;
  bytes: number | undefined;
  epoch: number;
  activity: "idle" | "trimming" | "resolving";
  inFlight: boolean;
  /** A trim or abort whose result is unknown: resolve it before any new trim, and before expiry may run. */
  unresolved: boolean;
  retryStep: number;
  notBefore: number;
  deferral: UsageLedgerStartupReason | undefined;
  fenced: boolean;
  lastTrim: UsageLedgerRetentionStatus["lastTrim"];
  expiryStep: number;
  /** An expiry pass came due while the ledger's proof was not current; it is armed again when the proof returns, not polled. */
  expiryOwed: boolean;
  /** The appender is frozen outside a running trim, or a cut's result is unknown: a resolution runs at once and proof returns only once the drain it starts has held. */
  frozenOwed: boolean;
  /** How often the appender froze again, so a resolution can tell that one did while it ran. */
  refreezes: number;
  drainWait: (() => void) | undefined; drainStop: (() => void) | undefined; proofDueAt: number;
  expiryRunning: boolean;
  /** The limit was set again while a pass ran: the normal first pass follows it. */
  expiryFirstPending: boolean;
  compressionRunning: boolean;
  compressionAbort: AbortController | undefined;
  failedCompressions: Set<string>;
  reconcileStep: number;
  expiry: { nextAtMs?: number; deferredReason?: UsageLedgerStartupReason };
}

let limit: number | undefined;
let running: Running | undefined;
let trimTimer: ReturnType<typeof setTimeout> | null = null;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;
let compressTimer: ReturnType<typeof setTimeout> | null = null;
let compressionFlight: Promise<void> | undefined;
let compressionGeneration = 0;

export const configuredUsageLedgerMaxBytes = (): number | undefined => limit;

const jittered = (delayMs: number): number => Math.round(delayMs * (1 + Math.random() * timing.jitterRatio));
const stepDelay = (delays: readonly number[], step: number): number => delays[Math.min(step, delays.length - 1)] ?? 0;
const statBytes = (): number | undefined => {
  try { return currentUsageLogRevision()?.size; } catch { return undefined; }
};

/** Sleep until `due` (epoch ms) in slices of at most `maxSleepMs`, and call `fire` only once it is due. */
function sleepUntil(due: number, fire: () => void): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    if (timing.nowMs() < due) { rearmSlice(timer, due, fire); return; }
    fire();
  }, Math.min(Math.max(0, due - timing.nowMs()), timing.maxSleepMs));
  timer.unref?.();
  return timer;
}

/** The slot that held `expired` now holds the next slice, so a clear of either slot still reaches the live timer. */
function rearmSlice(expired: ReturnType<typeof setTimeout>, due: number, fire: () => void): void {
  const next = sleepUntil(due, fire);
  if (trimTimer === expired) trimTimer = next;
  else if (expiryTimer === expired) expiryTimer = next;
  else if (compressTimer === expired) compressTimer = next;
  else clearTimeout(next);
}

function fence(s: Running, reason: UsageLedgerStartupReason): void {
  s.fenced = true;
  s.compressionAbort?.abort();
  clearTimers();
  withdrawArchiveExpiry();
  s.fence(reason);
}

function defer(s: Running, reason: UsageLedgerStartupReason): void {
  if (s.frozenOwed) { s.deferral = "appender-frozen"; s.proofDueAt = timing.nowMs() + timing.owedRetryMs; return; }
  s.deferral = reason;
  s.notBefore = timing.nowMs() + jittered(stepDelay(timing.retryDelaysMs, s.retryStep));
  s.retryStep += 1;
}

/** A cut or a changed limit ends the backoff; a resolution that proves the old ledger intact does not. */
function recovered(s: Running): void {
  s.deferral = s.frozenOwed ? "appender-frozen" : undefined;
  s.notBefore = s.retryStep = 0;
}

/**
 * The appender is frozen with no trim running, or a cut's result is unknown: no trim starts, the expiry pass retires nothing more, and
 * a resolution runs at once (size and limit aside) until it has proved the ledger and the drain it started has held.
 */
function owe(s: Running, reason: UsageLedgerStartupReason): void {
  if (s.fenced) return;
  s.unresolved = s.frozenOwed = true;
  s.deferral = reason;
  s.proofDueAt = 0;
  withdrawArchiveExpiry();
  if (trimTimer) { clearTimeout(trimTimer); trimTimer = null; }
  arm();
}

/** Whether the ledger's state is proved: no unknown trim result, no resolution or trim running or owed, no latched journal loss. */
const proofCurrent = (s: Running): boolean =>
  running === s && !s.fenced && !s.unresolved && s.activity === "idle" && !s.inFlight && !heldLedgerAppends().journalLost && usageLedgerLimitApplies(limit);

function arm(): void {
  const s = running;
  if (!s || s.fenced || s.inFlight || trimTimer) return;
  const over = usageLedgerLimitApplies(limit) && s.bytes !== undefined && s.bytes > limit;
  if (!over && !s.unresolved) return;
  trimTimer = sleepUntil(Math.max(timing.nowMs() + timing.tickMs, s.frozenOwed ? s.proofDueAt : s.notBefore), () => { trimTimer = null; void attempt(); });
}

/** Totals for the segment a cut named, queued directly: the pass that lists the store runs on the serving thread. An unfinished build is left to that pass at its ordinary spacing. */
function buildTotalsFor(s: Running, segmentId: string | undefined): void {
  if (s.fenced) return;
  if (segmentId === undefined) { wakeArchiveTotalsBuild(); return; }
  void import("../usage/archive-catalog-entries")
    .then(({ queueCatalogSegmentTotals }) => queueCatalogSegmentTotals(s.home, segmentId, testOptions))
    .then(left => { if (left > 0 && running === s && !s.fenced) scheduleArchiveTotalsStartupBuild(archiveTotalsPassIntervalMs()); })
    .catch(() => { if (running === s && !s.fenced) scheduleArchiveTotalsStartupBuild(archiveTotalsPassIntervalMs()); });
}

/** Whether the rows the resolution let loose were applied without the appender freezing again, which a resolution never assumes. */
async function drainHeld(s: Running, refreezesBefore: number): Promise<boolean> {
  if (s.refreezes !== refreezesBefore) return false;
  const abort = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  s.drainStop = () => abort.abort();
  const settled = await Promise.race([
    heldLedgerAppendsDrained(abort.signal).then(() => !abort.signal.aborted),
    new Promise<boolean>(resolve => { s.drainWait = () => resolve(false); abort.signal.addEventListener("abort", () => resolve(false), { once: true }); }),
    new Promise<boolean>(resolve => { deadline = setTimeout(() => resolve(false), OWED_ATTEMPT_MS); deadline.unref?.(); }),
  ]);
  clearTimeout(deadline);
  abort.abort();
  s.drainWait = s.drainStop = undefined;
  return settled && s.refreezes === refreezesBefore && !heldLedgerAppends().fence;
}

/** Resolve an unknown result to a proved one. True when a trim may follow. */
async function resolve(s: Running): Promise<boolean> {
  s.activity = "resolving";
  const refreezesBefore = s.refreezes;
  const outcome = await runLedgerTrimResolution({ home: s.home }, s.frozenOwed ? { ...testOptions, attemptMs: OWED_ATTEMPT_MS } : testOptions);
  if (running !== s) return false;
  const advanced = outcome.kind === "finished" ? outcome.publication.epoch : outcome.kind === "nothing-pending" || outcome.kind === "aborted" ? outcome.epoch : undefined;
  // A result that arrives once the ledger is fenced changes nothing but the epoch it proved.
  if (s.fenced) { if (advanced !== undefined) s.epoch = Math.max(s.epoch, advanced); return false; }
  switch (outcome.kind) {
    case "finished":
      s.lastTrim = undefined;
      s.epoch = outcome.publication.epoch;
      buildTotalsFor(s, outcome.publication.segment.segmentId);
      break;
    case "nothing-pending":
    case "aborted":
      if (outcome.epoch > s.epoch) { s.lastTrim = undefined; buildTotalsFor(s, undefined); }
      s.epoch = outcome.epoch;
      break;
    case "appender-frozen":
      defer(s, "appender-frozen");
      return false;
    case "cutover-uncertain":
      fence(s, "cutover-uncertain");
      return false;
    case "refused": {
      const reason = closedReason(outcome.refusal);
      if (reason === "cancelled") return false;
      if (reason !== undefined && FENCING_REASONS.includes(reason)) fence(s, reason);
      else defer(s, reason ?? "worker-failed");
      return false;
    }
  }
  // Only the drain that this resolution started can say the appender is usable; a freeze the listener reported meanwhile stays owed.
  if (s.frozenOwed || heldLedgerAppends().fence) {
    const held = await drainHeld(s, refreezesBefore);
    if (running !== s || s.fenced) return false;
    if (!held) { s.frozenOwed = true; defer(s, "appender-frozen"); return false; }
  }
  s.frozenOwed = false;
  // Cleanup of a staging file after a proved abort keeps trims and expiry waiting; it says nothing about appends.
  if (outcome.kind === "aborted" && outcome.cleanup === "outstanding") { defer(s, "cleanup-outstanding"); return false; }
  s.unresolved = false;
  s.deferral = undefined;
  s.bytes = statBytes();
  return true;
}

/** Results that may have left an operation behind: the worker is asked what happened before any new trim. */
const OWES_RESOLUTION: readonly UsageLedgerStartupReason[] = ["worker-failed", "attempt-timeout", "operation-unresolved", "cleanup-outstanding"];

function settleTrim(s: Running, outcome: LedgerTrimOutcome): void {
  if (s.fenced) { if (outcome.kind === "published") s.epoch = outcome.publication.epoch; return; }
  switch (outcome.kind) {
    case "unchanged":
      s.bytes = outcome.bytes;
      recovered(s);
      return;
    case "published": {
      const { publication, prefixBytes, successorBytes, durationMs } = outcome;
      s.epoch = publication.epoch;
      // One stat per published cut: rows that landed during the cutover are already in the new file.
      s.bytes = statBytes() ?? successorBytes;
      s.lastTrim = { epoch: publication.epoch, sourceBytes: prefixBytes + successorBytes, archivedBytes: prefixBytes, liveBytes: successorBytes, durationMs };
      recovered(s);
      buildTotalsFor(s, publication.segment.segmentId);
      return;
    }
    case "trim-unresolved":
    case "cutover-uncertain":
      s.unresolved = true;
      // The appender stays frozen under an unknown result: the resolution runs at once. With appends open it waits the ordinary backoff, so a failure that repeats is not retried every tick.
      if (heldLedgerAppends().fence) owe(s, outcome.kind === "trim-unresolved" ? "trim-unresolved" : "cutover-uncertain");
      else defer(s, outcome.kind === "trim-unresolved" ? "trim-unresolved" : "cutover-uncertain");
      return;
    case "deferred": {
      if (outcome.reason === "cancelled") return;
      // Assigning the engine's own union to the closed inventory fails to compile when the engine adds a code the inventory lacks.
      const reason: UsageLedgerStartupReason = outcome.reason;
      if (OWES_RESOLUTION.includes(reason) || outcome.cleanup === "outstanding") s.unresolved = true;
      if (FENCING_REASONS.includes(reason)) fence(s, reason);
      else defer(s, reason);
    }
  }
}

async function attempt(): Promise<void> {
  const s = running;
  if (!s || s.fenced || s.inFlight) return;
  if (timing.nowMs() < (s.frozenOwed ? s.proofDueAt : s.notBefore)) return arm();
  if (heldLedgerAppends().journalLost) return fence(s, "journal-lost");
  s.inFlight = true;
  try {
    if (s.unresolved && (!(await resolve(s)) || timing.nowMs() < s.notBefore)) return;
    if (running !== s || s.fenced || !usageLedgerLimitApplies(limit) || s.bytes === undefined || s.bytes <= limit) return;
    s.activity = "trimming";
    settleTrim(s, await runLedgerTrim({ home: s.home, maxBytes: limit, maxPrefixBytes: timing.prefixCapBytes }, testOptions));
  } catch (error) {
    if (running !== s || s.fenced) return;
    // The worker's failure is not a result: whatever it was doing may have left an operation, so resolve before trying again.
    s.unresolved = true;
    defer(s, "worker-failed");
    console.warn(`[usage-retention] a ledger maintenance attempt failed (${error instanceof Error ? error.name : "unknown"}); it will be resolved before the next trim`);
  } finally {
    s.inFlight = false;
    s.activity = "idle";
    if (running === s && !s.fenced) {
      // A drain write that failed right after a resume refroze the appender while this attempt was still running.
      if (heldLedgerAppends().fence && !s.frozenOwed) owe(s, "appender-frozen");
      arm();
      resumeExpiry(s);
    }
  }
}

/** The one timer slot that expiry and its paused-home reconcile share: whatever it held is cleared before it is set. */
function armSlot(delayMs: number, fire: () => Promise<void>): void {
  if (expiryTimer) clearTimeout(expiryTimer);
  const due = timing.nowMs() + delayMs;
  if (running) running.expiry.nextAtMs = due;
  expiryTimer = sleepUntil(due, () => { expiryTimer = null; void fire(); });
}

function armExpiry(delayMs: number): void {
  const s = running;
  if (!s || s.fenced || s.expiryRunning || !usageLedgerLimitApplies(limit)) return;
  armSlot(delayMs, expire);
}

/** The proof returned: a pass that came due during the gap runs now. */
function resumeExpiry(s: Running): void {
  if (!s.expiryOwed || !proofCurrent(s)) return;
  s.expiryOwed = false;
  armExpiry(0);
}

/** One pass at a time. Continue a due backlog at the first retry interval and check an idle archive daily. */
async function expire(): Promise<void> {
  const s = running;
  if (!s || s.fenced || s.expiryRunning || !usageLedgerLimitApplies(limit)) return;
  delete s.expiry.nextAtMs;
  if (!proofCurrent(s)) { s.expiryOwed = true; return; }
  s.expiryRunning = true;
  let next: number;
  try {
    const outcome = await runArchiveExpiry({ home: s.home, permitted: () => running === s && !s.fenced && !s.unresolved && usageLedgerLimitApplies(limit) }, testOptions);
    if (running !== s || s.fenced) return;
    if (outcome.kind === "settled") {
      s.expiryStep = 0;
      const obstruction: UsageLedgerStartupReason | undefined = outcome.obstruction;
      if (obstruction) s.expiry.deferredReason = obstruction; else delete s.expiry.deferredReason;
      next = outcome.moreDue ? jittered(timing.expiryRetryMs[0] ?? MINUTE_MS) : timing.expiryIdleMs;
    } else {
      const reason: UsageLedgerStartupReason = outcome.reason;
      s.expiry.deferredReason = reason;
      next = jittered(stepDelay(timing.expiryRetryMs, s.expiryStep++));
    }
  } catch {
    if (running !== s || s.fenced) return;
    s.expiry.deferredReason = "worker-failed";
    next = jittered(stepDelay(timing.expiryRetryMs, s.expiryStep++));
  } finally {
    s.expiryRunning = false;
  }
  // A paused home still finishes any deletion recorded before permission was withdrawn.
  const first = s.expiryFirstPending;
  s.expiryFirstPending = false;
  if (!usageLedgerLimitApplies(limit)) { void reconcile(); return; }
  if (s.unresolved) { s.expiryOwed = true; return; }
  armExpiry(first ? timing.expiryFirstMs : next);
}

const RECONCILE_DONE: readonly UsageLedgerStartupReason[] = ["cancelled", "lease-not-held", "catalog-refused", "clock-untrusted"];

/** A paused home finishes a deletion the catalog already recorded; the pass holds no permission to retire anything new. Retried until nothing is left to finish. It counts as the running expiry pass, so a limit set while it runs arms nothing and the ordinary first pass follows it. */
async function reconcile(): Promise<void> {
  const s = running;
  if (!s || s.fenced || s.expiryRunning || usageLedgerLimitApplies(limit)) return;
  s.expiryRunning = true;
  let again = false;
  try {
    const outcome = await runArchiveExpiry({ home: s.home, permitted: () => false }, testOptions);
    const reason: UsageLedgerStartupReason | undefined = outcome.kind === "deferred" ? outcome.reason : undefined;
    again = reason !== undefined && !RECONCILE_DONE.includes(reason);
  } catch { again = true; } finally { s.expiryRunning = false; }
  if (running !== s || s.fenced) return;
  if (usageLedgerLimitApplies(limit)) { s.expiryFirstPending = false; armExpiry(timing.expiryFirstMs); } else if (again) armSlot(jittered(stepDelay(timing.expiryRetryMs, s.reconcileStep++)), reconcile);
}

function armCompression(delayMs: number): void {
  const s = running;
  if (!s || s.fenced || s.compressionRunning || compressTimer) return;
  compressTimer = sleepUntil(timing.nowMs() + delayMs, () => { compressTimer = null; void compressLegacyStep(); });
}

/** Resolve once any in-flight legacy archive compression pass has finished unwinding and closing file descriptors. */
export function settleArchiveCompression(): Promise<void> {
  return compressionFlight ?? Promise.resolve();
}

/** Progressively compress one uncompressed legacy `usage-archive/` segment per tick, keeping the event loop responsive. */
async function compressLegacyStep(): Promise<void> {
  const s = running;
  if (!s || s.fenced || s.compressionRunning) return;
  const stepDelayMs = timing.compressIntervalMs ?? DEFAULT_ARCHIVE_COMPRESS_INTERVAL_MS;
  if (compressionFlight || s.unresolved || s.activity !== "idle" || s.expiryRunning) { armCompression(stepDelayMs); return; }
  const abort = new AbortController();
  s.compressionAbort = abort;
  s.compressionRunning = true;
  let remaining = 0;
  const gen = ++compressionGeneration;
  const flight = (async () => {
    try {
      const outcome = await migrateNextLegacyArchiveSegment(s.home, {
        signal: abort.signal,
        shouldContinue: () => {
          if (running !== s || s.fenced) throw abort.signal.reason ?? new DOMException("Aborted", "AbortError");
        },
        skip: s.failedCompressions,
      });
      if (running !== s || s.fenced || abort.signal.aborted) return;
      remaining = outcome.remaining;
      if (outcome.kind === "failed") {
        s.failedCompressions.add(outcome.segment);
        console.warn(`[usage-archive] skipping compression of ${outcome.segment}: ${outcome.error}`);
      }
    } catch (error) {
      if (!abort.signal.aborted && running === s && !s.fenced) {
        console.warn(`[usage-archive] archive compression pass failed (${error instanceof Error ? error.message : String(error)})`);
      }
    } finally {
      s.compressionAbort = undefined;
      s.compressionRunning = false;
      if (compressionGeneration === gen) compressionFlight = undefined;
    }
    if (running === s && !s.fenced && remaining > 0) armCompression(stepDelayMs);
  })();
  compressionFlight = flight;
  await flight;
}

function clearTrimAndExpiryTimers(): void {
  if (trimTimer) clearTimeout(trimTimer);
  if (expiryTimer) clearTimeout(expiryTimer);
  trimTimer = null;
  expiryTimer = null;
}

function clearTimers(): void {
  clearTrimAndExpiryTimers();
  if (compressTimer) clearTimeout(compressTimer);
  compressTimer = null;
}

/** A row landed at `endOffset` in the live file: the ledger is that long. Called on the append's turn, so it only records and arms. */
function noteLanded(endOffset?: number): void {
  if (!running || endOffset === undefined) return;
  running.bytes = endOffset;
  arm();
}

/** Start scheduling a bound home whose startup is proved, with the size and epoch the worker observed. */
export function startUsageLedgerScheduler(home: string, proved: { bytes: number; epoch: number }, fenceLedger: (reason: UsageLedgerStartupReason) => void): void {
  stopUsageLedgerScheduler();
  const s: Running = {
    home, fence: fenceLedger, bytes: proved.bytes, epoch: proved.epoch, activity: "idle", inFlight: false, unresolved: false,
    retryStep: 0, notBefore: 0, deferral: undefined, fenced: false, lastTrim: undefined, expiryStep: 0, expiryOwed: false, frozenOwed: false, refreezes: 0, drainWait: undefined, drainStop: undefined, proofDueAt: 0, expiryRunning: false, expiryFirstPending: false, compressionRunning: false, compressionAbort: undefined, failedCompressions: new Set(), reconcileStep: 0, expiry: {},
  };
  running = s;
  setUsageLedgerAppendHook(noteLanded);
  setLedgerAppenderListener({
    // A confirmed journal loss fences at once, not at the next attempt.
    journalLost: () => { if (running === s && !s.fenced) fence(s, "journal-lost"); },
    // An appender frozen again while no trim is running (a refused resume, a failed drain write) is resolved before turns go on.
    refrozen: () => {
      if (running !== s || s.fenced) return;
      s.refreezes += 1;
      s.drainWait?.();
      if (s.activity !== "trimming") owe(s, "appender-frozen");
    },
  });
  arm();
  if (usageLedgerLimitApplies(limit)) armExpiry(timing.expiryFirstMs);
  // A deletion the catalog already recorded is finished even with no limit; the pass is given no permission to retire anything new.
  else void reconcile();
  armCompression(timing.compressFirstMs ?? DEFAULT_ARCHIVE_COMPRESS_FIRST_MS);
}

/** The only place a running trim is cancelled: the owner's last stop. */
export function stopUsageLedgerScheduler(): void {
  const wasRunning = running !== undefined;
  running?.compressionAbort?.abort();
  running?.drainStop?.();
  running = undefined;
  clearTimers();
  setUsageLedgerAppendHook(null);
  setLedgerAppenderListener(null);
  if (wasRunning) { withdrawArchiveExpiry(); cancelLedgerTrim(); }
}

/**
 * Install or change the limit. On a bound home a new limit applies from the next attempt, and clearing it prevents the next trim and
 * the next expiry pass. An attempt that is running finishes with the limit it started with (a trim cannot be undone after its rename), a resolution that is owed still
 * runs, and an expiry pass stops retiring further segments.
 */
export function setUsageLedgerSchedulerLimit(maxBytes: number | undefined): void {
  const changed = maxBytes !== limit;
  const was = usageLedgerLimitApplies(limit);
  limit = maxBytes;
  const s = running;
  if (!s || s.fenced) return;
  if (changed) recovered(s);
  if (!usageLedgerLimitApplies(limit)) {
    clearTrimAndExpiryTimers();
    s.expiry = {};
    s.expiryOwed = false;
    s.expiryFirstPending = false;
    withdrawArchiveExpiry();
    void reconcile();
    arm();
    return;
  }
  s.bytes ??= statBytes();
  if (trimTimer) { clearTimeout(trimTimer); trimTimer = null; }
  arm();
  // A pass that is running arms nothing: it schedules the next one itself when it ends.
  if (!was) { if (s.expiryRunning) s.expiryFirstPending = true; else armExpiry(timing.expiryFirstMs); }
  resumeExpiry(s);
}

/** Memory only: nothing here reads a file. */
export function usageLedgerSchedulerState(): {
  running: boolean; activity: "idle" | "trimming" | "resolving"; deferral?: UsageLedgerStartupReason; epoch?: number;
  lastTrim?: UsageLedgerRetentionStatus["lastTrim"]; expiry?: UsageLedgerRetentionStatus["expiry"];
} {
  const s = running;
  if (!s) return { running: false, activity: "idle" };
  return {
    running: true, activity: s.unresolved ? "resolving" : s.activity, epoch: s.epoch,
    ...(s.deferral === undefined ? {} : { deferral: s.deferral }),
    ...(s.lastTrim === undefined ? {} : { lastTrim: s.lastTrim }),
    ...(usageLedgerLimitApplies(limit) && !s.fenced ? { expiry: { ...s.expiry } } : {}),
  };
}
