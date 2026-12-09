/**
 * Catalog segments as the archive listing sees them: one entry per published segment, the totals builds a
 * read asks for, and the failures those builds leave. A catalog entry never meets the legacy filename,
 * mtime and sidecar rules; its identity, span and totals come from the catalog view.
 */
import { catalogTotalsAdmitted } from "./ledger-admission";
import { join } from "node:path";
import { resolveStoreSegmentFileName } from "./archive-binding";
import { isCompressedArchivePath } from "./archive-gzip";
import { archiveLabelTime } from "./archive-segments";
import type { BoundArchiveBinding } from "./archive-catalog";
import {
  ArchiveCatalogViewError, assertArchiveCatalogViewCurrent, readArchiveCatalogView, withVerifiedArchiveObject, type ArchiveCatalogView,
} from "./archive-catalog-read";
import type { AttachedTotals } from "./archive-catalog-totals";
import type { PublishedSegment } from "./archive-catalog-trim";
import type { ArchiveListing, ArchiveSegmentEntry, ArchiveSegmentState } from "./archive-query";
import { archiveTotalsBuildFailure, buildArchiveTotalsInBackground, isArchiveTimestamp, type ArchiveBuildFailure } from "./archive-totals";
import { runCatalogTotals, type LedgerTrimTestOptions } from "./ledger-retention";

/** A published segment and the totals attached to it, if any, with the binding that verifies both. */
export interface ArchiveCatalogEntry {
  binding: BoundArchiveBinding;
  raw: PublishedSegment;
  totals?: AttachedTotals;
}

function catalogSegmentEntry(binding: BoundArchiveBinding, raw: PublishedSegment, totals: AttachedTotals | undefined): ArchiveSegmentEntry {
  const name = resolveStoreSegmentFileName(binding.storeDir, raw.segmentId);
  const first = raw.rows.known && isArchiveTimestamp(raw.rows.firstMs) ? raw.rows.firstMs : undefined;
  return {
    name, ino: raw.identity.ino, bytes: raw.bytes, path: join(binding.storeDir, name),
    compressed: isCompressedArchivePath(name),
    label: first === undefined ? "untimed-catalog" : new Date(first).toISOString().replaceAll(":", "-"),
    mtimeMs: raw.rows.known ? raw.rows.lastMs : 0,
    segmentRevision: raw.revision ?? "", totalsRevision: totals?.revision,
    catalog: { binding, raw, ...(totals ? { totals } : {}) },
  };
}

/** One entry per published segment, each joined to its attached totals by segment id in one pass over the records. */
export function catalogSegmentEntries(view: ArchiveCatalogView): ArchiveSegmentEntry[] {
  const attached = new Map<string, AttachedTotals>();
  for (const record of view.totals) if (record.phase === "attached") attached.set(record.segmentId, record);
  return view.segments.map(raw => catalogSegmentEntry(view.binding, raw, attached.get(raw.segmentId)));
}

/** Listing order: oldest first by the first-row time in the label, a label that says nothing first. */
export const byLabelTime = (left: ArchiveSegmentEntry, right: ArchiveSegmentEntry): number =>
  (archiveLabelTime(left.label) ?? Number.NEGATIVE_INFINITY) - (archiveLabelTime(right.label) ?? Number.NEGATIVE_INFINITY);

/**
 * A home bound to an archive lists its catalog's segments with the legacy ones; any other home has no catalog
 * view and lists as it always has. The view is read before the legacy listing, so the legacy pass that follows
 * can only be newer than the epoch the view carries.
 */
export async function listWithCatalog(configDir: string, listLegacy: () => Promise<ArchiveListing>): Promise<ArchiveListing> {
  const view = readArchiveCatalogView(configDir);
  const listing = await listLegacy();
  return view ? { ...listing, catalog: view, segments: [...listing.segments, ...catalogSegmentEntries(view)].sort(byLabelTime) } : listing;
}

/** Whether the listing's catalog publishes any segment; a bound home with none reads exactly as an unbound one. */
export const hasCatalogSegments = (listing: Pick<ArchiveListing, "catalog">): boolean => (listing.catalog?.segments.length ?? 0) > 0;

