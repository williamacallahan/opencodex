import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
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
  sharedSpendLedger,
  SPEND_LEDGER_JOURNAL_FILENAME,
} from "../../src/lib/spend-reservation-ledger";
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
      async stop() { stopped = true; },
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
});
