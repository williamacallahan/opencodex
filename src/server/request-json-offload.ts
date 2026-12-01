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
 * (about 0.1 ms per 6 MB), which keeps the original for the inline fallback.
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

interface Pending { resolve(reply: JsonParseReply): void; reject(reason: unknown): void }

let worker: Worker | undefined;
let nextId = 0;
let retryAt = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
const pending = new Map<number, Pending>();
const stats = { offloaded: 0, inline: 0 };

/** Bodies parsed on the worker, eligible bodies that fell back to the serving thread, and jobs in flight. */
export function offThreadParseStats(): { offloaded: number; inline: number; inFlight: number } {
  return { ...stats, inFlight: pending.size };
}

function failAll(reason: unknown): void {
  const jobs = [...pending.values()];
  pending.clear();
  for (const job of jobs) job.reject(reason);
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
  if (pending.size > 0) return;
  idleTimer = setTimeout(() => { if (pending.size === 0) stopWorker(new Error("idle")); }, IDLE_TERMINATE_MS);
  idleTimer.unref();
}

function ensureWorker(): Worker | undefined {
  if (worker) return worker;
  if (didRunOptionalShutdownHooks() || performance.now() < retryAt) return undefined;
  try {
    const created = spawnWorker(new URL("./request-json-worker.ts", import.meta.url).href, "request-json-worker");
    // A terminated worker's late events must not touch its replacement.
    created.onmessage = (event: MessageEvent<JsonParseReply>) => {
      if (worker !== created) return;
      const job = pending.get(event.data.id);
      pending.delete(event.data.id);
      job?.resolve(event.data);
      armIdle();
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

/** Terminate the worker; jobs in flight fall back to the serving thread. Used at shutdown and by tests. */
export function stopOffThreadParse(): void {
  stopWorker(new Error("stopped"));
  retryAt = 0;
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
  const target = ensureWorker();
  if (!target) { stats.inline++; return undefined; }
  signal?.throwIfAborted();
  const id = ++nextId;
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
  let onAbort: (() => void) | undefined;
  try {
    const reply = await new Promise<JsonParseReply>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      if (signal) {
        onAbort = () => { pending.delete(id); reject(signal.reason); armIdle(); };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      // An owned copy: the transfer detaches it, and the caller keeps the original for the fallback.
      const bytes = new Uint8Array(decoded);
      try {
        target.postMessage({ id, bytes, request } satisfies JsonParseJob, [bytes.buffer]);
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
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
