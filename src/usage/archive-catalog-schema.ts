/**
 * What `catalog.sqlite` must contain, and how it is read without trusting it: the table definitions,
 * a structural comparison against them, the `store` row, the sidecar and header rules, and the
 * rollback of a hot journal. The creation sequence and the binding live in `archive-catalog.ts`.
 */
import { Database } from "bun:sqlite";
import { closeSync, fstatSync, openSync, rmSync } from "node:fs";
import { assertPrivateSqliteSidecars, UnsafeSqlitePathError } from "../lib/private-sqlite-path";
import {
  ArchiveRefusalError, assertOwnFile, assertRollbackJournalHeader, canonicalIdentities, hasWalHeader, identityOf, lstatOrAbsent, sameIdentity,
  type BindingIdentities, type BindingMarker, type FileIdentity,
} from "./archive-binding";
import { servingThreadLease, type LeaseAuthority } from "./archive-lease";

/**
 * The tables the catalog holds. The expected structure is read back from these, so it has one owner.
 * `live` is the current ledger identity and its epoch. `segments` holds only published prefixes, one
 * per finished trim. `trim_operation` is the singleton state machine of the latest trim, and
 * `trim_object` keeps every object id any trim ever reserved, so an id is never reused, and
 * `trim_receipt` keeps one immutable publication receipt per published operation, holding everything the publication returns, so it does not depend on a visible segment row. `totals` holds a segment's totals object, and `pending_deletion` the one retired segment whose objects are not yet removed.
 */
export const CATALOG_DDL: readonly string[] = [
  "CREATE TABLE store (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), store_id TEXT NOT NULL, schema_version INTEGER NOT NULL, identity TEXT NOT NULL) STRICT",
  // The interval from the oldest first row to the newest last row of every segment ever retired; it only widens, and a legacy copy inside it stays withheld. Both ends are NULL until the first retirement.
  "CREATE TABLE live (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), epoch INTEGER NOT NULL CHECK (epoch >= 0), identity TEXT, trimmed_prefix_bytes INTEGER NOT NULL DEFAULT 0 CHECK (trimmed_prefix_bytes >= 0), retired_from_ms INTEGER, retired_through_ms INTEGER, CHECK ((retired_from_ms IS NULL) = (retired_through_ms IS NULL)), CHECK (retired_from_ms IS NULL OR (retired_from_ms >= 0 AND retired_from_ms <= retired_through_ms))) STRICT",
  "CREATE TABLE segments (id TEXT PRIMARY KEY, bytes INTEGER NOT NULL CHECK (bytes >= 0), sha256 TEXT NOT NULL, ino TEXT NOT NULL, birth_ns TEXT NOT NULL, first_row_ms INTEGER, last_row_ms INTEGER, op_id TEXT NOT NULL UNIQUE, epoch INTEGER NOT NULL UNIQUE CHECK (epoch >= 1), expires_after_ms INTEGER, CHECK ((first_row_ms IS NULL) = (last_row_ms IS NULL))) STRICT",
  // The seek of the next expiry; a NULL key (age not provable) is never indexed.
  "CREATE INDEX segments_expiry ON segments (expires_after_ms, id) WHERE expires_after_ms IS NOT NULL",
  // One catalog-owned totals object per segment: `reserved` (name only), `created` (the file's identity, recorded before its first byte), `attached` (complete: length and revision).
  "CREATE TABLE totals (segment_id TEXT PRIMARY KEY REFERENCES segments (id), phase TEXT NOT NULL CHECK (phase IN ('reserved', 'created', 'attached')), ino TEXT, birth_ns TEXT, bytes INTEGER, revision TEXT, CHECK ((phase = 'reserved' AND ino IS NULL AND birth_ns IS NULL AND bytes IS NULL AND revision IS NULL) OR (phase = 'created' AND ino IS NOT NULL AND birth_ns IS NOT NULL AND bytes IS NULL AND revision IS NULL) OR (phase = 'attached' AND ino IS NOT NULL AND birth_ns IS NOT NULL AND bytes >= 0 AND revision IS NOT NULL))) STRICT",
  "CREATE TABLE trim_operation (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), op_id TEXT NOT NULL, phase TEXT NOT NULL CHECK (phase IN ('PREPARING', 'PREFIX_SEALED', 'CUTOVER_READY', 'PUBLISHED', 'ABORTED')), plan TEXT NOT NULL, sealed TEXT, ready TEXT, abort_reason TEXT, cleanup_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_confirmed IN (0, 1))) STRICT",
  "CREATE TABLE trim_receipt (op_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL UNIQUE CHECK (epoch >= 1), successor TEXT NOT NULL, segment TEXT NOT NULL, trimmed_prefix_bytes INTEGER NOT NULL CHECK (trimmed_prefix_bytes >= 0), source_bytes INTEGER NOT NULL, archived_bytes INTEGER NOT NULL CHECK (archived_bytes > 0), successor_bytes INTEGER NOT NULL CHECK (successor_bytes >= 0), CHECK (source_bytes = archived_bytes + successor_bytes)) STRICT",
  "CREATE TABLE trim_object (object_id TEXT PRIMARY KEY, op_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('prefix', 'successor')), ino TEXT, birth_ns TEXT, CHECK ((ino IS NULL) = (birth_ns IS NULL))) STRICT",
  // The one retired segment whose files are not yet confirmed gone: a self-contained copy of its raw and totals records, with no foreign key to visible membership.
  "CREATE TABLE pending_deletion (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), segment_id TEXT NOT NULL, raw TEXT NOT NULL, totals TEXT) STRICT",
];

