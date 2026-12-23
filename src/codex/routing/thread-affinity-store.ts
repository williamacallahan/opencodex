import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  realpathSync,
} from "node:fs";
import { resolve } from "node:path";
import { getConfigDir } from "../../config/paths";
import { initializeConfigOwnership, recordOwnedConfigPath } from "../../lib/config-ownership";
import { sameFileIdentity, type FileIdentity } from "../../lib/file-identity";
import { isPassiveRead } from "../../lib/passive-read";
import { boundedSettle, registerOptionalAsyncFlushHook } from "../../lib/optional-shutdown-hooks";
import { assertPrivateSqliteEntryOrMissing, assertPrivateSqliteSidecars, preparePrivateSqliteDatabase } from "../../lib/private-sqlite-path";
import { recordStorageWrite } from "../../lib/runtime-telemetry-store";
import type {
  CodexAffinityIssuerTouch,
  CodexAffinityThreadTouch,
  CodexAffinityWorkerReply,
} from "./codex-affinity-worker";
import {
  closeCodexAffinityWorkerScope,
  commitCodexAffinityViaWorker,
  pruneCodexAffinityViaWorker,
  shutdownCodexAffinityWorker,
} from "./codex-affinity-worker-client";
import {
  assertStorageOwned,
  currentSpendLedgerOwnerGeneration,
  mintSpendLedgerStorage,
  onSpendLedgerOwnerAcquired,
  onSpendLedgerOwnerReleased,
  onSpendLedgerOwnerReleasing,
  spendLedgerStoragePath,
  type SpendLedgerStorage,
} from "../../lib/spend-ledger-owner";
import { assertNotRealHomeUnderTest } from "../../lib/test-home-guard";
import { hardenSecretPath } from "../../lib/windows-secret-acl";
import { readCodexAccountRecord } from "../account-store";
import { nativeIdentityHash, readNativeEnvelopeResult, resolveNativeProfileContext } from "../native-profile-store";
import { isRequestOwnedAffinityKey } from "../request-owned-affinity-key";
import { setCodexConversationAnchorObserver } from "../lineage";
import type { CodexQuotaScope } from "./health-store";

export type StoredThreadRow = {
  scope: string;
  accountId: string;
  fence: string;
  createdAt: number;
  lastUsedAt: number;
};
export const CODEX_UNKNOWN_CONVERSATION_STATE_ISSUER =
  "__unknown_codex_conversation_state_issuer__";
export const COMBO_PIN_LIMIT = 2048;
export type StoredComboPin = {
  lane: string; comboId: string; provider: string; model: string; at: number;
  /** Only the last completion on a lane may resolve a bare compaction selector. */
  responseDigest: string | null;
  store?: string | null;
  proofs?: string | null;
};
export const COMBO_EVIDENCE_LIMIT = 4096;
export type StoredComboEvidence = {
  digest: string; comboId: string; at: number; provider: string | null; model: string | null; store: string | null;
};
export const TURN_STATE_SNAPSHOT_LIMIT = 4096;
export const TURN_STATE_SNAPSHOT_MAX_TTL_MS = 6 * 60 * 60_000;
export type StoredTurnStateEntry = { key: string; value: string; binding: string; expiresAt: number };
export type StoredTurnStateRows = { handles: StoredTurnStateEntry[]; advisory: StoredTurnStateEntry[] };
type ComboRows = { pins: StoredComboPin[]; evidence: StoredComboEvidence[] };
type ComboSnapshot = {
  restore(rows: ComboRows): void;
  rows(): Iterable<StoredComboPin>;
  evidence(): Iterable<StoredComboEvidence>;
};
type TurnStateSnapshot = {
  restore(rows: StoredTurnStateRows): void;
  handles(): Iterable<StoredTurnStateEntry>;
  advisory(): Iterable<StoredTurnStateEntry>;
};
let comboSnapshot: ComboSnapshot | undefined;
let turnStateSnapshot: TurnStateSnapshot | undefined;
/** Admission belongs to the serving lease, not the SQLite handle that may close and reopen under it. */
let servingIdentity: {
  home: string;
  durableKey?: Uint8Array;
  unclaimedComboPins?: ComboRows;
  unclaimedTurnState?: StoredTurnStateRows;
} | undefined;

export function registerComboPinSnapshot(snapshot: ComboSnapshot): void {
  comboSnapshot = snapshot;
  if (servingIdentity?.unclaimedComboPins) {
    snapshot.restore(servingIdentity.unclaimedComboPins);
    servingIdentity.unclaimedComboPins = undefined;
  }
}

export function registerTurnStateSnapshot(snapshot: TurnStateSnapshot): void {
  turnStateSnapshot = snapshot;
  if (servingIdentity?.unclaimedTurnState) {
    snapshot.restore(servingIdentity.unclaimedTurnState);
    servingIdentity.unclaimedTurnState = undefined;
  }
}

type LiveReader = {
  thread(
    key: string,
    scope: string,
  ):
    | {
        accountId: string;
        identityFence?: string;
        createdAt: number;
        lastUsedAt: number;
      }
    | undefined;
  issuer(
    key: string,
  ): { accountId: string; fence?: string; lastUsedAt: number } | undefined;
  clearLive(): void;
};
type Op = {
  sql: string;
  args: (string | number | null)[];
  key?: string;
  scope?: string;
  kind: string;
};
type Scope = {
  home: string;
  generation: number;
  token: SpendLedgerStorage;
  comboToken: SpendLedgerStorage;
  turnStateToken: SpendLedgerStorage;
  db?: Database;
  /** The database file the handle was opened on; every write transaction re-checks the path against it. */
  file?: FileIdentity;
  secret?: Uint8Array;
  snapshotGeneration?: string;
  disabled: boolean;
  poisoned: boolean;
  failures: number;
  log: Op[];
  threads: Map<string, { key: string; scope: string; rowKey: string }>;
  issuers: Map<string, { key: string; rowKey: string }>;
  anchors: Map<string, { family: string; thread: string; at: number }>;
  threadKeys: Map<string, { rowKey: string; scopes: Map<string, string> }>;
  issuerKeys: Map<string, string>;
  persistedThreads: Map<string, string>;
  persistedIssuers: Map<string, string>;
  consulted: Set<string>;
  batch?: { timer: ReturnType<typeof setTimeout>; full: boolean; touchOnly: boolean };
  pruneTimer?: ReturnType<typeof setInterval>;
  flushChain?: Promise<void>;
};
const BATCH_SIZE = 256;
const LOG_FLUSH_DELAY_MS = 15_000;
const TOUCH_FLUSH_DELAY_MS = 60_000;
const COMBO_COMPACT_THRESHOLD_BYTES = 1024 * 1024;
const TTL = 24 * 60 * 60_000;
const BASE_SCOPES = [
  "shared",
  "reserve",
] as const satisfies readonly CodexQuotaScope[];
const BASE_SCOPES_EXHAUSTIVE: Exclude<
  CodexQuotaScope,
  (typeof BASE_SCOPES)[number]
> extends never
  ? true
  : never = true;
void BASE_SCOPES_EXHAUSTIVE;
let current: Scope | undefined;
const ephemeralSecret = randomBytes(32);

