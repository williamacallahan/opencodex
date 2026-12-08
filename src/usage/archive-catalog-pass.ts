/**
 * Reads of catalog totals for a bound home: each request verifies the objects it needs, one at a time, through
 * a verified descriptor and an asynchronous read, folding or projecting each. Immutable attached totals objects
 * up to 4 MiB are kept in a bounded LRU (capped at 4 MiB source JSON / ~20 MiB estimated heap, registered under
 * app-owned memory and cleared on view close) keyed by store, segment identity, revision, and raw segment size
 * so repeat queries skip disk reads and JSON parses while still verifying both descriptors on every hit. A rows
 * read keeps only the span and hour offsets of an attached object, which cannot change once attached.
 */
import { read } from "node:fs";
import { foldArchiveTotals, type ArchiveFilter, type ArchiveFoldReply, type ArchiveTotalsAnswer } from "./archive-answer";
import { archiveObjectVerifies, failureOf } from "./archive-catalog-entries";
import { onArchiveCatalogViewsClose, withVerifiedArchiveObject } from "./archive-catalog-read";
import { CATALOG_TOTALS_MAX_BYTES } from "./archive-catalog-totals";
import {
  archiveFileRevision, loadTotals, segmentMayOverlapNow, segmentOverlaps, segmentState, yieldToEventLoop,
  totalsPathOf, type ArchiveListing, type ArchiveSegmentBuilt, type ArchiveSegmentEntry, type ArchiveSegmentState,
} from "./archive-query";
import { readArchiveTotals, type ArchiveTotalsFile } from "./archive-totals";

/**
 * Span and hour-offset projections a rows read reuses, least recently used first out. A production segment
 * holds at most 744 hour offsets (about 40 KB), and a 31-day window about 155 segments, so 192 entries hold a
 * whole window in under 8 MiB.
 */
const MAX_PROJECTIONS = 192;
const projections = new Map<string, ArchiveSegmentBuilt | undefined>();

const keepProjection = (key: string, built: ArchiveSegmentBuilt | undefined): void => {
  projections.delete(key);
  if (projections.size >= MAX_PROJECTIONS) projections.delete(projections.keys().next().value!);
  projections.set(key, built);
};

/** Bounded LRU of decoded attached totals objects, capped at 4 MiB source JSON (~20 MiB estimated heap). */
const MAX_DECODED_TOTALS_BYTES = 4 * 1024 * 1024;
const DECODED_TOTALS_HEAP_MULTIPLIER = 5;
const decodedTotalsCache = new Map<string, { totals: ArchiveTotalsFile; bytes: number; cachedAt: number }>();
let decodedTotalsBytes = 0;

export function clearDecodedArchiveTotalsCache(): void {
  decodedTotalsCache.clear();
  decodedTotalsBytes = 0;
}

export function decodedArchiveTotalsRetainedStats(): { count: number; bytes: number; oldestAt: number | null } {
  const oldest = decodedTotalsCache.values().next().value;
  return {
    count: decodedTotalsCache.size,
    bytes: decodedTotalsBytes * DECODED_TOTALS_HEAP_MULTIPLIER,
    oldestAt: oldest ? oldest.cachedAt : null,
  };
}

export function evictOldestDecodedArchiveTotals(): number {
  const oldestKey = decodedTotalsCache.keys().next().value;
  if (oldestKey === undefined) return 0;
  const oldest = decodedTotalsCache.get(oldestKey)!;
  decodedTotalsCache.delete(oldestKey);
  decodedTotalsBytes -= oldest.bytes;
  return oldest.bytes * DECODED_TOTALS_HEAP_MULTIPLIER;
}

onArchiveCatalogViewsClose(clearDecodedArchiveTotalsCache);

const getCachedDecodedTotals = (key: string): ArchiveTotalsFile | undefined => {
  const hit = decodedTotalsCache.get(key);
  if (!hit) return undefined;
  decodedTotalsCache.delete(key);
  decodedTotalsCache.set(key, hit);
  return hit.totals;
};

