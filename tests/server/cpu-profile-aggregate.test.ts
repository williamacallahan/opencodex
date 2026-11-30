/**
 * The pure folding step behind POST /api/system/cpu-profile: raw sampling-profiler stacks in,
 * three ranked lists out. Built from hand-made stacks so it needs no live profiler.
 */
import { describe, expect, test } from "bun:test";
import {
  CPU_PROFILE_BODY_MAX_BYTES,
  CPU_PROFILE_KEY_LIMIT,
  aggregateCpuProfile,
  fitCpuProfileBody,
  type CpuProfileStackTraces,
} from "../../src/server/management/cpu-profile-aggregate";

const ROOT = "/srv/opencodex";
const NATIVE = 4294967295;

type TestFrame = CpuProfileStackTraces["traces"][number]["frames"][number];
const js = (name: string, sourceURL: string, line: number, sourceID = 1): TestFrame => ({ name, sourceID, sourceURL, line });
const native = (name: string): TestFrame => ({ name, sourceID: NATIVE, line: NATIVE });
const repeat = (frames: TestFrame[], times: number) => Array.from({ length: times }, () => ({ frames }));

describe("aggregateCpuProfile", () => {
  const outer = js("outer", `${ROOT}/src/b.ts`, 20);
  const traces: CpuProfileStackTraces = {
    traces: [
      ...repeat([js("busy", `${ROOT}/src/a.ts`, 10), outer], 3),
      ...repeat([js("busy", `${ROOT}/src/a.ts`, 11), outer], 1),
      ...repeat([native("sleep"), outer], 2),
      ...repeat([js("", "/opt/elsewhere/.bun/install/global/pkg/i.js", 5)], 1),
      ...repeat([], 1),
      ...repeat([js("busy", `${ROOT}/src/a.ts`, 10), js("busy", `${ROOT}/src/a.ts`, 12), outer], 1),
      ...repeat([{ name: "viaTable", sourceID: 7, line: 3 }], 1),
      ...repeat([js("emit", "node:events", 2, 9)], 1),
    ],
    sources: [{ sourceID: 7, url: `file://${ROOT}/src/c.ts` }],
  };
  const resultPromise = aggregateCpuProfile(traces, ROOT);

  test("counts every trace and ranks each innermost frame by its own line", async () => {
    const result = await resultPromise;
    expect(result.samples).toBe(11);
    expect(result.topSelf).toEqual([
      { function: "busy", source: "src/a.ts", line: 10, samples: 4, share: 0.3636 },
      { function: "sleep", source: "(native)", samples: 2, share: 0.1818 },
      { function: "(anonymous)", source: "(external)/i.js", line: 5, samples: 1, share: 0.0909 },
      { function: "busy", source: "src/a.ts", line: 11, samples: 1, share: 0.0909 },
      { function: "emit", source: "node:events", line: 2, samples: 1, share: 0.0909 },
      { function: "viaTable", source: "src/c.ts", line: 3, samples: 1, share: 0.0909 },
    ]);
  });

  test("counts a function once per sample even when it recurses", async () => {
    const result = await resultPromise;
    expect(result.topInclusive).toEqual([
      { function: "outer", source: "src/b.ts", samples: 7, share: 0.6364 },
      { function: "busy", source: "src/a.ts", samples: 5, share: 0.4545 },
      { function: "sleep", source: "(native)", samples: 2, share: 0.1818 },
      { function: "(anonymous)", source: "(external)/i.js", samples: 1, share: 0.0909 },
      { function: "emit", source: "node:events", samples: 1, share: 0.0909 },
      { function: "viaTable", source: "src/c.ts", samples: 1, share: 0.0909 },
    ]);
  });

  test("groups identical stacks by their rendered frames", async () => {
    const result = await resultPromise;
    expect(result.topStacks).toEqual([
      { frames: ["busy (src/a.ts:10)", "outer (src/b.ts:20)"], samples: 3, share: 0.2727 },
      { frames: ["sleep (native)", "outer (src/b.ts:20)"], samples: 2, share: 0.1818 },
      { frames: ["(anonymous) ((external)/i.js:5)"], samples: 1, share: 0.0909 },
      { frames: ["busy (src/a.ts:10)", "busy (src/a.ts:12)", "outer (src/b.ts:20)"], samples: 1, share: 0.0909 },
      { frames: ["busy (src/a.ts:11)", "outer (src/b.ts:20)"], samples: 1, share: 0.0909 },
      { frames: ["emit (node:events:2)"], samples: 1, share: 0.0909 },
      { frames: ["viaTable (src/c.ts:3)"], samples: 1, share: 0.0909 },
    ]);
  });

  test("never returns an absolute path", async () => {
    const result = await resultPromise;
    const text = JSON.stringify(result);
    expect(text).not.toContain(ROOT);
    expect(text).not.toContain("/Users/");
    expect(text).not.toContain("file://");
  });

  test("an empty capture yields empty lists", async () => {
    expect(await aggregateCpuProfile({ traces: [], sources: [] }, ROOT)).toEqual({
      samples: 0,
      busyRuns: {
        count: 0, totalMs: 0, longestMs: 0, timestampsUsable: true,
        histogram: [5, 20, 50, 100, 250, 500, null].map(upToMs => ({ upToMs, runs: 0, totalMs: 0 })),
      },
      longestRuns: [],
      topSelf: [], topInclusive: [], topStacks: [],
    });
  });
});

