import { describe, expect, test } from "bun:test";
import { startEventLoopStallMonitor } from "../../src/server/event-loop-stall";
import { BODY_PHASE_BUCKETS_SECONDS, EVENT_LOOP_DELAY_BUCKETS_SECONDS } from "../../src/lib/runtime-telemetry-store";

function harness(memory?: () => { rss: number; heapUsed: number }) {
  let clock = 0;
  let tick: (() => void) | undefined;
  let intervalMs = 0;
  let cancelled = false;
  const lines: string[] = [];
  const info: string[] = [];
  const stop = startEventLoopStallMonitor({
    now: () => clock,
    log: line => lines.push(line),
    info: line => info.push(line),
    ...(memory ? { memory } : {}),
    schedule: (callback, ms) => {
      tick = callback;
      intervalMs = ms;
      return () => { cancelled = true; };
    },
  });
  return {
    lines, info, stop, intervalMs: () => intervalMs, cancelled: () => cancelled,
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

  test("a stall is still logged, without memory fields, when the memory sample throws", () => {
    const monitor = harness(() => { throw new Error("EMFILE: too many open files"); });
    monitor.advanceAndTick(6_500);
    expect(monitor.lines).toEqual(["[opencodex] level=warn event=event_loop.stall stall_ms=5500 memory=unavailable"]);
  });

  test("a stall is measured from the previous tick, so recovery logs nothing more", () => {
    const monitor = harness();
    monitor.advanceAndTick(6_500);
    monitor.advanceAndTick(1_000);
    expect(monitor.lines).toHaveLength(1);
  });

  test("only ticks strictly over 50 ms late emit a clock pair, including warning-level stalls", () => {
    const monitor = harness();
    monitor.advanceAndTick(1_050);
    expect(monitor.info).toEqual([]);
    monitor.advanceAndTick(1_050.25);
    expect(monitor.lines).toEqual([]);
    monitor.advanceAndTick(2_000);
    expect(monitor.info).toHaveLength(2);
    expect(monitor.info[0]).toMatch(/^\[opencodex\] level=info event=event_loop\.late_tick pid=\d+ due_mono_ms=2050 actual_mono_ms=2100\.25 late_ms=50\.25 wall_ms=\d{13} wall_bracket_end_mono_ms=2100\.25$/);
    expect(monitor.info[1]).toContain("due_mono_ms=3100.25 actual_mono_ms=4100.25 late_ms=1000 ");
    expect(monitor.lines).toHaveLength(1);
    expect(monitor.lines[0]).toContain("level=warn event=event_loop.stall stall_ms=1000 ");
    monitor.stop();
  });

  test("stop cancels the timer", () => {
    const monitor = harness();
    monitor.stop();
    expect(monitor.cancelled()).toBe(true);
  });

  test("event-loop delay histogram covers sub-10ms buckets separately from body phases", () => {
    expect(EVENT_LOOP_DELAY_BUCKETS_SECONDS.slice(0, 4)).toEqual([0.0005, 0.001, 0.0025, 0.005]);
    expect(BODY_PHASE_BUCKETS_SECONDS[0]).toBe(0.01);
  });
});