const keepDecodedTotals = (key: string, totals: ArchiveTotalsFile, bytes: number): void => {
  if (bytes <= 0 || bytes > CATALOG_TOTALS_MAX_BYTES) return;
  const existing = decodedTotalsCache.get(key);
  if (existing) {
    decodedTotalsBytes -= existing.bytes;
    decodedTotalsCache.delete(key);
  }
  while (decodedTotalsBytes + bytes > MAX_DECODED_TOTALS_BYTES && decodedTotalsCache.size > 0) {
    const oldestKey = decodedTotalsCache.keys().next().value!;
    const oldest = decodedTotalsCache.get(oldestKey)!;
    decodedTotalsCache.delete(oldestKey);
    decodedTotalsBytes -= oldest.bytes;
  }
  decodedTotalsCache.set(key, { totals, bytes, cachedAt: Date.now() });
  decodedTotalsBytes += bytes;
};

/** One positional read on the thread pool: the serving thread keeps answering while the object is read. */
const readAt = (fd: number, buffer: Buffer, at: number): Promise<number> => new Promise((resolve, reject) => {
  read(fd, buffer, at, buffer.length - at, at, (error, count) => error ? reject(error) : resolve(count));
});

async function readObjectText(fd: number, bytes: number): Promise<string> {
  const buffer = Buffer.allocUnsafe(bytes);
  for (let at = 0; at < bytes;) {
    const count = await readAt(fd, buffer, at);
    if (count <= 0) throw new Error("an archive object ended before its recorded length");
    at += count;
  }
  return buffer.toString("utf8");
}

/** One catalog totals object: verify descriptors first, reuse immutable decoded LRU hits, otherwise read and decode. */
async function decodeTotals(entry: ArchiveSegmentEntry): Promise<ArchiveFoldReply> {
  const { binding, raw, totals: record } = entry.catalog!;
  const failed: ArchiveFoldReply = { failure: { reason: "segment-changed" } };
  try {
    if (!await archiveObjectVerifies(entry, raw)) return failed;
    const cacheKey = `${binding.storeId}:${record!.segmentId}:${record!.identity.ino}:${record!.identity.birthNs}:${record!.revision}:${raw.bytes}`;
    const cached = getCachedDecodedTotals(cacheKey);
    if (cached) {
      if (!await archiveObjectVerifies(entry, record!)) {
        const hit = decodedTotalsCache.get(cacheKey);
        if (hit) {
          decodedTotalsBytes -= hit.bytes;
          decodedTotalsCache.delete(cacheKey);
        }
        return failed;
      }
      return { totals: cached };
    }
    const text = await withVerifiedArchiveObject(binding, record!, fd => readObjectText(fd, record!.bytes));
    if (text === undefined) return failed;
    const totals = await readArchiveTotals(entry.path, raw.bytes, undefined, text);
    if (!totals) return { failure: { reason: "build-error" } };
    keepDecodedTotals(cacheKey, totals, record!.bytes);
    return { totals };
  } catch (error) {
    return { failure: failureOf(error) };
  }
}

/** The fold's reply for a catalog entry: its decoded totals; nothing while no totals are attached (pending); or a typed failure, never pending. */
async function catalogReply(entry: ArchiveSegmentEntry): Promise<ArchiveFoldReply> {
  const record = entry.catalog!.totals;
  if (!record) {
    // Not built yet is pending only while the published object is still there to build from.
    try {
      return await archiveObjectVerifies(entry, entry.catalog!.raw) ? {} : { failure: { reason: "segment-changed" } };
    } catch (error) {
      return { failure: failureOf(error) };
    }
  }
  if (record.bytes > CATALOG_TOTALS_MAX_BYTES) return { failure: { reason: "build-error" } };
  return decodeTotals(entry);
}

/** At most this many catalog folds run at once: each holds decode buffers and breakdown maps for a window of up to ~155 segments. */
const MAX_RUNNING_FOLDS = 2;
let runningFolds = 0;