describe("list limits", () => {
  test("each list keeps 40 entries and a stack keeps its 16 innermost frames", async () => {
    const many: CpuProfileStackTraces = {
      traces: Array.from({ length: 60 }, (_, index) => ({
        frames: Array.from({ length: 20 }, (_, depth) => js(`fn${index}_${depth}`, `${ROOT}/src/f.ts`, depth + 1)),
      })),
      sources: [],
    };
    const result = await aggregateCpuProfile(many, ROOT);
    expect(result.samples).toBe(60);
    expect(result.topSelf).toHaveLength(40);
    expect(result.topInclusive).toHaveLength(40);
    expect(result.topStacks).toHaveLength(40);
    expect(result.topStacks[0]!.frames).toHaveLength(16);
    expect(result.topStacks[0]!.frames[15]).toMatch(/_15 \(src\/f\.ts:16\)$/);
  });

  test("an oversized body is truncated to fit, keeping the highest-ranked entries", () => {
    const longFrame = "f".repeat(1000);
    const stacks = Array.from({ length: 40 }, (_, rank) => ({ frames: Array.from({ length: 16 }, () => `${rank}${longFrame}`), samples: 40 - rank, share: 0.01 }));
    const body = fitCpuProfileBody({ topSelf: [], topInclusive: [], topStacks: [...stacks] });
    expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeLessThanOrEqual(CPU_PROFILE_BODY_MAX_BYTES);
    expect(body.topStacks.length).toBeGreaterThan(0);
    expect(body.topStacks.length).toBeLessThan(40);
    expect(body.topStacks).toEqual(stacks.slice(0, body.topStacks.length));
  });
});

