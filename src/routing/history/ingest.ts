/**
 * Ingest of canonical `usage.jsonl` rows into a request-history index file.
 *
 * Shared by the serving thread (tails, small rebuilds) and the rebuild worker
 * (large rebuilds, #6990), so both produce identical rows and meta. This
 * module imports no config or indexer state; the worker loads it on its own.
 */

import type { Database } from "bun:sqlite";
import { closeSync, fstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import {
  encodePersistedRequestedModel,
  exactFileIdentity,
  type PersistedUsageEntry,
  type UsageLogRevision,
} from "../../usage/log";
import { requestAttributionLogFields, rowWorkloadSource } from "../../server/request-attribution";
import { normalizeRecordedClient } from "../../usage/client";
import { projectHealthSamples } from "./health-samples";
import { HISTORY_DDL, HISTORY_META_KEYS, HISTORY_SCHEMA_VERSION } from "./schema";

export const REQUEST_HISTORY_INSERT_BATCH = 500;
export const REQUEST_HISTORY_READ_CHUNK_BYTES = 64 * 1024;
// The SQLite index is a disposable projection. Complete JSONL records above
// this bound are omitted from the projection; the canonical usage.jsonl is
// never truncated or rewritten by the indexer.
export const REQUEST_HISTORY_MAX_RECORD_BYTES = 1024 * 1024;

// One small observation per live database handle, never retained ledger bytes. An
// unterminated tail cannot advance indexedOffset, but need not be reread until its
// exact file revision changes. Schema/identity gates and lifecycle integrity checks still apply.
const tailObservations = new WeakMap<Database, {
  path: string;
  revision: string;
  nextOffset: number;
  endOffset: number | undefined;
}>();

function tailRevision(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

/** The ledger at the recorded path is no longer the file the rebuild started from. */
export class RequestHistoryIndexStaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestHistoryIndexStaleError";
  }
}

