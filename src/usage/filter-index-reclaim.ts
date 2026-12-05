/**
 * Background reclamation of retired, failed and abandoned usage-index generations.
 *
 * The index file belongs to `filter-index.ts`. This module owns only the loop that deletes their rows in
 * bounded committed batches and then returns the freed pages. It reaches the index through the callbacks
 * its owner passes in and imports nothing back from it.
 */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { getConfigDir } from "../config";
import { trackBackgroundWork } from "../lib/background-work";
import { isBusyError, META_KEYS, metaText } from "./filter-index-schema";

export interface RetiredGenerationCandidate {
  generationId: number;
  generation: string;
}

/** What the reclaimer needs from the index it works on. */
export interface ReclaimIndex {
  /** Open the index for writing; `extendOnly` resumes a batch and must neither create nor repair a replacement. */
  openForWrite(dir: string, path: string, busyTimeoutMs: number, extendOnly: boolean): Database;
  /** Removable generations: registered, not published, and not leased by a live writer. */
  candidates(db: Database, published: string): { candidates: RetiredGenerationCandidate[]; orphanLease: boolean };
  processAlive(pid: number): boolean;
  endLease(db: Database, key: RetiredGenerationCandidate): void;
  /** The owner's test hooks, read at each use because tests install and clear them. */
  hooks(): {
    afterReclaimBusy?: (info: { dbPath: string }) => void;
    betweenReclaimCheckAndLock?: (info: { dbPath: string; candidates: string[] }) => void;
  } | null;
}

export interface Reclaimer {
  schedule(dir: string, path: string): void;
  /** Resolves once no reclamation is scheduled or running; for tests and benchmarks. */
  settle(): Promise<void>;
  /** Test-only process-state reset. */
  reset(): void;
}

/** Rows removed per table per transaction: one batch costs milliseconds, never a whole generation. */
const RECLAIM_BATCH_ROWS = 2_000;
/** The back-off a writer waits after another writer's lock; the owner reuses it for its own busy retries. */
export const RECLAIM_BUSY_FIRST_DELAY_MS = 50;
export const RECLAIM_BUSY_MAX_DELAY_MS = 2_000;

