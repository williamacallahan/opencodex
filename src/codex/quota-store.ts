import { Database } from "bun:sqlite";
import { chmodSync, lstatSync } from "node:fs";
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
export interface SampleKey { accountId: string; historyIdentity: string; observedAt: number; seq: number }
export interface SampleRow extends SampleKey { source: string; credentialGeneration: number; windowsJson: string }
export interface QuotaStoreContents { quotas: QuotaRow[]; samples: SampleRow[]; authorityImported?: true; committedAt?: number }
export interface QuotaStoreChanges {
  /** Stamp that the legacy JSON has been taken as authoritative; it is never imported again unless explicitly requested. */
  authorityImported?: true;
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
    db.exec("PRAGMA busy_timeout=100; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=1000");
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
    const committedAtText = tables.has("meta")
      ? db.query<{ value: string }, []>("SELECT value FROM meta WHERE name = 'committedAt'").get()?.value : undefined;
    const authorityImported = tables.has("meta") && db.query("SELECT 1 FROM meta WHERE name = 'authorityImported'").get() !== null;
    return {
      quotas: db.query<QuotaRow, []>("SELECT accountId, quotaJson, mainPolicyJson FROM quota").all(),
      // Arrival order: replaying by seq reproduces equal-timestamp ordering.
      samples: db.query<SampleRow, []>("SELECT accountId, historyIdentity, observedAt, seq, source, credentialGeneration, windowsJson FROM sample ORDER BY seq").all(),
      ...(authorityImported ? { authorityImported: true as const } : {}),
      ...(committedAtText !== undefined ? { committedAt: Number(committedAtText) } : {}),
    };
  } finally { db.close(); }
}

/**
 * One transaction: upsert changed rows, delete evictions, and stamp the migration marker in the same
 * commit, so a crash can never leave imported rows without it, or the marker without them.
 * An existing row is rewritten only when a column differs (an unchanged touch costs no page writes).
 */
export function commitQuotaStore(dir: string, changes: QuotaStoreChanges): void {
  const db = openStore(dir, true)!;
  try {
    db.exec("BEGIN IMMEDIATE");
    if (changes.replaceAll) db.exec("DELETE FROM quota; DELETE FROM sample");
    // When the store last changed, for a rollback export to compare with the JSON's modification time.
    db.run("INSERT INTO meta(name, value) VALUES('committedAt', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value", [String(Date.now())]);
    if (changes.authorityImported) db.exec("INSERT OR IGNORE INTO meta(name, value) VALUES('authorityImported', '1')");
    const upsertQuota = db.prepare(`INSERT INTO quota(accountId, quotaJson, mainPolicyJson) VALUES(?, ?, ?)
      ON CONFLICT(accountId) DO UPDATE SET quotaJson = excluded.quotaJson, mainPolicyJson = excluded.mainPolicyJson
      WHERE quota.quotaJson IS NOT excluded.quotaJson OR quota.mainPolicyJson IS NOT excluded.mainPolicyJson`);
    for (const row of changes.quotaUpserts) upsertQuota.run(row.accountId, row.quotaJson, row.mainPolicyJson);
    const deleteQuota = db.prepare("DELETE FROM quota WHERE accountId = ?");
    for (const accountId of changes.quotaDeletes) deleteQuota.run(accountId);
    const deleteSample = db.prepare("DELETE FROM sample WHERE accountId = ? AND historyIdentity = ? AND observedAt = ? AND seq = ?");
    for (const key of changes.sampleDeletes) deleteSample.run(key.accountId, key.historyIdentity, key.observedAt, key.seq);
    const insertSample = db.prepare("INSERT OR REPLACE INTO sample(accountId, historyIdentity, observedAt, seq, source, credentialGeneration, windowsJson) VALUES(?, ?, ?, ?, ?, ?, ?)");
    for (const row of changes.sampleInserts)
      insertSample.run(row.accountId, row.historyIdentity, row.observedAt, row.seq, row.source, row.credentialGeneration, row.windowsJson);
    if (userVersion(db) < MIGRATED_USER_VERSION) db.exec(`PRAGMA user_version = ${MIGRATED_USER_VERSION}`);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the failed statement may already have ended the transaction */ }
    throw error;
  } finally { db.close(); }
}

/**
 * Empty both tables in one transaction (a failure leaves them untouched). The migration marker is
 * stamped too, so a cleared store never replays old JSON.
 */
export function wipeQuotaStore(dir: string): void {
  const db = openStore(dir, false);
  if (!db) return;
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DELETE FROM quota; DELETE FROM sample");
      if (userVersion(db) < MIGRATED_USER_VERSION) db.exec(`PRAGMA user_version = ${MIGRATED_USER_VERSION}`);
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* the failed statement may already have ended the transaction */ }
      throw error;
    }
  } finally { db.close(); }
}
