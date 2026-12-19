import { spawnWorker } from "../lib/worker-embed";
import type { UsageAppendWorkerCommand, UsageAppendWorkerReply } from "./ledger-append-worker";

/** A wedged disk must not hang callers forever; the worker is replaced and pending callers receive failure. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** A terminated worker that never reports `close` (Bun 1.4.4) must not hold the next spawn forever. */
const RETIRE_GRACE_MS = 2_000;

interface Pending {
  resolve(reply: UsageAppendWorkerReply): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

let worker: Worker | undefined;
let retiring: Promise<void> | undefined;
let nextId = 1;
const pending = new Map<number, Pending>();

function rejectAllPending(reason: Error): void {
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer);
    pending.delete(id);
    entry.reject(reason);
  }
}

function dropWorker(reason: Error): void {
  const dead = worker;
  worker = undefined;
  if (dead) {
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
  rejectAllPending(reason);
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const spawned = spawnWorker(new URL("./ledger-append-worker.ts", import.meta.url).href, "usage-ledger-append-worker");
  spawned.onmessage = (event: MessageEvent<UsageAppendWorkerReply>) => {
    const entry = pending.get(event.data.id);
    if (!entry) return;
    pending.delete(event.data.id);
    clearTimeout(entry.timer);
    if (event.data.retireFailure !== undefined) {
      try { console.error(`[usage-ledger] the unfinished tail could not be fenced on close (${event.data.retireFailure})`); } catch { /* ignore */ }
    }
    entry.resolve(event.data);
  };
  spawned.onerror = (event) => {
    if (worker === spawned) dropWorker(new Error(event.message || "usage append worker failed"));
  };
  spawned.addEventListener("close", () => workerEnded(spawned, new Error("usage append worker exited")), { once: true });
  // The append thread never keeps the process alive; shutdown flushes it through explicit hooks.
  (spawned as Worker & { unref(): void }).unref();
  worker = spawned;
  return spawned;
}

/** Post one ordered command to the usage-ledger append worker and await its reply. */
export function runUsageAppendWorkerRequest(
  command: UsageAppendWorkerCommand,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<UsageAppendWorkerReply> {
  return new Promise<UsageAppendWorkerReply>((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => dropWorker(new Error("usage append worker request timed out")), Math.max(1, timeoutMs));
    pending.set(id, { resolve, reject, timer });
    const post = () => {
      if (!pending.has(id)) return;
      try {
        ensureWorker().postMessage({ ...command, id });
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    if (retiring) void retiring.then(post);
    else post();
  });
}

/** Close any open descriptor held by the worker without spawning one if none exists. */
export async function closeUsageAppendWorker(timeoutMs = 5_000): Promise<void> {
  if (!worker && pending.size === 0) return;
  if (timeoutMs <= 0) return;
  try {
    await runUsageAppendWorkerRequest({ op: "close" }, timeoutMs);
  } catch {
    // Callers are tearing down or flushing; a dropped worker already closed its descriptor.
  }
}

/** Test seam: block the worker thread while `Atomics.load(new Int32Array(buffer), 0) === 1`. */
export async function setUsageAppendWorkerHoldForTests(buffer: SharedArrayBuffer | null): Promise<void> {
  if (!buffer && !worker) return;
  await runUsageAppendWorkerRequest({ op: "setTestHold", buffer });
}

/** Test seam: end the active worker as a crash would. */
export function terminateUsageAppendWorkerForTests(): void {
  const dead = worker;
  if (!dead) return;
  dead.terminate();
  workerEnded(dead, new Error("usage append worker exited"));
}
