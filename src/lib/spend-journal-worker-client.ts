import { spawnWorker } from "./worker-embed";
import { createWorkerRestartBackoff } from "./worker-client-backoff";
import type { SpendJournalWorkerCommand, SpendJournalWorkerReply } from "./spend-journal-worker";

/** A wedged disk must not hang callers forever; the worker is replaced and pending ops report failure. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** A terminated worker that never reports `close` (Bun 1.4.4) must not hold the next spawn forever. */
const RETIRE_GRACE_MS = 2_000;

export const SPEND_JOURNAL_MAX_QUEUED_OPS = 4_096;
export const SPEND_JOURNAL_MAX_QUEUED_BYTES = 16 * 1024 * 1024;

interface Pending {
  control: boolean;
  path: string | undefined;
  bytes: number;
  resolve(reply: SpendJournalWorkerReply): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  waitTimer?: ReturnType<typeof setTimeout>;
}

let worker: Worker | undefined;
let retiring: Promise<void> | undefined;
let nextId = 1;
let queuedBytes = 0;
let backoffEnabled = true;
const restartBackoff = createWorkerRestartBackoff();
const pending = new Map<number, Pending>();
const drainWaiters: Array<() => void> = [];

function notifyIfDrained(): void {
  if (pending.size > 0) return;
  const waiters = drainWaiters.splice(0);
  for (const wake of waiters) wake();
}

function removePending(id: number): Pending | undefined {
  const entry = pending.get(id);
  if (!entry) return undefined;
  pending.delete(id);
  clearTimeout(entry.timer);
  if (entry.waitTimer) clearTimeout(entry.waitTimer);
  queuedBytes = Math.max(0, queuedBytes - entry.bytes);
  notifyIfDrained();
  return entry;
}

function rejectAllPending(reason: Error): void {
  for (const [id, entry] of [...pending]) {
    removePending(id);
    entry.reject(reason);
  }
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
  const spawned = spawnWorker(new URL("./spend-journal-worker.ts", import.meta.url).href, "spend-journal-worker");
  spawned.onmessage = (event: MessageEvent<SpendJournalWorkerReply>) => {
    const entry = removePending(event.data.id);
    if (entry && event.data.ok && !entry.control) restartBackoff.recordSuccess();
    entry?.resolve(event.data);
  };
  spawned.onerror = (event) => {
    if (worker === spawned) dropWorker(new Error(event.message || "spend journal worker failed"));
  };
  spawned.addEventListener("close", () => workerEnded(spawned, new Error("spend journal worker exited")), { once: true });
  // The journal thread never keeps the process alive; shutdown flushes it through explicit hooks.
  (spawned as Worker & { unref(): void }).unref();
  worker = spawned;
  return spawned;
}

export function canEnqueueSpendJournalOp(bytes: number): boolean {
  return pending.size < SPEND_JOURNAL_MAX_QUEUED_OPS && queuedBytes + bytes <= SPEND_JOURNAL_MAX_QUEUED_BYTES;
}

export function hasActiveSpendJournalWorker(): boolean {
  return worker !== undefined || retiring !== undefined || pending.size > 0;
}

export function hasPendingSpendJournalWorkerOps(path?: string): boolean {
  if (path === undefined) return pending.size > 0;
  for (const entry of pending.values()) {
    if (entry.path === path) return true;
  }
  return false;
}

