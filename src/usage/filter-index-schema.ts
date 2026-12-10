/**
 * The usage filter index's on-disk contract: the DDL, the metadata record, how a file at the index
 * path is classified, which schema version it carries, and how generations are allocated.
 *
 * Rows belong to a generation. SQLite sees an integer `generation_id` as the leading key of every
 * row and attribution (six and four b-trees per row), because the 36-byte UUID text it replaced was
 * repeated in each of them. The UUID stays the public generation token everywhere outside SQL
 * (metadata, snapshots, pagers, hooks): a number is only unique within one file, and a replaced file
 * must never validate a token a reader kept from the old one.
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { UsageLogRevision } from "./log";

/**
 * Bumped to 5 when the candidate indexes moved `byte_offset` ahead of every other ordered column.
 * Bumped to 6 when a Reserve send became its own `gpt-reserve` model attribution.
 * Bumped to 7 when rows and attributions began keying on an integer `generation_id` and the file
 * began creating itself in incremental auto-vacuum mode. Neither change can be applied to a populated
 * file in place (the vacuum mode only changes on an empty database, or through a full `VACUUM`), and
 * the index is a projection of `usage.jsonl`. The filename therefore carries this number: a new
 * version is a new file, built by the ordinary fresh-create path. This build never opens, reads or
 * deletes the file a previous version used; leaving it is the operator's to clean up.
 * Version 8 builds the timestamp index during ordinary ingest rather than blocking on a populated v7 file.
 * Version 9 adds `client_address` and `idx_usage_rows_client_address` for indexed client-IP filtering.
 * Version 10 makes the three sparse indexes partial (`idx_usage_rows_admission`,
 * `idx_usage_rows_client_address`, `idx_usage_rows_unattributable`): each stores only the rows its
 * one candidate predicate can match. `idx_usage_rows_key` and `idx_usage_rows_client` stay full
 * because candidate reads seek them for `IS NULL` rows.
 */
export const USAGE_FILTER_INDEX_SCHEMA_VERSION = 10;
/** The stamp is compared as the exact string: "09" or "9.0" is not the current stamp. */
export const USAGE_FILTER_INDEX_SCHEMA_STAMP = String(USAGE_FILTER_INDEX_SCHEMA_VERSION);
export const META_TABLE = "usage_filter_index_meta";

/**
 * The candidate tables and their indexes.
 *
 * Every candidate branch pages in ascending `byte_offset` with `byte_offset > cursor`, so the
 * ordered column must follow each equality prefix with nothing ordered-by-varying in between. A
 * `(generation_id, timestamp, byte_offset)` index cannot satisfy that order without sorting the whole
 * candidate range on every page, which made a deep page cost seconds instead of the streaming
 * scan's fraction of one. The window filter is therefore a residual predicate over
 * `idx_usage_rows_window`, whose monotonic cursor makes the scan one amortized pass. The same rule
 * is why `idx_usage_attr_provider_offset` and `idx_usage_attr_model_offset` exist: a lone provider
 * or model equality, like a lone client equality, still has to deliver `byte_offset` in order.
 *
 * AUTOINCREMENT keeps a retired generation's number from being handed to a later one in this file.
 */
