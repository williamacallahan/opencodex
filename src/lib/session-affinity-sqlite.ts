/**
 * Shared incremental SQLite WAL persistence primitive for session-affinity stores
 * (Antigravity and Anthropic pools). Matches `codex-affinity.sqlite`'s private-file,
 * sidecar, ownership-manifest, and WAL durability contracts while migrating legacy
 * whole-file JSON snapshots once on first load.
 */
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { initializeConfigOwnership, recordOwnedConfigPath } from "./config-ownership";
import { sameFileIdentity, type FileIdentity } from "./file-identity";
import {
  SQLITE_SIDECAR_SUFFIXES,
  UnsafeSqlitePathError,
  assertPrivateSqliteEntryOrMissing,
  assertPrivateSqliteSidecars,
  preparePrivateSqliteDatabase,
} from "./private-sqlite-path";
import { recordStorageWrite } from "./runtime-telemetry-store";
import {
  SessionAffinityWorkerStorageError,
  checkpointSessionAffinityViaWorker,
  closeSessionAffinityViaWorker,
  commitSessionAffinityViaWorker,
  isSessionAffinityWorkerUnavailable,
} from "./session-affinity-worker-client";
import { assertNotRealHomeUnderTest } from "./test-home-guard";
import { hardenSecretPath } from "./windows-secret-acl";

const MAX_DB_BYTES = 8 * 1024 * 1024;
const SQLITE_SCHEMA_VERSION = 1;
const MIGRATED_META_KEY = "migrated_json";

export interface PersistedSessionAffinityRow {
  readonly sessionDigest: string;
  readonly accountId: string;
  readonly loginFence: string;
  readonly lastUsedAt: number;
}

export interface SessionAffinityDelta {
  readonly clearAll: boolean;
  readonly upserts: readonly PersistedSessionAffinityRow[];
  readonly deletes: readonly string[];
}

export type LegacyAffinityLoadResult =
  | { readonly status: "missing" }
  | { readonly status: "invalid" }
  | { readonly status: "ok"; readonly rows: readonly PersistedSessionAffinityRow[] };

export interface SessionAffinityLoadResult {
  readonly rows: readonly PersistedSessionAffinityRow[];
  readonly migratedFromJson: boolean;
  readonly legacyInvalid: boolean;
  readonly migrationPersistFailed: boolean;
}

/** Shared per-scope incremental delta buffer with full-sync fallback on commit failure. */
export class SessionAffinityDeltaBuffer {
  private readonly upserts = new Map<string, PersistedSessionAffinityRow>();
  private readonly deletes = new Set<string>();
  private fullSync = false;

  queueUpsert(row: PersistedSessionAffinityRow): void {
    this.deletes.delete(row.sessionDigest);
    this.upserts.set(row.sessionDigest, row);
  }

  queueDelete(sessionDigest: string): void {
    this.upserts.delete(sessionDigest);
    this.deletes.add(sessionDigest);
  }

  markClearAll(): void {
    this.upserts.clear();
    this.deletes.clear();
    this.fullSync = true;
  }

  take(liveRows: () => PersistedSessionAffinityRow[]): SessionAffinityDelta {
    const delta: SessionAffinityDelta = this.fullSync
      ? { clearAll: true, upserts: liveRows(), deletes: [] }
      : { clearAll: false, upserts: [...this.upserts.values()], deletes: [...this.deletes] };
    this.fullSync = false;
    this.upserts.clear();
    this.deletes.clear();
    return delta;
  }

  reset(): void {
    this.fullSync = false;
    this.upserts.clear();
    this.deletes.clear();
  }
}

function checkPrivateRegularFile(path: string): FileIdentity & { readonly size: bigint } {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isFile()
    || stat.isSymbolicLink()
    || stat.nlink !== 1n
    || (process.platform !== "win32" && stat.uid !== BigInt(process.getuid!()))
  ) {
    throw new UnsafeSqlitePathError();
  }
  if (stat.size > BigInt(MAX_DB_BYTES)) throw new Error("oversized");
  return stat;
}

