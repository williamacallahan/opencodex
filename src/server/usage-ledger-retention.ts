/**
 * Runtime owner for the opt-in usage-ledger size limit (#5063).
 *
 * The trim in `src/usage/ledger-retention.ts` is suspended until the archive catalog can publish a
 * trimmed prefix and the new live ledger in one durable decision (structure/usage-archive.md,
 * "Suspended trim"). A configured limit is still stored and reported, and an append that crosses it
 * still schedules one check off the request's turn, which warns once per process that the ledger is
 * being kept whole. Nothing is trimmed, so no ledger reader needs invalidating.
 */
import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import { usageBindingMarkerPresent } from "../lib/config-ownership-removal";
import { activateFencedLedgerAppends } from "../usage/ledger-append";
import { currentUsageLogRevision, setUsageLedgerAppendHook, usageLedgerAppendFailureStats, usageLogPath } from "../usage/log";
import {
  cancelLedgerTrim, enforceUsageLedgerSizeLimit, runLedgerStartup, settleLedgerTrim, usageLedgerLimitApplies, type LedgerTrimTestOptions,
} from "../usage/ledger-retention";
import {
  USAGE_LEDGER_STARTUP_REASONS, usageLedgerStartupReasonIsTransient, type UsageLedgerDiskSample, type UsageLedgerRetentionStatus, type UsageLedgerStartupReason,
} from "../usage/retention-contract";
import { onSpendLedgerOwnerReleased } from "../lib/spend-ledger-owner";
import { hydrateLocatedRequestLogs, hydrateRequestLogsFromDisk } from "./request-log";
import { setUsageLedgerAdmissionStatus, usageLedgerAdmissionStatus } from "../usage/ledger-admission";

let configuredMaxBytes: number | undefined;
let scheduledEnforcement: ReturnType<typeof setTimeout> | null = null;
let suspensionWarned = false;

/** Appends only schedule the check, in one coalesced, unref'd timer, so the crossing request never pays for it. */
const ENFORCEMENT_DELAY_MS = 1_000;

