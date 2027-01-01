import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { linkSync, mkdtempSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOwnedFileSpendJournal,
  createSpendReservationLedger,
  DEFAULT_SPEND_RESERVATION_POLICY,
  flushSharedSpendJournal,
  parseSpendJournalRecord,
  resetSharedSpendLedgerForTest,
  setSharedSpendJournalAsyncWorkerEnabled,
  setSpendJournalFaultForTests,
  sharedSpendLedger,
  SPEND_LEDGER_JOURNAL_FILENAME,
} from "../../src/lib/spend-reservation-ledger";
import { SpendJournalFileWriter } from "../../src/lib/spend-journal-io";
import {
  hasPendingSpendJournalWorkerOps,
  setSpendJournalWorkerBackoffForTests,
  setSpendJournalWorkerHoldForTests,
  terminateSpendJournalWorkerForTests,
} from "../../src/lib/spend-journal-worker-client";
import {
  acquireSpendLedgerOwner,
  mintSpendLedgerStorage,
  type SpendLedgerOwnerLease,
} from "../../src/lib/spend-ledger-owner";
import {
  resetRuntimeTelemetryForTests,
  snapshotRuntimeTelemetryCounters,
} from "../../src/lib/runtime-telemetry-store";
import { acquireSpendLedgerServerLifecycle } from "../../src/server/index/spend-ledger-lifecycle";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const homes: string[] = [];
const leases: SpendLedgerOwnerLease[] = [];
let prevHome: string | undefined;
let holdBuffer: SharedArrayBuffer | null = null;

function releaseHold(buffer: SharedArrayBuffer): void {
  const view = new Int32Array(buffer);
  Atomics.store(view, 0, 0);
  Atomics.notify(view, 0);
}

function ownedHome(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  homes.push(dir);
  prevHome ??= process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = dir;
  resetSharedSpendLedgerForTest();
  resetRuntimeTelemetryForTests();
  leases.push(acquireSpendLedgerOwner(dir));
  return dir;
}

