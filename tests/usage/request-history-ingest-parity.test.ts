/**
 * The inline rebuild, the worker rebuild and incremental tail ingest must index the same ledger
 * identically: same locators, same attempt rows and same hydrated pages, even across the framing
 * edge cases (CRLF, multi-byte text split by a read chunk, a 1 MiB row, an oversized row, a
 * malformed row, a duplicate id and a row that was torn when first read).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  closeRequestHistoryIndex,
  openRequestHistoryIndex,
  queryRequestHistory,
  rebuildRequestHistoryIndex,
  requestHistoryDb,
  REQUEST_HISTORY_MAX_RECORD_BYTES,
  REQUEST_HISTORY_READ_CHUNK_BYTES,
  setRequestHistoryRebuildJobFactoryForTests,
  setRequestHistoryWorkerRebuildMinBytesForTests,
} from "../../src/routing/history/indexer";
import { RebuildWorkerJob } from "../../src/routing/history/rebuild-job";
import { ingestSourceTail, metaValue, readIngestBaseline, RequestHistoryIndexStaleError, resetAndCreateSchema } from "../../src/routing/history/ingest";
import { HISTORY_META_KEYS } from "../../src/routing/history/schema";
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

function writeLedger(text: string | Buffer): void {
  const path = usageLogPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.next`, text);
  renameSync(`${path}.next`, path);
}

const failover = (requestId: string, timestamp: number): PersistedUsageEntry => entry(requestId, timestamp, {
  provider: "t",
  model: "t1",
  closeReason: "stream_error",
  attempts: [
    { ordinal: 2, provider: "b", model: "y", adapter: "openai-chat", status: 503, durationMs: 5, sendCount: 1, recoveryKinds: [], usageStatus: "unreported" },
    { ordinal: 1, provider: "t", model: "t1", adapter: "openai-chat", status: 200, durationMs: 6, sendCount: 1, recoveryKinds: [], usageStatus: "reported" },
  ],
});

/** A row whose JSON is exactly `bytes` long, without its LF. */
function rowOfExactSize(requestId: string, bytes: number): string {
  const base = JSON.stringify(entry(requestId, 4_000, { errorCode: "" }));
  return JSON.stringify(entry(requestId, 4_000, { errorCode: "x".repeat(bytes - Buffer.byteLength(base)) }));
}

const STRADDLE_TEXT = "日本語";

/** The first row of the ledger, padded so the first byte of 日 sits one byte before the read-chunk boundary. */
function straddlePad(): number {
  const probe = JSON.stringify(entry("straddle", 3_000, { errorCode: "" }));
  const valueStart = probe.indexOf('"errorCode":"') + '"errorCode":"'.length;
  return REQUEST_HISTORY_READ_CHUNK_BYTES - 1 - Buffer.byteLength(probe.slice(0, valueStart));
}

function chunkStraddlingRow(requestId: string): string {
  return JSON.stringify(entry(requestId, 3_000, { errorCode: `${"p".repeat(straddlePad())}${STRADDLE_TEXT}` }));
}

function ledgerParts(): { whole: Buffer; tornAt: number } {
  const lines: Array<string | Buffer> = [
    `${chunkStraddlingRow("straddle")}\n`,
    `${JSON.stringify(entry("crlf", 1_000))}\r\n`,
    `${JSON.stringify(failover("failover", 1_100))}\n`,
    "{not json\n",
    `${JSON.stringify(entry("blank-follows", 1_200))}\n\n`,
    `${rowOfExactSize("exact-max", REQUEST_HISTORY_MAX_RECORD_BYTES)}\n`,
    `${rowOfExactSize("too-big", REQUEST_HISTORY_MAX_RECORD_BYTES + 1)}\n`,
    `${JSON.stringify(entry("dup", 5_000, { status: 200 }))}\n`,
    // The later duplicate has attempts of its own; none may reach `request_attempts`.
    `${JSON.stringify({
      ...failover("dup", 6_000),
      status: 500,
      attempts: [
        { ordinal: 1, provider: "loser", model: "loser-model", adapter: "openai-chat", status: 503, durationMs: 5, sendCount: 1, recoveryKinds: [], usageStatus: "unreported" },
        { ordinal: 2, provider: "t", model: "t1", adapter: "openai-chat", status: 200, durationMs: 6, sendCount: 1, recoveryKinds: [], usageStatus: "reported" },
      ],
    })}\n`,
  ];
  const head = Buffer.concat(lines.map(line => Buffer.from(line)));
  const torn = `${JSON.stringify(failover("torn-then-done", 7_000))}\n`;
  return { whole: Buffer.concat([head, Buffer.from(torn)]), tornAt: head.byteLength + 30 };
}

function snapshot() {
  const handle = requestHistoryDb();
  return {
    requests: handle.query(
      "SELECT request_id, timestamp, byte_offset, byte_length, top_mode, attempt_count FROM requests ORDER BY byte_offset",
    ).all(),
    attempts: handle.query("SELECT * FROM request_attempts ORDER BY provider, model, timestamp DESC, request_id, pos").all(),
    straddleErrorCode: (handle.query("SELECT error_code FROM requests WHERE request_id = 'straddle'").get() as { error_code: string } | null)?.error_code ?? null,
  };
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-history-parity-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageReadCacheForTests();
  closeRequestHistoryIndex();
});

