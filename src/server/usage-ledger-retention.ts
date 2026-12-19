/**
 * Runtime owner for the opt-in usage-ledger size limit (#5063): the one startup call, the admission slot it opens, the reader
 * refusal while the ledger is unproved, and the status. The trim and expiry schedule is `usage-ledger-scheduler.ts`, started
 * here once a bound home is proved and stopped with the last hold.
 */
import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import { usageBindingMarkerPresent } from "../lib/config-ownership-removal";
import { activateFencedLedgerAppends, heldLedgerAppends } from "../usage/ledger-append";
import { sweepLegacyVersionedFilterIndexes } from "../usage/filter-index";
import { currentUsageLogRevision, flushUsageLedgerAppends, setPlainUsageAppendWorkerEnabled, usageLedgerAppendFailureStats, usageLogPath } from "../usage/log";
import { cancelLedgerTrim, runLedgerStartup, settleLedgerTrim, usageLedgerLimitApplies, type LedgerTrimTestOptions } from "../usage/ledger-retention";
import {
  USAGE_LEDGER_STARTUP_REASONS, usageLedgerStartupReasonIsTransient, type UsageLedgerDiskSample, type UsageLedgerRetentionStatus, type UsageLedgerStartupReason,
} from "../usage/retention-contract";
import { usageArchiveDirectory } from "../usage/archive-segments";
import { onSpendLedgerOwnerReleased } from "../lib/spend-ledger-owner";
import { hydrateLocatedRequestLogs, hydrateRequestLogsFromDisk } from "./request-log";
import { setCatalogTotalsAdmitted, setUsageLedgerAdmissionStatus, usageLedgerAdmissionStatus } from "../usage/ledger-admission";
import { scheduleArchiveTotalsStartupBuild, setArchiveTotalsTestOptions, settleArchiveTotalsPass, stopArchiveTotalsStartupBuild } from "./usage-archive-totals-schedule";
import {
  configuredUsageLedgerMaxBytes, setSchedulerTesting, setUsageLedgerSchedulerLimit, settleArchiveCompression,
  startUsageLedgerScheduler, stopUsageLedgerScheduler, usageLedgerSchedulerState, type SchedulerTiming,
} from "./usage-ledger-scheduler";

/** Install or update the limit: a bound home acts on it at once, an unbound one reports `restart-required` until the next start binds it. */
export function setUsageLedgerRetention(maxBytes: number | undefined): void {
  setUsageLedgerSchedulerLimit(maxBytes);
}

interface StartupState {
  readonly phase: "starting" | "idle" | "fenced";
  readonly reason?: UsageLedgerStartupReason;
}

/** Undefined on a home with no binding and no applicable limit: nothing was inspected, so nothing is reported. */
let startup: StartupState | undefined;
/** Bumped by a stop, a timeout or a new owner, so a startup that finishes after it changes nothing. */
let startupGeneration = 0;
let startupTurn: ReturnType<typeof setImmediate> | null = null;
let decisionTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: { readonly timer: ReturnType<typeof setTimeout>; readonly wake: () => void } | null = null;
/** The one owner per process: servers of the same home share it, and only the last stop cancels it. */
let holder: { readonly home: string; refs: number } | undefined;
/** Whether this process activated the fenced appender for the home the owner serves. */
let boundActivated = false;
let boundWatchRegistered = false;
let lastStopExited = true;
/** Matches `shutdownTimeoutMs`'s default: the longest a stop waits for the startup worker before releasing its own lease reference. */
const DEFAULT_STOP_DEADLINE_MS = 5_000;

const STARTUP_TIMING = {
  /** Delays between attempts at a transient refusal, then `steadyDelayMs`, until `retryBudgetMs` in total has passed. */
  retryDelaysMs: [1_000, 2_000, 5_000] as readonly number[], steadyDelayMs: 10_000, retryBudgetMs: 5 * 60_000,
  /** With no outcome after this long the ledger is fenced; the worker is left to finish or be cancelled by stop. */
  decisionMs: 5 * 60_000,
};
let startupTiming = STARTUP_TIMING;