async function until(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

afterEach(async () => {
  setSpendJournalFaultForTests(undefined);
  if (holdBuffer) {
    releaseHold(holdBuffer);
    holdBuffer = null;
  }
  await setSpendJournalWorkerHoldForTests(null);
  await flushSharedSpendJournal(5_000);
  setSharedSpendJournalAsyncWorkerEnabled(false);
  for (const lease of leases.splice(0)) {
    try { lease.release(); } catch { /* ignore */ }
  }
  resetSharedSpendLedgerForTest();
  if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = prevHome;
  prevHome = undefined;
  for (const dir of homes.splice(0)) removeTreeWithRetry(dir);
});

describe("spend-journal worker", () => {
  test("observe-only writes stay off the serving thread during a held write and replay identically after flush", async () => {
    const dir = ownedHome("ocx-spend-worker-observe-");
    setSharedSpendJournalAsyncWorkerEnabled(true);
    const ledger = sharedSpendLedger();

    holdBuffer = new SharedArrayBuffer(4);
    Atomics.store(new Int32Array(holdBuffer), 0, 1);
    await setSpendJournalWorkerHoldForTests(holdBuffer);

    const underFullSuiteLoad = process.env.CI === "true" || process.env.OCX_TEST_FULL_SUITE === "1";
    const start = performance.now();
    const res1 = ledger.reserve({
      sendId: "send-1",
      scopes: { poolId: "openai" },
      inputTokens: 100,
      outputCeilingTokens: 50,
    });
    expect(res1.reserved).toBe(true);
    expect(ledger.markDispatched("send-1")).toBe(true);
    expect(ledger.settle("send-1", { inputTokens: 80, outputTokens: 20 })).toBe(true);
    expect(performance.now() - start).toBeLessThan(underFullSuiteLoad ? 150 : 50);

    // Wait for the observe-only micro-batch timer to post the coalesced batch onto the held worker.
    await until(() => hasPendingSpendJournalWorkerOps(join(realpathSync.native(dir), SPEND_LEDGER_JOURNAL_FILENAME)), "spend batch posted");

    // Serving-thread timers stay responsive while the worker thread is blocked.
    const ticks: number[] = [];
    const holdStart = performance.now();
    for (let i = 0; i < 6; i += 1) {
      const t0 = performance.now();
      await Bun.sleep(45);
      ticks.push(performance.now() - t0);
    }
    expect(performance.now() - holdStart).toBeGreaterThanOrEqual(250);
    expect(Math.max(...ticks)).toBeLessThan(underFullSuiteLoad ? 350 : 120);

    releaseHold(holdBuffer);
    holdBuffer = null;
    await flushSharedSpendJournal(5_000);

    const journalPath = join(dir, SPEND_LEDGER_JOURNAL_FILENAME);
    const kinds = readFileSync(journalPath, "utf8")
      .trim()
      .split("\n")
      .map(line => parseSpendJournalRecord(line)?.kind);
    expect(kinds).toEqual(["reserve", "dispatch", "settle"]);

    const replayed = createSpendReservationLedger({
      journal: createOwnedFileSpendJournal(mintSpendLedgerStorage(SPEND_LEDGER_JOURNAL_FILENAME)),
      salt: readFileSync(join(dir, "spend-ledger.salt"), "utf8").trim(),
    });
    expect(replayed.snapshot("pool", "openai")).toMatchObject({ settled: 100, reserved: 0, unresolved: 0 });

    const metrics = snapshotRuntimeTelemetryCounters().storageWriteDuration.spend_journal;
    // Observe-only micro-batching coalesces the 3 rapid writes into a single worker IPC/syscall batch.
    expect(metrics.count).toBe(1);
    expect(metrics.sum).toBeGreaterThanOrEqual(0.2);
  });

  test("enforced ceilings keep synchronous durability-before-admission and refuse while quiescing from observe-only", async () => {
    const dir = ownedHome("ocx-spend-worker-enforced-");
    setSharedSpendJournalAsyncWorkerEnabled(true);
    const ledger = sharedSpendLedger();

    // Queue an observe-only write on the held worker.
    holdBuffer = new SharedArrayBuffer(4);
    Atomics.store(new Int32Array(holdBuffer), 0, 1);
    await setSpendJournalWorkerHoldForTests(holdBuffer);

    expect(ledger.reserve({
      sendId: "obs-1",
      scopes: { poolId: "openai" },
      inputTokens: 10,
      outputCeilingTokens: 10,
    }).reserved).toBe(true);

    // Flip live to enforced while the worker write is still blocked.
    ledger.reconfigure({
      ...DEFAULT_SPEND_RESERVATION_POLICY,
      pool: { maxTokens: 500 },
    });

    const refusedDuringQuiesce = ledger.reserve({
      sendId: "enf-blocked",
      scopes: { poolId: "openai" },
      inputTokens: 20,
      outputCeilingTokens: 20,
    });
    expect(refusedDuringQuiesce).toEqual({
      reserved: false,
      denial: { reason: "reserve-not-durable", sendId: "enf-blocked" },
    });

    // Release hold so the worker drains obs-1 and closes its fd cleanly.
    releaseHold(holdBuffer);
    holdBuffer = null;

    let admitted = false;
    await until(() => {
      const decision = ledger.reserve({
        sendId: "enf-after-quiesce",
        scopes: { poolId: "openai" },
        inputTokens: 20,
        outputCeilingTokens: 20,
      });
      admitted = decision.reserved;
      return admitted;
    }, "enforced reserve admitted after worker quiesce");
    expect(admitted).toBe(true);

    const kinds = readFileSync(join(dir, SPEND_LEDGER_JOURNAL_FILENAME), "utf8")
      .trim()
      .split("\n")
      .map(line => parseSpendJournalRecord(line)?.kind);
    expect(kinds).toEqual(["reserve", "reserve"]);
  });

  test("server lifecycle stop flushes queued observe-only writes before releasing the owner lease", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-spend-worker-stop-"));
    homes.push(dir);
    prevHome ??= process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = dir;
    resetSharedSpendLedgerForTest();
    resetRuntimeTelemetryForTests();

    const lifecycle = acquireSpendLedgerServerLifecycle(dir);
    const ledger = sharedSpendLedger();
    let stopped = false;
    const tracked = lifecycle.track({
      async stop(_closeActiveConnections?: boolean) { stopped = true; },
    });

    holdBuffer = new SharedArrayBuffer(4);
    Atomics.store(new Int32Array(holdBuffer), 0, 1);
    await setSpendJournalWorkerHoldForTests(holdBuffer);

    expect(ledger.reserve({
      sendId: "shutdown-1",
      scopes: { poolId: "openai" },
      inputTokens: 50,
      outputCeilingTokens: 10,
    }).reserved).toBe(true);

    const stopPromise = tracked.stop(true);
    await Bun.sleep(60);
    expect(stopped).toBe(true);

    releaseHold(holdBuffer);
    holdBuffer = null;
    await stopPromise;
    lifecycle.release();

    const kinds = readFileSync(join(dir, SPEND_LEDGER_JOURNAL_FILENAME), "utf8")
      .trim()
      .split("\n")
      .map(line => parseSpendJournalRecord(line)?.kind);
    expect(kinds).toEqual(["reserve"]);
  });

  test("reconfigure to enforced recovers cleanly if the observe-only worker crashes during quiesce", async () => {
    ownedHome("ocx-spend-worker-quiesce-crash-");
    setSharedSpendJournalAsyncWorkerEnabled(true);
    setSpendJournalWorkerBackoffForTests(false);
    try {
      const ledger = sharedSpendLedger();
      holdBuffer = new SharedArrayBuffer(4);
      Atomics.store(new Int32Array(holdBuffer), 0, 1);
      await setSpendJournalWorkerHoldForTests(holdBuffer);

      expect(ledger.reserve({
        sendId: "obs-crash",
        scopes: { poolId: "openai" },
        inputTokens: 10,
        outputCeilingTokens: 10,
      }).reserved).toBe(true);

      ledger.reconfigure({
        ...DEFAULT_SPEND_RESERVATION_POLICY,
        pool: { maxTokens: 500 },
      });
      // Crash the worker while quiesce is waiting instead of releasing the hold cleanly.
      terminateSpendJournalWorkerForTests();
      releaseHold(holdBuffer);
      holdBuffer = null;

      let admitted = false;
      await until(() => {
        admitted = ledger.reserve({
          sendId: "enf-after-crash",
          scopes: { poolId: "openai" },
          inputTokens: 20,
          outputCeilingTokens: 20,
        }).reserved;
        return admitted;
      }, "enforced reserve admitted after quiesce worker crash");
      expect(admitted).toBe(true);
    } finally {
      setSpendJournalWorkerBackoffForTests(true);
    }
  });

  test("observe-mode reserves at compactAfterRecords (8,192) batch and compact to a single checkpoint", async () => {
    const dir = ownedHome("ocx-spend-worker-compact-8192-");
    setSharedSpendJournalAsyncWorkerEnabled(true);
    const ledger = sharedSpendLedger();
    const totalReserves = 8_192;
    for (let i = 0; i < totalReserves; i += 1) {
      expect(ledger.reserve({
        sendId: `cmp-${i}`,
        scopes: { poolId: "openai" },
        inputTokens: 1,
        outputCeilingTokens: 0,
      }).reserved).toBe(true);
    }

    const journalPath = join(dir, SPEND_LEDGER_JOURNAL_FILENAME);
    await until(() => {
      try {
        const lines = readFileSync(journalPath, "utf8").trim().split("\n").filter(Boolean);
        return lines.length === 1 && parseSpendJournalRecord(lines[0]!)?.kind === "checkpoint";
      } catch {
        return false;
      }
    }, "spend-ledger.jsonl compacted to single checkpoint");

    await flushSharedSpendJournal(5_000);

    const lines = readFileSync(journalPath, "utf8").trim().split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(parseSpendJournalRecord(lines[0]!)?.kind).toBe("checkpoint");

    // Batched at 64 lines per append plus 1 compaction rewrite (129 writes vs 8,192+).
    const stats = snapshotRuntimeTelemetryCounters().storageWriteDuration.spend_journal;
    expect(stats.count).toBeLessThan(200);

    const replayed = createSpendReservationLedger({
      journal: createOwnedFileSpendJournal(mintSpendLedgerStorage(SPEND_LEDGER_JOURNAL_FILENAME)),
      salt: readFileSync(join(dir, "spend-ledger.salt"), "utf8").trim(),
    });
    expect(replayed.snapshot("pool", "openai")).toMatchObject({ settled: 0, reserved: 0, unresolved: totalReserves });
  });

  test("observe-mode compaction waits for in-flight appends in FIFO order and preserves settled state", async () => {
    const dir = ownedHome("ocx-spend-worker-compact-fifo-");
    setSharedSpendJournalAsyncWorkerEnabled(true);
    const ledger = sharedSpendLedger();
    ledger.reconfigure({
      ...DEFAULT_SPEND_RESERVATION_POLICY,
      compactAfterRecords: 6,
    });

    holdBuffer = new SharedArrayBuffer(4);
    Atomics.store(new Int32Array(holdBuffer), 0, 1);
    await setSpendJournalWorkerHoldForTests(holdBuffer);

    for (let i = 0; i < 3; i += 1) {
      expect(ledger.reserve({
        sendId: `fifo-${i}`,
        scopes: { poolId: "openai" },
        inputTokens: 10,
        outputCeilingTokens: 5,
      }).reserved).toBe(true);
      expect(ledger.markDispatched(`fifo-${i}`)).toBe(true);
      expect(ledger.settle(`fifo-${i}`, { inputTokens: 8, outputTokens: 2 })).toBe(true);
    }

    const journalPath = join(dir, SPEND_LEDGER_JOURNAL_FILENAME);
    const realJournalPath = join(realpathSync.native(dir), SPEND_LEDGER_JOURNAL_FILENAME);
    await until(() => hasPendingSpendJournalWorkerOps(realJournalPath), "FIFO append batch posted");
    // While the append batch is still blocked in the worker, compaction must not have written a checkpoint.
    expect(readFileSync(journalPath, "utf8")).toBe("");

    releaseHold(holdBuffer);
    holdBuffer = null;

    await until(() => {
      try {
        const lines = readFileSync(journalPath, "utf8").trim().split("\n").filter(Boolean);
        return lines.length === 1 && parseSpendJournalRecord(lines[0]!)?.kind === "checkpoint";
      } catch {
        return false;
      }
    }, "deferred checkpoint rewrite after FIFO appends drained");

    await flushSharedSpendJournal(5_000);
    const replayed = createSpendReservationLedger({
      journal: createOwnedFileSpendJournal(mintSpendLedgerStorage(SPEND_LEDGER_JOURNAL_FILENAME)),
      salt: readFileSync(join(dir, "spend-ledger.salt"), "utf8").trim(),
    });
    expect(replayed.snapshot("pool", "openai")).toMatchObject({ settled: 30, reserved: 0, unresolved: 0 });
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.spend_journal.count).toBe(2);
  });

  test("observe-mode compaction never overtakes a failed append batch", async () => {
    const dir = ownedHome("ocx-spend-worker-compact-fail-");
    setSharedSpendJournalAsyncWorkerEnabled(true);
    const ledger = sharedSpendLedger();
    ledger.reconfigure({
      ...DEFAULT_SPEND_RESERVATION_POLICY,
      compactAfterRecords: 2,
    });

    // Write one initial record synchronously before adding an extra hard link so the worker's
    // appendLines call fails with extra-hard-link without touching the original file.
    const journalPath = join(dir, SPEND_LEDGER_JOURNAL_FILENAME);
    const originalJournal = createOwnedFileSpendJournal(mintSpendLedgerStorage(SPEND_LEDGER_JOURNAL_FILENAME));
    originalJournal.append(JSON.stringify({ v: 1, kind: "lost", send: "seed-line", at: 1 }));
    const before = readFileSync(journalPath, "utf8");
    const alias = join(dir, "spend-extra-link");
    linkSync(journalPath, alias);

    try {
      expect(ledger.reserve({
        sendId: "fail-1",
        scopes: { poolId: "openai" },
        inputTokens: 10,
        outputCeilingTokens: 5,
      }).reserved).toBe(true);
      expect(ledger.reserve({
        sendId: "fail-2",
        scopes: { poolId: "openai" },
        inputTokens: 10,
        outputCeilingTokens: 5,
      }).reserved).toBe(true);

      await until(() => ledger.persistFailures >= 1, "failed observe-only append recorded");
      // Give any erroneous follow-up rewrite time to land.
      await Bun.sleep(100);
      expect(readFileSync(journalPath, "utf8")).toBe(before);
    } finally {
      unlinkSync(alias);
    }
  });

  test.skipIf(process.platform === "win32")("SpendJournalFileWriter rate-limits lstat rechecks when configured with statRecheckMs", () => {
    const dir = ownedHome("ocx-spend-stat-recheck-");
    const journalPath = join(dir, SPEND_LEDGER_JOURNAL_FILENAME);
    let clock = 10_000;
    const nowSpy = spyOn(Date, "now").mockImplementation(() => clock);
    let statCalls = 0;
    setSpendJournalFaultForTests((step) => {
      if (step === "stat") statCalls += 1;
    });
    const writer = new SpendJournalFileWriter(journalPath, 1_000);
    try {
      writer.appendLines([JSON.stringify({ v: 1, kind: "lost", send: "s1", at: 1 })]);
      expect(statCalls).toBe(1);

      clock = 10_999;
      writer.appendLines([JSON.stringify({ v: 1, kind: "lost", send: "s2", at: 2 })]);
      expect(statCalls).toBe(1);

      clock = 11_000;
      writer.appendLines([JSON.stringify({ v: 1, kind: "lost", send: "s3", at: 3 })]);
      expect(statCalls).toBe(2);
    } finally {
      writer.close();
      setSpendJournalFaultForTests(undefined);
      nowSpy.mockRestore();
    }
  });
});
