/**
 * Individual archived rows for a short window, for forensic questions the hourly totals cannot
 * answer (which request, which session).
 *
 * Bounded three ways: the route caps the window and the row count; each segment is read from the
 * first-row offset its totals file records for the earliest hour the window can hold, not from its
 * start; and an overall deadline, combined with the request's own signal, stops it with what it has
 * and says so. A row is stamped when its request starts and appended when it ends, and no setting
 * bounds how long a request runs, so a row in the window can follow rows stamped hours later: no
 * offset after the start can prove the window's rows are over, and a segment is read to its end.
 * Every row is filtered by its own timestamp. A segment without current totals has no offsets, so it
 * is reported pending rather than scanned from its start. Segments are read oldest first under the
 * totals' counting rule, so a row is returned once. A catalog segment is read through a descriptor verified
 * as its published object, and its rows are held until it verifies again: a failure discards them.
 */
import type { ArchiveFilter } from "./archive-answer";
import { archiveObjectVerifies, failureOf } from "./archive-catalog-entries";
import { withVerifiedArchiveObject } from "./archive-catalog-read";
import { archiveFileRevision, segmentOverlaps, uncountedMayOverlap, type ArchiveSegmentBuilt, type ArchiveSegmentState } from "./archive-query";
import { ATTRIBUTION_DIMENSIONS, ROW_DIMENSIONS, rowAttributionKeys, rowDimensionValues } from "./archive-row-attribution";
import type { ArchiveBuildFailure } from "./archive-totals";
import { scanUsageLedgerCooperatively, UsageLedgerRebuildRequiredError } from "./ledger-scanner";
import type { PersistedUsageEntry } from "./log";

const HOUR_MS = 60 * 60 * 1000;
/** How far out of time order an appended row may be and still be found. */
const OUT_OF_ORDER_SLACK_MS = HOUR_MS;

export interface ArchivedRowsQuery {
  since: number;
  /** Exclusive. */
  until: number;
  filter: ArchiveFilter;
  /** Exact `workload`, which the totals do not key by. */
  workload?: string;
  limit: number;
}

/**
 * Why a segment's read stopped. `segment-end`: it was read to its end; `limit`: more rows matched than
 * the limit; `deadline`: it ran out of time or the request was abandoned; `segment-changed`: the file
 * was replaced or shortened while it was read, so its later rows were not read.
 */
export type ArchiveReadEnd = "segment-end" | "limit" | "deadline" | "segment-changed";

export interface ArchiveSegmentRead {
  segment: string;
  fromByte: number;
  endedBy: ArchiveReadEnd;
  /**
   * Rows the read skipped that could have matched: over the 1 MiB ceiling, or LF-complete rows that
   * failed to parse or the row schema. A torn final write is not one.
   */
  skippedRows?: number;
}

export interface ArchivedRowsResult {
  rows: PersistedUsageEntry[];
  /**
   * `window-end`: every segment in the window was read to its end; `limit` and `deadline` mean rows may
   * be missing, and so does `segment-changed`, a segment that changed while it was read.
   */
  endedBy: "window-end" | Exclude<ArchiveReadEnd, "segment-end">;
  segments: ArchiveSegmentRead[];
  /** Segments in the window whose totals, and so their offsets, are not built yet. */
  pending: ArchiveSegmentState[];
  /** Oversized and malformed rows skipped across all segments read; a positive count means rows may be missing. */
  skippedRows: number;
}

/**
 * Whether a row is in the window and matches the filter: its own dimensions exactly, and, like the
 * live projection to matching attempts, at least one attribution matching every provider, model and
 * account filter (provider and model case-insensitively).
 */
function matches(entry: PersistedUsageEntry, query: ArchivedRowsQuery): boolean {
  if (!Number.isFinite(entry.timestamp) || entry.timestamp < query.since || entry.timestamp >= query.until) return false;
  if (query.workload !== undefined && (entry.workload ?? "") !== query.workload) return false;
  const row = rowDimensionValues(entry);
  if (!ROW_DIMENSIONS.every(dimension => query.filter[dimension] === undefined || row[dimension] === query.filter[dimension])) return false;
  if (!ATTRIBUTION_DIMENSIONS.some(dimension => query.filter[dimension] !== undefined)) return true;
  const same = (dimension: typeof ATTRIBUTION_DIMENSIONS[number], value: string): boolean => {
    const wanted = query.filter[dimension];
    if (wanted === undefined) return true;
    return dimension === "account" ? value === wanted : value.toLowerCase() === wanted.toLowerCase();
  };
  return rowAttributionKeys(entry).some(keys => ATTRIBUTION_DIMENSIONS.every(dimension => same(dimension, keys[dimension])));
}

/**
 * Where to start reading: the earliest offset of any hour at or after the hour before `since`'s hour.
 * Taking the minimum over those hours, not the offset of one, also catches a later-stamped row
 * appended before that hour's first row. Undefined when the segment has no row that late.
 */
export function archiveSeekOffset(built: ArchiveSegmentBuilt, since: number): number | undefined {
  const fromHour = Math.floor(since / HOUR_MS) * HOUR_MS - OUT_OF_ORDER_SLACK_MS;
  let offset: number | undefined;
  for (const entry of built.hourOffsets) {
    if (entry.hour >= fromHour) offset = Math.min(offset ?? entry.offset, entry.offset);
  }
  return offset;
}

let rowsReadTail: Promise<void> = Promise.resolve();

/**
 * Run row reads one at a time. A caller that waits longer than `waitMs` for its turn, or whose
 * `signal` aborts while it waits, gets `busy` without reading; its place in the line is released as
 * soon as the read ahead of it ends. A read that throws releases its turn like one that returns.
 */
