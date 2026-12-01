import { didRunOptionalShutdownHooks, registerOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { spawnWorker } from "../lib/worker-embed";
import { DuplicateJsonKeyError, type JsonBodyParseRequest, type JsonBodyParseResult } from "./json-body-parse";

/**
 * Parsing a large JSON request body on a worker thread.
 *
 * `JSON.parse` of a 6 MB Claude Messages body holds the serving thread for about 22 ms, and a
 * 17 MB body for several times that; every health check and stream chunk behind it waits. Past
 * `OFF_THREAD_PARSE_MIN_BYTES` the decode, parse and sizing walk run on one resident worker, and
 * the serving thread receives only the finished tree. Measured on Bun 1.4.4 (Apple arm64, 14 warm
 * runs): the serving thread spends 0.93, 2.61 and 5.57 ms receiving the result of a 2, 6 and 12 MB
 * body, against 7.29, 22.40 and 42.21 ms parsing it inline. The body goes over as an owned copy
 * (about 0.1 ms per 6 MB), which keeps the original for the inline fallback. Jobs wait in a FIFO on
 * the serving thread and the copy is made only when a job is posted, so a burst of large bodies is
 * held once each, never twice, and a request cancelled while queued is never posted.
 *
 * The worker never decides an outcome. When it is unavailable (spawn failure, crash, shutdown,
 * a tree that cannot be cloned) the caller parses inline and the request is unaffected. A worker
 * that failed is not respawned for `FAULT_BACKOFF_MS`.
 */
export const OFF_THREAD_PARSE_MIN_BYTES = 1024 * 1024;
const IDLE_TERMINATE_MS = 60_000;
const FAULT_BACKOFF_MS = 30_000;

export interface JsonParseJob { id: number; bytes: Uint8Array; request: JsonBodyParseRequest }
export type JsonParseReply =
  | { id: number; ok: true; result: JsonBodyParseResult }
  | { id: number; ok: false; unavailable?: true; error: { name: string; message: string; key?: string } };

interface Job {
  id: number;
  decoded: Uint8Array;
  request: JsonBodyParseRequest;
  signal: AbortSignal | undefined;
  /** The caller was already answered (abort); the worker's reply, when it comes, is dropped unread. */
  cancelled: boolean;
  resolve(reply: JsonParseReply): void;
  reject(reason: unknown): void;
}

let worker: Worker | undefined;
let nextId = 0;
let retryAt = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
/** Jobs waiting for their turn. They hold only the caller's own decoded bytes; the copy is made at dispatch. */
const queue: Job[] = [];
/** The one job the worker holds. */
let current: Job | undefined;
const stats = { offloaded: 0, inline: 0, posted: 0 };

/**
 * Counters for tests: bodies parsed on the worker, eligible bodies that fell back to the serving
 * thread, jobs posted to the worker, the job in flight (0 or 1) and the jobs queued behind it.
 */
export function offThreadParseStateForTests(): { offloaded: number; inline: number; posted: number; inFlight: number; queued: number } {
  return { ...stats, inFlight: current ? 1 : 0, queued: queue.length };
}

function failAll(reason: unknown): void {
  const jobs = [...(current ? [current] : []), ...queue];
  current = undefined;
  queue.length = 0;
  for (const job of jobs) if (!job.cancelled) job.reject(reason);
}

function stopWorker(reason: unknown): void {
  const old = worker;
  worker = undefined;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = undefined;
  old?.terminate();
  failAll(reason);
}

function fault(reason: unknown): void {
  retryAt = performance.now() + FAULT_BACKOFF_MS;
  stopWorker(reason);
}

function armIdle(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = undefined;
  if (current || queue.length > 0) return;
  idleTimer = setTimeout(() => { if (!current && queue.length === 0) stopWorker(new Error("idle")); }, IDLE_TERMINATE_MS);
  idleTimer.unref();
}

/**
 * Post the next queued job when the worker is free. Each body is copied only now, so bodies waiting
 * their turn are held once (by their caller), not twice. A job whose request was cancelled while it
 * waited is never posted.
 */
function pump(): void {
  const target = worker;
  if (!target || current) return;
  for (let job = queue.shift(); job; job = queue.shift()) {
    if (job.signal?.aborted) { job.cancelled = true; job.reject(job.signal.reason); continue; }
    // An owned copy: the transfer detaches it, and the caller keeps the original for the fallback.
    const bytes = new Uint8Array(job.decoded);
    current = job;
    try {
      target.postMessage({ id: job.id, bytes, request: job.request } satisfies JsonParseJob, [bytes.buffer]);
      stats.posted++;
      return;
    } catch (error) {
      current = undefined;
      job.reject(error);
    }
  }
  armIdle();
}

function ensureWorker(): Worker | undefined {
  if (worker) return worker;
  if (didRunOptionalShutdownHooks() || performance.now() < retryAt) return undefined;
  try {
    const created = spawnWorker(new URL("./request-json-worker.ts", import.meta.url).href, "request-json-worker");
    // A terminated worker's late events must not touch its replacement.
    created.onmessage = (event: MessageEvent<JsonParseReply>) => {
      if (worker !== created) return;
      const job = current;
      if (!job || job.id !== event.data.id) return;
      current = undefined;
      if (!job.cancelled) job.resolve(event.data);
      pump();
    };
    created.onerror = () => { if (worker === created) fault(new Error("request json worker error")); };
    created.addEventListener("messageerror", () => { if (worker === created) fault(new Error("request json worker message error")); });
    worker = created;
    registerOptionalShutdownHook("request-json-worker", () => stopWorker(new Error("shutdown")));
    return created;
  } catch {
    retryAt = performance.now() + FAULT_BACKOFF_MS;
    return undefined;
  }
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
  if (!ensureWorker()) { stats.inline++; return undefined; }
  signal?.throwIfAborted();
  let onAbort: (() => void) | undefined;
  try {
    const reply = await new Promise<JsonParseReply>((resolve, reject) => {
      const job: Job = { id: ++nextId, decoded, request, signal, cancelled: false, resolve, reject };
      if (signal) {
        onAbort = () => {
          job.cancelled = true;
          const at = queue.indexOf(job);
          if (at >= 0) queue.splice(at, 1);
          reject(signal.reason);
          // A job already on the worker finishes there; its reply is dropped and the next job waits for it.
          armIdle();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
      queue.push(job);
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
