/**
 * The background pass that builds hourly totals for archive segments that have none.
 *
 * One unref'd timer, scheduled from the background lifecycle and again once the retention owner has proved a bound home (a pass
 * that runs before the catalog is ready throws and would otherwise never run again), and woken after each published cut so the
 * new segment is summarized without waiting out the spacing between passes.
 */
import type { LedgerTrimTestOptions } from "../usage/ledger-retention";

/** The first minute after listen belongs to startup work and the first requests, not a segment scan. */
const ARCHIVE_TOTALS_STARTUP_DELAY_MS = 60_000;
/** Segments built per background pass, newest first. A build of a 100 MB segment takes a few seconds. */
export const ARCHIVE_TOTALS_PASS_SEGMENTS = 4;
/** Idle time between passes, so a backlog of hundreds of segments keeps the loop busy only briefly per pass. */
export const ARCHIVE_TOTALS_PASS_INTERVAL_MS = 5 * 60_000;

/** Worker factory for tests that build totals against the probe-patched worker; production never sets it. */
let testOptions: LedgerTrimTestOptions | undefined;
let startupDelayMs = ARCHIVE_TOTALS_STARTUP_DELAY_MS;
let passIntervalMs = ARCHIVE_TOTALS_PASS_INTERVAL_MS;
export function setArchiveTotalsTestOptions(options: LedgerTrimTestOptions | undefined, delays: { startupDelayMs?: number; intervalMs?: number } = {}): void {
  testOptions = options;
  startupDelayMs = delays.startupDelayMs ?? ARCHIVE_TOTALS_STARTUP_DELAY_MS;
  passIntervalMs = delays.intervalMs ?? ARCHIVE_TOTALS_PASS_INTERVAL_MS;
}
/** The ordinary spacing between passes, for a caller that wants an unfinished build retried by the pass. */
export const archiveTotalsPassIntervalMs = (): number => passIntervalMs;

interface Pass { segments: number; intervalMs: number }
const DEFAULT_PASS: Pass = { segments: ARCHIVE_TOTALS_PASS_SEGMENTS, intervalMs: ARCHIVE_TOTALS_PASS_INTERVAL_MS };

let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
/** A wake that arrived while a pass was running: the pass runs once more as soon as it ends. */
let wakeRequested = false;
/** A schedule request that arrived while a pass was running: that pass listed the archive before the work existed, so one more follows at the ordinary interval. */
let scheduleRequested = false;
let currentPass: Pass = DEFAULT_PASS;
/** Bumped by a stop, so a pass already running when the lifecycle stops never re-arms. */
let generation = 0;

function runPass(): void {
  const mine = generation;
  running = true;
  flight = import("../usage/archive-query")
    .then(({ buildMissingArchiveTotals }) => buildMissingArchiveTotals(currentPass.segments, undefined, testOptions))
    .then(remaining => {
      if (mine !== generation) return;
      running = false;
      timer = null;
      const again = wakeRequested;
      const scheduled = scheduleRequested;
      wakeRequested = false;
      scheduleRequested = false;
      if (remaining > 0 || again || scheduled) scheduleArchiveTotalsStartupBuild(again ? 0 : currentPass.intervalMs, currentPass);
    })
    .catch(error => {
      if (mine !== generation) return;
      running = false;
      timer = null;
      wakeRequested = false;
      scheduleRequested = false;
      // A pass that ran before the catalog was ready, or across a cutover, retries on the ordinary spacing.
      if (!(error instanceof Error && error.name === "UsageLedgerRebuildRequiredError")) {
        console.warn(`[usage-archive] hourly totals for existing segments could not be built: ${error instanceof Error ? error.message : String(error)}`);
      }
      scheduleArchiveTotalsStartupBuild(currentPass.intervalMs, currentPass);
    })
    .then(() => undefined);
}

/** The pass that is running, so a stop can wait for it; it submits no further build once the catalog queue is closed. */
let flight: Promise<void> | undefined;
export const settleArchiveTotalsPass = (): Promise<void> => flight ?? Promise.resolve();

/**
 * Build totals for segments that have none (written before totals existed, a crash, a format bump), starting a minute after the
 * server starts serving, so the first archive read after a restart is not all `pending`. Each pass builds at most
 * {@link ARCHIVE_TOTALS_PASS_SEGMENTS} segments, newest first, and re-arms after {@link ARCHIVE_TOTALS_PASS_INTERVAL_MS} while any
 * remain and after any failure. A call during a running pass requests another pass at the ordinary interval.
 */
export function scheduleArchiveTotalsStartupBuild(delayMs = startupDelayMs, pass: Pass = { segments: ARCHIVE_TOTALS_PASS_SEGMENTS, intervalMs: passIntervalMs }): void {
  if (running) { scheduleRequested = true; return; }
  if (timer) return;
  currentPass = pass;
  timer = setTimeout(() => { timer = null; runPass(); }, delayMs);
  timer.unref?.();
}

/** A cut was published: build its segment's totals now instead of at the next spaced pass. */
export function wakeArchiveTotalsBuild(): void {
  if (running) { wakeRequested = true; return; }
  if (timer) { clearTimeout(timer); timer = null; }
  scheduleArchiveTotalsStartupBuild(0, currentPass);
}

export function stopArchiveTotalsStartupBuild(): void {
  generation += 1;
  if (timer) clearTimeout(timer);
  timer = null;
  running = false;
  wakeRequested = false;
  scheduleRequested = false;
}