/** Admission never opens SQLite. Without an owned store, identities remain private to this process and home. */
export function affinityDigest(domain: "principal" | "transcript" | "combo-lane" | "response-id", components: string): string {
  const secret = servingIdentity?.durableKey;
  const mac = createHmac("sha256", secret ?? ephemeralSecret);
  if (!secret) mac.update(servingIdentity?.home ?? getConfigDir()).update("\0");
  return mac.update(`opencodex/codex-affinity/${domain}/v1\0`).update(components).digest("hex");
}
let observedHome: string | undefined;
/** The home whose database the most recent scope in this process actually opened. */
let persistedHome: string | undefined;
/**
 * A persistable change to pins or issuers happened while that home's database was not writable
 * (between leases, or while a scope could not open it). The database may still hold the row the
 * change replaced or deleted, so the next scope that opens it clears it first. Live memory keeps
 * routing as before; a later restart then restores nothing rather than something stale. Only a
 * process that releases and reacquires its lease reaches this: a serving proxy holds one lease for
 * its whole life.
 */
let needsClear = false;
/** Anchors of the last retired scope, handed to the next scope of the same home. */
let carried: { home: string; anchors: Scope["anchors"]; threadKeys: Scope["threadKeys"]; issuerKeys: Scope["issuerKeys"] } | undefined;
let reader: LiveReader | undefined;
let mainStartupGateReady: (() => boolean) | undefined;

export function registerCodexAffinityMainStartupGate(isReady: () => boolean): void {
  mainStartupGateReady = isReady;
}

export function registerCodexAffinityLiveState(value: LiveReader): void {
  reader = value;
  setCodexConversationAnchorObserver(observeAnchor);
}
function warning(): void {
  console.warn("Codex affinity persistence unavailable; continuing in memory.");
}
/** Retire the lease-scoped handle without discarding in-memory affinity. */
function retire(): void {
  const s = current;
  if (!s) return;
  current = undefined;
  // Anchors are process-local facts about this home's conversations; the next scope of the same
  // home needs them to re-derive row keys for pins that are still live in memory.
  // Row keys too: after an anchor is evicted they are the only way a delete can still reach its row.
  if (s.db && !s.poisoned) carried = { home: s.home, anchors: s.anchors, threadKeys: s.threadKeys, issuerKeys: s.issuerKeys };
  cancelBatch(s);
  if (s.pruneTimer) clearInterval(s.pruneTimer);
  closeCodexAffinityWorkerScope(spendLedgerStoragePath(s.token));
  try {
    s.db?.close();
  } catch {
    warning();
  }
}
// BigInt stats: NTFS file IDs exceed Number.MAX_SAFE_INTEGER, and a rounded identity can match a
// different file.
function checkFile(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1n ||
    (process.platform !== "win32" && stat.uid !== BigInt(process.getuid!()))
  )
    throw new Error("unsafe file");
  return stat;
}
function prepareAffinityFile(home: string, token: SpendLedgerStorage): FileIdentity {
  const path = spendLedgerStoragePath(token);
  assertNotRealHomeUnderTest(home);
  // Register before creating anything; pre-manifest homes cannot register files or uninstall them.
  for (const suffix of ["", "-journal", "-wal", "-shm"])
    if (!recordOwnedConfigPath(home, path + suffix) && initializeConfigOwnership(home)) throw new Error("ownership");
  preparePrivateSqliteDatabase(path);
  const before = checkFile(path);
  if (before.size > 8n * 1024n * 1024n) throw new Error("oversized");
  if (process.platform !== "win32") chmodSync(path, 0o600);
  if (!hardenSecretPath(path, { required: true }).ok) throw new Error("acl");
  assertStorageOwned(token);
  assertWritableFile(token, before);
  return before;
}

const oldComboSchema = "CREATE TABLE combo_pins(generation TEXT, lane TEXT, comboId TEXT, provider TEXT, model TEXT, at INTEGER, responseDigest TEXT)";

const comboSchema = oldComboSchema.replace("responseDigest TEXT)", "responseDigest TEXT, store TEXT, proofs TEXT)");

const evidenceSchema = "CREATE TABLE combo_evidence(generation TEXT, digest TEXT, comboId TEXT, at INTEGER, provider TEXT, model TEXT, store TEXT)";

const turnStateSchema = "CREATE TABLE turn_state_handles(generation TEXT, kind TEXT, entryKey TEXT, binding TEXT, expiresAt INTEGER, iv BLOB, ciphertext BLOB, tag BLOB)";

/** v1 rejects extra tables in the native database. Companion stores use the same lease and file protections. */
function withCompanionDb<T>(
  s: Scope,
  token: SpendLedgerStorage,
  label: string,
  create: boolean,
  ensureSchema: (db: Database) => void,
  work: (db: Database) => T,
  compactIfOversized = false,
): T | undefined {
  const path = spendLedgerStoragePath(token);
  let db: Database | undefined;
  try {
    if (!create && !assertPrivateSqliteEntryOrMissing(path)) return;
    const before = prepareAffinityFile(s.home, token);
    db = new Database(path);
    assertWritableFile(token, before);
    db.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=1000; PRAGMA secure_delete=ON; BEGIN IMMEDIATE");
    ensureSchema(db);
    limitDatabaseSize(db);
    const result = work(db);
    db.exec("COMMIT");
    if (compactIfOversized) {
      try {
        if (lstatSync(path).size > COMBO_COMPACT_THRESHOLD_BYTES) {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM");
        }
      } catch { /* best effort compaction */ }
    }
    return result;
  } catch {
    console.warn(`${label} unavailable; native affinity is unaffected.`);
  } finally {
    // SQLite rolls back an unfinished transaction on close. A companion failure must never disable the native store.
    try { db?.close(); } catch { console.warn(`${label} could not close.`); }
  }
}

function withComboTable<T>(
  s: Scope,
  create: boolean,
  work: (db: Database) => T,
  compactIfOversized = false,
): T | undefined {
  return withCompanionDb(s, s.comboToken, "Combo snapshot", create, db => {
    const schema = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master ORDER BY name LIMIT 3").all().map(row => row.sql);
    if (!schema.length) db.exec(comboSchema);
    else if (schema.length === 1 && schema[0] === oldComboSchema) db.exec("ALTER TABLE combo_pins ADD COLUMN store TEXT; ALTER TABLE combo_pins ADD COLUMN proofs TEXT");
    else if (!(schema.length === 1 && schema[0] === comboSchema)
      && !(schema.length === 2 && schema[0] === evidenceSchema && schema[1] === comboSchema)) throw new Error("shape");
    if (schema.length < 2) db.exec(evidenceSchema);
  }, work, compactIfOversized);
}

function withTurnStateTable<T>(
  s: Scope,
  create: boolean,
  work: (db: Database) => T,
  compactIfOversized = false,
): T | undefined {
  return withCompanionDb(s, s.turnStateToken, "Turn-state snapshot", create, db => {
    const schema = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master ORDER BY name LIMIT 2").all().map(row => row.sql);
    if (!schema.length) db.exec(turnStateSchema);
    else if (!(schema.length === 1 && schema[0] === turnStateSchema)) throw new Error("shape");
  }, work, compactIfOversized);
}

function turnStateSnapshotKey(secret: Uint8Array): Buffer {
  return createHmac("sha256", secret).update("opencodex/turn-state-snapshot/v1").digest();
}

function turnStateAad(generation: string, kind: "h" | "a", entryKey: string, binding: string, expiresAt: number): Buffer {
  return Buffer.from(`${generation}\0${kind}\0${entryKey}\0${binding}\0${expiresAt}`, "utf8");
}

function encryptTurnStateValue(key: Buffer, aad: Buffer, plaintext: string): { iv: Buffer; ciphertext: Buffer; tag: Buffer } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { iv, ciphertext, tag: cipher.getAuthTag() };
}

