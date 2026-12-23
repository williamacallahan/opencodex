import { spawnWorker } from "../lib/worker-embed";
import { createWorkerRestartBackoff } from "../lib/worker-client-backoff";
import type { UsageAppendWorkerCommand, UsageAppendWorkerReply } from "./ledger-append-worker";

/** A wedged disk must not hang callers forever; the worker is replaced and pending callers receive failure. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** A terminated worker that never reports `close` (Bun 1.4.4) must not hold the next spawn forever. */
const RETIRE_GRACE_MS = 2_000;
/** Bounded queue cap for non-control appends so a stalled disk cannot grow memory unboundedly. */
export const USAGE_APPEND_MAX_QUEUED_OPS = 4_096;

interface Pending {
  control: boolean;
  configId?: number;
  resolve(reply: UsageAppendWorkerReply): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  waitTimer?: ReturnType<typeof setTimeout>;
}

type ConfigureCommand = Extract<UsageAppendWorkerCommand, { op: "configure" }>;

let worker: Worker | undefined;
let workerNeedsConfig = false;
let activeConfig: ConfigureCommand | undefined;
let retiring: Promise<void> | undefined;
let nextId = 1;
let queuedNonControl = 0;
let backoffEnabled = true;
const restartBackoff = createWorkerRestartBackoff();
const pending = new Map<number, Pending>();

function takePending(id: number): Pending | undefined {
  const entry = pending.get(id);
  if (!entry) return undefined;
  pending.delete(id);
  clearTimeout(entry.timer);
  if (entry.waitTimer) clearTimeout(entry.waitTimer);
  if (!entry.control) queuedNonControl = Math.max(0, queuedNonControl - 1);
  return entry;
}

function rejectAllPending(reason: Error): void {
  for (const [id, entry] of [...pending]) {
    takePending(id);
    entry.reject(reason);
  }
}

function dropWorker(reason: Error): void {
  const dead = worker;
  worker = undefined;
  workerNeedsConfig = false;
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
  workerNeedsConfig = false;
  if (pending.size > 0 && backoffEnabled) restartBackoff.recordFailure();
  rejectAllPending(reason);
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const spawned = spawnWorker(new URL("./ledger-append-worker.ts", import.meta.url).href, "usage-ledger-append-worker");
  spawned.onmessage = (event: MessageEvent<UsageAppendWorkerReply>) => {
    if (event.data.retireFailure !== undefined) {
      try { console.error(`[usage-ledger] the unfinished tail could not be fenced on close (${event.data.retireFailure})`); } catch { /* ignore */ }
    }
    const entry = takePending(event.data.id);
    if (!entry) return;
    if (event.data.ok && !entry.control) restartBackoff.recordSuccess();
    if (activeConfig && entry.configId === activeConfig.configId && (event.data.opened || (event.data.ok && event.data.endOffset !== undefined))) {
      activeConfig = { ...activeConfig, mayCreate: false, expectedLive: null };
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
  workerNeedsConfig = true;
  return spawned;
}

function isControlCommand(command: UsageAppendWorkerCommand): boolean {
  return command.op === "configure" || command.op === "close" || command.op === "detach" || command.op === "installSuccessor" || command.op === "setTestHold";
}

/** Post one ordered command to the usage-ledger append worker and await its reply. */
export function runUsageAppendWorkerRequest(
  command: UsageAppendWorkerCommand,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<UsageAppendWorkerReply> {
  const control = isControlCommand(command);
  if (!control && queuedNonControl >= USAGE_APPEND_MAX_QUEUED_OPS) {
    const error = Object.assign(new Error("usage append worker queue is full"), { code: "ENOBUFS" });
    return Promise.reject(error);
  }
  const commandConfigId = "configId" in command ? command.configId : undefined;
  if (command.op === "configure") {
    activeConfig = command;
  } else if (command.op === "close" || command.op === "detach") {
    activeConfig = undefined;
  } else if (command.op === "installSuccessor" && activeConfig) {
    activeConfig = { ...activeConfig, configId: command.configId, mayCreate: false, expectedLive: null };
  }
  return new Promise<UsageAppendWorkerReply>((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => dropWorker(new Error("usage append worker request timed out")), Math.max(1, timeoutMs));
    const entry: Pending = { control, ...(commandConfigId !== undefined ? { configId: commandConfigId } : {}), resolve, reject, timer };
    pending.set(id, entry);
    if (!control) queuedNonControl += 1;
    const post = () => {
      if (!pending.has(id)) return;
      if (!worker && !control && backoffEnabled && restartBackoff.isCircuitOpen()) {
        takePending(id);
        reject(Object.assign(new Error("usage append worker circuit open after repeated crashes"), { code: "ELEDGER_WORKER_BACKOFF" }));
        return;
      }
      try {
        const target = ensureWorker();
        if (workerNeedsConfig) {
          if (command.op === "configure" || command.op === "installSuccessor" || command.op === "close" || command.op === "detach") {
            workerNeedsConfig = false;
          } else if (command.op === "append" || command.op === "appendBatch") {
            workerNeedsConfig = false;
            // Replay active fenced configuration onto a freshly spawned worker only when it matches this append.
            if (activeConfig && activeConfig.configId === command.configId) {
              target.postMessage({ ...activeConfig, id: nextId++ });
            }
          }
        }
        target.postMessage({ ...command, id });
      } catch (error) {
        takePending(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const scheduleOrPost = () => {
      if (!pending.has(id)) return;
      if (!worker && !control && backoffEnabled) {
        if (restartBackoff.isCircuitOpen()) {
          takePending(id);
          reject(Object.assign(new Error("usage append worker circuit open after repeated crashes"), { code: "ELEDGER_WORKER_BACKOFF" }));
          return;
        }
        const delayMs = restartBackoff.remainingDelayMs();
        if (delayMs > 0) {
          if (delayMs >= Math.max(1, timeoutMs)) {
            takePending(id);
            reject(Object.assign(new Error("usage append worker backing off after crash"), { code: "ELEDGER_WORKER_BACKOFF" }));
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

/** Test seam: toggle restart backoff delay/circuit breaker and clear recorded failures. */
export function setUsageAppendWorkerBackoffForTests(enabled: boolean): void {
  backoffEnabled = enabled;
  restartBackoff.reset();
}
