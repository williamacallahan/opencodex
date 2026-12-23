import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { closeSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activateFencedLedgerAppends,
  deactivateFencedLedgerAppends,
  freezeLedgerAppends,
  heldLedgerAppends,
  heldLedgerAppendsDrained,
  quiesceLedgerAppendWorker,
  resumeLedgerAppends,
} from "../../src/usage/ledger-append";
import { openLedgerSuccessor } from "../../src/usage/ledger-append-io";
import {
  setUsageAppendWorkerBackoffForTests,
  setUsageAppendWorkerHoldForTests,
  terminateUsageAppendWorkerForTests,
} from "../../src/usage/ledger-append-worker-client";
import { usageLedgerUnderPressure } from "../../src/usage/ledger-admission";
import { PRESSURE_ROWS } from "../../src/usage/ledger-append-journal-file";
import {
  appendUsageEntry,
  flushUsageLedgerAppends,
  resetUsageLedgerAppendFailuresForTests,
  setPlainUsageAppendWorkerEnabled,
  setUsageLedgerAppendHook,
  usageLedgerAppendFailureStats,
  usageLogPath,
  type PersistedUsageEntry,
} from "../../src/usage/log";
import {
  resetRuntimeTelemetryForTests,
  snapshotRuntimeTelemetryCounters,
} from "../../src/lib/runtime-telemetry-store";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";
let previousHome: string | undefined;
let releaseHome: (() => void) | undefined;
let errorSpy: Mock<typeof console.error>;
let holdBuffer: SharedArrayBuffer | null = null;

function row(requestId: string): PersistedUsageEntry {
  return { requestId, timestamp: 1, provider: "mock", model: "m", status: 200, durationMs: 1, usageStatus: "unreported" };
}

function idsOf(path = usageLogPath()): string[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(line => line.startsWith("{"))
    .map(line => (JSON.parse(line) as { requestId: string }).requestId);
}

function releaseHold(buffer: SharedArrayBuffer): void {
  const view = new Int32Array(buffer);
  Atomics.store(view, 0, 0);
  Atomics.notify(view, 0);
}