afterEach(async () => {
  closeRequestHistoryIndex();
  setRequestHistoryWorkerRebuildMinBytesForTests(undefined);
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(testDir);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) removeTreeWithRetry(testDir);
});

describe("request-history locators and attempts", () => {
  test("inline rebuild, worker rebuild and incremental ingest index identical locators, attempts and pages", async () => {
    const { whole, tornAt } = ledgerParts();

    writeLedger(whole);
    setRequestHistoryWorkerRebuildMinBytesForTests(Number.POSITIVE_INFINITY);
    await rebuildRequestHistoryIndex();
    const inline = { ...snapshot(), page: await queryRequestHistory({}, null, 100) };
    closeRequestHistoryIndex();

    // Wrap the real worker job so the test can see that a worker published this build.
    const published: string[] = [];
    setRequestHistoryRebuildJobFactoryForTests(() => {
      const job = new RebuildWorkerJob();
      return {
        build: async (...args: Parameters<RebuildWorkerJob["build"]>) => {
          await job.build(...args);
          published.push(args[1]);
        },
        dispose: () => job.dispose(),
        afterExit: (cleanup: () => void) => job.afterExit(cleanup),
      };
    });
    setRequestHistoryWorkerRebuildMinBytesForTests(0);
    await rebuildRequestHistoryIndex();
    expect(published).toHaveLength(1);
    expect(existsSync(published[0]!)).toBe(false);
    setRequestHistoryRebuildJobFactoryForTests(undefined);
    const worker = { ...snapshot(), page: await queryRequestHistory({}, null, 100) };
    closeRequestHistoryIndex();

    // Incremental: the last row is torn when first indexed, then completed.
    setRequestHistoryWorkerRebuildMinBytesForTests(Number.POSITIVE_INFINITY);
    writeLedger(whole.subarray(0, tornAt));
    await openRequestHistoryIndex();
    appendFileSync(usageLogPath(), whole.subarray(tornAt));
    await openRequestHistoryIndex();
    const incremental = { ...snapshot(), page: await queryRequestHistory({}, null, 100) };

    expect(inline.requests.map(row => (row as { request_id: string }).request_id)).toEqual([
      "straddle", "crlf", "failover", "blank-follows", "exact-max", "dup", "torn-then-done",
    ]);
    expect(worker.requests).toEqual(inline.requests);
    expect(incremental.requests).toEqual(inline.requests);
    expect(worker.attempts).toEqual(inline.attempts);
    expect(incremental.attempts).toEqual(inline.attempts);
    expect(worker.page.rows).toEqual(inline.page.rows);
    expect(incremental.page.rows).toEqual(inline.page.rows);

    // A code point really straddles the first read chunk, and decodes whole in every build.
    const straddleBytes = whole.subarray(REQUEST_HISTORY_READ_CHUNK_BYTES - 1, REQUEST_HISTORY_READ_CHUNK_BYTES + 2);
    expect(straddleBytes.toString("utf-8")).toBe("日");
    for (const built of [inline, worker, incremental]) {
      expect(built.straddleErrorCode).toBe(`${"p".repeat(straddlePad())}${STRADDLE_TEXT}`);
    }
    // The duplicate keeps its first occurrence, and its later copy adds no attempt rows.
    for (const built of [inline, worker, incremental]) {
      expect((built.attempts as Array<{ provider: string }>).some(row => row.provider === "loser")).toBe(false);
    }
    expect(inline.page.rows.find(row => row.requestId === "dup")).toMatchObject({ timestamp: 5_000, status: 200 });
    // Every locator frames exactly one LF-terminated row of that request, CRLF and multi-byte text included.
    for (const row of inline.requests as Array<{ request_id: string; byte_offset: number; byte_length: number }>) {
      const bytes = whole.subarray(row.byte_offset, row.byte_offset + row.byte_length);
      expect(bytes.at(-1)).toBe(0x0a);
      expect(JSON.parse(bytes.toString("utf-8")).requestId).toBe(row.request_id);
    }
    const crlf = (inline.requests as Array<{ request_id: string; byte_length: number }>).find(row => row.request_id === "crlf")!;
    expect(crlf.byte_length).toBe(Buffer.byteLength(`${JSON.stringify(entry("crlf", 1_000))}\r\n`));
  });

  test("a failed pass leaves the row count equal to the rows present, and the retry completes it", async () => {
    // 500 plain rows fill one batch; the failover row after it writes attempt rows.
    let text = "";
    for (let index = 0; index < 500; index++) text += `${JSON.stringify(entry(`plain-${index}`, 1_000 + index))}\n`;
    const firstBatchBytes = Buffer.byteLength(text);
    writeLedger(text + `${JSON.stringify(failover("needs-attempts", 9_000))}\n`);
    const db = new Database(":memory:");
    try {
      resetAndCreateSchema(db);
      // A real SQLite abort on the first attempt row, which only the 501st request has.
      db.exec("CREATE TRIGGER inject_failure BEFORE INSERT ON request_attempts BEGIN SELECT RAISE(ABORT, 'injected'); END");
      expect(() => ingestSourceTail(db, usageLogPath(), { offset: 0, inOversizedRecord: false })).toThrow();
      const present = (db.query("SELECT count(*) AS count FROM requests").get() as { count: number }).count;
      expect(present).toBe(500);
      expect(metaValue(db, HISTORY_META_KEYS.indexedRows)).toBe("500");
      expect(metaValue(db, HISTORY_META_KEYS.indexedOffset)).toBe(String(firstBatchBytes));

      db.exec("DROP TRIGGER inject_failure");
      expect(ingestSourceTail(db, usageLogPath(), readIngestBaseline(db))).toBe(1);
      expect(metaValue(db, HISTORY_META_KEYS.indexedRows)).toBe("501");
      expect((db.query("SELECT count(*) AS count FROM requests").get() as { count: number }).count).toBe(501);
    } finally {
      db.close();
    }
  });

  test("a pass that started from a superseded watermark writes nothing and reports stale", async () => {
    let text = "";
    for (let index = 0; index < 1_100; index++) text += `${JSON.stringify(entry(`plain-${index}`, 1_000 + index))}\n`;
    writeLedger(text);
    const file = join(testDir, "two-connections.sqlite");
    const first = new Database(file, { create: true });
    const second = new Database(file);
    try {
      first.exec("PRAGMA journal_mode = WAL");
      resetAndCreateSchema(first);
      // Another process moves the stored watermark right after this pass's first batch commits.
      second.exec(`CREATE TEMP TRIGGER other_process AFTER UPDATE ON schema_meta
        WHEN NEW.key = 'indexed_rows' AND NEW.value = '500'
        BEGIN UPDATE schema_meta SET value = '1' WHERE key = 'indexed_offset'; END`);
      expect(() => ingestSourceTail(second, usageLogPath(), { offset: 0, inOversizedRecord: false })).toThrow(RequestHistoryIndexStaleError);
      const count = (first.query("SELECT count(*) AS count FROM requests").get() as { count: number }).count;
      expect(count).toBe(500);
      expect(metaValue(first, HISTORY_META_KEYS.indexedRows)).toBe("500");
    } finally {
      second.close();
      first.close();
    }
  });

  test("a pass compares against its caller's snapshot, so an index another connection advanced since is left alone", async () => {
    let text = "";
    for (let index = 0; index < 10; index++) text += `${JSON.stringify(entry(`row-${index}`, 1_000 + index))}\n`;
    writeLedger(text);
    const file = join(testDir, "snapshot.sqlite");
    const first = new Database(file, { create: true });
    const second = new Database(file);
    try {
      first.exec("PRAGMA journal_mode = WAL");
      resetAndCreateSchema(first);
      const snapshot = readIngestBaseline(first);
      expect(snapshot).toEqual({ offset: 0, inOversizedRecord: false });
      // The other connection indexes the whole ledger after the first caller took its snapshot.
      expect(ingestSourceTail(second, usageLogPath(), readIngestBaseline(second))).toBe(10);
      expect(() => ingestSourceTail(first, usageLogPath(), snapshot)).toThrow(RequestHistoryIndexStaleError);
      expect(metaValue(first, HISTORY_META_KEYS.indexedOffset)).toBe(String(Buffer.byteLength(text)));
      expect(metaValue(first, HISTORY_META_KEYS.indexedRows)).toBe("10");
    } finally {
      second.close();
      first.close();
    }
  });

  test("a ledger shorter than the pass start is never committed", async () => {
    writeLedger(`${JSON.stringify(entry("only", 1))}\n`);
    const db = new Database(":memory:");
    try {
      resetAndCreateSchema(db);
      expect(() => ingestSourceTail(db, usageLogPath(), { offset: 10_000, inOversizedRecord: false })).toThrow(RequestHistoryIndexStaleError);
      expect(metaValue(db, HISTORY_META_KEYS.indexedOffset)).toBe("0");
    } finally {
      db.close();
    }
  });

  test("a failover parent projects its physical attempts at their array positions", async () => {
    writeLedger(`${JSON.stringify(failover("failover", 1_100))}\n`);
    await openRequestHistoryIndex();
    const { requests, attempts } = snapshot();
    expect(requests).toEqual([expect.objectContaining({ request_id: "failover", top_mode: 2, attempt_count: 2 })]);
    expect(attempts).toEqual([
      expect.objectContaining({ provider: "b", model: "y", pos: 0, top_target: 0, status: 503, close_reason: null }),
      // The parent's stream error belongs to its last physical send, which is the second attempt.
      expect.objectContaining({ provider: "t", model: "t1", pos: 1, top_target: 1, status: 200, close_reason: "stream_error" }),
    ]);
    expect(readFileSync(usageLogPath()).byteLength).toBeGreaterThan(0);
  });
});
