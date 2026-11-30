/**
 * Time-ordered view of a CPU profile capture: how long the thread stayed busy without a break.
 *
 * The sampling profiler records a sample only while JavaScript executes, so a gap between two
 * samples of more than three sampling intervals means the thread was idle or in the event loop's
 * poll. A busy run is a maximal sequence of samples with no such gap. Only the open run, the
 * histogram counters and the eight longest completed runs are retained, so memory does not grow
 * with the capture. Timestamps are seconds on a monotonic clock (`bun:jsc` declares them so, as
 * it does the sampling `interval`); only their differences are used.
 */

export const CPU_PROFILE_RUN_LIMIT = 8;
export const CPU_PROFILE_PHASE_LIMIT = 8;
/** Distinct functions one run may track; later new functions are not added to that run. */
const PHASE_KEY_LIMIT = 500;
const GAP_INTERVALS = 3;
/** Float slack so a gap of exactly three intervals is never read as larger. */
const GAP_TOLERANCE = 1e-6;
const BUCKET_LIMITS_MS = [5, 20, 50, 100, 250, 500, null] as const;

export interface CpuProfilePhase {
  function: string;
  source: string;
  samples: number;
  share: number;
}

export interface CpuProfileRun {
  startOffsetMs: number;
  durationMs: number;
  samples: number;
  phases: CpuProfilePhase[];
}

export interface CpuProfileBusyRuns {
  count: number;
  totalMs: number;
  longestMs: number;
  /** False when no timestamp could be used, so the whole capture is one run sized by its sample count. */
  timestampsUsable: boolean;
  histogram: Array<{ upToMs: number | null; runs: number; totalMs: number }>;
}

interface PhaseCount { function: string; source: string; samples: number }

interface Run {
  firstTimestamp?: number;
  lastTimestamp?: number;
  samples: number;
  phases: Map<string, PhaseCount>;
}

interface RetainedRun { startOffsetMs: number; durationMs: number; samples: number; phases: Map<string, PhaseCount> }

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

/** The declared interval in seconds, else the median step between samples (unit-free), else 0. */
export function sampleIntervalSeconds(declared: number | undefined, traces: ReadonlyArray<{ timestamp?: number }>): number {
  if (typeof declared === "number" && Number.isFinite(declared) && declared > 0) return declared;
  const steps: number[] = [];
  for (let index = 1; index < traces.length; index++) {
    const step = (traces[index]!.timestamp ?? Number.NaN) - (traces[index - 1]!.timestamp ?? Number.NaN);
    if (Number.isFinite(step) && step > 0) steps.push(step);
  }
  steps.sort((a, b) => a - b);
  return steps[steps.length >> 1] ?? 0;
}

export function createRunTracker(intervalSeconds: number) {
  const intervalMs = intervalSeconds * 1000;
  const histogram = BUCKET_LIMITS_MS.map(upToMs => ({ upToMs, runs: 0, totalMs: 0 }));
  const longest: RetainedRun[] = [];
  let open: Run | undefined;
  let origin: number | undefined;
  let previous: number | undefined;
  let sawIncrease = false;
  let samplesSeen = 0;
  let count = 0;
  let totalMs = 0;
  let longestMs = 0;

  function close(): void {
    const run = open;
    if (!run) return;
    open = undefined;
    const spanned = run.firstTimestamp !== undefined && run.lastTimestamp !== undefined;
    const durationMs = round3(spanned ? (run.lastTimestamp! - run.firstTimestamp!) * 1000 + intervalMs : run.samples * intervalMs);
    count += 1;
    totalMs += durationMs;
    longestMs = Math.max(longestMs, durationMs);
    const bucket = histogram.find(entry => entry.upToMs === null || durationMs <= entry.upToMs)!;
    bucket.runs += 1;
    bucket.totalMs += durationMs;
    if (longest.length >= CPU_PROFILE_RUN_LIMIT && durationMs <= longest[longest.length - 1]!.durationMs) return;
    const startOffsetMs = run.firstTimestamp !== undefined && origin !== undefined ? round3((run.firstTimestamp - origin) * 1000) : 0;
    // Ties keep the earlier run first.
    const shorter = longest.findIndex(entry => durationMs > entry.durationMs);
    longest.splice(shorter === -1 ? longest.length : shorter, 0, { startOffsetMs, durationMs, samples: run.samples, phases: run.phases });
    if (longest.length > CPU_PROFILE_RUN_LIMIT) longest.pop();
  }

  const rankedPhases = (run: RetainedRun): CpuProfilePhase[] =>
    [...run.phases.entries()]
      .sort((a, b) => b[1].samples - a[1].samples || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, CPU_PROFILE_PHASE_LIMIT)
      .map(([, phase]) => ({ ...phase, share: Math.round((phase.samples / run.samples) * 10_000) / 10_000 }));

  return {
    /**
     * Opens or continues the run this sample belongs to. A sample without frames still counts: it
     * was taken while JavaScript executed. A missing, non-finite or non-increasing timestamp
     * leaves the sample in the current run.
     */
    beginSample(timestamp: number | undefined): void {
      samplesSeen += 1;
      const advancing = typeof timestamp === "number" && Number.isFinite(timestamp) && (previous === undefined || timestamp > previous) ? timestamp : undefined;
      if (advancing !== undefined && previous !== undefined) {
        sawIncrease = true;
        if (intervalSeconds > 0 && advancing - previous > intervalSeconds * GAP_INTERVALS * (1 + GAP_TOLERANCE)) close();
      }
      const run: Run = open ?? { samples: 0, phases: new Map() };
      open = run;
      run.samples += 1;
      if (advancing !== undefined) {
        previous = advancing;
        origin ??= advancing;
        run.firstTimestamp ??= advancing;
        run.lastTimestamp = advancing;
      }
    },
    /** Counts one function once for the sample just begun. */
    countPhase(key: string, frame: { name: string; source: string }): void {
      const phases = open?.phases;
      const entry = phases?.get(key);
      if (entry) entry.samples += 1;
      else if (phases && phases.size < PHASE_KEY_LIMIT) phases.set(key, { function: frame.name, source: frame.source, samples: 1 });
    },
    /** Closes a run still open at the end of the capture and returns the summary. */
    finish(): { busyRuns: CpuProfileBusyRuns; longestRuns: CpuProfileRun[] } {
      close();
      const timestampsUsable = samplesSeen === 0 || (origin !== undefined && intervalSeconds > 0 && (sawIncrease || samplesSeen < 2));
      return {
        busyRuns: {
          count,
          totalMs: round3(totalMs),
          longestMs,
          timestampsUsable,
          histogram: histogram.map(entry => ({ ...entry, totalMs: round3(entry.totalMs) })),
        },
        longestRuns: longest.map(run => ({ startOffsetMs: run.startOffsetMs, durationMs: run.durationMs, samples: run.samples, phases: rankedPhases(run) })),
      };
    },
  };
}

export type CpuProfileRunTracker = ReturnType<typeof createRunTracker>;
