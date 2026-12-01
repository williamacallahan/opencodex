import { describe, expect, test } from "bun:test";
import { startEventLoopStallMonitor } from "../../src/server/event-loop-stall";

function harness() {
  let clock = 0;
  let tick: (() => void) | undefined;
  let intervalMs = 0;
  let cancelled = false;
  const lines: string[] = [];
  const stop = startEventLoopStallMonitor({
    now: () => clock,
    log: line => lines.push(line),
    schedule: (callback, ms) => {
      tick = callback;
      intervalMs = ms;
      return () => { cancelled = true; };
    },
  });
  return {
    lines, stop, intervalMs: () => intervalMs, cancelled: () => cancelled,
    advanceAndTick(ms: number) { clock += ms; tick?.(); },
  };
}

describe("event loop stall monitor", () => {
  test("a tick on schedule logs nothing", () => {
    const monitor = harness();
    monitor.advanceAndTick(1_000);
    expect(monitor.intervalMs()).toBe(1_000);
    expect(monitor.lines).toEqual([]);
  });

  test("a tick 6.5 s after the last logs one stall line of 5500 ms", () => {
    const monitor = harness();
    monitor.advanceAndTick(1_000);
    monitor.advanceAndTick(6_500);
    expect(monitor.lines).toHaveLength(1);
    expect(monitor.lines[0]).toMatch(/^\[opencodex\] level=warn event=event_loop\.stall stall_ms=5500 rss_mb=\d+ heap_used_mb=\d+$/);
  });

  test("a stall is measured from the previous tick, so recovery logs nothing more", () => {
    const monitor = harness();
    monitor.advanceAndTick(6_500);
    monitor.advanceAndTick(1_000);
    expect(monitor.lines).toHaveLength(1);
  });

  test("stop cancels the timer", () => {
    const monitor = harness();
    monitor.stop();
    expect(monitor.cancelled()).toBe(true);
  });
});