export async function inArchiveRowsReadQueue<T>(
  waitMs: number,
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<{ kind: "read"; value: T } | { kind: "busy" }> {
  const ahead = rowsReadTail;
  let release!: () => void;
  const mine = new Promise<void>(resolve => { release = resolve; });
  rowsReadTail = ahead.then(() => mine);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const turn = await Promise.race([
    ahead.then(() => true),
    new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), waitMs);
      onAbort = () => resolve(false);
      if (signal?.aborted) resolve(false);
      else signal?.addEventListener("abort", onAbort, { once: true });
    }),
  ]);
  clearTimeout(timer);
  if (onAbort) signal?.removeEventListener("abort", onAbort);
  if (!turn) {
    void ahead.then(release);
    return { kind: "busy" };
  }
  try {
    return { kind: "read", value: await read() };
  } finally {
    release();
  }
}

/** Read matching rows until `limit` is exceeded, every overlapping segment is read through the window, or `deadline` aborts. */
export async function readArchivedRows(
  states: readonly ArchiveSegmentState[],
  query: ArchivedRowsQuery,
  deadline: AbortSignal,
  options: { chunkBytes?: number } = {},
): Promise<ArchivedRowsResult> {
  const rows: PersistedUsageEntry[] = [];
  const segments: ArchiveSegmentRead[] = [];
  const pending: ArchiveSegmentState[] = [];
  const full = new AbortController();
  let outOfTime = false;
  let changed = false;
  let skippedRows = 0;
  for (const state of states) {
    if (!segmentOverlaps(state, query.since, query.until)) continue;
    if (!state.built) {
      pending.push(state);
      continue;
    }
    if (full.signal.aborted) continue;
    if (deadline.aborted) {
      outOfTime = true;
      continue;
    }
    // Rows the totals did not count have no hour offset, so a window they may reach is read from the start.
    const fromByte = uncountedMayOverlap(state.built, query.since, query.until) ? 0 : archiveSeekOffset(state.built, query.since);
    if (fromByte === undefined) continue;
    const read: ArchiveSegmentRead = { segment: state.name, fromByte, endedBy: "segment-end" };
    segments.push(read);
    // The offsets and the counting rule describe the file as it was listed; any other file, or the
    // same one grown, shortened or removed since, is not what they describe.
    if (!state.catalog && await archiveFileRevision(state.path) !== state.segmentRevision) {
      read.endedBy = "segment-changed";
      changed = true;
      continue;
    }
    let stopped = false;
    let untimed = 0;
    let failure: ArchiveBuildFailure | undefined;
    let scan: Awaited<ReturnType<typeof scanUsageLedgerCooperatively>> | undefined;
    const held: PersistedUsageEntry[] = state.catalog ? [] : rows;
    const scanFrom = (borrowedFd?: number): ReturnType<typeof scanUsageLedgerCooperatively> => scanUsageLedgerCooperatively({
      path: state.path,
      ...(borrowedFd !== undefined ? { borrowedFd } : {}),
      startAtBytes: fromByte,
      signal: AbortSignal.any([deadline, full.signal]),
      ...(options.chunkBytes !== undefined ? { chunkBytes: options.chunkBytes } : {}),
      onEntry: entry => {
        if (full.signal.aborted) return;
        // A record with no finite timestamp cannot be placed in or out of any window: skipped, not filtered.
        if (!Number.isFinite(entry.timestamp)) {
          untimed += 1;
          return;
        }
        if (!matches(entry, query)) return;
        held.push(entry);
        if (rows.length + (held === rows ? 0 : held.length) > query.limit) full.abort();
      },
    });
    try {
      const scanned = state.catalog ? await withVerifiedArchiveObject(state.catalog.binding, state.catalog.raw, scanFrom) : await scanFrom();
      if (scanned === undefined) failure = { reason: "segment-changed" };
      else scan = scanned;
    } catch (error) {
      stopped = true;
      if (state.catalog && !deadline.aborted && !full.signal.aborted) failure = failureOf(error);
      // Replaced or shortened while it was read: the rows already read are still archived rows, but
      // its later ones were not read, which the answer reports.
      else if (error instanceof UsageLedgerRebuildRequiredError && !deadline.aborted && !full.signal.aborted) {
        read.endedBy = "segment-changed";
        changed = true;
        continue;
      } else if (!deadline.aborted && !full.signal.aborted) throw error;
    }
    if (state.catalog && !failure && !await archiveObjectVerifies(state, state.catalog.raw)) failure = { reason: "segment-changed" };
    if (failure) { segments.pop(); pending.push({ ...state, failure }); continue; }
    if (held !== rows) rows.push(...held);
    // The limit is decided in onEntry; only a thrown scan can mean the deadline.
    read.endedBy = full.signal.aborted ? "limit" : stopped && deadline.aborted ? "deadline" : "segment-end";
    if (read.endedBy === "segment-end"
      && (scan?.uncompressedBytes !== state.bytes || (!state.catalog && await archiveFileRevision(state.path) !== state.segmentRevision))) {
      read.endedBy = "segment-changed";
      changed = true;
      continue;
    }
    const skipped = untimed + (scan ? scan.oversizedRows + scan.invalidRows - (scan.tornSuffix ? 1 : 0) : 0);
    if (skipped > 0) {
      read.skippedRows = skipped;
      skippedRows += skipped;
    }
    outOfTime ||= read.endedBy === "deadline";
  }
  // Preparation that ran past the deadline left segments unlisted, unloaded or unread.
  outOfTime ||= deadline.aborted && !full.signal.aborted;
  if (full.signal.aborted) return { rows: rows.slice(0, query.limit), endedBy: "limit", segments, pending, skippedRows };
  return { rows, endedBy: outOfTime ? "deadline" : changed ? "segment-changed" : "window-end", segments, pending, skippedRows };
}