/** Worker factory, deadlines and retry timing for tests that run startup against a probe-patched worker; production never sets them. */
let startupTestOptions: LedgerTrimTestOptions | undefined;
export function setUsageLedgerStartupTestOptions(options: LedgerTrimTestOptions | undefined, timing?: Partial<typeof STARTUP_TIMING> & Partial<SchedulerTiming> & { totalsStartupDelayMs?: number; totalsIntervalMs?: number }): void {
  startupTestOptions = options;
  startupTiming = { ...STARTUP_TIMING, ...timing };
  setSchedulerTesting(options, timing);
  setArchiveTotalsTestOptions(options, { ...(timing?.totalsStartupDelayMs === undefined ? {} : { startupDelayMs: timing.totalsStartupDelayMs }), ...(timing?.totalsIntervalMs === undefined ? {} : { intervalMs: timing.totalsIntervalMs }) });
}

const closedReason = (reason: string | undefined): UsageLedgerStartupReason =>
  USAGE_LEDGER_STARTUP_REASONS.find(known => known === reason) ?? "startup-refused";

function clearStartupTimers(): void {
  if (startupTurn !== null) clearImmediate(startupTurn);
  startupTurn = null;
  if (decisionTimer !== null) clearTimeout(decisionTimer);
  decisionTimer = null;
  if (retryTimer !== null) { clearTimeout(retryTimer.timer); retryTimer.wake(); }
  retryTimer = null;
}

function fenceUsageLedger(reason: UsageLedgerStartupReason): void {
  clearStartupTimers();
  startup = { phase: "fenced", reason };
  setUsageLedgerAdmissionStatus("failed");
  console.warn(`[usage-retention] the usage ledger was fenced (${reason}); usage rows are refused and no plain writer takes over`);
}

/** Resolves true after `delayMs`, false when a stop or timeout cut it short. */
function pause(delayMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const entry = { timer: setTimeout(() => { retryTimer = null; resolve(true); }, delayMs), wake: () => resolve(false) };
    entry.timer.unref?.();
    retryTimer = entry;
  });
}

/** A late release of the lease leaves a bound home with no appender: rows are refused, never written by a plain one. */
function watchBoundAppender(): void {
  if (boundWatchRegistered) return;
  boundWatchRegistered = true;
  onSpendLedgerOwnerReleased(() => { if (boundActivated) setUsageLedgerAdmissionStatus("failed"); });
}

async function runStartup(home: string, allowBind: boolean, generation: number): Promise<void> {
  const began = Date.now();
  try {
    for (let attempt = 0; ; attempt++) {
      const outcome = await runLedgerStartup({ home, allowBind }, startupTestOptions);
      if (generation !== startupGeneration) return;
      if (outcome.kind === "refused") {
        const reason = closedReason(outcome.reason);
        const delay = startupTiming.retryDelaysMs[attempt] ?? startupTiming.steadyDelayMs;
        if (!usageLedgerStartupReasonIsTransient(reason) || Date.now() - began + delay > startupTiming.retryBudgetMs) return fenceUsageLedger(reason);
        // The previous worker has exited before this point: `runLedgerStartup` returns only after it.
        if (!(await pause(delay)) || generation !== startupGeneration) return;
        continue;
      }
      if (outcome.kind === "bound") {
        // The grant the run issued is for exactly this binding object; the appender is installed before any row is accepted.
        activateFencedLedgerAppends(outcome.binding, { asyncWorker: true });
        boundActivated = true;
        watchBoundAppender();
        hydrateLocatedRequestLogs(outcome.tail);
        startup = { phase: "idle" };
        const { resolution } = outcome;
        startUsageLedgerScheduler(home, {
          bytes: outcome.sample.currentBytes, epoch: resolution.kind === "finished" ? resolution.publication.epoch : resolution.epoch,
        }, fenceUsageLedger);
        // The pass that the background lifecycle armed may have run before the catalog was ready; this one cannot.
        scheduleArchiveTotalsStartupBuild();
      } else {
        setPlainUsageAppendWorkerEnabled(true);
        hydrateRequestLogsFromDisk();
        startup = { phase: "idle", ...(outcome.reason === undefined ? {} : { reason: closedReason(outcome.reason) }) };
      }
      clearStartupTimers();
      setUsageLedgerAdmissionStatus("ready");
      return;
    }
  } catch {
    if (generation === startupGeneration) fenceUsageLedger("startup-refused");
  }
}

