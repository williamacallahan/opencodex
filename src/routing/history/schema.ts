/**
 * Schema contract for the derived request-history index (RI-02).
 *
 * `usage.jsonl` remains the canonical append-only evidence ledger;
 * `routing-history.sqlite` is a disposable, rebuildable query projection
 * (ADR-1/ADR-8 in devlog/_fin/260804_router_intelligence/000_master_plan.md).
 */

// Version 2 rebuilds the derived projection so old raw requested-model selectors
// are replaced by the bounded encoding already used by canonical JSONL reads.
// Version 3 adds the routing-health indexes; the rebuild runs on the worker, so
// no existing index is ever indexed in place on the event loop.
// Version 4 widened single-column filter indexes to composite (col, timestamp DESC, request_id DESC)
// so filtered /api/request-history pages seek via index instead of temp-B-tree sorting on the event loop.
// Version 5 widens idx_requests_provider_model_ts to (provider, model, timestamp DESC, request_id DESC)
// ahead of single-column filter indexes so provider+model and health lookups never scan another provider's rows.
// Version 6 adds the request-attribution columns (user agent, client address, workload, device, conversation key)
// with their composite filter indexes.
// Version 7 adds the harness columns (client, workload source, native harness session id); ingest
// classifies pre-existing rows' workload source so `undeclared` seeks an index instead of a LIKE.
// Version 8 stops copying the ledger row into the index: `requests` records the row's byte offset and
// LF-inclusive length in `usage.jsonl` and readers hydrate from there. Routing health reads `top_mode`
// and the `request_attempts` projection instead of parsing JSON, and `idx_health_account` serves its
// account-scoped read.
// Version 9 prunes 2 unqueried secondary indexes on `requests` (`user_agent`, `conversation_key`)
// to cut B-tree write amplification and index size while keeping all health and active query indexes.
// Version 10 drops the `route_kind`, `total_tokens`, `user_agent` and `conversation_key` columns, which
// no query selects or filters (readers hydrate them from `usage.jsonl`), and makes each index on a
// nullable filter column partial (`WHERE <col> IS NOT NULL`): every filter on them is an equality, so
// rows without the value never need an index entry.
export const HISTORY_SCHEMA_VERSION = 10;
export const HISTORY_DB_FILENAME = "routing-history.sqlite";

export const HISTORY_META_KEYS = {
  schemaVersion: "schema_version",
  sourcePath: "source_path",
  sourceDev: "source_dev",
  sourceIno: "source_ino",
  sourceBirthtimeMs: "source_birthtime_ms",
  sourceSize: "source_size",
  sourceMtimeMs: "source_mtime_ms",
  indexedOffset: "indexed_offset",
  // "1" when `indexed_offset` lies inside a line over the record ceiling that the next pass must skip.
  tailInOversizedRecord: "tail_in_oversized_record",
  indexedRows: "indexed_rows",
  builtAtMs: "built_at_ms",
  lastError: "last_error",
} as const;