export function metaValue(dbHandle: Database, key: string): string | null {
  const row = dbHandle.query("SELECT value FROM schema_meta WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setMeta(dbHandle: Database, key: string, value: string | number): void {
  dbHandle.query(
    "INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, String(value));
}

function metaNumber(dbHandle: Database, key: string): number {
  const value = metaValue(dbHandle, key);
  const parsed = value === null ? NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function resetAndCreateSchema(dbHandle: Database): void {
  tailObservations.delete(dbHandle);
  dbHandle.exec("DROP TABLE IF EXISTS request_attempts");
  dbHandle.exec("DROP TABLE IF EXISTS requests");
  dbHandle.exec("DROP TABLE IF EXISTS schema_meta");
  dbHandle.exec(HISTORY_DDL);
  setMeta(dbHandle, HISTORY_META_KEYS.schemaVersion, HISTORY_SCHEMA_VERSION);
  setMeta(dbHandle, HISTORY_META_KEYS.indexedOffset, 0);
  setMeta(dbHandle, HISTORY_META_KEYS.tailInOversizedRecord, "0");
  setMeta(dbHandle, HISTORY_META_KEYS.indexedRows, 0);
  setMeta(dbHandle, HISTORY_META_KEYS.builtAtMs, Date.now());
  setMeta(dbHandle, HISTORY_META_KEYS.lastError, "rebuilt");
}

export function recordSourceMeta(dbHandle: Database, revision: UsageLogRevision | null): void {
  tailObservations.delete(dbHandle);
  setMeta(dbHandle, HISTORY_META_KEYS.sourcePath, revision?.path ?? "");
  setMeta(dbHandle, HISTORY_META_KEYS.sourceDev, revision?.dev ?? 0);
  setMeta(dbHandle, HISTORY_META_KEYS.sourceIno, revision?.ino ?? 0);
  setMeta(dbHandle, HISTORY_META_KEYS.sourceBirthtimeMs, revision?.birthtimeMs ?? 0);
  setMeta(dbHandle, HISTORY_META_KEYS.sourceSize, revision?.size ?? 0);
  setMeta(dbHandle, HISTORY_META_KEYS.sourceMtimeMs, revision?.mtimeMs ?? 0);
}

type BoundValue = string | number | null;

/** One parsed ledger row, ready to insert: the `requests` values and its physical attempts. */
interface PendingRow {
  values: BoundValue[];
  attempts: BoundValue[][];
}

/**
 * Extract the `requests` row and its attempt rows from a canonical persisted entry. `byteOffset` and
 * `byteLength` are measured on the ledger bytes (LF included), never on the decoded text, so they
 * stay exact for CRLF rows and multi-byte text.
 */
function extractRow(entry: PersistedUsageEntry, byteOffset: number, byteLength: number): PendingRow {
  const attempts = entry.attempts;
  // Raw ledger lines reach here unnormalized; a hand-edited non-string must not reach a bound column.
  const attribution = requestAttributionLogFields(entry);
  const health = projectHealthSamples(entry);
  return {
    values: [
      entry.requestId,
      entry.timestamp,
      entry.provider,
      entry.model,
      // Old canonical JSONL rows can predate bounded selector persistence. Encode
      // the disposable projection on rebuild so exact filters match across versions.
      typeof entry.requestedModel === "string" ? encodePersistedRequestedModel(entry.requestedModel) : null,
      entry.status,
      entry.surface ?? null,
      entry.inboundProtocol ?? null,
      entry.apiKeyId ?? null,
      entry.conversationId ?? null,
      entry.routeDecision?.routeKind ?? null,
      entry.routeDecision?.profile?.id ?? null,
      entry.routeDecision?.profile?.revision ?? null,
      (attempts?.length ?? 0) > 1 ? 1 : 0,
      entry.durationMs,
      entry.firstOutputMs ?? null,
      entry.usageStatus,
      entry.totalTokens ?? null,
      entry.errorCode ?? null,
      entry.terminalStatus ?? null,
      entry.closeReason ?? null,
      attempts?.length ?? 1,
      attribution.userAgent ?? null,
      attribution.clientAddress ?? null,
      attribution.workload ?? null,
      attribution.clientHost ?? null,
      attribution.conversationKey ?? null,
      normalizeRecordedClient(entry.client) ?? null,
      rowWorkloadSource(attribution) ?? null,
      attribution.harnessSessionId ?? null,
      byteOffset,
      byteLength,
      health.topMode,
    ],
    attempts: health.attempts.map(attempt => [
      attempt.provider,
      attempt.model,
      entry.timestamp,
      entry.requestId,
      attempt.pos,
      attempt.topTarget ? 1 : 0,
      attempt.status,
      attempt.durationMs,
      attempt.errorCode,
      attempt.closeReason,
      attempt.terminalStatus,
    ]),
  };
}

const ROW_INSERT = `
INSERT OR IGNORE INTO requests (
  request_id, timestamp, provider, model, requested_model, status, surface,
  inbound_protocol, api_key_id, conversation_id, route_kind, profile_id,
  profile_revision, fallback, duration_ms, first_output_ms, usage_status,
  total_tokens, error_code, terminal_status, close_reason,
  attempt_count, user_agent, client_address, workload,
  client_host, conversation_key, client, workload_source, harness_session_id,
  byte_offset, byte_length, top_mode
) VALUES (
  ?, ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?, ?,
  ?, ?, ?
)`;

const ATTEMPT_INSERT = `
INSERT INTO request_attempts (
  provider, model, timestamp, request_id, pos, top_target, status, duration_ms,
  error_code, close_reason, terminal_status
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function parsedEntryFromLine(line: string): PersistedUsageEntry | null {
  if (!line.trim()) return null;
  try {
    const parsed = JSON.parse(line) as PersistedUsageEntry;
    if (parsed && typeof parsed === "object"
      && typeof parsed.requestId === "string"
      && typeof parsed.timestamp === "number"
      && typeof parsed.provider === "string"
      && typeof parsed.model === "string"
      && typeof parsed.status === "number"
      && typeof parsed.durationMs === "number") {
      return parsed;
    }
  } catch {
    /* skip partial / hand-edited lines, same as every other reader */
  }
  return null;
}

export interface IngestOptions {
  /** Ledger file the caller recorded; a different file at the path makes the ingest stale. */
  expected?: Pick<UsageLogRevision, "dev" | "ino">;
  /**
   * Stop at this byte offset instead of the size observed when the ingest
   * opens the ledger, so a worker rebuild indexes the snapshot its refresh
   * recorded and the next refresh picks up later appends as a tail.
   */
  endOffset?: number;
  /** Clear `lastError` inside the metadata commit transaction when rows are inserted. */
  clearLastErrorOnInsert?: boolean;
}

/**
 * Where a pass starts: the stored watermark and whether it sits inside an oversized record. The two
 * are one fact, so a caller reads them together and the pass never reads either again to decide
 * where to scan; another process may advance the index between the caller's read and the pass.
 */
export interface IngestBaseline {
  offset: number;
  inOversizedRecord: boolean;
}

/** Read the stored baseline with one statement, so the offset and the flag come from one state. */
export function readIngestBaseline(dbHandle: Database): IngestBaseline {
  const rows = dbHandle.query("SELECT key, value FROM schema_meta WHERE key IN (?, ?)")
    .all(HISTORY_META_KEYS.indexedOffset, HISTORY_META_KEYS.tailInOversizedRecord) as { key: string; value: string }[];
  const stored = new Map(rows.map(row => [row.key, row.value]));
  const offset = Number(stored.get(HISTORY_META_KEYS.indexedOffset));
  return {
    offset: Number.isFinite(offset) ? offset : 0,
    inOversizedRecord: stored.get(HISTORY_META_KEYS.tailInOversizedRecord) === "1",
  };
}

/**
 * Index the ledger from `baseline`. The first batch commits only while the stored pair still equals
 * the baseline; a pass whose index moved on since the caller read it writes nothing and throws
 * `RequestHistoryIndexStaleError`.
 */
export function ingestSourceTail(
  dbHandle: Database,
  path: string,
  baseline: IngestBaseline,
  options: IngestOptions = {},
): number {
  const fromOffset = baseline.offset;
  let inserted = 0;
  let pending: PendingRow[] = [];
  // The watermark and oversized flag this pass last wrote, or started from. Another process can
  // refresh the same database, so every batch publishes only while the stored pair still matches.
  let publishedOffset = baseline.offset;
  let publishedInOversizedRecord = baseline.inOversizedRecord;
  const insert = dbHandle.prepare(ROW_INSERT);
  const insertAttempt = dbHandle.prepare(ATTEMPT_INSERT);
  // A replayed or duplicated request id keeps its first occurrence, so the later row's attempts
  // are dropped with it rather than attached to the earlier parent. Returns 1 for a real insert.
  const insertPending = (row: PendingRow): number => {
    const { changes } = insert.run(...row.values);
    if (changes === 0) return 0;
    for (const attempt of row.attempts) insertAttempt.run(...attempt);
    return changes;
  };
  let fd: number | undefined;
  try {
    // Rows, attempts and the watermark that covers them commit together, so a failure leaves no
    // row beyond `indexedOffset` and `indexedRows` equals the rows actually present.
    const commitBatch = (watermark: number, inOversizedRecord: boolean, finish?: (batchInserted: number) => void) => {
      let batchInserted = 0;
      dbHandle.transaction((rows: PendingRow[]) => {
        const storedInOversizedRecord = metaValue(dbHandle, HISTORY_META_KEYS.tailInOversizedRecord) === "1";
        if (metaNumber(dbHandle, HISTORY_META_KEYS.indexedOffset) !== publishedOffset
          || storedInOversizedRecord !== publishedInOversizedRecord) {
          throw new RequestHistoryIndexStaleError("request-history index advanced while indexing");
        }
        for (const row of rows) batchInserted += insertPending(row);
        setMeta(dbHandle, HISTORY_META_KEYS.indexedOffset, watermark);
        setMeta(dbHandle, HISTORY_META_KEYS.tailInOversizedRecord, inOversizedRecord ? "1" : "0");
        setMeta(dbHandle, HISTORY_META_KEYS.indexedRows, metaNumber(dbHandle, HISTORY_META_KEYS.indexedRows) + batchInserted);
        finish?.(batchInserted);
      })(pending);
      publishedOffset = watermark;
      publishedInOversizedRecord = inOversizedRecord;
      inserted += batchInserted;
      pending = [];
    };
    let pendingEnd = fromOffset;
    const ingestLine = (line: Buffer, byteOffset: number, byteLength: number) => {
      const entry = parsedEntryFromLine(line.toString("utf-8"));
      if (!entry) return;
      pending.push(extractRow(entry, byteOffset, byteLength));
      pendingEnd = byteOffset + byteLength;
      if (pending.length >= REQUEST_HISTORY_INSERT_BATCH) commitBatch(pendingEnd, false);
    };

    fd = openSync(path, "r");
    const stat = fstatSync(fd, { bigint: true });
    const expected = options.expected;
    if (expected) {
      const opened = exactFileIdentity(fd);
      if (opened.dev !== expected.dev || opened.ino !== expected.ino) {
        throw new RequestHistoryIndexStaleError("usage log changed before indexing");
      }
    }
    // A ledger shorter than the pass start is a truncation: nothing may be committed against it, so
    // the next refresh takes the truncation path.
    if (Number(stat.size) < fromOffset) throw new RequestHistoryIndexStaleError("usage log is shorter than the indexed offset");
    const revision = tailRevision(stat);
    const observed = tailObservations.get(dbHandle);
    if (observed?.path === path && observed.revision === revision
      && observed.nextOffset === fromOffset && observed.endOffset === options.endOffset) return 0;
    // A failed or interrupted attempt must never publish a reusable observation.
    tailObservations.delete(dbHandle);
    const size = options.endOffset === undefined
      ? Number(stat.size)
      : Math.min(Number(stat.size), options.endOffset);
    const readBuffer = Buffer.allocUnsafe(REQUEST_HISTORY_READ_CHUNK_BYTES);
    let position = fromOffset;
    let nextOffset = fromOffset;
    let fragments: Buffer[] = [];
    let fragmentBytes = 0;
    // A previous pass ended inside a line already over the record ceiling: skip to its LF.
    let oversized = fromOffset > 0 && baseline.inOversizedRecord;
    while (position < size) {
      const requested = Math.min(readBuffer.length, size - position);
      const bytesRead = readSync(fd, readBuffer, 0, requested, position);
      if (bytesRead === 0) throw new RequestHistoryIndexStaleError("usage log changed while indexing");
      let lineStart = 0;
      for (let index = 0; index < bytesRead; index++) {
        if (readBuffer[index] !== 0x0a) continue;
        const segment = readBuffer.subarray(lineStart, index);
        if (!oversized && fragmentBytes + segment.length <= REQUEST_HISTORY_MAX_RECORD_BYTES) {
          const line = fragments.length === 0
            ? segment
            : Buffer.concat([...fragments, segment], fragmentBytes + segment.length);
          ingestLine(line, nextOffset, position + index + 1 - nextOffset);
        }
        fragments = [];
        fragmentBytes = 0;
        oversized = false;
        lineStart = index + 1;
        nextOffset = position + index + 1;
      }
      const remainder = readBuffer.subarray(lineStart, bytesRead);
      if (!oversized && fragmentBytes + remainder.length <= REQUEST_HISTORY_MAX_RECORD_BYTES) {
        // Copy because readBuffer is reused on the next iteration.
        fragments.push(Buffer.from(remainder));
        fragmentBytes += remainder.length;
      } else if (remainder.length > 0) {
        fragments = [];
        fragmentBytes = 0;
        oversized = true;
      }
      position += bytesRead;
    }
    const builtAtMs = Date.now();
    const sourceMtimeMs = Number(stat.mtimeNs) / 1_000_000;
    // An unfinished line that already exceeds the ceiling is never reread: the watermark moves
    // inside it and the flag makes the next pass skip to its LF, whatever the pass width.
    if (oversized) nextOffset = size;
    commitBatch(nextOffset, oversized, batchInserted => {
      setMeta(dbHandle, HISTORY_META_KEYS.sourceSize, size);
      setMeta(dbHandle, HISTORY_META_KEYS.sourceMtimeMs, sourceMtimeMs);
      setMeta(dbHandle, HISTORY_META_KEYS.builtAtMs, builtAtMs);
      if (options.clearLastErrorOnInsert && inserted + batchInserted > 0) {
        setMeta(dbHandle, HISTORY_META_KEYS.lastError, "");
      }
    });
    if (nextOffset < size && tailRevision(fstatSync(fd, { bigint: true })) === revision) {
      tailObservations.set(dbHandle, { path, revision, nextOffset, endOffset: options.endOffset });
    }
    return inserted;
  } finally {
    if (fd !== undefined) closeSync(fd);
    // Windows file locks: an unterminated prepared statement keeps the DB
    // file busy after close (verified on Bun 1.3.14). Finalize always.
    insert.finalize();
    insertAttempt.finalize();
  }
}
