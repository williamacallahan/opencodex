/**
 * One write transaction, with one retry for a lock the kernel refused before anything ran.
 *
 * On macOS, Bun uses Apple's SQLite, whose file locks are taken on the first descriptor opened for the inode. While the serving
 * thread's retained read-only connection holds a read transaction, a Worker's `BEGIN IMMEDIATE` asks for its write lock on that
 * read-only descriptor and the kernel answers EBADF, which SQLite reports as `SQLITE_IOERR_LOCK` and not as busy. Nothing has
 * run at that point, so asking again a moment later is safe; a callback that was entered, a commit or an unlock is never replayed.
 * The wait blocks, so it happens only on a Worker; the serving thread takes the ordinary error path.
 */
import type { Database } from "bun:sqlite";
import { isMainThread } from "node:worker_threads";

const sleeper = new Int32Array(new SharedArrayBuffer(4));

export function immediateTransaction<T>(db: Database, body: () => T, recheck: () => void): T {
  // The lease is judged first, right before the transaction begins, and again before a retry.
  recheck();
  let entered = false;
  const run = (): T => db.transaction(() => { entered = true; return body(); }).immediate();
  try {
    return run();
  } catch (error) {
    const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
    if (process.platform !== "darwin" || isMainThread || entered || db.inTransaction || code !== "SQLITE_IOERR_LOCK") throw error;
    Atomics.wait(sleeper, 0, 0, 10 + Math.floor(Math.random() * 11));
    recheck();
    return run();
  }
}