function limitDatabaseSize(db: Database): void {
  const pageSize = db.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size ?? 4096;
  db.exec(`PRAGMA max_page_count = ${Math.floor(MAX_DB_BYTES / pageSize)}`);
}

function validateSchema(db: Database): void {
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
  if (version !== SQLITE_SCHEMA_VERSION) throw new Error("version");
  const tables = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map(row => row.name);
  if (tables.join(",") !== "entries,meta") throw new Error("shape");
  const expected: Record<string, string> = {
    meta: "name:TEXT:1,value:TEXT:0",
    entries: "session_digest:TEXT:1,account_id:TEXT:0,login_fence:TEXT:0,last_used_at:INTEGER:0",
  };
  for (const [table, columns] of Object.entries(expected)) {
    const actual = db.query<{ name: string; type: string; pk: number }, []>(`PRAGMA table_info(${table})`).all();
    if (actual.map(c => `${c.name}:${c.type}:${c.pk}`).join(",") !== columns) throw new Error("shape");
  }
}

const UPSERT_ENTRY_SQL =
  "INSERT INTO entries(session_digest, account_id, login_fence, last_used_at) VALUES (?, ?, ?, ?) "
  + "ON CONFLICT(session_digest) DO UPDATE SET account_id=excluded.account_id, "
  + "login_fence=excluded.login_fence, last_used_at=excluded.last_used_at";
const INSERT_IGNORE_ENTRY_SQL =
  "INSERT OR IGNORE INTO entries(session_digest, account_id, login_fence, last_used_at) VALUES (?, ?, ?, ?)";
const DELETE_ENTRY_SQL = "DELETE FROM entries WHERE session_digest = ?";
const MARK_MIGRATED_SQL = "INSERT OR REPLACE INTO meta(name, value) VALUES (?, ?)";

export class SessionAffinitySqliteHandle {
  private db: Database | undefined;
  private file: FileIdentity | undefined;
  private preparedForWrite = false;
  private legacyJsonPath: string | undefined;
  private migrated = false;
  private upsertStmt: ReturnType<Database["query"]> | undefined;
  private deleteStmt: ReturnType<Database["query"]> | undefined;
  private usedWorker = false;
  private readonly recordTelemetry: boolean;

  constructor(
    private readonly dbPath: string,
    private readonly home: string,
    options?: { recordTelemetry?: boolean },
  ) {
    this.recordTelemetry = options?.recordTelemetry ?? true;
  }

  setLegacyJsonPath(path: string | undefined): void {
    this.legacyJsonPath = path;
  }

  getFileIdentity(): FileIdentity | undefined {
    return this.file;
  }

  isMigrated(): boolean {
    return this.migrated;
  }

  markMigratedIfIdentityMatches(expected: FileIdentity): void {
    this.migrated = false;
    this.expectedMigratedIdentity = expected;
  }

  private expectedMigratedIdentity: FileIdentity | undefined;

  private assertOpenFileUnchanged(): void {
    assertPrivateSqliteSidecars(this.dbPath);
    if (!assertPrivateSqliteEntryOrMissing(this.dbPath)) throw new Error("missing");
    const current = checkPrivateRegularFile(this.dbPath);
    if (!this.file || !sameFileIdentity(current, this.file)) throw new Error("replaced");
  }

  private preparePathForWrite(): FileIdentity {
    assertNotRealHomeUnderTest(this.home);
    mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    for (const suffix of ["", ...SQLITE_SIDECAR_SUFFIXES]) {
      if (!recordOwnedConfigPath(this.home, this.dbPath + suffix) && initializeConfigOwnership(this.home)) {
        throw new Error("ownership");
      }
    }
    preparePrivateSqliteDatabase(this.dbPath);
    const before = checkPrivateRegularFile(this.dbPath);
    if (process.platform !== "win32") chmodSync(this.dbPath, 0o600);
    if (!hardenSecretPath(this.dbPath, { required: true }).ok) throw new Error("acl");
    assertPrivateSqliteSidecars(this.dbPath);
    const after = checkPrivateRegularFile(this.dbPath);
    if (!sameFileIdentity(before, after)) throw new Error("replaced");
    return after;
  }

