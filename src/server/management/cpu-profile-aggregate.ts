/**
 * Folds the raw samples of JavaScriptCore's sampling profiler into three small ranked lists.
 *
 * Hand-made stacks exercise it without the profiler. It yields to the event loop while folding,
 * because the route runs it on the thread that serves inference.
 * Only bounded plain-ASCII function names, this repository's relative source paths, built-in
 * specifiers and line numbers leave it. Absolute paths never do: a path under the repository root
 * is made relative, any other absolute path is reduced to its file name, and a source of an
 * unrecognized form is "(unknown)". A time-ordered view of how long the thread stays busy without
 * a break is folded in the same pass by `cpu-profile-runs.ts`.
 */
import type { SamplingProfileStackTraces } from "bun:jsc";
import { createRunTracker, sampleIntervalSeconds, type CpuProfileBusyRuns, type CpuProfileRun, type CpuProfileRunTracker } from "./cpu-profile-runs";

export const CPU_PROFILE_LIST_LIMIT = 40;
export const CPU_PROFILE_STACK_DEPTH = 16;
/** Serialized-body ceiling; lists are truncated to fit, never refused. */
export const CPU_PROFILE_BODY_MAX_BYTES = 256 * 1024;

const NATIVE_SOURCE_ID = 4294967295;
const UNKNOWN_LINE = 4294967295;
const FUNCTION_NAME_MAX_CHARS = 120;
const PATH_MAX_CHARS = 200;
/** Samples folded between two event-loop turns, so serving work interleaves with the fold. */
export const CPU_PROFILE_FOLD_SLICE = 250;
/** Distinct keys each ranking may hold; later new keys are counted in `droppedSamples`. */
export const CPU_PROFILE_KEY_LIMIT = 5000;
const SOURCE_UNKNOWN = "(unknown)";
/** `node:events`, `bun:jsc`, `internal:...`, `builtin://...`: how JavaScriptCore names its own modules. */
const BUILTIN_SOURCE = /^(?:(?:node|bun|internal):[\x21-\x7e]{1,100}|builtin:\/\/[\x21-\x7e]{1,100})$/;
const MAX_SERIALIZATIONS = 8;

type Frame = SamplingProfileStackTraces["traces"][number]["frames"][number];

export interface CpuProfileStackTraces {
  /** Seconds between samples, as the profiler declares it. */
  interval?: number;
  /** `timestamp` is seconds on a monotonic clock; only differences between samples mean anything. */
  traces: Array<{ timestamp?: number; frames: Array<Pick<Frame, "name" | "sourceID" | "sourceURL" | "line">> }>;
  sources: Array<Pick<SamplingProfileStackTraces["sources"][number], "sourceID" | "url">>;
}

export interface CpuProfileFunctionEntry {
  function: string;
  source: string;
  line?: number;
  samples: number;
  share: number;
}

export interface CpuProfileStackEntry {
  frames: string[];
  samples: number;
  share: number;
}

export interface CpuProfileAggregate {
  samples: number;
  topSelf: CpuProfileFunctionEntry[];
  topInclusive: CpuProfileFunctionEntry[];
  topStacks: CpuProfileStackEntry[];
  /** Samples a full ranking had no room to record; absent when every sample was counted. */
  droppedSamples?: number;
  busyRuns: CpuProfileBusyRuns;
  longestRuns: CpuProfileRun[];
}

interface ResolvedFrame {
  name: string;
  source: string;
  line: number | undefined;
  /** True when the source is a file of this repository, so a phase of a run can name it. */
  inRepo: boolean;
}

/** Bounds the size and keeps the output plain: only printable ASCII leaves. */
const plain = (text: string, max: number): string => text.slice(0, max).replace(/[^\x20-\x7e]/g, "?");

/**
 * Allow-list rendering: a path under the repository root becomes relative, a built-in specifier
 * passes, every other absolute path is reduced to its file name, and anything else is unknown.
 * A null root (compiled sidecar, where no checkout exists) makes every absolute path external.
 */
