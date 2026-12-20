/**
 * Derived request-history index (RI-02).
 *
 * `usage.jsonl` stays canonical; this module maintains a rebuildable SQLite
 * projection (ADR-1, ADR-8). On every open/query it verifies schema version,
 * file identity and byte offset, then appends whatever complete
 * JSONL rows arrived since the last index. Missing/corrupt/stale index or a
 * replaced/truncated source triggers an automatic full rebuild; canonical
 * history is never touched.
 *
 * A full rebuild of a ledger of at least `REQUEST_HISTORY_WORKER_REBUILD_MIN_BYTES`
 * runs on a worker thread (#6990): the worker writes a private build file and
 * this thread swaps it in once complete. Async readers wait for it; the
 * routing-time sync entry never waits and throws `RequestHistoryIndexBusyError`.
 * Full integrity scans run on that worker at open and periodically while in
 * use, never synchronously on the serving thread (#7966).
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, lstatSync, renameSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { getConfigDir } from "../../config";
import { recordOwnedConfigPath } from "../../lib/config-ownership";
import { onSpendLedgerOwnerReleased } from "../../lib/spend-ledger-owner";
import { recordStorageWrite } from "../../lib/runtime-telemetry-store";
import { UNDECLARED_WORKLOAD_SOURCES, type RequestAttributionFilter } from "../../server/request-attribution";
import { upstreamDiagnosticLogProjection } from "../../server/request-log-terminal-status";
import { cutPredecessorKey } from "../../usage/adjacent-cut-read";
import { currentLedgerPublication, ledgerCutoverInFlight, type LedgerPublication } from "../../usage/ledger-publication";
import {
  currentUsageLogRevision,
  encodePersistedRequestedModel,
  usageLogIdentityKey,
  type PersistedUsageEntry,
  type UsageLogRevision,
} from "../../usage/log";
import {
  HISTORY_DDL,
  HISTORY_META_KEYS,
  HISTORY_SCHEMA_VERSION,
  historyIndexPath,
  legacyHistoryIndexPath,
} from "./schema";
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
  InvalidCursorError,
  type HistoryCursor,
} from "./cursor";
import {
  ingestSourceTail,
  readIngestBaseline,
  metaValue,
  recordSourceMeta,
  RequestHistoryIndexStaleError,
  resetAndCreateSchema,
  setMeta,
} from "./ingest";
import { buildFilePath, removeAbandonedBuilds, removeBuildFiles } from "./build-file";
import { RebuildWorkerJob } from "./rebuild-job";
import { RequestHistoryIntegrityMonitor, type RequestHistoryIntegrityOptions } from "./integrity";
import { isHistoryIndexContended, isHistoryIndexCorruption } from "./sqlite-errors";
import {
  HistoryLedgerMismatchError,
  hydrateHistoryRows,
  readHistoryLedgerSource,
  type HistoryLedgerSource,
  type HistoryRowLocator,
} from "./hydrate";

export {
  REQUEST_HISTORY_INSERT_BATCH,
  REQUEST_HISTORY_MAX_RECORD_BYTES,
  REQUEST_HISTORY_READ_CHUNK_BYTES,
} from "./ingest";

export interface RequestHistoryIndexMeta {
  rebuilding?: true;
  schemaVersion: number;
  dbPath: string;
  sourceSize: number;
  sourceMtimeMs: number;
  indexedOffset: number;
  indexedRows: number;
  builtAtMs: number;
  lastError: string | null;
}

export interface RequestHistoryFilters extends RequestAttributionFilter {
  provider?: string;
  model?: string;
  requestedModel?: string;
  status?: number;
  conversationId?: string;
  surface?: string;
  inboundProtocol?: string;
  apiKeyId?: string;
  profileId?: string;
  fallback?: boolean;
  from?: number;
  to?: number;
}

export interface RequestHistoryPage {
  rows: PersistedUsageEntry[];
  nextCursor?: string;
  hasMore: boolean;
  meta: RequestHistoryIndexMeta;
}

export const REQUEST_HISTORY_MAX_PAGE_SIZE = 100;
export const REQUEST_HISTORY_DEFAULT_PAGE_SIZE = 50;
// Ledgers at least this large rebuild on the worker; smaller ones rebuild
// inline, where a worker spawn would cost more than the ingest.
export const REQUEST_HISTORY_WORKER_REBUILD_MIN_BYTES = 1024 * 1024;
// A worker build that failed for any reason but a replaced ledger is not
// retried by routing-time reads for this long, so a persistent failure (disk
// full, unreadable ledger) cannot spawn a worker on every routing decision.
const WORKER_FAILURE_COOLDOWN_MS = 30_000;
// After this many consecutive worker failures an async reader rebuilds inline once, so a worker
// that can never install its build (rename refused, say) does not leave history 503 forever.
const WORKER_FAILURES_BEFORE_INLINE = 3;
// Async readers wait for at most this many worker rebuilds before reporting the
// index busy (a ledger replaced again during every build).
const MAX_ASYNC_REFRESH_BUILDS = 4;
// A ledger at or above this size is never rebuilt on the calling thread: an inline rebuild is work
// proportional to the ledger, and one unbounded ingest froze the serving thread for minutes.
const INLINE_REBUILD_MAX_BYTES = 64 * 1024 * 1024;
// Bound retained WAL file size after checkpoints; a 1.3 GiB index previously grew a 276 MiB WAL.
const HISTORY_WAL_SIZE_LIMIT_BYTES = 16 * 1024 * 1024;
// Cap sync routing-time tail ingestion while an async reader refresh is already yielding in passes.
const ROUTING_TAIL_WHILE_ASYNC_MAX_BYTES = 64 * 1024;

/** The index is being rebuilt in the background; routing treats history as unknown meanwhile. */
export class RequestHistoryIndexBusyError extends Error {
  readonly code = "request_history_index_busy";
  constructor(message = "request-history index is rebuilding", readonly retryAfterSeconds = 1, options?: ErrorOptions) {
    super(message, options);
    this.name = "RequestHistoryIndexBusyError";
  }
}

/** The index was closed while a reader waited for its rebuild. */
export class RequestHistoryIndexClosedError extends Error {
  readonly code = "request_history_index_closed";
  constructor(message = "request-history index was closed during a rebuild") {
    super(message);
    this.name = "RequestHistoryIndexClosedError";
  }
}

interface WorkerRebuild {
  readonly job: RebuildJob;
  readonly promise: Promise<void>;
  /** The token the build started under; a reader under another one neither waits on it nor starts a second build. */
  readonly publication: LedgerPublication | undefined;
}

/** The part of a rebuild worker job the indexer drives; tests substitute a failing one. */
type RebuildJob = Pick<RebuildWorkerJob, "build" | "dispose" | "afterExit">;
let createRebuildJob: () => RebuildJob = () => new RebuildWorkerJob();

