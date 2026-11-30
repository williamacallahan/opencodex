/**
 * What `catalog.sqlite` must contain, and how it is read without trusting it: the table definitions,
 * a structural comparison against them, the `store` row, the sidecar and header rules, and the
 * rollback of a hot journal. The creation sequence and the binding live in `archive-catalog.ts`.
 */
import { Database } from "bun:sqlite";
import { closeSync, openSync } from "node:fs";
import { assertPrivateSqliteSidecars, UnsafeSqlitePathError } from "../lib/private-sqlite-path";
import {
  ArchiveRefusalError, assertOwnFile, assertRollbackJournalHeader, canonicalIdentities, identityOf, lstatOrAbsent, sameIdentity,
  type BindingIdentities, type BindingMarker, type FileIdentity,
} from "./archive-binding";

/** The tables the catalog holds. The expected structure is read back from these, so it has one owner. */
export const CATALOG_DDL: readonly string[] = [
  "CREATE TABLE store (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), store_id TEXT NOT NULL, schema_version INTEGER NOT NULL, identity TEXT NOT NULL) STRICT",
  "CREATE TABLE segments (id TEXT PRIMARY KEY, bytes INTEGER NOT NULL CHECK (bytes >= 0), state TEXT NOT NULL) STRICT",
  "CREATE TABLE totals (segment_id TEXT PRIMARY KEY REFERENCES segments (id), bytes INTEGER NOT NULL CHECK (bytes >= 0)) STRICT",
  "CREATE TABLE trim_operation (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL, phase TEXT NOT NULL) STRICT",
  "CREATE TABLE pending_deletion (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), segment_id TEXT NOT NULL) STRICT",
];

/**
 * The catalog's structure as SQLite reports it, compared by value rather than by CREATE text: every
 * object in `sqlite_master` (type, name, owning table; exact strings, no pattern matching, so an
 * object named `sqlite` plus any character is seen), and for each table its strictness and every
 * column `table_xinfo` lists, which includes generated and hidden columns.
 */
function describeStructure(db: Database): string {
  const inventory = db.query<{ type: string; name: string; tbl_name: string }, []>(
    "SELECT type, name, tbl_name FROM sqlite_master ORDER BY type, name, tbl_name",
  ).all();
  const tables = inventory.filter(object => object.type === "table").map(object => ({
    name: object.name,
    strict: db.query<{ strict: number }, [string]>("SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = ?").all(object.name),
    columns: db.query<Record<string, string | number | null>, [string]>("SELECT * FROM pragma_table_xinfo(?) ORDER BY cid").all(object.name),
  }));
  return JSON.stringify({ inventory, tables });
}

const expectedStructure = (() => {
  const db = new Database(":memory:");
  try {
    for (const statement of CATALOG_DDL) db.exec(statement);
    return describeStructure(db);
  } finally { db.close(); }
})();

export const structureMatches = (db: Database): boolean => describeStructure(db) === expectedStructure;

/** SQLite's answer when a read-only connection meets a journal that must be rolled back first. */
export function isHotJournalError(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "SQLITE_READONLY_ROLLBACK";
}

/** Whether the row the catalog holds names this store, this schema and these identities. */
export function assertStoreRow(db: Database, storeId: string, schemaVersion: number, identities: BindingIdentities): void {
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

/** Create the empty catalog file; O_EXCL fails on any entry at the name, a link included. */
export function createCatalogFile(catalogPath: string): void {
  closeSync(openSync(catalogPath, "wx", 0o600));
}

/**
 * Whether the catalog holds no tables yet ("empty": zero bytes or a database with no objects, which an
 * interrupted creation initializes in place) or the complete matching catalog. While `creating`, a file
 * that cannot be read as either, other than for the hot journal, is an interrupted creation; once
 * `bound` it is invalid. A hot journal is `rollback-required` in both.
 */
export function readCatalogContent(catalogPath: string, marker: BindingMarker, phase: "creating" | "bound"): "empty" | "complete" {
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
    assertRollbackJournalHeader(catalogPath);
  } catch (error) {
    // A transaction that spilled before a crash can leave page 1 unwritten; the rollback restores it and the
    // inspection that follows the rollback judges the header again.
    if (error instanceof ArchiveRefusalError && error.reason === "binding-invalid" && lstatOrAbsent(`${catalogPath}-journal`)) {
      throw new ArchiveRefusalError("rollback-required");
    }
    throw error;
  }
  let db: Database | undefined;
  try {
    db = new Database(catalogPath, { readonly: true });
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
    throw unreadable();
  } finally {
    db?.close();
  }
}

/** Write the tables and the `store` row into the empty file the marker records. */
export function writeCatalogSchema(db: Database, marker: BindingMarker): void {
  db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL");
  if (db.query<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_master").get()!.n !== 0) throw new ArchiveRefusalError("binding-invalid");
  db.exec("BEGIN");
  for (const statement of CATALOG_DDL) db.exec(statement);
  db.query("INSERT INTO store (singleton, store_id, schema_version, identity) VALUES (1, ?, ?, ?)")
    .run(marker.storeId, marker.schemaVersion, canonicalIdentities(marker.identities));
  db.exec("COMMIT");
}

/**
 * Open the catalog read-write so SQLite rolls its own hot journal back, then close it. The file must be
 * the recorded one and the only sidecars a private rollback journal; the caller verifies everything
 * again afterwards.
 */
export function rollBackHotJournal(catalogPath: string, recorded: FileIdentity): void {
  assertCatalogSidecars(catalogPath);
  const before = lstatOrAbsent(catalogPath);
  if (!before) throw new ArchiveRefusalError("store-missing");
  assertOwnFile(before);
  if (!sameIdentity(recorded, identityOf(before))) throw new ArchiveRefusalError("store-replaced");
  let db: Database | undefined;
  try {
    db = new Database(catalogPath, { readwrite: true });
    db.query("SELECT count(*) AS n FROM sqlite_master").get();
  } catch {
    throw new ArchiveRefusalError("binding-invalid");
  } finally {
    db?.close();
  }
  const after = lstatOrAbsent(catalogPath);
  if (!after || !sameIdentity(recorded, identityOf(after))) throw new ArchiveRefusalError("store-replaced");
}