const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS ${META_TABLE} (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_filter_index_generations (
  generation_id INTEGER PRIMARY KEY AUTOINCREMENT,
  generation    TEXT NOT NULL UNIQUE,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_filter_index_writers (
  generation_id INTEGER PRIMARY KEY,
  pid           INTEGER NOT NULL,
  started_at    INTEGER NOT NULL,
  heartbeat_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_rows (
  generation_id  INTEGER NOT NULL,
  byte_offset    INTEGER NOT NULL,
  timestamp      INTEGER,
  api_key_id     TEXT,
  client         TEXT,
  surface        TEXT,
  admission_kind TEXT,
  client_address TEXT,
  unattributable INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (generation_id, byte_offset)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_usage_rows_window ON usage_rows(generation_id, byte_offset, timestamp);
CREATE INDEX IF NOT EXISTS idx_usage_rows_timestamp ON usage_rows(generation_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_usage_rows_key ON usage_rows(generation_id, api_key_id, byte_offset);
CREATE INDEX IF NOT EXISTS idx_usage_rows_client ON usage_rows(generation_id, client, byte_offset, surface);
CREATE INDEX IF NOT EXISTS idx_usage_rows_admission ON usage_rows(generation_id, admission_kind, byte_offset, api_key_id) WHERE admission_kind = 'configured' AND api_key_id IS NOT NULL AND api_key_id <> '';
CREATE INDEX IF NOT EXISTS idx_usage_rows_client_address ON usage_rows(generation_id, client_address, byte_offset) WHERE client_address IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_usage_rows_unattributable ON usage_rows(generation_id, unattributable, byte_offset) WHERE unattributable = 1;

CREATE TABLE IF NOT EXISTS usage_attributions (
  generation_id INTEGER NOT NULL,
  byte_offset   INTEGER NOT NULL,
  provider      TEXT NOT NULL,
  model         TEXT NOT NULL,
  PRIMARY KEY (generation_id, byte_offset, provider, model)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_usage_attr_provider ON usage_attributions(generation_id, provider, model, byte_offset);
CREATE INDEX IF NOT EXISTS idx_usage_attr_provider_offset ON usage_attributions(generation_id, provider, byte_offset, model);
CREATE INDEX IF NOT EXISTS idx_usage_attr_model_offset ON usage_attributions(generation_id, model, byte_offset, provider);
`;

export const META_KEYS = {
  schemaVersion: "schema_version",
  generation: "generation",
  sourcePath: "source_path",
  sourceDev: "source_dev",
  sourceIno: "source_ino",
  sourceBirthtimeMs: "source_birthtime_ms",
  sourceSize: "source_size",
  sourceMtimeMs: "source_mtime_ms",
  sourceCtimeMs: "source_ctime_ms",
  indexedOffset: "indexed_offset",
  boundaryDigest: "boundary_digest",
  indexedRows: "indexed_rows",
  invalidRows: "invalid_rows",
  oversizedRows: "oversized_rows",
  minTimestamp: "min_timestamp",
  maxTimestamp: "max_timestamp",
  validatedInvalidations: "validated_invalidations",
  sourceInvalidations: "source_invalidations",
  anomalyThrough: "anomaly_through",
  fullIngestRevisionKey: "full_ingest_revision_key",
  ingestOrder: "ingest_order",
} as const;

/** The file at the index path is not this projection. It is left untouched. */
export class UsageFilterIndexForeignError extends Error {
  constructor() {
    super("usage filter index path holds a file this projection does not own");
    this.name = "UsageFilterIndexForeignError";
  }
}

/**
 * A file at this build's index name carries another schema stamp (older, newer, or tables with no
 * stamp) or cannot be read. This build never repairs it, never writes its schema or rows, and never
 * deletes it. SQLite itself may still create or checkpoint the file's `-wal`/`-shm` when the file is
 * opened, including through a read-only handle, and this build does not prevent that.
 */
export class UsageFilterIndexSchemaRefusedError extends Error {
  constructor() {
    super("usage filter index file does not carry this build's schema stamp");
    this.name = "UsageFilterIndexSchemaRefusedError";
  }
}

export interface IndexMeta {
  schemaVersion: string;
  generation: string;
  revision: UsageLogRevision | null;
  indexedOffset: number;
  digest: string;
  indexedRows: number;
  invalidRows: number;
  oversizedRows: number;
  minTimestamp: number | null;
  maxTimestamp: number | null;
  validatedInvalidations: number;
  /** Read with the rest so validation compares two counters of one snapshot; only an observer ever writes it. */
  sourceInvalidations: number;
  /**
   * Start of the last LF-terminated invalid or oversized row below `indexedOffset`; null when there is none,
   * undefined when unknown. Stored bound to the generation and offset it was written with, so a publish by a
   * build that does not maintain it (an older binary) leaves it unknown rather than stale.
   */
  anomalyThrough: number | null | undefined;
  /**
   * `usageLogRevisionKey` of the file revision a rebuild ingested this generation from; "" when unknown.
   * An append moves `revision` to the file it extended from the boundary, which proves nothing about the
   * bytes before that boundary. A carry also reads only the tail and supplies no full-ingest key.
   */
  fullIngestRevisionKey: string;
  ingestOrder: IngestOrder;
}

/** Allocation numbers are ordered only within one registry. Its initial publication token names that history. */
export interface IngestOrder { origin: string; ordinal: number }

function publishedIngestOrder(generation: string, stamp: string): IngestOrder {
  const [bound, origin, rawOrdinal] = stamp.split(":");
  const ordinal = Number(rawOrdinal);
  // An older writer may publish without maintaining the stamp. Never attach the old proof to its generation.
  return bound === generation && origin && Number.isSafeInteger(ordinal) && ordinal >= 0
    ? { origin, ordinal } : { origin: generation, ordinal: 0 };
}

/** One snapshot taken after the destructive observation: includes even builds staged but not yet published. */
export function observedIngestOrder(db: Database): IngestOrder | undefined {
  const row = db.query<{ generation: string; stamp: string | null; issued: number }, [string, string]>(
    `SELECT g.value AS generation, p.value AS stamp, s.seq AS issued FROM ${META_TABLE} g
     LEFT JOIN ${META_TABLE} p ON p.key = ? JOIN sqlite_sequence s ON s.name = 'usage_filter_index_generations'
     WHERE g.key = ?`,
  ).get(META_KEYS.ingestOrder, META_KEYS.generation);
  if (!row?.generation || !Number.isSafeInteger(row.issued) || row.issued <= 0) return undefined;
  return { origin: publishedIngestOrder(row.generation, row.stamp ?? "").origin, ordinal: row.issued };
}

export function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
}

export function isBusyError(error: unknown): boolean {
  const code = errorCode(error);
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
  const message = error instanceof Error ? error.message : "";
  return /database is locked|database table is locked/i.test(message);
}

export function isCorruptError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB";
}

/** A fresh point read, for the write fences that must not trust an earlier snapshot. */
export function metaText(db: Database, key: string): string {
  const row = db.query(`SELECT value FROM ${META_TABLE} WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? "";
}

function numberFromMeta(value: string): number {
  if (value === "") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function metaNumber(db: Database, key: string): number {
  return numberFromMeta(metaText(db, key));
}

export function setMeta(db: Database, key: string, value: string | number): void {
  db.query(
    `INSERT INTO ${META_TABLE} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, String(value));
}

/** Every metadata key in one statement, so the record describes a single snapshot. */
export function readMeta(db: Database): IndexMeta {
  const rows = db.query(`SELECT key, value FROM ${META_TABLE}`).all() as Array<{ key: string; value: string }>;
  const values = new Map(rows.map(row => [row.key, row.value]));
  const text = (key: string): string => values.get(key) ?? "";
  const number = (key: string): number => numberFromMeta(text(key));
  const path = text(META_KEYS.sourcePath);
  const revision: UsageLogRevision | null = path
    ? {
      path,
      dev: text(META_KEYS.sourceDev),
      ino: text(META_KEYS.sourceIno),
      birthtimeMs: number(META_KEYS.sourceBirthtimeMs),
      size: number(META_KEYS.sourceSize),
      mtimeMs: number(META_KEYS.sourceMtimeMs),
      ctimeMs: number(META_KEYS.sourceCtimeMs),
    }
    : null;
  const minTimestamp = text(META_KEYS.minTimestamp);
  const maxTimestamp = text(META_KEYS.maxTimestamp);
  const generation = text(META_KEYS.generation);
  const indexedOffset = number(META_KEYS.indexedOffset);
  const invalidRows = number(META_KEYS.invalidRows);
  const oversizedRows = number(META_KEYS.oversizedRows);
  const anomaly = boundAnomaly(text(META_KEYS.anomalyThrough), generation, indexedOffset);
  return {
    schemaVersion: text(META_KEYS.schemaVersion),
    generation,
    revision,
    indexedOffset,
    // A generation that counted no invalid or oversized row has none, whichever build published it.
    anomalyThrough: anomaly === undefined && generation !== "" && invalidRows === 0 && oversizedRows === 0 ? null : anomaly,
    digest: text(META_KEYS.boundaryDigest),
    indexedRows: number(META_KEYS.indexedRows),
    invalidRows,
    oversizedRows,
    minTimestamp: minTimestamp === "" ? null : Number(minTimestamp),
    maxTimestamp: maxTimestamp === "" ? null : Number(maxTimestamp),
    validatedInvalidations: number(META_KEYS.validatedInvalidations),
    sourceInvalidations: number(META_KEYS.sourceInvalidations),
    fullIngestRevisionKey: text(META_KEYS.fullIngestRevisionKey),
    ingestOrder: publishedIngestOrder(generation, text(META_KEYS.ingestOrder)),
  };
}

/** `sourceInvalidations` is not written here: the observer that detects a destructive change owns its increment. */
export function writeMetaStatements(db: Database, meta: IndexMeta): void {
  setMeta(db, META_KEYS.schemaVersion, meta.schemaVersion);
  setMeta(db, META_KEYS.generation, meta.generation);
  setMeta(db, META_KEYS.sourcePath, meta.revision?.path ?? "");
  setMeta(db, META_KEYS.sourceDev, meta.revision?.dev ?? "");
  setMeta(db, META_KEYS.sourceIno, meta.revision?.ino ?? "");
  setMeta(db, META_KEYS.sourceBirthtimeMs, meta.revision?.birthtimeMs ?? 0);
  setMeta(db, META_KEYS.sourceSize, meta.revision?.size ?? 0);
  setMeta(db, META_KEYS.sourceMtimeMs, meta.revision?.mtimeMs ?? 0);
  setMeta(db, META_KEYS.sourceCtimeMs, meta.revision?.ctimeMs ?? 0);
  setMeta(db, META_KEYS.indexedOffset, meta.indexedOffset);
  setMeta(db, META_KEYS.boundaryDigest, meta.digest);
  setMeta(db, META_KEYS.indexedRows, meta.indexedRows);
  setMeta(db, META_KEYS.invalidRows, meta.invalidRows);
  setMeta(db, META_KEYS.oversizedRows, meta.oversizedRows);
  setMeta(db, META_KEYS.minTimestamp, meta.minTimestamp === null ? "" : meta.minTimestamp);
  setMeta(db, META_KEYS.maxTimestamp, meta.maxTimestamp === null ? "" : meta.maxTimestamp);
  setMeta(db, META_KEYS.validatedInvalidations, meta.validatedInvalidations);
  setMeta(db, META_KEYS.fullIngestRevisionKey, meta.fullIngestRevisionKey);
  setMeta(db, META_KEYS.ingestOrder, `${meta.generation}:${meta.ingestOrder.origin}:${meta.ingestOrder.ordinal}`);
  setMeta(db, META_KEYS.anomalyThrough, meta.anomalyThrough === undefined
    ? ""
    : `${meta.generation}:${meta.indexedOffset}:${meta.anomalyThrough ?? ""}`);
}

/** The stored anomaly offset, only while it is bound to this generation and offset; anything else is unknown. */
function boundAnomaly(stored: string, generation: string, indexedOffset: number): number | null | undefined {
  const prefix = `${generation}:${indexedOffset}:`;
  if (generation === "" || !stored.startsWith(prefix)) return undefined;
  const offset = stored.slice(prefix.length);
  if (offset === "") return null;
  const parsed = Number(offset);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Copy one bounded batch of a generation's rows at or after `archivedBytes` and below `below` into `target`,
 * each moved down by `archivedBytes`, starting after `after`. The caller holds the write lock. A batch ends at
 * the offset of the `limit`th row or attribution after `after`, whichever comes first, so one row's
 * attributions are never split; `last` is that offset, or null when nothing was left to copy.
 */
export function copySurvivingRowsBatch(
  db: Database,
  copy: { source: number; target: number; archivedBytes: number; below: number; after: number; limit: number },
): { rows: number; last: number | null } {
  const { source, target, archivedBytes, below, after, limit } = copy;
  const bound = (table: "usage_rows" | "usage_attributions", order: string): number | null => {
    const row = db.query<{ byteOffset: number }, [number, number, number, number]>(
      `SELECT byte_offset AS byteOffset FROM ${table} WHERE generation_id = ? AND byte_offset > ? AND byte_offset < ? ORDER BY ${order} LIMIT 1 OFFSET ?`,
    ).get(source, after, below, limit - 1);
    return row?.byteOffset ?? null;
  };
  const bounds = [bound("usage_rows", "byte_offset"), bound("usage_attributions", "byte_offset, provider, model")]
    .filter((offset): offset is number => offset !== null);
  const last = bounds.length > 0 ? Math.min(...bounds) : below - 1;
  if (last <= after) return { rows: 0, last: null };
  const rows = db.query(
    "INSERT INTO usage_rows (generation_id, byte_offset, timestamp, api_key_id, client, surface, admission_kind, client_address, unattributable)"
    + " SELECT ?, byte_offset - ?, timestamp, api_key_id, client, surface, admission_kind, client_address, unattributable"
    + " FROM usage_rows WHERE generation_id = ? AND byte_offset > ? AND byte_offset <= ?",
  ).run(target, archivedBytes, source, after, last).changes;
  db.query(
    "INSERT INTO usage_attributions (generation_id, byte_offset, provider, model)"
    + " SELECT ?, byte_offset - ?, provider, model FROM usage_attributions WHERE generation_id = ? AND byte_offset > ? AND byte_offset <= ?",
  ).run(target, archivedBytes, source, after, last);
  return { rows, last: bounds.length > 0 ? last : null };
}

/** How many of one generation's rows start before `offset`: one primary-key range count. */
export function generationRowsBelow(db: Database, generationId: number, offset: number): number {
  const counted = db.query<{ rows: number }, [number, number]>(
    "SELECT COUNT(*) AS rows FROM usage_rows WHERE generation_id = ? AND byte_offset < ?",
  ).get(generationId, offset);
  if (!counted) throw new Error("usage filter index row count returned no row");
  return counted.rows;
}

/** The earliest and latest finite row timestamps of one generation, as an ingest records them (NULL is not one). */
export function generationTimestampSpan(db: Database, generationId: number): { minTimestamp: number | null; maxTimestamp: number | null } {
  // One aggregate per subquery: SQLite answers a lone MIN or MAX with one index seek, but not both in one SELECT.
  const span = db.query<{ minTimestamp: number | null; maxTimestamp: number | null }, [number, number]>(
    "SELECT (SELECT MIN(timestamp) FROM usage_rows INDEXED BY idx_usage_rows_timestamp WHERE generation_id = ?1) AS minTimestamp,"
    + " (SELECT MAX(timestamp) FROM usage_rows INDEXED BY idx_usage_rows_timestamp WHERE generation_id = ?2) AS maxTimestamp",
  ).get(generationId, generationId);
  if (!span) throw new Error("usage filter index timestamp span returned no row");
  return span;
}

function emptyMeta(generation: string): IndexMeta {
  return {
    schemaVersion: USAGE_FILTER_INDEX_SCHEMA_STAMP,
    generation,
    revision: null,
    indexedOffset: 0,
    digest: "",
    indexedRows: 0,
    invalidRows: 0,
    oversizedRows: 0,
    minTimestamp: null,
    maxTimestamp: null,
    validatedInvalidations: 0,
    sourceInvalidations: 0,
    anomalyThrough: null,
    fullIngestRevisionKey: "",
    ingestOrder: { origin: generation, ordinal: 0 },
  };
}

export function tableNames(db: Database): string[] {
  const rows = db.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  ).all() as Array<{ name: string }>;
  return rows.map(row => row.name);
}

/**
 * `fresh` is an empty database, `ours` carries this projection's meta table, anything else is
 * foreign. Contention is not an answer: a lock held by another writer rethrows, so the caller
 * retries instead of classifying a projection it simply could not read yet as someone else's.
 */
export function classifyDatabase(db: Database): "fresh" | "ours" | "foreign" {
  let names: string[];
  try {
    names = tableNames(db);
  } catch (error) {
    if (isBusyError(error)) throw error;
    return "foreign";
  }
  if (names.length === 0) return "fresh";
  // Require a data table as well as the meta table: a foreign database that happens to use the
  // meta table's name is not this projection and must never have its tables dropped.
  const ours = names.includes(META_TABLE)
    && (names.includes("usage_rows") || names.includes("usage_attributions"));
  return ours ? "ours" : "foreign";
}

/** Whether an owned projection is stamped with exactly this build's schema version. */
export function hasCurrentStamp(db: Database): boolean {
  return metaText(db, META_KEYS.schemaVersion) === USAGE_FILTER_INDEX_SCHEMA_STAMP;
}

/** Register a generation and return its numeric key; the registry row is also its retirement record. */
export function allocateGeneration(db: Database, generation: string, createdAt: number): number {
  const row = db.query(
    "INSERT INTO usage_filter_index_generations (generation, created_at) VALUES (?, ?) RETURNING generation_id",
  ).get(generation, createdAt) as { generation_id: number } | null;
  if (!row) throw new Error("usage filter index generation could not be registered");
  return row.generation_id;
}

/** The numeric key a public generation token maps to in this file, or null when the registry lost it. */
export function generationIdOf(db: Database, generation: string): number | null {
  const row = db.query("SELECT generation_id AS generationId FROM usage_filter_index_generations WHERE generation = ?")
    .get(generation) as { generationId: number } | null;
  return row?.generationId ?? null;
}

/**
 * The key of the published generation, or null when it cannot serve a read: the registry has no
 * mapping for it, or it claims rows it no longer holds. Never serve either as a complete zero.
 */
export function publishedGenerationId(db: Database, meta: IndexMeta): number | null {
  const row = db.query(
    "SELECT g.generation_id AS generationId, EXISTS (SELECT 1 FROM usage_rows r WHERE r.generation_id = g.generation_id) AS hasRows"
    + " FROM usage_filter_index_generations g WHERE g.generation = ?",
  ).get(meta.generation) as { generationId: number; hasRows: number } | null;
  if (!row || (meta.indexedRows > 0 && row.hasRows === 0)) return null;
  return row.generationId;
}

/**
 * Create the tables, an empty published generation and its metadata. The caller holds the write
 * lock. `sequenceFloor` keeps the registry's AUTOINCREMENT counter above every id an earlier copy of
 * the registry handed out, so a writer still holding such an id never sees it reissued.
 */
function installSchema(db: Database, sequenceFloor = 0): void {
  db.exec(SCHEMA_DDL);
  if (sequenceFloor > 0) {
    db.query("INSERT INTO sqlite_sequence (name, seq) VALUES ('usage_filter_index_generations', ?)").run(sequenceFloor);
  }
  const generation = randomUUID();
  writeMetaStatements(db, emptyMeta(generation));
  allocateGeneration(db, generation, Date.now());
}

/**
 * Create the schema in one transaction, deciding under the write lock.
 *
 * Two processes can both see the empty file. Created table by table, the second could observe the
 * meta table without the data tables and classify a half-built projection as foreign, giving up
 * the index for that request. One transaction makes the schema appear whole, and re-reading the
 * table list under the lock adopts a schema another process finished first.
 */
function createSchema(db: Database): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const classification = classifyDatabase(db);
    if (classification === "foreign") throw new UsageFilterIndexForeignError();
    if (classification === "fresh") installSchema(db);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the close releases the lock */ }
    throw error;
  }
}

/**
 * Rows and attributions describe one ledger prefix: a missing table requires a full ledger rebuild,
 * not publishing an empty replacement beside the surviving rows. A new token fences out the old
 * publication. With the registry and leases intact, keep its rows for bounded reclamation; without
 * them we cannot identify every retired generation and distinguish it from a live staging writer.
 */
export function resetForFullIndexRebuild(db: Database, reason: "missing-table" | "corruption"): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const tables = reason === "missing-table" ? tableNames(db) : [];
    if (reason === "missing-table") {
      if (!hasCurrentStamp(db)) throw new UsageFilterIndexSchemaRefusedError();
      if (hasProjectionTables(tables)) { // A peer finished the rebuild before we acquired the lock.
        db.exec("COMMIT");
        return;
      }
    }
    let sequenceFloor = 0;
    if (!tables.includes("usage_filter_index_generations") || !tables.includes("usage_filter_index_writers")) {
      sequenceFloor = registrySequence(db);
      db.exec("DROP TABLE IF EXISTS usage_rows");
      db.exec("DROP TABLE IF EXISTS usage_attributions");
      db.exec("DROP TABLE IF EXISTS usage_filter_index_writers");
      db.exec("DROP TABLE IF EXISTS usage_filter_index_generations");
      db.exec(`DROP TABLE IF EXISTS ${META_TABLE}`);
    }
    installSchema(db, sequenceFloor);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the close below releases the lock */ }
    throw error;
  }
}

/** The highest id the registry ever issued, or 0 when the registry (or its counter) is not readable. */
function registrySequence(db: Database): number {
  try {
    const row = db.query("SELECT seq FROM sqlite_sequence WHERE name = 'usage_filter_index_generations'").get() as { seq: number } | null;
    return row?.seq ?? 0;
  } catch {
    return 0;
  }
}

function hasProjectionTables(tables: readonly string[]): boolean {
  return tables.includes("usage_rows") && tables.includes("usage_attributions")
    && tables.includes("usage_filter_index_writers") && tables.includes("usage_filter_index_generations");
}

export function schemaIsCurrent(db: Database): boolean {
  return hasCurrentStamp(db) && hasProjectionTables(tableNames(db));
}

export function ensureSchema(db: Database, classification: "fresh" | "ours"): void {
  if (classification === "fresh") {
    createSchema(db);
    // Another process may have created the schema first; verify it like any existing one.
  }
  if (schemaIsCurrent(db)) return;
  resetForFullIndexRebuild(db, "missing-table");
}