export const HISTORY_DDL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS requests (
  request_id       TEXT PRIMARY KEY,
  timestamp        INTEGER NOT NULL,
  provider         TEXT NOT NULL,
  model            TEXT NOT NULL,
  requested_model  TEXT,
  status           INTEGER NOT NULL,
  surface          TEXT,
  inbound_protocol TEXT,
  api_key_id       TEXT,
  conversation_id  TEXT,
  profile_id       TEXT,
  profile_revision TEXT,
  fallback         INTEGER NOT NULL DEFAULT 0,
  duration_ms      INTEGER NOT NULL,
  first_output_ms  INTEGER,
  usage_status     TEXT,
  error_code       TEXT,
  terminal_status  TEXT,
  close_reason     TEXT,
  attempt_count    INTEGER NOT NULL DEFAULT 1,
  client_address   TEXT,
  workload         TEXT,
  client_host      TEXT,
  client           TEXT,
  workload_source  TEXT,
  harness_session_id TEXT,
  byte_offset      INTEGER NOT NULL,
  byte_length      INTEGER NOT NULL,
  top_mode         INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(timestamp DESC, request_id DESC);
-- Placed before single-column indexes so without ANALYZE SQLite prefers (provider, model) over idx_requests_model/api_key.
CREATE INDEX IF NOT EXISTS idx_requests_provider_model_ts ON requests(provider, model, timestamp DESC, request_id DESC);
CREATE INDEX IF NOT EXISTS idx_requests_provider ON requests(provider, timestamp DESC, request_id DESC);
CREATE INDEX IF NOT EXISTS idx_requests_model ON requests(model, timestamp DESC, request_id DESC);
CREATE INDEX IF NOT EXISTS idx_requests_requested_model ON requests(requested_model, timestamp DESC, request_id DESC) WHERE requested_model IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status, timestamp DESC, request_id DESC);
CREATE INDEX IF NOT EXISTS idx_requests_conversation ON requests(conversation_id, timestamp DESC, request_id DESC) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_requests_api_key ON requests(api_key_id, timestamp DESC, request_id DESC) WHERE api_key_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_requests_profile ON requests(profile_id, timestamp DESC, request_id DESC) WHERE profile_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_requests_client_address ON requests(client_address, timestamp DESC, request_id DESC) WHERE client_address IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_requests_workload ON requests(workload, timestamp DESC, request_id DESC) WHERE workload IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_requests_client_host ON requests(client_host, timestamp DESC, request_id DESC) WHERE client_host IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_requests_client ON requests(client, timestamp DESC, request_id DESC) WHERE client IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_requests_workload_source ON requests(workload_source, timestamp DESC, request_id DESC) WHERE workload_source IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_requests_harness_session ON requests(harness_session_id, timestamp DESC, request_id DESC) WHERE harness_session_id IS NOT NULL;
-- Account-scoped routing health (routing/health.ts): the direct read for one provider, model and account.
CREATE INDEX IF NOT EXISTS idx_health_account ON requests(provider, model, api_key_id, timestamp DESC, request_id DESC) WHERE api_key_id IS NOT NULL;

-- One row per physical attempt of a multi-attempt request (health-samples.ts). top_target is 1 when
-- the attempt's provider and model equal the parent row's own.
CREATE TABLE IF NOT EXISTS request_attempts (
  provider        TEXT NOT NULL,
  model           TEXT NOT NULL,
  timestamp       INTEGER NOT NULL,
  request_id      TEXT NOT NULL,
  pos             INTEGER NOT NULL,
  top_target      INTEGER NOT NULL,
  status          INTEGER NOT NULL,
  duration_ms     INTEGER NOT NULL,
  error_code      TEXT,
  close_reason    TEXT,
  terminal_status TEXT,
  PRIMARY KEY (provider, model, timestamp DESC, request_id, pos)
) WITHOUT ROWID;
-- Other-parent health read: attempts to a candidate from parents whose own target differs, newest
-- first. Without the partial index that read walks the candidate's own-target attempts too.
CREATE INDEX IF NOT EXISTS idx_attempts_other_parent ON request_attempts(provider, model, timestamp DESC, request_id, pos) WHERE top_target = 0;
`;

// The index is a disposable projection, so it lives in its own directory: a deployment can keep
// it on storage it does not back up, beside canonical state it does.
export const HISTORY_DIR_NAME = "request-history";

export function historyIndexPath(configDir: string): string {
  return `${configDir.replace(/[\\/]+$/, "")}/${HISTORY_DIR_NAME}/${HISTORY_DB_FILENAME}`;
}

/** Where releases before the move kept the index; removed on the next open. */
export function legacyHistoryIndexPath(configDir: string): string {
  return `${configDir.replace(/[\\/]+$/, "")}/${HISTORY_DB_FILENAME}`;
}