describe("source and name rendering", () => {
  const render = async (frame: TestFrame, root: string | null = ROOT) =>
    (await aggregateCpuProfile({ traces: [{ frames: [frame] }], sources: [] }, root)).topSelf[0]!;

  test("without a repository root every absolute path is reduced to its file name", async () => {
    const entry = await aggregateCpuProfile({
      traces: [{ frames: [js("a", `${ROOT}/src/secret/dir/a.ts`, 1)] }, { frames: [js("b", "file:///home/someone/proj/b.ts", 2, 2)] }],
      sources: [],
    }, null);
    expect(entry.topSelf.map(item => item.source).sort()).toEqual(["(external)/a.ts", "(external)/b.ts"]);
    const text = JSON.stringify(entry);
    expect(text).not.toContain("/srv");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("someone");
  });

  test("an unparseable file URL, an undecodable one and an unknown specifier render as unknown", async () => {
    for (const source of ["file://[::1", "file:///a/%E0%A4%A.ts", "relative/dir/x.ts", "https://example.test/x.js", "weird-specifier"]) {
      expect((await render(js("f", source, 1))).source, source).toBe("(unknown)");
    }
  });

  test("built-in specifiers pass through", async () => {
    for (const source of ["node:events", "bun:jsc", "internal:streams", "builtin://thing"]) {
      expect((await render(js("f", source, 1))).source, source).toBe(source);
    }
  });

  test("a long or non-ASCII function name is bounded and plain", async () => {
    const entry = await render(js(`${"n".repeat(500)}\u00e9`, `${ROOT}/src/a.ts`, 1));
    expect(entry.function).toBe("n".repeat(120));
    const accented = await render(js("caf\u00e9\u{1F600}x", `${ROOT}/src/a.ts`, 1));
    expect(accented.function).toBe("caf???x");
  });
});

describe("distinct-key cap", () => {
  test("samples that need a new key beyond the cap are counted as dropped", async () => {
    const extra = 100;
    const result = await aggregateCpuProfile({
      traces: Array.from({ length: CPU_PROFILE_KEY_LIMIT + extra }, (_, index) => ({ frames: [js(`unique${index}`, `${ROOT}/src/u.ts`, 1)] })),
      sources: [],
    }, ROOT);
    expect(result.samples).toBe(CPU_PROFILE_KEY_LIMIT + extra);
    expect(result.droppedSamples).toBe(extra);
    expect(result.topSelf).toHaveLength(40);
  });

  test("droppedSamples is absent when every sample was counted", async () => {
    const result = await aggregateCpuProfile({ traces: [{ frames: [js("a", `${ROOT}/src/a.ts`, 1)] }], sources: [] }, ROOT);
    expect("droppedSamples" in result).toBe(false);
  });
});