/**
 * Attempt at most `limit` eligible missing totals, newest first, and resolve with how many of the entries are still unbuilt and
 * will be tried again without a read asking: those not attempted, those waiting out a failure's delay, and those just failed.
 * A segment whose delay has reached its cap is neither counted nor attempted here, so a build that can never succeed does not keep
 * the pass running or take a turn from a segment that can be built; a read still asks for it. The count is taken after the batch
 * settles, because a batch that joined a running build is filtered again.
 */
export function queueCatalogBatch(entries: readonly ArchiveSegmentEntry[], limit: number, test?: LedgerTrimTestOptions): Promise<number> {
  const capped = (segmentId: string): boolean => (failures.get(segmentId)?.retryAfterMs ?? 0) >= RETRY_CAP_MS;
  const missing = entries.flatMap(entry => entry.catalog !== undefined && entry.catalog.totals === undefined ? [{ entry, segmentId: entry.catalog.raw.segmentId }] : []);
  const batch = missing.filter(({ entry, segmentId }) => !capped(segmentId) && needsCatalogTotals(entry)).map(({ entry }) => entry).reverse().slice(0, limit);
  return queueCatalogTotals(batch, test).then(() => missing.filter(({ segmentId }) => !attachedHere.has(segmentId) && !capped(segmentId)).length);
}

/** Every row time lies in this span, or is unknown (`null`): the trim recorded none for a segment with an unreadable row. */
export const catalogSpan = (raw: PublishedSegment): { firstRowAt: number; lastRowAt: number } | null =>
  raw.rows.known ? { firstRowAt: raw.rows.firstMs, lastRowAt: raw.rows.lastMs } : null;

/**
 * Whether a legacy segment's rows may be copies of a published or retired segment's: an unknown span on either
 * side counts as overlapping, because the same rows cannot be proved apart. Retired segments leave only the
 * span their rows covered, so a legacy span that overlaps it, or has none, stays ambiguous.
 */
export function reachesCatalogSegments(span: { firstRowAt: number | null; lastRowAt: number | null } | null, listing: Pick<ArchiveListing, "catalog">): boolean {
  const retired = listing.catalog?.retired ?? null;
  if (retired !== null && (span === null || span.firstRowAt === null || span.lastRowAt === null
    || (span.firstRowAt <= retired.throughMs && span.lastRowAt >= retired.fromMs))) return true;
  return listing.catalog?.segments.some(({ rows }) => span === null || span.firstRowAt === null || span.lastRowAt === null || !rows.known
    || (span.firstRowAt <= rows.lastMs && span.lastRowAt >= rows.firstMs)) ?? false;
}

/** A failed build, with when it failed and how long later a request or the startup pass may queue the segment again. */
interface RememberedFailure { failure: ArchiveBuildFailure; at: number; retryAfterMs: number }
const failures = new Map<string, RememberedFailure>();
/** Segments whose totals a build in this process attached: a listing that predates the build still shows none. */
const attachedHere = new Set<string>();
const RETRY_FIRST_MS = 60_000;
const RETRY_CAP_MS = 15 * 60_000;
let clock: () => number = Date.now;
/** Test seam: the clock the retry delay is measured on. */
export const setCatalogBuildClockForTests = (now: (() => number) | null): void => { clock = now ?? Date.now; };

/** The failure a catalog entry's last build left in this process, or the legacy one for a legacy entry; it stays reported while a retry waits. */
export const entryBuildFailure = (entry: ArchiveSegmentEntry): ArchiveBuildFailure | undefined =>
  entry.catalog ? failures.get(entry.catalog.raw.segmentId)?.failure : archiveTotalsBuildFailure(entry.path);

function rememberFailure(segmentId: string, failure: ArchiveBuildFailure): void {
  const before = failures.get(segmentId);
  failures.set(segmentId, { failure, at: clock(), retryAfterMs: before ? Math.min(RETRY_CAP_MS, before.retryAfterMs * 2) : RETRY_FIRST_MS });
}

/** A verification or read that threw, as the failure a reader reports: a filesystem code, else a changed object. */
export function failureOf(error: unknown): ArchiveBuildFailure {
  // An object another process holds is a retry, never a remembered failure.
  if (error instanceof ArchiveCatalogViewError) throw error;
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" ? { reason: "io-error", code } : { reason: "segment-changed" };
}