  private openDatabase(create: boolean): Database {
    if (this.db) {
      if (create && !this.preparedForWrite) {
        this.close(false);
      } else {
        try {
          this.assertOpenFileUnchanged();
          return this.db;
        } catch (error) {
          this.close(false);
          if (!create || error instanceof UnsafeSqlitePathError) throw error;
        }
      }
    }
    let db: Database | undefined;
    let inTx = false;
    try {
      const before = create
        ? this.preparePathForWrite()
        : (() => {
          assertPrivateSqliteSidecars(this.dbPath);
          if (!assertPrivateSqliteEntryOrMissing(this.dbPath)) throw new Error("missing");
          return checkPrivateRegularFile(this.dbPath);
        })();
      db = new Database(this.dbPath);
      db.exec(
        "PRAGMA busy_timeout = 0; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; "
        + "PRAGMA wal_autocheckpoint = 1000; PRAGMA temp_store = MEMORY; PRAGMA secure_delete = ON;",
      );
      if (create) {
        db.exec("BEGIN IMMEDIATE");
        inTx = true;
        const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
        const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all();
        if (version === 0 && tables.length === 0) {
          db.exec(
            "CREATE TABLE meta(name TEXT PRIMARY KEY, value TEXT NOT NULL); "
            + "CREATE TABLE entries(session_digest TEXT PRIMARY KEY, account_id TEXT NOT NULL, "
            + "login_fence TEXT NOT NULL, last_used_at INTEGER NOT NULL); "
            + "CREATE INDEX idx_entries_last_used_at ON entries(last_used_at); "
            + `PRAGMA user_version = ${SQLITE_SCHEMA_VERSION};`,
          );
        } else {
          validateSchema(db);
        }
        limitDatabaseSize(db);
        db.exec("COMMIT");
        inTx = false;
      } else {
        validateSchema(db);
        limitDatabaseSize(db);
      }
      const after = checkPrivateRegularFile(this.dbPath);
      if (!sameFileIdentity(before, after)) throw new Error("replaced");
      this.db = db;
      this.file = after;
      this.preparedForWrite = create;
      if (this.expectedMigratedIdentity && sameFileIdentity(after, this.expectedMigratedIdentity)) {
        this.migrated = true;
      }
      return db;
    } catch (error) {
      if (inTx) { try { db?.exec("ROLLBACK"); } catch { /* rollback best-effort */ } }
      try { db?.close(); } catch { /* close best-effort */ }
      throw error;
    }
  }

  private readAllRows(db: Database): PersistedSessionAffinityRow[] {
    return db
      .query<{ session_digest: string; account_id: string; login_fence: string; last_used_at: number }, []>(
        "SELECT session_digest, account_id, login_fence, last_used_at FROM entries ORDER BY last_used_at ASC",
      )
      .all()
      .map(row => ({
        sessionDigest: row.session_digest,
        accountId: row.account_id,
        loginFence: row.login_fence,
        lastUsedAt: row.last_used_at,
      }));
  }

