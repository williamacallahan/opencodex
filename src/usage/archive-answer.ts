/**
 * Usage totals for a window of the archive, summed one segment at a time from the hourly totals files.
 *
 * A request never holds more than one segment's buckets beyond the totals cache's own bound: each
 * segment's totals are loaded, folded into the running sums, and dropped before the next is loaded,
 * keeping only its span and hour index. The sums follow the live summary: a provider, model or account
 * figure is the sum of that attribution's attempts, and a total over rows (the summary, `byHour`, and
 * the row's own dimensions) is the rows' own usage, except under a provider, model or account filter,
 * where, like the live projection to matching attempts, it is the matching attempts' usage. Requests
 * are counted once per row in every total, using the overlap records for rows that touch several
 * buckets. The final selection of each breakdown's top keys yields as it goes.
 */
import { ATTRIBUTION_DIMENSIONS } from "./archive-row-attribution";
import {
  archiveSpan, loadTotals, mayDuplicateLiveLedger, segmentMayOverlapNow, segmentOverlaps, segmentState, uncountedMayOverlap, yieldToEventLoop,
  type ArchiveListing, type ArchiveSegmentEntry, type ArchiveSegmentState,
} from "./archive-query";
import {
  addSums, attemptView, blankArchiveSums, filteredTotalView, rowView, tally, uncount, type ArchiveSums,
} from "./archive-sums";
import {
  ARCHIVE_DIMENSIONS, perArchiveDimension, type ArchiveBuildFailure, type ArchiveDimension, type ArchiveHourBucket, type ArchiveTotalsFile,
} from "./archive-totals";

export const ARCHIVE_BREAKDOWN_ROWS = 200;
/** Buckets summed, or breakdown keys ranked, between two yields to the event loop. */
const SLICE = 2_000;

export type ArchiveFilter = Partial<Record<ArchiveDimension, string>>;

export interface ArchiveBreakdown {
  rows: Array<{ key: string } & ArchiveSums>;
  /** Keys left out after the first {@link ARCHIVE_BREAKDOWN_ROWS}. */
  truncated: number;
}

/**
 * Why a segment's totals cannot give this window an exact figure: rows it did not count may be stamped
 * in the window (`uncounted-rows`); it could not record every multi-attempt request's once-only count
 * (`overlap-dropped`); the filter selects values it folded into `(other)` (`folded-keys`); or a
 * provider, model or account filter matches some attempts of a multi-attempt request but not the one
 * its row-level usage, cost and pricing class are counted under (`split-overlap`); or a catalog segment holds
 * rows whose live projection counts tokens the matching attempts' own sums do not (`non-additive-rows`).
 */
export type ArchiveInexactReason = "uncounted-rows" | "overlap-dropped" | "folded-keys" | "split-overlap" | "non-additive-rows";

export interface ArchiveTotalsAnswer {
  summary: ArchiveSums;
  /**
   * Attribution breakdowns whose pricing classes (`pricedRequests`, `unpricedRequests`,
   * `unmeteredRequests`) cannot be rebuilt, because one request's attempts fall under several of their
   * keys and its class is kept once.
   */
  unpricedBreakdowns: ArchiveDimension[];
  /**
   * A catalog segment's provider or model selection took only some of a multi-attempt request's buckets: the
   * request and token figures are exact, and no pricing figure (`estimatedCostUsd`, `pricedRequests`,
   * `unpricedRequests`, `unmeteredRequests`) of the summary, `byHour` or any breakdown row may be reported.
   */
  pricingWithheld: boolean;
  /** Counted segments in the window the live ledger may also hold (`mayDuplicateLiveLedger`): withheld, not folded. */
  liveDuplicateSegments: ArchiveSegmentState[];
  /** Segments in the window whose totals were read but cannot make its figures exact, each with why. */
  inexactSegments: Array<{ segment: string; reason: ArchiveInexactReason }>;
  /** Every counted segment that may overlap the window, with its span, hour index and build failure. */
  windowSegments: ArchiveSegmentState[];
  segmentsInRange: number;
  pendingSegments: ArchiveSegmentState[];
  failedSegments: ArchiveSegmentState[];
  unparsableRows: number;
  /** Over the segments in the window: attributions counted as `(other)` per dimension, and folded ones. */
  overflowRows: { [dimension in ArchiveDimension]: number };
  foldedRows: number;
  overlapRowsDropped: number;
  earliestRowAt: number | null;
  latestRowAt: number | null;
  /** Some segment's span came from its name and mtime because its totals have not been read yet. */
  spanApproximate: boolean;
  /** Every hour of the window that has rows, oldest first; the window itself bounds its length. */
  byHour: Array<{ key: string } & ArchiveSums>;
  byDimension: { [dimension in ArchiveDimension]: ArchiveBreakdown };
}

