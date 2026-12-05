/**
 * Derived candidate index for filtered usage queries (#7846).
 *
 * `usage.jsonl` stays the only authority. This module maintains a rebuildable SQLite
 * projection that records, per complete ledger row, its byte offset and the few fields a
 * filtered `GET /api/usage` selects on: timestamp, API-key id, client/surface/admission
 * labels, and one row per provider/model attribution the row can match. A filtered query
 * asks the index which rows qualify, then re-reads and normalizes only those rows.
 *
 * Crash and multi-process contract:
 * - Rows belong to a generation. Meta names the one published generation; readers only ever
 *   select rows of that generation, bounded by the published byte offset.
 * - A rebuild stages a fresh generation and publishes it in one short transaction that
 *   re-checks the generation it started from. Nothing deletes another writer's staged rows
 *   while it is still ingesting; only a successful publish prunes other generations. An
 *   interrupted rebuild therefore leaves the previously published generation intact, so a
 *   crash can never turn a complete projection into a complete-looking zero.
 * - An append writes into the published generation and publishes its new offset, digest,
 *   counts and span in the same transaction. A crash mid-append leaves rows beyond the
 *   published offset, which readers ignore and the next append replays idempotently.
 * - Two writers that stage concurrently get distinct generations, so neither can mix the
 *   other's rows. The loser's publish is fenced out and it retries against the winner.
 * - Metadata is written by one transaction; there is no window where the cursor, digest,
 *   counts and span describe different scans.
 *
 * Bounds and identity:
 * - Ingest reuses `scanUsageLedgerCooperatively`, so the 1 MiB row ceiling, the 1 MiB
 *   chunk, the cooperative yield, the opened-EOF snapshot boundary, and the
 *   path/dev/inode/birthtime identity with its 64 KiB boundary digest all stay owned by the
 *   ledger scanner rather than being re-implemented here.
 * - A replaced, truncated, or same-size rewritten ledger rebuilds the projection. Rows are
 *   only ever appended to the projection; the ledger is never truncated or rewritten.
 * - An index that disagrees with the ledger (a recorded offset no longer frames a complete
 *   row) is discarded and rebuilt rather than served partially.
 * - A file at the index path that is not this projection is never modified, and a passive
 *   management read never creates, writes or registers anything.
 *
 * Rebuild cost: the initial build normalizes every row once. It is cooperative, so the
 * event loop yields between chunks, and it is persisted, so a restart does not repeat it.
 * The projection stores offsets and keys, not row bodies, which keeps it far smaller than
 * the ledger it indexes. A nonselective filter (no provider/model/key, `client=all`,
 * `device=all`) still has to normalize every row in its window; the index makes the
 * selection exact, not sublinear.
 */
import { constants as sqliteConstants, Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfigDir } from "../config";
import { HISTORY_DIR_NAME } from "../routing/history/schema";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { didRunOptionalShutdownHooks } from "../lib/optional-shutdown-hooks";
import { isPassiveRead } from "../lib/passive-read";
import { assertPrivateSqliteEntryOrMissing, assertPrivateSqliteSidecars, preparePrivateSqliteDatabase, SQLITE_SIDECAR_SUFFIXES, UnsafeSqlitePathError } from "../lib/private-sqlite-path";
import { hardenSecretPath } from "../lib/windows-secret-acl";
import { baseProviderLabel } from "../providers/label";
import { currentUsageLogRevision, usageLogIdentityKey, usageLogRevisionKey, type PersistedUsageEntry, type UsageLogRevision } from "./log";
import { readUsageLedgerRowsAtOffsets, scanUsageLedgerCooperatively, UsageLedgerRebuildRequiredError, type UsageLedgerScanResult } from "./ledger-scanner";
import { currentLedgerPublication, ledgerCutoverInFlight, type LedgerPublication } from "./ledger-publication";
import { filterIndexCutProof } from "./adjacent-cut-read";
import { usageCandidateStatements } from "./filter-index-candidate-plan";
import {
  allocateGeneration,
  classifyDatabase,
  copySurvivingRowsBatch,
  ensureSchema,
  errorCode,
  generationIdOf,
  generationRowsBelow,
  generationTimestampSpan,
  isBusyError,
  isCorruptError,
  META_KEYS,
  META_TABLE,
  metaNumber,
  metaText,
  publishedGenerationId,
  readMeta,
  resetForFullIndexRebuild,
  hasCurrentStamp,
  schemaIsCurrent,
  tableNames,
  USAGE_FILTER_INDEX_SCHEMA_VERSION,
  UsageFilterIndexForeignError,
  USAGE_FILTER_INDEX_SCHEMA_STAMP,
  UsageFilterIndexSchemaRefusedError,
  writeMetaStatements,
  type IndexMeta,
} from "./filter-index-schema";
import { trackBackgroundWork } from "../lib/background-work";
import { closeUsageFilterIndexReader, inReadTransaction, releaseStaleUsageFilterIndexReader, withUsageFilterIndexReader } from "./filter-index-reader";
import type { UsageSourceFields, UsageSourceFilter } from "./source-filter";
import { noteUsageRevision, setDestructiveUsageRevisionListener, usageRevisionIsDestructive } from "./revision-observation";
import { usageAttributions } from "./summary";
import type { UsageTimeWindow } from "./time-range";

export { USAGE_FILTER_INDEX_SCHEMA_VERSION, UsageFilterIndexForeignError };
/** The schema version is part of the name, so a new version is a new file and none is ever replaced in place. */
export const USAGE_FILTER_INDEX_DB_FILENAME = `usage-filter-index-v${USAGE_FILTER_INDEX_SCHEMA_VERSION}.sqlite`;
/** Rows per SQLite transaction during ingest; also the peak pending-row allocation. */
export const USAGE_FILTER_INDEX_INSERT_BATCH = 500;
const MAX_REFRESH_ATTEMPTS = 3;
// SQLite's busy handler blocks the thread, so the wait stays short and contention is retried
// asynchronously instead of parking the event loop behind another writer. A single ingest batch
// or publish holds the write lock for a few milliseconds.
const SQLITE_BUSY_TIMEOUT_MS = 250;
/** Bound on the WAL file SQLite keeps after a checkpoint resets it. */
const RETAINED_WAL_LIMIT_BYTES = 4 * 1024 * 1024;
const BATCH_BUSY_RETRIES = 3;
const BATCH_BUSY_RETRY_MS = 5;
// Contention is retried briefly and then degrades to the streaming read, which answers the same
// request from the ledger. A longer wait only holds a dashboard request (and, through SQLite's
// synchronous busy timeout, the event loop) behind another writer.
const INDEX_READ_RETRY_DELAYS_MS = [10, 25, 50] as const;

/** Reading `usage.jsonl` itself failed; this is not an index problem and must not be hidden. */
export class UsageFilterIndexSourceError extends Error {
  constructor(readonly sourceError: unknown) {
    super("usage ledger could not be read for the filtered usage index");
    this.name = "UsageFilterIndexSourceError";
  }
}

/** The config directory changed while a refresh was running; the projection must not mix homes. */
export class UsageFilterIndexHomeChangedError extends Error {
  constructor() {
    super("usage filter index home changed during a refresh");
    this.name = "UsageFilterIndexHomeChangedError";
  }
}

/**
 * A candidate page could not be read from the index after the reader was handed out. The
 * projection cannot serve this query, so the caller streams the ledger instead of failing.
 */
export class UsageFilterIndexPageError extends Error {
  constructor(readonly pageError: unknown) {
    super("usage filter index candidate page could not be read");
    this.name = "UsageFilterIndexPageError";
  }
}

/**
 * A retained filtered projection read this generation. A full rebuild replaces every offset,
 * so a projection from an older generation must be discarded even when the file identity and
 * size are unchanged.
 */
export interface UsageFilterIndexSnapshot {
  revision: UsageLogRevision | null;
  identityKey: string;
  generation: string;
  indexedOffset: number;
  processedThroughDigest: string;
  indexedRows: number;
  /** Whole-ledger diagnostics, monotonic across appends and reset by a rebuild. */
  invalidRows: number;
  oversizedRows: number;
  minTimestamp: number | null;
  maxTimestamp: number | null;
  /** Full-file ingest passes this process has run for this home; the initial build counts. */
  ingestPasses: number;
  /** Rows this call ingested; a rebuild reports every row. */
  ingestedRows: number;
}

export interface UsageFilterIndexQuery {
  provider: string | null;
  model: string | null;
  apiKeyId: string | null;
  clientAddress?: string | null;
  sourceFilter?: UsageSourceFilter;
  configuredApiKeyIds?: readonly string[];
  window?: UsageTimeWindow;
  /** Inclusive lower bound: the byte after the last row already folded in. */
  afterOffset?: number;
  /**
   * Refresh only by ingesting appended rows. Anything that would take a full ingest (a requested
   * rebuild, another file, a shrink, a rewrite, an ingest already running) throws
   * {@link UsageFilterIndexRebuildNeededError} instead, so a request never pays for it.
   */
  extendOnly?: true;
  /** Answer {@link UsageFilterIndexObsoleteIngestError} instead of declining when an ingest from before a cutover holds the index. */
  busyOnObsoleteIngest?: true;
}

/**
 * An ingest that started before a cutover still owns the index, and this caller started after it: it must not
 * join that ingest or start a second scan beside it, so it asks to be retried. The same answer covers a ledger a trim
 * has replaced before installing the cutover that explains it. Reaches only a query that set
 * `busyOnObsoleteIngest`; any other query treats the same moment as a changed view.
 */
export class UsageFilterIndexObsoleteIngestError extends Error {
  constructor() {
    super("usage filter index ingest predates a ledger cutover");
    this.name = "UsageFilterIndexObsoleteIngestError";
  }
}

/** Answering would take a full index ingest, which only a background build may run. */
export class UsageFilterIndexRebuildNeededError extends Error {
  constructor() {
    super("usage filter index needs a full rebuild");
    this.name = "UsageFilterIndexRebuildNeededError";
  }
}

export interface UsageFilterCandidateRead {
  snapshot: UsageFilterIndexSnapshot;
  /** Number of candidates returned by pages consumed so far. */
  candidateRows: number;
  /** Returns the next bounded page of ascending row-start offsets. */
  nextPage(): number[];
  /**
   * The next page of at most {@link CANDIDATE_PAGE_SIZE} physical indexed rows by ascending offset, as
   * projected source fields, without reading `usage.jsonl`. The caller applies the window, so a page
   * can hold no row in it and only `done` ends; each page re-checks schema and generation validity.
   */
  nextIndexedRows(): { rows: UsageSourceFields[]; done: boolean };
  /**
   * Retires this reader; the shared connection stays open for every other reader. Pages are not read
   * from one long snapshot: each `nextPage()` borrows the connection and re-checks schema and
   * generation inside its own short transaction.
   */
  close(): void;
}

/** `candidateRows` counts selected ledger rows, not SQLite index entries examined. */
export interface UsageFilterQueryStats {
  totalRows: number;
  /** Rows selected for this call; an append selects only the rows after its retained cursor. */
  candidateRows: number;
  /** Whether those rows are the whole candidate set or only the appended suffix. */
  scope: "rebuild" | "append" | "unchanged";
  ingestedRows: number;
  ingestPasses: number;
}

