import { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { sameFileIdentity, type FileIdentity } from "../../lib/file-identity";
import { assertPrivateSqliteEntryOrMissing, assertPrivateSqliteSidecars } from "../../lib/private-sqlite-path";

const BATCH_SIZE = 256;
const TTL_MS = 24 * 60 * 60_000;

export interface CodexAffinityWorkerOp {
  sql: string;
  args: (string | number | null)[];
}

export interface CodexAffinityThreadTouch {
  rowKey: string;
  scope: string;
  accountId: string;
  fence: string;
  lastUsedAt: number;
}

export interface CodexAffinityIssuerTouch {
  rowKey: string;
  accountId: string;
  fence: string | null;
  lastUsedAt: number;
}

export type CodexAffinityWorkerRequest =
  | {
    id: number;
    op: "commit";
    dbPath: string;
    fileIdentity: FileIdentity;
    ops: CodexAffinityWorkerOp[];
    threadTouches: CodexAffinityThreadTouch[];
    issuerTouches: CodexAffinityIssuerTouch[];
    capRows: boolean;
  }
  | {
    id: number;
    op: "prune";
    dbPath: string;
    fileIdentity: FileIdentity;
    nowMs: number;
    threadTouches: CodexAffinityThreadTouch[];
    issuerTouches: CodexAffinityIssuerTouch[];
  }
  | { id: number; op: "shutdown" };

type CommandOf<T> = T extends { id: number } ? Omit<T, "id"> : never;
export type CodexAffinityWorkerCommand = CommandOf<CodexAffinityWorkerRequest>;

export type CodexAffinityWorkerReply =
  | { id: number; ok: true; durationMs: number }
  | { id: number; ok: false; durationMs: number; error: string; code?: string };

declare const self: Worker;

function assertWritableIdentity(dbPath: string, expected: FileIdentity): void {
  assertPrivateSqliteSidecars(dbPath);
  if (!assertPrivateSqliteEntryOrMissing(dbPath)) throw new Error("missing");
  const stat = lstatSync(dbPath, { bigint: true });
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1n ||
    (process.platform !== "win32" && stat.uid !== BigInt(process.getuid!()))
  ) {
    throw new Error("unsafe file");
  }
  if (!sameFileIdentity({ dev: stat.dev, ino: stat.ino }, expected)) {
    throw new Error("replaced");
  }
}

function applyTouches(
  db: Database,
  threadTouches: readonly CodexAffinityThreadTouch[],
  issuerTouches: readonly CodexAffinityIssuerTouch[],
): void {
  if (threadTouches.length > 0) {
    const updateThread = db.query(
      "UPDATE threads SET last_used_at=max(last_used_at, ?) WHERE row_key=? AND scope=? AND account_id=? AND fence=?",
    );
    for (const t of threadTouches) {
      updateThread.run(t.lastUsedAt, t.rowKey, t.scope, t.accountId, t.fence);
    }
  }
  if (issuerTouches.length > 0) {
    const updateIssuer = db.query(
      "UPDATE issuers SET last_used_at=max(last_used_at, ?) WHERE row_key=? AND account_id=? AND fence IS ?",
    );
    for (const t of issuerTouches) {
      updateIssuer.run(t.lastUsedAt, t.rowKey, t.accountId, t.fence);
    }
  }
}

function prune(db: Database, now: number, capRows: boolean): void {
  for (const table of ["threads", "issuers"]) {
    db.query(`DELETE FROM ${table} WHERE last_used_at < ? OR last_used_at > ?`).run(now - TTL_MS, now);
  }
  db.query("DELETE FROM threads WHERE created_at > ?").run(now);
  if (!capRows) return;
  if ((db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM threads").get()?.n ?? 0) > 2048) {
    db.exec("DELETE FROM threads WHERE rowid IN (SELECT rowid FROM threads ORDER BY (scope LIKE 'model-detour:%') ASC, last_used_at DESC, row_key, scope LIMIT -1 OFFSET 2048)");
  }
  if ((db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM issuers").get()?.n ?? 0) > 2048) {
    db.exec("DELETE FROM issuers WHERE rowid IN (SELECT rowid FROM issuers ORDER BY last_used_at DESC, row_key LIMIT -1 OFFSET 2048)");
  }
}

function errorCodeOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function runPruneOnly(
  db: Database,
  threadTouches: readonly CodexAffinityThreadTouch[],
  issuerTouches: readonly CodexAffinityIssuerTouch[],
  nowMs: number,
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    applyTouches(db, threadTouches, issuerTouches);
    prune(db, nowMs, true);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* no active transaction */ }
    throw error;
  }
}

function handleRequest(request: CodexAffinityWorkerRequest): CodexAffinityWorkerReply {
  if (request.op === "shutdown") {
    return { id: request.id, ok: true, durationMs: 0 };
  }
  const startedAt = performance.now();
  let db: Database | undefined;
  try {
    assertWritableIdentity(request.dbPath, request.fileIdentity);
    db = new Database(request.dbPath);
    db.exec("PRAGMA busy_timeout = 2000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA secure_delete = ON;");
    if (request.op === "prune") {
      runPruneOnly(db, request.threadTouches, request.issuerTouches, request.nowMs);
      return { id: request.id, ok: true, durationMs: performance.now() - startedAt };
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        db.exec("BEGIN IMMEDIATE");
        applyTouches(db, request.threadTouches, request.issuerTouches);
        for (let i = 0; i < request.ops.length; i++) {
          const op = request.ops[i]!;
          if (op.args.length) db.query(op.sql).run(...op.args);
          else db.exec(op.sql);
          if ((i + 1) % BATCH_SIZE === 0) {
            applyTouches(db, request.threadTouches, request.issuerTouches);
            prune(db, Date.now(), true);
          }
        }
        applyTouches(db, request.threadTouches, request.issuerTouches);
        prune(db, Date.now(), request.capRows);
        db.exec("COMMIT");
        return { id: request.id, ok: true, durationMs: performance.now() - startedAt };
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* no active transaction */ }
        if (attempt === 0 && errorCodeOf(error) === "SQLITE_FULL") {
          runPruneOnly(db, request.threadTouches, request.issuerTouches, Date.now());
          continue;
        }
        throw error;
      }
    }
    return { id: request.id, ok: false, durationMs: performance.now() - startedAt, error: "codex affinity commit retry exhausted" };
  } catch (error) {
    const code = errorCodeOf(error);
    return {
      id: request.id,
      ok: false,
      durationMs: performance.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      ...(code ? { code } : {}),
    };
  } finally {
    // Always close before replying so main-thread shutdown/reads never hit SQLITE_BUSY on an idle worker handle.
    try { db?.close(); } catch { /* preserve primary outcome */ }
  }
}

self.onmessage = (event: MessageEvent<CodexAffinityWorkerRequest>) => {
  self.postMessage(handleRequest(event.data));
};
