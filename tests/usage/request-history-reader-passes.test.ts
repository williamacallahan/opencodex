/**
 * A reader that finds a backlog in `usage.jsonl` indexes it in short passes and releases the serving
 * thread between them. One unbounded pass once indexed three days of ledger and froze every request
 * for five minutes, and a fixed integrity-check limit kept a large index unreadable.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeRequestHistoryIndex,
  openRequestHistoryIndex,
  openRequestHistoryIndexSync,
  READER_TAIL_PASS_BYTES,
  requestHistoryDb,
  requestHistoryRowById,
  ROUTING_TAIL_INGEST_MAX_BYTES,
} from "../../src/routing/history/indexer";
import {
  integrityCheckTimeoutMs,
  REQUEST_HISTORY_INTEGRITY_CHECK_TIMEOUT_MS,
} from "../../src/routing/history/integrity";
import { resetUsageReadCacheForTests, usageLogPath, type PersistedUsageEntry } from "../../src/usage/log";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let testDir = "";
let previousHome: string | undefined;

function ledgerLine(requestId: string, timestamp: number, userAgentBytes = 0): string {
  const row: PersistedUsageEntry = {
    requestId, timestamp, provider: "a", model: "m1", status: 200, durationMs: 10, usageStatus: "reported",
    ...(userAgentBytes > 0 ? { userAgent: "u".repeat(userAgentBytes) } : {}),
  };
  return `${JSON.stringify(row)}\n`;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-history-passes-"));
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

describe("request-history reader catch-up", () => {
  test("a backlog of several passes is indexed in full while other work runs in between", async () => {
    writeFileSync(usageLogPath(), ledgerLine("first", 1));
    await openRequestHistoryIndex();

    const backlogRows = Math.ceil((3.5 * READER_TAIL_PASS_BYTES) / 4096);
    let backlog = "";
    for (let index = 0; index < backlogRows; index += 1) backlog += ledgerLine(`row-${index}`, 2 + index, 4000);
    appendFileSync(usageLogPath(), backlog);

    // A sentinel queued before the read can only run if the serving thread is released between passes.
    let sentinelRan = false;
    setTimeout(() => { sentinelRan = true; }, 0);
    const meta = await openRequestHistoryIndex();
    expect(sentinelRan).toBe(true);
    expect(meta.indexedOffset).toBe(statSync(usageLogPath()).size);
    expect(meta.indexedRows).toBe(1 + backlogRows);
    expect((await requestHistoryRowById(`row-${backlogRows - 1}`))?.timestamp).toBe(1 + backlogRows);
  });

  test("a line three passes long is skipped across passes and every later row is indexed", async () => {
    writeFileSync(usageLogPath(), ledgerLine("first", 1));
    await openRequestHistoryIndex();

    const laterRows = Math.ceil((3 * 1024 * 1024) / 4096);
    let later = "";
    for (let index = 0; index < laterRows; index += 1) later += ledgerLine(`later-${index}`, 10 + index, 4000);
    appendFileSync(usageLogPath(), ledgerLine("too-long", 2, 3 * READER_TAIL_PASS_BYTES) + later);

    let sentinelRan = false;
    setTimeout(() => { sentinelRan = true; }, 0);
    const meta = await openRequestHistoryIndex();
    expect(sentinelRan).toBe(true);
    expect(meta.indexedOffset).toBe(statSync(usageLogPath()).size);
    expect(meta.indexedRows).toBe(1 + laterRows);
    expect(await requestHistoryRowById("too-long")).toBeNull();
    expect((await requestHistoryRowById(`later-${laterRows - 1}`))?.timestamp).toBe(10 + laterRows - 1);
  });

  test("repeated routing-time reads get past a line longer than one routing pass", async () => {
    writeFileSync(usageLogPath(), ledgerLine("first", 1));
    openRequestHistoryIndexSync();
    appendFileSync(
      usageLogPath(),
      ledgerLine("too-long", 2, ROUTING_TAIL_INGEST_MAX_BYTES + 4 * 1024 * 1024) + ledgerLine("after", 3),
    );
    const indexed = (): boolean => requestHistoryDb()
      .query("SELECT 1 FROM requests WHERE request_id = 'after'").get() !== null;
    for (let call = 0; call < 6 && !indexed(); call += 1) openRequestHistoryIndexSync();
    expect(indexed()).toBe(true);
    expect(requestHistoryDb().query("SELECT 1 FROM requests WHERE request_id = 'too-long'").get()).toBeNull();
  });

  test("a row appended during a pause is left for the next flight", async () => {
    writeFileSync(usageLogPath(), ledgerLine("first", 1));
    await openRequestHistoryIndex();
    const backlogRows = Math.ceil((3.5 * READER_TAIL_PASS_BYTES) / 4096);
    let backlog = "";
    for (let index = 0; index < backlogRows; index += 1) backlog += ledgerLine(`row-${index}`, 2 + index, 4000);
    appendFileSync(usageLogPath(), backlog);
    const sizeAtStart = statSync(usageLogPath()).size;

    const first = openRequestHistoryIndex();
    // The first pass runs before this timer. The detail call starts after its row exists, but
    // while the older flight is still catching up to the smaller snapshot.
    await new Promise(resolve => setTimeout(resolve, 0));
    appendFileSync(usageLogPath(), ledgerLine("late-1", 900_001) + ledgerLine("late-2", 900_002));
    const detail = requestHistoryRowById("late-2");
    expect((await first).indexedOffset).toBe(sizeAtStart);
    expect((await detail)?.timestamp).toBe(900_002);
    expect((await openRequestHistoryIndex()).indexedOffset).toBe(statSync(usageLogPath()).size);
  });

  test("a competing index writer makes catch-up retryable without losing the new row", async () => {
    writeFileSync(usageLogPath(), ledgerLine("first", 1));
    const { dbPath } = await openRequestHistoryIndex();
    appendFileSync(usageLogPath(), ledgerLine("second", 2));
    const writer = new Database(dbPath);
    try {
      writer.run("BEGIN IMMEDIATE");
      await expect(requestHistoryRowById("second")).rejects.toMatchObject({ code: "request_history_index_busy" });
    } finally {
      writer.close();
    }
    expect((await requestHistoryRowById("second"))?.timestamp).toBe(2);
  });

  test("a ledger truncated below an offset inside a skipped line is rebuilt from the truncated file", async () => {
    writeFileSync(usageLogPath(), ledgerLine("first", 1));
    await openRequestHistoryIndex();
    // The pass ends inside the long line, leaving the stored offset in the middle of it.
    appendFileSync(usageLogPath(), ledgerLine("too-long", 2, 3 * ROUTING_TAIL_INGEST_MAX_BYTES));
    openRequestHistoryIndexSync();
    expect(requestHistoryDb().query("SELECT value FROM schema_meta WHERE key = 'tail_in_oversized_record'").get())
      .toEqual({ value: "1" });

    writeFileSync(usageLogPath(), ledgerLine("fresh", 5));
    const meta = await openRequestHistoryIndex();
    expect(meta.indexedOffset).toBe(statSync(usageLogPath()).size);
    expect(await requestHistoryRowById("first")).toBeNull();
    expect((await requestHistoryRowById("fresh"))?.timestamp).toBe(5);
  });
});

describe("request-history integrity check limit", () => {
  test("grows with the index file and is never shorter than the configured limit", () => {
    const configured = REQUEST_HISTORY_INTEGRITY_CHECK_TIMEOUT_MS;
    expect(integrityCheckTimeoutMs(configured, 0)).toBe(configured);
    expect(integrityCheckTimeoutMs(configured, 1024 * 1024 * 1024)).toBe(configured);
    // The hub's 4,751,507,456-byte index read at 13 MB/s: a check needs 366 s to finish.
    expect(integrityCheckTimeoutMs(configured, 4_751_507_456)).toBeGreaterThan(366_000);
  });
});
