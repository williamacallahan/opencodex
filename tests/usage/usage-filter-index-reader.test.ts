import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetAppOwnedMemoryForTests } from "../../src/lib/app-owned-memory";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import { getFilteredUsageAggregate, resetUsageAggregateCacheForTests } from "../../src/server/management/usage-aggregate-cache";
import {
  publishedUsageFilterIndexGeneration,
  readUsageFilterCandidates,
  readUsageFilterCandidatesPassive,
  resetUsageFilterIndexForTests,
  settleUsageFilterIndexReclaimForTests,
  setUsageFilterIndexTestHooksForTests,
  usageFilterIndexPath,
  type UsageFilterCandidateRead,
} from "../../src/usage/filter-index";
import { usageFilterIndexReaderPathForTests } from "../../src/usage/filter-index-reader";
import { resetUsageReadCacheForTests } from "../../src/usage/log";

// Management reads share one read-only connection per process; these cases hold it to the rule that
// makes sharing safe: a borrower keeps nothing on it, so readers neither see nor block each other.
let testDir = "";
let previousHome: string | undefined;

function ledger(rows: number): string {
  return Array.from({ length: rows }, (_, index) => `${JSON.stringify({
    requestId: `r-${index}`, timestamp: Date.now() - 60_000, provider: "anthropic", model: "m", status: 200, durationMs: 1,
    usageStatus: "reported", usage: { inputTokens: 1, outputTokens: 1 }, admissionKind: "configured", apiKeyId: "key-a",
  })}\n`).join("");
}

function drain(read: UsageFilterCandidateRead): number[] {
  const offsets: number[] = [];
  for (let page = read.nextPage(); page.length > 0; page = read.nextPage()) offsets.push(...page);
  return offsets;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-usage-filter-reader-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageAggregateCacheForTests();
  resetUsageReadCacheForTests();
  resetAppOwnedMemoryForTests();
});

afterEach(async () => {
  setUsageFilterIndexTestHooksForTests(null);
  await settleUsageFilterIndexReclaimForTests();
  resetUsageAggregateCacheForTests();
  resetUsageReadCacheForTests();
  resetAppOwnedMemoryForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  rmSync(testDir, { recursive: true, force: true });
});

describe("shared usage filter index reader", () => {
  test("closing one pager leaves the other returning its full offset vector, and the home can be removed after a reset", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledger(300));
    const first = await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-a" });
    const second = await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-a" });
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    const expected = drain(first!);
    expect(expected).toHaveLength(300);
    first!.close();
    first!.close();
    expect(drain(second!)).toEqual(expected);
    second!.close();

    await settleUsageFilterIndexReclaimForTests();
    resetUsageFilterIndexForTests();
    rmSync(testDir, { recursive: true });
    expect(existsSync(testDir)).toBe(false);
  });

  test("a publish another connection commits between two reads is seen by the second read", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledger(20));
    await getFilteredUsageAggregate({ apiKeyId: "key-a" });
    const before = publishedUsageFilterIndexGeneration();
    expect(before).not.toBeNull();

    const peer = new Database(usageFilterIndexPath(testDir));
    try {
      peer.query("UPDATE usage_filter_index_meta SET value = 'peer-generation' WHERE key = 'generation'").run();
    } finally {
      peer.close();
    }
    expect(publishedUsageFilterIndexGeneration()).toBe("peer-generation");
  });

  // Windows refuses to unlink an open database, so the removal this case simulates cannot happen there.
  test.skipIf(process.platform === "win32")("a read that finds the index file removed closes the handle kept for it", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledger(20));
    await getFilteredUsageAggregate({ apiKeyId: "key-a" });
    expect(publishedUsageFilterIndexGeneration()).not.toBeNull();
    expect(usageFilterIndexReaderPathForTests()).toBe(usageFilterIndexPath(testDir));

    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${usageFilterIndexPath(testDir)}${suffix}`, { force: true });
    expect(publishedUsageFilterIndexGeneration()).toBeNull();
    expect(usageFilterIndexReaderPathForTests()).toBeNull();
  });

  test("a read in another home closes the handle kept for the old one, and the old home opens a new handle afterwards", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledger(20));
    await getFilteredUsageAggregate({ apiKeyId: "key-a" });
    expect(publishedUsageFilterIndexGeneration()).not.toBeNull();
    const emptyHome = mkdtempSync(join(tmpdir(), "ocx-usage-filter-reader-empty-"));
    try {
      process.env.OPENCODEX_HOME = emptyHome;
      expect(publishedUsageFilterIndexGeneration()).toBeNull();
      expect(usageFilterIndexReaderPathForTests()).toBeNull();
    } finally {
      process.env.OPENCODEX_HOME = testDir;
      rmSync(emptyHome, { recursive: true, force: true });
    }
    expect(publishedUsageFilterIndexGeneration()).not.toBeNull();
    expect(usageFilterIndexReaderPathForTests()).toBe(process.platform === "win32" ? null : usageFilterIndexPath(testDir));
  });

  test("after the shutdown sweep a read opens no handle at all", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledger(20));
    await getFilteredUsageAggregate({ apiKeyId: "key-a" });
    expect(publishedUsageFilterIndexGeneration()).not.toBeNull();
    try {
      runOptionalShutdownHooks();
      expect(usageFilterIndexReaderPathForTests()).toBeNull();
      expect(publishedUsageFilterIndexGeneration()).toBeNull();
      expect(usageFilterIndexReaderPathForTests()).toBeNull();
      // No read opens a writer either: the filtered read declines and the passive one returns null.
      expect(await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-a" })).toBeNull();
      expect(await readUsageFilterCandidatesPassive({ provider: null, model: null, apiKeyId: "key-a" })).toBeNull();
      expect(usageFilterIndexReaderPathForTests()).toBeNull();
    } finally {
      resetOptionalShutdownHooksForTests();
    }
  });

  test("after the shutdown sweep an active read creates no database", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledger(20));
    expect(existsSync(usageFilterIndexPath(testDir))).toBe(false);
    try {
      runOptionalShutdownHooks();
      expect(await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-a" })).toBeNull();
      expect(existsSync(usageFilterIndexPath(testDir))).toBe(false);
    } finally {
      resetOptionalShutdownHooksForTests();
    }
  });
});