export interface UsageFilterIndexTestHooks {
  /**
   * Runs after a rebuild has staged its rows and before the publish transaction. Throwing
   * simulates a crash at that boundary; the hook also lets a test publish from a second
   * connection to exercise the generation fence.
   */
  beforePublish?: (info: {
    dbPath: string;
    stagedGeneration: string;
    publishedGeneration: string;
  }) => void | Promise<void>;
  /** Runs after a publish committed, before the caller reads the projection. */
  afterPublish?: (info: { dbPath: string; generation: string }) => void | Promise<void>;
  /** Runs when the background reclaimer met another writer's lock, before its back-off. */
  afterReclaimBusy?: (info: { dbPath: string }) => void;
  /** Runs after each committed batch of an ingest (rebuild or append), before the next one starts. */
  afterIngestBatch?: (info: { dbPath: string; generation: string }) => void;
  /** Runs after a staging generation registered its lease, before its first row. */
  afterStagingRegistered?: (info: { dbPath: string; generation: string }) => void | Promise<void>;
  /** Runs inside the staging transaction, between the registry and lease writes. */
  betweenStagingWrites?: (info: { dbPath: string; generation: string }) => void;
  /** Runs after a reclamation pre-check, before its write transaction takes the lock. */
  betweenReclaimCheckAndLock?: (info: { dbPath: string; candidates: string[] }) => void;
  /** Runs after a refresh, before the candidate select reads the projection. */
  afterRefresh?: (info: { dbPath: string }) => void;
  /** Runs when a read met another writer's lock, before its back-off and retry. */
  beforeBusyRetry?: (info: { dbPath: string; attempt: number }) => void;
  /**
   * Runs instead of the real back-off before a retry, with the delay the caller would use.
   * Returning `true` means the hook supplied the wait; a test can then advance its own clock
   * instead of racing a real timer. Returning nothing keeps the production delay.
   */
  beforeRetryDelay?: (info: { dbPath: string; attempt: number; delayMs: number }) => boolean | void;
}

/** `publication` is the token the flight started under: a caller under another one neither joins nor starts a second ingest. */
let ingestFlight: { path: string; promise: Promise<UsageFilterIndexSnapshot>; publication: LedgerPublication | undefined; scope: RefreshScope } | null = null;
const ingestPassesByPath = new Map<string, number>();
const rebuildRequestedPaths = new Set<string>();
/** Index paths whose kept sidecars this process has already registered for uninstall. */
const sidecarOwnershipChecked = new Set<string>();
const legacyUsageFilterIndexSweepDone = new Set<string>();
let testHooks: UsageFilterIndexTestHooks | null = null;

export function usageFilterIndexPath(configDir: string): string {
  return `${configDir.replace(/[\\/]+$/, "")}/${HISTORY_DIR_NAME}/${USAGE_FILTER_INDEX_DB_FILENAME}`;
}

export function sweepLegacyVersionedFilterIndexes(dir: string, indexDir: string = join(dir, HISTORY_DIR_NAME)): void {
  if (legacyUsageFilterIndexSweepDone.has(dir)) return;
  legacyUsageFilterIndexSweepDone.add(dir);
  const removeSqlite = (base: string) => {
    for (const suffix of ["", ...SQLITE_SIDECAR_SUFFIXES]) {
      try { rmSync(`${base}${suffix}`, { force: true }); } catch { /* best effort */ }
    }
  };
  for (let version = 7; version <= USAGE_FILTER_INDEX_SCHEMA_VERSION; version += 1) {
    removeSqlite(join(dir, `usage-filter-index-v${version}.sqlite`));
    if (version < USAGE_FILTER_INDEX_SCHEMA_VERSION) removeSqlite(join(indexDir, `usage-filter-index-v${version}.sqlite`));
  }
}

function indexPathForCurrentHome(): string {
  return usageFilterIndexPath(getConfigDir());
}

/**
 * The current home's index path for a read that never creates it, or null when it is missing. The
 * reader owner is told first, so a handle kept for a removed file or another home closes here even
 * though this read returns before it would borrow.
 */
function existingIndexPath(): string | null {
  const path = indexPathForCurrentHome();
  releaseStaleUsageFilterIndexReader(path);
  return existsSync(path) ? path : null;
}

/**
 * Keep the WAL and shared-memory sidecars after the last connection closes.
 *
 * SQLite's default deletes both on the final close, so every filtered query created and removed two
 * entries in the config directory. On Windows that churn is not free: the config directory's ACL
 * memo is keyed on its change time, so the next config load re-ran icacls over the directory, the
 * inherited-ACE rewrite moved usage.jsonl's ChangeTime, and both the usage aggregate and this
 * index then rebuilt from the whole ledger. macOS's system SQLite already persists WAL; this makes
 * every platform behave that way. Read-only connections never delete the sidecars, so only the
 * connections that can write set it, and only after the file classified as this projection: a
 * foreign WAL database keeps SQLite's default and leaves nothing behind.
 *
 * No refresh forces a checkpoint: a TRUNCATE after every refresh was a synchronous full-WAL
 * write on the serving thread, including for refreshes that changed nothing. SQLite checkpoints
 * automatically at 1000 frames, and the 4 MiB limit is the size the WAL file is truncated back to
 * when a checkpoint lets it restart, not a cap: a reader holding a read transaction keeps SQLite
 * from restarting the log, so the WAL grows past the limit until that reader releases. Commits
 * stay visible to new readers throughout.
 */
function keepWalSidecars(db: Database): void {
  db.fileControl(sqliteConstants.SQLITE_FCNTL_PERSIST_WAL, 1);
  db.exec(`PRAGMA journal_size_limit = ${RETAINED_WAL_LIMIT_BYTES}`);
}

/**
 * Register the WAL sidecars that now persist beside this projection.
 *
 * Creation registers the sidecar names up front, but an existing file skips that: a 0-byte
 * projection left by a crash between the private create and the first open, or one whose names
 * were never recorded. Its sidecars now persist and would otherwise survive uninstall. Called only
 * after the file classified as this projection and WAL mode is on, so every sidecar present is
 * this database's own. Sidecars appear only once SQLite has used the WAL, so the path is
 * remembered only when both exist and were offered for registration; until then each open checks.
 */
function registerKeptSidecars(dir: string, path: string): void {
  if (sidecarOwnershipChecked.has(path)) return;
  // The same crash leaves the projection file itself unrecorded; it is this projection now.
  recordOwnedConfigPath(dir, path);
  let present = 0;
  for (const suffix of ["-wal", "-shm"] as const) {
    const sidecar = `${path}${suffix}`;
    if (!existsSync(sidecar)) continue;
    recordOwnedConfigPath(dir, sidecar);
    present += 1;
  }
  if (present === 2) sidecarOwnershipChecked.add(path);
}

/**
 * What a read-only look finds at the current index name. Looking first means a refused file is
 * never opened read-write, whose last close would checkpoint into it. A file whose stamp cannot be
 * read is refused, never a reason to open it for writing; only contention is retried.
 */
function peekIndexFile(path: string, requireCompleteSchema: boolean): "fresh" | "current" | "foreign" | "refused" | "walStateMissing" {
  try {
    return withUsageFilterIndexReader(path, db => {
      // Before classifying, which reads any failure as "not ours": a WAL database whose sidecars are
      // gone cannot be opened read-only at all, and that is a different answer from a foreign file.
      try {
        db.query("SELECT COUNT(*) FROM sqlite_master").get();
      } catch (error) {
        // Any other failure is for the classification below to call foreign.
        if (errorCode(error) === "SQLITE_CANTOPEN" || isBusyError(error)) throw error;
      }
      const classification = classifyDatabase(db);
      if (classification !== "ours") return classification;
      if (!hasCurrentStamp(db)) return "refused";
      return requireCompleteSchema && !schemaIsCurrent(db) ? "refused" : "current";
    });
  } catch (error) {
    if (isBusyError(error)) throw error;
    return errorCode(error) === "SQLITE_CANTOPEN" ? "walStateMissing" : "refused";
  }
}

/**
 * `busyTimeoutMs` precedes the first read; background work passes 0, since SQLite's busy wait is a synchronous sleep.
 *
 * No file is ever replaced: a file at this name stamped with anything but this build's version is
 * never repaired, never has its schema or rows written and is never deleted; SQLite itself may create
 * or checkpoint its `-wal`/`-shm` when it is opened, including through the read-only look, and this
 * build does not prevent that. An empty file is initialized. `extendOnly` can never create or repair: it
 * accepts only an existing, complete, current file (one without its WAL sidecars is not one) through a
 * non-creating open, and reports `UsageFilterIndexRebuildNeededError` for everything else so the
 * background build does the work.
 */
function openIndexForWrite(dir: string, path: string, busyTimeoutMs = SQLITE_BUSY_TIMEOUT_MS, extendOnly = false): Database {
  // After the shutdown sweep nothing may create, repair or write the projection, whatever asked.
  if (didRunOptionalShutdownHooks()) throw new Error("usage filter index is shut down");
  const existed = existsSync(path);
  // A handle kept for a file that was unlinked must not outlive the file this open is about to create.
  if (!existed) releaseStaleUsageFilterIndexReader(path);
  if (extendOnly) {
    // A WAL database without its sidecars cannot be opened read-only, and the look at it would
    // recreate them; extend-only reports it before any SQLite open and leaves the repair to the build.
    if (existed && ["-wal", "-shm"].some(suffix => !existsSync(`${path}${suffix}`))) throw new UsageFilterIndexRebuildNeededError();
    if (!existed || peekIndexFile(path, true) !== "current") throw new UsageFilterIndexRebuildNeededError();
    // Existing and private, or it is not ours to extend; nothing here may create a file.
    if (!assertPrivateSqliteEntryOrMissing(path)) throw new UsageFilterIndexRebuildNeededError();
    assertPrivateSqliteSidecars(path);
  } else if (existed) {
    const peeked = peekIndexFile(path, false);
    if (peeked === "foreign") throw new UsageFilterIndexForeignError();
    if (peeked === "refused") throw new UsageFilterIndexSchemaRefusedError();
    // "walStateMissing" (a crash cleanup or a restore that copied only the main file) falls through:
    // this is the build's own versioned file, and one read-write open recreates its sidecars. The
    // private-file checks below still apply, and the stamp is judged on that handle exactly as usual.
    if (peeked === "walStateMissing") closeUsageFilterIndexReader();
  }
  if (!extendOnly) {
    const indexDir = dirname(path);
    mkdirSync(indexDir, { recursive: true, mode: 0o700 });
    recordOwnedConfigPath(dir, indexDir);
    preparePrivateSqliteDatabase(path);
  }
  sweepLegacyVersionedFilterIndexes(dir, dirname(path));
  let db: Database;
  try {
    db = new Database(path, { create: !extendOnly });
  } catch (error) {
    // The file vanished between the look and the open; extend-only never creates it.
    if (extendOnly && !existsSync(path)) throw new UsageFilterIndexRebuildNeededError();
    throw error;
  }
  try {
    // Before the first read: another process creating or writing the projection holds its lock
    // for a moment, and that must wait (then retry), never read as a foreign file.
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    const classification = classifyDatabase(db);
    if (classification === "foreign") throw new UsageFilterIndexForeignError();
    if (extendOnly && classification !== "ours") throw new UsageFilterIndexRebuildNeededError();
    if (classification === "ours") {
      // Rechecked on the writable handle: another process may have stamped the file since the look.
      if (!hasCurrentStamp(db)) throw new UsageFilterIndexSchemaRefusedError();
      if (extendOnly && !schemaIsCurrent(db)) throw new UsageFilterIndexRebuildNeededError();
    } else {
      // Only an empty database can still choose its vacuum mode, so it is set before journal mode or any table.
      db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    }
    keepWalSidecars(db);
    if (!existed) {
      // Register only names this module is about to create; an existing sidecar may belong to
      // something else and is never adopted.
      recordOwnedConfigPath(dir, path);
      for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
        const sidecar = `${path}${suffix}`;
        if (!existsSync(sidecar)) recordOwnedConfigPath(dir, sidecar);
      }
      if (process.platform !== "win32") {
        try { chmodSync(path, 0o600); } catch { /* platform may ignore chmod */ }
      }
      hardenSecretPath(path, { required: false });
    }
    db.exec("PRAGMA journal_mode = WAL");
    // The index is a projection of the append-only ledger and records the offset it covers in the same
    // database, so a power loss that drops the last commits drops them together and the ingest replays
    // them. FULL would sync the WAL on every commit, on the serving thread.
    db.exec("PRAGMA synchronous = NORMAL");
    registerKeptSidecars(dir, path);
    ensureSchema(db, classification);
    return db;
  } catch (error) {
    try { db.close(); } catch { /* already closed */ }
    throw error;
  }
}