/**
 * The one startup call for the usage ledger's retention, made before any listener exists. A home with no archive binding
 * marker and no applicable limit takes today's path unchanged: plain appender, ring hydrated from disk, nothing loaded. Any
 * other home (a marker of any state, or a limit that would bind) holds the data plane at `pending` and is resolved, replayed
 * and activated by the worker on a later turn; an existing binding is handled even when the limit is unset. A second start
 * for a home already started joins the existing state and changes nothing.
 */
export function startUsageLedgerRetention(home: string, maxBytes: number | undefined): void {
  if (holder?.home === home) { holder.refs += 1; return; }
  // Another home cannot reach here while the lease is held (its acquisition is refused first); a fresh owner replaces a stale one.
  holder = { home, refs: 1 };
  setCatalogTotalsAdmitted(true);
  clearStartupTimers();
  lastStopExited = true;
  boundActivated = false;
  setUsageLedgerSchedulerLimit(maxBytes);
  const allowBind = usageLedgerLimitApplies(maxBytes);
  sweepLegacyVersionedFilterIndexes(home);
  startup = undefined;
  const generation = ++startupGeneration;
  if (!allowBind && !usageBindingMarkerPresent(home)) {
    setPlainUsageAppendWorkerEnabled(true);
    setUsageLedgerAdmissionStatus("ready");
    hydrateRequestLogsFromDisk();
    return;
  }
  setUsageLedgerAdmissionStatus("pending");
  startup = { phase: "starting" };
  decisionTimer = setTimeout(() => {
    decisionTimer = null;
    if (generation !== startupGeneration) return;
    startupGeneration += 1;
    fenceUsageLedger("startup-timeout");
  }, startupTiming.decisionMs);
  decisionTimer.unref?.();
  startupTurn = setImmediate(() => {
    startupTurn = null;
    void runStartup(home, allowBind, generation);
  });
}

/** Whether the last stop saw the retention worker exit within its bound; a restart that cannot say so hands the lease over through the parent's exit. */
export function usageLedgerStopWasClean(): boolean {
  return lastStopExited;
}

/**
 * Release this server's hold on the retention owner. The last hold for the home stops scheduling, cancels the worker, and waits
 * for it to exit, so the lease the caller releases next cannot be the last reference while a worker still mutates. The wait is
 * bounded by `deadlineMs` (the shutdown deadline): past it the worker's own lease reference keeps the home owned until it exits,
 * and the result is false. Admission is left as it is until the caller has stopped its listeners.
 */
export async function stopUsageLedgerRetention(deadlineMs: number = DEFAULT_STOP_DEADLINE_MS): Promise<boolean> {
  if (holder && --holder.refs > 0) return true;
  holder = undefined;
  startupGeneration += 1;
  clearStartupTimers();
  stopUsageLedgerScheduler();
  stopArchiveTotalsStartupBuild();
  setCatalogTotalsAdmitted(false);
  cancelLedgerTrim();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const startedAt = Date.now();
  const settled = await Promise.race([
    Promise.all([settleLedgerTrim(), settleArchiveTotalsPass(), settleArchiveCompression()]).then(() => true),
    new Promise<boolean>(resolve => { deadline = setTimeout(() => resolve(false), Math.max(0, deadlineMs)); }),
  ]);
  clearTimeout(deadline);
  const remainingMs = Math.max(0, deadlineMs - (Date.now() - startedAt));
  await flushUsageLedgerAppends(remainingMs);
  setPlainUsageAppendWorkerEnabled(false);
  lastStopExited = settled;
  if (!settled) console.warn(`[usage-retention] the retention worker had not exited ${deadlineMs} ms after stop; its lease reference keeps the home owned until it does`);
  return settled;
}

const READER_PATHS: readonly { readonly path: string; readonly children: boolean }[] = [
  { path: "/api/usage", children: true },
  { path: "/api/request-history", children: true },
  { path: "/api/logs", children: false },
  { path: "/api/debug/usage-logs", children: false },
];

/**
 * The management readers of the ledger and of the Logs ring seeded from it answer 503 until startup has proved the ledger,
 * so no figure is served from a ledger that is still being resolved or that was refused. `starting` asks for a retry.
 */
