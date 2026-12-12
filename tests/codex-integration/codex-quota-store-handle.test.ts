import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeQuotaStoreHandle, commitQuotaStore, quotaStoreHandleStatsForTests, setQuotaStoreAfterOpenHookForTests, type QuotaStoreChanges } from "../../src/codex/quota-store";
import { runQuotaStoreRequest } from "../../src/codex/quota-store-client";
import { snapshotRuntimeTelemetryCounters } from "../../src/lib/runtime-telemetry-store";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const STORE = "codex-quota.sqlite";
const previousHome = process.env.OPENCODEX_HOME;
let home: string;

const rows = (accountId: string, percent: number): QuotaStoreChanges => ({
  quotaUpserts: [{ accountId, quotaJson: JSON.stringify({ weeklyPercent: percent, updatedAt: 1 }), mainPolicyJson: null }],
  quotaDeletes: [], sampleInserts: [], sampleDeletes: [],
});
const importing = (storeId: string): QuotaStoreChanges => ({ ...rows("pool-a", 1), replaceAll: true, identity: { storeId, generation: 1 } });
const owned = (storeId: string, percent: number): QuotaStoreChanges => ({ ...rows("pool-a", percent), expectStoreId: storeId });

function meta(path: string, name: string): string | undefined {
  const db = new Database(path);
  try { return db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE name = ?").get(name)?.value; } finally { db.close(); }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-quota-handle-"));
  process.env.OPENCODEX_HOME = home;
  closeQuotaStoreHandle();
});