/** Sidecars inherit the database's mode on creation; re-assert it after the first write. */
function hardenSidecars(path: string): void {
  if (process.platform === "win32") return;
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    try { chmodSync(`${path}${suffix}`, 0o600); } catch { /* not created yet */ }
  }
}

/** A generation's public token and the integer key SQLite rows carry; only the pair identifies it. */
interface GenerationKey {
  generationId: number;
  generation: string;
}

/**
 * Inside a write transaction: this token still owns this id. A repair that recreates the registry
 * can reissue an id to another generation, and a writer that kept the old one must abort rather
 * than write rows under a stranger's key.
 */
function assertGenerationRegistered(db: Database, { generationId, generation }: GenerationKey): void {
  const registered = db.query("SELECT 1 AS present FROM usage_filter_index_generations WHERE generation_id = ? AND generation = ?")
    .get(generationId, generation) !== null;
  if (!registered) throw new UsageLedgerRebuildRequiredError("content_changed");
}

interface IngestResult {
  scan: UsageLedgerScanResult;
  rows: number;
  minTimestamp: number | null;
  maxTimestamp: number | null;
}

async function ingest(
  db: Database,
  target: GenerationKey,
  startAtBytes: number,
  expected: { identityKey: string; digest: string } | null,
  onBatch?: () => void,
): Promise<IngestResult> {
  const insertRow = db.prepare(
    "INSERT OR REPLACE INTO usage_rows (generation_id, byte_offset, timestamp, api_key_id, client, surface, admission_kind, client_address, unattributable) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const insertAttribution = db.prepare(
    "INSERT OR REPLACE INTO usage_attributions (generation_id, byte_offset, provider, model) VALUES (?, ?, ?, ?)",
  );
  const writeBatch = (batch: Array<{ offset: number; entry: PersistedUsageEntry }>): void => {
    for (const { offset, entry } of batch) {
      // Normalization preserves hand-edited rows with a missing or non-numeric timestamp and
      // a missing model. A null timestamp is selected without a window and excluded by one,
      // exactly as the accumulator treats it.
      const timestamp = Number.isFinite(entry.timestamp) ? entry.timestamp : null;
      let attributions: ReturnType<typeof usageAttributions> = [];
      try {
        attributions = usageAttributions(entry);
      } catch {
        attributions = [];
      }
      const attributable = attributions.filter(attribution =>
        typeof attribution.provider === "string" && typeof attribution.model === "string");
      insertRow.run(
        target.generationId,
        offset,
        timestamp,
        entry.apiKeyId ?? null,
        entry.client ?? null,
        entry.surface ?? null,
        entry.admissionKind ?? null,
        entry.clientAddress ?? null,
        attributable.length === 0 ? 1 : 0,
      );
      for (const attribution of attributable) {
        // Keys are derived from the same attribution helper the accumulator filters with, so
        // the index can over-select but never reject a row the exact filter would keep.
        insertAttribution.run(
          target.generationId,
          offset,
          baseProviderLabel(attribution.provider).toLowerCase(),
          attribution.model.toLowerCase(),
        );
      }
    }
  };
  /**
   * Commit one batch under `BEGIN IMMEDIATE`.
   *
   * A deferred `BEGIN` that later upgrades can fail with SQLITE_BUSY without consulting the
   * busy handler, which is exactly the shape two concurrent rebuilds produce. Taking the write
   * lock up front makes the handler apply, and the short synchronous retry rides out a batch
   * another process is committing.
   */
  const commit = (batch: Array<{ offset: number; entry: PersistedUsageEntry }>): void => {
    for (let attempt = 0; ; attempt += 1) {
      db.exec("BEGIN IMMEDIATE");
      try {
        assertGenerationRegistered(db, target);
        writeBatch(batch);
        db.exec("COMMIT");
        onBatch?.();
        return;
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* the transaction never started */ }
        if (!isBusyError(error) || attempt >= BATCH_BUSY_RETRIES) throw error;
        Bun.sleepSync(BATCH_BUSY_RETRY_MS);
      }
    }
  };
  let pending: Array<{ offset: number; entry: PersistedUsageEntry }> = [];
  let rows = 0;
  let minTimestamp: number | null = null;
  let maxTimestamp: number | null = null;
  let callbackError: unknown = null;
  try {
    let scan: UsageLedgerScanResult;
    try {
      scan = await scanUsageLedgerCooperatively({
        startAtBytes,
        ...(expected
          ? { expectedIdentityKey: expected.identityKey, expectedProcessedThroughDigest: expected.digest }
          : {}),
        onEntry(entry, offset) {
          try {
            pending.push({ offset, entry });
            rows += 1;
            if (Number.isFinite(entry.timestamp)) {
              if (minTimestamp === null || entry.timestamp < minTimestamp) minTimestamp = entry.timestamp;
              if (maxTimestamp === null || entry.timestamp > maxTimestamp) maxTimestamp = entry.timestamp;
            }
            if (pending.length >= USAGE_FILTER_INDEX_INSERT_BATCH) {
              commit(pending);
              pending = [];
            }
          } catch (error) {
            // An index write failure is not a ledger read failure; keep it classified as one.
            callbackError = error;
            throw error;
          }
        },
      });
    } catch (error) {
      if (error instanceof UsageLedgerRebuildRequiredError) throw error;
      if (callbackError !== null) throw callbackError;
      // A ledger read failure is the authoritative read failing, not the index: surface it.
      throw new UsageFilterIndexSourceError(error);
    }
    if (pending.length > 0) commit(pending);
    return { scan, rows, minTimestamp, maxTimestamp };
  } finally {
    insertRow.finalize();
    insertAttribution.finalize();
  }
}

function ingestPassesFor(path: string): number {
  return ingestPassesByPath.get(path) ?? 0;
}

function bumpIngestPasses(path: string): number {
  const next = ingestPassesFor(path) + 1;
  ingestPassesByPath.set(path, next);
  return next;
}

function snapshotFrom(meta: IndexMeta, ingestedRows: number, ingestPasses: number): UsageFilterIndexSnapshot {
  return {
    revision: meta.revision,
    identityKey: usageLogIdentityKey(meta.revision),
    generation: meta.generation,
    indexedOffset: meta.indexedOffset,
    processedThroughDigest: meta.digest,
    indexedRows: meta.indexedRows,
    invalidRows: meta.invalidRows,
    oversizedRows: meta.oversizedRows,
    minTimestamp: meta.minTimestamp,
    maxTimestamp: meta.maxTimestamp,
    ingestPasses,
    ingestedRows,
  };
}

function earlier(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.min(left, right);
}

function later(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.max(left, right);
}

/** Whether the process that staged a generation is still running. EPERM means it exists. */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

/**
 * Record the writer that owns a staging generation.
 *
 * The lease is written before the first staged row and removed with the rows, so a generation
 * with rows but no lease cannot belong to a live writer. Reclamation uses the recorded pid as
 * owner evidence; a timestamp alone never deletes a generation whose writer is alive.
 */
function beginStaging(db: Database, path: string, generation: string): number {
  // Registry and lease must become visible together: a reclaimer that saw the registry row
  // without the lease would treat a live writer's generation as abandoned.
  db.exec("BEGIN IMMEDIATE");
  try {
    const now = Date.now();
    const generationId = allocateGeneration(db, generation, now);
    testHooks?.betweenStagingWrites?.({ dbPath: path, generation });
    db.query(
      "INSERT OR REPLACE INTO usage_filter_index_writers (generation_id, pid, started_at, heartbeat_at) VALUES (?, ?, ?, ?)",
    ).run(generationId, process.pid, now, now);
    db.exec("COMMIT");
    return generationId;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the close releases the lock */ }
    throw error;
  }
}

const LEASE_OWNER = "EXISTS (SELECT 1 FROM usage_filter_index_generations g WHERE g.generation_id = ? AND g.generation = ?)";

function heartbeatLease(db: Database, { generationId, generation }: GenerationKey): void {
  db.query(`UPDATE usage_filter_index_writers SET heartbeat_at = ? WHERE generation_id = ? AND ${LEASE_OWNER}`)
    .run(Date.now(), generationId, generationId, generation);
}

/** Guarded by the pair, so a lease under a reissued id is never ended by its former holder. */
function endLease(db: Database, { generationId, generation }: GenerationKey): void {
  db.query(`DELETE FROM usage_filter_index_writers WHERE generation_id = ? AND ${LEASE_OWNER}`)
    .run(generationId, generationId, generation);
}

interface RetiredGenerationCandidate {
  generationId: number;
  generation: string;
}

/** Removable generations: registered, not published, and not leased by a live writer (staging leases before its first row). */
function retiredGenerationCandidates(db: Database, published: string): { candidates: RetiredGenerationCandidate[]; orphanLease: boolean } {
  const generations = db.query(
    "SELECT g.generation_id AS generationId, g.generation AS generation, w.pid AS pid FROM usage_filter_index_generations g LEFT JOIN usage_filter_index_writers w ON w.generation_id = g.generation_id",
  ).all() as Array<{ generationId: number; generation: string; pid: number | null }>;
  const candidates = generations
    .filter(entry => entry.generation !== published && (entry.pid === null || !processAlive(entry.pid)))
    .map(({ generationId, generation }) => ({ generationId, generation }));
  // A lease whose generation is no longer registered cannot belong to a live writer, because
  // registration and the lease commit together.
  const orphanLease = db.query(
    "SELECT 1 AS present FROM usage_filter_index_writers w WHERE NOT EXISTS (SELECT 1 FROM usage_filter_index_generations g WHERE g.generation_id = w.generation_id) LIMIT 1",
  ).get() !== null;
  return { candidates, orphanLease };
}

/** Rows removed per table per transaction: one batch costs milliseconds, never a whole generation. */
const RECLAIM_BATCH_ROWS = 2_000;
let reclaimRun: { path: string; promise: Promise<void> } | null = null;
let reclaimAgain = false;

/**
 * Remove retired, failed and abandoned generations in the background, one bounded primary-key batch
 * per table per committed transaction: a whole-generation DELETE under the write lock stalled the
 * event loop for seconds (1.7 s, 1.3 s and a 1.3 s COMMIT on a 725,946-row index).
 */