  loadOrMigrate(options: {
    legacyJsonPath?: string;
    readLegacyJson?: () => LegacyAffinityLoadResult;
  }): SessionAffinityLoadResult {
    if (options.legacyJsonPath) this.legacyJsonPath = options.legacyJsonPath;
    assertPrivateSqliteSidecars(this.dbPath);
    const dbExists = assertPrivateSqliteEntryOrMissing(this.dbPath);
    const dbSize = dbExists ? lstatSync(this.dbPath, { bigint: true }).size : 0n;
    if (dbExists && dbSize > 0n) {
      const db = this.openDatabase(false);
      const migrated = db
        .query<{ value: string }, [string]>("SELECT value FROM meta WHERE name = ?")
        .get(MIGRATED_META_KEY)?.value === "1";
      if (!migrated && options.legacyJsonPath && options.readLegacyJson && existsSync(options.legacyJsonPath)) {
        const legacy = options.readLegacyJson();
        if (legacy.status === "invalid") {
          return { rows: this.readAllRows(db), migratedFromJson: false, legacyInvalid: true, migrationPersistFailed: false };
        }
        if (legacy.status === "ok") {
          const startedAt = performance.now();
          let inTx = false;
          try {
            const writeDb = this.openDatabase(true);
            this.assertOpenFileUnchanged();
            const insertIgnore = writeDb.query(INSERT_IGNORE_ENTRY_SQL);
            writeDb.exec("BEGIN IMMEDIATE");
            inTx = true;
            for (const row of legacy.rows) {
              insertIgnore.run(row.sessionDigest, row.accountId, row.loginFence, row.lastUsedAt);
            }
            writeDb.query(MARK_MIGRATED_SQL).run(MIGRATED_META_KEY, "1");
            writeDb.exec("COMMIT");
            inTx = false;
            this.migrated = true;
            if (this.recordTelemetry) recordStorageWrite("affinity", performance.now() - startedAt, false);
            return { rows: this.readAllRows(writeDb), migratedFromJson: true, legacyInvalid: false, migrationPersistFailed: false };
          } catch {
            if (inTx) { try { this.db?.exec("ROLLBACK"); } catch { /* best-effort */ } }
            if (this.recordTelemetry) recordStorageWrite("affinity", performance.now() - startedAt, true);
            return { rows: this.db ? this.readAllRows(this.db) : legacy.rows, migratedFromJson: false, legacyInvalid: false, migrationPersistFailed: true };
          }
        }
      }
      if (migrated) this.migrated = true;
      return { rows: this.readAllRows(db), migratedFromJson: false, legacyInvalid: false, migrationPersistFailed: false };
    }

    if (!options.legacyJsonPath || !options.readLegacyJson) {
      return { rows: [], migratedFromJson: false, legacyInvalid: false, migrationPersistFailed: false };
    }
    const legacy = options.readLegacyJson();
    if (legacy.status !== "ok") {
      return { rows: [], migratedFromJson: false, legacyInvalid: legacy.status === "invalid", migrationPersistFailed: false };
    }
    const startedAt = performance.now();
    let inTx = false;
    try {
      const db = this.openDatabase(true);
      const upsert = db.query(UPSERT_ENTRY_SQL);
      db.exec("BEGIN IMMEDIATE");
      inTx = true;
      for (const row of legacy.rows) {
        upsert.run(row.sessionDigest, row.accountId, row.loginFence, row.lastUsedAt);
      }
      db.query(MARK_MIGRATED_SQL).run(MIGRATED_META_KEY, "1");
      db.exec("COMMIT");
      inTx = false;
      this.migrated = true;
      try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch { /* best-effort */ }
      if (this.recordTelemetry) recordStorageWrite("affinity", performance.now() - startedAt, false);
      return { rows: legacy.rows, migratedFromJson: true, legacyInvalid: false, migrationPersistFailed: false };
    } catch {
      if (inTx) { try { this.db?.exec("ROLLBACK"); } catch { /* best-effort */ } }
      if (this.recordTelemetry) recordStorageWrite("affinity", performance.now() - startedAt, true);
      this.close(false);
      return { rows: legacy.rows, migratedFromJson: false, legacyInvalid: false, migrationPersistFailed: true };
    }
  }

