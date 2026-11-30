/**
 * A ledger at or above the inline ceiling is never rebuilt on the calling thread: when no worker can
 * rebuild it the reader gets the busy answer and the index stays empty, instead of the serving thread
 * ingesting the whole ledger.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  closeRequestHistoryIndex,
  openRequestHistoryIndex,
  requestHistoryDb,
  RequestHistoryIndexBusyError,
  setRequestHistoryInlineRebuildMaxBytesForTests,
  setRequestHistoryRebuildJobFactoryForTests,
  setRequestHistoryWorkerFailureCooldownMsForTests,
  setRequestHistoryWorkerRebuildMinBytesForTests,
} from "../../src/routing/history/indexer";
import { resetUsageReadCacheForTests, usageLogPath, type PersistedUsageEntry } from "../../src/usage/log";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let testDir = "";
let previousHome: string | undefined;

function ledger(rows: number): string {
  let text = "";
  for (let index = 0; index < rows; index++) {
    const row: PersistedUsageEntry = {
      requestId: `req-${index}`, timestamp: 1_000 + index, provider: "a", model: "m1", status: 200, durationMs: 10, usageStatus: "reported",
    };
    text += `${JSON.stringify(row)}\n`;
  }
  return text;
}

function writeLedger(text: string): void {
  const path = usageLogPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.next`, text);
  renameSync(`${path}.next`, path);
}

function rowsInIndex(): number {
  return (requestHistoryDb().query("SELECT count(*) AS count FROM requests").get() as { count: number }).count;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-history-ceiling-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageReadCacheForTests();
  closeRequestHistoryIndex();
});

afterEach(async () => {
  closeRequestHistoryIndex();
  setRequestHistoryInlineRebuildMaxBytesForTests(undefined);
  setRequestHistoryRebuildJobFactoryForTests(undefined);
  setRequestHistoryWorkerFailureCooldownMsForTests(undefined);
  setRequestHistoryWorkerRebuildMinBytesForTests(undefined);
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(testDir);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) removeTreeWithRetry(testDir);
});

const failingJob = (message: string) => () => ({
  build: async () => { throw new Error(message); },
  dispose: async () => {},
  afterExit: async (cleanup: () => void) => { cleanup(); },
});

describe("inline rebuild ceiling", () => {
  // Every case sets the worker threshold below the fixture, so the worker path is the one taken.
  beforeEach(() => {
    setRequestHistoryWorkerRebuildMinBytesForTests(0);
    setRequestHistoryInlineRebuildMaxBytesForTests(1024);
    setRequestHistoryWorkerFailureCooldownMsForTests(0);
  });

  test("a worker that cannot start leaves a ledger above the ceiling unindexed and the reader busy", async () => {
    setRequestHistoryRebuildJobFactoryForTests(() => { throw new Error("worker cannot start"); });
    writeLedger(ledger(40));
    await expect(openRequestHistoryIndex()).rejects.toMatchObject({
      name: "RequestHistoryIndexBusyError",
      message: expect.stringContaining("too large to rebuild inline"),
    });
    expect(rowsInIndex()).toBe(0);
  });

  test("a failing worker build reaches the reader as that failure, never as an inline rebuild", async () => {
    setRequestHistoryRebuildJobFactoryForTests(failingJob("injected worker build failure"));
    writeLedger(ledger(40));
    for (let attempt = 0; attempt < 4; attempt++) {
      await expect(openRequestHistoryIndex()).rejects.toThrow("injected worker build failure");
    }
    expect(rowsInIndex()).toBe(0);
  });

  test("after three failed worker builds a large ledger is rebuilt by the next working worker", async () => {
    setRequestHistoryRebuildJobFactoryForTests(failingJob("injected worker build failure"));
    writeLedger(ledger(40));
    await expect(openRequestHistoryIndex()).rejects.toThrow("injected worker build failure");
    await expect(openRequestHistoryIndex()).rejects.toThrow("injected worker build failure");
    setRequestHistoryRebuildJobFactoryForTests(undefined);
    const meta = await openRequestHistoryIndex();
    expect(meta.indexedRows).toBe(40);
    expect(rowsInIndex()).toBe(40);
  });

  test("a ledger below the ceiling still rebuilds inline when no worker can start", async () => {
    setRequestHistoryRebuildJobFactoryForTests(() => { throw new Error("worker cannot start"); });
    setRequestHistoryInlineRebuildMaxBytesForTests(1024 * 1024);
    writeLedger(ledger(40));
    const meta = await openRequestHistoryIndex();
    expect(meta.indexedRows).toBe(40);
    expect(rowsInIndex()).toBe(40);
  });
});

describe("an inline reset replaces the index file instead of emptying it", () => {
  // An open descriptor keeps the old file's inode allocated, so a new file can never reuse its number.
  let pinnedOldIndex: number | undefined;
  afterEach(() => {
    if (pinnedOldIndex !== undefined) closeSync(pinnedOldIndex);
    pinnedOldIndex = undefined;
  });

  async function indexLargeLedger(): Promise<{ indexPath: string; inodeBefore: number }> {
    writeLedger(ledger(40));
    const { dbPath } = await openRequestHistoryIndex();
    expect(rowsInIndex()).toBe(40);
    pinnedOldIndex = openSync(dbPath, "r");
    setRequestHistoryInlineRebuildMaxBytesForTests(1024);
    return { indexPath: dbPath, inodeBefore: statSync(dbPath).ino };
  }

  test("a ledger rewritten in place to a small one gets a new index file holding exactly its rows", async () => {
    const { indexPath, inodeBefore } = await indexLargeLedger();
    writeFileSync(usageLogPath(), ledger(3));
    const meta = await openRequestHistoryIndex();
    expect(statSync(indexPath).ino).not.toBe(inodeBefore);
    expect(meta.indexedRows).toBe(3);
    expect(rowsInIndex()).toBe(3);
  });

  test("a ledger that disappears gets a new, empty index file", async () => {
    const { indexPath, inodeBefore } = await indexLargeLedger();
    rmSync(usageLogPath());
    const meta = await openRequestHistoryIndex();
    expect(statSync(indexPath).ino).not.toBe(inodeBefore);
    expect(meta.indexedRows).toBe(0);
    expect(rowsInIndex()).toBe(0);
  });
});
