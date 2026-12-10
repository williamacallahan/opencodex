import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleManagementAPI } from "../../src/server/management-api";
import { ManagementRequest } from "../helpers/management-auth";
import {
  appendUsageEntry,
  currentUsageLogRevision,
  normalizeUsageEntryForTest,
  resetUsageReadCacheForTests,
  usageLogPath,
  type PersistedUsageEntry,
} from "../../src/usage/log";
import {
  closeRequestHistoryIndex,
  openRequestHistoryIndex,
  openRequestHistoryIndexSync,
  queryRequestHistory,
  requestHistoryDb,
  ROUTING_TAIL_INGEST_MAX_BYTES,
  rebuildRequestHistoryIndex,
  requestHistoryRowById,
  setRequestHistoryWorkerRebuildMinBytesForTests,
  type RequestHistoryFilters,
  sourceIdentityMatches,
  REQUEST_HISTORY_MAX_RECORD_BYTES,
  REQUEST_HISTORY_MAX_PAGE_SIZE,
  REQUEST_HISTORY_READ_CHUNK_BYTES,
} from "../../src/routing/history/indexer";
import { InvalidCursorError } from "../../src/routing/history/cursor";
import { metaValue, recordSourceMeta, resetAndCreateSchema, setMeta } from "../../src/routing/history/ingest";
import { HISTORY_SCHEMA_VERSION, historyIndexPath, legacyHistoryIndexPath } from "../../src/routing/history/schema";
import { getConfigDir } from "../../src/config";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let testDir = "";
let previousHome: string | undefined;

function entry(
  requestId: string,
  timestamp: number,
  provider = "a",
  model = "m1",
  overrides: Partial<PersistedUsageEntry> = {},
): PersistedUsageEntry {
  return {
    requestId,
    timestamp,
    provider,
    model,
    status: 200,
    durationMs: 10,
    usageStatus: "reported",
    ...overrides,
  };
}

function seedRows(count: number, startTimestamp = 1000, provider = "a"): PersistedUsageEntry[] {
  const rows: PersistedUsageEntry[] = [];
  for (let index = 0; index < count; index++) {
    rows.push(entry(`req-${index}`, startTimestamp + index, provider, `m${index % 3}`));
  }
  return rows;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-history-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageReadCacheForTests();
  closeRequestHistoryIndex();
});

afterEach(async () => {
  closeRequestHistoryIndex();
  // Management/config reads may still own a Windows ACL child after the query ends.
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(testDir);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) removeTreeWithRetry(testDir);
});

function config(): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "a",
    providers: { a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "ka", models: ["m1"] } },
  };
}

async function apiGet(path: string): Promise<Response> {
  const req = new ManagementRequest(`http://localhost${path}`, { method: "GET" });
  const response = await handleManagementAPI(req, new URL(req.url), config(), {
    refreshCodexCatalog: async () => {},
  });
  expect(response).not.toBeNull();
  return response!;
}

