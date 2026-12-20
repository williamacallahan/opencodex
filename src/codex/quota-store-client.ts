import { recordQuotaStoreCommit, recordStorageWrite } from "../lib/runtime-telemetry-store";
import { createWorkerRestartBackoff } from "../lib/worker-client-backoff";
import { spawnWorker } from "../lib/worker-embed";
import type { QuotaStoreChanges } from "./quota-store";

export type QuotaStoreRequest =
  | { id: number; op: "commit"; dir: string; changes: QuotaStoreChanges }
  | { id: number; op: "wipe"; dir: string }
  /** Sync everything committed so far to the database file; the reply carries the `commit_seq` that covers, when the whole log was checkpointed. */
  | { id: number; op: "checkpoint"; dir: string }
  /** Close the worker's write handle (a clean stop; the next commit reopens). */
  | { id: number; op: "close" }
  /** Test seam: the worker's handle open and close counts. */
  | { id: number; op: "stats" }
  /** Test seam: the worker thread ends itself, as a crash or an OOM kill does, so the client's real exit path runs. */
  | { id: number; op: "exit" };
type QuotaStoreCommand = QuotaStoreRequest extends infer R ? R extends { id: number } ? Omit<R, "id"> : never : never;
export interface QuotaStoreReply { id: number; error?: string; /** BEGIN to COMMIT inside the worker, in milliseconds. */ commitMs?: number; durableCommitSeq?: number; handle?: { opens: number; closes: number; open: boolean } }

/** A hung disk must not hold a flush forever; the worker is replaced and the request fails so the dirty state is retried. */
let requestTimeoutMs = 30_000;
/** Test seam: shorten or restore the request timeout. */
export function setQuotaStoreRequestTimeoutForTests(ms: number | undefined): void { requestTimeoutMs = ms ?? 30_000; }
/** Test seam: how many workers have been alive at once (it must never exceed one). */
export function quotaStoreWorkerStatsForTests(): { live: number; maxLive: number } { return { live, maxLive }; }
/** Test seam: end the current worker as a crash would, without the request path knowing. */
export function killQuotaStoreWorkerForTests(): void { const w = worker; if (w) { w.terminate(); workerEnded(w, new Error("quota store worker exited")); } }
/** Test seam: toggle restart backoff delay/circuit breaker and clear recorded failures. */
export function setQuotaStoreWorkerBackoffForTests(enabled: boolean): void { backoffEnabled = enabled; restartBackoff.reset(); }

interface Pending { control: boolean; dir: string; resolve(reply: QuotaStoreReply): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>; waitTimer?: ReturnType<typeof setTimeout> }
let worker: Worker | undefined;
/** Resolves when a terminated worker has actually exited; no replacement is spawned before it does. */
let retiring: Promise<void> | undefined;
let live = 0;
let maxLive = 0;
let nextId = 1;
let backoffEnabled = true;
const restartBackoff = createWorkerRestartBackoff();
const pending = new Map<number, Pending>();

/** A terminated worker that never reports `close` (Bun 1.4.4) must not hold the next spawn forever. */
const RETIRE_GRACE_MS = 2_000;
const retiredWorkers = new WeakSet<Worker>();

/** Count a worker out exactly once, whichever of close, exit, error or the grace timer reports it first. */
function markGone(dead: Worker): boolean {
  if (retiredWorkers.has(dead)) return false;
  retiredWorkers.add(dead);
  live -= 1;
  return true;
}

function rejectAllPending(reason: Error): void {
  for (const [id, entry] of pending) { clearTimeout(entry.timer); if (entry.waitTimer) clearTimeout(entry.waitTimer); pending.delete(id); entry.reject(reason); }
}

function dropWorker(reason: Error): void {
  const dead = worker;
  worker = undefined;
  if (dead) {
    if (pending.size > 0 && backoffEnabled) restartBackoff.recordFailure();
    const gone = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, RETIRE_GRACE_MS);
      timer.unref?.();
      dead.addEventListener("close", () => { clearTimeout(timer); resolve(); }, { once: true });
    }).then(() => { markGone(dead); if (retiring === gone) retiring = undefined; });
    retiring = gone;
    try { dead.terminate(); } catch { /* already gone */ }
  }
  rejectAllPending(reason);
}

