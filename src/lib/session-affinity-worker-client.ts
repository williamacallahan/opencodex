import { ConfigUninstallInProgressError } from "./config-ownership";
import { registerOptionalAsyncFlushHook } from "./optional-shutdown-hooks";
import { UnsafeSqlitePathError } from "./private-sqlite-path";
import { spawnWorker } from "./worker-embed";
import { createWorkerRestartBackoff } from "./worker-client-backoff";
import type { SessionAffinityDelta } from "./session-affinity-sqlite";
import type {
  SessionAffinityWorkerCommand,
  SessionAffinityWorkerErrorCode,
  SessionAffinityWorkerReply,
} from "./session-affinity-worker";

/** A wedged SQLite write must not hang callers forever; the worker is replaced and pending ops report failure. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** A terminated worker that never reports `close` (Bun 1.4.4) must not hold the next spawn forever. */
const RETIRE_GRACE_MS = 2_000;

export const SESSION_AFFINITY_WORKER_UNAVAILABLE_CODE = "EAFFINITY_WORKER_UNAVAILABLE";

interface Pending {
  control: boolean;
  resolve(reply: SessionAffinityWorkerReply): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  waitTimer?: ReturnType<typeof setTimeout>;
}

let worker: Worker | undefined;
let retiring: Promise<void> | undefined;
let shutdownHookRegistered = false;
let nextId = 1;
let globalEpoch = 0;
const dbEpochs = new Map<string, number>();
let backoffEnabled = true;
const restartBackoff = createWorkerRestartBackoff();
const pending = new Map<number, Pending>();

function unavailableError(message: string): Error {
  return Object.assign(new Error(message), { code: SESSION_AFFINITY_WORKER_UNAVAILABLE_CODE });
}

export function isSessionAffinityWorkerUnavailable(error: unknown): boolean {
  return error instanceof Error
    && (error as Error & { code?: unknown }).code === SESSION_AFFINITY_WORKER_UNAVAILABLE_CODE;
}

export class SessionAffinityWorkerStorageError extends Error {
  constructor(
    readonly causeError: Error,
    readonly durationMs: number,
  ) {
    super(causeError.message, { cause: causeError });
    this.name = "SessionAffinityWorkerStorageError";
  }
}

function reconstructDomainError(message: string, errorCode?: SessionAffinityWorkerErrorCode): Error {
  if (errorCode === "CONFIG_UNINSTALL_IN_PROGRESS") {
    const err = new ConfigUninstallInProgressError();
    if (message) err.message = message;
    return err;
  }
  if (errorCode === "UNSAFE_SQLITE_PATH") {
    const err = new UnsafeSqlitePathError();
    if (message) err.message = message;
    return err;
  }
  return new Error(message || "session affinity worker write failed");
}

function removePending(id: number): Pending | undefined {
  const entry = pending.get(id);
  if (!entry) return undefined;
  pending.delete(id);
  clearTimeout(entry.timer);
  if (entry.waitTimer) clearTimeout(entry.waitTimer);
  return entry;
}

function rejectAllPending(reason: Error): void {
  for (const [id, entry] of [...pending]) {
    removePending(id);
    entry.reject(reason);
  }
}

function dropWorker(reason: Error, countFailure = true): void {
  const dead = worker;
  worker = undefined;
  if (dead) {
    if (countFailure && pending.size > 0 && backoffEnabled) restartBackoff.recordFailure();
    const gone = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, RETIRE_GRACE_MS);
      timer.unref?.();
      dead.addEventListener("close", () => { clearTimeout(timer); resolve(); }, { once: true });
    }).then(() => { if (retiring === gone) retiring = undefined; });
    retiring = gone;
    try { dead.terminate(); } catch { /* already gone */ }
  }
  rejectAllPending(reason);
}

function workerEnded(ended: Worker, reason: Error): void {
  if (worker !== ended) return;
  worker = undefined;
  if (pending.size > 0 && backoffEnabled) restartBackoff.recordFailure();
  rejectAllPending(reason);
}

function ensureWorker(): Worker {
  if (worker) return worker;
  if (!shutdownHookRegistered) {
    shutdownHookRegistered = true;
    registerOptionalAsyncFlushHook("session-affinity-worker", () => shutdownSessionAffinityWorker());
  }
  const spawned = spawnWorker(new URL("./session-affinity-worker.ts", import.meta.url).href, "session-affinity-worker");
  spawned.onmessage = (event: MessageEvent<SessionAffinityWorkerReply>) => {
    const entry = removePending(event.data.id);
    if (entry && event.data.ok && !entry.control) restartBackoff.recordSuccess();
    entry?.resolve(event.data);
  };
  spawned.onerror = (event) => {
    if (worker === spawned) dropWorker(new Error(event.message || "session affinity worker failed"));
  };
  spawned.addEventListener("close", () => workerEnded(spawned, new Error("session affinity worker exited")), { once: true });
  (spawned as Worker & { unref(): void }).unref();
  worker = spawned;
  return spawned;
}