/** Test seam: replace the worker job factory; `undefined` restores the real worker. */
export function setRequestHistoryRebuildJobFactoryForTests(factory: (() => RebuildJob) | undefined): void {
  createRebuildJob = factory ?? (() => new RebuildWorkerJob());
}

/** Internal signal: the refresh needs a rebuild that is running (or now started) on the worker. */
class RebuildHandedOff {
  constructor(readonly rebuild: WorkerRebuild) {}
}

/** An initial integrity check, or a scanner draining before index replacement. */
class IntegrityHandedOff {
  constructor(readonly promise: Promise<void>) {}
}

let db: Database | null = null;
let dbPath = "";
let openPromise: Promise<RequestHistoryIndexMeta> | null = null;
let openPublication: LedgerPublication | undefined;
let manualRebuild: Promise<RequestHistoryIndexMeta> | null = null;
interface CarriedIndex {
  publication: LedgerPublication;
  archivedBytes: number;
  predecessorKey: string;
  successorKey: string;
  sourceBytes: number;
}
let carried: CarriedIndex | undefined;

let workerRebuild: WorkerRebuild | null = null;
let workerFailure: { at: number; error: unknown; consecutive: number } | null = null;
let workerFailureCooldownMs = WORKER_FAILURE_COOLDOWN_MS;
let workerRebuildMinBytes = REQUEST_HISTORY_WORKER_REBUILD_MIN_BYTES;
let maxAsyncRefreshBuilds = MAX_ASYNC_REFRESH_BUILDS;
let inlineRebuildMaxBytes = INLINE_REBUILD_MAX_BYTES;
let buildSequence = 0;
// Bumped by closeRequestHistoryIndex, so a rebuild finishing after a close is discarded.
let indexLifetime = 0;
let integrity = new RequestHistoryIntegrityMonitor();
let integrityDrain: Promise<void> | null = null;
let corruptHandle: Database | null = null;
let validatedBuildPath: string | null = null;

/** Test seam: replace integrity scheduling without leaving a scanner on an old file. */
export function setRequestHistoryIntegrityOptionsForTests(options?: RequestHistoryIntegrityOptions): void {
  closeRequestHistoryIndex();
  integrity = new RequestHistoryIntegrityMonitor(options);
}

function stopIntegrityScan(): Promise<void> | null {
  const pending = integrity.quiesce();
  if (pending && !integrityDrain) {
    const drained = pending.finally(() => {
      if (integrityDrain === drained) integrityDrain = null;
    });
    integrityDrain = drained;
  }
  return integrityDrain;
}

/** Never delete/rename a database that a cancelled scanner may still hold on Windows. */
function prepareIndexReplacement(): void {
  const pending = stopIntegrityScan();
  if (pending) throw new IntegrityHandedOff(pending);
}

/** Test seam: move the worker threshold; `undefined` restores the default. */
export function setRequestHistoryWorkerRebuildMinBytesForTests(bytes: number | undefined): void {
  workerRebuildMinBytes = bytes ?? REQUEST_HISTORY_WORKER_REBUILD_MIN_BYTES;
}

/** Test seam: the cooldown after a worker failure; `undefined` restores the default. */
export function setRequestHistoryWorkerFailureCooldownMsForTests(ms: number | undefined): void {
  workerFailureCooldownMs = ms ?? WORKER_FAILURE_COOLDOWN_MS;
}

/** Test seam: how many worker rebuilds one async refresh waits for; `undefined` restores the default. */
export function setRequestHistoryAsyncRefreshBuildsForTests(builds: number | undefined): void {
  maxAsyncRefreshBuilds = builds ?? MAX_ASYNC_REFRESH_BUILDS;
}

/** Test seam: the ledger size from which rebuilds never run inline; `undefined` restores the default. */
export function setRequestHistoryInlineRebuildMaxBytesForTests(bytes: number | undefined): void {
  inlineRebuildMaxBytes = bytes ?? INLINE_REBUILD_MAX_BYTES;
}