afterEach(() => {
  closeQuotaStoreHandle();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("Codex quota store write handle", () => {
  test("one handle serves every commit, and a failed commit drops it so the next one reopens", () => {
    const before = quotaStoreHandleStatsForTests();
    commitQuotaStore(home, importing("a".repeat(32)));
    for (let percent = 2; percent < 22; percent += 1) commitQuotaStore(home, owned("a".repeat(32), percent));
    expect(quotaStoreHandleStatsForTests().opens - before.opens).toBe(1);
    expect(meta(join(home, STORE), "commit_seq")).toBe("21");
    expect(() => commitQuotaStore(home, owned("b".repeat(32), 50))).toThrow("identity changed");
    expect(quotaStoreHandleStatsForTests().open).toBe(false);
    commitQuotaStore(home, owned("a".repeat(32), 30));
    expect(quotaStoreHandleStatsForTests().opens - before.opens).toBe(2);
  });

  test("a database file replaced between two commits is never written through the old inode", () => {
    commitQuotaStore(home, importing("a".repeat(32)));
    const path = join(home, STORE);
    const fold = new Database(path);
    fold.run("PRAGMA wal_checkpoint(TRUNCATE)");
    fold.close();
    closeQuotaStoreHandle();
    commitQuotaStore(home, owned("a".repeat(32), 2));
    const opensBefore = quotaStoreHandleStatsForTests().opens;
    // A restore: the same store (same identity) arrives as a new file, and the old one is set aside.
    const fold2 = new Database(path);
    fold2.run("PRAGMA wal_checkpoint(TRUNCATE)");
    fold2.close();
    renameSync(path, `${path}.old`);
    copyFileSync(`${path}.old`, path);
    chmodSync(path, 0o600);
    for (const suffix of ["-wal", "-shm"]) if (existsSync(path + suffix)) unlinkSync(path + suffix);
    const oldBytes = readFileSync(`${path}.old`);
    commitQuotaStore(home, owned("a".repeat(32), 3));
    expect(quotaStoreHandleStatsForTests().opens).toBe(opensBefore + 1);
    expect(meta(path, "commit_seq")).toBe("3");
    expect(readFileSync(`${path}.old`).equals(oldBytes)).toBe(true);
  });

  test("a database that vanished is reopened empty and the identity check refuses the write", () => {
    commitQuotaStore(home, importing("a".repeat(32)));
    closeQuotaStoreHandle();
    commitQuotaStore(home, owned("a".repeat(32), 2));
    const path = join(home, STORE);
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(path + suffix)) renameSync(path + suffix, `${path}.gone${suffix}`);
    expect(() => commitQuotaStore(home, owned("a".repeat(32), 3))).toThrow("identity changed");
    expect(meta(path, "commit_seq")).toBeUndefined();
  });

  test("the worker keeps one handle across commits, closes it on request, reopens after, and a respawned worker starts without one", async () => {
    const commit = (percent: number) => runQuotaStoreRequest({ op: "commit", dir: home, changes: percent === 1 ? importing("c".repeat(32)) : owned("c".repeat(32), percent) });
    // The worker may be shared with earlier tests of the same process: measure from a closed handle.
    await runQuotaStoreRequest({ op: "close" });
    const base = (await runQuotaStoreRequest({ op: "stats" })).handle!;
    const countBefore = snapshotRuntimeTelemetryCounters().quotaStoreCommitDuration.count;
    for (let percent = 1; percent <= 12; percent += 1) await commit(percent);
    expect((await runQuotaStoreRequest({ op: "stats" })).handle).toMatchObject({ opens: base.opens + 1, open: true });
    // The in-worker commit time is its own series: one observation per commit.
    expect(snapshotRuntimeTelemetryCounters().quotaStoreCommitDuration.count - countBefore).toBe(12);
    await runQuotaStoreRequest({ op: "close" });
    expect((await runQuotaStoreRequest({ op: "stats" })).handle).toMatchObject({ opens: base.opens + 1, closes: base.closes + 1, open: false });
    await commit(13);
    expect((await runQuotaStoreRequest({ op: "stats" })).handle).toMatchObject({ opens: base.opens + 2, open: true });
    await runQuotaStoreRequest({ op: "exit" }).catch(() => undefined);
    expect((await runQuotaStoreRequest({ op: "stats" })).handle).toMatchObject({ opens: 0, open: false });
    await commit(14);
    expect(meta(join(home, STORE), "commit_seq")).toBe("14");
  });
});

describe("Codex quota store write handle: open race, contention and shutdown", () => {
  test("a rename-over between the open and the identity stat is retried, so the handle never lives on an unlinked file", () => {
    commitQuotaStore(home, importing("a".repeat(32)));
    closeQuotaStoreHandle();
    const path = join(home, STORE);
    const fold = new Database(path);
    fold.run("PRAGMA wal_checkpoint(TRUNCATE)");
    fold.close();
    let swapped = false;
    setQuotaStoreAfterOpenHookForTests(() => {
      if (swapped) return;
      swapped = true;
      renameSync(path, `${path}.old`);
      copyFileSync(`${path}.old`, path);
      chmodSync(path, 0o600);
      for (const suffix of ["-wal", "-shm"]) if (existsSync(path + suffix)) unlinkSync(path + suffix);
    });
    try { commitQuotaStore(home, owned("a".repeat(32), 2)); } finally { setQuotaStoreAfterOpenHookForTests(undefined); }
    // The commit landed in the file the path names now, not in the one that was set aside mid-open.
    expect(meta(path, "commit_seq")).toBe("2");
    expect(meta(`${path}.old`, "commit_seq")).not.toBe("2");
  });

  test("SQLITE_BUSY rolls back and keeps the handle; any other failure drops it", () => {
    commitQuotaStore(home, importing("a".repeat(32)));
    const opens = quotaStoreHandleStatsForTests().opens;
    const rival = new Database(join(home, STORE));
    rival.run("PRAGMA busy_timeout=10");
    rival.run("BEGIN IMMEDIATE");
    try {
      expect(() => commitQuotaStore(home, owned("a".repeat(32), 2))).toThrow();
    } finally { rival.run("ROLLBACK"); rival.close(); }
    expect(quotaStoreHandleStatsForTests()).toMatchObject({ open: true, opens });
    commitQuotaStore(home, owned("a".repeat(32), 3));
    expect(quotaStoreHandleStatsForTests().opens).toBe(opens);
    expect(() => commitQuotaStore(home, owned("z".repeat(32), 4))).toThrow("identity changed");
    expect(quotaStoreHandleStatsForTests().open).toBe(false);
  });
});
