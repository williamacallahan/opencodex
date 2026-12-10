import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resetAppOwnedMemoryForTests } from "../../src/lib/app-owned-memory";
import { getFilteredUsageAggregate, resetUsageAggregateCacheForTests } from "../../src/server/management/usage-aggregate-cache";
import { copySurvivingRowsBatch } from "../../src/usage/filter-index-schema";
import {
  publishedUsageFilterIndexGeneration,
  readUsageFilterCandidates,
  readUsageFilterCandidatesPassive,
  requestUsageFilterIndexRebuild,
  USAGE_FILTER_INDEX_INSERT_BATCH,
  USAGE_FILTER_INDEX_SCHEMA_VERSION,
  usageFilterCandidatePlan,
  UsageFilterIndexPageError,
  UsageFilterIndexRebuildNeededError,
  settleUsageFilterIndexReclaimForTests,
  setUsageFilterIndexTestHooksForTests,
  usageFilterIndexPath,
  type UsageFilterIndexQuery,
} from "../../src/usage/filter-index";
import { resetUsageReadCacheForTests } from "../../src/usage/log";

// The index is a derived projection whose filename carries its schema version. A file at this
// build's name with any other stamp (older, newer, "07", or none) is refused: never repaired, never
// written or deleted, and never answering for the ledger. A pre-v7 file at its old name is not touched.
let testDir = "";
let previousHome: string | undefined;

function ledgerRow(requestId: string, apiKeyId: string, timestamp = Date.now() - 60_000): string {
  return `${JSON.stringify({ requestId, timestamp, provider: "anthropic", model: "m", status: 200, durationMs: 1,
    usageStatus: "reported", usage: { inputTokens: 1, outputTokens: 1 }, admissionKind: "configured", apiKeyId })}\n`;
}

async function requestsFor(apiKeyId: string): Promise<number> {
  const result = await getFilteredUsageAggregate({ apiKeyId });
  return result.accumulator.summarize("all", Date.now()).summary.requests;
}

/**
 * What this build promises about a file it refuses: its stamp, tables and row counts do not change.
 * SQLite may create or checkpoint the `-wal`/`-shm` of any file it opens, so bytes are not compared.
 */
function indexState(path: string): { stamp: string | null; tables: string[]; rows: Record<string, number> } {
  const db = new Database(path);
  try {
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(row => row.name);
    const stamp = tables.includes("usage_filter_index_meta")
      ? (db.query("SELECT value FROM usage_filter_index_meta WHERE key = 'schema_version'").get() as { value: string } | null)?.value ?? null
      : null;
    const rows: Record<string, number> = {};
    for (const table of ["usage_rows", "usage_attributions"]) {
      if (tables.includes(table)) rows[table] = (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    }
    return { stamp, tables, rows };
  } finally {
    db.close();
  }
}

const currentPath = () => usageFilterIndexPath(testDir);
const preV7Path = () => join(testDir, "usage-filter-index.sqlite");

/** Sets the schema stamp of the file at `path`; null removes it while the tables stay. */
function stampSchemaVersion(path: string, version: number | string | null): void {
  const db = new Database(path);
  try {
    if (version === null) db.query("DELETE FROM usage_filter_index_meta WHERE key = 'schema_version'").run();
    else db.query("UPDATE usage_filter_index_meta SET value = ? WHERE key = 'schema_version'").run(String(version));
  } finally {
    db.close();
  }
}

/** Byte offset of every complete ledger line, in order. */
function ledgerOffsets(): number[] {
  const offsets: number[] = [];
  let cursor = 0;
  for (const line of readFileSync(join(testDir, "usage.jsonl"), "utf8").split("\n")) {
    if (line === "") continue;
    offsets.push(cursor);
    cursor += Buffer.byteLength(line) + 1;
  }
  return offsets;
}

function candidateOffsets(read: { nextPage(): number[]; close(): void }): number[] {
  const offsets: number[] = [];
  try {
    for (let page = read.nextPage(); page.length > 0; page = read.nextPage()) offsets.push(...page);
  } finally {
    read.close();
  }
  return offsets;
}

function pragma(name: string): number {
  const db = new Database(usageFilterIndexPath(testDir), { readonly: true });
  try {
    return Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, number>)[0]!;
  } finally {
    db.close();
  }
}