/** The worker ended on its own (crash, exit, error): forget it so the next request spawns a fresh one. */
function workerEnded(ended: Worker, reason: Error): void {
  markGone(ended);
  // A worker already replaced or dropped has nothing pending: its requests were rejected when it was dropped.
  if (worker !== ended) return;
  worker = undefined;
  if (pending.size > 0 && backoffEnabled) restartBackoff.recordFailure();
  rejectAllPending(reason);
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const spawned = spawnWorker(new URL("./quota-store-worker.ts", import.meta.url).href, "quota-store-worker");
  spawned.onmessage = (event: MessageEvent<QuotaStoreReply>) => {
    const entry = pending.get(event.data.id);
    if (!entry) return;
    pending.delete(event.data.id);
    clearTimeout(entry.timer);
    if (entry.waitTimer) clearTimeout(entry.waitTimer);
    if (event.data.error === undefined) {
      if (!entry.control) restartBackoff.recordSuccess();
      entry.resolve(event.data);
    } else entry.reject(new Error(event.data.error));
  };
  spawned.onerror = (event) => { if (worker === spawned) dropWorker(new Error(event.message || "quota store worker failed")); };
  spawned.addEventListener("close", () => workerEnded(spawned, new Error("quota store worker exited")), { once: true });
  // The database thread never keeps the process alive; shutdown waits for it only through the bounded flush.
  // Bun's Worker has unref(); its lib typings omit it.
  (spawned as Worker & { unref(): void }).unref();
  live += 1;
  maxLive = Math.max(maxLive, live);
  worker = spawned;
  return spawned;
}

/** Close the worker's write handle so the database is checkpointed; resolves at once when no worker exists. */
export function closeQuotaStoreWorkerHandle(): Promise<void> {
  return worker || pending.size > 0 ? runQuotaStoreRequest({ op: "close" }).then(() => undefined) : Promise.resolve();
}

/** Whether a request for this config directory has been posted and not yet answered. */
export function quotaStoreRequestInFlight(dir: string): boolean {
  for (const entry of pending.values()) if (entry.dir === dir) return true;
  return false;
}

/** Post one request to the database thread and resolve once it has committed (or failed). */
export function runQuotaStoreRequest(request: QuotaStoreCommand): Promise<QuotaStoreReply> {
  // Post to acknowledgment, on its own `quota_store` series: the JSON files that classify as `quota` are whole-file rewrites on the main thread and would hide the store's tail.
  const postedAt = performance.now();
  return new Promise<QuotaStoreReply>((settle, fail) => {
    const resolve = (reply: QuotaStoreReply) => {
      recordStorageWrite("quota_store", performance.now() - postedAt, false);
      // Time inside the worker, apart from the queue and the thread hops the series above also holds.
      if (reply.commitMs !== undefined) recordQuotaStoreCommit(reply.commitMs);
      settle(reply);
    };
    const reject = (error: Error) => { recordStorageWrite("quota_store", performance.now() - postedAt, true); fail(error); };
    const id = nextId++;
    const timer = setTimeout(() => dropWorker(new Error("quota store request timed out")), requestTimeoutMs);
    const control = request.op === "close" || request.op === "stats" || request.op === "exit";
    const entry: Pending = { control, dir: "dir" in request ? request.dir : "", resolve, reject, timer };
    pending.set(id, entry);
    const post = () => {
      if (!pending.has(id)) return;
      if (!worker && !control && backoffEnabled && restartBackoff.isCircuitOpen()) {
        pending.delete(id);
        clearTimeout(timer);
        if (entry.waitTimer) clearTimeout(entry.waitTimer);
        reject(new Error("quota store worker circuit open after repeated crashes"));
        return;
      }
      try {
        ensureWorker().postMessage({ ...request, id });
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        if (entry.waitTimer) clearTimeout(entry.waitTimer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const scheduleOrPost = () => {
      if (!pending.has(id)) return;
      if (!worker && !control && backoffEnabled) {
        if (restartBackoff.isCircuitOpen()) {
          pending.delete(id);
          clearTimeout(timer);
          reject(new Error("quota store worker circuit open after repeated crashes"));
          return;
        }
        const delayMs = restartBackoff.remainingDelayMs();
        if (delayMs > 0) {
          if (delayMs >= Math.max(1, requestTimeoutMs)) {
            pending.delete(id);
            clearTimeout(timer);
            reject(new Error("quota store worker backing off after crash"));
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
