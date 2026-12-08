import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOwnedFileSpendJournal,
  createSpendReservationLedger,
  DEFAULT_SPEND_RESERVATION_POLICY,
  parseSpendJournalRecord,
  resetSharedSpendLedgerForTest,
  SPEND_LEDGER_JOURNAL_FILENAME,
} from "../../src/lib/spend-reservation-ledger";
import { acquireSpendLedgerOwner, mintSpendLedgerStorage, type SpendLedgerOwnerLease } from "../../src/lib/spend-ledger-owner";
import { createRequestSpendTracker } from "../../src/server/responses/request-spend";
import { snapshotRuntimeTelemetryCounters, resetRuntimeTelemetryForTests } from "../../src/lib/runtime-telemetry-store";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const homes: string[] = [];
const leases: SpendLedgerOwnerLease[] = [];
let prevHome: string | undefined;

function ownedHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocx-spend-batch-"));
  homes.push(dir);
  prevHome ??= process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = dir;
  resetSharedSpendLedgerForTest();
  resetRuntimeTelemetryForTests();
  leases.push(acquireSpendLedgerOwner());
  return dir;
}

afterEach(() => {
  for (const lease of leases.splice(0)) {
    try { lease.release(); } catch { /* ignore */ }
  }
  resetSharedSpendLedgerForTest();
  if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = prevHome;
  prevHome = undefined;
  for (const dir of homes.splice(0)) removeTreeWithRetry(dir);
});

describe("spend journal multi-record batching", () => {
  test("alreadySent charge + settle writes exact 4 JSONL records in 2 storage writes", () => {
    const dir = ownedHome();
    const journal = createOwnedFileSpendJournal(mintSpendLedgerStorage(SPEND_LEDGER_JOURNAL_FILENAME));
    const ledger = createSpendReservationLedger({ journal, salt: "test-salt" });
    const tracker = createRequestSpendTracker({ provider: "openai", spendInputEstimateTokens: 100, spendOutputCeilingTokens: 50 }, "root-1", ledger);

    expect(tracker.charge({ alreadySent: true })).toBe(true);
    tracker.settle({ inputTokens: 80, outputTokens: 20 });

    const lines = readFileSync(join(dir, SPEND_LEDGER_JOURNAL_FILENAME), "utf8").trim().split("\n");
    const kinds = lines.map(line => parseSpendJournalRecord(line)?.kind);
    expect(kinds).toEqual(["reserve", "dispatch", "settle", "forget"]);
    expect(ledger.snapshot("pool", "openai")).toMatchObject({ settled: 100, reserved: 0, unresolved: 0 });
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.spend_journal.count).toBe(2);
  });

  test("failed alreadySent + dispatchImmediately queues [reserve, dispatch] in pendingRecords and flushes on recovery", () => {
    const written: string[] = [];
    let failWrites = true;
    const journal = {
      read: () => [...written],
      append: (line: string) => {
        if (failWrites) throw new Error("EIO");
        written.push(line);
      },
      appendMany: (lines: readonly string[]) => {
        if (failWrites) throw new Error("EIO");
        written.push(...lines);
      },
      rewrite: (lines: readonly string[]) => {
        if (failWrites) throw new Error("EIO");
        written.splice(0, written.length, ...lines);
      },
    };
    const ledger = createSpendReservationLedger({
      journal,
      salt: "test-salt",
      policy: {
        ...DEFAULT_SPEND_RESERVATION_POLICY,
        pool: { maxTokens: 500 },
      },
    });

    const res = ledger.reserve({
      sendId: "send-fail-1",
      scopes: { poolId: "openai" },
      inputTokens: 100,
      outputCeilingTokens: 50,
      alreadySent: true,
      dispatchImmediately: true,
    });
    expect(res.reserved).toBe(true);
    expect(res.durable).toBe(false);
    // Unflushed already-sent debt blocks subsequent enforced reserves while disk is failing.
    const blocked = ledger.reserve({
      sendId: "send-enforced-2",
      scopes: { poolId: "openai" },
      inputTokens: 10,
      outputCeilingTokens: 10,
    });
    expect(blocked.reserved).toBe(false);

    // Once disk recovers, the next reserve flushes [reserve, dispatch] before writing its own record.
    failWrites = false;
    const recovered = ledger.reserve({
      sendId: "send-enforced-3",
      scopes: { poolId: "openai" },
      inputTokens: 10,
      outputCeilingTokens: 10,
    });
    expect(recovered.reserved).toBe(true);
    const kinds = written.map(line => parseSpendJournalRecord(line)?.kind);
    expect(kinds).toEqual(["reserve", "dispatch", "reserve"]);
  });

  test("resolveAndForget forgets already-resolved entries and ignores duplicate sendIds", () => {
    const written: string[] = [];
    const journal = {
      read: () => [...written],
      append: (line: string) => { written.push(line); },
      appendMany: (lines: readonly string[]) => { written.push(...lines); },
      rewrite: (lines: readonly string[]) => { written.splice(0, written.length, ...lines); },
    };
    const ledger = createSpendReservationLedger({ journal, salt: "test-salt" });
    ledger.reserve({ sendId: "s1", scopes: { poolId: "openai" }, inputTokens: 10, outputCeilingTokens: 10 });
    ledger.reserve({ sendId: "s2", scopes: { poolId: "openai" }, inputTokens: 20, outputCeilingTokens: 10 });
    ledger.settle("s1", { inputTokens: 10, outputTokens: 5 });

    const ok = ledger.resolveAndForget!([
      { sendId: "s1", outcome: "settled", usage: { inputTokens: 10, outputTokens: 5 } },
      { sendId: "s2", outcome: "settled", usage: { inputTokens: 20, outputTokens: 5 } },
      { sendId: "s2", outcome: "settled", usage: { inputTokens: 20, outputTokens: 5 } },
    ]);
    expect(ok).toBe(true);
    const kinds = written.map(line => parseSpendJournalRecord(line)?.kind);
    expect(kinds).toEqual(["reserve", "reserve", "settle", "settle", "forget", "forget"]);
  });
});