/**
 * The catalog's structure as SQLite reports it: every object in `sqlite_master` (type, name, owning
 * table; exact strings, no pattern matching, so an object named `sqlite` plus any character is seen)
 * with its SQL text under whitespace normalization, and for each table its strictness, every column
 * `table_xinfo` lists (generated and hidden included) and its foreign keys. The SQL text is what shows
 * a dropped CHECK, which no column listing carries.
 */
function describeStructure(db: Database): string {
  const inventory = db.query<{ type: string; name: string; tbl_name: string; sql: string | null }, []>(
    "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name, tbl_name",
  ).all().map(object => ({ ...object, sql: object.sql === null ? null : object.sql.replace(/\s+/g, " ").trim() }));
  const tables = inventory.filter(object => object.type === "table").map(object => ({
    name: object.name,
    strict: db.query<{ strict: number }, [string]>("SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = ?").all(object.name),
    columns: db.query<Record<string, string | number | null>, [string]>("SELECT * FROM pragma_table_xinfo(?) ORDER BY cid").all(object.name),
    foreignKeys: db.query<Record<string, string | number | null>, [string]>("SELECT * FROM pragma_foreign_key_list(?) ORDER BY id, seq").all(object.name),
  }));
  return JSON.stringify({ inventory, tables });
}

let expectedStructure: string | undefined;

/** Built on first use, so loading this module opens no database. */
function expected(): string {
  if (expectedStructure === undefined) {
    const db = new Database(":memory:");
    try {
      for (const statement of CATALOG_DDL) db.run(statement);
      expectedStructure = describeStructure(db);
    } finally { db.close(); }
  }
  return expectedStructure;
}

export const structureMatches = (db: Database): boolean => describeStructure(db) === expected();

/** SQLITE_BUSY: another connection holds a lock; the same call can succeed later. */
export function isBusyError(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "SQLITE_BUSY";
}

/** SQLite's answer when a read-only connection meets a journal that must be rolled back first. */
export function isHotJournalError(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "SQLITE_READONLY_ROLLBACK";
}

/** Whether the row the catalog holds names this store, this schema and these identities. */
export function assertStoreRow(db: Database, storeId: string, schemaVersion: number, identities: BindingIdentities): void {
  // The header check reads the file raw; this asks SQLite, and a write-ahead-log catalog is refused either way.
  if (db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode.toLowerCase() === "wal") throw new ArchiveRefusalError("binding-invalid");
  const rows = db.query<{ store_id: string; schema_version: number; identity: string }, []>("SELECT store_id, schema_version, identity FROM store").all();
  const row = rows[0];
  if (rows.length !== 1 || !row || row.store_id !== storeId || row.schema_version !== schemaVersion || row.identity !== canonicalIdentities(identities)) {
    throw new ArchiveRefusalError("binding-invalid");
  }
}

/** The catalog's sidecars: a private rollback journal may stay; WAL files mean a mode this store never uses. */
export function assertCatalogSidecars(catalogPath: string): void {
  try {
    assertPrivateSqliteSidecars(catalogPath);
  } catch (error) {
    if (error instanceof UnsafeSqlitePathError) throw new ArchiveRefusalError("unsafe-path");
    throw error;
  }
  for (const suffix of ["-wal", "-shm"]) if (lstatOrAbsent(`${catalogPath}${suffix}`)) throw new ArchiveRefusalError("unsafe-path");
}

/**
 * Create the empty catalog file; O_EXCL fails on any entry at the name, a link included. The identity
 * returned is the created file's own, read from the descriptor that created it before it is closed.
 */
