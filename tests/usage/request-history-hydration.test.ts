/**
 * The request-history index stores where each row sits in `usage.jsonl`; pages and details read the
 * row from there. These cases pin what a reader may return when the ledger and the index agree on
 * order, duplicates, and when they stop agreeing between selection and hydration.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeRequestHistoryIndex,
  queryRequestHistory,
  requestHistoryRowById,
  RequestHistoryIndexBusyError,
} from "../../src/routing/history/indexer";
import * as ledgerScannerModule from "../../src/usage/ledger-scanner";
import { resetUsageReadCacheForTests, usageLogPath, type PersistedUsageEntry } from "../../src/usage/log";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let testDir = "";
let previousHome: string | undefined;

function entry(requestId: string, timestamp: number, overrides: Partial<PersistedUsageEntry> = {}): PersistedUsageEntry {
  return {
    requestId, timestamp, provider: "a", model: "m1", status: 200, durationMs: 10, usageStatus: "reported", ...overrides,
  };
}

function writeLedger(rows: PersistedUsageEntry[]): void {
  // Replace the file, as retention does, so each ledger is a new inode.
  const path = usageLogPath();
  writeFileSync(`${path}.next`, rows.map(row => `${JSON.stringify(row)}\n`).join(""));
  renameSync(`${path}.next`, path);
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-history-hydration-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageReadCacheForTests();
  closeRequestHistoryIndex();
});

afterEach(async () => {
  closeRequestHistoryIndex();
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(testDir);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) removeTreeWithRetry(testDir);
});

describe("request-history hydration from the ledger", () => {
  test("page order differs from physical order across two tied, filtered pages", async () => {
    // Physical order is neither timestamp nor id order, and three rows tie on the newest timestamp.
    writeLedger([
      entry("r-b", 500),
      entry("other-1", 900, { provider: "z" }),
      entry("r-d", 700),
      entry("r-a", 700),
      entry("r-c", 700),
      entry("other-2", 700, { provider: "z" }),
      entry("r-e", 100),
    ]);
    const first = await queryRequestHistory({ provider: "a" }, null, 2);
    expect(first.rows.map(row => row.requestId)).toEqual(["r-d", "r-c"]);
    expect(first.hasMore).toBe(true);
    const second = await queryRequestHistory({ provider: "a" }, first.nextCursor, 2);
    expect(second.rows.map(row => row.requestId)).toEqual(["r-a", "r-b"]);
    expect(second.hasMore).toBe(true);
    const third = await queryRequestHistory({ provider: "a" }, second.nextCursor, 2);
    expect(third.rows.map(row => row.requestId)).toEqual(["r-e"]);
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeUndefined();
  });

  test("detail returns the first occurrence of a duplicated request id", async () => {
    writeLedger([
      entry("dup", 100, { status: 200, durationMs: 11 }),
      entry("other", 200),
      entry("dup", 300, { status: 503, durationMs: 99 }),
    ]);
    const detail = await requestHistoryRowById("dup");
    expect(detail).toMatchObject({ requestId: "dup", timestamp: 100, status: 200, durationMs: 11 });
    expect(await requestHistoryRowById("missing")).toBeNull();
    const page = await queryRequestHistory({}, null, 10);
    expect(page.rows.map(row => [row.requestId, row.timestamp])).toEqual([["other", 200], ["dup", 100]]);
  });
});

describe("a ledger that changes between selection and hydration", () => {
  /** Runs `mutate` once, after the page is selected and before the ledger is read. */
  function mutateBeforeFirstRead(mutate: () => void) {
    const original = ledgerScannerModule.readUsageLedgerRowsAtOffsets;
    let mutated = false;
    return spyOn(ledgerScannerModule, "readUsageLedgerRowsAtOffsets").mockImplementation(async options => {
      if (!mutated) {
        mutated = true;
        mutate();
      }
      return original(options);
    });
  }

  const original = [entry("old-1", 100), entry("old-2", 200), entry("old-3", 300)];
  const sameSizeReplacement = [entry("new-1", 100), entry("new-2", 200), entry("new-3", 300)];

  test("a replacement of equal size on a new inode yields the complete new page, never old rows", async () => {
    writeLedger(original);
    await queryRequestHistory({}, null, 10);
    const spy = mutateBeforeFirstRead(() => writeLedger(sameSizeReplacement));
    try {
      const page = await queryRequestHistory({}, null, 10);
      expect(page.rows.map(row => row.requestId)).toEqual(["new-3", "new-2", "new-1"]);
      expect((await requestHistoryRowById("old-2"))).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  test("a shrunk ledger yields the complete shrunk page", async () => {
    writeLedger(original);
    await queryRequestHistory({}, null, 10);
    const firstTwoBytes = Buffer.byteLength(original.slice(0, 2).map(row => `${JSON.stringify(row)}\n`).join(""));
    const spy = mutateBeforeFirstRead(() => truncateSync(usageLogPath(), firstTwoBytes));
    try {
      const page = await queryRequestHistory({}, null, 10);
      expect(page.rows.map(row => row.requestId)).toEqual(["old-2", "old-1"]);
    } finally {
      spy.mockRestore();
    }
  });

  test("a removed ledger yields an empty page, not a false hit", async () => {
    writeLedger(original);
    await queryRequestHistory({}, null, 10);
    const spy = mutateBeforeFirstRead(() => rmSync(usageLogPath()));
    try {
      expect((await queryRequestHistory({}, null, 10)).rows).toEqual([]);
      expect(await requestHistoryRowById("old-1")).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  test("an in-place rewrite the index cannot see answers unavailable instead of a mixed page", async () => {
    writeLedger(original);
    await queryRequestHistory({}, null, 10);
    const spy = mutateBeforeFirstRead(() => writeFileSync(
      usageLogPath(), sameSizeReplacement.map(row => `${JSON.stringify(row)}\n`).join(""),
    ));
    try {
      await expect(queryRequestHistory({}, null, 10)).rejects.toBeInstanceOf(RequestHistoryIndexBusyError);
    } finally {
      spy.mockRestore();
    }
  });

  test("a pure append during hydration leaves the selected page unchanged", async () => {
    writeLedger(original);
    await queryRequestHistory({}, null, 10);
    const spy = mutateBeforeFirstRead(() => appendFileSync(usageLogPath(), `${JSON.stringify(entry("appended", 400))}\n`));
    try {
      const page = await queryRequestHistory({}, null, 10);
      expect(page.rows.map(row => row.requestId)).toEqual(["old-3", "old-2", "old-1"]);
    } finally {
      spy.mockRestore();
    }
    expect((await queryRequestHistory({}, null, 10)).rows.map(row => row.requestId)).toEqual(["appended", "old-3", "old-2", "old-1"]);
  });
});