/** Post one ordered command to the spend-journal worker and await its reply. */
export function runSpendJournalWorkerRequest(
  command: SpendJournalWorkerCommand,
  bytes = 0,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<SpendJournalWorkerReply> {
  const control = command.op === "close" || command.op === "setTestHold";
  return new Promise<SpendJournalWorkerReply>((resolve, reject) => {
    const id = nextId++;
    const trackedBytes = Math.max(0, bytes);
    const timer = setTimeout(() => dropWorker(new Error("spend journal worker request timed out")), Math.max(1, timeoutMs));
    const entry: Pending = {
      control,
      path: "path" in command ? command.path : undefined,
      bytes: trackedBytes,
      resolve,
      reject,
      timer,
    };
    pending.set(id, entry);
    queuedBytes += trackedBytes;
    const post = () => {
      if (!pending.has(id)) return;
      if (!worker && !control && backoffEnabled && restartBackoff.isCircuitOpen()) {
        removePending(id);
        reject(Object.assign(new Error("spend journal worker circuit open after repeated crashes"), { code: "ESPEND_WORKER_BACKOFF" }));
        return;
      }
      try {
        ensureWorker().postMessage({ ...command, id });
      } catch (error) {
        removePending(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const scheduleOrPost = () => {
      if (!pending.has(id)) return;
      if (!worker && !control && backoffEnabled) {
        if (restartBackoff.isCircuitOpen()) {
          removePending(id);
          reject(Object.assign(new Error("spend journal worker circuit open after repeated crashes"), { code: "ESPEND_WORKER_BACKOFF" }));
          return;
        }
        const delayMs = restartBackoff.remainingDelayMs();
        if (delayMs > 0) {
          if (delayMs >= Math.max(1, timeoutMs)) {
            removePending(id);
            reject(Object.assign(new Error("spend journal worker backing off after crash"), { code: "ESPEND_WORKER_BACKOFF" }));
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

/**
 * Wait for all queued ops ahead of `close` to drain and close the worker handle for `path`.
 * Returns `true` only once the worker confirmed `close` (or exited cleanly); returns `false` if
 * a wedged worker had to be terminated and exit confirmation is still pending.
 */
export async function quiesceSpendJournalWorker(path?: string, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<boolean> {
  if (!worker && !retiring && pending.size === 0) return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  if (retiring) {
    const initialBudget = deadline - Date.now();
    if (initialBudget > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          retiring,
          new Promise<void>(resolve => { timer = setTimeout(resolve, initialBudget); timer.unref?.(); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (!worker && pending.size === 0 && !retiring) return true;
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) return false;
  try {
    const reply = await runSpendJournalWorkerRequest(path === undefined ? { op: "close" } : { op: "close", path }, 0, remaining);
    return reply.ok;
  } catch {
    // If the worker was terminated mid-close, wait briefly for exit confirmation before returning false.
    const waitRetire = retiring;
    const retireBudget = deadline - Date.now();
    if (waitRetire && retireBudget > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          waitRetire,
          new Promise<void>(resolve => { timer = setTimeout(resolve, retireBudget); timer.unref?.(); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return !retiring && !worker;
  }
}

/** Wait for in-flight ops to finish (bounded) and close the worker's open handle. */
export async function flushSpendJournalWorker(timeoutMs = 5_000): Promise<void> {
  const startedAt = Date.now();
  if (pending.size > 0) {
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        const index = drainWaiters.indexOf(wake);
        if (index >= 0) drainWaiters.splice(index, 1);
        resolve();
      }, Math.max(0, timeoutMs));
      const wake = () => { clearTimeout(timer); resolve(); };
      drainWaiters.push(wake);
    });
  }
  const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
  if (remainingMs > 0) await quiesceSpendJournalWorker(undefined, remainingMs);
}

/** Test seam: block the worker thread while `Atomics.load(new Int32Array(buffer), 0) === 1`. */
export async function setSpendJournalWorkerHoldForTests(buffer: SharedArrayBuffer | null): Promise<void> {
  if (!buffer && !worker) return;
  await runSpendJournalWorkerRequest({ op: "setTestHold", buffer });
}

/** Test seam: end the active worker as a crash would. */
export function terminateSpendJournalWorkerForTests(): void {
  const dead = worker;
  if (!dead) return;
  dead.terminate();
  workerEnded(dead, new Error("spend journal worker exited"));
}

/** Test seam: toggle restart backoff delay/circuit breaker and clear recorded failures. */
export function setSpendJournalWorkerBackoffForTests(enabled: boolean): void {
  backoffEnabled = enabled;
  restartBackoff.reset();
}
