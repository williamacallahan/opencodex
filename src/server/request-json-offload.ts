import { didRunOptionalShutdownHooks, registerOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { spawnWorker } from "../lib/worker-embed";
import { DuplicateJsonKeyError, type JsonBodyParseRequest, type JsonBodyParseResult } from "./json-body-parse";

/**
 * Parsing a very large JSON request body on a worker thread.
 *
 * `JSON.parse` of a 6+ MB body holds the serving thread while health checks and stream chunks wait,
 * whereas Bun Linux x86_64 measurements show inline `JSON.parse`
 * is ~2x faster than Worker `structuredClone` offload up through 4 MiB (512 KiB: 0.489ms vs 1.006ms;
 * 1 MiB: 0.767ms vs 1.631ms; 2 MiB: 1.416ms vs 2.674ms; 4 MiB: 3.106ms vs 5.985ms) without pinning
 * multi-hundred-MB worker JSC arenas. Past `OFF_THREAD_PARSE_MIN_BYTES` (4 MiB) the decode, parse and
 * sizing walk run on a bounded, periodically recycled worker pool, and the serving thread receives
 * the finished tree.
 *
 * The worker never decides an outcome. When it is unavailable (spawn failure, crash, shutdown,
 * a tree that cannot be cloned) the caller parses inline and the request is unaffected. A worker
 * that failed is not respawned for `FAULT_BACKOFF_MS`.
 */
export const OFF_THREAD_PARSE_MIN_BYTES = 4 * 1024 * 1024;
const IDLE_TERMINATE_MS = 60_000;
const FAULT_BACKOFF_MS = 30_000;
const WORKER_RECYCLE_MAX_JOBS = 250;
const WORKER_RECYCLE_MAX_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_WORKERS = 4;
let maxWorkers = DEFAULT_MAX_WORKERS;

/** Test-only: cap or restore the off-thread JSON parse worker pool size. */
export function setOffThreadWorkerLimitForTests(limit: number | undefined): void {
  maxWorkers = limit ?? DEFAULT_MAX_WORKERS;
}

export interface JsonParseJob { id: number; bytes: Uint8Array; request: JsonBodyParseRequest }
export type JsonParseReply =
  | { id: number; ok: true; result: JsonBodyParseResult }
  | { id: number; ok: false; unavailable?: true; error: { name: string; message: string; key?: string } };

// The occupied slot must not keep the caller's body or promise alive after an abort.
interface Job {
  id: number;
  byteLength: number;
  resolve: ((reply: JsonParseReply) => void) | undefined;
  reject: ((reason: unknown) => void) | undefined;
}

interface QueuedBody {
  job: Job;
  decoded: Uint8Array;
  request: JsonBodyParseRequest;
  signal: AbortSignal | undefined;
  previous: QueuedBody | undefined;
  next: QueuedBody | undefined;
}

interface WorkerSlot {
  worker: Worker;
  current: Job | undefined;
  jobsCompleted: number;
  bytesParsed: number;
}

const slots = new Set<WorkerSlot>();
let shutdownHookRegistered = false;
let nextId = 0;
let retryAt = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
// A request can unlink its own body without shifting or scanning the FIFO.
let queueHead: QueuedBody | undefined;
let queueTail: QueuedBody | undefined;
const stats = { offloaded: 0, inline: 0, posted: 0 };

function unlink(body: QueuedBody): void {
  if (body.previous) body.previous.next = body.next;
  else if (queueHead === body) queueHead = body.next;
  else return; // Already dispatched or rejected.
  if (body.next) body.next.previous = body.previous;
  else queueTail = body.previous;
  body.previous = body.next = undefined;
}

function rejectJob(job: Job, reason: unknown): void {
  job.reject?.(reason);
  job.resolve = job.reject = undefined;
}

function activeInFlightCount(): number {
  let count = 0;
  for (const slot of slots) if (slot.current) count += 1;
  return count;
}

/**
 * Counters for tests: bodies parsed on workers, eligible bodies that fell back to the serving
 * thread, jobs posted to workers, jobs currently running in workers, and jobs queued behind them.
 */
export function offThreadParseStateForTests(): { offloaded: number; inline: number; posted: number; inFlight: number; queued: number } {
  let queued = 0;
  for (let body = queueHead; body; body = body.next) queued++;
  return { ...stats, inFlight: activeInFlightCount(), queued };
}

function rejectPendingQueue(reason: unknown): void {
  while (queueHead) {
    const body = queueHead;
    unlink(body);
    rejectJob(body.job, reason);
  }
}

function stopWorkers(reason: unknown): void {
  const all = [...slots];
  slots.clear();
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = undefined;
  rejectPendingQueue(reason);
  for (const slot of all) {
    const job = slot.current;
    slot.current = undefined;
    slot.worker.terminate();
    if (job) rejectJob(job, reason);
  }
}

function faultSlot(slot: WorkerSlot, reason: unknown): void {
  if (!slots.has(slot)) return;
  slots.delete(slot);
  slot.worker.terminate();
  const dropped = slot.current;
  slot.current = undefined;
  if (dropped) rejectJob(dropped, reason);
  if (slots.size === 0) {
    retryAt = performance.now() + FAULT_BACKOFF_MS;
    rejectPendingQueue(reason);
  } else {
    pump();
  }
}

function armIdle(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = undefined;
  if (slots.size === 0) return;
  for (const slot of slots) if (slot.current) return;
  idleTimer = setTimeout(() => {
    if (!queueHead && activeInFlightCount() === 0) stopWorkers(new Error("idle"));
  }, IDLE_TERMINATE_MS);
  idleTimer.unref();
}

function spawnSlot(): WorkerSlot | undefined {
  if (didRunOptionalShutdownHooks() || performance.now() < retryAt) return undefined;
  try {
    const created = spawnWorker(new URL("./request-json-worker.ts", import.meta.url).href, "request-json-worker");
    const slot: WorkerSlot = { worker: created, current: undefined, jobsCompleted: 0, bytesParsed: 0 };
    // A terminated worker's late events must not touch active pool state.
    created.onmessage = (event: MessageEvent<JsonParseReply>) => {
      if (!slots.has(slot)) return;
      const job = slot.current;
      if (!job) return;
      const reply = event.data;
      if (job.id !== reply.id) return;
      slot.current = undefined;
      slot.jobsCompleted += 1;
      slot.bytesParsed += job.byteLength;
      job.resolve?.(reply);
      // Retire saturated workers between jobs so JSC structured-clone arenas return to the OS.
      if (slot.jobsCompleted >= WORKER_RECYCLE_MAX_JOBS || slot.bytesParsed >= WORKER_RECYCLE_MAX_BYTES) {
        slots.delete(slot);
        slot.worker.terminate();
      }
      pump();
    };
    created.onerror = () => faultSlot(slot, new Error("request json worker error"));
    created.addEventListener("messageerror", () => faultSlot(slot, new Error("request json worker message error")));
    slots.add(slot);
    if (!shutdownHookRegistered) {
      shutdownHookRegistered = true;
      registerOptionalShutdownHook("request-json-worker", () => {
        shutdownHookRegistered = false;
        stopWorkers(new Error("shutdown"));
      });
    }
    return slot;
  } catch {
    retryAt = performance.now() + FAULT_BACKOFF_MS;
    return undefined;
  }
}

function nextFreeSlot(): WorkerSlot | undefined {
  for (const slot of slots) {
    if (!slot.current) return slot;
  }
  if (slots.size < maxWorkers) return spawnSlot();
  return undefined;
}

/**
 * Post queued jobs onto idle or newly spawned worker slots up to `maxWorkers`. Each body is copied
 * only on dispatch, so queued bodies are retained once (by their caller) and aborted jobs never post.
 */
function pump(): void {
  while (queueHead) {
    const target = nextFreeSlot();
    if (!target) {
      if (slots.size === 0) rejectPendingQueue(new Error("request json worker unavailable"));
      return;
    }
    const body = queueHead;
    unlink(body);
    const { job, signal } = body;
    if (signal?.aborted) {
      rejectJob(job, signal.reason);
      continue;
    }
    // An owned copy: the transfer detaches it, and the caller keeps the original for the fallback.
    const bytes = new Uint8Array(body.decoded);
    job.byteLength = bytes.byteLength;
    target.current = job;
    try {
      target.worker.postMessage({ id: job.id, bytes, request: body.request } satisfies JsonParseJob, [bytes.buffer]);
      stats.posted++;
      if (!queueHead) return;
    } catch (error) {
      target.current = undefined;
      rejectJob(job, error);
    }
  }
  armIdle();
}

function ensureWorker(): boolean {
  if (slots.size > 0) return true;
  return spawnSlot() !== undefined;
}

function revive(error: { name: string; message: string; key?: string }): Error {
  if (error.name === "DuplicateJsonKeyError") return new DuplicateJsonKeyError(error.key ?? "");
  if (error.name === "SyntaxError") return new SyntaxError(error.message);
  if (error.name === "RangeError") return new RangeError(error.message);
  return new Error(error.message);
}

/**
 * Parse `decoded` on the worker. Resolves to the parse result, throws what the inline parse would
 * throw (`SyntaxError`, `DuplicateJsonKeyError`) or the caller's abort reason, and resolves to
 * `undefined` when the worker cannot take the job and the caller must parse inline.
 */
export async function parseJsonBodyOffThread(
  decoded: Uint8Array,
  request: JsonBodyParseRequest,
  signal?: AbortSignal,
): Promise<JsonBodyParseResult | undefined> {
  signal?.throwIfAborted();
  if (!ensureWorker()) { stats.inline++; return undefined; }
  let onAbort: (() => void) | undefined;
  try {
    const reply = await new Promise<JsonParseReply>((resolve, reject) => {
      const job: Job = { id: ++nextId, byteLength: 0, resolve, reject };
      const body: QueuedBody = { job, decoded, request, signal, previous: queueTail, next: undefined };
      if (signal) {
        onAbort = () => {
          unlink(body);
          // An in-flight abort releases the waiter, but only the worker's reply releases the slot.
          rejectJob(job, signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
      if (queueTail) queueTail.next = body;
      else queueHead = body;
      queueTail = body;
      pump();
    });
    if (!reply.ok) {
      if (reply.unavailable) { stats.inline++; return undefined; }
      throw revive(reply.error);
    }
    stats.offloaded++;
    return reply.result;
  } catch (error) {
    if (signal?.aborted && error === signal.reason) throw error;
    if (error instanceof SyntaxError || error instanceof DuplicateJsonKeyError || error instanceof RangeError) throw error;
    // The worker died, stopped or refused the job: not a verdict on the body.
    stats.inline++;
    return undefined;
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}
