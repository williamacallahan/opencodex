/**
 * Folds the raw samples of JavaScriptCore's sampling profiler into three small ranked lists.
 *
 * Pure on purpose: the route cannot be exercised without running the profiler, but this can.
 * Only function names, this repository's relative source paths, built-in specifiers and line
 * numbers leave it. Absolute paths never do: a path under the repository root is made relative,
 * and any other absolute path (a global install, a home directory) is reduced to its file name.
 */
import type { SamplingProfileStackTraces } from "bun:jsc";

export const CPU_PROFILE_LIST_LIMIT = 40;
export const CPU_PROFILE_STACK_DEPTH = 16;
/** Serialized-body ceiling; lists are truncated to fit, never refused. */
export const CPU_PROFILE_BODY_MAX_BYTES = 256 * 1024;

const NATIVE_SOURCE_ID = 4294967295;
const UNKNOWN_LINE = 4294967295;
const NAME_MAX_CHARS = 200;

type Frame = SamplingProfileStackTraces["traces"][number]["frames"][number];

export interface CpuProfileStackTraces {
  traces: Array<{ frames: Array<Pick<Frame, "name" | "sourceID" | "sourceURL" | "line">> }>;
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
}

interface ResolvedFrame {
  name: string;
  source: string;
  line: number | undefined;
}

const clip = (text: string): string => (text.length > NAME_MAX_CHARS ? `${text.slice(0, NAME_MAX_CHARS)}...` : text);

function relativeSource(raw: string, repoRoot: string): string {
  let location = raw;
  if (location.startsWith("file://")) {
    try { location = decodeURIComponent(new URL(location).pathname); } catch { /* keep the raw text */ }
  }
  location = location.replaceAll("\\", "/");
  const root = repoRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const absolute = location.startsWith("/") || /^[A-Za-z]:\//.test(location);
  if (!absolute) return clip(location);
  if (location.startsWith(`${root}/`)) return clip(location.slice(root.length + 1));
  return clip(`(external)/${location.slice(location.lastIndexOf("/") + 1)}`);
}

function resolveFrame(frame: CpuProfileStackTraces["traces"][number]["frames"][number], urls: Map<number, string>, repoRoot: string): ResolvedFrame {
  const name = frame.name ? clip(frame.name) : "(anonymous)";
  const raw = frame.sourceURL || urls.get(frame.sourceID);
  const source = frame.sourceID === NATIVE_SOURCE_ID ? "(native)" : raw ? relativeSource(raw, repoRoot) : "(unknown)";
  const line = Number.isInteger(frame.line) && frame.line > 0 && frame.line !== UNKNOWN_LINE ? frame.line : undefined;
  return { name, source, line };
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

function bump<T>(counts: Map<string, { value: T; samples: number }>, key: string, value: T): void {
  const entry = counts.get(key);
  if (entry) entry.samples += 1;
  else counts.set(key, { value, samples: 1 });
}

export function aggregateCpuProfile(stackTraces: CpuProfileStackTraces, repoRoot: string): CpuProfileAggregate {
  const urls = new Map<number, string>();
  for (const source of stackTraces.sources) if (source.url) urls.set(source.sourceID, source.url);

  const self = new Map<string, { value: ResolvedFrame; samples: number }>();
  const inclusive = new Map<string, { value: ResolvedFrame; samples: number }>();
  const stacks = new Map<string, { value: string[]; samples: number }>();
  const total = stackTraces.traces.length;

  for (const trace of stackTraces.traces) {
    if (trace.frames.length === 0) continue;
    const frames = trace.frames.map(frame => resolveFrame(frame, urls, repoRoot));
    const innermost = frames[0]!;
    bump(self, `${innermost.name}\0${innermost.source}\0${innermost.line ?? ""}`, innermost);
    const seen = new Set<string>();
    for (const frame of frames) {
      const key = `${frame.name}\0${frame.source}`;
      if (seen.has(key)) continue;
      seen.add(key);
      bump(inclusive, key, { ...frame, line: undefined });
    }
    const rendered = frames.slice(0, CPU_PROFILE_STACK_DEPTH).map(render);
    bump(stacks, rendered.join("\n"), rendered);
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
    topSelf: ranked(self, CPU_PROFILE_LIST_LIMIT).map(toEntry),
    topInclusive: ranked(inclusive, CPU_PROFILE_LIST_LIMIT).map(toEntry),
    topStacks: ranked(stacks, CPU_PROFILE_LIST_LIMIT).map(({ value, samples }) => ({ frames: value, samples, share: share(samples) })),
  };
}

/** Drops the lowest-ranked entries, longest list first, until the serialized body fits. */
export function fitCpuProfileBody<T extends Pick<CpuProfileAggregate, "topSelf" | "topInclusive" | "topStacks">>(body: T): T {
  const encoder = new TextEncoder();
  while (encoder.encode(JSON.stringify(body)).length > CPU_PROFILE_BODY_MAX_BYTES) {
    const lists = [body.topStacks, body.topInclusive, body.topSelf].filter(list => list.length > 0);
    if (lists.length === 0) break;
    lists.sort((a, b) => b.length - a.length)[0]!.pop();
  }
  return body;
}
