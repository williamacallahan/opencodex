/**
 * The one read-only connection to the usage filter index that this process keeps open.
 *
 * Every management read used to open and close its own handle, and a candidate pager held one for
 * as long as its caller kept it. A single shared handle removes the per-read open, and it is safe
 * to share because nothing is ever held on it across a turn: a caller borrows it for synchronous
 * SQLite work only, so no read snapshot, cursor or statement outlives the borrow and a peer
 * process's commit is visible to the very next one.
 *
 * The handle belongs to one file, not one pathname: it is kept while the path's (dev, inode) is
 * unchanged and closed and reopened when the file is replaced, removed or another home is asked for.
 * A platform that reports no inode gets a one-shot handle, since the pathname alone proves nothing.
 * Writers never use this handle; they open their own and close it.
 */
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { hasSpendLedgerOwnerForHome, onSpendLedgerOwnerReleased } from "../lib/spend-ledger-owner";
import { didRunOptionalShutdownHooks, registerOptionalShutdownHook } from "../lib/optional-shutdown-hooks";

const SHUTDOWN_HOOK_KEY = "usage-filter-index-reader";

interface OpenReader {
  path: string;
  dev: bigint;
  ino: bigint;
  db: Database;
}

interface BorrowedReader {
  db: Database;
  /** A handle the process does not keep: closed when the borrow ends. */
  oneShot: boolean;
}

let current: OpenReader | null = null;
const activeScans = new Map<string, number>();

/** An unleased Windows aggregate may keep its connection between pages, but never after its last scan. */
export function beginUsageFilterIndexScan(path: string): (() => void) | undefined {
  if (process.platform !== "win32" || hasSpendLedgerOwnerForHome(dirname(dirname(path)))) return;
  activeScans.set(path, (activeScans.get(path) ?? 0) + 1);
  return () => {
    const remaining = activeScans.get(path)! - 1;
    if (remaining > 0) activeScans.set(path, remaining);
    else {
      activeScans.delete(path);
      if (current?.path === path) closeUsageFilterIndexReader();
    }
  };
}

function closeQuietly(db: Database): void {
  try { db.close(true); } catch { /* the file may already be gone; the connection is released either way */ }
}

/** Close the kept handle: shutdown, a test teardown, or a home about to be replaced or removed. */
export function closeUsageFilterIndexReader(): void {
  const open = current;
  current = null;
  if (open) closeQuietly(open.db);
}

onSpendLedgerOwnerReleased(closeUsageFilterIndexReader);

function borrow(path: string): BorrowedReader {
  // Nothing would close a handle opened now, and the process is draining: refuse before touching SQLite.
  if (didRunOptionalShutdownHooks()) throw new Error("usage filter index reader is shut down");
  let before;
  try {
    before = statSync(path, { bigint: true });
  } catch (error) {
    // The file is gone: the kept handle describes an unlinked inode and must not answer for the path.
    closeUsageFilterIndexReader();
    throw error;
  }
  if (current && current.path === path && current.dev === before.dev && current.ino === before.ino) {
    return { db: current.db, oneShot: false };
  }
  closeUsageFilterIndexReader();
  // Without a file identity or a Windows home lease, release the file at the end of the borrow.
  const oneShot = before.ino === 0n || (process.platform === "win32" && !activeScans.has(path) && !hasSpendLedgerOwnerForHome(dirname(dirname(path))));
  const db = new Database(path, { readonly: true });
  try {
    // A read that meets another process's WAL recovery (SQLITE_BUSY_RECOVERY, seen on Windows when the
    // last writer connection closes) must wait it out like the writer does, not fail the page at once.
    db.exec("PRAGMA busy_timeout = 250");
    const after = statSync(path, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino) {
      throw new Error("usage filter index file was replaced while it was being opened");
    }
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
  if (oneShot) return { db, oneShot: true };
  current = { path, dev: before.dev, ino: before.ino, db };
  registerOptionalShutdownHook(SHUTDOWN_HOOK_KEY, closeUsageFilterIndexReader);
  return { db, oneShot: false };
}

/**
 * Called by a read that returns before it would borrow (the file is missing, or another home is
 * current): a handle kept for a removed file or a different path is closed here, not at some later read.
 */
export function releaseStaleUsageFilterIndexReader(path: string): void {
  if (current && (current.path !== path || !existsSync(path))) closeUsageFilterIndexReader();
}

/** The path the kept handle serves, or null when none is open; lets a test see the owner's state. */
export function usageFilterIndexReaderPathForTests(): string | null {
  return current?.path ?? null;
}

/**
 * Run synchronous read work on the shared handle. `work` must not await: the handle is shared, so a
 * turn spent inside it is a turn every other reader's snapshot would wait behind. A transaction
 * `work` leaves open is rolled back here rather than inherited by the next borrower.
 */
export function withUsageFilterIndexReader<T>(path: string, work: (db: Database) => T): T {
  const lease = borrow(path);
  try {
    return work(lease.db);
  } finally {
    if (lease.oneShot) {
      closeQuietly(lease.db);
    } else if (lease.db.inTransaction) {
      try { lease.db.exec("ROLLBACK"); } catch { /* the handle is closed or already out of its transaction */ }
    }
  }
}

/**
 * One read transaction: every statement `work` runs sees a single snapshot, and the transaction
 * ends on every return and throw.
 */
export function inReadTransaction<T>(db: Database, work: () => T): T {
  db.exec("BEGIN");
  let result: T;
  try {
    result = work();
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* nothing to roll back */ }
    throw error;
  }
  db.exec("COMMIT");
  return result;
}
