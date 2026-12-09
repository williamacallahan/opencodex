import { describe, expect, test } from "bun:test";
import { runSerially, STOP_SERIAL_RUN } from "../src/run-serially";
import { runThenRelease } from "../src/run-then-release";

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe("runSerially", () => {
  test("starts a step only after the previous one settled, in item order", async () => {
    const events: string[] = [];
    await runSerially(["a", "b", "c"], async item => {
      events.push(`start ${item}`);
      await tick();
      events.push(`end ${item}`);
    });
    expect(events).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
  });

  test("a stop result skips every remaining item", async () => {
    const seen: number[] = [];
    await runSerially([1, 2, 3, 4], async item => {
      seen.push(item);
      if (item === 2) return STOP_SERIAL_RUN;
    });
    expect(seen).toEqual([1, 2]);
  });

  test("a throwing step rejects the run and leaves later items unstarted", async () => {
    const seen: number[] = [];
    const run = runSerially([1, 2, 3], async item => {
      seen.push(item);
      if (item === 2) throw new Error("boom");
    });
    await expect(run).rejects.toThrow("boom");
    expect(seen).toEqual([1, 2]);
  });
});

describe("runThenRelease", () => {
  test("releases after the run resolved and passes its value through", async () => {
    const events: string[] = [];
    const value = await runThenRelease(async () => {
      await tick();
      events.push("run");
      return 7;
    }, () => events.push("release"));
    expect(value).toBe(7);
    expect(events).toEqual(["run", "release"]);
  });

  test("releases when the run throws, then rethrows", async () => {
    let released = false;
    const run = runThenRelease(async () => { throw new Error("nope"); }, () => { released = true; });
    await expect(run).rejects.toThrow("nope");
    expect(released).toBe(true);
  });
});