function indexDbPath(): string {
  const dir = getConfigDir();
  const path = historyIndexPath(dir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // The directory, not the file: uninstall then removes the WAL and build files beside the index.
  recordOwnedConfigPath(dir, dirname(path));
  return path;
}

function readIndexedMeta(dbHandle: Database): Omit<RequestHistoryIndexMeta, "dbPath"> {
  const asNumber = (key: string): number => {
    const value = metaValue(dbHandle, key);
    const parsed = value === null ? NaN : Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return {
    schemaVersion: asNumber(HISTORY_META_KEYS.schemaVersion) || HISTORY_SCHEMA_VERSION,
    sourceSize: asNumber(HISTORY_META_KEYS.sourceSize),
    sourceMtimeMs: asNumber(HISTORY_META_KEYS.sourceMtimeMs),
    indexedOffset: asNumber(HISTORY_META_KEYS.indexedOffset),
    indexedRows: asNumber(HISTORY_META_KEYS.indexedRows),
    builtAtMs: asNumber(HISTORY_META_KEYS.builtAtMs),
    lastError: metaValue(dbHandle, HISTORY_META_KEYS.lastError),
  };
}

function metaFor(dbHandle: Database): RequestHistoryIndexMeta {
  return { dbPath, ...readIndexedMeta(dbHandle), ...(carried && { rebuilding: true }) };
}

function sourceIdentity(): UsageLogRevision | null {
  return currentUsageLogRevision();
}

function readStoredMetaField(dbHandle: Database, key: string): string {
  return metaValue(dbHandle, key) ?? "";
}

export function sourceIdentityMatches(dbHandle: Database, revision: UsageLogRevision | null): boolean {
  const stored = readIndexedMeta(dbHandle);
  if (revision === null) return stored.sourceSize === 0;
  const storedPath = readStoredMetaField(dbHandle, HISTORY_META_KEYS.sourcePath);
  if (!storedPath) return false;
  // Compared as exact decimal strings; see UsageLogRevision for why ids are not Numbers.
  const storedDev = readStoredMetaField(dbHandle, HISTORY_META_KEYS.sourceDev);
  const storedIno = readStoredMetaField(dbHandle, HISTORY_META_KEYS.sourceIno);
  const storedBirthtimeMs = Number(readStoredMetaField(dbHandle, HISTORY_META_KEYS.sourceBirthtimeMs));
  return storedPath === revision.path
    && storedDev === revision.dev
    && storedIno === revision.ino
    && storedBirthtimeMs === Number(revision.birthtimeMs);
}

// After a removal fails, the same removal is not attempted again for this long: its retries sleep on
// the serving thread, and a file that can never be deleted (permissions) would otherwise repeat that
// stall on every refresh. The failure belongs to the file that failed: once the path is gone or holds
// another file, the memory of it is dropped.
const REMOVAL_COOLDOWN_MS = 60_000;
let removalCooldownMs = REMOVAL_COOLDOWN_MS;
interface RemovalFailure { at: number; error: unknown; required: boolean; identity: string | null }
const removalFailures = new Map<string, RemovalFailure>();

/** Test seam: the pause after a failed removal; `undefined` restores the default and forgets failures. */
export function setRequestHistoryRemovalCooldownForTests(ms: number | undefined): void {
  removalCooldownMs = ms ?? REMOVAL_COOLDOWN_MS;
  if (ms === undefined) removalFailures.clear();
}

type EntryLookup = { state: "absent" } | { state: "present"; identity: string } | { state: "unknown" };

/** Looks at the entry itself (a symlink is not followed): only `ENOENT` means it is gone. */
function lookupEntry(path: string): EntryLookup {
  try {
    const stat = lstatSync(path, { bigint: true });
    return { state: "present", identity: `${stat.dev}:${stat.ino}` };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "absent" } : { state: "unknown" };
  }
}

/** The remembered failure for `path` while its window is open and it still belongs to the file that failed. */
function activeRemovalFailure(path: string): RemovalFailure | undefined {
  const failure = removalFailures.get(path);
  if (!failure) return undefined;
  if (performance.now() - failure.at >= removalCooldownMs) {
    removalFailures.delete(path);
    return undefined;
  }
  const entry = lookupEntry(path);
  // Confirmed gone: nothing is left to fail on.
  if (entry.state === "absent") {
    removalFailures.delete(path);
    return undefined;
  }
  // An error is not absence: the failure holds until the window ends.
  if (entry.state === "unknown") return failure;
  // No identity was readable at failure time, so a present entry cannot be told apart from it: it is kept for the window.
  if (failure.identity === null) return failure;
  if (entry.identity === failure.identity) return failure;
  removalFailures.delete(path);
  return undefined;
}

function rememberRemovalFailure(path: string, failure: RemovalFailure): void {
  const now = performance.now();
  for (const [key, remembered] of removalFailures) {
    if (now - remembered.at >= removalCooldownMs) removalFailures.delete(key);
  }
  removalFailures.set(path, failure);
}

// The message reaches management API clients, so it carries neither the index path nor errno text;
// the original error stays in `cause` for the server-side warning.
function removalBusyError(failure: RemovalFailure): RequestHistoryIndexBusyError {
  const remainingSeconds = Math.max(1, Math.ceil((removalCooldownMs - (performance.now() - failure.at)) / 1000));
  return new RequestHistoryIndexBusyError("request-history index is being rebuilt", remainingSeconds, { cause: failure.error });
}

/** Refuse at once while a required removal of this index file is remembered as failed. */
function assertIndexRemovalNotCoolingDown(path: string): void {
  const failure = activeRemovalFailure(path);
  if (failure?.required) throw removalBusyError(failure);
}

/**
 * Remove the index file and its WAL side files. With `mustRemove`, a database file that survives the
 * retries throws the busy error: the caller would otherwise initialize over the old populated file.
 * A best-effort removal that failed is skipped silently until its window has passed.
 */
function removeIndexFiles(path: string, options: { mustRemove: boolean }): void {
  if (!options.mustRemove && activeRemovalFailure(path)) return;
  // Taken before the first unlink, so a file that replaces this one after a failure is not mistaken for it.
  const before = lookupEntry(path);
  const identity = before.state === "present" ? before.identity : null;
  // Windows: a partially-opened handle from a failed `new Database` can hold
  // the file briefly after the throw. Retry the unlink before recreating.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      for (const suffix of ["-wal", "-shm"] as const) {
        try { unlinkSync(`${path}${suffix}`); } catch { /* sidecar may not exist */ }
      }
      if (existsSync(path)) unlinkSync(path);
      removalFailures.delete(path);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        removalFailures.delete(path);
        return;
      }
      if (attempt === 4) {
        const failure: RemovalFailure = { at: performance.now(), error, required: options.mustRemove, identity };
        rememberRemovalFailure(path, failure);
        console.warn(`[request-history] an index file could not be removed (${(error as NodeJS.ErrnoException).code ?? "unknown"}); ${options.mustRemove ? "refreshes report it busy" : "removal is not retried"} for ${Math.round(removalCooldownMs / 1000)}s`);
        if (options.mustRemove) throw removalBusyError(failure);
        return;
      }
      Bun.sleepSync(50);
    }
  }
}

function destroyAndRecreate(path: string, reason: string): Database {
  prepareIndexReplacement();
  carried = undefined;
  if (db) {
    try { db.close(); } catch { /* already closed */ }
    db = null;
  }
  removeIndexFiles(path, { mustRemove: true });
  const fresh = new Database(path, { create: true });
  fresh.exec("PRAGMA journal_mode = WAL");
  fresh.exec(`PRAGMA journal_size_limit = ${HISTORY_WAL_SIZE_LIMIT_BYTES}`);
  fresh.exec("PRAGMA synchronous = NORMAL");
  fresh.exec("PRAGMA cache_size = -32768; PRAGMA temp_store = MEMORY");
  fresh.exec("PRAGMA busy_timeout = 0");
  resetAndCreateSchema(fresh);
  setMeta(fresh, HISTORY_META_KEYS.lastError, reason);
  db = fresh;
  corruptHandle = null;
  validatedBuildPath = null;
  return fresh;
}

function openIndexDb(): Database {
  if (integrityDrain) throw new IntegrityHandedOff(integrityDrain);
  const path = indexDbPath();
  if (db) return db;
  // Every open passes here, so a file that could not be removed is refused before SQLite or the
  // integrity check touches it again.
  assertIndexRemovalNotCoolingDown(path);
  const legacyPath = legacyHistoryIndexPath(getConfigDir());
  removeIndexFiles(legacyPath, { mustRemove: false });
  removeAbandonedBuilds(legacyPath);
  let handle: Database | undefined;
  try {
    handle = new Database(path, { create: true });
    handle.exec("PRAGMA journal_mode = WAL");
    handle.exec(`PRAGMA journal_size_limit = ${HISTORY_WAL_SIZE_LIMIT_BYTES}`);
    // The index is rebuilt from the ledger, so a power loss that drops its last commits costs a replay,
    // not data; FULL would sync the WAL on every commit on the serving thread.
    handle.exec("PRAGMA synchronous = NORMAL");
    handle.exec("PRAGMA cache_size = -32768; PRAGMA temp_store = MEMORY");
    handle.exec("PRAGMA busy_timeout = 0");
    // An index from another schema version is discarded by the first refresh. Applying this
    // version's DDL to it first would build new indexes over the old file on the event loop.
    const storedVersion = storedSchemaVersion(handle);
    if (storedVersion === null || storedVersion === String(HISTORY_SCHEMA_VERSION)) handle.exec(HISTORY_DDL);
    if (storedVersion === String(HISTORY_SCHEMA_VERSION)) {
      try {
        if (lstatSync(`${path}-wal`).size > HISTORY_WAL_SIZE_LIMIT_BYTES) {
          const startedAt = performance.now();
          handle.exec("PRAGMA wal_checkpoint(PASSIVE)");
          recordStorageWrite("routing_history", performance.now() - startedAt, false);
        }
      } catch { /* WAL absent or busy reader defers checkpoint */ }
    }
    if (storedVersion === null) {
      // Fresh database: record the schema version so the next refresh treats
      // it as current instead of destroying the file we just created.
      setMeta(handle, HISTORY_META_KEYS.schemaVersion, HISTORY_SCHEMA_VERSION);
      setMeta(handle, HISTORY_META_KEYS.indexedOffset, 0);
      setMeta(handle, HISTORY_META_KEYS.tailInOversizedRecord, "0");
      setMeta(handle, HISTORY_META_KEYS.indexedRows, 0);
      setMeta(handle, HISTORY_META_KEYS.builtAtMs, Date.now());
      setMeta(handle, HISTORY_META_KEYS.lastError, "created");
    }
  } catch (error) {
    // A partially-opened handle on a corrupt file can hold the OS lock on
    // Windows; close it before the destructive recreate.
    if (handle) {
      try { handle.close(); } catch { /* already unusable */ }
    }
    if (!isHistoryIndexCorruption(error)) throw error;
    handle = destroyAndRecreate(path, "unreadable database recreated");
  }
  dbPath = path;
  db = handle;
  if (validatedBuildPath === path) {
    integrity.acceptRebuilt(handle, path);
    validatedBuildPath = null;
  }
  return handle;
}

