/**
 * Catalog segments as the archive listing sees them: one entry per published segment, the totals builds a
 * read asks for, and the failures those builds leave. A catalog entry never meets the legacy filename,
 * mtime and sidecar rules; its identity, span and totals come from the catalog view.
 */
import { join } from "node:path";
import { archiveSegmentFileName } from "./archive-binding";
import { archiveLabelTime } from "./archive-segments";
import type { BoundArchiveBinding } from "./archive-catalog";
import {
  ArchiveCatalogViewError, assertArchiveCatalogViewCurrent, readArchiveCatalogView, withVerifiedArchiveObject, type ArchiveCatalogView,
} from "./archive-catalog-read";
import type { AttachedTotals } from "./archive-catalog-totals";
import type { PublishedSegment } from "./archive-catalog-trim";
import type { ArchiveListing, ArchiveSegmentEntry, ArchiveSegmentState } from "./archive-query";
import { archiveTotalsBuildFailure, buildArchiveTotalsInBackground, isArchiveTimestamp, type ArchiveBuildFailure } from "./archive-totals";
import { runCatalogTotals } from "./ledger-retention";

/** A published segment and the totals attached to it, if any, with the binding that verifies both. */
export interface ArchiveCatalogEntry {
  binding: BoundArchiveBinding;
  raw: PublishedSegment;
  totals?: AttachedTotals;
}

function catalogSegmentEntry(binding: BoundArchiveBinding, raw: PublishedSegment, totals: AttachedTotals | undefined): ArchiveSegmentEntry {
  const name = archiveSegmentFileName(raw.segmentId);
  const first = raw.rows.known && isArchiveTimestamp(raw.rows.firstMs) ? raw.rows.firstMs : undefined;
  return {
    name, ino: raw.identity.ino, bytes: raw.bytes, path: join(binding.storeDir, name),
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
 * The files a pass over the missing catalog totals starts, at most `limit` of the entries, newest first: how
 * many are left unbuilt, or 0 when none is missing.
 */
export function queueCatalogBatch(entries: readonly ArchiveSegmentEntry[], limit: number): Promise<number> {
  const missing = entries.filter(needsCatalogTotals).reverse();
  return queueCatalogTotals(missing.slice(0, limit)).then(left => left + Math.max(0, missing.length - limit));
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

const failures = new Map<string, ArchiveBuildFailure>();

/** The failure a catalog entry's last build left in this process, or the legacy one for a legacy entry. */
export const entryBuildFailure = (entry: ArchiveSegmentEntry): ArchiveBuildFailure | undefined =>
  entry.catalog ? failures.get(entry.catalog.raw.segmentId) : archiveTotalsBuildFailure(entry.path);

/** A verification or read that threw, as the failure a reader reports: a filesystem code, else a changed object. */
export function failureOf(error: unknown): ArchiveBuildFailure {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" ? { reason: "io-error", code } : { reason: "segment-changed" };
}

/** A catalog entry whose totals are not attached and whose build has not failed: the one a read may ask for. */
export const needsCatalogTotals = (entry: ArchiveSegmentEntry): boolean =>
  entry.catalog !== undefined && entry.catalog.totals === undefined && !failures.has(entry.catalog.raw.segmentId);

let building: Promise<number> | undefined;

/**
 * Build the missing totals among `entries` one at a time, through the exclusive trim coordinator: an
 * outcome of `pending` (no lease, or a build already running) starts nothing more, and a failure is
 * remembered so it is reported, never retried as missing. Resolves with how many were left unbuilt.
 */
export function queueCatalogTotals(entries: readonly ArchiveSegmentEntry[]): Promise<number> {
  const wanted = entries.filter(needsCatalogTotals);
  if (wanted.length === 0) return Promise.resolve(0);
  if (building) return building;
  const run = (async (): Promise<number> => {
    let left = wanted.length;
    for (const entry of wanted) {
      const { binding, raw } = entry.catalog!;
      try {
        const outcome = await runCatalogTotals({ home: binding.home, segmentId: raw.segmentId });
        if (outcome.kind === "pending") break;
        if (outcome.kind === "failed") failures.set(raw.segmentId, outcome.failure);
        left -= 1;
      } catch (error) {
        failures.set(raw.segmentId, { reason: "build-error" });
        console.warn(`[usage-archive] totals for catalog segment ${raw.segmentId} could not be built: ${error instanceof Error ? error.message : String(error)}`);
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