async function until(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-ledger-append-worker-"));
  process.env.OPENCODEX_HOME = home;
  releaseHome = acquireOwnedSpendHome();
  resetUsageLedgerAppendFailuresForTests();
  resetRuntimeTelemetryForTests();
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  if (holdBuffer) {
    releaseHold(holdBuffer);
    holdBuffer = null;
  }
  await setUsageAppendWorkerHoldForTests(null);
  await flushUsageLedgerAppends(5_000);
  setPlainUsageAppendWorkerEnabled(false);
  setUsageLedgerAppendHook(null);
  deactivateFencedLedgerAppends();
  releaseHome?.();
  releaseHome = undefined;
  errorSpy.mockRestore();
  resetUsageLedgerAppendFailuresForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("usage-ledger append worker", () => {
  test("keeps the serving event loop responsive during a held write and fires onLanded only after disk write confirms", async () => {
    const landedOffsets: number[] = [];
    setUsageLedgerAppendHook(offset => {
      if (offset !== undefined) landedOffsets.push(offset);
    });
    activateFencedLedgerAppends(undefined, { asyncWorker: true });

    holdBuffer = new SharedArrayBuffer(4);
    Atomics.store(new Int32Array(holdBuffer), 0, 1);
    await setUsageAppendWorkerHoldForTests(holdBuffer);

    const callStartedAt = performance.now();
    appendUsageEntry(row("first"));
    appendUsageEntry(row("second"));
    appendUsageEntry(row("third"));
    const enqueueElapsedMs = performance.now() - callStartedAt;
    expect(enqueueElapsedMs).toBeLessThan(50);
    expect(heldLedgerAppends().rows).toBe(3);

    // Let the micro-batch timer dispatch all 3 rows as one batch to the held worker.
    await Bun.sleep(130);
    expect(landedOffsets).toHaveLength(0);
    expect(heldLedgerAppends().rows).toBe(3);

    // While the worker thread is blocked, serving-thread timers keep ticking and no row is acknowledged yet.
    const ticks: number[] = [];
    const holdStart = performance.now();
    for (let i = 0; i < 6; i += 1) {
      const t0 = performance.now();
      await Bun.sleep(45);
      ticks.push(performance.now() - t0);
    }
    const heldDurationMs = performance.now() - holdStart;
    expect(heldDurationMs).toBeGreaterThanOrEqual(250);
    expect(Math.max(...ticks)).toBeLessThan(120);
    expect(landedOffsets).toHaveLength(0);
    expect(heldLedgerAppends().rows).toBe(3);

    releaseHold(holdBuffer);
    holdBuffer = null;
    await heldLedgerAppendsDrained();

    expect(landedOffsets).toHaveLength(3);
    expect(landedOffsets[0]!).toBeLessThan(landedOffsets[1]!);
    expect(landedOffsets[1]!).toBeLessThan(landedOffsets[2]!);
    expect(landedOffsets[2]).toBe(statSync(usageLogPath()).size);
    expect(idsOf()).toEqual(["first", "second", "third"]);

    const writeStats = snapshotRuntimeTelemetryCounters().storageWriteDuration.usage_ledger;
    // Steady-state micro-batching coalesces the 3 rapid appends into one worker IPC/syscall batch.
    expect(writeStats.count).toBe(1);
    expect(writeStats.sum).toBeGreaterThanOrEqual(0.2);
  });

  test("trim cutover quiesces in-flight worker appends before detaching fd and preserves strict FIFO order across resume", async () => {
    const landedOffsets: number[] = [];
    setUsageLedgerAppendHook(offset => {
      if (offset !== undefined) landedOffsets.push(offset);
    });
    activateFencedLedgerAppends(undefined, { asyncWorker: true });

    holdBuffer = new SharedArrayBuffer(4);
    Atomics.store(new Int32Array(holdBuffer), 0, 1);
    await setUsageAppendWorkerHoldForTests(holdBuffer);

    appendUsageEntry(row("pre-freeze-1"));
    appendUsageEntry(row("pre-freeze-2"));

    const frozen = freezeLedgerAppends();
    expect(frozen.detachedFd).toBeUndefined();

    // Arrives while frozen: must queue strictly after pre-freeze rows.
    appendUsageEntry(row("during-freeze"));
    const quiescing = quiesceLedgerAppendWorker(frozen.fence, 5_000);

    await Bun.sleep(100);
    expect(landedOffsets).toHaveLength(0);
    releaseHold(holdBuffer);
    holdBuffer = null;

    const detachedFd = await quiescing;
    expect(typeof detachedFd).toBe("number");
    if (detachedFd !== undefined) closeSync(detachedFd);
    expect(idsOf()).toEqual(["pre-freeze-1", "pre-freeze-2"]);

    const successor = openLedgerSuccessor(usageLogPath());
    resumeLedgerAppends(frozen.fence, successor);
    await until(() => idsOf().length === 3, "held row drained after resume");
    expect(idsOf()).toEqual(["pre-freeze-1", "pre-freeze-2", "during-freeze"]);

    // Subsequent appends return to the worker cleanly.
    appendUsageEntry(row("post-resume"));
    await heldLedgerAppendsDrained();
    expect(idsOf()).toEqual(["pre-freeze-1", "pre-freeze-2", "during-freeze", "post-resume"]);
  });

  test("records worker append failure once and never invokes onLanded", async () => {
    let hooks = 0;
    setUsageLedgerAppendHook(() => { hooks += 1; });
    // Create a file that cannot be verified as a regular single-link file (directory at usage.jsonl).
    writeFileSync(usageLogPath(), "");
    activateFencedLedgerAppends(undefined, { asyncWorker: true });
    // Replace usage.jsonl with a non-file? Better: remove file so openVerifiedLedger fails with ENOENT since mayCreate=false.
    const { unlinkSync } = await import("node:fs");
    unlinkSync(usageLogPath());

    appendUsageEntry(row("missing-target"));
    await heldLedgerAppendsDrained();

    expect(hooks).toBe(0);
    expect(usageLedgerAppendFailureStats().count).toBe(1);
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.usage_ledger.count).toBe(1);
  });

  test("plain unbound worker mode keeps event loop responsive and flushes on shutdown", async () => {
    let hooks = 0;
    setUsageLedgerAppendHook(() => { hooks += 1; });
    setPlainUsageAppendWorkerEnabled(true);

    holdBuffer = new SharedArrayBuffer(4);
    Atomics.store(new Int32Array(holdBuffer), 0, 1);
    await setUsageAppendWorkerHoldForTests(holdBuffer);

    appendUsageEntry(row("plain-1"));
    appendUsageEntry(row("plain-2"));

    const t0 = performance.now();
    await Bun.sleep(100);
    expect(performance.now() - t0).toBeLessThan(180);
    expect(hooks).toBe(0);

    releaseHold(holdBuffer);
    holdBuffer = null;
    await flushUsageLedgerAppends(5_000);

    expect(hooks).toBe(2);
    expect(idsOf()).toEqual(["plain-1", "plain-2"]);
  });

  test("respawned fenced worker replays active configuration instead of failing with ELEDGER_WORKER_RESET", async () => {
    const landedOffsets: number[] = [];
    setUsageLedgerAppendHook(offset => {
      if (offset !== undefined) landedOffsets.push(offset);
    });
    setUsageAppendWorkerBackoffForTests(false);
    try {
      activateFencedLedgerAppends(undefined, { asyncWorker: true });
      appendUsageEntry(row("before-crash"));
      await heldLedgerAppendsDrained();
      expect(idsOf()).toEqual(["before-crash"]);

      // Simulate an unexpected worker exit while active.
      terminateUsageAppendWorkerForTests();
      await Bun.sleep(20);

      appendUsageEntry(row("after-crash"));
      await heldLedgerAppendsDrained();
      expect(usageLedgerAppendFailureStats().count).toBe(0);
      expect(idsOf()).toEqual(["before-crash", "after-crash"]);
      expect(landedOffsets).toHaveLength(2);
    } finally {
      setUsageAppendWorkerBackoffForTests(true);
    }
  });

  test("in-flight worker backlog triggers usageLedgerUnderPressure before ENOBUFS", async () => {
    activateFencedLedgerAppends(undefined, { asyncWorker: true });
    holdBuffer = new SharedArrayBuffer(4);
    Atomics.store(new Int32Array(holdBuffer), 0, 1);
    await setUsageAppendWorkerHoldForTests(holdBuffer);

    for (let i = 0; i < PRESSURE_ROWS; i += 1) {
      appendUsageEntry(row(`pressure-${i}`));
    }
    expect(usageLedgerUnderPressure()).toBe(true);

    releaseHold(holdBuffer);
    holdBuffer = null;
    await heldLedgerAppendsDrained();
    expect(usageLedgerUnderPressure()).toBe(false);
  });
});