function scheduleRetiredGenerationReclaim(dir: string, path: string): void {
  if (reclaimRun?.path === path) {
    reclaimAgain = true;
    return;
  }
  const run: { path: string; promise: Promise<void> } = { path, promise: Promise.resolve() };
  // Tracked: the run holds the index open for writing, and a teardown that removes the home has to wait for it (Windows refuses to delete an open file).
  run.promise = trackBackgroundWork("usage-filter-index-reclaim", new Promise<void>(resolve => setTimeout(resolve, 0))
    .then(() => reclaimUntilDone(dir, path, () => reclaimRun === run))
    .catch(error => {
      console.warn(`[usage] retired usage index rows could not be reclaimed yet: ${error instanceof Error ? error.message : String(error)}`);
    })
    .finally(() => {
      if (reclaimRun !== run) return;
      reclaimRun = null;
      if (reclaimAgain) {
        reclaimAgain = false;
        scheduleRetiredGenerationReclaim(dir, path);
      }
    }));
  reclaimRun = run;
}

const RECLAIM_BUSY_FIRST_DELAY_MS = 50;
const RECLAIM_BUSY_MAX_DELAY_MS = 2_000;

/** Another writer's lock is transient: retry with capped backoff, connection closed and no transaction open while waiting. */
async function reclaimUntilDone(dir: string, path: string, current: () => boolean): Promise<void> {
  for (let delay = RECLAIM_BUSY_FIRST_DELAY_MS; current(); delay = Math.min(delay * 2, RECLAIM_BUSY_MAX_DELAY_MS)) {
    try {
      await reclaimRetiredGenerations(dir, path, current);
      return;
    } catch (error) {
      if (!isBusyError(error)) throw error;
      testHooks?.afterReclaimBusy?.({ dbPath: path });
      await new Promise<void>(resolve => setTimeout(resolve, delay).unref?.());
    }
  }
}

async function reclaimRetiredGenerations(dir: string, path: string, current: () => boolean): Promise<void> {
  let db: Database | undefined;
  let batches: Generator<void, void, Database> | undefined;
  try {
    while (current() && getConfigDir() === dir && existsSync(path)) {
      // Resuming a batch may use the existing index, never create or repair a replacement.
      db ??= openIndexForWrite(dir, path, 0, batches !== undefined);
      batches ??= reclaimBatches(db);
      if (batches.next(db).done) return;
      if (process.platform === "win32") {
        db.close();
        db = undefined;
      }
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  } finally {
    db?.close();
  }

  /** Each yield is after a committed batch, with no statement or transaction borrowed across it. */
  function* reclaimBatches(db: Database): Generator<void, void, Database> {
    for (;;) {
      const { candidates, orphanLease } = retiredGenerationCandidates(db, metaText(db, META_KEYS.generation));
      if (candidates.length === 0 && !orphanLease) break;
      testHooks?.betweenReclaimCheckAndLock?.({ dbPath: path, candidates: candidates.map(candidate => candidate.generation) });
      for (const { generationId, generation } of candidates) {
        db.exec("BEGIN IMMEDIATE");
        try {
          // Rechecked under the write lock: a lease or a publish may have landed since the check above.
          const registered = db.query("SELECT 1 AS present FROM usage_filter_index_generations WHERE generation_id = ? AND generation = ?")
            .get(generationId, generation) !== null;
          const lease = db.query("SELECT pid FROM usage_filter_index_writers WHERE generation_id = ?")
            .get(generationId) as { pid: number } | null;
          if (registered && generation !== metaText(db, META_KEYS.generation) && !(lease && processAlive(lease.pid))) {
            const rows = db.query(
              "DELETE FROM usage_rows WHERE generation_id = ? AND byte_offset IN (SELECT byte_offset FROM usage_rows WHERE generation_id = ? ORDER BY byte_offset LIMIT ?)",
            ).run(generationId, generationId, RECLAIM_BATCH_ROWS).changes;
            // Bounded by attribution rows (the whole key): one ledger row can carry thousands.
            const attributions = db.query(
              "DELETE FROM usage_attributions WHERE generation_id = ? AND (byte_offset, provider, model) IN (SELECT byte_offset, provider, model FROM usage_attributions WHERE generation_id = ? ORDER BY byte_offset, provider, model LIMIT ?)",
            ).run(generationId, generationId, RECLAIM_BATCH_ROWS).changes;
            if (rows === 0 && attributions === 0) {
              endLease(db, { generationId, generation });
              db.query("DELETE FROM usage_filter_index_generations WHERE generation_id = ?").run(generationId);
            }
          }
          db.exec("COMMIT");
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch { /* the close releases the lock */ }
          throw error;
        }
        db = yield;
      }
      if (orphanLease) {
        db.query(
          "DELETE FROM usage_filter_index_writers WHERE NOT EXISTS (SELECT 1 FROM usage_filter_index_generations g WHERE g.generation_id = usage_filter_index_writers.generation_id)",
        ).run();
      }
    }
    yield* returnFreePages(db);
  }
}

/** Free pages a bounded vacuum step returns to the filesystem; one step is a few milliseconds, never a whole backlog. */
const VACUUM_STEP_PAGES = 64;

function freelistCount(db: Database): number {
  return (db.query("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count;
}

/**
 * Deleting rows only frees pages inside the file. In incremental auto-vacuum mode they leave it one
 * bounded step per turn, outside any publish or delete transaction, until none are left or a step
 * returns nothing. Another writer's lock surfaces as a busy error and the caller's backoff retries.
 */
function* returnFreePages(db: Database): Generator<void, void, Database> {
  let released = false;
  for (let free = freelistCount(db); free > 0;) {
    db.exec(`PRAGMA incremental_vacuum(${VACUUM_STEP_PAGES})`);
    const remaining = freelistCount(db);
    if (remaining >= free) break;
    released = true;
    free = remaining;
    db = yield;
  }
  if (released) db.exec("PRAGMA wal_checkpoint(PASSIVE)");
}

/** Resolves once no reclamation is scheduled or running; for tests and benchmarks. */
export async function settleUsageFilterIndexReclaimForTests(): Promise<void> {
  while (reclaimRun) await reclaimRun.promise;
}

/** The watermark a publish must still be standing on: the generation and its cursor. */
interface PublishFence {
  generation: string;
  indexedOffset: number;
  /** A full ingest's `source_invalidations` at its start; publication is refused if it moved. */
  invalidations?: number;
}

/**
 * Run `write` with the WAL synced at commit. The level cannot change inside a transaction, so the
 * caller wraps the whole transaction or autocommit statement, and NORMAL returns on every path.
 */
function withDurableCommit<T>(db: Database, write: () => T): T {
  db.exec("PRAGMA synchronous = FULL");
  try {
    return write();
  } finally {
    db.exec("PRAGMA synchronous = NORMAL");
  }
}

/**
 * Publish one consistent meta snapshot, fenced on the watermark the writer started from.
 *
 * The fence covers the generation and its cursor: a stale append that started at an older offset
 * must not publish over a newer one, because that would regress the cursor and hide the rows in
 * between until the next read. Returns false when another writer moved the watermark first; the
 * caller then discards its staging set and retries. Pruning other generations happens here,
 * inside the fence, and never while they may still be the rows another writer is ingesting.
 */
function publish(
  db: Database,
  fence: PublishFence,
  next: IndexMeta,
  target: GenerationKey,
): boolean {
  // A replacement generation must survive a reboot before another process trusts a ledger that shrank and
  // regrew; an append only extends rows the ledger can replay.
  return fence.invalidations !== undefined
    ? withDurableCommit(db, () => publishFenced(db, fence, next, target))
    : publishFenced(db, fence, next, target);
}

function publishFenced(
  db: Database,
  fence: PublishFence,
  next: IndexMeta,
  target: GenerationKey,
): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.query("SELECT 1 AS present FROM usage_filter_index_generations WHERE generation_id = ? AND generation = ?")
      .get(target.generationId, target.generation) === null
      || metaText(db, META_KEYS.generation) !== fence.generation
      || metaNumber(db, META_KEYS.indexedOffset) !== fence.indexedOffset
      || (fence.invalidations !== undefined && sourceInvalidations(db) !== fence.invalidations)) {
      db.exec("ROLLBACK");
      return false;
    }
    writeMetaStatements(db, next);
    // The replaced generation keeps its registry row with no lease (the retirement record); its rows
    // are reclaimed in bounded batches after this commit, never in it.
    endLease(db, target);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the close releases the lock */ }
    throw error;
  }
}

function assertHomeUnchanged(dir: string): void {
  if (getConfigDir() !== dir) throw new UsageFilterIndexHomeChangedError();
}

/**
 * Generation validity lives in the index database, so restarted, peer and passive readers agree. An
 * append is judged by size and boundary digest, blind to a shrink another cache saw before regrowth:
 * every writer-owned observer of a destructive change (`revision-observation.ts`) increments
 * `source_invalidations`, and a full ingest publishes the count it started under, fenced, as
 * `validated_invalidations`; equal counts mean valid. Until its increment commits the observer declines
 * too (`pendingInvalidations`); a passive read only marks it, with `home`, for the next writer to record.
 */
const pendingInvalidations = new Map<string, { ticket: number; home?: string }>();
/**
 * What this process last saw of the live ledger for one index path: `observed`, the baseline; the
 * shortest sample no metadata has been compared with yet; and the generation a ticket declined (null
 * while a ticket issued before any metadata read is unbound, undefined when none was issued).
 */
interface LiveObservation {
  observed: UsageLogRevision;
  unresolved: UsageLogRevision | null;
  declined: string | null | undefined;
}
const liveObservations = new Map<string, LiveObservation>();
let invalidationTicket = 0;

function sourceInvalidations(db: Database): number {
  return metaNumber(db, META_KEYS.sourceInvalidations);
}

function generationValidated(path: string, meta: IndexMeta): boolean {
  // Both counters come from the one metadata read, so they describe a single snapshot.
  return meta.validatedInvalidations === meta.sourceInvalidations && !pendingInvalidations.has(path);
}

/** The pager and flight guard: work that began under another publication belongs to a retired ledger. */
function assertPublicationHeld(dir: string | (() => string), held: LedgerPublication | undefined): void {
  if (currentLedgerPublication(dir) !== held) throw new UsageLedgerRebuildRequiredError("content_changed");
}

function recordSourceInvalidation(revision: UsageLogRevision | null): void {
  if (!revision) return;
  const dir = dirname(revision.path); // the observed ledger's home, not necessarily this process's
  const path = usageFilterIndexPath(dir);
  if (!existsSync(path)) return; // no index yet: its first ingest reads the file as it is now
  const ticket = ++invalidationTicket;
  // A passive read opens no write connection and schedules nothing: the mark waits for a writer.
  pendingInvalidations.set(path, isPassiveRead() ? { ticket, home: dir } : { ticket });
  if (!isPassiveRead()) persistSourceInvalidation(dir, path, ticket, RECLAIM_BUSY_FIRST_DELAY_MS);
}