function storedSchemaVersion(dbHandle: Database): string | null {
  const hasMeta = dbHandle.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'").get();
  return hasMeta ? metaValue(dbHandle, HISTORY_META_KEYS.schemaVersion) : null;
}

function rejectCarriedIndex(): void {
  if (carried) stopIntegrityScan();
  carried = undefined;
}

function validCursor(offset: number, sourceBytes: number): boolean {
  return Number.isSafeInteger(offset) && offset >= 0 && offset <= sourceBytes;
}

/**
 * Only an already trusted handle may lend its predecessor coordinates. Nothing here updates SQLite, and nothing asks
 * the integrity monitor to inspect: that would start a periodic scan of a file about to be replaced.
 */
function canServePredecessor(handle: Database, publication: LedgerPublication, revision: UsageLogRevision): boolean {
  const cut = publication.adjacentCut;
  if (!cut || !integrity.trusts(handle, dbPath)) return false;
  const sourceBytes = cut.archivedBytes + cut.successorBytes;
  const source = readHistoryLedgerSource(handle, true);
  if (!Number.isSafeInteger(sourceBytes) || !validCursor(source.indexedOffset, sourceBytes)
    || source.identityKey !== cutPredecessorKey(publication, revision)) return false;
  carried ??= { publication, archivedBytes: cut.archivedBytes, predecessorKey: source.identityKey,
    successorKey: usageLogIdentityKey(revision), sourceBytes };
  return carried.publication === publication;
}

function carriedIndexTrusted(loan: CarriedIndex): boolean {
  return loan === carried && db !== null && integrity.trusts(db, dbPath);
}

/** Read in the same transaction as the locators, including a competing writer's watermark. */
function selectionSource(handle: Database): HistoryLedgerSource {
  if (!carried) return readHistoryLedgerSource(handle);
  const source = readHistoryLedgerSource(handle, true);
  if (source.identityKey !== carried.predecessorKey || !validCursor(source.indexedOffset, carried.sourceBytes)) {
    rejectCarriedIndex();
    throw new RequestHistoryIndexBusyError();
  }
  return { identityKey: carried.successorKey, indexedOffset: Math.max(0, source.indexedOffset - carried.archivedBytes), archivedBytes: carried.archivedBytes };
}

function ensureSchemaAndIdentity(dbHandle: Database, revision: UsageLogRevision | null): "ready" | "rebuilt" | "carried" {
  try {
    if (corruptHandle === dbHandle) {
      destroyAndRecreate(dbPath, "integrity check failed; index rebuilt");
      return "rebuilt";
    }
    const storedVersion = metaValue(dbHandle, HISTORY_META_KEYS.schemaVersion);
    if (storedVersion !== String(HISTORY_SCHEMA_VERSION)) {
      destroyAndRecreate(dbPath, `schema version ${storedVersion ?? "missing"} -> ${HISTORY_SCHEMA_VERSION}`);
      return "rebuilt";
    }
    if (!sourceIdentityMatches(dbHandle, revision)) {
      // A trim can replace the file before it installs the token that explains the replacement: keep the index until then.
      if (ledgerCutoverInFlight(getConfigDir)) throw new RequestHistoryIndexBusyError("request-history ledger is being trimmed");
      if (revision && revision.size >= workerRebuildMinBytes) {
        const publication = carried?.publication ?? currentLedgerPublication(getConfigDir);
        if (publication?.adjacentCut && canServePredecessor(dbHandle, publication, revision)) return "carried";
      }
      if (carried) rejectCarriedIndex();
      destroyAndRecreate(dbPath, "source identity changed; index rebuilt");
      return "rebuilt";
    }
    carried = undefined;
    const check = integrity.inspect(dbHandle, dbPath);
    if (check.state === "pending") throw new IntegrityHandedOff(check.promise);
    if (check.state === "unavailable") {
      throw new RequestHistoryIndexBusyError("request-history integrity check unavailable");
    }
    if (check.state === "corrupt") {
      corruptHandle = dbHandle;
      destroyAndRecreate(dbPath, "integrity check failed; index rebuilt");
      return "rebuilt";
    }
    return "ready";
  } catch (error) {
    if (!isHistoryIndexCorruption(error)) throw error;
    // A file that opens but is not actually SQLite (or is mid-corruption)
    // throws on the first statement; treat it as corrupt and rebuild.
    corruptHandle = dbHandle;
    integrity.markCorrupt(dbHandle);
    destroyAndRecreate(dbPath, "index unreadable; rebuilt");
    return "rebuilt";
  }
}

/**
 * An empty index for a missing ledger. Nothing here can ingest, so it is work of constant size. The
 * file is replaced, never emptied in place: dropping a populated index's tables frees every page
 * on the serving thread, work proportional to the index.
 */
function resetForMissingLedger(reason: string): Database {
  const fresh = destroyAndRecreate(dbPath, reason);
  recordSourceMeta(fresh, null);
  setMeta(fresh, HISTORY_META_KEYS.sourceSize, 0);
  setMeta(fresh, HISTORY_META_KEYS.builtAtMs, Date.now());
  integrity.acceptRebuilt(fresh, dbPath);
  return fresh;
}

/**
 * Rebuild the index of the ledger `revision` describes into a replacement file, ingesting up to the
 * size that revision captured; later appends arrive as a tail. A null revision means no ledger, so
 * there is nothing to ingest even if a file has appeared since the caller looked.
 */
