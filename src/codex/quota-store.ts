import { Database } from "bun:sqlite";
import { chmodSync, lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { initializeConfigOwnership, recordOwnedConfigPath } from "../lib/config-ownership";
import { assertPrivateSqliteEntryOrMissing, assertPrivateSqliteSidecars, preparePrivateSqliteDatabase, SQLITE_SIDECAR_SUFFIXES } from "../lib/private-sqlite-path";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import { hardenSecretPath } from "../lib/windows-secret-acl";

/** Separate from the affinity databases: quota evidence is rebuilt from upstream, so it shares no lease or size cap with them. */
export const QUOTA_STORE_FILENAME = "codex-quota.sqlite";
/** `PRAGMA user_version` once the store holds committed rows; a legacy JSON snapshot found beside it is archived, never imported. */
const MIGRATED_USER_VERSION = 1;

/** `quotaJson` and `mainPolicyJson` are independently nullable: the main policy evidence outlives the display row. */
export interface QuotaRow { accountId: string; quotaJson: string | null; mainPolicyJson: string | null }
import type { SampleKey, SampleRow } from "./quota-sample-types";
export type { SampleKey, SampleRow } from "./quota-sample-types";
/** `storeId` and `generation` are the identity the import stamped; a shadow-only database carries neither. */
export interface QuotaStoreContents { quotas: QuotaRow[]; samples: SampleRow[]; storeId?: string; generation?: number; commitSeq?: number }
export interface QuotaStoreChanges {
  /** Stamp this identity in the same transaction; fails if the database already carries one (the import happens once). */
  identity?: { storeId: string; generation: number };
  /** Fail the whole transaction unless the database still carries this identity, so a replaced database is never written. */
  expectStoreId?: string;
  /** Delete every row first, in the same transaction: the batch is the whole state. */
  replaceAll?: true;
  quotaUpserts: QuotaRow[];
  quotaDeletes: string[];
  sampleInserts: SampleRow[];
  sampleDeletes: SampleKey[];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS quota(accountId TEXT PRIMARY KEY, quotaJson TEXT, mainPolicyJson TEXT);
CREATE TABLE IF NOT EXISTS sample(
  accountId TEXT NOT NULL, historyIdentity TEXT NOT NULL, observedAt INTEGER NOT NULL, seq INTEGER NOT NULL,
  source TEXT NOT NULL, credentialGeneration INTEGER NOT NULL, windowsJson TEXT NOT NULL,
  PRIMARY KEY(accountId, historyIdentity, observedAt, seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta(name TEXT PRIMARY KEY, value TEXT NOT NULL);`;

export const quotaStorePath = (dir: string): string => join(dir, QUOTA_STORE_FILENAME);

/** Register, create and harden the database like the affinity store does, before SQLite opens it. */
function prepareStoreFile(dir: string, path: string): void {
  assertNotRealHomeUnderTest(dir);
  // Register before creating anything; a home without ownership or under uninstall must stay empty.
  for (const suffix of ["", ...SQLITE_SIDECAR_SUFFIXES])
    if (!recordOwnedConfigPath(dir, path + suffix) && initializeConfigOwnership(dir)) throw new Error("quota store is not registered with the config home");
  preparePrivateSqliteDatabase(path);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("quota store is not a private regular file");
  if (process.platform !== "win32") chmodSync(path, 0o600);
  if (!hardenSecretPath(path, { required: true }).ok) throw new Error("quota store ACL could not be applied");
}

/** The database handle, or undefined when it is absent and `create` is false. The caller closes it. */
function openStore(dir: string, create: boolean): Database | undefined {
  const path = quotaStorePath(dir);
  if (create) prepareStoreFile(dir, path);
  else if (!assertPrivateSqliteEntryOrMissing(path)) return undefined;
  assertPrivateSqliteSidecars(path);
  const db = new Database(path);
  try {
    db.exec("PRAGMA busy_timeout=100; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=1000");
    db.exec(SCHEMA);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function userVersion(db: Database): number {
  return db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
}

/**
 * Every retained row, or undefined when no database exists yet. The startup read runs on the calling
 * thread through a read-only handle that creates nothing; a failure to open or read is thrown, never
 * reported as an empty store.
 */
export function readQuotaStore(dir: string): QuotaStoreContents | undefined {
  const path = quotaStorePath(dir);
  if (!assertPrivateSqliteEntryOrMissing(path)) return undefined;
  assertPrivateSqliteSidecars(path);
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout=100");
    const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    if (!tables.has("quota") || !tables.has("sample")) return { quotas: [], samples: [] };
    const meta = tables.has("meta") ? readIdentityMeta(db) : {};
    return {
      quotas: db.query<QuotaRow, []>("SELECT accountId, quotaJson, mainPolicyJson FROM quota").all(),
      // Arrival order: replaying by seq reproduces equal-timestamp ordering.
      samples: db.query<SampleRow, []>("SELECT accountId, historyIdentity, observedAt, seq, source, credentialGeneration, windowsJson FROM sample ORDER BY seq").all(),
      ...meta,
    };
  } finally { db.close(); }
}

function readIdentityMeta(db: Database): { storeId?: string; generation?: number; commitSeq?: number } {
  const value = (name: string) => db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE name = ?").get(name)?.value;
  const storeId = value("store_id");
  const generation = Number(value("generation"));
  const commitSeq = Number(value("commit_seq") ?? 0);
  return storeId !== undefined && Number.isSafeInteger(generation) ? { storeId, generation, commitSeq: Number.isSafeInteger(commitSeq) ? commitSeq : 0 } : {};
}

function stampIdentity(db: Database, identity: { storeId: string; generation: number }): void {
  const existing = readIdentityMeta(db).storeId;
  // A retried import whose first attempt committed but lost its reply carries the same identity: that is this import.
  if (existing === identity.storeId) return;
  if (existing !== undefined) throw new Error("quota store already carries an identity; the import happens once");
  db.run("INSERT INTO meta(name, value) VALUES('store_id', ?), ('generation', ?)", [identity.storeId, String(identity.generation)]);
}

/**
 * The one long-lived write handle of the worker thread. Opening costs the private-entry and sidecar checks,
 * the pragmas and the schema, and closing costs a checkpoint and a log delete: paid on every save they put
 * p99 near 80 ms, so the handle is opened once and reused. It is dropped on any error, on a worker exit, and
 * whenever the path no longer names the file it was opened on, so a replaced database is never written
 * through the old inode (the in-transaction `store_id` check then judges whatever the path holds now).
 */
interface WriteHandle { dir: string; db: Database; dev: bigint; ino: bigint }
let writeHandle: WriteHandle | undefined;
let handleOpens = 0;
let handleCloses = 0;

/** Test seam: how many times the write handle was opened and closed in this thread, and whether one is open. */
export function quotaStoreHandleStatsForTests(): { opens: number; closes: number; open: boolean } {
  return { opens: handleOpens, closes: handleCloses, open: writeHandle !== undefined };
}

export function closeQuotaStoreHandle(): void {
  const held = writeHandle;
  writeHandle = undefined;
  if (!held) return;
  handleCloses += 1;
  try { held.db.close(); } catch (error) { console.warn(`[codex-quota] quota store handle did not close cleanly: ${error instanceof Error ? error.message : String(error)}`); }
}

function pathStillNames(path: string, held: WriteHandle): boolean {
  try {
    const stat = statSync(path, { bigint: true });
    return stat.dev === held.dev && stat.ino === held.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The reused handle when the path still names its file, else a fresh one. Undefined when absent and `create` is false. */
function acquireStore(dir: string, create: boolean): Database | undefined {
  const path = quotaStorePath(dir);
  const held = writeHandle;
  if (held) {
    if (held.dir === dir && pathStillNames(path, held)) {
      assertPrivateSqliteSidecars(path);
      return held.db;
    }
    closeQuotaStoreHandle();
  }
  // The identity recorded must be the file actually opened: stat before and after the open, and retry
  // when a rename-over landed in between (the handle would otherwise live on an unlinked inode).
  for (let attempt = 1; ; attempt += 1) {
    const before = statOrUndefined(path);
    const db = openStore(dir, create);
    if (!db) return undefined;
    afterOpenHookForTests?.();
    const after = statSync(path, { bigint: true });
    const moved = before !== undefined && (before.dev !== after.dev || before.ino !== after.ino);
    if (!moved) {
      writeHandle = { dir, db, dev: after.dev, ino: after.ino };
      handleOpens += 1;
      return db;
    }
    db.close();
    if (attempt >= OPEN_ATTEMPTS) throw new Error("quota store file kept changing while it was being opened");
  }
}

const OPEN_ATTEMPTS = 3;
let afterOpenHookForTests: (() => void) | undefined;
/** Test seam: runs between the open and the identity stat, where a rename-over would race. */
export function setQuotaStoreAfterOpenHookForTests(hook: (() => void) | undefined): void { afterOpenHookForTests = hook; }

function statOrUndefined(path: string): { dev: bigint; ino: bigint } | undefined {
  try { return statSync(path, { bigint: true }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Rollback after a failure. The handle is dropped so the next request starts from a clean open, except for
 * SQLITE_BUSY and SQLITE_LOCKED: contention says nothing about the handle, so a reopen would only cost time.
 */
function failTransaction(db: Database, error: unknown): void {
  try { db.exec("ROLLBACK"); } catch { /* the failed statement may already have ended the transaction */ }
  const code = (error as { code?: unknown; errno?: unknown }).code;
  const errno = (error as { errno?: unknown }).errno;
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || errno === 5 || errno === 6) return;
  closeQuotaStoreHandle();
}

/**
 * The import and a clear-all (an empty replaceAll, the `wipe` op included) must survive a power loss: a lost
 * import leaves a marker naming a missing store, and a lost clear-all brings back the cleared hard locks with
 * no hold. They alone sync their log; ordinary saves stay NORMAL.
 */
export function commitSynchronousLevel(changes: QuotaStoreChanges): "FULL" | "NORMAL" {
  const clearAll = changes.replaceAll === true && !changes.quotaUpserts.length && !changes.quotaDeletes.length
    && !changes.sampleInserts.length && !changes.sampleDeletes.length;
  return changes.identity !== undefined || clearAll ? "FULL" : "NORMAL";
}

/** Test seam: the held write handle's `PRAGMA synchronous` (0 OFF, 1 NORMAL, 2 FULL), undefined with no handle. */
export function quotaStoreSynchronousForTests(): number | undefined {
  return writeHandle?.db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous;
}

/**
 * One transaction: upsert changed rows, delete evictions, and stamp the migration marker in the same
 * commit, so a crash can never leave imported rows without it, or the marker without them.
 * An existing row is rewritten only when a column differs (an unchanged touch costs no page writes).
 * Returns the time from BEGIN to COMMIT in milliseconds.
 */
export function commitQuotaStore(dir: string, changes: QuotaStoreChanges): number {
  const db = acquireStore(dir, true)!;
  // The handle runs synchronous=NORMAL: a commit survives a process crash but a power loss may drop the last few.
  // The import is the one commit that must survive a power loss (the marker written after it names this store),
  // so it alone syncs its log: FULL for this transaction, NORMAL again once it ends.
  const durable = commitSynchronousLevel(changes) === "FULL";
  try {
    if (durable) db.exec("PRAGMA synchronous=FULL");
    const startedAt = performance.now();
    db.exec("BEGIN IMMEDIATE");
    if (changes.expectStoreId !== undefined && readIdentityMeta(db).storeId !== changes.expectStoreId)
      throw new Error("quota store identity changed under this process; the commit was refused");
    if (changes.replaceAll) db.exec("DELETE FROM quota; DELETE FROM sample");
    if (changes.identity) stampIdentity(db, changes.identity);
    // Every commit of an owned store advances this counter, so a restored older copy is behind the high-water mark kept outside it.
    if (changes.identity || changes.expectStoreId !== undefined)
      db.run("INSERT INTO meta(name, value) VALUES('commit_seq', '1') ON CONFLICT(name) DO UPDATE SET value = CAST(value AS INTEGER) + 1");
    // `query` caches each statement on the long-lived handle; `prepare` would leave one unfinalized per commit.
    const upsertQuota = db.query(`INSERT INTO quota(accountId, quotaJson, mainPolicyJson) VALUES(?, ?, ?)
      ON CONFLICT(accountId) DO UPDATE SET quotaJson = excluded.quotaJson, mainPolicyJson = excluded.mainPolicyJson
      WHERE quota.quotaJson IS NOT excluded.quotaJson OR quota.mainPolicyJson IS NOT excluded.mainPolicyJson`);
    for (const row of changes.quotaUpserts) upsertQuota.run(row.accountId, row.quotaJson, row.mainPolicyJson);
    const deleteQuota = db.query("DELETE FROM quota WHERE accountId = ?");
    for (const accountId of changes.quotaDeletes) deleteQuota.run(accountId);
    const deleteSample = db.query("DELETE FROM sample WHERE accountId = ? AND historyIdentity = ? AND observedAt = ? AND seq = ?");
    for (const key of changes.sampleDeletes) deleteSample.run(key.accountId, key.historyIdentity, key.observedAt, key.seq);
    const insertSample = db.query("INSERT OR REPLACE INTO sample(accountId, historyIdentity, observedAt, seq, source, credentialGeneration, windowsJson) VALUES(?, ?, ?, ?, ?, ?, ?)");
    for (const row of changes.sampleInserts)
      insertSample.run(row.accountId, row.historyIdentity, row.observedAt, row.seq, row.source, row.credentialGeneration, row.windowsJson);
    if (userVersion(db) < MIGRATED_USER_VERSION) db.exec(`PRAGMA user_version = ${MIGRATED_USER_VERSION}`);
    db.exec("COMMIT");
    const elapsed = performance.now() - startedAt;
    if (durable) db.exec("PRAGMA synchronous=NORMAL");
    return elapsed;
  } catch (error) {
    failTransaction(db, error);
    if (durable) { try { db.exec("PRAGMA synchronous=NORMAL"); } catch { /* the handle was dropped */ } }
    throw error;
  }
}

/**
 * Make every commit so far durable on the database file and report the highest `commit_seq` that covers.
 *
 * `PRAGMA wal_checkpoint(PASSIVE)` syncs the log, copies its frames into the database file and syncs that file
 * (the handle is not `synchronous=OFF`). The sequence is read BEFORE the checkpoint, so it can only be at or
 * behind what the checkpoint covered, and it is returned only when the checkpoint reports the whole log
 * checkpointed (`busy = 0`, `log = checkpointed`). A reader holding the log, a busy lock or an unreadable
 * sequence returns undefined and the caller keeps its previous mark. Undefined too when no database exists.
 */
export function checkpointQuotaStore(dir: string): number | undefined {
  const db = acquireStore(dir, false);
  if (!db) return undefined;
  try {
    const seq = Number(db.query<{ value: string }, []>("SELECT value FROM meta WHERE name = 'commit_seq'").get()?.value);
    const result = db.query<{ busy: number; log: number; checkpointed: number }, []>("PRAGMA wal_checkpoint(PASSIVE)").get();
    if (!result || !Number.isSafeInteger(seq) || result.busy !== 0 || result.log < 0 || result.log !== result.checkpointed) return undefined;
    return seq;
  } catch (error) {
    failTransaction(db, error);
    throw error;
  }
}

/**
 * Empty both tables in one transaction (a failure leaves them untouched). The migration marker is
 * stamped too, so a cleared store never replays old JSON. Returns the BEGIN to COMMIT time in
 * milliseconds, or undefined when there is no database to empty.
 */
export function wipeQuotaStore(dir: string): number | undefined {
  const db = acquireStore(dir, false);
  if (!db) return undefined;
  try {
    db.exec("PRAGMA synchronous=FULL");
    const startedAt = performance.now();
    db.exec("BEGIN IMMEDIATE");
    db.exec("DELETE FROM quota; DELETE FROM sample");
    if (userVersion(db) < MIGRATED_USER_VERSION) db.exec(`PRAGMA user_version = ${MIGRATED_USER_VERSION}`);
    db.exec("COMMIT");
    const elapsed = performance.now() - startedAt;
    db.exec("PRAGMA synchronous=NORMAL");
    return elapsed;
  } catch (error) {
    failTransaction(db, error);
    try { db.exec("PRAGMA synchronous=NORMAL"); } catch { /* the handle was dropped */ }
    throw error;
  }
}
