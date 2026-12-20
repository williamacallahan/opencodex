import { describe, expect, test } from "bun:test";
import { createWorkerRestartBackoff } from "../../src/lib/worker-client-backoff";

describe("worker restart backoff", () => {
  test("doubles backoff delay up to maxMs and resets after success", () => {
    const backoff = createWorkerRestartBackoff({
      baseMs: 1_000,
      maxMs: 8_000,
      maxConsecutiveFailures: 5,
      windowMs: 60_000,
    });
    const t0 = 10_000;
    expect(backoff.remainingDelayMs(t0)).toBe(0);
    expect(backoff.isCircuitOpen(t0)).toBe(false);

    expect(backoff.recordFailure(t0)).toEqual({ delayMs: 1_000, circuitOpen: false });
    expect(backoff.remainingDelayMs(t0 + 400)).toBe(600);
    expect(backoff.remainingDelayMs(t0 + 1_000)).toBe(0);

    expect(backoff.recordFailure(t0 + 1_000)).toEqual({ delayMs: 2_000, circuitOpen: false });
    expect(backoff.recordFailure(t0 + 3_000)).toEqual({ delayMs: 4_000, circuitOpen: false });
    expect(backoff.recordFailure(t0 + 7_000)).toEqual({ delayMs: 8_000, circuitOpen: false });

    backoff.recordSuccess();
    expect(backoff.remainingDelayMs(t0 + 7_100)).toBe(0);
    expect(backoff.isCircuitOpen(t0 + 7_100)).toBe(false);
    expect(backoff.recordFailure(t0 + 7_100)).toEqual({ delayMs: 1_000, circuitOpen: false });
  });

  test("opens circuit once failures in window reach threshold and recovers after window elapses", () => {
    const backoff = createWorkerRestartBackoff({
      baseMs: 500,
      maxMs: 4_000,
      maxConsecutiveFailures: 3,
      windowMs: 10_000,
    });
    const t0 = 50_000;
    expect(backoff.recordFailure(t0).circuitOpen).toBe(false);
    expect(backoff.recordFailure(t0 + 100).circuitOpen).toBe(false);
    const third = backoff.recordFailure(t0 + 200);
    expect(third).toEqual({ delayMs: 2_000, circuitOpen: true });
    expect(backoff.isCircuitOpen(t0 + 1_000)).toBe(true);
    expect(backoff.isCircuitOpen(t0 + 2_200)).toBe(false);
    expect(backoff.recordFailure(t0 + 12_000).circuitOpen).toBe(false);
  });
});