function enforceNow(): void {
  try {
    const result = enforceUsageLedgerSizeLimit(configuredMaxBytes);
    if (result.kind === "deferred" && !suspensionWarned) {
      suspensionWarned = true;
      console.warn(
        `[usage-retention] the usage ledger is ${result.currentBytes} bytes, over its ${configuredMaxBytes}-byte limit; trimming is suspended until the archive can publish trimmed rows safely, so the ledger is kept whole`,
      );
    }
  } catch (error) {
    // Never fail a request because the limit could not be checked.
    console.warn(
      `[usage-retention] could not check the usage ledger size limit: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function safeCurrentUsageLogBytes(): number {
  try {
    return currentUsageLogRevision()?.size ?? 0;
  } catch {
    return 0;
  }
}

function scheduleEnforcement(): void {
  if (scheduledEnforcement !== null || suspensionWarned || configuredMaxBytes === undefined) return;
  if (safeCurrentUsageLogBytes() <= configuredMaxBytes) return;
  scheduledEnforcement = setTimeout(() => {
    scheduledEnforcement = null;
    enforceNow();
  }, ENFORCEMENT_DELAY_MS);
  scheduledEnforcement.unref?.();
}

/** Install or update the policy. `undefined` removes the hook entirely. */
export function setUsageLedgerRetention(maxBytes: number | undefined): void {
  // The once-per-process warning re-arms only when the limit actually changes.
  if (maxBytes !== configuredMaxBytes) suspensionWarned = false;
  configuredMaxBytes = maxBytes;
  if (scheduledEnforcement !== null) {
    clearTimeout(scheduledEnforcement);
    scheduledEnforcement = null;
  }
  setUsageLedgerAppendHook(maxBytes === undefined ? null : scheduleEnforcement);
  if (maxBytes !== undefined) scheduleEnforcement();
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
export function setUsageLedgerStartupTestOptions(options: LedgerTrimTestOptions | undefined, timing?: Partial<typeof STARTUP_TIMING>): void {
  startupTestOptions = options;
  startupTiming = { ...STARTUP_TIMING, ...timing };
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
  console.warn(`[usage-retention] the usage ledger was refused at startup (${reason}); usage rows are refused and no plain writer takes over`);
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
        activateFencedLedgerAppends(outcome.binding);
        boundActivated = true;
        watchBoundAppender();
        hydrateLocatedRequestLogs(outcome.tail);
        startup = { phase: "idle" };
      } else {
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
  clearStartupTimers();
  lastStopExited = true;
  boundActivated = false;
  setUsageLedgerRetention(maxBytes);
  const allowBind = usageLedgerLimitApplies(maxBytes);
  startup = undefined;
  const generation = ++startupGeneration;
  if (!allowBind && !usageBindingMarkerPresent(home)) {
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
  if (scheduledEnforcement !== null) clearTimeout(scheduledEnforcement);
  scheduledEnforcement = null;
  setUsageLedgerAppendHook(null);
  cancelLedgerTrim();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    settleLedgerTrim().then(() => true),
    new Promise<boolean>(resolve => { deadline = setTimeout(() => resolve(false), Math.max(0, deadlineMs)); }),
  ]);
  clearTimeout(deadline);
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

/** The first minute after listen belongs to startup work and the first requests, not a segment scan. */
const ARCHIVE_TOTALS_STARTUP_DELAY_MS = 60_000;
/** Segments built per background pass, newest first. A build of a 100 MB segment takes a few seconds. */
export const ARCHIVE_TOTALS_PASS_SEGMENTS = 4;
/** Idle time between passes, so a backlog of hundreds of segments keeps the loop busy only briefly per pass. */
export const ARCHIVE_TOTALS_PASS_INTERVAL_MS = 5 * 60_000;
let archiveTotalsStartupTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Build totals for segments that have none (written before totals existed, a crash, a format bump),
 * starting a minute after the server starts serving, so the first archive read after a restart is not
 * all `pending`. Each pass builds at most {@link ARCHIVE_TOTALS_PASS_SEGMENTS} segments, newest first,
 * and re-arms after {@link ARCHIVE_TOTALS_PASS_INTERVAL_MS} while any remain. Scheduled from the
 * background lifecycle's startup run, beside the storage policy's; the timers are unref'd and the work
 * itself is a dynamic import, so startup pays one timer. A failed pass warns and does not re-arm.
 */
export function scheduleArchiveTotalsStartupBuild(
  delayMs = ARCHIVE_TOTALS_STARTUP_DELAY_MS,
  pass: { segments: number; intervalMs: number } = { segments: ARCHIVE_TOTALS_PASS_SEGMENTS, intervalMs: ARCHIVE_TOTALS_PASS_INTERVAL_MS },
): void {
  if (archiveTotalsStartupTimer) return;
  const generation = archiveTotalsPassGeneration;
  archiveTotalsStartupTimer = setTimeout(() => {
    void import("../usage/archive-query")
      .then(({ buildMissingArchiveTotals }) => buildMissingArchiveTotals(pass.segments))
      .then(remaining => {
        if (generation !== archiveTotalsPassGeneration) return;
        archiveTotalsStartupTimer = null;
        if (remaining > 0) scheduleArchiveTotalsStartupBuild(pass.intervalMs, pass);
      })
      .catch(error => {
        if (generation === archiveTotalsPassGeneration) archiveTotalsStartupTimer = null;
        // A cutover during the listing retires this pass only; the next one reads the successor.
        if (error instanceof Error && error.name === "UsageLedgerRebuildRequiredError") {
          if (generation === archiveTotalsPassGeneration) scheduleArchiveTotalsStartupBuild(pass.intervalMs, pass);
          return;
        }
        console.warn(`[usage-archive] hourly totals for existing segments could not be built: ${error instanceof Error ? error.message : String(error)}`);
      });
  }, delayMs);
  archiveTotalsStartupTimer.unref?.();
}

/** Bumped by a stop, so a pass already running when the lifecycle stops never re-arms. */
let archiveTotalsPassGeneration = 0;

export function stopArchiveTotalsStartupBuild(): void {
  archiveTotalsPassGeneration += 1;
  if (archiveTotalsStartupTimer) clearTimeout(archiveTotalsStartupTimer);
  archiveTotalsStartupTimer = null;
}

export function configuredUsageLedgerMaxBytes(): number | undefined {
  return configuredMaxBytes;
}

/** The settings panel polls; one statfs per this interval is plenty for a quantity that moves by MB/minute. */
const DISK_SAMPLE_MAX_AGE_MS = 30_000;
let diskSample: { directory: string; at: number; sample: UsageLedgerDiskSample } | null = null;

/** Free space where the live ledger is appended, not where the config or archive lives. */
function sampleLiveLedgerDisk(now = Date.now()): UsageLedgerDiskSample {
  const directory = dirname(usageLogPath());
  const cached = diskSample;
  if (cached && cached.directory === directory && now - cached.at >= 0 && now - cached.at < DISK_SAMPLE_MAX_AGE_MS) return cached.sample;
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
  diskSample = { directory, at: now, sample };
  return sample;
}

export function resetUsageLedgerDiskSampleForTests(): void {
  diskSample = null;
}

/** `enforcement: "suspended"` when the ledger is over an applicable limit that the suspended trim does not enforce. */
export function usageLedgerRetentionStatus(maxBytes: number | undefined = configuredMaxBytes): UsageLedgerRetentionStatus {
  const currentBytes = safeCurrentUsageLogBytes();
  return {
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    currentBytes,
    ...(usageLedgerLimitApplies(maxBytes) && currentBytes > maxBytes ? { enforcement: "suspended" as const } : {}),
    ...(startup ? { phase: startup.phase, ...(startup.reason === undefined ? {} : { reason: startup.reason }) } : {}),
    disk: sampleLiveLedgerDisk(),
    appendFailures: usageLedgerAppendFailureStats(),
  };
}