/** The version 6 layout, byte for byte as the previous build created it: text generation keys, no auto-vacuum. */
const SCHEMA_V6 = `
CREATE TABLE usage_filter_index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE usage_rows (generation TEXT NOT NULL, byte_offset INTEGER NOT NULL, timestamp INTEGER, api_key_id TEXT, client TEXT, surface TEXT,
  admission_kind TEXT, unattributable INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (generation, byte_offset)) WITHOUT ROWID;
CREATE INDEX idx_usage_rows_window ON usage_rows(generation, byte_offset, timestamp);
CREATE INDEX idx_usage_rows_key ON usage_rows(generation, api_key_id, byte_offset);
CREATE INDEX idx_usage_rows_client ON usage_rows(generation, client, byte_offset, surface);
CREATE INDEX idx_usage_rows_admission ON usage_rows(generation, admission_kind, byte_offset, api_key_id);
CREATE INDEX idx_usage_rows_unattributable ON usage_rows(generation, unattributable, byte_offset);
CREATE TABLE usage_attributions (generation TEXT NOT NULL, byte_offset INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
  PRIMARY KEY (generation, byte_offset, provider, model)) WITHOUT ROWID;
CREATE INDEX idx_usage_attr_provider ON usage_attributions(generation, provider, model, byte_offset);
CREATE INDEX idx_usage_attr_provider_offset ON usage_attributions(generation, provider, byte_offset, model);
CREATE INDEX idx_usage_attr_model_offset ON usage_attributions(generation, model, byte_offset, provider);
CREATE TABLE usage_filter_index_writers (generation TEXT PRIMARY KEY, pid INTEGER NOT NULL, started_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL);
CREATE TABLE usage_filter_index_generations (generation TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
`;

/** A private WAL-mode database at the pre-v7 name, shaped like the previous build's. */
function writePreV7Database(options: { stamp?: string | null; extraTable?: boolean } = {}): void {
  const path = preV7Path();
  closeSync(openSync(path, "wx", 0o600));
  const db = new Database(path);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(SCHEMA_V6);
    if (options.extraTable) db.exec("CREATE TABLE someone_elses_table (value TEXT)");
    const stamp = options.stamp === undefined ? "6" : options.stamp;
    if (stamp !== null) db.query("INSERT INTO usage_filter_index_meta (key, value) VALUES ('schema_version', ?)").run(stamp);
    db.query("INSERT INTO usage_filter_index_meta (key, value) VALUES ('generation', 'old-generation')").run();
    db.query("INSERT INTO usage_filter_index_generations (generation, created_at) VALUES ('old-generation', 1)").run();
    db.query("INSERT INTO usage_rows (generation, byte_offset, api_key_id) VALUES ('old-generation', 0, 'key-b')").run();
  } finally {
    db.close();
  }
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-usage-filter-schema-"));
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