function runRequest(
  command: SessionAffinityWorkerCommand,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<SessionAffinityWorkerReply> {
  const control = command.op !== "commit";
  const commitDbPath = command.op === "commit" ? command.dbPath : undefined;
  const capturedGlobal = globalEpoch;
  const capturedDb = commitDbPath !== undefined ? (dbEpochs.get(commitDbPath) ?? 0) : 0;
  const isSuperseded = () =>
    commitDbPath !== undefined && (capturedGlobal !== globalEpoch || capturedDb !== (dbEpochs.get(commitDbPath) ?? 0));

  return new Promise<SessionAffinityWorkerReply>((resolve, reject) => {
    const id = nextId++;
    const effectiveTimeout = Math.max(1, timeoutMs);
    const timer = setTimeout(() => {
      const reason = new Error("session affinity worker request timed out");
      if (worker) {
        dropWorker(reason);
      } else {
        const entry = removePending(id);
        entry?.reject(reason);
      }
    }, effectiveTimeout);
    timer.unref?.();
    const entry: Pending = { control, resolve, reject, timer };
    pending.set(id, entry);
    const post = () => {
      if (!pending.has(id)) return;
      if (isSuperseded()) {
        removePending(id);
        resolve({ id, ok: false, durationMs: 0, error: "session affinity handle closed before commit" });
        return;
      }
      if (!worker && !control && backoffEnabled && restartBackoff.isCircuitOpen()) {
        removePending(id);
        reject(unavailableError("session affinity worker circuit open after repeated crashes"));
        return;
      }
      try {
        ensureWorker().postMessage({ ...command, id });
      } catch (error) {
        removePending(id);
        reject(unavailableError(error instanceof Error ? error.message : String(error)));
      }
    };
    const scheduleOrPost = () => {
      if (!pending.has(id)) return;
      if (isSuperseded()) {
        removePending(id);
        resolve({ id, ok: false, durationMs: 0, error: "session affinity handle closed before commit" });
        return;
      }
      if (!worker && !control && backoffEnabled) {
        if (restartBackoff.isCircuitOpen()) {
          removePending(id);
          reject(unavailableError("session affinity worker circuit open after repeated crashes"));
          return;
        }
        const delayMs = restartBackoff.remainingDelayMs();
        if (delayMs > 0) {
          if (delayMs >= effectiveTimeout) {
            removePending(id);
            reject(unavailableError("session affinity worker backing off after crash"));
            return;
          }
          entry.waitTimer = setTimeout(() => { entry.waitTimer = undefined; post(); }, delayMs);
          entry.waitTimer.unref?.();
          return;
        }
      }
      post();
    };
    if (retiring) void retiring.then(scheduleOrPost);
    else scheduleOrPost();
  });
}

/** Commit one incremental affinity delta on the dedicated SQLite worker thread. */
export async function commitSessionAffinityViaWorker(params: {
  dbPath: string;
  home: string;
  legacyJsonPath?: string;
  delta: SessionAffinityDelta;
}): Promise<{ durationMs: number }> {
  const reply = await runRequest({
    op: "commit",
    dbPath: params.dbPath,
    home: params.home,
    ...(params.legacyJsonPath !== undefined ? { legacyJsonPath: params.legacyJsonPath } : {}),
    delta: params.delta,
  });
  if (reply.ok) {
    return { durationMs: reply.durationMs ?? 0 };
  }
  const cause = reconstructDomainError(reply.error, reply.errorCode);
  throw new SessionAffinityWorkerStorageError(cause, reply.durationMs ?? 0);
}

/** Trigger a passive WAL checkpoint for `dbPath` if the worker holds it open. */
export async function checkpointSessionAffinityViaWorker(dbPath: string): Promise<void> {
  if (!worker && !retiring) return;
  await runRequest({ op: "checkpoint", dbPath });
}

/** Close the worker's handle for `dbPath` without blocking the caller when `checkpoint` is false. */
export function closeSessionAffinityViaWorker(dbPath: string, checkpoint = false): void {
  dbEpochs.set(dbPath, (dbEpochs.get(dbPath) ?? 0) + 1);
  if (!worker && !retiring) return;
  void runRequest({ op: "close", dbPath, checkpoint }).catch(() => undefined);
}

/** Close the worker's handle for `dbPath` and wait for completion. */
export async function closeSessionAffinityViaWorkerAsync(dbPath: string, checkpoint = false): Promise<void> {
  dbEpochs.set(dbPath, (dbEpochs.get(dbPath) ?? 0) + 1);
  if (!worker && !retiring) return;
  await runRequest({ op: "close", dbPath, checkpoint }).catch(() => undefined);
}

/** Checkpoint and close all open handles in the worker and release the worker thread. */
export async function shutdownSessionAffinityWorker(timeoutMs = 5_000): Promise<void> {
  globalEpoch += 1;
  dbEpochs.clear();
  if (!worker && !retiring && pending.size === 0) return;
  const deadline = Date.now() + Math.max(1, timeoutMs);
  if (retiring) {
    const budget = deadline - Date.now();
    if (budget > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          retiring,
          new Promise<void>(resolve => { timer = setTimeout(resolve, budget); timer.unref?.(); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (!worker && pending.size === 0) return;
  }
  const remaining = Math.max(1, deadline - Date.now());
  if (worker) {
    try {
      await runRequest({ op: "shutdown" }, remaining);
    } catch {
      /* best-effort shutdown */
    }
  }
  if (worker || pending.size > 0) {
    dropWorker(new Error("session affinity worker shut down"), false);
  }
}

/** Test seam: toggle restart backoff delay/circuit breaker and clear recorded failures. */
export function setSessionAffinityWorkerBackoffForTests(enabled: boolean): void {
  backoffEnabled = enabled;
  restartBackoff.reset();
}