describe("request-history index (RI-02)", () => {
  test("SQLite source identities distinguish adjacent device and inode ids above 2^53", () => {
    appendUsageEntry(entry("exact-id", 1234, "a", "m1"));
    const revision = currentUsageLogRevision()!;
    const low = "9007199254740992";
    const high = "9007199254740993";
    expect(Number(low)).toBe(Number(high));
    const db = new Database(":memory:");
    try {
      resetAndCreateSchema(db);
      for (const field of ["dev", "ino"] as const) {
        const exact = { ...revision, [field]: high };
        recordSourceMeta(db, exact);
        expect(metaValue(db, `source_${field}`)).toBe(high);
        expect(sourceIdentityMatches(db, exact)).toBe(true);
        expect(sourceIdentityMatches(db, { ...exact, [field]: low })).toBe(false);
        // The old Number-based writer rounded the high id to its neighbour.
        setMeta(db, `source_${field}`, Number(high));
        expect(sourceIdentityMatches(db, exact)).toBe(false);
      }
    } finally {
      db.close();
    }
  });

  test("legacy rounded source metadata rebuilds once and then reuses the corrected index", async () => {
    appendUsageEntry(entry("legacy-id", 1234, "a", "m1"));
    await queryRequestHistory({}, undefined, 10);
    closeRequestHistoryIndex();
    const dbFile = historyIndexPath(getConfigDir());
    let db = new Database(dbFile);
    try {
      setMeta(db, "source_ino", Number("9007199254740993"));
    } finally {
      db.close();
    }
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.map(row => row.requestId)).toEqual(["legacy-id"]);
    expect(page.meta.lastError).toBe("rebuilt after identity/schema mismatch");
    closeRequestHistoryIndex();
    db = new Database(dbFile);
    try {
      const revision = currentUsageLogRevision()!;
      expect(metaValue(db, "source_dev")).toBe(revision.dev);
      expect(metaValue(db, "source_ino")).toBe(revision.ino);
      setMeta(db, "reuse_marker", "preserve");
    } finally {
      db.close();
    }
    expect((await queryRequestHistory({}, undefined, 10)).rows).toHaveLength(1);
    closeRequestHistoryIndex();
    db = new Database(dbFile);
    try {
      expect(metaValue(db, "reuse_marker")).toBe("preserve");
    } finally {
      db.close();
    }
  });

  test("missing database and empty history produce an empty page", async () => {
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows).toEqual([]);
    expect(page.hasMore).toBe(false);
    expect(page.meta.indexedRows).toBe(0);
    expect(page.meta.schemaVersion).toBe(HISTORY_SCHEMA_VERSION);
    expect(existsSync(historyIndexPath(getConfigDir()))).toBe(true);
  });

  test("an index left beside canonical state by an older release is removed and rebuilt in its own directory", async () => {
    for (const row of seedRows(5)) appendUsageEntry(row);
    const legacy = legacyHistoryIndexPath(getConfigDir());
    const child = Bun.spawn([process.execPath, "-e", ""]);
    await child.exited;
    // A build an older release abandoned in the root is as large as the index it was replacing.
    const legacyBuild = `${legacy}.rebuild-${child.pid}-1`;
    const stale = [legacy, `${legacy}-wal`, `${legacy}-shm`, legacyBuild, `${legacyBuild}-wal`];
    for (const path of stale) writeFileSync(path, "stale index bytes");
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(5);
    expect(page.meta.dbPath).toBe(historyIndexPath(getConfigDir()));
    for (const path of stale) expect(existsSync(path)).toBe(false);
  });

  test("a routing-time refresh indexes a bounded slice of a large tail and readers finish it", async () => {
    for (const row of seedRows(5)) appendUsageEntry(row);
    expect((await queryRequestHistory({}, undefined, 10)).meta.indexedRows).toBe(5);
    const padding = "p".repeat(2_000);
    const lines: string[] = [];
    for (let index = 0; index < 10_000; index++) {
      lines.push(JSON.stringify({ ...entry(`tail-${index}`, 10_000 + index), note: padding }));
    }
    appendFileSync(usageLogPath(), `${lines.join("\n")}\n`);
    const size = statSync(usageLogPath()).size;
    expect(size).toBeGreaterThan(2 * ROUTING_TAIL_INGEST_MAX_BYTES);
    const first = openRequestHistoryIndexSync();
    expect(first.indexedOffset).toBeGreaterThan(0);
    expect(first.indexedOffset).toBeLessThan(size);
    const second = openRequestHistoryIndexSync();
    expect(second.indexedOffset).toBeGreaterThan(first.indexedOffset);
    expect(second.indexedOffset - first.indexedOffset).toBeLessThanOrEqual(ROUTING_TAIL_INGEST_MAX_BYTES);
    const page = await queryRequestHistory({}, undefined, 1);
    expect(page.meta.indexedOffset).toBe(size);
    expect(page.meta.indexedRows).toBe(10_005);
  });

  test("indexes appended rows incrementally", async () => {
    for (const row of seedRows(5)) appendUsageEntry(row);
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(5);
    expect(page.meta.indexedRows).toBe(5);
    const offsetAfterInitial = page.meta.indexedOffset;
    expect(page.meta.lastError).not.toMatch(/identity changed/i);
    // New appends are picked up without a rebuild.
    appendUsageEntry(entry("req-late", 9000));
    const after = await queryRequestHistory({}, undefined, 10);
    expect(after.rows.length).toBe(6);
    expect(after.meta.indexedRows).toBe(6);
    expect(after.meta.indexedOffset).toBeGreaterThan(offsetAfterInitial);
    expect(after.meta.lastError).not.toMatch(/identity changed/i);
  });

  test("appended rows are ingested as a tail, never a full rebuild", async () => {
    for (const row of seedRows(5)) appendUsageEntry(row);
    const first = await queryRequestHistory({}, undefined, 10);
    expect(first.meta.indexedRows).toBe(5);
    // A subsequent append is ingested from the indexed offset and clears the
    // rebuild marker (routing-time health reads depend on this not re-parsing
    // the whole ledger synchronously).
    appendUsageEntry(entry("late-1", 7000));
    const second = await queryRequestHistory({}, undefined, 10);
    expect(second.meta.indexedRows).toBe(6);
    expect(second.meta.lastError).toBe("");
    appendUsageEntry(entry("late-2", 8000));
    const third = await queryRequestHistory({}, undefined, 10);
    expect(third.meta.indexedRows).toBe(7);
    expect(third.meta.lastError).toBe("");
  });

  test("rows missing mandatory columns are skipped, not rejected", async () => {
    for (const row of seedRows(3)) appendUsageEntry(row);
    const { appendFileSync } = await import("node:fs");
    const { usageLogPath } = await import("../../src/usage/log");
    // A complete row is indexable even with no usage details.
    appendFileSync(
      usageLogPath(),
      JSON.stringify({ requestId: "lean", timestamp: 9000, provider: "a", model: "m1", status: 200, durationMs: 5 }) + "\n",
      "utf-8",
    );
    // A row missing mandatory NOT NULL columns (model/status/durationMs) must
    // be skipped by the parser instead of throwing during the insert.
    appendFileSync(
      usageLogPath(),
      JSON.stringify({ requestId: "broken", timestamp: 9001, provider: "a" }) + "\n",
      "utf-8",
    );
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.some(row => row.requestId === "lean")).toBe(true);
    expect(page.rows.some(row => row.requestId === "broken")).toBe(false);
  });

  test("large history indexes fully and paginates without duplicates or misses", async () => {
    const rows = seedRows(1500, 10_000);
    // Exercise all 1,500 indexed rows and 15 pages without timing 1,500 filesystem opens.
    // This is byte-for-byte the append writer's normalization + JSON + LF representation;
    // the incremental-append cases above continue to exercise appendUsageEntry itself.
    writeFileSync(usageLogPath(), rows.map(row => `${JSON.stringify(normalizeUsageEntryForTest(row))}\n`).join(""), {
      encoding: "utf-8", mode: 0o600,
    });
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await queryRequestHistory({}, cursor, 100);
      for (const row of page.rows) {
        expect(seen.has(row.requestId)).toBe(false);
        seen.add(row.requestId);
      }
      pages += 1;
      cursor = page.nextCursor;
      expect(page.hasMore).toBe(cursor !== undefined);
      if (!page.hasMore) break;
    } while (pages < 100);
    expect(seen.size).toBe(1500);
    expect(pages).toBe(15);
  });

  test("corrupt database is repaired by a full rebuild without losing canonical rows", async () => {
    for (const row of seedRows(8)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    closeRequestHistoryIndex();
    const dbFile = historyIndexPath(getConfigDir());
    writeFileSync(dbFile, "this is not a sqlite file at all");
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(8);
    expect(page.meta.lastError).toContain("rebuilt");
  });

  test("a corrupt page in an index past the open-time check is rebuilt on the next read", async () => {
    for (const row of seedRows(8)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    closeRequestHistoryIndex();
    const dbFile = historyIndexPath(getConfigDir());
    const inspect = new Database(dbFile);
    inspect.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const { rootpage } = inspect.query("SELECT rootpage FROM sqlite_master WHERE name = 'requests'").get() as { rootpage: number };
    const { page_size: pageSize } = inspect.query("PRAGMA page_size").get() as { page_size: number };
    inspect.close();
    const bytes = readFileSync(dbFile);
    bytes.fill(0xa5, (rootpage - 1) * pageSize, rootpage * pageSize);
    writeFileSync(dbFile, bytes);
    // Every index is now "large", so opening it skips quick_check and only the read can find the damage.
    setRequestHistoryWorkerRebuildMinBytesForTests(1);
    try {
      const page = await queryRequestHistory({}, undefined, 10);
      expect(page.rows.length).toBe(8);
      expect(page.meta.lastError).toContain("rebuilt");
    } finally {
      setRequestHistoryWorkerRebuildMinBytesForTests(undefined);
    }
  });

  test("old schema version triggers a rebuild", async () => {
    for (const row of seedRows(4)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    const { Database } = await import("bun:sqlite");
    const db = new Database(historyIndexPath(getConfigDir()));
    db.query("UPDATE schema_meta SET value = '999' WHERE key = 'schema_version'").run();
    db.close();
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(4);
    expect(page.meta.schemaVersion).toBe(HISTORY_SCHEMA_VERSION);
  });

  test("upgrading a version-one index reprojects long requested selectors from canonical JSONL", async () => {
    const selector = `policy/${"long-selector".repeat(20)}`;
    // Model a pre-encoding ledger and index: both originally carried the raw selector.
    appendFileSync(usageLogPath(), `${JSON.stringify(entry("legacy-selector", 1234, "a", "m1", { requestedModel: selector }))}\n`);
    await queryRequestHistory({}, undefined, 10);
    closeRequestHistoryIndex();
    const { Database } = await import("bun:sqlite");
    const db = new Database(historyIndexPath(getConfigDir()));
    db.query("UPDATE requests SET requested_model = ? WHERE request_id = 'legacy-selector'").run(selector);
    db.query("UPDATE schema_meta SET value = '1' WHERE key = 'schema_version'").run();
    db.close();

    const page = await queryRequestHistory({ requestedModel: selector }, undefined, 10);
    expect(page.rows.map(row => row.requestId)).toEqual(["legacy-selector"]);
    expect(page.meta.schemaVersion).toBe(HISTORY_SCHEMA_VERSION);
    expect(page.meta.lastError).toContain("rebuilt");
  });

  test("partial final JSONL line is skipped until it completes", async () => {
    for (const row of seedRows(3)) appendUsageEntry(row);
    const completeOffset = statSync(usageLogPath()).size;
    // Append a partial line without a trailing newline.
    appendFileSync(usageLogPath(), '{"requestId":"req-partial","timestamp":', "utf-8");
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(3);
    expect(page.meta.indexedRows).toBe(3);
    expect(page.meta.indexedOffset).toBe(completeOffset);
    // Completing the line makes it indexable on the next refresh.
    appendFileSync(usageLogPath(), '9999,"provider":"a","model":"m1","status":200,"durationMs":1,"usageStatus":"reported"}\n', "utf-8");
    const after = await queryRequestHistory({}, undefined, 10);
    expect(after.rows.length).toBe(4);
    expect(after.rows.filter(row => row.requestId === "req-partial")).toHaveLength(1);
    expect(after.meta.indexedOffset).toBe(statSync(usageLogPath()).size);
  });

  test("streaming refresh indexes a valid record that crosses a read chunk", async () => {
    const large = entry("chunk-spanning", 9998, "a", "m1", {
      apiKeyId: "x".repeat(REQUEST_HISTORY_READ_CHUNK_BYTES + 1024),
    });
    const line = `${JSON.stringify(large)}\n`;
    expect(Buffer.byteLength(line)).toBeGreaterThan(REQUEST_HISTORY_READ_CHUNK_BYTES);
    expect(Buffer.byteLength(line)).toBeLessThan(REQUEST_HISTORY_MAX_RECORD_BYTES);
    appendFileSync(usageLogPath(), line, "utf-8");

    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.map(row => row.requestId)).toEqual(["chunk-spanning"]);
    expect(page.meta.indexedOffset).toBe(statSync(usageLogPath()).size);
  });

  test("streaming refresh skips an oversized record without changing the canonical log", async () => {
    const oversized = entry("oversized", 9998, "a", "m1", {
      apiKeyId: "x".repeat(REQUEST_HISTORY_MAX_RECORD_BYTES + 1),
    });
    const oversizedLine = `${JSON.stringify(oversized)}\n`;
    expect(Buffer.byteLength(oversizedLine)).toBeGreaterThan(REQUEST_HISTORY_MAX_RECORD_BYTES);
    appendFileSync(usageLogPath(), oversizedLine, "utf-8");
    appendUsageEntry(entry("after-oversized", 9999));
    const canonical = readFileSync(usageLogPath());

    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.map(row => row.requestId)).toEqual(["after-oversized"]);
    expect(page.meta.indexedRows).toBe(1);
    expect(page.meta.indexedOffset).toBe(canonical.byteLength);
    expect(readFileSync(usageLogPath())).toEqual(canonical);
  });

  test("duplicate replay is ignored", async () => {
    for (let index = 0; index < 3; index++) appendUsageEntry(entry(`dup-${index}`, 1000 + index));
    // Re-append the same request ids (as if the file were replayed).
    for (let index = 0; index < 3; index++) appendUsageEntry(entry(`dup-${index}`, 1000 + index));
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(3);
    expect(page.meta.indexedRows).toBe(3);
  });

  test("JSONL truncation triggers a rebuild that mirrors the truncated ledger", async () => {
    for (const row of seedRows(10)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    const { usageLogPath } = await import("../../src/usage/log");
    truncateSync(usageLogPath(), 0);
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(0);
    expect(page.meta.indexedRows).toBe(0);
  });

  test("JSONL replacement (new file identity) rebuilds from the new ledger", async () => {
    for (const row of seedRows(5, 500)) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    const { usageLogPath } = await import("../../src/usage/log");
    // Replace the file wholesale (new inode on most platforms).
    rmSync(usageLogPath(), { force: true });
    for (const row of seedRows(7, 7000, "b")) appendUsageEntry(row);
    const page = await queryRequestHistory({}, undefined, 10);
    expect(page.rows.length).toBe(7);
    expect(page.rows.every(row => row.provider === "b")).toBe(true);
  });

  test("filters: provider, model, status, conversationId, surface, date range", async () => {
    appendUsageEntry(entry("f1", 1000, "a", "m1", { conversationId: "conv-1", surface: "claude" }));
    appendUsageEntry(entry("f2", 2000, "b", "m2", { status: 429, conversationId: "conv-2" }));
    appendUsageEntry(entry("f3", 3000, "a", "m2", { surface: "grok" }));
    const byProvider = await queryRequestHistory({ provider: "a" }, undefined, 10);
    expect(byProvider.rows.map(row => row.requestId).sort()).toEqual(["f1", "f3"]);
    const byStatus = await queryRequestHistory({ status: 429 }, undefined, 10);
    expect(byStatus.rows.map(row => row.requestId)).toEqual(["f2"]);
    const byConversation = await queryRequestHistory({ conversationId: "conv-1" }, undefined, 10);
    expect(byConversation.rows.map(row => row.requestId)).toEqual(["f1"]);
    const bySurface = await queryRequestHistory({ surface: "grok" }, undefined, 10);
    expect(bySurface.rows.map(row => row.requestId)).toEqual(["f3"]);
    const byRange = await queryRequestHistory({ from: 1500, to: 2500 }, undefined, 10);
    expect(byRange.rows.map(row => row.requestId)).toEqual(["f2"]);
  });

  test("requestedModel filter matches the encoded form of over-long selectors", async () => {
    // Two valid selectors sharing the first 130 chars must stay distinguishable:
    // the persisted form is prefix + digest, and the filter encodes identically.
    const sharedPrefix = `a/${"m".repeat(200)}`;
    const selectorA = `${sharedPrefix}-alpha`;
    const selectorB = `${sharedPrefix}-omega`;
    appendUsageEntry(entry("sel-a", 1000, "a", "m1", { requestedModel: selectorA }));
    appendUsageEntry(entry("sel-b", 2000, "a", "m1", { requestedModel: selectorB }));

    const pageA = await queryRequestHistory({ requestedModel: selectorA }, undefined, 10);
    expect(pageA.rows.map(row => row.requestId)).toEqual(["sel-a"]);
    const pageB = await queryRequestHistory({ requestedModel: selectorB }, undefined, 10);
    expect(pageB.rows.map(row => row.requestId)).toEqual(["sel-b"]);

    // Rows surface the bounded persisted form; filtering by that displayed value
    // round-trips because the encoding is idempotent.
    const persistedA = pageA.rows[0]!.requestedModel!;
    expect(persistedA).not.toBe(selectorA);
    expect(persistedA.length).toBeLessThanOrEqual(130);
    const roundTrip = await queryRequestHistory({ requestedModel: persistedA }, undefined, 10);
    expect(roundTrip.rows.map(row => row.requestId)).toEqual(["sel-a"]);

    // Documented limit of an idempotent encoding: a literal selector equal to another selector's
    // persisted form shares that persisted identity, so the exact filter returns both rows.
    appendUsageEntry(entry("sel-literal", 3000, "a", "m1", { requestedModel: persistedA }));
    const aliased = await queryRequestHistory({ requestedModel: persistedA }, undefined, 10);
    expect(aliased.rows.map(row => row.requestId).sort()).toEqual(["sel-a", "sel-literal"]);
  });

  test("row-by-id returns the canonical entry and unknown ids 404 through the API", async () => {
    appendUsageEntry(entry("target-id", 1234));
    const row = await requestHistoryRowById("target-id");
    expect(row?.requestId).toBe("target-id");
    expect(await requestHistoryRowById("missing")).toBeNull();

    const found = await apiGet("/api/request-history/target-id");
    expect(found.status).toBe(200);
    const body = await found.json() as { requestId?: string };
    expect(body.requestId).toBe("target-id");

    const missing = await apiGet("/api/request-history/missing");
    expect(missing.status).toBe(404);

    const malformed = await apiGet("/api/request-history/%");
    expect(malformed.status).toBe(404);
  });

  test("API list endpoint returns entries, cursor, hasMore and index status", async () => {
    for (const row of seedRows(5)) appendUsageEntry(row);
    const response = await apiGet("/api/request-history?limit=2");
    expect(response.status).toBe(200);
    const body = await response.json() as {
      entries: Array<{ requestId?: string }>;
      nextCursor?: string;
      hasMore: boolean;
      index: { schemaVersion: number; indexedRows: number };
    };
    expect(body.entries.length).toBe(2);
    expect(body.hasMore).toBe(true);
    expect(typeof body.nextCursor).toBe("string");
    expect(body.index.schemaVersion).toBe(HISTORY_SCHEMA_VERSION);
    expect(body.index.indexedRows).toBe(5);
  });

  test("invalid cursor returns 400 invalid_cursor; invalid limit returns 400", async () => {
    for (const row of seedRows(3)) appendUsageEntry(row);
    const badCursor = await apiGet("/api/request-history?cursor=not-a-cursor");
    expect(badCursor.status).toBe(400);
    const badCursorBody = await badCursor.json() as { error?: { code?: string } };
    expect(badCursorBody.error?.code).toBe("invalid_cursor");

    const badLimit = await apiGet("/api/request-history?limit=9999");
    expect(badLimit.status).toBe(400);
    const badLimitBody = await badLimit.json() as { error?: { code?: string } };
    expect(badLimitBody.error?.code).toBe("invalid_limit");

    const badStatus = await apiGet("/api/request-history?status=42");
    expect(badStatus.status).toBe(400);
    const badStatusText = await apiGet("/api/request-history?status=abc");
    expect(badStatusText.status).toBe(400);
    const badStatusTextBody = await badStatusText.json() as { error?: { code?: string } };
    expect(badStatusTextBody.error?.code).toBe("invalid_status");

    const badFrom = await apiGet("/api/request-history?from=abc");
    expect(badFrom.status).toBe(400);

    const badRange = await apiGet("/api/request-history?from=2000&to=1000");
    expect(badRange.status).toBe(400);
    const badRangeBody = await badRange.json() as { error?: { code?: string } };
    expect(badRangeBody.error?.code).toBe("invalid_range");

    await expect(queryRequestHistory({}, "garbage-cursor", 10)).rejects.toBeInstanceOf(InvalidCursorError);
  });

  test("page size is bounded at the indexer level", async () => {
    for (const row of seedRows(120)) appendUsageEntry(row);
    const page = await queryRequestHistory({}, undefined, 9999);
    expect(page.rows.length).toBe(REQUEST_HISTORY_MAX_PAGE_SIZE);
    expect(page.hasMore).toBe(true);
  });

  test("index rebuild equivalence: rebuilt rows match the ledger exactly", async () => {
    const rows = seedRows(25, 42);
    for (const row of rows) appendUsageEntry(row);
    await queryRequestHistory({}, undefined, 10);
    const canonicalIds = rows.map(row => row.requestId).sort();
    const rebuilt = await rebuildRequestHistoryIndex();
    expect(rebuilt.indexedRows).toBe(25);
    const page = await queryRequestHistory({}, undefined, 100);
    expect(page.rows.map(row => row.requestId).sort()).toEqual(canonicalIds);
  });

  test("cursor stays stable while appends arrive between pages", async () => {
    for (const row of seedRows(6, 1000)) appendUsageEntry(row);
    const first = await queryRequestHistory({}, undefined, 3);
    // New rows with HIGHER timestamps must not shift the keyset window.
    for (const row of seedRows(3, 9000)) appendUsageEntry(row);
    const second = await queryRequestHistory({}, first.nextCursor, 3);
    const ids = [...first.rows, ...second.rows].map(row => row.requestId);
    expect(ids).toEqual(["req-5", "req-4", "req-3", "req-2", "req-1", "req-0"]);
    expect(second.hasMore).toBe(false);
  });

  test("filtered keyset queries seek via composite indexes without temp B-tree sorting and tie-break identical timestamps", async () => {
    for (const row of [
      entry("tie-b", 5000, "p1", "m1", { status: 200 }),
      entry("tie-a", 5000, "p1", "m1", { status: 200 }),
      entry("tie-c", 5000, "p1", "m1", { status: 200 }),
      entry("older", 4000, "p1", "m1", { status: 429 }),
      entry("other", 5000, "p2", "m2", { status: 200 }),
    ]) appendUsageEntry(row);

    const p1 = await queryRequestHistory({ provider: "p1" }, undefined, 2);
    expect(p1.rows.map(row => row.requestId)).toEqual(["tie-c", "tie-b"]);
    expect(p1.hasMore).toBe(true);
    const p2 = await queryRequestHistory({ provider: "p1" }, p1.nextCursor, 2);
    expect(p2.rows.map(row => row.requestId)).toEqual(["tie-a", "older"]);
    expect(p2.hasMore).toBe(false);

    await openRequestHistoryIndex();
    const db = requestHistoryDb();
    const plans: Array<{ name: string; sql: string; args: Array<string | number>; expectedIndex: string }> = [
      {
        name: "provider",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE provider = ? ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["p1"],
        expectedIndex: "idx_requests_provider",
      },
      {
        name: "provider+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE provider = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["p1", 5000, "tie-b"],
        expectedIndex: "idx_requests_provider",
      },
      {
        name: "provider+model",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE provider = ? AND model = ? ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["p1", "m1"],
        expectedIndex: "idx_requests_provider_model_ts",
      },
      {
        name: "provider+model+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE provider = ? AND model = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["p1", "m1", 5000, "tie-b"],
        expectedIndex: "idx_requests_provider_model_ts",
      },
      {
        name: "from+to+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE timestamp >= ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: [1000, 5000, "tie-b"],
        expectedIndex: "idx_requests_ts",
      },
      {
        name: "provider+from+to+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE provider = ? AND timestamp >= ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["p1", 1000, 5000, "tie-b"],
        expectedIndex: "idx_requests_provider",
      },
      {
        name: "model+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE model = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["m1", 5000, "tie-b"],
        expectedIndex: "idx_requests_model",
      },
      {
        name: "status+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE status = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: [200, 5000, "tie-b"],
        expectedIndex: "idx_requests_status",
      },
      {
        name: "unfiltered+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: [5000, "tie-b"],
        expectedIndex: "idx_requests_ts",
      },
      {
        name: "requested_model+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE requested_model = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["m1", 5000, "tie-b"],
        expectedIndex: "idx_requests_requested_model",
      },
      {
        name: "profile_id+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE profile_id = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["prof-1", 5000, "tie-b"],
        expectedIndex: "idx_requests_profile",
      },
      {
        name: "client_address+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE client_address = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["127.0.0.1", 5000, "tie-b"],
        expectedIndex: "idx_requests_client_address",
      },
      {
        name: "workload+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE workload = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["wl-1", 5000, "tie-b"],
        expectedIndex: "idx_requests_workload",
      },
      {
        name: "client_host+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE client_host = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["host-1", 5000, "tie-b"],
        expectedIndex: "idx_requests_client_host",
      },
      {
        name: "harness+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE client = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["codex", 5000, "tie-b"],
        expectedIndex: "idx_requests_client",
      },
      {
        name: "conversation_id+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE conversation_id = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["conv-1", 5000, "tie-b"],
        expectedIndex: "idx_requests_conversation",
      },
      {
        name: "api_key_id+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE api_key_id = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["key-1", 5000, "tie-b"],
        expectedIndex: "idx_requests_api_key",
      },
      {
        name: "workload_source+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE workload_source = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["hub", 5000, "tie-b"],
        expectedIndex: "idx_requests_workload_source",
      },
      {
        name: "harness_session_id+cursor",
        sql: "EXPLAIN QUERY PLAN SELECT byte_offset, byte_length, request_id, timestamp FROM requests WHERE harness_session_id = ? AND (timestamp, request_id) < (?, ?) ORDER BY timestamp DESC, request_id DESC LIMIT 101",
        args: ["session-1", 5000, "tie-b"],
        expectedIndex: "idx_requests_harness_session",
      },
    ];
    for (const check of plans) {
      const steps = db.query(check.sql).all(...check.args) as Array<{ detail: string }>;
      const joined = steps.map(step => step.detail).join(" | ");
      expect(joined, check.name).toContain(check.expectedIndex);
      expect(joined, check.name).not.toContain("TEMP B-TREE");
      if (check.sql.includes("(timestamp, request_id) < (?, ?)")) {
        expect(joined, check.name).toContain("(timestamp,request_id)<(?,?)");
      }
    }

    // Skewed provider+model lookup must still pick idx_requests_provider_model_ts, not scan another provider's rows.
    for (let i = 0; i < 60; i += 1) {
      appendUsageEntry(entry(`skew-${i}`, 6000 + i, "other-heavy-provider", "shared-model", { status: 200 }));
    }
    appendUsageEntry(entry("target-hit", 5500, "sparse-provider", "shared-model", { status: 200 }));
    const skewed = await queryRequestHistory({ provider: "sparse-provider", model: "shared-model" }, undefined, 10);
    expect(skewed.rows.map(row => row.requestId)).toEqual(["target-hit"]);

    // filters.to + cursor preserves exact pagination both when cursor.t <= to and when to < cursor.t.
    for (const row of [
      entry("b-4000-b", 4000, "win-p", "m1"),
      entry("b-4000-a", 4000, "win-p", "m1"),
      entry("b-3000", 3000, "win-p", "m1"),
      entry("b-2000", 2000, "win-p", "m1"),
    ]) appendUsageEntry(row);
    const bounded1 = await queryRequestHistory({ provider: "win-p", from: 2000, to: 4000 }, undefined, 1);
    expect(bounded1.rows.map(row => row.requestId)).toEqual(["b-4000-b"]);
    const bounded2 = await queryRequestHistory({ provider: "win-p", from: 2000, to: 4000 }, bounded1.nextCursor, 2);
    expect(bounded2.rows.map(row => row.requestId)).toEqual(["b-4000-a", "b-3000"]);
    const bounded3 = await queryRequestHistory({ provider: "win-p", from: 2000, to: 4000 }, bounded2.nextCursor, 2);
    expect(bounded3.rows.map(row => row.requestId)).toEqual(["b-2000"]);
    expect(bounded3.hasMore).toBe(false);

    // Passing a cursor at t=4000 while tightening filters.to=3000 keeps filters.to as the strict bound.
    const narrowed = await queryRequestHistory({ provider: "win-p", from: 2000, to: 3000 }, bounded1.nextCursor, 5);
    expect(narrowed.rows.map(row => row.requestId)).toEqual(["b-3000", "b-2000"]);
    expect(narrowed.hasMore).toBe(false);
  });

  test("the index stores no unqueried ledger columns and keeps rows without a filter value out of the sparse filter indexes", async () => {
    appendUsageEntry(entry("attributed", 3000, "p1", "m1", {
      requestedModel: "alias-1",
      conversationId: "conv-1",
      apiKeyId: "key-1",
      clientAddress: "192.0.2.10",
      workload: "wl-1",
      clientHost: "host-1",
      client: "codex_cli",
      harnessSessionId: "session-1",
      userAgent: "agent/1.0",
      conversationKey: "ck-1",
      totalTokens: 42,
    }));
    appendUsageEntry(entry("bare-1", 2000, "p1", "m1"));
    appendUsageEntry(entry("bare-2", 1000, "p1", "m1"));

    const filterCases: RequestHistoryFilters[] = [
      { requestedModel: "alias-1" }, { conversationId: "conv-1" }, { apiKeyId: "key-1" },
      { clientAddress: "192.0.2.10" }, { workload: "wl-1" }, { clientHost: "host-1" },
      { harness: "codex_cli" }, { harnessSession: "session-1" },
    ];
    for (const filters of filterCases) {
      const page = await queryRequestHistory(filters, undefined, 10);
      expect(page.rows.map(row => row.requestId), JSON.stringify(filters)).toEqual(["attributed"]);
    }
    // The dropped columns are still read back from the ledger.
    const hydrated = await queryRequestHistory({ apiKeyId: "key-1" }, undefined, 10);
    expect(hydrated.rows[0]).toMatchObject({ userAgent: "agent/1.0", conversationKey: "ck-1", totalTokens: 42 });

    await openRequestHistoryIndex();
    const db = requestHistoryDb();
    const columns = (db.query("PRAGMA table_info(requests)").all() as Array<{ name: string }>).map(column => column.name);
    for (const dropped of ["route_kind", "total_tokens", "user_agent", "conversation_key"]) expect(columns).not.toContain(dropped);

    // ANALYZE records each index's entry count as the first number of its stat row.
    db.run("ANALYZE");
    const entries = new Map((db.query("SELECT idx, stat FROM sqlite_stat1 WHERE tbl = 'requests'").all() as Array<{ idx: string; stat: string }>)
      .map(row => [row.idx, Number(row.stat.split(" ")[0])]));
    expect(entries.get("idx_requests_ts")).toBe(3);
    for (const sparse of [
      "idx_requests_requested_model", "idx_requests_conversation", "idx_requests_api_key", "idx_requests_client_address",
      "idx_requests_workload", "idx_requests_client_host", "idx_requests_client", "idx_requests_workload_source",
      "idx_requests_harness_session",
    ]) expect(entries.get(sparse), sparse).toBe(1);
    // No row carries a routing profile, so the profile index holds no entry at all.
    expect(entries.get("idx_requests_profile")).toBe(0);
  });
});