/** The file revisions a legacy entry's contribution (or its exclusion by span) rests on, as values taken when it was read. */
export interface LegacyPin { entry: ArchiveSegmentEntry; segment: string; totals: string | undefined }

/**
 * One fold over the listing, a segment at a time: legacy sidecars are read as they always are, catalog totals
 * are decoded and dropped. It returns the revisions every legacy contribution rests on, for `legacyPinsCurrent`
 * to check last. `undefined` means no slot was free, or the request was abandoned: the caller answers the
 * retryable 503, and nothing of the fold is kept either way.
 */
export async function foldCatalogListing(
  listing: ArchiveListing, since: number, until: number, filter: ArchiveFilter, signal?: AbortSignal,
): Promise<{ answer: ArchiveTotalsAnswer; pins: LegacyPin[] } | undefined> {
  if (runningFolds >= MAX_RUNNING_FOLDS) return undefined;
  runningFolds += 1;
  try {
    const fold = foldArchiveTotals(listing, since, until, filter);
    const pins = new Map<ArchiveSegmentEntry, LegacyPin>();
    // An entry the span rules out is never asked for; it rests on the revisions the listing carried.
    for (const entry of listing.segments) if (!entry.catalog) pins.set(entry, { entry, segment: entry.segmentRevision, totals: entry.totalsRevision });
    let step = await fold.next();
    while (!step.done) {
      if (signal?.aborted) return undefined;
      const entry = step.value;
      const seen: { segment?: string; totals?: string } = {};
      const reply = entry.catalog ? await catalogReply(entry) : { totals: await loadTotals(entry, undefined, seen) };
      if (!entry.catalog && seen.segment !== undefined) pins.set(entry, { entry, segment: seen.segment, totals: seen.totals });
      step = await fold.next(reply);
    }
    return { answer: step.value, pins: [...pins.values()] };
  } finally {
    runningFolds -= 1;
  }
}

/** Whether every legacy file a fold rested on still has the revision it was read at; the last check before a response is built. */
export async function legacyPinsCurrent(pins: readonly LegacyPin[]): Promise<boolean> {
  for (const pin of pins) {
    if (pin.totals === undefined) continue;
    if (await archiveFileRevision(pin.entry.path) !== pin.segment || await archiveFileRevision(totalsPathOf(pin.entry)) !== pin.totals) return false;
  }
  return true;
}

/** A catalog entry's state for a rows read: its span and offsets from the kept projection, or one decode that is then dropped. */
async function catalogState(entry: ArchiveSegmentEntry): Promise<ArchiveSegmentState> {
  const record = entry.catalog!.totals;
  const key = record && `${record.segmentId}:${record.revision}`;
  if (key && projections.has(key)) {
    // An attached object never changes, and the listing's view is current while the read runs.
    const built = projections.get(key);
    keepProjection(key, built);
    return { ...entry, built, failure: undefined };
  }
  const reply = await catalogReply(entry);
  if (key && reply.totals) keepProjection(key, segmentState(entry, reply.totals).built);
  return segmentState(entry, reply.totals, reply.failure);
}

/**
 * The segments that may overlap a window with their offsets, in one walk under the caller's deadline. A walk
 * the deadline ends leaves later segments unloaded, which the caller reports as an expired deadline, never as missing.
 */
export async function loadCatalogWindowStates(listing: ArchiveListing, since: number, until: number, signal?: AbortSignal): Promise<ArchiveSegmentState[]> {
  const states: ArchiveSegmentState[] = [];
  for (const entry of listing.segments) {
    if (signal?.aborted) break;
    if (!await segmentMayOverlapNow(entry, since, until, signal)) continue;
    const state = entry.catalog ? await catalogState(entry) : segmentState(entry, await loadTotals(entry, signal));
    if (segmentOverlaps(state, since, until)) states.push(state);
    await yieldToEventLoop();
  }
  return states;
}
