import { recordStorageWrite } from "../lib/runtime-telemetry-store";
import { spawnWorker } from "../lib/worker-embed";
import type { QuotaStoreChanges } from "./quota-store";

export type QuotaStoreRequest =
  | { id: number; op: "commit"; dir: string; changes: QuotaStoreChanges }
  | { id: number; op: "wipe"; dir: string };
type QuotaStoreCommand = QuotaStoreRequest extends infer R ? R extends { id: number } ? Omit<R, "id"> : never : never;
export interface QuotaStoreReply { id: number; error?: string }

/** A hung disk must not hold a flush forever; the worker is replaced and the request fails so the dirty state is retried. */
let requestTimeoutMs = 30_000;
/** Test seam: shorten or restore the request timeout. */
export function setQuotaStoreRequestTimeoutForTests(ms: number | undefined): void { requestTimeoutMs = ms ?? 30_000; }
/** Test seam: how many workers have been alive at once (it must never exceed one). */
export function quotaStoreWorkerStatsForTests(): { live: number; maxLive: number } { return { live, maxLive }; }

interface Pending { dir: string; resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
let worker: Worker | undefined;
/** Resolves when a terminated worker has actually exited; no replacement is spawned before it does. */
let retiring: Promise<void> | undefined;
let live = 0;
let maxLive = 0;
let nextId = 1;
const pending = new Map<number, Pending>();

function dropWorker(reason: Error): void {
  const dead = worker;
  worker = undefined;
  if (dead) {
    retiring = new Promise<void>((resolve) => {
      dead.addEventListener("close", () => resolve(), { once: true });
    }).then(() => { retiring = undefined; });
    dead.terminate();
  }
  for (const [id, entry] of pending) { clearTimeout(entry.timer); entry.reject(reason); pending.delete(id); }
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const spawned = spawnWorker(new URL("./quota-store-worker.ts", import.meta.url).href, "quota-store-worker");
  spawned.onmessage = (event: MessageEvent<QuotaStoreReply>) => {
    const entry = pending.get(event.data.id);
    if (!entry) return;
    pending.delete(event.data.id);
    clearTimeout(entry.timer);
    if (event.data.error === undefined) entry.resolve();
    else entry.reject(new Error(event.data.error));
  };
  spawned.onerror = (event) => { if (worker === spawned) dropWorker(new Error(event.message || "quota store worker failed")); };
  // The database thread never keeps the process alive; shutdown waits for it only through the bounded flush.
  // Bun's Worker has unref(); its lib typings omit it.
  (spawned as Worker & { unref(): void }).unref();
  live += 1;
  maxLive = Math.max(maxLive, live);
  spawned.addEventListener("close", () => { live -= 1; }, { once: true });
  worker = spawned;
  return spawned;
}

/** Whether a request for this config directory has been posted and not yet answered. */
export function quotaStoreRequestInFlight(dir: string): boolean {
  for (const entry of pending.values()) if (entry.dir === dir) return true;
  return false;
}

/** Post one request to the database thread and resolve once it has committed (or failed). */
export function runQuotaStoreRequest(request: QuotaStoreCommand): Promise<void> {
  // Post to acknowledgment, on the same "quota" series the JSON saves feed, so save p99 is one measurement.
  const postedAt = performance.now();
  return new Promise<void>((settle, fail) => {
    const resolve = () => { recordStorageWrite("quota", performance.now() - postedAt, false); settle(); };
    const reject = (error: Error) => { recordStorageWrite("quota", performance.now() - postedAt, true); fail(error); };
    const id = nextId++;
    const timer = setTimeout(() => dropWorker(new Error("quota store request timed out")), requestTimeoutMs);
    pending.set(id, { dir: request.dir, resolve, reject, timer });
    const post = () => {
      if (!pending.has(id)) return;
      try {
        ensureWorker().postMessage({ ...request, id });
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
