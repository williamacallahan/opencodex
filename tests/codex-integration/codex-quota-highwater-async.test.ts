import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleHighWater, settleHighWater, supersedeHighWater, writeHighWater } from "../../src/codex/quota-handoff";
import { resetRuntimeTelemetryForTests, snapshotRuntimeTelemetryCounters } from "../../src/lib/runtime-telemetry-store";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const FILE = "codex-quota-highwater.json";
const previousHome = process.env.OPENCODEX_HOME;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-highwater-async-"));
  process.env.OPENCODEX_HOME = home;
  resetRuntimeTelemetryForTests();
  supersedeHighWater();
});

afterEach(async () => {
  await settleHighWater();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

const stored = (): { version: number; store_id: string; commit_seq: number } => JSON.parse(readFileSync(join(home, FILE), "utf8"));
const quotaWrites = (): number => snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count;
const quotaFailures = (): number => snapshotRuntimeTelemetryCounters().storageWriteFailures.quota;

function schedule(seqRef: { seq: number }, outcome: { written: number; failed: unknown[] }): void {
  scheduleHighWater(home, () => ({ storeId: "store-a", commitSeq: seqRef.seq }), {
    onWritten: () => { outcome.written += 1; },
    onFailed: (error) => { outcome.failed.push(error); },
  });
}

describe("high-water mark writes", () => {
  test("a burst of commits becomes one write in flight and one rerun that carries the newest sequence", async () => {
    const seqRef = { seq: 0 };
    const outcome = { written: 0, failed: [] as unknown[] };
    for (let seq = 1; seq <= 6; seq += 1) { seqRef.seq = seq; schedule(seqRef, outcome); }
    await settleHighWater();
    expect(stored()).toEqual({ version: 1, store_id: "store-a", commit_seq: 6 });
    expect(quotaWrites()).toBe(2);
    expect(outcome.failed).toEqual([]);
  });

  test("the rerun is skipped when nothing advanced while the first write was in flight", async () => {
    const seqRef = { seq: 4 };
    const outcome = { written: 0, failed: [] as unknown[] };
    schedule(seqRef, outcome);
    schedule(seqRef, outcome);
    await settleHighWater();
    expect(quotaWrites()).toBe(1);
    expect(stored().commit_seq).toBe(4);
  });

  test("the file never goes backwards across successive bursts", async () => {
    const seqRef = { seq: 0 };
    const outcome = { written: 0, failed: [] as unknown[] };
    const seen: number[] = [];
    for (let burst = 0; burst < 4; burst += 1) {
      for (let i = 0; i < 3; i += 1) { seqRef.seq += 1; schedule(seqRef, outcome); }
      await settleHighWater();
      seen.push(stored().commit_seq);
    }
    expect(seen).toEqual([3, 6, 9, 12]);
  });

  test("a synchronous publication supersedes an async write that has not reached its rename", async () => {
    const outcome = { written: 0, failed: [] as unknown[] };
    schedule({ seq: 1 }, outcome);
    supersedeHighWater();
    writeHighWater(home, "store-a", 9);
    await settleHighWater();
    // Let the superseded write run to completion; it must discard its temp file instead of publishing.
    await Bun.sleep(100);
    expect(stored().commit_seq).toBe(9);
    expect(outcome.written).toBe(0);
    expect(readdirSync(home).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  test("publication goes through a temp file and rename, leaving only the finished file", async () => {
    const outcome = { written: 0, failed: [] as unknown[] };
    schedule({ seq: 3 }, outcome);
    await settleHighWater();
    expect(readdirSync(home).filter(name => name.includes(".tmp"))).toEqual([]);
    expect(stored().commit_seq).toBe(3);
    expect(outcome.written).toBe(1);
  });

  test("a failed write reaches the quota failure counter and the caller, and leaves no temp file", async () => {
    mkdirSync(join(home, FILE));
    const outcome = { written: 0, failed: [] as unknown[] };
    schedule({ seq: 2 }, outcome);
    await settleHighWater();
    expect(outcome.written).toBe(0);
    expect(outcome.failed).toHaveLength(1);
    expect(quotaFailures()).toBe(1);
    expect(readdirSync(home).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });
});