const ranksBefore = (left: { key: string } & ArchiveSums, right: { key: string } & ArchiveSums): number =>
  right.requests - left.requests || right.totalTokens - left.totalTokens || left.key.localeCompare(right.key);

/** The top keys of a breakdown, selected a slice at a time so a large one never blocks the loop. */
async function topRows(map: Map<string, ArchiveSums>): Promise<ArchiveBreakdown> {
  const top: Array<{ key: string } & ArchiveSums> = [];
  let seen = 0;
  for (const [key, sums] of map) {
    const row = { key, ...sums };
    if (top.length < ARCHIVE_BREAKDOWN_ROWS || ranksBefore(row, top[top.length - 1]!) < 0) {
      let at = top.length;
      while (at > 0 && ranksBefore(row, top[at - 1]!) < 0) at -= 1;
      top.splice(at, 0, row);
      if (top.length > ARCHIVE_BREAKDOWN_ROWS) top.pop();
    }
    if (++seen % SLICE === 0) await yieldToEventLoop();
  }
  return { rows: top, truncated: Math.max(0, map.size - ARCHIVE_BREAKDOWN_ROWS) };
}

export interface ArchiveAnswerOptions {
  /** Test seam for where totals come from; production reads them through the bounded cache. */
  load?: (entry: ArchiveSegmentEntry) => Promise<ArchiveTotalsFile | undefined>;
}

/** What a caller hands back for the segment a fold asked about: its totals, or why it has none. */
export type ArchiveFoldReply = { totals?: ArchiveTotalsFile; failure?: ArchiveBuildFailure };

/** Sum the buckets of every window segment whose hour lies in `[since, until)` and matches the filter. */
export async function answerArchiveTotals(
  listing: ArchiveListing,
  since: number,
  until: number,
  filter: ArchiveFilter,
  options: ArchiveAnswerOptions = {},
): Promise<ArchiveTotalsAnswer> {
  const load = options.load ?? loadTotals;
  const fold = foldArchiveTotals(listing, since, until, filter);
  let step = await fold.next();
  while (!step.done) step = await fold.next({ totals: await load(step.value) });
  return step.value;
}

/**
 * The same sums as a fold that asks its caller for each segment's totals as it reaches it and keeps only
 * the running sums between asks, so a caller may stop after any segment and resume later with the next.
 */