/** A catalog entry whose totals are not attached and whose last build did not fail, or failed long enough ago: the one a read may ask for. */
export function needsCatalogTotals(entry: ArchiveSegmentEntry): boolean {
  if (entry.catalog === undefined || entry.catalog.totals !== undefined || attachedHere.has(entry.catalog.raw.segmentId)) return false;
  const failed = failures.get(entry.catalog.raw.segmentId);
  return failed === undefined || clock() - failed.at >= failed.retryAfterMs;
}

let building: Promise<number> | undefined;

/**
 * Build the missing totals among `entries` one at a time, through the exclusive trim coordinator: an
 * outcome of `pending` (no lease, or a build already running) starts nothing more, and a failure is
 * remembered so it is reported, and queued again only after a delay that doubles from one minute to fifteen.
 * A caller that joins a running batch waits for it and then builds what of its own set is still missing.
 * Resolves with how many were left unbuilt.
 */
export function queueCatalogTotals(entries: readonly ArchiveSegmentEntry[], test?: LedgerTrimTestOptions): Promise<number> {
  const wanted = entries.filter(needsCatalogTotals);
  return queueTotalsFor(wanted.map(({ catalog }) => ({ home: catalog!.binding.home, segmentId: catalog!.raw.segmentId })), test, () => queueCatalogTotals(entries, test));
}

/** Build the totals of a segment the caller knows (a trim just published it) without listing the store. */
export function queueCatalogSegmentTotals(home: string, segmentId: string, test?: LedgerTrimTestOptions): Promise<number> {
  return queueTotalsFor([{ home, segmentId }], test, () => queueCatalogSegmentTotals(home, segmentId, test));
}

function queueTotalsFor(wanted: readonly { home: string; segmentId: string }[], test: LedgerTrimTestOptions | undefined, again: () => Promise<number>): Promise<number> {
  if (wanted.length === 0) return Promise.resolve(0);
  if (building) return building.then(again);
  const run = (async (): Promise<number> => {
    let left = wanted.length;
    for (const { home, segmentId } of wanted) {
      if (!catalogTotalsAdmitted()) break;
      try {
        const outcome = await runCatalogTotals({ home, segmentId }, test);
        if (outcome.kind === "pending") break;
        if (outcome.kind === "failed") rememberFailure(segmentId, outcome.failure);
        else {
          failures.delete(segmentId);
          attachedHere.add(segmentId);
          left -= 1;
        }
      } catch (error) {
        rememberFailure(segmentId, { reason: "build-error" });
        console.warn(`[usage-archive] totals for catalog segment ${segmentId} could not be built: ${error instanceof Error ? error.message : String(error)}`);
        break;
      }
    }
    return left;
  })().finally(() => { building = undefined; });
  building = run;
  return run;
}

/** A pending trim, a moved epoch or an unavailable catalog is a retry: nothing was resolved or written. */
export const catalogReadRetryable = (error: unknown): boolean => error instanceof ArchiveCatalogViewError;

/** Whether the catalog still says what the listing read: the epoch, the live identity, the segments and no pending trim. */
export function catalogViewCurrent(listing: Pick<ArchiveListing, "catalog">): boolean {
  if (!listing.catalog) return true;
  try {
    assertArchiveCatalogViewCurrent(listing.catalog);
    return true;
  } catch (error) {
    if (catalogReadRetryable(error)) return false;
    throw error;
  }
}

/** Whether the object still verifies as the one the catalog names: `withVerifiedArchiveObject` answers nothing for any other. */
export async function archiveObjectVerifies(entry: ArchiveSegmentEntry, object: PublishedSegment | AttachedTotals): Promise<boolean> {
  return await withVerifiedArchiveObject(entry.catalog!.binding, object, async () => true) === true;
}

/** Queue builds for segments without totals (catalog ones one at a time), except those whose build already failed in this process. */
export function queueMissingTotals(states: readonly ArchiveSegmentState[]): void {
  for (const state of states) if (!state.catalog && !state.built && !state.failure) buildArchiveTotalsInBackground(state.path);
  void queueCatalogTotals(states);
}