function fullRebuild(reason: string, revision: UsageLogRevision | null): Database {
  if (revision === null) return resetForMissingLedger(reason);
  const fresh = destroyAndRecreate(dbPath, reason);
  recordSourceMeta(fresh, revision);
  const startedAt = performance.now();
  let inserted: number;
  try {
    inserted = ingestSourceTail(fresh, revision.path, { offset: 0, inOversizedRecord: false }, { expected: revision, endOffset: Number(revision.size) });
    recordStorageWrite("routing_history", performance.now() - startedAt, false);
  } catch (error) {
    recordStorageWrite("routing_history", performance.now() - startedAt, true);
    throw error;
  }
  const current = readIndexedMeta(fresh);
  setMeta(fresh, HISTORY_META_KEYS.indexedRows, inserted);
  setMeta(fresh, HISTORY_META_KEYS.indexedOffset, Math.max(current.indexedOffset, 0));
  setMeta(fresh, HISTORY_META_KEYS.builtAtMs, Date.now());
  integrity.acceptRebuilt(fresh, dbPath);
  return fresh;
}

/**
 * Start a worker rebuild of `revision`, or return null when no worker can be
 * spawned (the caller then rebuilds inline, as before #6990).
 */
function workerCoolingDown(): boolean {
  return workerFailure !== null && Date.now() - workerFailure.at < workerFailureCooldownMs;
}

function startWorkerRebuild(reason: string, revision: UsageLogRevision): WorkerRebuild | null {
  let job: RebuildJob;
  try {
    job = createRebuildJob();
  } catch {
    return null;
  }
  const lifetime = indexLifetime;
  // Taken in the turn that read `revision`, so the token and the revision describe the same ledger file.
  const publication = currentLedgerPublication(getConfigDir);
  const indexPath = dbPath || indexDbPath();
  const buildPath = buildFilePath(indexPath, process.pid, ++buildSequence);
  const rebuild: { job: RebuildJob; promise: Promise<void>; publication: LedgerPublication | undefined } = { job, promise: Promise.resolve(), publication };
  const lent = carried;
  const install = () => {
    if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
    // A trim replaced the ledger this build indexed; its offsets address the retired file.
    if (currentLedgerPublication(getConfigDir) !== publication || (lent && lent !== carried)) throw new RequestHistoryIndexStaleError("usage log was replaced while the index was built");
    installBuild(buildPath, indexPath);
    workerFailure = null;
  };
  rebuild.promise = job.build(indexPath, buildPath, reason, revision)
    .then(() => {
      // Only carried reads can keep an integrity scan active during this build.
      if (lent && lent === carried && lifetime === indexLifetime && currentLedgerPublication(getConfigDir) === publication) {
        const draining = stopIntegrityScan();
        if (draining) return draining.then(install);
      }
      install();
    })
    .catch((error: unknown) => {
      // A replaced ledger is retried at once; a close is nobody's failure.
      if (lifetime === indexLifetime && !(error instanceof RequestHistoryIndexStaleError)) {
        workerFailure = { at: Date.now(), error, consecutive: (workerFailure?.consecutive ?? 0) + 1 };
        // The only place the cause is printed: the busy answer clients get carries fixed text.
        const code = (error as { code?: unknown } | null)?.code;
        console.warn(`[request-history] background index rebuild failed (${typeof code === "string" || typeof code === "number" ? code : error instanceof Error ? error.constructor.name : typeof error})`);
      }
      throw error;
    })
    .finally(() => {
      if (workerRebuild === rebuild) workerRebuild = null;
      void job.afterExit(() => removeBuildFiles(buildPath));
    });
  // A rebuild started by the routing-time entry has no awaiting reader.
  rebuild.promise.catch(() => undefined);
  workerRebuild = rebuild;
  return rebuild;
}

/** Swap a complete worker build in for the current index file. */
function installBuild(buildPath: string, indexPath: string): void {
  prepareIndexReplacement();
  carried = undefined;
  if (db) {
    try { db.close(); } catch { /* already closed */ }
    db = null;
  }
  removeIndexFiles(indexPath, { mustRemove: false });
  renameSync(buildPath, indexPath);
  corruptHandle = null;
  validatedBuildPath = indexPath;
}

/**
 * Who is refreshing. Neither caller rebuilds a large ledger inline while a failed worker cools
 * down: an inline rebuild of a multi-GB ledger stalls every request on the event loop, so
 * readers report busy and the next refresh after the cooldown spawns a new worker.
 */
type RefreshCaller = "routing" | "reader";

/** Full rebuild, on the worker when the ledger is large enough to stall the event loop. */
function rebuildFromLedger(reason: string, caller: RefreshCaller): void {
  prepareIndexReplacement();
  const revision = sourceIdentity();
  const tooLargeInline = revision !== null && Number(revision.size) >= inlineRebuildMaxBytes;
  if (revision !== null && Number(revision.size) >= workerRebuildMinBytes) {
    const failure = workerFailure;
    // Repeated worker failures earn a reader an inline rebuild only where one is bounded; a larger
    // ledger waits out the cooldown like routing does, then tries a new worker.
    const inlineForReader = caller === "reader" && failure !== null
      && failure.consecutive >= WORKER_FAILURES_BEFORE_INLINE && !tooLargeInline;
    if (!inlineForReader) {
      if (failure !== null && workerCoolingDown()) {
        const remainingMs = workerFailureCooldownMs - (Date.now() - failure.at);
        // Fixed text for the same reason as a failed removal: the worker's message can name a path.
        throw new RequestHistoryIndexBusyError(
          "request-history index rebuild failed recently",
          Math.max(1, Math.ceil(remainingMs / 1000)),
          { cause: failure.error },
        );
      }
      const rebuild = startWorkerRebuild(reason, revision);
      if (rebuild) throw new RebuildHandedOff(rebuild);
    }
  }
  if (tooLargeInline) {
    throw new RequestHistoryIndexBusyError(
      "request-history index needs a worker rebuild of a ledger too large to rebuild inline",
      1,
    );
  }
  // Synchronous, and async readers share one refresh flight, so this runs once per flight. The
  // ingest stops at the size checked above; appends since then arrive as the next refresh's tail.
  fullRebuild(reason, revision);
  workerFailure = null;
}

/**
 * Ledger bytes one refresh may index in one synchronous pass; well above the 1 MiB indexed-row
 * ceiling. A routing-time read stops after one pass; a reader repeats passes with the serving
 * thread released between them (`refreshWaitingForWorker`).
 */
export const ROUTING_TAIL_INGEST_MAX_BYTES = 2 * 1024 * 1024;
/** One reader pass: above the indexed-row ceiling so a row always fits, small enough to stay short. */
export const READER_TAIL_PASS_BYTES = 2 * 1024 * 1024;

/** Give the serving thread at least as long as the pass just took, within these bounds. */
function pauseAfterReaderPass(passMs: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.min(500, Math.max(10, passMs))));
}

