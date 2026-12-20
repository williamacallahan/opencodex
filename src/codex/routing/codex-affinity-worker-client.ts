import type { FileIdentity } from "../../lib/file-identity";
import { createWorkerRestartBackoff } from "../../lib/worker-client-backoff";
import { spawnWorker } from "../../lib/worker-embed";
import type {
  CodexAffinityIssuerTouch,
  CodexAffinityThreadTouch,
  CodexAffinityWorkerCommand,
  CodexAffinityWorkerOp,
  CodexAffinityWorkerReply,
} from "./codex-affinity-worker";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const RETIRE_GRACE_MS = 2_000;

interface Pending {
  control: boolean;
  resolve(reply: CodexAffinityWorkerReply): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  waitTimer?: ReturnType<typeof setTimeout>;
}

let worker: Worker | undefined;
let retiring: Promise<void> | undefined;
let nextId = 1;
let globalEpoch = 0;
const dbEpochs = new Map<string, number>();
const restartBackoff = createWorkerRestartBackoff();
const pending = new Map<number, Pending>();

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
    if (countFailure && pending.size > 0) restartBackoff.recordFailure();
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
  if (pending.size > 0) restartBackoff.recordFailure();
  rejectAllPending(reason);
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const spawned = spawnWorker(
    new URL("./codex-affinity-worker.ts", import.meta.url).href,
    "codex-affinity-worker",
  );
  spawned.onmessage = (event: MessageEvent<CodexAffinityWorkerReply>) => {
    const entry = removePending(event.data.id);
    if (entry && event.data.ok && !entry.control) restartBackoff.recordSuccess();
    entry?.resolve(event.data);
  };
  spawned.onerror = (event) => {
    if (worker === spawned) dropWorker(new Error(event.message || "codex affinity worker failed"));
  };
  spawned.addEventListener("close", () => workerEnded(spawned, new Error("codex affinity worker exited")), { once: true });
  (spawned as Worker & { unref(): void }).unref();
  worker = spawned;
  return spawned;
}

function runRequest(
  command: CodexAffinityWorkerCommand,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<CodexAffinityWorkerReply> {
  const control = command.op === "shutdown";
  const dbPath = "dbPath" in command ? command.dbPath : undefined;
  const capturedGlobal = globalEpoch;
  const capturedDb = dbPath !== undefined ? (dbEpochs.get(dbPath) ?? 0) : 0;
  const isSuperseded = () =>
    dbPath !== undefined && (capturedGlobal !== globalEpoch || capturedDb !== (dbEpochs.get(dbPath) ?? 0));

  return new Promise<CodexAffinityWorkerReply>((resolve, reject) => {
    const id = nextId++;
    const effectiveTimeout = Math.max(1, timeoutMs);
    const timer = setTimeout(() => {
      const reason = new Error("codex affinity worker request timed out");
      if (worker) dropWorker(reason);
      else removePending(id)?.reject(reason);
    }, effectiveTimeout);
    timer.unref?.();
    const entry: Pending = { control, resolve, reject, timer };
    pending.set(id, entry);
    const post = () => {
      if (!pending.has(id)) return;
      if (isSuperseded()) {
        removePending(id);
        resolve({ id, ok: false, durationMs: 0, error: "superseded" });
        return;
      }
      if (!worker && !control && restartBackoff.isCircuitOpen()) {
        removePending(id);
        reject(new Error("codex affinity worker circuit open after repeated crashes"));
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
      if (isSuperseded()) {
        removePending(id);
        resolve({ id, ok: false, durationMs: 0, error: "superseded" });
        return;
      }
      if (!worker && !control) {
        if (restartBackoff.isCircuitOpen()) {
          removePending(id);
          reject(new Error("codex affinity worker circuit open after repeated crashes"));
          return;
        }
        const delayMs = restartBackoff.remainingDelayMs();
        if (delayMs > 0) {
          if (delayMs >= effectiveTimeout) {
            removePending(id);
            reject(new Error("codex affinity worker backing off after crash"));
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

export function commitCodexAffinityViaWorker(params: {
  dbPath: string;
  fileIdentity: FileIdentity;
  ops: CodexAffinityWorkerOp[];
  threadTouches: CodexAffinityThreadTouch[];
  issuerTouches: CodexAffinityIssuerTouch[];
  capRows: boolean;
}): Promise<CodexAffinityWorkerReply> {
  return runRequest({ op: "commit", ...params });
}

export function pruneCodexAffinityViaWorker(params: {
  dbPath: string;
  fileIdentity: FileIdentity;
  nowMs: number;
  threadTouches: CodexAffinityThreadTouch[];
  issuerTouches: CodexAffinityIssuerTouch[];
}): Promise<CodexAffinityWorkerReply> {
  return runRequest({ op: "prune", ...params });
}

export function closeCodexAffinityWorkerScope(dbPath: string): void {
  dbEpochs.set(dbPath, (dbEpochs.get(dbPath) ?? 0) + 1);
}

export async function shutdownCodexAffinityWorker(timeoutMs = 2_000): Promise<void> {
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
          new Promise<void>((resolve) => { timer = setTimeout(resolve, budget); timer.unref?.(); }),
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
      /* best-effort shutdown drain */
    }
  }
  if (worker || pending.size > 0) {
    dropWorker(new Error("codex affinity worker shut down"), false);
  }
}