  commitDelta(delta: SessionAffinityDelta): void {
    if (!delta.clearAll && delta.upserts.length === 0 && delta.deletes.length === 0) return;
    const startedAt = performance.now();
    let inTx = false;
    try {
      const db = this.openDatabase(true);
      this.assertOpenFileUnchanged();
      if (!recordOwnedConfigPath(this.home, this.dbPath) && initializeConfigOwnership(this.home)) {
        throw new Error("ownership");
      }
      const upsert = this.upsertStmt ?? (this.upsertStmt = db.query(UPSERT_ENTRY_SQL));
      const remove = this.deleteStmt ?? (this.deleteStmt = db.query(DELETE_ENTRY_SQL));
      db.exec("BEGIN IMMEDIATE");
      inTx = true;
      if (!this.migrated && (delta.clearAll || !this.legacyJsonPath || !existsSync(this.legacyJsonPath))) {
        db.query(MARK_MIGRATED_SQL).run(MIGRATED_META_KEY, "1");
        this.migrated = true;
      }
      if (delta.clearAll) {
        db.exec("DELETE FROM entries");
      } else {
        for (const digest of delta.deletes) remove.run(digest);
      }
      for (const row of delta.upserts) {
        upsert.run(row.sessionDigest, row.accountId, row.loginFence, row.lastUsedAt);
      }
      db.exec("COMMIT");
      inTx = false;
      if (this.recordTelemetry) recordStorageWrite("affinity", performance.now() - startedAt, false);
    } catch (error) {
      if (inTx) { try { this.db?.exec("ROLLBACK"); } catch { /* best-effort */ } }
      if (this.recordTelemetry) recordStorageWrite("affinity", performance.now() - startedAt, true);
      this.close(false);
      throw error;
    }
  }

  async commitDeltaAsync(delta: SessionAffinityDelta): Promise<void> {
    if (!delta.clearAll && delta.upserts.length === 0 && delta.deletes.length === 0) return;
    this.closeMainOnly(false);
    try {
      this.usedWorker = true;
      const { durationMs } = await commitSessionAffinityViaWorker({
        dbPath: this.dbPath,
        home: this.home,
        ...(this.legacyJsonPath !== undefined ? { legacyJsonPath: this.legacyJsonPath } : {}),
        delta,
      });
      if (this.recordTelemetry) recordStorageWrite("affinity", durationMs, false);
    } catch (error) {
      if (error instanceof SessionAffinityWorkerStorageError) {
        if (this.recordTelemetry) recordStorageWrite("affinity", error.durationMs, true);
        throw error.causeError;
      }
      if (isSessionAffinityWorkerUnavailable(error)) {
        this.usedWorker = false;
        this.commitDelta(delta);
        return;
      }
      if (this.recordTelemetry) recordStorageWrite("affinity", 0, true);
      throw error;
    }
  }

  checkpoint(): void {
    if (!this.db) return;
    try { this.db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch { /* best-effort */ }
  }

  async checkpointAsync(): Promise<void> {
    if (this.usedWorker) {
      try {
        await checkpointSessionAffinityViaWorker(this.dbPath);
        return;
      } catch {
        /* best-effort checkpoint */
        return;
      }
    }
    this.checkpoint();
  }

  private closeMainOnly(checkpoint: boolean): void {
    const db = this.db;
    this.db = undefined;
    this.file = undefined;
    this.preparedForWrite = false;
    this.migrated = false;
    this.expectedMigratedIdentity = undefined;
    this.upsertStmt = undefined;
    this.deleteStmt = undefined;
    if (!db) return;
    if (checkpoint) { try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch { /* best-effort */ } }
    try { db.close(); } catch { /* best-effort */ }
  }

  close(checkpoint = false): void {
    this.closeMainOnly(checkpoint);
    if (this.usedWorker) {
      this.usedWorker = false;
      closeSessionAffinityViaWorker(this.dbPath, checkpoint);
    }
  }
}

export function removeAffinitySqliteFiles(dbPath: string, legacyJsonPath?: string): void {
  for (const suffix of ["", ...SQLITE_SIDECAR_SUFFIXES]) {
    try { unlinkSync(dbPath + suffix); } catch { /* best-effort */ }
  }
  if (legacyJsonPath) { try { unlinkSync(legacyJsonPath); } catch { /* best-effort */ } }
}