function refreshOnceLockedSync(caller: RefreshCaller, passBytes: number, limitOffset = Number.POSITIVE_INFINITY): RequestHistoryIndexMeta {
  if (carried && carried.publication !== currentLedgerPublication(getConfigDir)) rejectCarriedIndex();
  if (workerRebuild && !carried) {
    if (workerRebuild.publication !== currentLedgerPublication(getConfigDir)) throw new RequestHistoryIndexBusyError("request-history ledger changed while an index rebuild was running");
    throw new RebuildHandedOff(workerRebuild);
  }
  openIndexDb();
  const revision = sourceIdentity();
  let state = ensureSchemaAndIdentity(db!, revision);
  if (state === "carried" && revision) {
    // The old index serves only beside a rebuild that is running or just started, and never to routing-time health
    // scoring, whose evidence must not count archived rows. With no rebuild the previous path decides what follows.
    const rebuild = workerRebuild ?? (workerCoolingDown() ? null : startWorkerRebuild("published ledger cut", revision));
    if (rebuild) {
      if (caller === "routing") throw new RebuildHandedOff(rebuild);
      return metaFor(db!);
    }
    rejectCarriedIndex();
    destroyAndRecreate(dbPath, "source identity changed; index rebuilt");
    state = "rebuilt";
  }
  if (workerRebuild) throw new RebuildHandedOff(workerRebuild);
  if (state === "rebuilt") {
    rebuildFromLedger("rebuilt after identity/schema mismatch", caller);
    return metaFor(db!);
  }
  // A rebuild replaces the file, so no handle is held across one.
  const handle = db!;
  const current = readIndexedMeta(handle);
  if (revision === null) {
    // Source gone: the derived index must not outlive its canonical ledger.
    if (current.indexedRows > 0) resetForMissingLedger("source ledger missing; index reset");
    return metaFor(db!);
  }
  // One read of the offset and the oversized flag: the pass below compares the index against it.
  const baseline = readIngestBaseline(handle);
  const tailNextOffset = baseline.offset;
  if (Number(revision.size) < tailNextOffset) {
    // Truncated source: offsets no longer make sense.
    rebuildFromLedger("source truncated; index rebuilt", caller);
    return metaFor(db!);
  }
  // A reader whose pinned size is at or below the stored offset has nothing left to index; a pass
  // would only risk moving the watermark back.
  if (tailNextOffset < Number(revision.size) && tailNextOffset < limitOffset) {
    // Every pass indexes a bounded slice, so a backlog never stalls the serving thread: an
    // unbounded reader pass once indexed three days of ledger in one go and froze every request for
    // five minutes. A routing-time read leaves the rest for the next call; a reader loops.
    // A clean tail ingest proves the index is healthy: clear any earlier rebuild marker inside the
    // same SQLite transaction so status readers can distinguish rebuilds from tails.
    const startedAt = performance.now();
    try {
      ingestSourceTail(handle, revision.path, baseline, {
        expected: revision,
        endOffset: Math.min(tailNextOffset + passBytes, limitOffset),
        clearLastErrorOnInsert: true,
      });
      recordStorageWrite("routing_history", performance.now() - startedAt, false);
    } catch (error) {
      recordStorageWrite("routing_history", performance.now() - startedAt, true);
      throw error;
    }
  }
  return metaFor(handle);
}

function refreshLockedSync(caller: RefreshCaller, passBytes: number, limitOffset = Number.POSITIVE_INFINITY): RequestHistoryIndexMeta {
  try {
    return refreshOnceLockedSync(caller, passBytes, limitOffset);
  } catch (error) {
    // Retry a stale pass or a competing writer without treating the index as corrupt.
    if (error instanceof RequestHistoryIndexStaleError) throw new RequestHistoryIndexBusyError(error.message);
    if (isHistoryIndexContended(error)) throw new RequestHistoryIndexBusyError("request-history index has a competing writer");
    if (!isHistoryIndexCorruption(error)) throw error;
    if (db) {
      corruptHandle = db;
      integrity.markCorrupt(db);
    }
    if (carried && workerRebuild) {
      rejectCarriedIndex();
      throw new RebuildHandedOff(workerRebuild);
    }
    destroyAndRecreate(dbPath, "SQLite corruption; index rebuilt");
    rebuildFromLedger("SQLite corruption; index rebuilt", caller);
    return metaFor(db!);
  }
}

/**
 * Synchronous refresh for routing-time evidence reads (RI-06+). Never waits
 * for a worker rebuild: while one runs (this call may start it), throws
 * `RequestHistoryIndexBusyError`, which health scoring reads as unknown evidence.
 */
export function openRequestHistoryIndexSync(): RequestHistoryIndexMeta {
  if (manualRebuild) throw new RequestHistoryIndexBusyError();
  try {
    const passBytes = openPromise !== null ? ROUTING_TAIL_WHILE_ASYNC_MAX_BYTES : ROUTING_TAIL_INGEST_MAX_BYTES;
    return refreshLockedSync("routing", passBytes);
  } catch (error) {
    if (error instanceof RebuildHandedOff || error instanceof IntegrityHandedOff) throw new RequestHistoryIndexBusyError();
    throw error;
  }
}

async function refreshWaitingForWorker(fromManualRebuild = false): Promise<RequestHistoryIndexMeta> {
  const lifetime = indexLifetime;
  // The ledger (device, inode, size) as this flight began: no pass reads past that size, so appends
  // arriving as fast as passes finish belong to the next flight. A replaced or shrunk ledger resets it.
  let pin: { dev: string; ino: string; size: number } | undefined;
  let reachedOffset = -1;
  for (let builds = 0; ; ) {
    if (manualRebuild && !fromManualRebuild) {
      await manualRebuild;
      if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
      continue;
    }
    let handedOff: RebuildHandedOff;
    try {
      const passStartedAt = performance.now();
      const before = sourceIdentity();
      if (pin !== undefined && (before === null || before.dev !== pin.dev || before.ino !== pin.ino
        || Number(before.size) < pin.size)) {
        // Replaced or shrunk: the old pin and progress mean nothing now.
        pin = undefined;
        reachedOffset = -1;
      }
      if (pin === undefined && before !== null) pin = { dev: before.dev, ino: before.ino, size: Number(before.size) };
      const meta = refreshLockedSync("reader", READER_TAIL_PASS_BYTES, pin?.size);
      if (meta.rebuilding || pin === undefined || meta.indexedOffset >= pin.size) return meta;
      if (meta.indexedOffset < reachedOffset) reachedOffset = -1;
      // Oversized lines are skipped across passes, so only an unterminated tail shorter than a
      // pass makes none: an append still in flight.
      if (meta.indexedOffset === reachedOffset) return meta;
      reachedOffset = meta.indexedOffset;
      await pauseAfterReaderPass(performance.now() - passStartedAt);
      if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
      continue;
    } catch (error) {
      if (error instanceof IntegrityHandedOff) {
        await error.promise;
        if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
        continue;
      }
      if (!(error instanceof RebuildHandedOff)) throw error;
      handedOff = error;
    }
    // Only a refresh that needs yet another build hits the limit; one that
    // follows a successful build returns that index above.
    if (builds >= maxAsyncRefreshBuilds) throw new RequestHistoryIndexBusyError();
    let failure: unknown = null;
    await handedOff.rebuild.promise.catch((error: unknown) => { failure = error ?? new Error("rebuild failed"); });
    builds += 1;
    if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
    if (failure !== null && builds >= maxAsyncRefreshBuilds) throw failure;
  }
}