function persistSourceInvalidation(dir: string, path: string, ticket: number, delayMs: number): void {
  const pending = pendingInvalidations.get(path)?.ticket;
  if (pending === undefined || pending < ticket) return; // superseded by a replacement
  try {
    const db = openIndexForWrite(dir, path, 0);
    try {
      // Durable on return: after a reboot, a ledger that shrank and regrew could otherwise look valid.
      withDurableCommit(db, () => db.query(`INSERT INTO ${META_TABLE} (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`)
        .run(META_KEYS.sourceInvalidations));
    } finally { db.close(); }
    if (pendingInvalidations.get(path)?.ticket === ticket) pendingInvalidations.delete(path);
  } catch (error) {
    if (!isBusyError(error)) {
      // Left pending: this process keeps declining the generation until it publishes a replacement.
      console.warn(`[usage] a destructive usage log change could not be recorded in the filter index: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    setTimeout(() => persistSourceInvalidation(dir, path, ticket, Math.min(delayMs * 2, RECLAIM_BUSY_MAX_DELAY_MS)), delayMs).unref?.();
  }
}

setDestructiveUsageRevisionListener(recordSourceInvalidation);

/** A cut `filterIndexCutProof` proved: the bytes it archived and the live file the prior generation moves onto. */
interface CutCarry {
  archivedBytes: number;
  live: UsageLogRevision;
}

/** Copy the prior generation's rows that survive a cut into `target`, moved down by the archived bytes, one ingest-sized batch per turn. */
async function carryRows(db: Database, prior: IndexMeta, target: GenerationKey, archivedBytes: number, onBatch: () => void): Promise<number> {
  const source = generationIdOf(db, prior.generation);
  if (source === null) throw new UsageLedgerRebuildRequiredError("content_changed");
  let copied = 0;
  for (let after = archivedBytes - 1; ;) {
    const batch = db.transaction(() => {
      assertGenerationRegistered(db, target);
      return copySurvivingRowsBatch(db, {
        source, target: target.generationId, archivedBytes, below: prior.indexedOffset, after, limit: USAGE_FILTER_INDEX_INSERT_BATCH,
      });
    }).immediate();
    copied += batch.rows;
    onBatch();
    if (batch.last === null) break;
    after = batch.last;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  // A generation that lost rows would be carried into a complete-looking one: every row it counts must be accounted for.
  if (copied + generationRowsBelow(db, source, archivedBytes) !== prior.indexedRows) throw new UsageLedgerRebuildRequiredError("content_changed");
  return copied;
}

/**
 * Stage and publish a replacement generation from the whole ledger. With `carry`, the staged generation instead
 * starts as the prior generation's rows the cut kept, moved down by the archived bytes, and the ingest starts at the
 * moved watermark, where the scanner checks the prior boundary digest against the successor's bytes: nothing before
 * it is read. A successor that fails that check throws `UsageLedgerRebuildRequiredError` and the caller rebuilds.
 */
async function rebuild(
  db: Database,
  dir: string,
  path: string,
  prior: IndexMeta,
  carry?: CutCarry,
): Promise<UsageFilterIndexSnapshot | null> {
  // A destructive change seen now is recorded before the count this ingest is validated against.
  const publication = currentLedgerPublication(dir);
  noteUsageRevision(currentUsageLogRevision());
  const validatedAgainst = sourceInvalidations(db);
  const pendingAtStart = pendingInvalidations.get(path)?.ticket;
  // The proof judged `prior`'s counters: an invalidation recorded or pending since then voids it.
  if (carry && (validatedAgainst !== prior.sourceInvalidations || pendingAtStart !== undefined)) throw new UsageLedgerRebuildRequiredError("content_changed");
  const staging = randomUUID();
  const stagingKey: GenerationKey = { generationId: beginStaging(db, path, staging), generation: staging };
  let published = false;
  try {
    await testHooks?.afterStagingRegistered?.({ dbPath: path, generation: staging });
    const onBatch = (): void => {
      // A cutover retires this ingest's file: stop now rather than read it to the end only to decline publishing.
      if (currentLedgerPublication(dir) !== publication) throw new UsageLedgerRebuildRequiredError("content_changed");
      heartbeatLease(db, stagingKey);
      testHooks?.afterIngestBatch?.({ dbPath: path, generation: staging });
    };
    // The tail first: its scan verifies the successor at the moved watermark before anything is copied.
    const result = await ingest(db, stagingKey, carry ? prior.indexedOffset - carry.archivedBytes : 0,
      carry ? { identityKey: usageLogIdentityKey(carry.live), digest: prior.digest } : null, onBatch);
    const carried = carry ? await carryRows(db, prior, stagingKey, carry.archivedBytes, onBatch) : 0;
    const span = carry ? generationTimestampSpan(db, stagingKey.generationId) : result;
    const next: IndexMeta = {
      schemaVersion: USAGE_FILTER_INDEX_SCHEMA_STAMP,
      generation: staging,
      revision: result.scan.revision,
      indexedOffset: result.scan.processedThroughBytes,
      digest: result.scan.processedThroughDigest,
      indexedRows: carried + result.rows,
      // A carry starts at zero: the proof admits no invalid or oversized row in what it copied.
      invalidRows: result.scan.invalidRows,
      oversizedRows: result.scan.oversizedRows,
      minTimestamp: span.minTimestamp,
      maxTimestamp: span.maxTimestamp,
      validatedInvalidations: validatedAgainst,
      sourceInvalidations: validatedAgainst,
      anomalyThrough: result.scan.lastAnomalyRowStart,
    };
    await testHooks?.beforePublish?.({
      dbPath: path,
      stagedGeneration: staging,
      publishedGeneration: prior.generation,
    });
    // The ledger this ingest read is the live home's; publishing it under another home would
    // mix two installations.
    assertHomeUnchanged(dir);
    // A destructive change seen now, here or by any process, retires the staged rows; the caller retries.
    const live = currentUsageLogRevision();
    noteUsageRevision(live);
    if (usageLogIdentityKey(live) !== usageLogIdentityKey(result.scan.revision)
      || currentLedgerPublication(dir) !== publication
      || pendingInvalidations.get(path)?.ticket !== pendingAtStart) {
      return null;
    }
    if (!publish(db, { generation: prior.generation, indexedOffset: prior.indexedOffset, invalidations: validatedAgainst }, next, stagingKey)) {
      return null;
    }
    published = true;
    // An observation this process could not record yet predates this ingest, which supersedes it.
    if (pendingAtStart !== undefined && pendingInvalidations.get(path)?.ticket === pendingAtStart) pendingInvalidations.delete(path);
    scheduleRetiredGenerationReclaim(dir, path);
    await testHooks?.afterPublish?.({ dbPath: path, generation: staging });
    hardenSidecars(path);
    // A carry reads only the tail, so it is not a full-file ingest pass.
    return snapshotFrom(next, result.rows, carry ? ingestPassesFor(path) : bumpIngestPasses(path));
  } finally {
    if (!published) {
      // Ending a failed attempt's lease makes its staging a candidate for the same bounded reclamation.
      endLease(db, stagingKey);
      scheduleRetiredGenerationReclaim(dir, path);
    }
  }
}

async function append(
  db: Database,
  dir: string,
  path: string,
  meta: IndexMeta,
): Promise<UsageFilterIndexSnapshot | null> {
  const publication = currentLedgerPublication(dir);
  const generationId = generationIdOf(db, meta.generation);
  // A published token the registry no longer maps cannot be extended; the caller rebuilds.
  if (generationId === null) throw new UsageLedgerRebuildRequiredError("content_changed");
  const target: GenerationKey = { generationId, generation: meta.generation };
  const result = await ingest(db, target, meta.indexedOffset, {
    identityKey: usageLogIdentityKey(meta.revision),
    digest: meta.digest,
  }, () => testHooks?.afterIngestBatch?.({ dbPath: path, generation: meta.generation }));
  const next: IndexMeta = {
    ...meta,
    revision: result.scan.revision,
    indexedOffset: result.scan.processedThroughBytes,
    digest: result.scan.processedThroughDigest,
    indexedRows: meta.indexedRows + result.rows,
    invalidRows: meta.invalidRows + result.scan.invalidRows,
    oversizedRows: meta.oversizedRows + result.scan.oversizedRows,
    minTimestamp: earlier(meta.minTimestamp, result.minTimestamp),
    maxTimestamp: later(meta.maxTimestamp, result.maxTimestamp),
    anomalyThrough: meta.anomalyThrough === undefined ? undefined : result.scan.lastAnomalyRowStart ?? meta.anomalyThrough,
  };
  await testHooks?.beforePublish?.({
    dbPath: path,
    stagedGeneration: meta.generation,
    publishedGeneration: meta.generation,
  });
  assertHomeUnchanged(dir);
  // The rows were read at offsets of a ledger a trim has since replaced: they must not move the watermark.
  if (currentLedgerPublication(dir) !== publication) return null;
  if (!publish(db, { generation: meta.generation, indexedOffset: meta.indexedOffset }, next, target)) {
    return null;
  }
  await testHooks?.afterPublish?.({ dbPath: path, generation: meta.generation });
  hardenSidecars(path);
  return snapshotFrom(next, result.rows, ingestPassesFor(path));
}

/**
 * Bring the projection up to the ledger's current EOF, appending only new complete rows.
 *
 * A same-size file whose revision metadata moved is a rewrite or replacement, not an append,
 * so it rebuilds. An append is verified by the scanner's boundary digest before any of its
 * rows are retained. Returns null when another writer won the publish race.
 */
async function refreshOnce(
  db: Database,
  dir: string,
  path: string,
  scope: RefreshScope = "full",
): Promise<UsageFilterIndexSnapshot | null> {
  assertHomeUnchanged(dir);
  // A sample a read could not compare with the metadata (a locked index) is reconciled before an
  // append is chosen: an append would keep rows a truncation removed.
  const observedNow = currentUsageLogRevision();
  observeLiveRevision(path, observedNow);
  observeAgainstIndex(path, readMeta(db), observedNow);
  // A change only a passive read marked is recorded here: the high-water mark has already moved on.
  const marked = pendingInvalidations.get(path);
  if (marked?.home !== undefined && !isPassiveRead()) {
    pendingInvalidations.set(path, { ticket: marked.ticket });
    persistSourceInvalidation(marked.home, path, marked.ticket, RECLAIM_BUSY_FIRST_DELAY_MS);
  }
  const meta = readMeta(db);
  const leftovers = retiredGenerationCandidates(db, meta.generation);
  // Free pages a crashed reclaim left behind are returned by the same maintenance run.
  if (leftovers.candidates.length > 0 || leftovers.orphanLease || freelistCount(db) > 0) scheduleRetiredGenerationReclaim(dir, path);
  const revision = currentUsageLogRevision();
  const rebuildOrRetry = (db: Database, dir: string, path: string, meta: IndexMeta) => {
    if (scope !== "full") throw new UsageFilterIndexRebuildNeededError();
    return rebuildOrRetryFull(db, dir, path, meta);
  };
  const replaced = revision !== null && meta.schemaVersion === USAGE_FILTER_INDEX_SCHEMA_STAMP && meta.generation !== ""
    && usageLogIdentityKey(meta.revision) !== usageLogIdentityKey(revision);
  // A trim puts the successor at the ledger path before it installs the publication that explains it.
  if (replaced && ledgerCutoverInFlight(dir)) throw new UsageFilterIndexObsoleteIngestError();
  // An ordered rebuild that a cutover interrupted is still ordered: never carried, and cleared only once one publishes.
  if (rebuildRequestedPaths.has(path)) {
    const rebuilt = await rebuildOrRetry(db, dir, path, meta);
    if (rebuilt) rebuildRequestedPaths.delete(path);
    return rebuilt;
  }
  if (replaced && revision) {
    // An extend-only request never carries: its answer is the admitted build's, as for any other new identity.
    const archivedBytes = scope !== "extend" && generationValidated(path, meta)
      ? filterIndexCutProof(currentLedgerPublication(dir), revision, meta) : undefined;
    if (archivedBytes !== undefined) {
      if (scope === "restage" && revision.size - (meta.indexedOffset - archivedBytes) > SCHEDULED_RESTAGE_TAIL_MAX_BYTES) {
        throw new UsageFilterIndexRebuildNeededError();
      }
      try {
        return await rebuild(db, dir, path, meta, { archivedBytes, live: revision });
      } catch (error) {
        // The successor did not verify, the prior generation was incomplete, or a newer cut arrived: rebuild from byte 0.
        if (!(error instanceof UsageLedgerRebuildRequiredError)) throw error;
        console.warn(`[usage] the usage filter index could not be carried across a ledger cut and is rebuilt: ${error.reason}`);
      }
    }
  }
  // A scheduled restage does nothing else: any other refresh is the admitted build's.
  if (scope === "restage") throw new UsageFilterIndexRebuildNeededError();
  if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_STAMP
    || !meta.generation
    || usageLogIdentityKey(meta.revision) !== usageLogIdentityKey(revision)
    || (noteUsageRevision(revision), !generationValidated(path, meta))) {
    return rebuildOrRetry(db, dir, path, meta);
  }
  if (revision === null) return snapshotFrom(meta, 0, ingestPassesFor(path));
  // Growth is measured against the physical size the snapshot recorded, not the processed
  // boundary: a torn suffix leaves the file larger than the boundary without being new content,
  // and treating that as growth would let a same-size rewrite masquerade as an append.
  const recordedSize = meta.revision?.size ?? 0;
  if (revision.size < recordedSize) return rebuildOrRetry(db, dir, path, meta);
  if (revision.size === recordedSize) {
    if (meta.revision && usageLogRevisionKey(meta.revision) === usageLogRevisionKey(revision)) {
      return snapshotFrom(meta, 0, ingestPassesFor(path));
    }
    return rebuildOrRetry(db, dir, path, meta);
  }
  try {
    return await append(db, dir, path, meta);
  } catch (error) {
    // The append suffix failed the boundary digest: the ledger was rewritten under the
    // projection, so the answer is a full rebuild, not another attempt at the same suffix.
    if (error instanceof UsageLedgerRebuildRequiredError) {
      return rebuildOrRetry(db, dir, path, meta);
    }
    throw error;
  }
}

async function rebuildOrRetryFull(
  db: Database,
  dir: string,
  path: string,
  meta: IndexMeta,
): Promise<UsageFilterIndexSnapshot | null> {
  try {
    return await rebuild(db, dir, path, meta);
  } catch (error) {
    if (error instanceof UsageLedgerRebuildRequiredError) return null;
    throw error;
  }
}

async function refreshWithRetry(
  db: Database,
  dir: string,
  path: string,
  scope: RefreshScope = "full",
): Promise<UsageFilterIndexSnapshot> {
  const extendOnly = scope !== "full";
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_REFRESH_ATTEMPTS; attempt += 1) {
    try {
      const snapshot = await refreshOnce(db, dir, path, scope);
      if (snapshot) return snapshot;
    } catch (error) {
      if (error instanceof UsageLedgerRebuildRequiredError) {
        lastError = error;
        continue;
      }
      // A corrupt file this module owns is derived data: recreate its own tables and retry.
      // Extend-only never repairs: the background build does, from the ledger.
      if (extendOnly && (isCorruptError(error) || /no such (table|index)/i.test(error instanceof Error ? error.message : ""))) {
        throw new UsageFilterIndexRebuildNeededError();
      }
      if (isCorruptError(error) && attempt === 0) {
        try {
          resetForFullIndexRebuild(db, "corruption");
          continue;
        } catch {
          throw error;
        }
      }
      throw error;
    }
  }
  throw lastError ?? new Error("usage filter index refresh did not settle");
}

/**
 * `extend` ingests appended rows only; `restage` only carries the index across a proved cut whose tail is short. Both
 * throw {@link UsageFilterIndexRebuildNeededError} for anything more.
 */
type RefreshScope = "full" | "extend" | "restage";
/** The most successor tail a restage scheduled outside the cold-rebuild slot ingests; a longer one is left to the slot. */
const SCHEDULED_RESTAGE_TAIL_MAX_BYTES = 8 * 1024 * 1024;

async function refreshUsageFilterIndex(
  dir: string,
  path: string,
  scope: RefreshScope = "full",
  busyTimeoutMs = SQLITE_BUSY_TIMEOUT_MS,
): Promise<UsageFilterIndexSnapshot> {
  const extendOnly = scope !== "full";
  // An ingest in flight may be a full rebuild; an extend-only caller never waits on one.
  if (ingestFlight?.path === path) {
    if (extendOnly) throw new UsageFilterIndexRebuildNeededError();
    if (currentLedgerPublication(dir) !== ingestFlight.publication) throw new UsageFilterIndexObsoleteIngestError();
    if (ingestFlight.scope === "full") return ingestFlight.promise;
    // A narrower flight's refusal is not this caller's answer: let it settle, whatever its outcome, then refresh in full.
    await ingestFlight.promise.catch(() => undefined);
    return refreshUsageFilterIndex(dir, path, scope, busyTimeoutMs);
  }
  if (extendOnly && (rebuildRequestedPaths.has(path) || !existsSync(path))) throw new UsageFilterIndexRebuildNeededError();
  const publication = currentLedgerPublication(dir);
  const promise = (async () => {
    const db = openIndexForWrite(dir, path, busyTimeoutMs, extendOnly);
    try {
      if (rebuildRequestedPaths.delete(path)) {
        const rebuilt = await rebuildOrRetryFull(db, dir, path, readMeta(db));
        if (rebuilt) return rebuilt;
        // Interrupted (a cutover, a lost fence): the order stands, so the retry rebuilds rather than carries.
        rebuildRequestedPaths.add(path);
        return await refreshWithRetry(db, dir, path);
      }
      return await refreshWithRetry(db, dir, path, scope);
    } finally {
      db.close();
    }
  })();
  ingestFlight = { path, promise, publication, scope };
  try {
    return await promise;
  } finally {
    if (ingestFlight?.promise === promise) ingestFlight = null;
  }
}

export const CANDIDATE_PAGE_SIZE = 2_000;

/** A pager's handle on its own lifetime: closing one never touches the shared connection or another pager. */
interface PagerOwner {
  closed: boolean;
}

function assertPagerOpen(owner: PagerOwner): void {
  if (owner.closed) throw new Error("usage filter index reader is closed");
}

/**
 * Pages `usage_rows` for one generation by physical offset up to the snapshot's indexed offset. No
 * window predicate: one before the LIMIT made a page scan every row outside the window in one
 * synchronous step (954 ms on 725,946 rows to return none). The cursor passes every row examined.
 */
function indexedRowPager(
  owner: PagerOwner,
  assertCurrent: () => void,
  path: string,
  snapshot: UsageFilterIndexSnapshot,
  generationId: number,
  query: UsageFilterIndexQuery,
): () => { rows: UsageSourceFields[]; done: boolean } {
  let cursor = (query.afterOffset ?? 0) - 1;
  return () => {
    assertPagerOpen(owner);
    assertCurrent();
    const rows = withUsageFilterIndexReader(path, db => inReadTransaction(db, () => {
      assertPageReadable(db, path, snapshot.generation);
      return db.query(
        "SELECT byte_offset AS byteOffset, timestamp, api_key_id AS apiKeyId, client, surface, admission_kind AS admissionKind"
        + " FROM usage_rows WHERE generation_id = ? AND byte_offset > ? AND byte_offset < ? ORDER BY byte_offset LIMIT ?",
      ).all(generationId, cursor, snapshot.indexedOffset, CANDIDATE_PAGE_SIZE) as Array<{
        byteOffset: number; timestamp: number | null; apiKeyId: string | null; client: string | null; surface: string | null; admissionKind: string | null;
      }>;
    }));
    const last = rows.at(-1);
    if (last) cursor = last.byteOffset;
    return {
      done: rows.length < CANDIDATE_PAGE_SIZE,
      rows: rows.map(row => ({
        // A row without a usable timestamp reaches the accumulator as NaN, which no window admits.
        timestamp: row.timestamp ?? Number.NaN,
        ...(row.apiKeyId !== null ? { apiKeyId: row.apiKeyId } : {}),
        ...(row.client !== null ? { client: row.client } : {}),
        ...(row.surface !== null ? { surface: row.surface } : {}),
        ...(row.admissionKind !== null ? { admissionKind: row.admissionKind } : {}),
      })),
    };
  };
}

/**
 * Keyset pager over the candidate select: bounded pages, each validated in its own transaction.
 *
 * Each branch is its own statement so its index order supplies `ORDER BY byteOffset`, and each
 * keeps its own fetch cursor plus the rows it fetched but the last page did not need. Those rows
 * are carried into the next page instead of being fetched again: the whole read therefore touches
 * each candidate about once, bounded by one page of surplus per branch, and never grows with the
 * number of pages already served. Merging the branch heads yields one ascending, de-duplicated
 * page; an offset that appears in two branches is emitted once because every head at that value is
 * consumed together.
 */
/** Inside a page's read transaction: its generation is still published and still valid, or no row is read. */
function assertPageReadable(db: Database, path: string, generation: string): void {
  const meta = readMeta(db);
  if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_STAMP || meta.generation !== generation
    || !generationValidated(path, meta)) throw new UsageLedgerRebuildRequiredError("content_changed");
}

function candidatePager(
  owner: PagerOwner,
  assertCurrent: () => void,
  path: string,
  snapshot: UsageFilterIndexSnapshot,
  generationId: number,
  query: UsageFilterIndexQuery,
): Pick<UsageFilterCandidateRead, "candidateRows" | "nextPage"> {
  // An append read starts at its offset; the cursor is exclusive, so start one byte before it.
  const startCursor = (query.afterOffset ?? 0) - 1;
  const plan = usageCandidateStatements(query, snapshot, generationId, true);
  let windowProbe = plan.windowProbe;
  const branches = plan.branches.map(branch => ({
    sql: branch.sql,
    values: branch.values,
    /** Ascending matches fetched after `fetchCursor` but not yet returned. */
    pending: [] as number[],
    /** Read position in `pending`; advancing it keeps draining linear instead of shifting. */
    head: 0,
    /** The last offset this branch fetched; each branch bounds its own next fetch by it. */
    fetchCursor: startCursor,
    exhausted: false,
  }));
  let cursor = startCursor;
  const fillPage = (db: Database): number[] => {
    assertPageReadable(db, path, snapshot.generation);
    if (windowProbe) {
      if (!db.query(windowProbe.sql).get(...windowProbe.values)) branches.length = 0;
      windowProbe = undefined;
    }
    if (branches.length === 0) {
      // No branch will touch the tables: damage since open must not look like a verified zero.
      if (!schemaIsCurrent(db)) throw new Error("usage filter index schema changed during a candidate read");
      return [];
    }
    const offsets: number[] = [];
    while (offsets.length < CANDIDATE_PAGE_SIZE) {
      // Refill only a branch that ran dry, so a candidate fetched once is never fetched again.
      for (const branch of branches) {
        if (branch.head < branch.pending.length || branch.exhausted) continue;
        branch.pending.length = 0;
        branch.head = 0;
        // Looked up per borrow: a statement belongs to one connection, and the shared one can be replaced.
        const rows = db.query(branch.sql).all(
          ...branch.values,
          branch.fetchCursor,
          CANDIDATE_PAGE_SIZE,
        ) as Array<{ byteOffset: number }>;
        let accepted = 0;
        for (const row of rows) {
          // A branch that ignored its own bound cannot re-offer an already fetched offset.
          if (row.byteOffset <= branch.fetchCursor) continue;
          branch.fetchCursor = row.byteOffset;
          branch.pending.push(row.byteOffset);
          accepted += 1;
        }
        // A short page is the end; so is a page that made no progress, which stops a branch
        // that returns the same rows from spinning the merge without advancing the cursor.
        if (rows.length < CANDIDATE_PAGE_SIZE || accepted === 0) branch.exhausted = true;
      }
      let lowest: number | null = null;
      for (const branch of branches) {
        const value = branch.pending[branch.head];
        if (value !== undefined && (lowest === null || value < lowest)) lowest = value;
      }
      if (lowest === null) break;
      // Consume every head holding that offset, which de-duplicates across branches.
      for (const branch of branches) {
        if (branch.pending[branch.head] === lowest) branch.head += 1;
      }
      // Defensive: the merge only moves forward, so a rewind is a branch contract violation.
      if (lowest > cursor) {
        cursor = lowest;
        offsets.push(lowest);
      }
    }
    return offsets;
  };
  const pager = {
    candidateRows: 0,
    /**
     * Returns the next bounded page of ascending offsets, re-validating schema and generation
     * inside its own transaction; a changed generation throws `UsageLedgerRebuildRequiredError`.
     */
    nextPage(): number[] {
      try {
        assertPagerOpen(owner);
        assertCurrent();
        const offsets = withUsageFilterIndexReader(path, db => inReadTransaction(db, () => fillPage(db)));
        pager.candidateRows += offsets.length;
        return offsets;
      } catch (error) {
        // A generation change keeps the rebuild retry; every other index-side failure means
        // this projection cannot serve the page, so the caller streams the ledger instead.
        if (error instanceof UsageLedgerRebuildRequiredError) throw error;
        // Paging cannot repair a damaged projection; ask the next active refresh to rebuild it.
        if (isCorruptError(error)) requestUsageFilterIndexRebuild();
        throw new UsageFilterIndexPageError(error);
      }
    },
  };
  return pager;
}

/** The read handed to a caller: pagers that borrow the shared connection one page at a time. */
function candidateRead(
  dir: string,
  path: string,
  snapshot: UsageFilterIndexSnapshot,
  generationId: number,
  query: UsageFilterIndexQuery,
  held: LedgerPublication | undefined,
): UsageFilterCandidateRead {
  const owner: PagerOwner = { closed: false };
  const assertCurrent = (): void => assertPublicationHeld(dir, held);
  const pager = candidatePager(owner, assertCurrent, path, snapshot, generationId, query);
  return {
    snapshot,
    get candidateRows() { return pager.candidateRows; },
    nextPage: () => pager.nextPage(),
    nextIndexedRows: indexedRowPager(owner, assertCurrent, path, snapshot, generationId, query),
    close: () => { owner.closed = true; },
  };
}

/**
 * Refreshes the projection, then returns a paged reader for the published generation. Throws
 * `UsageLedgerRebuildRequiredError` when the published meta moved under the open.
 */
async function readActive(
  dir: string,
  path: string,
  query: UsageFilterIndexQuery,
): Promise<UsageFilterCandidateRead> {
  const publication = currentLedgerPublication(dir);
  const refreshed = await refreshUsageFilterIndex(dir, path, query.extendOnly === true ? "extend" : "full");
  testHooks?.afterRefresh?.({ dbPath: path });
  assertPublicationHeld(dir, publication);
  const { snapshot, generationId } = withUsageFilterIndexReader(path, db => inReadTransaction(db, () => {
    const meta = readMeta(db);
    if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_STAMP
      || meta.generation !== refreshed.generation
      || !generationValidated(path, meta)) {
      throw new UsageLedgerRebuildRequiredError("content_changed");
    }
    const generationId = publishedGenerationId(db, meta);
    if (generationId === null) {
      // The published generation lost its registry mapping or claims rows it no longer has. Never
      // serve that as a complete zero; drop the projection and rebuild. The refresh alone cannot see
      // this (the cursor and identity still match), so the rebuild must be requested explicitly.
      requestUsageFilterIndexRebuild();
      throw new UsageLedgerRebuildRequiredError("content_changed");
    }
    const snapshot: UsageFilterIndexSnapshot = {
      ...snapshotFrom(meta, 0, ingestPassesFor(path)),
      ingestedRows: refreshed.ingestedRows,
      ingestPasses: refreshed.ingestPasses,
    };
    return { snapshot, generationId };
  }));
  return candidateRead(dir, path, snapshot, generationId, query, publication);
}

/**
 * Refresh the projection, then select the candidate offsets for one filter.
 *
 * Returns null when the projection cannot be used -- a foreign file at its path, an unsafe or
 * unwritable path, a full disk, or sustained write contention -- so the caller falls back to
 * the streaming read. A failure to read `usage.jsonl` itself is rethrown: that is the
 * authoritative source failing, not the acceleration.
 */
export async function readUsageFilterCandidates(
  query: UsageFilterIndexQuery,
): Promise<UsageFilterCandidateRead | null> {
  // Capture the home once: every open and ownership registration for this call must target the
  // directory the flight was keyed on, even if the environment changes mid-flight.
  const dir = getConfigDir();
  const path = usageFilterIndexPath(dir);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readActive(dir, path, query);
    } catch (error) {
      if (error instanceof UsageFilterIndexSourceError || error instanceof UsageFilterIndexRebuildNeededError) throw error;
      if (error instanceof UsageFilterIndexObsoleteIngestError && query.busyOnObsoleteIngest) throw error;
      // A changed home never heals on a re-check; every later open targets the new directory.
      if (error instanceof UsageFilterIndexHomeChangedError) {
        return null;
      }
      // A foreign or unsafe view can be transient if a peer replaces the index or its sidecars.
      // Retry it like a moved publish, without reporting it as contention even if the message matches.
      const changedView = error instanceof UsageLedgerRebuildRequiredError
        || error instanceof UsageFilterIndexObsoleteIngestError
        || error instanceof UsageFilterIndexForeignError
        || error instanceof UnsafeSqlitePathError;
      const busy = !changedView && isBusyError(error);
      if (!changedView && !busy) return null;
      const delay = INDEX_READ_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) return null;
      if (busy) testHooks?.beforeBusyRetry?.({ dbPath: path, attempt });
      if (testHooks?.beforeRetryDelay?.({ dbPath: path, attempt, delayMs: delay }) !== true) {
        await new Promise<void>(resolve => setTimeout(resolve, delay));
      }
    }
  }
}

/**
 * Decline the generation for a destructive change seen by a read that writes nothing: one ticket per
 * change, in memory only, which the next writer-owned refresh records for every process
 * (`refreshOnce`) before rebuilding instead of extending. A regrowth that restores the last 64 KiB
 * before the indexed boundary would otherwise pass the append's boundary digest.
 *
 * Every read keeps a live observation per index path (`liveObservations`), whether or not it issued
 * a ticket. Before any SQLite access ({@link observeLiveRevision}), the first sight of the file sets a
 * baseline, same-file growth advances it, and a shrink below it (or a same-length rewrite) issues a
 * ticket at once, so a lock or an unreadable index cannot make a seen change be forgotten. A sample no
 * metadata has been compared with stays unresolved, and a later, larger EOF never erases it. After a
 * metadata read ({@link observeAgainstIndex}, also in `refreshOnce` before it chooses an append), the
 * unresolved sample and the live revision are compared with the source revision the index persisted:
 * a sample shorter than it declines that generation, which seeds a process that saw no earlier length.
 * A ticket issued before the metadata was read is bound to the generation without a second one, and a
 * declined generation issues no more: the published generation keeps describing the longer file until
 * its rebuild publishes, so a ticket from every read meanwhile would fail that rebuild's publication
 * fence forever.
 */
function issueDeclineTicket(path: string): void {
  pendingInvalidations.set(path, { ticket: ++invalidationTicket, home: getConfigDir() });
}

const shorterOf = (left: UsageLogRevision | null, right: UsageLogRevision): UsageLogRevision =>
  left !== null && left.size <= right.size ? left : right;

function observeLiveRevision(path: string, revision: UsageLogRevision | null): void {
  if (!revision) return;
  const known = liveObservations.get(path);
  if (!known || usageLogIdentityKey(known.observed) !== usageLogIdentityKey(revision)) {
    const first: LiveObservation = { observed: revision, unresolved: revision, declined: undefined };
    liveObservations.set(path, first);
    if (usageRevisionIsDestructive(revision)) {
      first.declined = null;
      issueDeclineTicket(path);
    }
    return;
  }
  // Every sample waits for a metadata comparison, growth included: a file longer than this process
  // last saw can still be shorter than another process indexed it.
  known.unresolved = shorterOf(known.unresolved, revision);
  if (revision.size > known.observed.size) {
    known.observed = revision;
    return;
  }
  if (usageLogRevisionKey(revision) === usageLogRevisionKey(known.observed)) return;
  known.observed = revision;
  known.declined = null;
  issueDeclineTicket(path);
}

function observeAgainstIndex(path: string, meta: IndexMeta, revision: UsageLogRevision | null): void {
  const known = liveObservations.get(path);
  if (!known || !revision) return;
  if (known.declined === meta.generation) {
    known.unresolved = null;
    return;
  }
  const recorded = meta.revision;
  const shorterThanIndexed = (sample: UsageLogRevision | null): boolean => sample !== null && recorded !== null
    && usageLogIdentityKey(sample) === usageLogIdentityKey(recorded)
    && (sample.size < recorded.size || (sample.size === recorded.size && usageLogRevisionKey(sample) !== usageLogRevisionKey(recorded)));
  if (shorterThanIndexed(known.unresolved) || shorterThanIndexed(revision)) {
    if (known.declined !== null) issueDeclineTicket(path);
    known.declined = meta.generation;
  } else if (known.declined === null) {
    known.declined = meta.generation;
  }
  known.unresolved = null;
}

/**
 * One passive snapshot of the published generation: the projection is this module's, valid, and
 * indexed from exactly the live ledger revision up to its physical end. Throws, never repairs.
 */
function passiveSnapshot(path: string): { snapshot: UsageFilterIndexSnapshot; generationId: number } {
  return withUsageFilterIndexReader(path, db => {
    // A foreign SQLite file that happens to carry a meta table is not this projection.
    const tables = new Set(tableNames(db));
    if (!tables.has(META_TABLE)
      || !tables.has("usage_rows")
      || !tables.has("usage_attributions")
      || !tables.has("usage_filter_index_writers")) {
      throw new UsageFilterIndexForeignError();
    }
    return inReadTransaction(db, () => {
      const meta = readMeta(db);
      const revision = currentUsageLogRevision();
      // Writes nothing: a destructive change seen here declines the generation in this process only,
      // and the next writer-owned refresh records it for every process.
      observeAgainstIndex(path, meta, revision);
      if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_STAMP || !meta.generation
        || !generationValidated(path, meta)) {
        throw new UsageLedgerRebuildRequiredError("content_changed");
      }
      if (usageLogIdentityKey(meta.revision) !== usageLogIdentityKey(revision)
        || !revision
        || meta.indexedOffset !== revision.size
        || usageLogRevisionKey(meta.revision) !== usageLogRevisionKey(revision)) {
        throw new UsageLedgerRebuildRequiredError("content_changed");
      }
      // Same guard as the active read: a published generation that lost its rows or its registry
      // mapping must not be reported as a complete zero.
      const generationId = publishedGenerationId(db, meta);
      if (generationId === null) throw new UsageLedgerRebuildRequiredError("content_changed");
      return { snapshot: snapshotFrom(meta, 0, 0), generationId };
    });
  });
}

/**
 * Read the projection without writing anything, for a passive management read.
 *
 * Returns null unless the projection is current for the exact ledger revision, in which case
 * the caller keeps its streaming read. No database, WAL or ownership write happens here.
 *
 * The ledger check awaits file I/O, so it runs between two short snapshots instead of inside one:
 * a transaction held across a turn would pin the WAL and the shared connection for every other
 * reader. The second snapshot must describe the same published rows the ledger check covered.
 */
export async function readUsageFilterCandidatesPassive(
  query: UsageFilterIndexQuery,
): Promise<UsageFilterCandidateRead | null> {
  const dir = getConfigDir();
  const path = usageFilterIndexPath(dir);
  releaseStaleUsageFilterIndexReader(path);
  if (!existsSync(path)) return null;
  if (["-wal", "-shm"].some(suffix => !existsSync(`${path}${suffix}`))) return null;
  // Before any SQLite access, so a lock or an unreadable file cannot make a seen change be forgotten.
  observeLiveRevision(path, currentUsageLogRevision());
  const publication = currentLedgerPublication(dir);
  try {
    const { snapshot: first } = passiveSnapshot(path);
    // The exact revision match already proves the ledger is the one indexed; the empty read keeps
    // the passive path on the same validation as the active one.
    await readUsageLedgerRowsAtOffsets({
      offsets: [],
      expectedIdentityKey: first.identityKey,
      expectedRevisionKey: usageLogRevisionKey(first.revision),
      expectedProcessedThroughBytes: first.indexedOffset,
      expectedProcessedThroughDigest: first.processedThroughDigest,
      expectedFileSize: first.revision?.size,
    });
    const { snapshot, generationId } = passiveSnapshot(path);
    if (snapshot.generation !== first.generation
      || snapshot.indexedOffset !== first.indexedOffset
      || snapshot.processedThroughDigest !== first.processedThroughDigest) {
      throw new UsageLedgerRebuildRequiredError("content_changed");
    }
    assertPublicationHeld(dir, publication);
    return candidateRead(dir, path, snapshot, generationId, query, publication);
  } catch {
    return null;
  }
}

/**
 * Whether the index publishing a valid `generation` can answer `revision` by ingesting appended rows
 * only, from metadata alone: the same file, at least as long as indexed (an equal length must be the
 * identical revision), no rebuild requested and no ingest running.
 */
export function usageFilterIndexExtendable(generation: string, revision: UsageLogRevision | null): boolean {
  const path = existingIndexPath();
  if (path === null || rebuildRequestedPaths.has(path) || ingestFlight?.path === path) return false;
  try {
    return withUsageFilterIndexReader(path, db => {
      const meta = readMeta(db);
      if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_STAMP || meta.generation !== generation) return false;
      if (usageLogIdentityKey(meta.revision) !== usageLogIdentityKey(revision)) return false;
      if (!generationValidated(path, meta)) return false;
      const recorded = meta.revision?.size ?? 0;
      const size = revision?.size ?? 0;
      return size > recorded || (size === recorded && usageLogRevisionKey(meta.revision) === usageLogRevisionKey(revision));
    });
  } catch {
    return false;
  }
}

/**
 * The generation the index currently publishes, from its metadata alone (no ingest, no row read), or
 * null when there is no usable index. A cached answer tagged with another generation is stale.
 */
export function publishedUsageFilterIndexGeneration(): string | null {
  const path = existingIndexPath();
  if (path === null) return null;
  try {
    // The generation and the counts that validate it come from one metadata statement, so one snapshot.
    return withUsageFilterIndexReader(path, db => {
      const meta = readMeta(db);
      return meta.schemaVersion === USAGE_FILTER_INDEX_SCHEMA_STAMP && generationValidated(path, meta) ? meta.generation || null : null;
    });
  } catch {
    return null;
  }
}

/**
 * What the index can say about the earliest timed row of the live ledger as it is now: `verified`
 * when its validated published generation was ingested from exactly the current ledger revision;
 * `behind` when only an ingest stands between it and that; `unavailable` when no usage ledger exists
 * or the index cannot be read. Reading writes nothing.
 */
type UsageLedgerMinimum = { state: "verified"; minTimestamp: number | null } | { state: "behind" } | { state: "unavailable" };

function readUsageLedgerMinimum(): UsageLedgerMinimum {
  const revision = currentUsageLogRevision();
  if (!revision) return { state: "unavailable" };
  const path = existingIndexPath();
  if (path === null) return { state: "behind" };
  observeLiveRevision(path, revision);
  try {
    // One read transaction: the minimum, the revision it covers and the counts that validate it.
    return withUsageFilterIndexReader(path, db => inReadTransaction(db, (): UsageLedgerMinimum => {
      const meta = readMeta(db);
      observeAgainstIndex(path, meta, revision);
      // A newer build's file is neither behind nor catchable by this one: no refresh may be scheduled for it.
      if (Number(meta.schemaVersion) > USAGE_FILTER_INDEX_SCHEMA_VERSION) return { state: "unavailable" };
      const usable = meta.schemaVersion === USAGE_FILTER_INDEX_SCHEMA_STAMP && meta.generation !== ""
        && generationValidated(path, meta) && !rebuildRequestedPaths.has(path);
      if (!usable || usageLogRevisionKey(meta.revision) !== usageLogRevisionKey(revision)) return { state: "behind" };
      // The publish that recorded this revision wrote the minimum of its finite row timestamps.
      return publishedGenerationId(db, meta) === null
        ? { state: "behind" }
        : { state: "verified", minTimestamp: meta.minTimestamp };
    }));
  } catch {
    return { state: "unavailable" };
  }
}

/**
 * The live ledger's earliest finite row timestamp, verified against the exact current ledger
 * revision by the filter index's validated published generation, or undefined when it cannot be
 * verified now. Only metadata is read: a request never ingests to answer this, and a miss is
 * caught up by {@link scheduleUsageFilterIndexRefresh}.
 */
export function verifiedUsageLedgerMinimum(): number | null | undefined {
  const known = readUsageLedgerMinimum();
  return known.state === "verified" ? known.minTimestamp : undefined;
}

let scheduledRefresh: { path: string } | null = null;
const SCHEDULED_REFRESH_BUSY_ATTEMPTS = 8;
/** The publication a scheduled restage last finished for (carried, or found nothing to carry): it is not tried again. */
let restageSettledFor: LedgerPublication | null = null;

/**
 * Bring the index up to the current ledger in the background, once per home however many requests
 * ask: started on a later turn than the caller's, it never waits on SQLite's synchronous busy handler
 * (busy timeout 0, retried on timers with capped backoff), joins no ingest already running, and
 * does nothing unless the index is still behind when it starts. A passive read schedules nothing.
 * `restage` runs only once a cut was published, and only carries the index across that cut (no append, no rebuild).
 */
export function scheduleUsageFilterIndexRefresh(scope: "full" | "restage" = "full"): void {
  if (isPassiveRead()) return;
  const dir = getConfigDir();
  const path = usageFilterIndexPath(dir);
  const publication = currentLedgerPublication(dir);
  if (scope === "restage" && (!publication?.adjacentCut || publication === restageSettledFor)) return;
  if (scheduledRefresh?.path === path || ingestFlight?.path === path) return;
  const settled = (): void => { if (scope === "restage" && publication) restageSettledFor = publication; };
  const run = { path };
  scheduledRefresh = run;
  // Tracked for the same reason as the reclaim: the refresh opens the index for writing and the reader for its minimum.
  void trackBackgroundWork("usage-filter-index-refresh", (async () => {
    let delay = RECLAIM_BUSY_FIRST_DELAY_MS;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    // A foreign or unreadable index is not caught up by an ingest; only one that is behind is.
    if (getConfigDir() !== dir) return;
    if (readUsageLedgerMinimum().state !== "behind") return settled();
    for (let attempt = 0; attempt < SCHEDULED_REFRESH_BUSY_ATTEMPTS && getConfigDir() === dir; attempt += 1) {
      if (ingestFlight?.path === path) return;
      try {
        await refreshUsageFilterIndex(dir, path, scope, 0);
        return settled();
      } catch (error) {
        // A cutover still in flight: the next request schedules another.
        if (error instanceof UsageFilterIndexObsoleteIngestError) return;
        // No proof or a long tail: the carry is left to the admitted build.
        if (scope === "restage" && error instanceof UsageFilterIndexRebuildNeededError) return settled();
        if (!isBusyError(error)) throw error;
      }
      await new Promise<void>(resolve => setTimeout(resolve, delay).unref?.());
      delay = Math.min(delay * 2, RECLAIM_BUSY_MAX_DELAY_MS);
    }
  })().catch(error => {
    console.warn(`[usage] the usage filter index could not catch up in the background: ${error instanceof Error ? error.message : String(error)}`);
  }).finally(() => {
    if (scheduledRefresh === run) scheduledRefresh = null;
  }));
}

/**
 * Test seam: the SQLite plan for one filter's candidate statements, one labeled block per branch.
 * `paged` explains the statement the pager actually runs, including its keyset bound and `LIMIT`;
 * the unpaged form is the same branch without the cursor. Neither form may sort: an index-ordered
 * branch is the contract that keeps a page proportional to its page size rather than to the
 * candidate set.
 */
export function usageFilterCandidatePlan(
  query: UsageFilterIndexQuery,
  options: { paged?: boolean } = {},
): string[] {
  const path = indexPathForCurrentHome();
  const db = new Database(path, { readonly: true });
  try {
    const meta = readMeta(db);
    const generationId = generationIdOf(db, meta.generation);
    if (generationId === null) throw new Error("usage filter index has no registered published generation");
    const { branches, windowProbe } = usageCandidateStatements(query, meta, generationId, options.paged ?? false);
    return (windowProbe ? [windowProbe, ...branches] : branches).flatMap(statement => {
      const params = options.paged && statement !== windowProbe
        ? [...statement.values, 0, CANDIDATE_PAGE_SIZE]
        : statement.values;
      const rows = db.query(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...params) as
        Array<{ detail: string }>;
      return [`-- ${statement.label}`, ...rows.map(row => row.detail)];
    });
  } finally {
    db.close();
  }
}

/** Test seam: simulate a crash or a competing writer at the publish boundary. */
export function setUsageFilterIndexTestHooksForTests(hooks: UsageFilterIndexTestHooks | null): void {
  testHooks = hooks;
}

/** Discard the projection on the next refresh; used when an offset no longer frames a row. */
export function requestUsageFilterIndexRebuild(): void {
  rebuildRequestedPaths.add(indexPathForCurrentHome());
}

/** Test-only process-state reset for isolated harnesses. */
export function resetUsageFilterIndexForTests(): void {
  ingestFlight = null;
  restageSettledFor = null;
  reclaimRun = null;
  reclaimAgain = false;
  pendingInvalidations.clear();
  liveObservations.clear();
  ingestPassesByPath.clear();
  rebuildRequestedPaths.clear();
  sidecarOwnershipChecked.clear();
  legacyUsageFilterIndexSweepDone.clear();
  closeUsageFilterIndexReader();
  testHooks = null;
}