export function createReclaimer(index: ReclaimIndex): Reclaimer {
  let reclaimRun: { path: string; promise: Promise<void> } | null = null;
  let reclaimAgain = false;

  /**
   * Remove retired, failed and abandoned generations in the background, one bounded primary-key batch
   * per table per committed transaction: a whole-generation DELETE under the write lock stalled the
   * event loop for seconds (1.7 s, 1.3 s and a 1.3 s COMMIT on a 725,946-row index).
   */
  function schedule(dir: string, path: string): void {
    if (reclaimRun?.path === path) {
      reclaimAgain = true;
      return;
    }
    const run: { path: string; promise: Promise<void> } = { path, promise: Promise.resolve() };
    // Tracked: the run holds the index open for writing, and a teardown that removes the home has to wait for it (Windows refuses to delete an open file).
    run.promise = trackBackgroundWork("usage-filter-index-reclaim", new Promise<void>(resolve => setTimeout(resolve, 0))
      .then(() => reclaimUntilDone(dir, path, () => reclaimRun === run))
      .catch(error => {
        console.warn(`[usage] retired usage index rows could not be reclaimed yet: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        if (reclaimRun !== run) return;
        reclaimRun = null;
        if (reclaimAgain) {
          reclaimAgain = false;
          schedule(dir, path);
        }
      }));
    reclaimRun = run;
  }

  /** Another writer's lock is transient: retry with capped backoff, connection closed and no transaction open while waiting. */
  async function reclaimUntilDone(dir: string, path: string, current: () => boolean): Promise<void> {
    for (let delay = RECLAIM_BUSY_FIRST_DELAY_MS; current(); delay = Math.min(delay * 2, RECLAIM_BUSY_MAX_DELAY_MS)) {
      try {
        await reclaimRetiredGenerations(index, dir, path, current);
        return;
      } catch (error) {
        if (!isBusyError(error)) throw error;
        index.hooks()?.afterReclaimBusy?.({ dbPath: path });
        await new Promise<void>(resolve => setTimeout(resolve, delay).unref?.());
      }
    }
  }

  return {
    schedule,
    async settle() { while (reclaimRun) await reclaimRun.promise; },
    reset() { reclaimRun = null; reclaimAgain = false; },
  };
}

async function reclaimRetiredGenerations(index: ReclaimIndex, dir: string, path: string, current: () => boolean): Promise<void> {
  let db: Database | undefined;
  let batches: Generator<void, void, Database> | undefined;
  try {
    while (current() && getConfigDir() === dir && existsSync(path)) {
      // Resuming a batch may use the existing index, never create or repair a replacement.
      db ??= index.openForWrite(dir, path, 0, batches !== undefined);
      batches ??= reclaimBatches(db);
      if (batches.next(db).done) return;
      if (process.platform === "win32") {
        db.close();
        db = undefined;
      }
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  } finally {
    db?.close();
  }

  /** Each yield is after a committed batch, with no statement or transaction borrowed across it. */
  function* reclaimBatches(db: Database): Generator<void, void, Database> {
    for (;;) {
      const { candidates, orphanLease } = index.candidates(db, metaText(db, META_KEYS.generation));
      if (candidates.length === 0 && !orphanLease) break;
      index.hooks()?.betweenReclaimCheckAndLock?.({ dbPath: path, candidates: candidates.map(candidate => candidate.generation) });
      for (const { generationId, generation } of candidates) {
        db.exec("BEGIN IMMEDIATE");
        try {
          // Rechecked under the write lock: a lease or a publish may have landed since the check above.
          const registered = db.query("SELECT 1 AS present FROM usage_filter_index_generations WHERE generation_id = ? AND generation = ?")
            .get(generationId, generation) !== null;
          const lease = db.query("SELECT pid FROM usage_filter_index_writers WHERE generation_id = ?")
            .get(generationId) as { pid: number } | null;
          if (registered && generation !== metaText(db, META_KEYS.generation) && !(lease && index.processAlive(lease.pid))) {
            const rows = db.query(
              "DELETE FROM usage_rows WHERE generation_id = ? AND byte_offset IN (SELECT byte_offset FROM usage_rows WHERE generation_id = ? ORDER BY byte_offset LIMIT ?)",
            ).run(generationId, generationId, RECLAIM_BATCH_ROWS).changes;
            // Bounded by attribution rows (the whole key): one ledger row can carry thousands.
            const attributions = db.query(
              "DELETE FROM usage_attributions WHERE generation_id = ? AND (byte_offset, provider, model) IN (SELECT byte_offset, provider, model FROM usage_attributions WHERE generation_id = ? ORDER BY byte_offset, provider, model LIMIT ?)",
            ).run(generationId, generationId, RECLAIM_BATCH_ROWS).changes;
            if (rows === 0 && attributions === 0) {
              index.endLease(db, { generationId, generation });
              db.query("DELETE FROM usage_filter_index_generations WHERE generation_id = ?").run(generationId);
            }
          }
          db.exec("COMMIT");
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch { /* the close releases the lock */ }
          throw error;
        }
        db = yield;
      }
      if (orphanLease) {
        db.query(
          "DELETE FROM usage_filter_index_writers WHERE NOT EXISTS (SELECT 1 FROM usage_filter_index_generations g WHERE g.generation_id = usage_filter_index_writers.generation_id)",
        ).run();
      }
    }
    yield* returnFreePages(db);
  }
}

/** Free pages a bounded vacuum step returns to the filesystem; one step is a few milliseconds, never a whole backlog. */
const VACUUM_STEP_PAGES = 64;

export function freelistCount(db: Database): number {
  return (db.query("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count;
}

/**
 * Deleting rows only frees pages inside the file. In incremental auto-vacuum mode they leave it one
 * bounded step per turn, outside any publish or delete transaction, until none are left or a step
 * returns nothing. Another writer's lock surfaces as a busy error and the caller's backoff retries.
 */
function* returnFreePages(db: Database): Generator<void, void, Database> {
  let released = false;
  for (let free = freelistCount(db); free > 0;) {
    db.exec(`PRAGMA incremental_vacuum(${VACUUM_STEP_PAGES})`);
    const remaining = freelistCount(db);
    if (remaining >= free) break;
    released = true;
    free = remaining;
    db = yield;
  }
  if (released) db.exec("PRAGMA wal_checkpoint(PASSIVE)");
}
