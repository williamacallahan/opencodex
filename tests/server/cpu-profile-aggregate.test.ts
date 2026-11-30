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
      samples: 0, topSelf: [], topInclusive: [], topStacks: [],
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