function renderSource(raw: string, repoRoot: string | null): string {
  if (BUILTIN_SOURCE.test(raw)) return raw;
  let location = raw;
  if (/^file:\/\//i.test(raw)) {
    try { location = decodeURIComponent(new URL(raw).pathname); } catch { return SOURCE_UNKNOWN; }
  }
  location = location.replaceAll("\\", "/");
  if (!location.startsWith("/") && !/^[A-Za-z]:\//.test(location)) return SOURCE_UNKNOWN;
  if (repoRoot !== null && location.startsWith(`${repoRoot}/`)) return plain(location.slice(repoRoot.length + 1), PATH_MAX_CHARS);
  return `(external)/${plain(location.slice(location.lastIndexOf("/") + 1), FUNCTION_NAME_MAX_CHARS)}`;
}

const isRepositorySource = (source: string): boolean =>
  source !== "(native)" && source !== SOURCE_UNKNOWN && !source.startsWith("(external)/") && !BUILTIN_SOURCE.test(source);

function resolveFrame(frame: CpuProfileStackTraces["traces"][number]["frames"][number], urls: Map<number, string>, repoRoot: string | null): ResolvedFrame {
  const name = frame.name ? plain(frame.name, FUNCTION_NAME_MAX_CHARS) : "(anonymous)";
  const raw = frame.sourceURL || urls.get(frame.sourceID);
  const source = frame.sourceID === NATIVE_SOURCE_ID ? "(native)" : raw ? renderSource(raw, repoRoot) : SOURCE_UNKNOWN;
  const line = Number.isInteger(frame.line) && frame.line > 0 && frame.line !== UNKNOWN_LINE ? frame.line : undefined;
  return { name, source, line, inRepo: isRepositorySource(source) };
}

function render(frame: ResolvedFrame): string {
  if (frame.source === "(native)") return `${frame.name} (native)`;
  return `${frame.name} (${frame.source}${frame.line === undefined ? "" : `:${frame.line}`})`;
}

function ranked<T>(counts: Map<string, { value: T; samples: number }>, limit: number): Array<{ value: T; samples: number }> {
  return [...counts.entries()]
    .sort((a, b) => b[1].samples - a[1].samples || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, limit)
    .map(([, entry]) => entry);
}

/** Counts one sample under `key`; false when the ranking is full and the key is new. */
function bump<T>(counts: Map<string, { value: T; samples: number }>, key: string, value: T): boolean {
  const entry = counts.get(key);
  if (entry) entry.samples += 1;
  else if (counts.size >= CPU_PROFILE_KEY_LIMIT) return false;
  else counts.set(key, { value, samples: 1 });
  return true;
}

interface FoldState {
  self: Map<string, { value: ResolvedFrame; samples: number }>;
  inclusive: Map<string, { value: ResolvedFrame; samples: number }>;
  stacks: Map<string, { value: string[]; samples: number }>;
  dropped: number;
}

function foldTrace(state: FoldState, frameList: CpuProfileStackTraces["traces"][number]["frames"], urls: Map<number, string>, repoRoot: string | null, runs: CpuProfileRunTracker): void {
  if (frameList.length === 0) return;
  const frames = frameList.map(frame => resolveFrame(frame, urls, repoRoot));
  const innermost = frames[0]!;
  let counted = bump(state.self, `${innermost.name}\0${innermost.source}\0${innermost.line ?? ""}`, innermost);
  const seen = new Set<string>();
  for (const frame of frames) {
    const key = `${frame.name}\0${frame.source}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (frame.inRepo) runs.countPhase(key, frame);
    counted = bump(state.inclusive, key, { ...frame, line: undefined }) && counted;
  }
  const rendered = frames.slice(0, CPU_PROFILE_STACK_DEPTH).map(render);
  counted = bump(state.stacks, rendered.join("\n"), rendered) && counted;
  if (!counted) state.dropped += 1;
}

// A macrotask, not a microtask: queued requests and timers get the thread between slices.
const nextTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/** Folds the samples in slices, yielding to the event loop between them. */
export async function aggregateCpuProfile(stackTraces: CpuProfileStackTraces, repoRoot: string | null): Promise<CpuProfileAggregate> {
  const urls = new Map<number, string>();
  for (const source of stackTraces.sources) if (source.url) urls.set(source.sourceID, source.url);

  const state: FoldState = { self: new Map(), inclusive: new Map(), stacks: new Map(), dropped: 0 };
  const runs = createRunTracker(sampleIntervalSeconds(stackTraces.interval, stackTraces.traces));
  const total = stackTraces.traces.length;
  for (let index = 0; index < total; index++) {
    const trace = stackTraces.traces[index]!;
    // Before the empty-stack return in foldTrace: a sample with no frames was still taken while executing.
    runs.beginSample(trace.timestamp);
    foldTrace(state, trace.frames, urls, repoRoot, runs);
    if ((index + 1) % CPU_PROFILE_FOLD_SLICE === 0) await nextTurn();
  }

  const share = (samples: number): number => (total === 0 ? 0 : Math.round((samples / total) * 10_000) / 10_000);
  const toEntry = ({ value, samples }: { value: ResolvedFrame; samples: number }): CpuProfileFunctionEntry => ({
    function: value.name,
    source: value.source,
    ...(value.line === undefined ? {} : { line: value.line }),
    samples,
    share: share(samples),
  });

  return {
    samples: total,
    ...(state.dropped > 0 ? { droppedSamples: state.dropped } : {}),
    ...runs.finish(),
    topSelf: ranked(state.self, CPU_PROFILE_LIST_LIMIT).map(toEntry),
    topInclusive: ranked(state.inclusive, CPU_PROFILE_LIST_LIMIT).map(toEntry),
    topStacks: ranked(state.stacks, CPU_PROFILE_LIST_LIMIT).map(({ value, samples }) => ({ frames: value, samples, share: share(samples) })),
  };
}

type FittableBody = Pick<CpuProfileAggregate, "topSelf" | "topInclusive" | "topStacks"> & { longestRuns?: CpuProfileRun[] };
const exceedsBodyCap = (body: FittableBody): boolean => Buffer.byteLength(JSON.stringify(body)) > CPU_PROFILE_BODY_MAX_BYTES;

/**
 * Halves the three lists together, at most seven times, until the serialized body fits. The run
 * summaries are small and fixed in size; they give way only after the lists are empty.
 */
export function fitCpuProfileBody<T extends FittableBody>(body: T): T {
  for (let serialization = 1; serialization <= MAX_SERIALIZATIONS; serialization++) {
    if (!exceedsBodyCap(body)) break;
    for (const list of [body.topStacks, body.topInclusive, body.topSelf]) list.length >>= 1;
  }
  const fitting: FittableBody = body;
  if (fitting.longestRuns && exceedsBodyCap(fitting)) {
    for (const run of fitting.longestRuns) run.phases = [];
    if (exceedsBodyCap(fitting)) fitting.longestRuns = [];
  }
  return body;
}