/**
 * Open (and refresh) the index. Single-flight: concurrent callers share one
 * refresh, and wait for a worker rebuild without blocking the event loop.
 * Missing/corrupt index or ledger state is repaired or reflected in the
 * returned meta; a close during a rebuild rejects with
 * `RequestHistoryIndexClosedError`.
 */
export function openRequestHistoryIndex(): Promise<RequestHistoryIndexMeta> {
  if (openPromise && openPublication !== currentLedgerPublication(getConfigDir)) {
    return Promise.reject(new RequestHistoryIndexBusyError("request-history ledger changed while an index refresh was running"));
  }
  if (!openPromise) {
    openPublication = currentLedgerPublication(getConfigDir);
    const pending = refreshWaitingForWorker().finally(() => {
      if (openPromise === pending) openPromise = null;
    });
    openPromise = pending;
  }
  return openPromise;
}

onSpendLedgerOwnerReleased(closeRequestHistoryIndex);

export function closeRequestHistoryIndex(): void {
  indexLifetime += 1;
  carried = undefined;
  stopIntegrityScan();
  corruptHandle = null;
  validatedBuildPath = null;
  const rebuild = workerRebuild;
  workerRebuild = null;
  workerFailure = null;
  // The rebuild's own settlement removes its build files once the thread exits.
  if (rebuild) void rebuild.job.dispose();
  if (db) {
    try { db.close(); } catch { /* ignore */ }
    db = null;
  }
  openPromise = null;
  manualRebuild = null;
}

/** Force a full rebuild from the canonical ledger (CLI / tests). */
export function rebuildRequestHistoryIndex(): Promise<RequestHistoryIndexMeta> {
  if (!manualRebuild) {
    const pending = rebuildManually(indexLifetime).finally(() => {
      if (manualRebuild === pending) manualRebuild = null;
    });
    manualRebuild = pending;
  }
  return manualRebuild;
}

async function rebuildManually(lifetime: number): Promise<RequestHistoryIndexMeta> {
  const draining = stopIntegrityScan();
  if (draining) await draining;
  if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
  while (workerRebuild) await workerRebuild.promise.catch(() => undefined);
  if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
  try {
    openIndexDb();
    const revision = sourceIdentity();
    if (revision !== null && Number(revision.size) >= workerRebuildMinBytes) {
      workerFailure = null;
      const rebuild = startWorkerRebuild("manual rebuild requested", revision);
      if (rebuild) {
        try {
          await rebuild.promise;
          if (lifetime !== indexLifetime) throw new RequestHistoryIndexClosedError();
          return refreshWaitingForWorker(true);
        } catch (error) {
          // A close is final; any other worker failure falls back to the inline rebuild below.
          if (lifetime !== indexLifetime || error instanceof RequestHistoryIndexClosedError) throw error;
        }
        openIndexDb();
        return metaFor(fullRebuild("manual rebuild requested", sourceIdentity()));
      }
    }
    return metaFor(fullRebuild("manual rebuild requested", revision));
  } catch (error) {
    if (isHistoryIndexContended(error)) {
      throw new RequestHistoryIndexBusyError("request-history index has a competing writer");
    }
    throw error;
  }
}

function queryRows(
  handle: Database,
  filters: RequestHistoryFilters,
  cursor: HistoryCursor | null,
  limit: number,
  archivedBytes: number,
): { rows: HistoryRowLocator[]; fetched: number } {
  const where: string[] = [];
  const values: Array<string | number> = [];
  const add = (clause: string, value: string | number) => {
    where.push(clause);
    values.push(value);
  };
  if (archivedBytes) add("byte_offset >= ?", archivedBytes);
  if (filters.provider !== undefined) add("provider = ?", filters.provider);
  if (filters.model !== undefined) add("model = ?", filters.model);
  // Rows store the bounded encoded form, so the lookup value must be encoded the
  // same way — short selectors encode to themselves and still match verbatim.
  if (filters.requestedModel !== undefined) add("requested_model = ?", encodePersistedRequestedModel(filters.requestedModel));
  if (filters.status !== undefined) add("status = ?", filters.status);
  if (filters.conversationId !== undefined) add("conversation_id = ?", filters.conversationId);
  if (filters.surface !== undefined) add("surface = ?", filters.surface);
  if (filters.inboundProtocol !== undefined) add("inbound_protocol = ?", filters.inboundProtocol);
  if (filters.apiKeyId !== undefined) add("api_key_id = ?", filters.apiKeyId);
  if (filters.profileId !== undefined) add("profile_id = ?", filters.profileId);
  if (filters.fallback !== undefined) add("fallback = ?", filters.fallback ? 1 : 0);
  if (filters.workload !== undefined) add("workload = ?", filters.workload);
  if (filters.clientHost !== undefined) add("client_host = ?", filters.clientHost);
  if (filters.clientAddress !== undefined) add("client_address = ?", filters.clientAddress);
  if (filters.harness !== undefined) add("client = ?", filters.harness);
  if (filters.harnessSession !== undefined) add("harness_session_id = ?", filters.harnessSession);
  if (filters.from !== undefined) add("timestamp >= ?", filters.from);
  if (cursor && (filters.to === undefined || cursor.t <= filters.to)) {
    where.push("(timestamp, request_id) < (?, ?)");
    values.push(cursor.t, cursor.i);
  } else if (filters.to !== undefined) add("timestamp <= ?", filters.to);
  const innerOrder = "ORDER BY timestamp DESC, request_id DESC LIMIT ?";
  const outerOrder = "ORDER BY timestamp DESC, requestId DESC LIMIT ?";
  const select = (clauses: string[]) =>
    `SELECT byte_offset AS byteOffset, byte_length AS byteLength, request_id AS requestId, timestamp FROM requests${clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : ""} ${innerOrder}`;
  // `undeclared` is one equality branch per source, each walking (workload_source, timestamp DESC)
  // in order, merged by a final sort of at most limit+1 rows per branch. An IN list would seek but
  // then sort every matching row, which is most of the table when few callers declare a workload.
  const rows = (filters.undeclared
    ? handle.query(`${UNDECLARED_WORKLOAD_SOURCES.map(() => `SELECT * FROM (${select(["workload_source = ?", ...where])})`).join(" UNION ALL ")} ${outerOrder}`)
      .all(...UNDECLARED_WORKLOAD_SOURCES.flatMap(source => [source, ...values, limit + 1]), limit + 1)
    : handle.query(select(where)).all(...values, limit + 1)) as HistoryRowLocator[];
  return { rows, fetched: rows.length };
}