export function usageLedgerReaderRefusal(method: string, pathname: string): { readonly error: "usage_ledger_starting" | "usage_ledger_unavailable" } | null {
  const status = usageLedgerAdmissionStatus();
  if (status === "ready" || (method !== "GET" && method !== "HEAD")) return null;
  if (!READER_PATHS.some(entry => pathname === entry.path || (entry.children && pathname.startsWith(`${entry.path}/`)))) return null;
  return { error: status === "pending" ? "usage_ledger_starting" : "usage_ledger_unavailable" };
}

/** The settings panel polls; one statfs per directory per this interval is plenty for a quantity that moves by MB/minute. */
const DISK_SAMPLE_MAX_AGE_MS = 30_000;
const diskSamples = new Map<string, { at: number; sample: UsageLedgerDiskSample }>();

/** Free space of the filesystem under `directory`: where the live ledger is appended, or where the archive lives. */
function sampleDisk(directory: string, now = Date.now()): UsageLedgerDiskSample {
  const cached = diskSamples.get(directory);
  if (cached && now - cached.at >= 0 && now - cached.at < DISK_SAMPLE_MAX_AGE_MS) return cached.sample;
  const sampledAt = new Date(now).toISOString();
  let sample: UsageLedgerDiskSample;
  try {
    const stats = statfsSync(directory);
    const available = Number(stats.bavail) * Number(stats.bsize);
    sample = Number.isSafeInteger(available) && available >= 0
      ? { availableBytes: available, sampledAt }
      : { availableBytes: null, sampledAt, unknownReason: "invalid-statfs" };
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    sample = { availableBytes: null, sampledAt, unknownReason: typeof code === "string" ? code : "statfs-failed" };
  }
  diskSamples.set(directory, { at: now, sample });
  return sample;
}

export function resetUsageLedgerDiskSampleForTests(): void {
  diskSamples.clear();
}

function safeCurrentUsageLogBytes(): number {
  try {
    return currentUsageLogRevision()?.size ?? 0;
  } catch {
    return 0;
  }
}

/** `active` while a bound home's scheduler runs, `paused` once its limit is cleared, `deferred` (with why) when a limit cannot be enforced now. */
function enforcementOf(maxBytes: number | undefined, deferral: UsageLedgerStartupReason | undefined): Pick<UsageLedgerRetentionStatus, "enforcement" | "reason"> {
  if (!usageLedgerLimitApplies(maxBytes)) return boundActivated ? { enforcement: "paused" } : {};
  if (startup?.phase === "fenced") return { enforcement: "deferred", ...(startup.reason === undefined ? {} : { reason: startup.reason }) };
  if (!boundActivated) return startup?.phase === "starting" ? {} : { enforcement: "deferred", reason: startup?.reason ?? "restart-required" };
  return deferral === undefined ? { enforcement: "active" } : { enforcement: "deferred", reason: deferral };
}

/** Everything here comes from memory except the two 30-second statfs samples. */
export function usageLedgerRetentionStatus(maxBytes: number | undefined = configuredUsageLedgerMaxBytes()): UsageLedgerRetentionStatus {
  const scheduler = usageLedgerSchedulerState();
  const bound = boundActivated && scheduler.running;
  const held = heldLedgerAppends();
  const enforcement = enforcementOf(maxBytes, scheduler.deferral);
  const reason = enforcement.reason ?? scheduler.deferral ?? startup?.reason;
  const phase = startup?.phase === "idle" && scheduler.activity !== "idle" ? scheduler.activity : startup?.phase;
  return {
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    currentBytes: safeCurrentUsageLogBytes(),
    ...(enforcement.enforcement === undefined ? {} : { enforcement: enforcement.enforcement }),
    ...(phase === undefined ? {} : { phase }),
    ...(reason === undefined ? {} : { reason }),
    ...(bound && scheduler.epoch !== undefined ? { publicationEpoch: scheduler.epoch } : {}),
    disk: sampleDisk(dirname(usageLogPath())),
    ...(bound ? { archiveDisk: sampleDisk(usageArchiveDirectory()) } : {}),
    ...(bound ? { journal: { rows: held.rows, bytes: held.bytes, lost: held.journalLost } } : {}),
    ...(scheduler.lastTrim ? { lastTrim: scheduler.lastTrim } : {}),
    ...(scheduler.expiry ? { expiry: scheduler.expiry } : {}),
    appendFailures: usageLedgerAppendFailureStats(),
  };
}