describe("usage filter index schema version", () => {
  test.each([["older", USAGE_FILTER_INDEX_SCHEMA_VERSION - 1], ["newer", USAGE_FILTER_INDEX_SCHEMA_VERSION + 1],
    ["not the exact string", `0${USAGE_FILTER_INDEX_SCHEMA_VERSION}`], ["missing while tables exist", null]] as const)(
    "a file at the current name stamped %s is refused and its stamp, tables and rows are unchanged", async (_label, stamp) => {
      writeFileSync(join(testDir, "usage.jsonl"), ledgerRow("a", "key-a") + ledgerRow("b", "key-b"));
      expect(await requestsFor("key-b")).toBe(1);
      await settleUsageFilterIndexReclaimForTests();
      stampSchemaVersion(currentPath(), stamp);
      resetUsageAggregateCacheForTests();
      const before = indexState(currentPath());
      expect(before.stamp).toBe(stamp === null ? null : String(stamp));

      expect(await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-b" })).toBeNull();
      expect(await readUsageFilterCandidatesPassive({ provider: null, model: null, apiKeyId: "key-b" })).toBeNull();
      expect(publishedUsageFilterIndexGeneration()).toBeNull();
      // The ledger still answers exactly, through the streaming read.
      expect(await requestsFor("key-b")).toBe(1);
      expect(indexState(currentPath())).toEqual(before);
    });

  test("an extend-only open of a current file missing only its shared-memory file reports rebuild-needed before any SQLite open", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledgerRow("a", "key-a"));
    await requestsFor("key-a");
    await settleUsageFilterIndexReclaimForTests();
    resetUsageAggregateCacheForTests();
    expect(existsSync(`${currentPath()}-wal`)).toBe(true);
    rmSync(`${currentPath()}-shm`, { force: true });

    await expect(readUsageFilterCandidates({ provider: null, model: null, apiKeyId: null, extendOnly: true }))
      .rejects.toBeInstanceOf(UsageFilterIndexRebuildNeededError);
    expect(existsSync(`${currentPath()}-shm`)).toBe(false);
  });

  test.skipIf(process.platform === "win32")("an unlinked main file with the shared reader still open is recreated by the very next active read", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledgerRow("a", "key-a") + ledgerRow("b", "key-b") + ledgerRow("c", "key-b"));
    await requestsFor("key-b");
    await settleUsageFilterIndexReclaimForTests();
    expect(publishedUsageFilterIndexGeneration()).not.toBeNull();
    rmSync(currentPath());

    const read = await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-b" });
    expect(read).not.toBeNull();
    expect(candidateOffsets(read!)).toEqual(ledgerOffsets().slice(1));
  });

  test("a fresh index has integer generation keys, incremental vacuum and the candidate indexes, and answers like a full scan", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledgerRow("a", "key-a") + ledgerRow("b", "key-b") + ledgerRow("c", "key-b"));
    const read = await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-b" });
    expect(candidateOffsets(read!)).toEqual(ledgerOffsets().slice(1));
    expect(await requestsFor("key-b")).toBe(2);

    expect(pragma("auto_vacuum")).toBe(2);
    const db = new Database(currentPath(), { readonly: true });
    try {
      const columns = (db.query("PRAGMA table_info(usage_rows)").all() as Array<{ name: string; type: string }>)[0]!;
      expect(columns).toMatchObject({ name: "generation_id", type: "INTEGER" });
      const indexes = (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_usage_%' ORDER BY name").all() as Array<{ name: string }>)
        .map(row => row.name);
      expect(indexes).toEqual([
        "idx_usage_attr_model_offset", "idx_usage_attr_provider", "idx_usage_attr_provider_offset",
        "idx_usage_rows_admission", "idx_usage_rows_client", "idx_usage_rows_client_address",
        "idx_usage_rows_key", "idx_usage_rows_timestamp", "idx_usage_rows_unattributable", "idx_usage_rows_window",
      ]);
      expect((db.query("SELECT value FROM usage_filter_index_meta WHERE key = 'schema_version'").get() as { value: string }).value).toBe(String(USAGE_FILTER_INDEX_SCHEMA_VERSION));
    } finally {
      db.close();
    }
  });

  test("the sparse candidate indexes hold only the rows their branch can select and still serve it", async () => {
    const base = { timestamp: Date.now() - 60_000, provider: "anthropic", status: 200, durationMs: 1, usageStatus: "reported", usage: { inputTokens: 1, outputTokens: 1 } };
    writeFileSync(join(testDir, "usage.jsonl"), [
      { ...base, requestId: "configured", model: "m", admissionKind: "configured", apiKeyId: "key-a", clientAddress: "192.0.2.10" },
      { ...base, requestId: "anonymous", model: "m" },
      { ...base, requestId: "no-model" },
    ].map(row => `${JSON.stringify(row)}\n`).join(""));
    const [configured, anonymous, noModel] = ledgerOffsets();
    const read = async (query: Partial<UsageFilterIndexQuery>) =>
      candidateOffsets((await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: null, ...query }))!);

    const branches: Array<[string, Partial<UsageFilterIndexQuery>, number[]]> = [
      ["idx_usage_rows_client_address", { clientAddress: "192.0.2.10" }, [configured!]],
      ["idx_usage_rows_admission", { sourceFilter: { client: "all", device: { kind: "unconfigured" } }, configuredApiKeyIds: [] }, [configured!]],
      ["idx_usage_rows_unattributable", { provider: "anthropic" }, [configured!, anonymous!, noModel!]],
    ];
    for (const [index, query, offsets] of branches) {
      expect(await read(query), index).toEqual(offsets);
      expect(usageFilterCandidatePlan({ provider: null, model: null, apiKeyId: null, ...query }).join("\n"), index).toContain(index);
    }

    // ANALYZE records each index's entry count as the first number of its stat row.
    const db = new Database(currentPath());
    try {
      db.run("ANALYZE");
      const entries = new Map((db.query("SELECT idx, stat FROM sqlite_stat1 WHERE tbl = 'usage_rows'").all() as Array<{ idx: string; stat: string }>)
        .map(row => [row.idx, Number(row.stat.split(" ")[0])]));
      expect(entries.get("idx_usage_rows_window")).toBe(3);
      for (const [index] of branches) expect(entries.get(index), index).toBe(1);
      // Candidate reads seek these two for IS NULL rows, so they keep every row.
      expect(entries.get("idx_usage_rows_key")).toBe(3);
      expect(entries.get("idx_usage_rows_client")).toBe(3);
    } finally {
      db.close();
    }
  });

  test("disjoint windows need no branch, gaps seek by timestamp, and either timestamp boundary is inclusive", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledgerRow("late", "key-a", 300) + ledgerRow("early", "key-a", 100));
    const query = { provider: "anthropic", model: null, apiKeyId: "key-a" };
    expect(candidateOffsets((await readUsageFilterCandidates(query))!)).toEqual(ledgerOffsets());
    for (const timestamp of [99, 200, 301]) {
      const empty = { ...query, window: { since: timestamp, until: timestamp } };
      const plan = usageFilterCandidatePlan(empty, { paged: true });
      if (timestamp === 200) expect(plan.join("\n")).toMatch(/SEARCH .*generation_id=\? AND timestamp>\? AND timestamp<\?/);
      else expect(plan).toEqual([]);
      expect(candidateOffsets((await readUsageFilterCandidatesPassive(empty))!)).toEqual([]);
    }
    const offsets = ledgerOffsets();
    for (const [index, timestamp] of [300, 100].entries()) {
      expect(candidateOffsets((await readUsageFilterCandidates({ ...query, window: { since: timestamp, until: timestamp } }))!)).toEqual([offsets[index]!]);
    }
    const held = (await readUsageFilterCandidatesPassive({ ...query, window: { since: 301, until: 302 } }))!;
    const db = new Database(currentPath());
    try {
      db.exec("DROP TABLE usage_attributions");
      expect(() => held.nextPage()).toThrow(UsageFilterIndexPageError);
    } finally { db.close(); held.close(); }
  });

  test.each(["usage_rows", "usage_attributions"] as const)("losing %s retires the published generation without erasing its surviving data", async missing => {
    writeFileSync(join(testDir, "usage.jsonl"), ledgerRow("a", "key-a") + ledgerRow("b", "key-b"));
    const query = { provider: "anthropic", model: null, apiKeyId: null };
    const original = (await readUsageFilterCandidates(query))!;
    const offsets = candidateOffsets(original);
    expect(offsets).toEqual(ledgerOffsets());
    await settleUsageFilterIndexReclaimForTests();
    const { ensureSchema } = await import("../../src/usage/filter-index-schema");
    const db = new Database(currentPath());
    try {
      const survivor = missing === "usage_rows" ? "usage_attributions" : "usage_rows";
      db.exec(`DROP TABLE ${missing}`);
      ensureSchema(db, "ours");
      const retained = db.query(`SELECT byte_offset FROM ${survivor} JOIN usage_filter_index_generations USING (generation_id) WHERE generation = ? ORDER BY byte_offset`);
      expect(retained.values(original.snapshot.generation)).toEqual(offsets.map(offset => [offset]));
    } finally { db.close(); }
    expect(await readUsageFilterCandidatesPassive(query)).toBeNull();
    const rebuilt = (await readUsageFilterCandidates(query))!;
    expect(rebuilt.snapshot.generation).not.toBe(original.snapshot.generation);
    expect(candidateOffsets(rebuilt)).toEqual(offsets);
  });

  test("a pre-v7 file at its old name is never opened or removed", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledgerRow("a", "key-a") + ledgerRow("b", "key-b"));
    writePreV7Database();
    const before = ["", "-wal", "-shm"].map(suffix => existsSync(preV7Path() + suffix) ? readFileSync(preV7Path() + suffix).toString("base64") : "-");
    expect(await requestsFor("key-b")).toBe(1);
    expect(existsSync(currentPath())).toBe(true);
    expect(["", "-wal", "-shm"].map(suffix => existsSync(preV7Path() + suffix) ? readFileSync(preV7Path() + suffix).toString("base64") : "-")).toEqual(before);
  });

  test.each(["missing file", "zero-byte file", "missing table"] as const)(
    "an extend-only open of a %s sends the caller to the background build and changes nothing", async state => {
      writeFileSync(join(testDir, "usage.jsonl"), ledgerRow("a", "key-a"));
      if (state === "zero-byte file") {
        mkdirSync(dirname(currentPath()), { recursive: true });
        closeSync(openSync(currentPath(), "wx", 0o600));
      }
      if (state === "missing table") {
        await requestsFor("key-a");
        await settleUsageFilterIndexReclaimForTests();
        const db = new Database(currentPath());
        try { db.exec("DROP TABLE usage_attributions"); } finally { db.close(); }
        resetUsageAggregateCacheForTests();
      }
      const before = state === "missing file" ? null : indexState(currentPath());
      await expect(readUsageFilterCandidates({ provider: null, model: null, apiKeyId: null, extendOnly: true }))
        .rejects.toBeInstanceOf(UsageFilterIndexRebuildNeededError);
      if (state === "missing file") expect(existsSync(currentPath())).toBe(false);
      else expect(indexState(currentPath())).toEqual(before);
      if (state === "zero-byte file") expect(statSync(currentPath()).size).toBe(0);
    });

  test("a repair between two batches of an in-flight ingest aborts it without writing under a reissued id", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), Array.from({ length: 3 * USAGE_FILTER_INDEX_INSERT_BATCH }, (_, index) => ledgerRow(`r-${index}`, "key-a")).join(""));
    await requestsFor("key-a");
    await settleUsageFilterIndexReclaimForTests();
    requestUsageFilterIndexRebuild();
    let intruderId = -1;
    let rowsUnderIntruder = -1;
    setUsageFilterIndexTestHooksForTests({
      afterIngestBatch: ({ dbPath, generation }) => {
        if (intruderId !== -1) return;
        // A repair that recreated the registry hands this ingest's id to another generation.
        const peer = new Database(dbPath);
        try {
          const held = (peer.query("SELECT generation_id AS id FROM usage_filter_index_generations WHERE generation = ?").get(generation) as { id: number }).id;
          peer.query("DELETE FROM usage_filter_index_generations WHERE generation_id = ?").run(held);
          peer.query("DELETE FROM usage_filter_index_writers WHERE generation_id = ?").run(held);
          peer.query("INSERT INTO usage_filter_index_generations (generation_id, generation, created_at) VALUES (?, 'intruder', 1)").run(held);
          intruderId = held;
        } finally {
          peer.close();
        }
      },
      // Before the reclaimer deletes anything: what sits under the reissued id now.
      betweenReclaimCheckAndLock: ({ dbPath }) => {
        if (rowsUnderIntruder !== -1 || intruderId === -1) return;
        const probe = new Database(dbPath, { readonly: true });
        try {
          rowsUnderIntruder = (probe.query("SELECT COUNT(*) AS n FROM usage_rows WHERE generation_id = ?").get(intruderId) as { n: number }).n;
        } finally {
          probe.close();
        }
      },
    });
    try {
      expect(await requestsFor("key-a")).toBe(3 * USAGE_FILTER_INDEX_INSERT_BATCH);
      await settleUsageFilterIndexReclaimForTests();
    } finally {
      setUsageFilterIndexTestHooksForTests(null);
    }
    // Only the batch committed before the id changed hands is there; the second batch was refused.
    expect(intruderId).toBeGreaterThan(0);
    expect(rowsUnderIntruder).toBe(USAGE_FILTER_INDEX_INSERT_BATCH);
  });

  /** Checkpoints everything into the main file, then removes the sidecars, as a restore of the main file alone would leave it. */
  function dropSidecars(): void {
    const db = new Database(currentPath());
    try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { db.close(); }
    resetUsageAggregateCacheForTests();
    for (const suffix of ["-wal", "-shm"]) rmSync(`${currentPath()}${suffix}`, { force: true });
  }

  test("a current file that lost its sidecars is left alone by passive and extend-only opens and recovered by one writer open", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledgerRow("a", "key-a") + ledgerRow("b", "key-b") + ledgerRow("c", "key-b"));
    expect(await requestsFor("key-b")).toBe(2);
    await settleUsageFilterIndexReclaimForTests();
    dropSidecars();

    expect(await readUsageFilterCandidatesPassive({ provider: null, model: null, apiKeyId: "key-b" })).toBeNull();
    await expect(readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-b", extendOnly: true })).rejects.toBeInstanceOf(UsageFilterIndexRebuildNeededError);
    for (const suffix of ["-wal", "-shm"]) expect(existsSync(`${currentPath()}${suffix}`)).toBe(false);

    const read = await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-b" });
    expect(candidateOffsets(read!)).toEqual(ledgerOffsets().slice(1));
    expect(existsSync(`${currentPath()}-wal`)).toBe(true);
    expect(await requestsFor("key-b")).toBe(2);
  });

  test("a newer file that lost its sidecars is refused and its stamp, tables and rows are unchanged", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledgerRow("a", "key-a") + ledgerRow("b", "key-b"));
    expect(await requestsFor("key-b")).toBe(1);
    await settleUsageFilterIndexReclaimForTests();
    const newer = USAGE_FILTER_INDEX_SCHEMA_VERSION + 1;
    stampSchemaVersion(currentPath(), newer);
    dropSidecars();
    const before = indexState(currentPath());
    expect(before.stamp).toBe(String(newer));
    dropSidecars();

    expect(await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: "key-b" })).toBeNull();
    expect(await requestsFor("key-b")).toBe(1);
    expect(indexState(currentPath())).toEqual(before);
  });

  test("an extend-only append that meets a missing table reports rebuild-needed and recreates nothing", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), ledgerRow("seed", "key-a"));
    await requestsFor("key-a");
    await settleUsageFilterIndexReclaimForTests();
    resetUsageAggregateCacheForTests();
    appendFileSync(join(testDir, "usage.jsonl"), Array.from({ length: 2 * USAGE_FILTER_INDEX_INSERT_BATCH }, (_, index) => ledgerRow(`g-${index}`, "key-a")).join(""));
    let dropped: string[] | null = null;
    setUsageFilterIndexTestHooksForTests({
      // After the first appended batch committed, a table disappears under the ingest.
      afterIngestBatch: ({ dbPath }) => {
        if (dropped !== null) return;
        const peer = new Database(dbPath);
        try { peer.exec("DROP TABLE usage_attributions"); } finally { peer.close(); }
        dropped = indexState(dbPath).tables;
      },
    });
    try {
      await expect(readUsageFilterCandidates({ provider: null, model: null, apiKeyId: null, extendOnly: true }))
        .rejects.toBeInstanceOf(UsageFilterIndexRebuildNeededError);
    } finally {
      setUsageFilterIndexTestHooksForTests(null);
    }
    expect(dropped).not.toBeNull();
    expect(dropped).not.toContain("usage_attributions");
    expect(indexState(currentPath()).tables).toEqual(dropped!);
  });

  test("retiring a large generation returns its pages without changing the published offsets or attributions", async () => {
    writeFileSync(join(testDir, "usage.jsonl"), Array.from({ length: 6_000 }, (_, index) => ledgerRow(`r-${index}`, index % 2 === 0 ? "key-a" : "key-b")).join(""));
    expect(await requestsFor("key-a")).toBe(3_000);
    let pagesAtPublish = 0;
    let pageBytes = 0;
    setUsageFilterIndexTestHooksForTests({ afterPublish: () => { pagesAtPublish = pragma("page_count"); pageBytes = pragma("page_size"); } });
    try {
      // A rebuild publishes a second generation of the same rows beside the first, which it retires.
      requestUsageFilterIndexRebuild();
      appendFileSync(join(testDir, "usage.jsonl"), ledgerRow("late", "key-a"));
      expect(await requestsFor("key-a")).toBe(3_001);
    } finally {
      setUsageFilterIndexTestHooksForTests(null);
    }
    await settleUsageFilterIndexReclaimForTests();

    expect(pragma("freelist_count")).toBe(0);
    expect(pragma("page_count")).toBeLessThan(pagesAtPublish);
    // The settled run checkpointed once, so the freed pages left the main file on disk and not only the logical page count.
    expect(statSync(currentPath()).size).toBe(pragma("page_count") * pageBytes);
    expect(statSync(currentPath()).size).toBeLessThan(pagesAtPublish * pageBytes);
    const offsets = ledgerOffsets();
    expect(candidateOffsets((await readUsageFilterCandidates({ provider: null, model: null, apiKeyId: null }))!)).toEqual(offsets);
    const db = new Database(usageFilterIndexPath(testDir), { readonly: true });
    try {
      expect((db.query("SELECT COUNT(*) AS n FROM usage_attributions").get() as { n: number }).n).toBe(offsets.length);
      expect((db.query("SELECT COUNT(*) AS n FROM usage_filter_index_generations").get() as { n: number }).n).toBe(1);
    } finally {
      db.close();
    }
  });

  test("every filter selects the same ordered offsets as an independent scan of the fixture rows", async () => {
    interface FixtureRow { provider: string; model?: string; apiKeyId?: string; client: string; admissionKind: string; clientAddress?: string }
    const providers = ["anthropic", "openai"];
    const fixture: FixtureRow[] = Array.from({ length: 48 }, (_, index) => ({
      provider: providers[index % 2]!,
      // Every sixth row has no model: unattributable, which a provider or model filter still selects.
      ...(index % 6 === 5 ? {} : { model: index % 3 === 0 ? "m1" : "m2" }),
      ...(index % 4 === 3 ? {} : { apiKeyId: index % 4 === 0 ? "key-a" : "key-b" }),
      ...(index % 3 === 2 ? {} : { clientAddress: index % 2 === 0 ? "192.0.2.10" : "2001:db8::1" }),
      client: index % 5 === 0 ? "claude_code" : "grok",
      admissionKind: index % 7 === 0 ? "environment" : "configured",
    }));
    writeFileSync(join(testDir, "usage.jsonl"), fixture.map((row, index) => `${JSON.stringify({
      requestId: `f-${index}`, timestamp: Date.now() - 60_000, status: 200, durationMs: 1, usageStatus: "reported",
      usage: { inputTokens: 1, outputTokens: 1 }, ...row,
    })}\n`).join(""));
    const offsets = ledgerOffsets();
    const expectFor = (query: UsageFilterIndexQuery, keep: (row: FixtureRow) => boolean) =>
      readUsageFilterCandidates(query).then(read => {
        expect(candidateOffsets(read!)).toEqual(offsets.filter((_, index) => keep(fixture[index]!)));
      });
    const unattributable = (row: FixtureRow) => row.model === undefined;
    const all = { client: "all" as const, device: { kind: "all" as const } };

    await expectFor({ provider: "anthropic", model: null, apiKeyId: null }, row => unattributable(row) || row.provider === "anthropic");
    await expectFor({ provider: null, model: "m1", apiKeyId: null }, row => unattributable(row) || row.model === "m1");
    await expectFor({ provider: "openai", model: "m2", apiKeyId: null }, row => unattributable(row) || (row.provider === "openai" && row.model === "m2"));
    await expectFor({ provider: null, model: null, apiKeyId: "key-b" }, row => row.apiKeyId === "key-b");
    await expectFor({ provider: null, model: null, apiKeyId: null, clientAddress: "192.0.2.10" }, row => row.clientAddress === "192.0.2.10");
    await expectFor({ provider: "anthropic", model: null, apiKeyId: "key-a", clientAddress: "192.0.2.10" }, row => row.apiKeyId === "key-a" && row.clientAddress === "192.0.2.10" && (unattributable(row) || row.provider === "anthropic"));
    await expectFor({ provider: null, model: null, apiKeyId: null, clientAddress: "2001:db8::1", sourceFilter: { client: "grok", device: { kind: "all" } } }, row => row.clientAddress === "2001:db8::1" && row.client === "grok");
    await expectFor({ provider: null, model: null, apiKeyId: null, sourceFilter: { client: "claude_code", device: { kind: "all" } } }, row => row.client === "claude_code");
    await expectFor({
      provider: null, model: null, apiKeyId: null, sourceFilter: { ...all, device: { kind: "unconfigured" } }, configuredApiKeyIds: ["key-a"],
    }, row => row.admissionKind === "configured" && row.apiKeyId !== undefined && row.apiKeyId !== "key-a");
    await expectFor({ provider: null, model: null, apiKeyId: null, sourceFilter: { ...all, device: { kind: "no-key" } } }, row => row.apiKeyId === undefined);
    await expectFor({
      provider: "anthropic", model: "m2", apiKeyId: "key-b", sourceFilter: { client: "grok", device: { kind: "all" } },
    }, row => row.apiKeyId === "key-b" && row.client === "grok" && (unattributable(row) || (row.provider === "anthropic" && row.model === "m2")));
    await expectFor({ provider: null, model: null, apiKeyId: null }, () => true);
  });

  test("copySurvivingRowsBatch preserves client_address across generation compaction", async () => {
    const first = `${JSON.stringify({ requestId: "archived", timestamp: Date.now() - 60_000, provider: "anthropic", model: "m", status: 200, durationMs: 1, usageStatus: "reported", usage: { inputTokens: 1, outputTokens: 1 }, clientAddress: "198.51.100.1" })}\n`;
    const second = `${JSON.stringify({ requestId: "kept", timestamp: Date.now() - 60_000, provider: "anthropic", model: "m", status: 200, durationMs: 1, usageStatus: "reported", usage: { inputTokens: 1, outputTokens: 1 }, clientAddress: "203.0.113.5" })}\n`;
    writeFileSync(join(testDir, "usage.jsonl"), first + second);
    expect(await requestsFor("key-a")).toBe(0);
    await settleUsageFilterIndexReclaimForTests();
    const db = new Database(currentPath());
    try {
      const source = (db.query("SELECT generation_id FROM usage_filter_index_generations ORDER BY generation_id DESC LIMIT 1").get() as { generation_id: number }).generation_id;
      const target = (db.query("INSERT INTO usage_filter_index_generations (generation, created_at) VALUES ('compacted', 1) RETURNING generation_id").get() as { generation_id: number }).generation_id;
      const result = copySurvivingRowsBatch(db, {
        source,
        target,
        archivedBytes: Buffer.byteLength(first),
        below: Buffer.byteLength(first + second),
        after: Buffer.byteLength(first) - 1,
        limit: 10,
      });
      expect(result.rows).toBe(1);
      const copied = db.query("SELECT byte_offset, client_address FROM usage_rows WHERE generation_id = ?").all(target) as Array<{ byte_offset: number; client_address: string | null }>;
      expect(copied).toEqual([{ byte_offset: 0, client_address: "203.0.113.5" }]);
    } finally {
      db.close();
    }
  });
});