function requireDb(): Database {
  const handle = db;
  if (!handle) throw new Error("request-history index is not open");
  return handle;
}

/** Invalidate only the live generation, including errors from routing's synchronous reads. */
export function reportRequestHistoryCorruption(error: unknown, handle: Database): boolean {
  if (!isHistoryIndexCorruption(error)) return false;
  if (db === handle) {
    carried = undefined;
    corruptHandle = handle;
    integrity.markCorrupt(handle);
  }
  return true;
}

/** Read-only operations may retry once after repair; ordinary SQLite failures propagate. */
export async function withRequestHistoryRead<T>(read: (handle: Database, meta: RequestHistoryIndexMeta) => T): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const publication = currentLedgerPublication(getConfigDir);
    const meta = await openRequestHistoryIndex();
    if (currentLedgerPublication(getConfigDir) !== publication) {
      if (attempt > 0) throw new RequestHistoryIndexBusyError("request-history ledger changed while it was read");
      continue;
    }
    // The swap landed between the refresh and this read: the metadata describes the other index, so refresh again.
    if (!!meta.rebuilding !== !!carried) {
      if (attempt > 0) throw new RequestHistoryIndexBusyError();
      continue;
    }
    const handle = requireDb();
    try {
      return read(handle, meta);
    } catch (error) {
      if (!reportRequestHistoryCorruption(error, handle) || attempt > 0) throw error;
    }
  }
}

/** What one read selected, with the ledger the index says its locators address. */
interface SelectedHistory<S> {
  selected: S;
  loan: CarriedIndex | undefined;
  meta: RequestHistoryIndexMeta;
  source: HistoryLedgerSource;
}

/**
 * Select locators from SQLite, release that read, then hydrate them from the ledger. A ledger that no
 * longer matches the index discards the whole answer, refreshes the index once and retries; a second
 * mismatch is the busy answer the routes already map to 503, never a partial page or a false 404.
 */
export async function withHydratedHistoryRead<S, T>(
  select: (handle: Database, archivedBytes: number) => S,
  use: (
    selected: SelectedHistory<S>,
    hydrate: (locators: readonly HistoryRowLocator[]) => Promise<Array<PersistedUsageEntry | null>>,
  ) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const publication = currentLedgerPublication(getConfigDir);
    // One read transaction, so the locators and the ledger identity they address come from the same
    // snapshot; it ends here, before any ledger I/O.
    const snapshot = await withRequestHistoryRead((handle, meta): SelectedHistory<S> => handle.transaction(
      (): SelectedHistory<S> => ({ selected: select(handle, carried?.archivedBytes ?? 0), meta, source: selectionSource(handle), loan: carried }),
    ).deferred());
    const projectDiagnostics = upstreamDiagnosticLogProjection();
    try {
      const answer = await use(snapshot, locators => hydrateHistoryRows(locators, snapshot.source, projectDiagnostics));
      if (currentLedgerPublication(getConfigDir) !== publication) throw new HistoryLedgerMismatchError("usage log was replaced while the answer was built");
      // The rebuilt index was installed, or the old one lost trust, while this answer was built: read again.
      if (snapshot.loan && !carriedIndexTrusted(snapshot.loan)) {
        if (attempt > 0) throw new RequestHistoryIndexBusyError();
        continue;
      }
      return answer;
    } catch (error) {
      if (!(error instanceof HistoryLedgerMismatchError)) throw error;
      if (snapshot.loan && publication === currentLedgerPublication(getConfigDir)) {
        if (snapshot.loan === carried) rejectCarriedIndex();
        throw new RequestHistoryIndexBusyError();
      }
      if (attempt > 0) throw new RequestHistoryIndexBusyError("request-history ledger changed while it was read");
    }
  }
}

export async function queryRequestHistory(
  filters: RequestHistoryFilters,
  rawCursor: string | null | undefined,
  pageSize: number | undefined,
): Promise<RequestHistoryPage> {
  const cursor = decodeHistoryCursor(rawCursor);
  if (rawCursor !== null && rawCursor !== undefined && cursor === null) {
    throw new InvalidCursorError();
  }
  const limit = Math.min(
    Math.max(1, Math.trunc(pageSize ?? REQUEST_HISTORY_DEFAULT_PAGE_SIZE)),
    REQUEST_HISTORY_MAX_PAGE_SIZE,
  );
  return withHydratedHistoryRead(
    (handle, archivedBytes) => queryRows(handle, filters, cursor, limit, archivedBytes),
    async ({ selected: { rows, fetched }, meta }, hydrate) => {
      const hasMore = fetched > limit;
      // The lookahead row only proves there is another page; it is never read from the ledger.
      const pageRows = rows.slice(0, limit);
      const entries = (await hydrate(pageRows)).filter((entry): entry is PersistedUsageEntry => entry !== null);
      let nextCursor: string | undefined;
      if (hasMore && pageRows.length > 0) {
        const last = pageRows[pageRows.length - 1]!;
        nextCursor = encodeHistoryCursor({ t: last.timestamp, i: last.requestId });
      }
      return { rows: entries, ...(nextCursor ? { nextCursor } : {}), hasMore, meta };
    },
  );
}

export async function requestHistoryRowById(requestId: string): Promise<PersistedUsageEntry | null> {
  const pending = openPromise;
  const observedSize = pending ? Number(sourceIdentity()?.size ?? 0) : 0;
  const read = () => withHydratedHistoryRead(
    (handle, archivedBytes) => handle.query(
      `SELECT byte_offset AS byteOffset, byte_length AS byteLength, request_id AS requestId, timestamp FROM requests WHERE request_id = ?${archivedBytes ? " AND byte_offset >= ?" : ""}`,
    ).get(requestId, ...(archivedBytes ? [archivedBytes] : [])) as HistoryRowLocator | null,
    async ({ selected, meta }, hydrate) => {
      const row = selected ? (await hydrate([selected]))[0] : null;
      if (!row && meta.rebuilding) throw new RequestHistoryIndexBusyError();
      return row ?? null;
    },
  );
  const row = await read();
  return row === null && pending && (await pending).indexedOffset < observedSize ? read() : row;
}

export async function requestHistoryIndexStatus(): Promise<RequestHistoryIndexMeta> {
  return openRequestHistoryIndex();
}

/**
 * Raw handle for analytics-style queries. Callers must await
 * `openRequestHistoryIndex()` first; the handle is valid until
 * `closeRequestHistoryIndex()`.
 */
export function requestHistoryDb(): Database {
  if (!db) throw new Error("request-history index is not open");
  return db;
}