describe("busy runs", () => {
  // 0.0625 s is exact in binary, so gaps of whole intervals compare without rounding noise.
  const INTERVAL = 0.0625;
  const leaf = js("leaf", `${ROOT}/src/leaf.ts`, 4);
  const handler = js("handler", `${ROOT}/src/handler.ts`, 9);
  type Sample = { timestamp?: number; frames: TestFrame[] };
  /** `count` samples one interval apart from `start`. */
  const burst = (start: number, count: number, frames: TestFrame[] = [leaf, handler]): Sample[] =>
    Array.from({ length: count }, (_, index) => ({ timestamp: start + index * INTERVAL, frames }));
  const runsOf = (traces: Sample[]) => aggregateCpuProfile({ interval: INTERVAL, traces, sources: [] }, ROOT);

  test("three runs separated by idle gaps get exact counts, buckets, order and offsets", async () => {
    const result = await runsOf([
      ...burst(0, 1),
      ...burst(1, 3),
      ...burst(3, 6),
      ...burst(3 + 6 * INTERVAL, 3, [handler, native("parse"), js("ext", "/opt/elsewhere/x.js", 1), js("emit", "node:events", 2, 9)]),
    ]);
    expect(result.busyRuns).toEqual({
      count: 3,
      totalMs: 812.5,
      longestMs: 562.5,
      timestampsUsable: true,
      histogram: [
        { upToMs: 5, runs: 0, totalMs: 0 },
        { upToMs: 20, runs: 0, totalMs: 0 },
        { upToMs: 50, runs: 0, totalMs: 0 },
        { upToMs: 100, runs: 1, totalMs: 62.5 },
        { upToMs: 250, runs: 1, totalMs: 187.5 },
        { upToMs: 500, runs: 0, totalMs: 0 },
        { upToMs: null, runs: 1, totalMs: 562.5 },
      ],
    });
    expect(result.longestRuns.map(run => [run.startOffsetMs, run.durationMs, run.samples])).toEqual([
      [3000, 562.5, 9],
      [1000, 187.5, 3],
      [0, 62.5, 1],
    ]);
  });

  test("a run's phases rank repository functions by inclusive samples and leave native, external and built-in frames out", async () => {
    const result = await runsOf([
      ...burst(0, 6),
      ...burst(6 * INTERVAL, 3, [handler, native("parse"), js("ext", "/opt/elsewhere/x.js", 1), js("emit", "node:events", 2, 9)]),
    ]);
    expect(result.longestRuns[0]!.phases).toEqual([
      { function: "handler", source: "src/handler.ts", samples: 9, share: 1 },
      { function: "leaf", source: "src/leaf.ts", samples: 6, share: 0.6667 },
    ]);
    expect(JSON.stringify(result.longestRuns)).not.toContain(ROOT);
  });

  test("a sample with no frames stays in its run and counts toward the run's samples", async () => {
    const result = await runsOf([...burst(0, 1), { timestamp: INTERVAL, frames: [] }, ...burst(2 * INTERVAL, 2)]);
    expect(result.busyRuns.count).toBe(1);
    expect(result.longestRuns[0]).toMatchObject({ samples: 4, durationMs: 250 });
    expect(result.longestRuns[0]!.phases[0]).toEqual({ function: "handler", source: "src/handler.ts", samples: 3, share: 0.75 });
  });

  test("more than eight runs keeps the eight longest, longest first, and counts them all", async () => {
    const traces = Array.from({ length: 10 }, (_, index) => burst(index * 100, index + 1)).flat();
    const result = await runsOf(traces);
    expect(result.busyRuns.count).toBe(10);
    expect(result.longestRuns.map(run => run.samples)).toEqual([10, 9, 8, 7, 6, 5, 4, 3]);
  });

  test("a run still open at the end of the capture is closed and counted", async () => {
    const result = await runsOf(burst(5, 4));
    expect(result.busyRuns.count).toBe(1);
    expect(result.longestRuns).toHaveLength(1);
    expect(result.longestRuns[0]).toMatchObject({ startOffsetMs: 0, durationMs: 250, samples: 4 });
  });

  test("a gap of exactly three intervals continues the run and a larger gap splits it", async () => {
    const same = await runsOf([{ timestamp: 0, frames: [leaf] }, { timestamp: 3 * INTERVAL, frames: [leaf] }]);
    const split = await runsOf([{ timestamp: 0, frames: [leaf] }, { timestamp: 4 * INTERVAL, frames: [leaf] }]);
    expect(same.busyRuns.count).toBe(1);
    expect(split.busyRuns.count).toBe(2);
  });

  test("missing or non-finite timestamps make the whole capture one run sized by its samples", async () => {
    const result = await runsOf([{ frames: [leaf] }, { timestamp: Number.NaN, frames: [leaf] }, { timestamp: Number.POSITIVE_INFINITY, frames: [leaf] }, { frames: [] }, { frames: [leaf] }]);
    expect(result.busyRuns).toMatchObject({ count: 1, timestampsUsable: false, longestMs: 312.5 });
    expect(result.longestRuns[0]).toMatchObject({ startOffsetMs: 0, samples: 5 });
  });

  test("a timestamp that does not increase stays in the current run", async () => {
    const result = await runsOf([0, INTERVAL, INTERVAL, 0.03, 2 * INTERVAL].map(timestamp => ({ timestamp, frames: [leaf] })));
    expect(result.busyRuns).toMatchObject({ count: 1, timestampsUsable: true });
    expect(result.longestRuns[0]).toMatchObject({ samples: 5, durationMs: 187.5 });
  });

  test("without a declared interval the median step between samples stands in for it", async () => {
    const traces = [...burst(0, 3), ...burst(1, 2)];
    const result = await aggregateCpuProfile({ traces, sources: [] }, ROOT);
    expect(result.busyRuns).toMatchObject({ count: 2, timestampsUsable: true });
    expect(result.longestRuns.map(run => run.durationMs)).toEqual([187.5, 125]);
  });
});