export function createCatalogFile(catalogPath: string): FileIdentity {
  const fd = openSync(catalogPath, "wx", 0o600);
  try {
    return identityOf(fstatSync(fd, { bigint: true }));
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether the catalog holds no tables yet ("empty": zero bytes or a database with no objects, which an
 * interrupted creation initializes in place) or the complete matching catalog. While `creating`, a file
 * that cannot be read as either, other than for the hot journal, is an interrupted creation; once
 * `bound` it is invalid. A hot journal is `rollback-required` in both.
 */
export function readCatalogContent(catalogPath: string, marker: BindingMarker, phase: "creating" | "bound", serving = false): "empty" | "complete" {
  const stat = lstatOrAbsent(catalogPath);
  if (!stat) throw new ArchiveRefusalError("store-missing");
  assertOwnFile(stat);
  const unreadable = (): ArchiveRefusalError => phase === "creating"
    ? new ArchiveRefusalError("creation-interrupted", "catalog-initialized")
    : new ArchiveRefusalError("binding-invalid");
  if (stat.size === 0n) {
    if (phase === "bound") throw unreadable();
    return "empty";
  }
  if (stat.size < 100n) throw unreadable();
  try {
    // The serving thread never opens and closes a raw descriptor on the catalog: POSIX drops all of a process's locks on a file when any descriptor closes. SQLite's journal mode check below stands in.
    if (!serving) assertRollbackJournalHeader(catalogPath);
  } catch (error) {
    // A transaction that spilled before a crash can leave page 1 unwritten; the rollback restores it and the
    // inspection that follows the rollback judges the header again.
    // An empty journal rolls nothing back, so the header refusal stands.
    // A write-ahead-log header is never handed to a rollback, whatever sits beside it.
    const journal = lstatOrAbsent(`${catalogPath}-journal`);
    if (error instanceof ArchiveRefusalError && error.reason === "binding-invalid" && journal && journal.size > 0n && !hasWalHeader(catalogPath)) {
      throw new ArchiveRefusalError("rollback-required");
    }
    throw error;
  }
  let db: Database | undefined;
  let refusedWal = false;
  try {
    db = new Database(catalogPath, { readonly: true });
    if (serving && db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode.toLowerCase() === "wal") {
      refusedWal = true;
      throw new ArchiveRefusalError("binding-invalid");
    }
    if (db.query<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_master").get()!.n === 0) {
      if (phase === "bound") throw unreadable();
      return "empty";
    }
    if (!structureMatches(db)) throw new ArchiveRefusalError("binding-invalid");
    assertStoreRow(db, marker.storeId, marker.schemaVersion, marker.identities);
    return "complete";
  } catch (error) {
    if (error instanceof ArchiveRefusalError) throw error;
    if (isHotJournalError(error)) throw new ArchiveRefusalError("rollback-required");
    if (isBusyError(error)) throw new ArchiveRefusalError("catalog-busy");
    throw unreadable();
  } finally {
    db?.close();
    // Bun's bundled SQLite on Linux creates `-wal` and `-shm` when a read-only connection reads a write-ahead-log header. Neither existed when
    // the inspection began (`assertCatalogSidecars`), so both are this read's own; an inspection writes nothing that outlives it.
    if (refusedWal) for (const suffix of ["-wal", "-shm"]) rmSync(`${catalogPath}${suffix}`, { force: true });
  }
}

/** Write the tables and the `store` row into the empty file the marker records. */
export function writeCatalogSchema(db: Database, marker: BindingMarker): void {
  db.run("PRAGMA journal_mode = DELETE; PRAGMA synchronous = EXTRA");
  if (db.query<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_master").get()!.n !== 0) throw new ArchiveRefusalError("binding-invalid");
  db.run("BEGIN");
  for (const statement of CATALOG_DDL) db.run(statement);
  db.query("INSERT INTO store (singleton, store_id, schema_version, identity) VALUES (1, ?, ?, ?)")
    .run(marker.storeId, marker.schemaVersion, canonicalIdentities(marker.identities));
  const live = marker.identities.live;
  db.query("INSERT INTO live (singleton, epoch, identity) VALUES (1, 0, ?)")
    .run(live ? JSON.stringify({ ino: live.ino, birthNs: live.birthNs, mount: marker.identities.home.mount }) : null);
  db.run("COMMIT");
}

/** What a rollback needs from a verified binding: the home, the catalog path, and the catalog identity the marker records. */
export interface HotJournalTarget {
  readonly home: string;
  readonly catalogPath: string;
  readonly identities: { readonly catalog: FileIdentity | null };
}

/**
 * Open the catalog read-write so SQLite rolls its own hot journal back, then close it. This asks the
 * lease authority itself (the serving thread's unless one is passed), and the path and recorded identity come from one verified binding, never from
 * separate arguments. The catalog and its journal must each be a regular file owned by this user with one
 * link and no group or other permission bits, checked before anything is written; the caller verifies
 * everything again afterwards. A rollback SQLite cannot complete is `rollback-failed`.
 */
export function rollBackHotJournal(binding: HotJournalTarget, lease?: LeaseAuthority): void {
  const { home, catalogPath } = binding;
  const recorded = binding.identities.catalog;
  // The authority the caller was given: a worker thread cannot ask the lease module, which lives in the serving thread's realm.
  const authority = lease ?? servingThreadLease(home);
  if (!authority.held() || authority.home !== home) throw new ArchiveRefusalError("not-owner");
  if (!recorded) throw new ArchiveRefusalError("binding-invalid");
  assertCatalogSidecars(catalogPath);
  const journal = lstatOrAbsent(`${catalogPath}-journal`);
  if (journal) assertOwnFile(journal);
  const before = lstatOrAbsent(catalogPath);
  if (!before) throw new ArchiveRefusalError("store-missing");
  assertOwnFile(before);
  if (!sameIdentity(recorded, identityOf(before))) throw new ArchiveRefusalError("store-replaced");
  let db: Database | undefined;
  try {
    // The open below is what performs the rollback, so the authority is asked once more right before it.
    if (!authority.held()) throw new ArchiveRefusalError("not-owner");
    db = new Database(catalogPath, { readwrite: true });
    db.query("SELECT count(*) AS n FROM sqlite_master").get();
  } catch (error) {
    if (error instanceof ArchiveRefusalError) throw error;
    throw new ArchiveRefusalError(isBusyError(error) ? "catalog-busy" : "rollback-failed");
  } finally {
    db?.close();
  }
  const after = lstatOrAbsent(catalogPath);
  if (!after || !sameIdentity(recorded, identityOf(after))) throw new ArchiveRefusalError("store-replaced");
}

/**
 * The entry names the store directory may hold: published segments and the live operation's prefix
 * (`segment-<uuid>.jsonl` or `segment-<uuid>.jsonl.gz`), and every totals object a reservation or attachment authorizes (`totals-<uuid>.json`).
 */
export function accountedObjectNames(catalogPath: string): ReadonlySet<string> {
  let db: Database | undefined;
  try {
    db = new Database(catalogPath, { readonly: true });
    // Published prefixes, and the prefix of an operation whose objects may still exist: unresolved, or aborted and not yet cleaned up.
    return new Set(db.query<{ name: string }, []>(
      `SELECT 'segment-' || id || '.jsonl' AS name FROM segments UNION
       SELECT 'segment-' || id || '.jsonl.gz' AS name FROM segments UNION
       SELECT 'segment-' || t.object_id || '.jsonl' AS name FROM trim_object t JOIN trim_operation o ON o.op_id = t.op_id
       WHERE t.role = 'prefix' AND (o.phase IN ('PREPARING', 'PREFIX_SEALED', 'CUTOVER_READY') OR (o.phase = 'ABORTED' AND o.cleanup_confirmed = 0)) UNION
       SELECT 'segment-' || t.object_id || '.jsonl.gz' AS name FROM trim_object t JOIN trim_operation o ON o.op_id = t.op_id
       WHERE t.role = 'prefix' AND (o.phase IN ('PREPARING', 'PREFIX_SEALED', 'CUTOVER_READY') OR (o.phase = 'ABORTED' AND o.cleanup_confirmed = 0)) UNION
       SELECT 'totals-' || segment_id || '.json' AS name FROM totals UNION
       SELECT 'segment-' || segment_id || '.jsonl' AS name FROM pending_deletion UNION
       SELECT 'segment-' || segment_id || '.jsonl.gz' AS name FROM pending_deletion UNION
       SELECT 'totals-' || segment_id || '.json' AS name FROM pending_deletion WHERE totals IS NOT NULL`,
    ).all().map(row => row.name));
  } catch (error) {
    if (isHotJournalError(error)) throw new ArchiveRefusalError("rollback-required");
    if (isBusyError(error)) throw new ArchiveRefusalError("catalog-busy");
    throw new ArchiveRefusalError("binding-invalid");
  } finally {
    db?.close();
  }
}