export async function* foldArchiveTotals(
  listing: ArchiveListing,
  since: number,
  until: number,
  filter: ArchiveFilter,
): AsyncGenerator<ArchiveSegmentEntry, ArchiveTotalsAnswer, ArchiveFoldReply> {
  const lower = (value: string): string => value.toLowerCase();
  const filters = ARCHIVE_DIMENSIONS.flatMap(dimension => filter[dimension] === undefined ? [] : [[dimension, filter[dimension]!] as const]);
  // The live summary compares provider and model case-insensitively; every other filter is exact.
  const matchesFilter = (bucket: ArchiveHourBucket): boolean => filters.every(([dimension, wanted]) =>
    dimension === "provider" || dimension === "model" ? lower(bucket[dimension]) === lower(wanted) : bucket[dimension] === wanted);
  const attributionFiltered = ATTRIBUTION_DIMENSIONS.some(dimension => filter[dimension] !== undefined);
  const totalView = attributionFiltered ? filteredTotalView : rowView;
  const isAttribution = (dimension: ArchiveDimension): boolean => (ATTRIBUTION_DIMENSIONS as readonly string[]).includes(dimension);

  const summary = blankArchiveSums();
  const unpricedBreakdowns = new Set<ArchiveDimension>();
  let pricingWithheld = false;
  const byHour = new Map<number, ArchiveSums>();
  const byDimension = perArchiveDimension(() => new Map<string, ArchiveSums>());
  const overflowRows = perArchiveDimension(() => 0);
  const answer = {
    windowSegments: [] as ArchiveSegmentState[], pendingSegments: [] as ArchiveSegmentState[], failedSegments: [] as ArchiveSegmentState[],
    inexactSegments: [] as ArchiveTotalsAnswer["inexactSegments"], liveDuplicateSegments: [] as ArchiveSegmentState[], segmentsInRange: 0, unparsableRows: 0, foldedRows: 0, overlapRowsDropped: 0,
  };

  /** Fold one segment and let go of its buckets: only the returned state outlives this call. */
  const foldSegment = async (entry: ArchiveSegmentEntry, reply: ArchiveFoldReply): Promise<ArchiveSegmentState> => {
    const totals = reply.totals;
    const state = segmentState(entry, totals, reply.failure);
    if (!segmentOverlaps(state, since, until)) return state;
    answer.segmentsInRange += 1;
    if (!totals) {
      (state.failure ? answer.failedSegments : answer.pendingSegments).push(state);
      return state;
    }
    if (mayDuplicateLiveLedger(state, listing)) {
      answer.liveDuplicateSegments.push(state);
      return state;
    }
    const inexact = (reason: ArchiveInexactReason): void => { answer.inexactSegments.push({ segment: state.name, reason }); };
    if (uncountedMayOverlap(state.built!, since, until)) inexact("uncounted-rows");
    if (totals.overlapRowsDropped > 0) inexact("overlap-dropped");
    if (entry.catalog && attributionFiltered && (totals.nonAdditiveRows ?? 0) > 0) inexact("non-additive-rows");
    if (filters.length > 0 && (totals.foldedRows > 0 || filters.some(([dimension]) => totals.overflowRows[dimension] > 0))) inexact("folded-keys");
    answer.unparsableRows += totals.unparsableRows;
    answer.foldedRows += totals.foldedRows;
    answer.overlapRowsDropped += totals.overlapRowsDropped;
    for (const dimension of ARCHIVE_DIMENSIONS) overflowRows[dimension] += totals.overflowRows[dimension];
    const matched = new Uint8Array(totals.buckets.length);
    for (let index = 0; index < totals.buckets.length; index++) {
      if (index > 0 && index % SLICE === 0) await yieldToEventLoop();
      const bucket = totals.buckets[index]!;
      if (bucket.hour < since || bucket.hour >= until || !matchesFilter(bucket)) continue;
      matched[index] = 1;
      const total = totalView(bucket);
      const attempt = attemptView(bucket);
      addSums(summary, total);
      tally(byHour, bucket.hour, total);
      for (const dimension of ARCHIVE_DIMENSIONS) tally(byDimension[dimension], bucket[dimension], isAttribution(dimension) ? attempt : total);
    }
    // A row that touched several matching buckets was counted once in each; count it once per total.
    let split = false;
    let corrected = 0;
    for (const overlap of totals.overlaps) {
      // A segment can hold thousands of wide overlaps: this loop yields on the bucket loop's cadence.
      if (++corrected % SLICE === 0) await yieldToEventLoop();
      const matchedIndexes = overlap.buckets.filter(index => matched[index] === 1);
      const members = matchedIndexes.map(index => totals.buckets[index]!);
      if (attributionFiltered && matchedIndexes.length > 0 && matchedIndexes.length < overlap.buckets.length) {
        // A request's pricing class is kept once, on one bucket, so no selection of some of its buckets can rebuild it. A
        // catalog segment's provider or model selection keeps its requests and tokens, which the matched buckets sum
        // exactly, and withholds every pricing figure of the answer. An account filter includes or excludes the whole row live.
        if (entry.catalog && filter.account === undefined) pricingWithheld = true;
        else split = true;
      }
      if (members.length < 2) continue;
      // Likewise a provider, model or account breakdown whose keys split one request's buckets.
      for (const dimension of ATTRIBUTION_DIMENSIONS) {
        if (new Set(members.map(member => member[dimension])).size > 1) unpricedBreakdowns.add(dimension);
      }
      summary.requests -= overlap.count * (members.length - 1);
      uncount(byHour, members[0]!.hour, overlap.count * (members.length - 1));
      for (const dimension of ARCHIVE_DIMENSIONS) {
        const shared = new Map<string, number>();
        for (const member of members) shared.set(member[dimension], (shared.get(member[dimension]) ?? 0) + 1);
        for (const [value, times] of shared) if (times > 1) uncount(byDimension[dimension], value, overlap.count * (times - 1));
      }
    }
    if (split) inexact("split-overlap");
    return state;
  };

  for (const entry of listing.segments) {
    if (!await segmentMayOverlapNow(entry, since, until)) continue;
    answer.windowSegments.push(await foldSegment(entry, yield entry));
    await yieldToEventLoop();
  }
  const span = archiveSpan(listing);
  const breakdowns = perArchiveDimension((): ArchiveBreakdown => ({ rows: [], truncated: 0 }));
  for (const dimension of ARCHIVE_DIMENSIONS) breakdowns[dimension] = await topRows(byDimension[dimension]);
  return {
    ...answer,
    summary,
    overflowRows,
    earliestRowAt: span.earliestRowAt,
    latestRowAt: span.latestRowAt,
    spanApproximate: span.approximate,
    unpricedBreakdowns: [...unpricedBreakdowns],
    pricingWithheld,
    byHour: [...byHour].sort(([left], [right]) => left - right).map(([hour, sums]) => ({ key: new Date(hour).toISOString(), ...sums })),
    byDimension: breakdowns,
  };
}