function decryptTurnStateValue(key: Buffer, aad: Buffer, iv: unknown, ciphertext: unknown, tag: unknown): string | undefined {
  if (!(iv instanceof Uint8Array) || !(ciphertext instanceof Uint8Array) || !(tag instanceof Uint8Array)) return undefined;
  if (iv.length !== 12 || tag.length !== 16) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

function limitDatabaseSize(db: Database): void {
  const { page_size } = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!;
  db.exec(`PRAGMA max_page_count = ${Math.floor(8 * 1024 * 1024 / page_size)}`);
}

function open(s: Scope): void {
  const path = spendLedgerStoragePath(s.token);
  let db: Database | undefined;
  try {
    const before = prepareAffinityFile(s.home, s.token);
    db = new Database(path);
    db.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 1000; PRAGMA temp_store = MEMORY; BEGIN IMMEDIATE");
    const version = (
      db.query("PRAGMA user_version").get() as { user_version: number }
    ).user_version;
    const objects = db
      .query("SELECT type, name FROM sqlite_master ORDER BY name")
      .all() as { type: string; name: string }[];
    const tables = objects.filter((o) => o.type === "table");
    let snapshotGeneration: string | undefined;
    if (version === 0 && objects.length === 0) {
      db.exec(
        "CREATE TABLE meta(name TEXT PRIMARY KEY, value BLOB); CREATE TABLE threads(row_key TEXT, scope TEXT, account_id TEXT, fence TEXT, created_at INTEGER, last_used_at INTEGER, PRIMARY KEY(row_key, scope)); CREATE TABLE issuers(row_key TEXT PRIMARY KEY, account_id TEXT, fence TEXT, last_used_at INTEGER); PRAGMA user_version = 1",
      );
      db.query("INSERT INTO meta VALUES ('secret', ?), ('clean', 0)").run(
        randomBytes(32),
      );
    } else {
      if (version !== 1 || tables.map(t => t.name).join(",") !== "issuers,meta,threads") throw new Error("version");
      const expected: Record<string, string> = {
        meta: "name:TEXT:1,value:BLOB:0",
        threads:
          "row_key:TEXT:1,scope:TEXT:2,account_id:TEXT:0,fence:TEXT:0,created_at:INTEGER:0,last_used_at:INTEGER:0",
        issuers:
          "row_key:TEXT:1,account_id:TEXT:0,fence:TEXT:0,last_used_at:INTEGER:0",
      };
      for (const [table, columns] of Object.entries(expected)) {
        const actual = db.query(`PRAGMA table_info(${table})`).all() as {
          name: string;
          type: string;
          pk: number;
          notnull: number;
          dflt_value: unknown;
        }[];
        if (
          actual.map((c) => `${c.name}:${c.type}:${c.pk}`).join(",") !==
            columns ||
          actual.some((c) => c.notnull !== 0 || c.dflt_value !== null)
        )
          throw new Error("shape");
      }
      const indexes = objects
        .filter((o) => o.type === "index")
        .map((o) => o.name)
        .join(",");
      if (
        objects.length !== 6 ||
        indexes !== "sqlite_autoindex_issuers_1,sqlite_autoindex_meta_1,sqlite_autoindex_threads_1"
      )
        throw new Error("shape");
      const rows = db.query("SELECT name, value FROM meta").all() as {
        name: string;
        value: unknown;
      }[];
      const secret = rows.find((r) => r.name === "secret")?.value;
      const clean = rows.find((r) => r.name === "clean")?.value;
      if (
        !(secret instanceof Uint8Array) ||
        secret.length !== 32 ||
        rows.length !== 2 ||
        !rows.some((r) => r.name === "clean")
      )
        throw new Error("meta");
      db.exec("PRAGMA secure_delete = ON");
      // Only a completed final flush permits the next owner to restore rows.
      if (clean !== 1) db.exec("DELETE FROM threads; DELETE FROM issuers");
      else snapshotGeneration = db.query<{ generation: string }, []>(
        "SELECT CAST(rowid AS TEXT) AS generation FROM meta WHERE name='clean' AND typeof(value)='real'",
      ).get()?.generation;
      db.exec("UPDATE meta SET value=0 WHERE name='clean'");
    }
    db.exec("PRAGMA secure_delete = ON");
    limitDatabaseSize(db);
    prune(db, Date.now());
    const secret = (
      db.query("SELECT value FROM meta WHERE name='secret'").get() as {
        value: Uint8Array;
      }
    ).value;
    db.exec("COMMIT");
    const after = checkFile(path);
    if (!sameFileIdentity(before, after)) throw new Error("replaced");
    const pageCount = db.query<{ page_count: number }, []>("PRAGMA page_count").get()?.page_count ?? 0;
    const freelistCount = db.query<{ freelist_count: number }, []>("PRAGMA freelist_count").get()?.freelist_count ?? 0;
    if (freelistCount > 64 && freelistCount * 2 >= pageCount) {
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {
        // Best-effort compaction on open; WAL and database remain usable if skipped.
      }
    }
    const finalFile = checkFile(path);
    if (!sameFileIdentity(after, finalFile)) throw new Error("replaced");
    s.db = db;
    s.file = finalFile;
    s.secret = secret;
    s.snapshotGeneration = snapshotGeneration;
    s.pruneTimer = setInterval(() => {
      if (current === s) {
        if (s.poisoned || isPassiveRead() || (s.log.length === 0 && s.threads.size === 0 && s.issuers.size === 0)) dispatchAsyncPrune(s);
        else dispatchAsyncFlush(s);
      }
    }, 60 * 60_000);
    s.pruneTimer.unref();
  } catch {
    try {
      db?.exec("ROLLBACK");
    } catch {
      /* no transaction */
    }
    try {
      db?.close();
    } catch {
      /* preserve open failure */
    }
    s.disabled = true;
    warning();
  }
}
/**
 * Refuse a write unless the database is still the single-link private file this handle opened and
 * no sidecar name holds a link: the rollback journal is created per transaction, and a link added
 * to the database since open would expose every later write.
 */
function assertWritableFile(token: SpendLedgerStorage, file: FileIdentity | undefined): void {
  const path = spendLedgerStoragePath(token);
  assertPrivateSqliteSidecars(path);
  if (!assertPrivateSqliteEntryOrMissing(path)) throw new Error("missing");
  const now = checkFile(path);
  if (!file || !sameFileIdentity(now, file)) throw new Error("replaced");
}
/** The canonical state directory, or undefined when it cannot be resolved, which means it is not owned. */
function canonicalHome(acquiredHome?: string): string | undefined {
  try {
    const home = realpathSync.native(resolve(acquiredHome ?? getConfigDir()));
    return process.platform === "win32" ? home.toLowerCase() : home;
  } catch {
    return undefined;
  }
}
/** An unresolvable home keeps its spelling, so a change made during an outage still marks that home's database stale. */
function configuredHome(): string {
  const home = canonicalHome() ?? resolve(getConfigDir());
  return process.platform === "win32" ? home.toLowerCase() : home;
}
function scope(acquiredHome?: string): Scope | undefined {
  if (!acquiredHome && isPassiveRead()) return undefined;
  const home = canonicalHome(acquiredHome);
  if (home === undefined) {
    // A home that cannot be resolved is no longer the owned directory; the next resolvable call reopens.
    retire();
    return undefined;
  }
  // A lease ends a store scope; only a change of home invalidates live maps.
  if (observedHome !== undefined && observedHome !== home) {
    retire();
    carried = undefined;
    persistedHome = undefined;
    needsClear = false;
    reader?.clearLive();
  }
  observedHome = home;
  const generation = currentSpendLedgerOwnerGeneration();
  if (current && (current.home !== home || current.generation !== generation))
    retire();
  if (current) {
    try {
      assertStorageOwned(current.token);
      return current;
    } catch {
      retire();
      return undefined;
    }
  }
  let token: SpendLedgerStorage;
  try {
    token = mintSpendLedgerStorage("codex-affinity.sqlite");
    assertStorageOwned(token);
  } catch {
    return undefined;
  }
  const s: Scope = {
    home,
    generation,
    token,
    comboToken: mintSpendLedgerStorage("codex-combo-affinity.sqlite"),
    turnStateToken: mintSpendLedgerStorage("codex-turn-state.sqlite"),
    disabled: false,
    poisoned: false,
    failures: 0,
    log: [],
    threads: new Map(),
    issuers: new Map(),
    anchors: carried?.home === home ? carried.anchors : new Map(),
    threadKeys: carried?.home === home ? carried.threadKeys : new Map(),
    issuerKeys: carried?.home === home ? carried.issuerKeys : new Map(),
    persistedThreads: new Map(),
    persistedIssuers: new Map(),
    consulted: new Set(),
  };
  const prior = carried;
  carried = undefined;
  current = s;
  open(s);
  // A scope that could not open never touched the carried maps; keep them for the next one.
  if (!s.db && prior?.home === home) carried = prior;
  if (s.db) {
    if (needsClear && persistedHome === home) recordAllCleared();
    needsClear = false;
    persistedHome = home;
  }
  return s;
}
/**
 * The scope for a change to which pins or issuers exist. When the change could have been persisted
 * but this home's database is not writable right now, remember that the database is stale.
 */
function writableScope(persistable: boolean): Scope | undefined {
  const s = usable();
  if (!s && persistable && persistedHome !== undefined && !isPassiveRead() && persistedHome === configuredHome())
    needsClear = true;
  return s;
}
function usable(): Scope | undefined {
  const s = scope();
  return s && !s.disabled && !s.poisoned && s.db ? s : undefined;
}
function observeAnchor(key: string, family: string, thread: string): void {
  // Caller-owned keys are process-local by contract (structure/providers/codex-request-owned-affinity.md).
  if (isRequestOwnedAffinityKey(key)) return;
  const s = usable();
  if (!s) return;
  const now = Date.now();
  for (const [k, a] of s.anchors) {
    if (now - a.at <= TTL) break;
    s.anchors.delete(k);
  }
  s.anchors.delete(key);
  s.anchors.set(key, { family, thread, at: now });
  while (s.anchors.size > 4096)
    s.anchors.delete(s.anchors.keys().next().value!);
}
setCodexConversationAnchorObserver(observeAnchor);
function rowKey(
  s: Scope,
  key: string,
  kind: "conversation" | "issuer",
): string | undefined {
  // The single choke point for every bind, touch, delete, adoption and issuer path: a request-owned
  // key never has a durable row key, so nothing for it is ever written or restored.
  if (isRequestOwnedAffinityKey(key)) return undefined;
  const a = s.anchors.get(key);
  if (!a || Date.now() - a.at > TTL) {
    s.anchors.delete(key);
    return kind === "conversation" ? s.threadKeys.get(key)?.rowKey : s.issuerKeys.get(key);
  }
  return createHmac("sha256", s.secret!)
    .update(`opencodex/codex-affinity/${kind}/v1\0`)
    .update(a.family)
    .update("\0")
    .update(a.thread)
    .digest("hex");
}
export function codexAffinityIdentityFence(
  accountId: string,
): string | undefined {
  if (accountId === "__main__") {
    const s = usable();
    if (!s?.secret || mainStartupGateReady?.() !== true) return undefined;
    let context: ReturnType<typeof resolveNativeProfileContext>;
    try {
      context = resolveNativeProfileContext();
    } catch {
      return undefined;
    }
    const read = readNativeEnvelopeResult(context.authPath);
    if (read.status !== "ok") return undefined;
    try {
      return identityFence(`${context.homeId}\0${nativeIdentityHash(s.secret, read.envelope.accountId)}`);
    } finally {
      read.envelope.raw.fill(0);
    }
  }
  const record = readCodexAccountRecord(accountId);
  if (
    !record?.credential ||
    record.deletedAt != null ||
    !record.quotaHistoryIdentity
  )
    return undefined;
  return identityFence(record.quotaHistoryIdentity);
}
export function identityFence(identity: string | undefined): string | undefined {
  if (!identity) return undefined;
  return createHash("sha256")
    .update("opencodex/codex-affinity/identity/v1\0")
    .update(identity)
    .digest("hex");
}
function rememberThreadKey(s: Scope, key: string, rk: string, scopeName: string, accountId: string): void {
  let entry = s.threadKeys.get(key);
  if (!entry) s.threadKeys.set(key, entry = { rowKey: rk, scopes: new Map() });
  entry.scopes.set(scopeName, accountId);
  if (s.threadKeys.size + s.issuerKeys.size > 8192) poison(s);
}
function rememberIssuerKey(s: Scope, key: string, rk: string): void {
  s.issuerKeys.set(key, rk);
  if (s.threadKeys.size + s.issuerKeys.size > 8192) poison(s);
}
/** A poisoned scope cannot safely declare itself clean on release. */
function poison(s: Scope): void {
  s.poisoned = true;
  s.log = [];
  s.threads.clear();
  s.issuers.clear();
  s.threadKeys.clear();
  s.issuerKeys.clear();
  s.persistedThreads.clear();
  s.persistedIssuers.clear();
  cancelBatch(s);
  warning();
}
function enqueue(s: Scope, op: Op): void {
  // Preserve structural ordering; only clearAll supersedes the whole log.
  if (op.kind === "clearAll") s.log = [];
  s.log.push(op);
  if (s.log.length > 16384) poison(s);
  else scheduleFlush(s);
}
function cancelBatch(s: Scope): void {
  if (s.batch) clearTimeout(s.batch.timer);
  s.batch = undefined;
}
function scheduleFlush(s: Scope): void {
  // Routing reads the live maps. Share the first mutation's deadline; do not postpone it on every turn.
  const full = s.log.length + s.threads.size + s.issuers.size >= BATCH_SIZE;
  const touchOnly = !full && s.log.length === 0;
  if (s.batch) {
    if (s.batch.full) return;
    if (!full && (!s.batch.touchOnly || touchOnly)) return;
  }
  cancelBatch(s);
  const timer = setTimeout(() => {
    s.batch = undefined;
    if (current === s) dispatchAsyncFlush(s);
  }, full ? 0 : touchOnly ? TOUCH_FLUSH_DELAY_MS : LOG_FLUSH_DELAY_MS);
  timer.unref();
  s.batch = { timer, full, touchOnly };
}
function prune(db: Database, now: number, capRows = true): void {
  for (const table of ["threads", "issuers"])
    db.query(`DELETE FROM ${table} WHERE last_used_at < ? OR last_used_at > ?`).run(now - TTL, now);
  db.query("DELETE FROM threads WHERE created_at > ?").run(now);
  if (capRows) {
    if ((db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM threads").get()?.n ?? 0) > 2048) {
      db.exec("DELETE FROM threads WHERE rowid IN (SELECT rowid FROM threads ORDER BY (scope LIKE 'model-detour:%') ASC, last_used_at DESC, row_key, scope LIMIT -1 OFFSET 2048)");
    }
    if ((db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM issuers").get()?.n ?? 0) > 2048) {
      db.exec("DELETE FROM issuers WHERE rowid IN (SELECT rowid FROM issuers ORDER BY last_used_at DESC, row_key LIMIT -1 OFFSET 2048)");
    }
  }
}
function snapshotTouches(s: Scope): {
  threadTouches: CodexAffinityThreadTouch[];
  issuerTouches: CodexAffinityIssuerTouch[];
} {
  const threadTouches: CodexAffinityThreadTouch[] = [];
  for (const t of s.threads.values()) {
    const row = reader?.thread(t.key, t.scope);
    if (row?.identityFence) {
      threadTouches.push({
        rowKey: t.rowKey,
        scope: t.scope,
        accountId: row.accountId,
        fence: row.identityFence,
        lastUsedAt: row.lastUsedAt,
      });
    }
  }
  const issuerTouches: CodexAffinityIssuerTouch[] = [];
  for (const t of s.issuers.values()) {
    const row = reader?.issuer(t.key);
    if (row) {
      issuerTouches.push({
        rowKey: t.rowKey,
        accountId: row.accountId,
        fence: row.fence ?? null,
        lastUsedAt: row.lastUsedAt,
      });
    }
  }
  return { threadTouches, issuerTouches };
}
function applyWorkerReply(s: Scope, reply: CodexAffinityWorkerReply): void {
  if (!reply.ok && reply.error === "superseded") return;
  recordStorageWrite("affinity", reply.durationMs, !reply.ok);
  if (reply.ok) {
    if (current === s) s.failures = 0;
    return;
  }
  if (current !== s) return;
  s.persistedThreads.clear();
  s.persistedIssuers.clear();
  if (++s.failures >= 3) poison(s);
  else warning();
}
function queueWorkerWork(s: Scope, run: () => Promise<CodexAffinityWorkerReply>): void {
  const previous = s.flushChain ?? Promise.resolve();
  const next = previous.then(async () => {
    if (current !== s || s.disabled || !s.file) return;
    try {
      assertStorageOwned(s.token);
      applyWorkerReply(s, await run());
    } catch {
      recordStorageWrite("affinity", 0, true);
      if (current === s) {
        s.persistedThreads.clear();
        s.persistedIssuers.clear();
        if (++s.failures >= 3) poison(s);
        else warning();
      }
    }
  });
  s.flushChain = next;
  void next.finally(() => { if (s.flushChain === next) s.flushChain = undefined; });
}
function dispatchAsyncPrune(s: Scope): void {
  if (!s.db || s.disabled || !s.file) return;
  const dbPath = spendLedgerStoragePath(s.token);
  const fileIdentity = { dev: s.file.dev, ino: s.file.ino };
  const nowMs = Date.now();
  const { threadTouches, issuerTouches } = s.poisoned
    ? { threadTouches: [], issuerTouches: [] }
    : snapshotTouches(s);
  queueWorkerWork(s, () =>
    pruneCodexAffinityViaWorker({ dbPath, fileIdentity, nowMs, threadTouches, issuerTouches }),
  );
}
function dispatchAsyncFlush(s: Scope): void {
  if (!s.db || s.disabled || s.poisoned || !s.file || isPassiveRead()) return;
  cancelBatch(s);
  const ops = s.log.map((op) => ({ sql: op.sql, args: op.args }));
  const { threadTouches, issuerTouches } = snapshotTouches(s);
  if (ops.length === 0 && threadTouches.length === 0 && issuerTouches.length === 0) return;
  s.log = [];
  s.threads.clear();
  s.issuers.clear();
  if (s.persistedThreads.size > 2048) s.persistedThreads.clear();
  if (s.persistedIssuers.size > 2048) s.persistedIssuers.clear();
  const dbPath = spendLedgerStoragePath(s.token);
  const fileIdentity = { dev: s.file.dev, ino: s.file.ino };
  queueWorkerWork(s, () =>
    commitCodexAffinityViaWorker({
      dbPath,
      fileIdentity,
      ops,
      threadTouches,
      issuerTouches,
      capRows: ops.length > 0,
    }),
  );
}
function pruneOnly(s: Scope): boolean {
  if (!s.db || s.disabled) return false;
  const startedAt = performance.now();
  try {
    assertStorageOwned(s.token);
    assertWritableFile(s.token, s.file);
    s.db.exec("BEGIN IMMEDIATE");
    // Pending touches first, so a pin used since its last persisted timestamp is not evicted as idle.
    if (!s.poisoned) applyTouches(s, s.db);
    prune(s.db, Date.now());
    s.db.exec("COMMIT");
    recordStorageWrite("affinity", performance.now() - startedAt, false);
    return true;
  } catch {
    try { s.db.exec("ROLLBACK"); } catch { /* no transaction */ }
    recordStorageWrite("affinity", performance.now() - startedAt, true);
    warning();
    return false;
  }
}
/** Write the live last-used time of every touched row; UPDATE-only, so it never creates or revives a row. */
function applyTouches(s: Scope, db: Database): void {
  if (s.threads.size > 0) {
    const updateThread = db.query(
      "UPDATE threads SET last_used_at=max(last_used_at, ?) WHERE row_key=? AND scope=? AND account_id=? AND fence=?",
    );
    for (const t of s.threads.values()) {
      const row = reader?.thread(t.key, t.scope);
      if (row?.identityFence) {
        updateThread.run(
          row.lastUsedAt,
          t.rowKey,
          t.scope,
          row.accountId,
          row.identityFence,
        );
      }
    }
  }
  if (s.issuers.size > 0) {
    const updateIssuer = db.query(
      "UPDATE issuers SET last_used_at=max(last_used_at, ?) WHERE row_key=? AND account_id=? AND fence IS ?",
    );
    for (const t of s.issuers.values()) {
      const row = reader?.issuer(t.key);
      if (row) {
        updateIssuer.run(row.lastUsedAt, t.rowKey, row.accountId, row.fence ?? null);
      }
    }
  }
}
/**
 * Commit the ordered log and touches. The final release flush (clean=true) commits work that was
 * logged outside any passive read, so it runs even if the release happens inside one.
 */
function flush(s: Scope, clean: boolean): boolean {
  if (!s.db || s.disabled || s.poisoned || (!clean && isPassiveRead())) return false;
  cancelBatch(s);
  const db = s.db;
  for (let attempt = 0; attempt < 2; attempt++) {
    const startedAt = performance.now();
    try {
      assertStorageOwned(s.token);
      assertWritableFile(s.token, s.file);
      if (clean) db.exec("PRAGMA busy_timeout = 2000");
      db.exec("BEGIN IMMEDIATE");
      // Touches go before the log as well as after it, so the pruning between chunks sees the live
      // last-used times and cannot evict a pin that is in use but persisted with an old timestamp.
      applyTouches(s, db);
      for (let i = 0; i < s.log.length; i++) {
        const op = s.log[i]!;
        if (op.args.length) db.query(op.sql).run(...op.args);
        else db.exec(op.sql);
        // Touches before every chunk prune, so rows this chunk inserted carry their live last-used time.
        if ((i + 1) % BATCH_SIZE === 0) {
          applyTouches(s, db);
          prune(db, Date.now());
        }
      }
      // Again after the log: rows the log just inserted take their live last-used time.
      applyTouches(s, db);
      prune(db, Date.now(), s.log.length > 0 || clean);
      // Both 1.0 and 1 read as the number 1 in v1. Its final UPDATE writes INTEGER 1;
      // only a snapshot-aware shutdown writes REAL 1 and a fresh negative rowid (the secret uses a positive rowid).
      // Read the 64-bit generation as text so it never rounds through a JavaScript number.
      const shutdown = clean ? db.query<{ generation: string }, []>(
        "UPDATE meta SET value=1.0, rowid=-1-abs(random()) WHERE name='clean' RETURNING CAST(rowid AS TEXT) AS generation",
      ).get() : null;
      db.exec("COMMIT");
      recordStorageWrite("affinity", performance.now() - startedAt, false);
      if (shutdown && servingIdentity?.durableKey && s.secret && timingSafeEqual(servingIdentity.durableKey, s.secret)) {
        const now = Date.now();
        const pins = Array.from(comboSnapshot?.rows() ?? servingIdentity.unclaimedComboPins?.pins ?? []).filter(pin => pin.at <= now && pin.at >= now - TTL);
        const evidence = Array.from(comboSnapshot?.evidence() ?? servingIdentity.unclaimedComboPins?.evidence ?? []).filter(row => row.at <= now && row.at >= now - TTL);
        if (pins.length || evidence.length) withComboTable(s, true, table => {
          table.exec("DELETE FROM combo_pins; DELETE FROM combo_evidence");
          const insert = table.query("INSERT INTO combo_pins VALUES (?,?,?,?,?,?,?,?,?)");
          for (const pin of pins) insert.run(shutdown.generation, pin.lane, pin.comboId, pin.provider, pin.model, pin.at, pin.responseDigest, pin.store ?? null, pin.proofs ?? null);
          const issued = table.query("INSERT INTO combo_evidence VALUES (?,?,?,?,?,?,?)");
          for (const row of evidence)
            issued.run(shutdown.generation, row.digest, row.comboId, row.at, row.provider, row.model, row.store);
        });
        const tsHandles = Array.from(turnStateSnapshot?.handles() ?? servingIdentity.unclaimedTurnState?.handles ?? [])
          .filter(row => Number.isSafeInteger(row.expiresAt) && row.expiresAt > now && row.expiresAt <= now + TURN_STATE_SNAPSHOT_MAX_TTL_MS)
          .slice(-TURN_STATE_SNAPSHOT_LIMIT);
        const tsAdvisory = Array.from(turnStateSnapshot?.advisory() ?? servingIdentity.unclaimedTurnState?.advisory ?? [])
          .filter(row => Number.isSafeInteger(row.expiresAt) && row.expiresAt > now && row.expiresAt <= now + TURN_STATE_SNAPSHOT_MAX_TTL_MS)
          .slice(-TURN_STATE_SNAPSHOT_LIMIT);
        if (tsHandles.length || tsAdvisory.length) withTurnStateTable(s, true, table => {
          table.exec("DELETE FROM turn_state_handles");
          const encKey = turnStateSnapshotKey(s.secret!);
          const insert = table.query("INSERT INTO turn_state_handles VALUES (?,?,?,?,?,?,?,?)");
          const writeRows = (kind: "h" | "a", list: StoredTurnStateEntry[]) => {
            for (const row of list) {
              const { iv, ciphertext, tag } = encryptTurnStateValue(
                encKey,
                turnStateAad(shutdown.generation, kind, row.key, row.binding, row.expiresAt),
                row.value,
              );
              insert.run(shutdown.generation, kind, row.key, row.binding, row.expiresAt, iv, ciphertext, tag);
            }
          };
          writeRows("h", tsHandles);
          writeRows("a", tsAdvisory);
        });
      }
      s.log = [];
      s.threads.clear();
      s.issuers.clear();
      if (s.persistedThreads.size > 2048) s.persistedThreads.clear();
      if (s.persistedIssuers.size > 2048) s.persistedIssuers.clear();
      s.failures = 0;
      return true;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* preserve failure */
      }
      recordStorageWrite("affinity", performance.now() - startedAt, true);
      s.persistedThreads.clear();
      s.persistedIssuers.clear();
      if (attempt === 0 && error instanceof Error && "code" in error && error.code === "SQLITE_FULL" && pruneOnly(s)) continue;
      if (++s.failures >= 3) poison(s);
      else warning();
      // Deleting expired rows does not depend on the failed batch; keep the retention bound.
      pruneOnly(s);
      return false;
    } finally {
      if (clean) {
        try { db.exec("PRAGMA busy_timeout = 0"); } catch { /* handle may be closed */ }
      }
    }
  }
  return false;
}
// Open eagerly so the startup prune runs without traffic; a passive read never opens the store.
onSpendLedgerOwnerAcquired(home => {
  const s = isPassiveRead() ? undefined : scope(home);
  servingIdentity = { home, durableKey: s?.secret };
  // Hydrate once before serving. Reopening SQLite must not replace this owner's live pins.
  const snapshot = s?.db ? withComboTable(s, false, table => {
    const now = Date.now();
    const rows = s.snapshotGeneration === undefined ? [] : table.query<StoredComboPin, [string, number, number]>(
      `SELECT lane, comboId, provider, model, at, responseDigest, store, proofs FROM combo_pins WHERE generation=? AND at BETWEEN ? AND ? ORDER BY rowid DESC LIMIT ${COMBO_PIN_LIMIT}`,
    ).all(s.snapshotGeneration, now - TTL, now).reverse();
    const evidence = s.snapshotGeneration === undefined ? [] : table.query<StoredComboEvidence, [string, number, number]>(
      `SELECT digest, comboId, at, provider, model, store FROM combo_evidence WHERE generation=? AND at BETWEEN ? AND ? ORDER BY rowid DESC LIMIT ${COMBO_EVIDENCE_LIMIT}`,
    ).all(s.snapshotGeneration, now - TTL, now).reverse();
    table.exec("DELETE FROM combo_pins; DELETE FROM combo_evidence");
    return { pins: rows, evidence };
  }, true) : undefined;
  const rows = snapshot ?? { pins: [], evidence: [] };
  if (comboSnapshot) comboSnapshot.restore(rows);
  else servingIdentity.unclaimedComboPins = rows;
  const turnStateRows = s?.db ? withTurnStateTable(s, false, table => {
    const now = Date.now();
    const readKind = (kind: "h" | "a"): StoredTurnStateEntry[] => {
      if (s.snapshotGeneration === undefined || !s.secret) return [];
      const encKey = turnStateSnapshotKey(s.secret);
      const raw = table.query<{ entryKey: string; binding: string; expiresAt: number; iv: unknown; ciphertext: unknown; tag: unknown }, [string, string, number, number]>(
        `SELECT entryKey, binding, expiresAt, iv, ciphertext, tag FROM turn_state_handles WHERE generation=? AND kind=? AND expiresAt>? AND expiresAt<=? ORDER BY rowid DESC LIMIT ${TURN_STATE_SNAPSHOT_LIMIT}`,
      ).all(s.snapshotGeneration, kind, now, now + TURN_STATE_SNAPSHOT_MAX_TTL_MS).reverse();
      const decoded: StoredTurnStateEntry[] = [];
      for (const row of raw) {
        if (typeof row.entryKey !== "string" || typeof row.binding !== "string" || !Number.isSafeInteger(row.expiresAt)) continue;
        const value = decryptTurnStateValue(
          encKey,
          turnStateAad(s.snapshotGeneration, kind, row.entryKey, row.binding, row.expiresAt),
          row.iv,
          row.ciphertext,
          row.tag,
        );
        if (value !== undefined) decoded.push({ key: row.entryKey, value, binding: row.binding, expiresAt: row.expiresAt });
      }
      return decoded;
    };
    const handles = readKind("h");
    const advisory = readKind("a");
    table.exec("DELETE FROM turn_state_handles");
    return { handles, advisory };
  }, true) : undefined;
  if (turnStateRows !== undefined && (turnStateRows.handles.length > 0 || turnStateRows.advisory.length > 0)) {
    if (turnStateSnapshot) turnStateSnapshot.restore(turnStateRows);
    else servingIdentity.unclaimedTurnState = turnStateRows;
  }
});
// Drain any in-flight worker flushes before sync lease-release writes clean=1.0.
registerOptionalAsyncFlushHook("codex-affinity", async () => {
  const s = current;
  if (s?.flushChain) await boundedSettle(s.flushChain, 2_000);
  await shutdownCodexAffinityWorker(2_000);
});
// Commit clean before closing; a later close failure cannot undo that commit.
onSpendLedgerOwnerReleasing(() => {
  const s = current;
  if (s) {
    flush(s, true);
    retire();
  }
});
onSpendLedgerOwnerReleased(() => {
  retire();
  servingIdentity = undefined;
});
function pending(s: Scope, row: string, issuer: boolean): boolean {
  return s.log.some(
    (op) =>
      op.kind === "clearAll" ||
      (issuer
        ? op.kind === "clearIssuers" ||
          (op.kind === "issuerDelete" && op.key === row)
        : op.kind === "deleteKey" && op.key === row),
  );
}
function consulted(s: Scope, key: string): boolean {
  if (s.consulted.has(key)) return true;
  s.consulted.add(key);
  if (s.consulted.size > 8192)
    s.consulted.delete(s.consulted.values().next().value!);
  return false;
}
function validScope(value: string): boolean {
  const bases: readonly string[] = ["legacy", ...BASE_SCOPES];
  if (bases.includes(value)) return true;
  const m = /^model-detour:([^:]+):(.+)$/s.exec(value);
  return (
    !!m && bases.includes(m[1]!) && Buffer.byteLength(m[2]!, "utf8") <= 512
  );
}
export function adoptStoredThreadRows(
  key: string,
  now: number,
  scopeName?: string,
): StoredThreadRow[] {
  const s = usable();
  if (!s) return [];
  const rk = rowKey(s, key, "conversation");
  // A completed unscoped read (marker "*") already adopted every stored scope for this key.
  if (
    !rk
    || pending(s, rk, false)
    || s.consulted.has(`t:${rk}:*`)
    || (scopeName !== undefined && s.consulted.has(`t:${rk}:${scopeName}`))
  ) return [];
  try {
    // Enumerating every scope matters: routing decides account-wide release from this view. The
    // table itself is trimmed to 2048 rows at open and on every flush, which bounds the read.
    const rows = s
      .db!.query(
        scopeName === undefined
          ? "SELECT scope, account_id, fence, created_at, last_used_at FROM threads WHERE row_key=? ORDER BY last_used_at DESC, scope LIMIT 2048"
          : "SELECT scope, account_id, fence, created_at, last_used_at FROM threads WHERE row_key=? AND scope=? LIMIT 1",
      )
      .all(...(scopeName === undefined ? [rk] : [rk, scopeName])) as {
      scope: string;
      account_id: string;
      fence: string;
      created_at: number;
      last_used_at: number;
    }[];
    const result: StoredThreadRow[] = [];
    let deferredMain = false;
    for (const r of rows) {
      // Do not adopt or enqueue cleanup of an old row that the live batch has replaced.
      if (s.log.some(op =>
        ((op.kind === "bind" || op.kind === "deleteScope") && op.key === rk && op.scope === r.scope) ||
        (op.kind === "deleteAccount" && op.args[0] === r.account_id) ||
        (op.kind === "deleteKeyAccount" && op.key === rk && op.args[1] === r.account_id),
      )) continue;
      if (r.account_id === "__main__" && mainStartupGateReady?.() !== true) {
        deferredMain = true;
        continue;
      }
      if (
        !validScope(r.scope) ||
        !Number.isFinite(r.created_at) ||
        !Number.isFinite(r.last_used_at) ||
        r.created_at > now ||
        r.last_used_at > now ||
        now - r.last_used_at > TTL ||
        !r.fence ||
        codexAffinityIdentityFence(r.account_id) !== r.fence
      ) {
        enqueue(s, {
          kind: "deleteScope",
          key: rk,
          scope: r.scope,
          sql: "DELETE FROM threads WHERE row_key=? AND scope=?",
          args: [rk, r.scope],
        });
        continue;
      }
      rememberThreadKey(s, key, rk, r.scope, r.account_id);
      if (s.poisoned) return [];
      s.persistedThreads.set(`${rk}\0${r.scope}`, `${r.account_id}\0${r.fence}\0${r.created_at}`);
      result.push({
        scope: r.scope,
        accountId: r.account_id,
        fence: r.fence,
        createdAt: r.created_at,
        lastUsedAt: r.last_used_at,
      });
    }
    if (!deferredMain) {
      for (const row of rows) consulted(s, `t:${rk}:${row.scope}`);
      if (scopeName !== undefined) consulted(s, `t:${rk}:${scopeName}`);
      else consulted(s, `t:${rk}:*`);
    }
    return result;
  } catch {
    warning();
    return [];
  }
}
export function adoptStoredIssuer(
  key: string,
  now: number,
): { issuer: string; storedAccountId: string; storedFence: string | null } | undefined {
  const s = usable();
  if (!s) return;
  const rk = rowKey(s, key, "issuer");
  if (!rk || pending(s, rk, true) || s.consulted.has(`i:${rk}`)) return;
  try {
    const r = s
      .db!.query(
        "SELECT account_id, fence, last_used_at FROM issuers WHERE row_key=?",
      )
      .get(rk) as {
      account_id: string;
      fence: string | null;
      last_used_at: number;
    } | null;
    if (!r) {
      consulted(s, `i:${rk}`);
      return;
    }
    if (
      !Number.isFinite(r.last_used_at) ||
      r.last_used_at > now ||
      now - r.last_used_at > TTL
    ) {
      enqueue(s, {
        kind: "issuerDelete",
        key: rk,
        sql: "DELETE FROM issuers WHERE row_key=?",
        args: [rk],
      });
      return;
    }
    const result =
      r.fence && codexAffinityIdentityFence(r.account_id) === r.fence
        ? r.account_id
        : CODEX_UNKNOWN_CONVERSATION_STATE_ISSUER;
    rememberIssuerKey(s, key, rk);
    if (s.poisoned) return;
    s.persistedIssuers.set(rk, `${r.account_id}\0${r.fence ?? ""}`);
    consulted(s, `i:${rk}`);
    return { issuer: result, storedAccountId: r.account_id, storedFence: r.fence };
  } catch {
    warning();
    return;
  }
}
export function isThreadRowPersisted(
  key: string,
  scopeName: string,
  row: StoredThreadRow,
): boolean {
  if (isRequestOwnedAffinityKey(key)) return false;
  const s = usable();
  if (!s || s.poisoned || !row.fence) return false;
  const rk = rowKey(s, key, "conversation");
  return !!rk && s.persistedThreads.get(`${rk}\0${scopeName}`) === `${row.accountId}\0${row.fence}\0${row.createdAt}`;
}
export function isIssuerRowPersisted(
  key: string,
  id: string,
  fence: string | null,
): boolean {
  if (isRequestOwnedAffinityKey(key)) return false;
  const s = usable();
  if (!s || s.poisoned || id === "__main__") return false;
  const rk = rowKey(s, key, "issuer");
  return !!rk && s.persistedIssuers.get(rk) === `${id}\0${fence ?? ""}`;
}
export function recordThreadBind(
  key: string,
  scopeName: string,
  row: StoredThreadRow,
): void {
  if (isRequestOwnedAffinityKey(key)) return;
  const s = writableScope(!!row.fence);
  if (!s || !row.fence) return;
  const rk = rowKey(s, key, "conversation");
  if (!rk) return;
  rememberThreadKey(s, key, rk, scopeName, row.accountId);
  if (s.poisoned) return;
  s.persistedThreads.set(`${rk}\0${scopeName}`, `${row.accountId}\0${row.fence}\0${row.createdAt}`);
  enqueue(s, {
    kind: "bind",
    key: rk,
    scope: scopeName,
    sql: "INSERT INTO threads VALUES (?,?,?,?,?,?) ON CONFLICT(row_key,scope) DO UPDATE SET account_id=excluded.account_id,fence=excluded.fence,created_at=excluded.created_at,last_used_at=excluded.last_used_at",
    args: [
      rk,
      scopeName,
      row.accountId,
      row.fence,
      row.createdAt,
      row.lastUsedAt,
    ],
  });
}
export function recordThreadTouch(key: string, scopeName: string): void {
  const s = usable();
  if (!s) return;
  const rk = rowKey(s, key, "conversation");
  if (!rk) return;
  s.threads.set(`${rk}\0${scopeName}`, { key, scope: scopeName, rowKey: rk });
  scheduleFlush(s);
}
export function recordThreadDelete(key: string, scopeName?: string): void {
  if (isRequestOwnedAffinityKey(key)) return;
  const s = writableScope(true);
  if (!s) return;
  const rk = rowKey(s, key, "conversation");
  if (!rk) return;
  const known = s.threadKeys.get(key);
  if (scopeName === undefined) {
    s.threadKeys.delete(key);
    for (const k of s.persistedThreads.keys()) if (k.startsWith(`${rk}\0`)) s.persistedThreads.delete(k);
  } else {
    s.persistedThreads.delete(`${rk}\0${scopeName}`);
    if (known) { known.scopes.delete(scopeName); if (!known.scopes.size) s.threadKeys.delete(key); }
  }
  enqueue(
    s,
    scopeName === undefined
      ? {
          kind: "deleteKey",
          key: rk,
          sql: "DELETE FROM threads WHERE row_key=?",
          args: [rk],
        }
      : {
          kind: "deleteScope",
          key: rk,
          scope: scopeName,
          sql: "DELETE FROM threads WHERE row_key=? AND scope=?",
          args: [rk, scopeName],
        },
  );
}
export function recordThreadAccountDeleted(key: string, id: string): void {
  if (isRequestOwnedAffinityKey(key)) return;
  const s = writableScope(true);
  if (!s) return;
  const rk = rowKey(s, key, "conversation");
  if (!rk) return;
  for (const [k, v] of s.persistedThreads) {
    if (k.startsWith(`${rk}\0`) && v.startsWith(`${id}\0`)) s.persistedThreads.delete(k);
  }
  const known = s.threadKeys.get(key);
  if (known) {
    for (const [scopeName, account] of known.scopes) if (account === id) known.scopes.delete(scopeName);
    if (!known.scopes.size) s.threadKeys.delete(key);
  }
  enqueue(s, { kind: "deleteKeyAccount", key: rk, sql: "DELETE FROM threads WHERE row_key=? AND account_id=?", args: [rk, id] });
}
export function recordAccountPinsCleared(id: string): void {
  const s = writableScope(true);
  if (s) {
    for (const [k, v] of s.persistedThreads) {
      if (v.startsWith(`${id}\0`)) s.persistedThreads.delete(k);
    }
    for (const [key, entry] of s.threadKeys) {
      for (const [scopeName, account] of entry.scopes) if (account === id) entry.scopes.delete(scopeName);
      if (!entry.scopes.size) s.threadKeys.delete(key);
    }
    enqueue(s, {
      kind: "deleteAccount",
      sql: "DELETE FROM threads WHERE account_id=?",
      args: [id],
    });
  }
}
export function recordAllCleared(): void {
  const s = writableScope(true);
  if (s) {
    s.threadKeys.clear(); s.issuerKeys.clear();
    s.persistedThreads.clear(); s.persistedIssuers.clear();
    enqueue(s, {
      kind: "clearAll",
      sql: "DELETE FROM threads; DELETE FROM issuers",
      args: [],
    });
  }
}
/** Test seam: feed the anchor observer directly, as a future derivation path might. */
export function noteCodexAffinityAnchorForTests(key: string, family: string, thread: string): void {
  observeAnchor(key, family, thread);
}
export function recordIssuerSet(
  key: string,
  id: string,
  fence: string | null,
  lastUsedAt: number,
): void {
  if (isRequestOwnedAffinityKey(key)) return;
  const s = writableScope(id !== "__main__");
  if (!s || id === "__main__") return;
  const rk = rowKey(s, key, "issuer");
  if (!rk) return;
  rememberIssuerKey(s, key, rk);
  if (s.poisoned) return;
  s.persistedIssuers.set(rk, `${id}\0${fence ?? ""}`);
  enqueue(s, {
    kind: "issuerSet",
    key: rk,
    sql: "INSERT INTO issuers VALUES (?,?,?,?) ON CONFLICT(row_key) DO UPDATE SET account_id=excluded.account_id,fence=excluded.fence,last_used_at=excluded.last_used_at",
    args: [rk, id, fence, lastUsedAt],
  });
}
export function recordIssuerTouch(key: string): void {
  const s = usable();
  if (!s) return;
  const rk = rowKey(s, key, "issuer");
  if (!rk) return;
  s.issuers.set(rk, { key, rowKey: rk });
  scheduleFlush(s);
}
export function recordIssuerDelete(key: string): void {
  if (isRequestOwnedAffinityKey(key)) return;
  const s = writableScope(true);
  if (!s) return;
  const rk = rowKey(s, key, "issuer");
  if (rk) {
    s.issuerKeys.delete(key);
    s.persistedIssuers.delete(rk);
    enqueue(s, {
      kind: "issuerDelete",
      key: rk,
      sql: "DELETE FROM issuers WHERE row_key=?",
      args: [rk],
    });
  }
}
export function recordIssuersCleared(): void {
  const s = writableScope(true);
  if (s) {
    s.issuerKeys.clear();
    s.persistedIssuers.clear();
    enqueue(s, { kind: "clearIssuers", sql: "DELETE FROM issuers", args: [] });
  }
}
export function flushCodexAffinityStoreForTests(): void {
  if (current && !isPassiveRead()) flush(current, false);
}
export async function awaitCodexAffinityWorkerFlushesForTests(): Promise<void> {
  while (current?.flushChain) await current.flushChain;
}
export function resetCodexAffinityStoreForTests(): void {
  if (current) {
    flush(current, false);
    retire();
  }
  // Model a fresh process: nothing carried from an earlier scope, nothing known to be stale.
  carried = undefined;
  persistedHome = undefined;
  needsClear = false;
}
