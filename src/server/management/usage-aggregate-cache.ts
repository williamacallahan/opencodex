import { enforceAppOwnedMemoryBudgetIfNeeded } from "../../lib/app-owned-memory";
import {
  currentUsageLogRevision,
  usageLogIdentityKey,
  usageLogRevisionKey,
  type UsageLogRevision,
} from "../../usage/log";
import {
  readUsageLedgerRowsAtOffsets,
  scanUsageLedgerCooperatively,
  UsageLedgerRebuildRequiredError,
} from "../../usage/ledger-scanner";
import {
  readUsageFilterCandidates,
  usageFilterIndexExtendable,
  usageFilterIndexPath,
  UsageFilterIndexRebuildNeededError,
  UsageFilterIndexObsoleteIngestError,
  readUsageFilterCandidatesPassive,
  requestUsageFilterIndexRebuild,
  resetUsageFilterIndexForTests,
  scheduleUsageFilterIndexRefresh,
  UsageFilterIndexPageError,
  type UsageFilterCandidateRead,
  type UsageFilterIndexQuery,
  type UsageFilterIndexSnapshot,
  type UsageFilterQueryStats,
} from "../../usage/filter-index";
import { beginUsageFilterIndexScan } from "../../usage/filter-index-reader";
import { carriedAcrossAdjacentCut, revisionBirthNs } from "../../usage/adjacent-cut-read";
import { isPassiveRead } from "../../lib/passive-read";
import { getConfigDir } from "../../config/paths";
import { currentLedgerPublication, ledgerCutoverInFlight, type LedgerPublication } from "../../usage/ledger-publication";
import {
  createUsageSummaryAccumulator,
  type UsageSummaryAccumulator,
  type UsageSummaryFilterInput,
} from "../../usage/summary";
import { userCostOverlayVersion } from "../../usage/user-cost-overlays";
import type { UsageTimeWindow } from "../../usage/time-range";
import { snapshotConfiguredKeyIds } from "../../usage/source-filter";
import {
  createJevStatsAccumulator,
  type JevStatsAccumulator,
} from "../../usage/jev-stats";

import { requestUsageColdRebuild, startUsageColdRebuild, usageColdRebuildFailure, UsageColdReadPendingError } from "../../usage/cold-rebuild-slot";
import { noteUsageRevision, observedUsageRevision, observeUsageRevision, usageRevisionEpoch, type ObservedUsageRevision } from "../../usage/revision-observation";
import {
  cacheApiKeyUsageFromRollup,
  createApiKeyUsageAccumulator,
} from "./api-key-usage";

interface RetainedUsageAggregate {
  accumulator: UsageSummaryAccumulator;
  /** The ledger's destructive epoch the build started under (`src/usage/revision-observation.ts`). */
  epoch: number;
  /** The published ledger the build started under; a later cutover retires the state. */
  publication: LedgerPublication | undefined;
  usageIncomplete: boolean;
  usageInvalidRows: boolean;
  revision: UsageLogRevision | null;
  identityKey: string;
  revisionKey: string;
  processedThroughBytes: number;
  processedThroughDigest: string;
  overlayVersion: number;
  timeZone: string;
  retainedAt: number;
}

interface RetainedJevStatsAggregate {
  accumulator: JevStatsAccumulator;
  publication: LedgerPublication | undefined;
  usageIncomplete: boolean;
  revision: UsageLogRevision | null;
  identityKey: string;
  revisionKey: string;
  processedThroughBytes: number;
  processedThroughDigest: string;
  retainedAt: number;
}

type RetainedAggregateState = RetainedUsageAggregate | RetainedJevStatsAggregate;

export interface UsageAggregateResult {
  accumulator: UsageSummaryAccumulator;
  /** The ledger's destructive epoch the answer was built under; derived caches record it. */
  epoch: number;
  usageIncomplete: boolean;
  usageInvalidRows: boolean;
  revision: UsageLogRevision | null;
  processedThroughBytes: number;
  overlayVersion: number;
  timeZone: string;
  /** `dated`: a completed answer for an earlier revision, served while its replacement builds. */
  update: "unchanged" | "append" | "rebuild" | "dated";
  /** When the served answer was completed; set on `dated` answers. */
  snapshotAt?: number;
  /**
   * Present on filtered results: how many ledger rows the derived candidate index read to
   * answer this filter, against the whole ledger. A full scan reports the same number twice.
   */
  filterIndex?: UsageFilterQueryStats;
}

export interface UsageAggregateOptions {
  now?: number;
  configuredApiKeyIds?: string[];
  managementUsageMaxReadBytes?: number;
  /**
   * `background` is for request handlers: a whole-ledger rebuild starts in the cold-rebuild slot and
   * the call throws `UsageColdReadPendingError` instead of waiting for it. Appends still run inline,
   * since they read only the suffix since the last answer.
   */
  cold?: "await" | "background";
  /** Background mode: receives the finished build, so the caller can publish the answer its retry reads. */
  onBuilt?: (result: UsageAggregateResult) => void;
}

export interface JevStatsAggregateResult {
  accumulator: JevStatsAccumulator;
  usageIncomplete: boolean;
  revision: UsageLogRevision | null;
  processedThroughBytes: number;
  update: "unchanged" | "append" | "rebuild";
}

export interface UsageAggregateRetainedStats {
  count: number;
  bytes: number;
  evictableBytes: number;
  pinnedBytes: number;
  oldestAt: number | null;
}

const MAX_REBUILD_ATTEMPTS = 2;
// A filtered read can lose a race with a concurrent index rebuild and a ledger replacement in
// the same call, so it gets one more attempt than a plain scan rebuild.
const MAX_FILTER_INDEX_ATTEMPTS = 3;
// Selected rows are folded in bounded batches, so a filter that matches most of a large ledger
// costs the same peak memory as the streaming scan it replaces.
const MAX_RETAINED_FILTERED_AGGREGATES = 4;

let retainedAggregate: RetainedUsageAggregate | null = null;
const pinnedAggregates = new Set<RetainedAggregateState>();
let baseFlight: Promise<UsageAggregateResult> | null = null;
const filteredFlights = new Map<string, Promise<UsageAggregateResult>>();
const retainedFilteredAggregates = new Map<string, RetainedFilteredAggregate>();
const MAX_CONCURRENT_FILTERED_AGGREGATES = 4;
const retainedJevStatsAggregates = new Map<string, RetainedJevStatsAggregate>();
const jevStatsFlights = new Map<string, Promise<JevStatsAggregateResult>>();
const MAX_RETAINED_JEV_STATS_AGGREGATES = 4;
const MAX_CONCURRENT_JEV_STATS_AGGREGATES = 4;

function currentTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * The published ledger this process reads now. A build takes it before its asynchronous work and compares
 * it by identity before it publishes, so work begun on a file a cutover retired never reaches a reader.
 */
const ledgerPublication = (): LedgerPublication | undefined => currentLedgerPublication(getConfigDir);
/** Which published ledger each in-flight read began under; a later request joins only a flight of its own. */
const flightPublications = new WeakMap<Promise<unknown>, LedgerPublication | undefined>();

function resultFrom(
  state: RetainedUsageAggregate,
  update: UsageAggregateResult["update"],
): UsageAggregateResult {
  return {
    accumulator: state.accumulator,
    epoch: state.epoch,
    usageIncomplete: state.usageIncomplete,
    usageInvalidRows: state.usageInvalidRows,
    revision: state.revision,
    processedThroughBytes: state.processedThroughBytes,
    overlayVersion: state.overlayVersion,
    timeZone: state.timeZone,
    update,
  };
}

function publishRetainedAggregate(state: RetainedUsageAggregate): UsageAggregateResult {
  retainedAggregate = state;
  // The budget may evict the state immediately. The request that built it still
  // owns the returned accumulator and can finish this response safely.
  enforceAppOwnedMemoryBudgetIfNeeded();
  return resultFrom(state, "rebuild");
}

function makeRetainedAggregate(
  accumulator: UsageSummaryAccumulator,
  scan: Awaited<ReturnType<typeof scanUsageLedgerCooperatively>>,
  overlayVersion: number,
  timeZone: string,
  epoch: number,
  publication: LedgerPublication | undefined,
): RetainedUsageAggregate {
  return {
    accumulator,
    epoch,
    publication,
    usageIncomplete: scan.oversizedRows > 0,
    usageInvalidRows: scan.invalidRows > 0,
    revision: scan.revision,
    identityKey: usageLogIdentityKey(scan.revision),
    revisionKey: usageLogRevisionKey(scan.revision),
    processedThroughBytes: scan.processedThroughBytes,
    processedThroughDigest: scan.processedThroughDigest,
    overlayVersion,
    timeZone,
    retainedAt: Date.now(),
  };
}

async function rebuildAggregate(options: UsageAggregateOptions): Promise<UsageAggregateResult> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_REBUILD_ATTEMPTS; attempt += 1) {
    const overlayVersion = userCostOverlayVersion();
    const timeZone = currentTimeZone();
    const epoch = noteUsageRevision(currentUsageLogRevision());
    const publication = ledgerPublication();
    const accumulator = createUsageSummaryAccumulator({ mode: "row-unique" });
    const apiKeyAccumulator = options.configuredApiKeyIds
      ? createApiKeyUsageAccumulator(options.configuredApiKeyIds, options.now)
      : null;
    try {
      const scan = await scanUsageLedgerCooperatively({
        onEntry(entry) {
          accumulator.add(entry);
          apiKeyAccumulator?.add(entry);
        },
      });
      if (userCostOverlayVersion() !== overlayVersion || currentTimeZone() !== timeZone) {
        lastError = new Error("usage aggregation inputs changed during rebuild");
        continue;
      }
      // A destructive change observed while this scan ran, or a cutover installed since it began: its rows may
      // already be gone or different.
      if (usageRevisionEpoch(scan.revision) !== epoch || ledgerPublication() !== publication) {
        lastError = new UsageLedgerRebuildRequiredError("content_changed");
        continue;
      }

      const state = makeRetainedAggregate(accumulator, scan, overlayVersion, timeZone, epoch, publication);
      const result = publishRetainedAggregate(state);
      if (apiKeyAccumulator && options.configuredApiKeyIds) {
        cacheApiKeyUsageFromRollup(
          {
            ...apiKeyAccumulator.snapshot(),
            ...(state.usageIncomplete ? { usageIncomplete: true as const, usageIncompleteReason: "oversized_rows" as const } : {}),
          },
          options.configuredApiKeyIds,
          state.revision,
          options.managementUsageMaxReadBytes,
          options.now,
          state.epoch,
          state.publication,
        );
      }
      return result;
    } catch (error) {
      lastError = error;
      if (!(error instanceof UsageLedgerRebuildRequiredError) || attempt + 1 >= MAX_REBUILD_ATTEMPTS) {
        throw error;
      }
    }
  }
  throw lastError ?? new Error("usage aggregate rebuild did not settle");
}

function requiresRebuild(
  state: RetainedUsageAggregate,
  observed: UsageLogRevision | null,
  overlayVersion: number,
  timeZone: string,
): boolean {
  if (state.overlayVersion !== overlayVersion || state.timeZone !== timeZone) return true;
  if (state.identityKey !== usageLogIdentityKey(observed)) return true;
  if (!state.revision || !observed) return state.revision !== observed;
  if (observed.size < state.revision.size) return true;
  // At the same size, metadata movement cannot be an append. Rebuild so a
  // detectable same-inode replacement/edit never extends stale counters.
  return observed.size === state.revision.size && usageLogRevisionKey(observed) !== state.revisionKey;
}

async function appendAggregate(
  state: RetainedUsageAggregate,
  options: UsageAggregateOptions,
): Promise<UsageAggregateResult> {
  pinnedAggregates.add(state);
  let rebuildAfterUnpin = false;
  try {
    // Clone first and publish only after the scanner verifies the captured
    // suffix. A callback error or mutation leaves retained state untouched.
    // Skipped oversized rows retain the normal rows with an explicit diagnostic.
    const candidate = state.accumulator.clone();
    const scan = await scanUsageLedgerCooperatively({
      startAtBytes: state.processedThroughBytes,
      expectedIdentityKey: state.identityKey,
      expectedProcessedThroughDigest: state.processedThroughDigest,
      onEntry: entry => candidate.add(entry),
    });
    // Rechecked immediately before publishing, not only before the scan: a destructive change
    // observed while the suffix was read leaves the suffix valid but the cloned prefix wrong.
    const live = currentUsageLogRevision();
    if (userCostOverlayVersion() !== state.overlayVersion || currentTimeZone() !== state.timeZone
      || usageLogIdentityKey(live) !== state.identityKey || noteUsageRevision(live) !== state.epoch
      || ledgerPublication() !== state.publication) {
      if (retainedAggregate === state) retainedAggregate = null;
      rebuildAfterUnpin = true;
    } else {
      const next: RetainedUsageAggregate = {
        ...state,
        accumulator: candidate,
        // A partial unterminated row can be scanned again on the next append.
        // Preserve a boolean diagnostic rather than double-counting omissions.
        usageIncomplete: state.usageIncomplete || scan.oversizedRows > 0,
        usageInvalidRows: state.usageInvalidRows || scan.invalidRows > 0,
        revision: scan.revision,
        identityKey: usageLogIdentityKey(scan.revision),
        revisionKey: usageLogRevisionKey(scan.revision),
        processedThroughBytes: scan.processedThroughBytes,
        processedThroughDigest: scan.processedThroughDigest,
        retainedAt: Date.now(),
      };
      retainedAggregate = next;
      enforceAppOwnedMemoryBudgetIfNeeded();
      return resultFrom(next, "append");
    }
  } catch (error) {
    if (retainedAggregate === state) retainedAggregate = null;
    if (error instanceof UsageLedgerRebuildRequiredError) rebuildAfterUnpin = true;
    else throw error;
  } finally {
    pinnedAggregates.delete(state);
  }
  if (rebuildAfterUnpin) return rebuildOrPending(options);
  throw new Error("usage aggregate append did not settle");
}

function rebuildOrPending(options: UsageAggregateOptions): Promise<UsageAggregateResult> {
  if (options.cold !== "background") return rebuildAggregate(options);
  return requestUsageColdRebuild("base", async () => {
    const publication = ledgerPublication();
    // Built first, then offered: an optional call skips evaluating its arguments when absent.
    const built = await rebuildAggregate({ ...options, cold: "await" });
    if (ledgerPublication() === publication) options.onBuilt?.(built);
  }, ledgerPublication);
}

async function refreshAggregate(options: UsageAggregateOptions): Promise<UsageAggregateResult> {
  const state = retainedAggregate;
  if (!state) return rebuildOrPending(options);
  if (state.publication !== ledgerPublication()) {
    retainedAggregate = null;
    return rebuildOrPending(options);
  }

  const observed = currentUsageLogRevision();
  const overlayVersion = userCostOverlayVersion();
  const timeZone = currentTimeZone();
  // A destructive change observed anywhere since this accumulator's build (a shrink below, or a
  // rewrite at, the largest size seen) invalidates it: an append over it would extend counts of
  // rows that no longer exist. The next answer is a full rebuild, never the append path.
  if (state.identityKey === usageLogIdentityKey(observed) && noteUsageRevision(observed) !== state.epoch) {
    retainedAggregate = null;
    return rebuildOrPending(options);
  }
  if (requiresRebuild(state, observed, overlayVersion, timeZone)) {
    retainedAggregate = null;
    return rebuildOrPending(options);
  }
  if (usageLogRevisionKey(observed) === state.revisionKey) return resultFrom(state, "unchanged");
  return appendAggregate(state, options);
}

export async function getUsageAggregate(
  options: UsageAggregateOptions = {},
): Promise<UsageAggregateResult> {
  const publication = ledgerPublication();
  if (baseFlight) {
    if (flightPublications.get(baseFlight) === publication) return baseFlight;
    // A read of the retired ledger still owns the slot: no second scan starts beside it, and it is not joined.
    if (options.cold === "background") throw new UsageColdReadPendingError("running");
    await baseFlight.catch(() => undefined);
    return getUsageAggregate(options);
  }
  const flight = refreshAggregate(options);
  flightPublications.set(flight, publication);
  baseFlight = flight;
  try {
    return await flight;
  } finally {
    if (baseFlight === flight) baseFlight = null;
  }
}

function normalizeFilterValue(value: string | null | undefined): string | null {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return normalized || null;
}

function normalizeExactFilterValue(value: string | null | undefined): string | null {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || null;
}

export async function getFilteredUsageAggregate(
  filter: UsageSummaryFilterInput,
  window?: UsageTimeWindow,
  cold: UsageAggregateOptions["cold"] = "await",
  onBuilt?: UsageAggregateOptions["onBuilt"],
): Promise<UsageAggregateResult> {
  const fixedWindow = window ? Object.freeze({ ...window }) : undefined;
  const normalizedFilter = {
    provider: normalizeFilterValue(filter.provider),
    model: normalizeFilterValue(filter.model),
    apiKeyId: normalizeExactFilterValue(filter.apiKeyId),
    ...(filter.sourceFilter ? { sourceFilter: { ...filter.sourceFilter, device: { ...filter.sourceFilter.device } } } : {}),
    ...(filter.attribution ? { attribution: { ...filter.attribution } } : {}),
    ...(filter.configuredApiKeyIds ? { configuredApiKeyIds: snapshotConfiguredKeyIds(filter.configuredApiKeyIds) } : {}),
  };
  const key = JSON.stringify([
    normalizedFilter.provider,
    normalizedFilter.model,
    normalizedFilter.apiKeyId,
    normalizedFilter.sourceFilter ?? null,
    normalizedFilter.attribution ?? null,
    normalizedFilter.configuredApiKeyIds ?? null,
    fixedWindow?.since ?? null,
    fixedWindow?.until ?? null,
  ]);
  const publication = ledgerPublication();
  const existing = filteredFlights.get(key);
  if (existing) {
    if (flightPublications.get(existing) === publication) return existing;
    if (cold === "background") throw new UsageColdReadPendingError("running");
    await existing.catch(() => undefined);
    return getFilteredUsageAggregate(filter, window, cold, onBuilt);
  }
  if (filteredFlights.size >= MAX_CONCURRENT_FILTERED_AGGREGATES) {
    throw new Error("too many concurrent filtered usage aggregates");
  }

  const flight = refreshFilteredAggregate(key, normalizedFilter, fixedWindow, cold, onBuilt);
  flightPublications.set(flight, publication);
  filteredFlights.set(key, flight);
  try {
    const result = await flight;
    // Delivered: the slot that held this answer for its retry is free again.
    if (cold === "background") releaseDeliverySlot(key);
    return result;
  } finally {
    if (filteredFlights.get(key) === flight) filteredFlights.delete(key);
  }
}

type NormalizedUsageFilter = {
  provider: string | null;
  model: string | null;
  apiKeyId: string | null;
  sourceFilter?: UsageSummaryFilterInput["sourceFilter"];
  attribution?: UsageSummaryFilterInput["attribution"];
  configuredApiKeyIds?: readonly string[];
};

/**
 * A retained filtered projection plus the index generation its candidates came from.
 * `null` means it was built by the streaming fallback and cannot be extended incrementally.
 */
type RetainedFilteredAggregate = RetainedUsageAggregate & {
  indexGeneration: string | null;
  /** The ledger revision last seen by a read of this result; a shrink or non-growing change below it drops it. */
  observed: ObservedUsageRevision;
  /** The built file's birth time, which only the file itself can still tell once a cut has replaced it. */
  birthNs: string | undefined;
  /** A background build's result is kept from trimming and memory eviction until its retry can read it. */
  protectedUntil?: number;
};

/** Covers the Retry-After a pending answer sends, with room for a slow client. */
const PUBLISHED_RESULT_HOLD_MS = 15_000;
/**
 * Delivery slots for background filtered builds: a build is admitted only with a reserved slot, its
 * result is published into that slot (protected from trimming and memory eviction) and the slot is
 * released when a request receives the result or `PUBLISHED_RESULT_HOLD_MS` after publication. Four
 * slots of at most 32 MiB each bound what completed-but-undelivered answers can hold.
 */
const MAX_DELIVERY_SLOTS = 4;
const MAX_DELIVERY_BYTES = 32 * 1024 * 1024;
/** Filter key -> when its published result stops being held (`null` while the build runs). */
const deliverySlots = new Map<string, number | null>();

/** The completed answer did not fit its delivery slot; reported to the retry as unavailable. */
export class UsageAnswerTooLargeError extends Error {}

function pruneDeliverySlots(now: number): void {
  for (const [key, until] of deliverySlots) {
    if (until !== null && now >= until) {
      deliverySlots.delete(key);
      const state = retainedFilteredAggregates.get(key);
      if (state) delete state.protectedUntil;
    }
  }
}

/**
 * Reserve `key`'s delivery slot after pruning expired ones. `created` means this call made the
 * reservation and must release it if no build ends up owning it; `held` means one already exists
 * (a running build's, or a published answer's); `full` means every slot holds another key's
 * undelivered answer.
 */
function reserveDeliverySlot(key: string): "created" | "held" | "full" {
  pruneDeliverySlots(Date.now());
  if (deliverySlots.has(key)) return "held";
  if (deliverySlots.size >= MAX_DELIVERY_SLOTS) return "full";
  deliverySlots.set(key, null);
  return "created";
}

/** Start `key`'s background build into its reserved slot; a reservation this call made is released if no build owns it. */
function startFilteredBuild(key: string, build: () => Promise<unknown>): "started" | "running" | "busy" | "full" {
  const reservation = reserveDeliverySlot(key);
  if (reservation === "full") return "full";
  let state: "started" | "running" | "busy";
  try {
    state = startUsageColdRebuild(`filtered:${key}`, build, ledgerPublication);
  } catch (error) {
    if (reservation === "created") deliverySlots.delete(key);
    throw error;
  }
  if (state === "started") deliverySlots.set(key, null);
  else if (state === "busy" && reservation === "created") deliverySlots.delete(key);
  return state;
}

function releaseDeliverySlot(key: string): void {
  if (!deliverySlots.has(key) || deliverySlots.get(key) === null) return;
  deliverySlots.delete(key);
  const state = retainedFilteredAggregates.get(key);
  if (state) delete state.protectedUntil;
  trimRetainedFilteredAggregates();
}

function isProtected(state: RetainedFilteredAggregate): boolean {
  return state.protectedUntil !== undefined && Date.now() < state.protectedUntil;
}

/** The derived index and the ledger disagree about where a row starts. */
class UsageFilterIndexCorruptError extends Error {}

/** Pricing or time-zone inputs moved while a filtered projection was being built. */
class UsageAggregationInputsChangedError extends Error {}

function filterQuery(
  filter: NormalizedUsageFilter,
  window?: UsageTimeWindow,
): UsageFilterIndexQuery {
  return {
    provider: filter.provider,
    model: filter.model,
    apiKeyId: filter.apiKeyId,
    ...(filter.attribution?.clientAddress ? { clientAddress: filter.attribution.clientAddress } : {}),
    ...(filter.sourceFilter ? { sourceFilter: filter.sourceFilter } : {}),
    ...(filter.configuredApiKeyIds ? { configuredApiKeyIds: filter.configuredApiKeyIds } : {}),
    ...(window ? { window } : {}),
  };
}

function filterStats(
  read: UsageFilterCandidateRead,
  update: UsageFilterQueryStats["scope"],
): UsageFilterQueryStats {
  return {
    totalRows: read.snapshot.indexedRows,
    candidateRows: read.candidateRows,
    scope: update,
    ingestedRows: read.snapshot.ingestedRows,
    ingestPasses: read.snapshot.ingestPasses,
  };
}

function filteredStateFrom(
  accumulator: UsageSummaryAccumulator,
  snapshot: UsageFilterIndexSnapshot,
  overlayVersion: number,
  timeZone: string,
  epoch: number,
  publication: LedgerPublication | undefined,
): RetainedFilteredAggregate {
  return {
    accumulator,
    epoch,
    publication,
    // Diagnostics describe the whole ledger, not the selected candidates: an invalid or
    // oversized row outside the filter still means the report is incomplete.
    usageIncomplete: snapshot.oversizedRows > 0,
    usageInvalidRows: snapshot.invalidRows > 0,
    revision: snapshot.revision,
    identityKey: snapshot.identityKey,
    revisionKey: usageLogRevisionKey(snapshot.revision),
    processedThroughBytes: snapshot.indexedOffset,
    processedThroughDigest: snapshot.processedThroughDigest,
    overlayVersion,
    timeZone,
    retainedAt: Date.now(),
    indexGeneration: snapshot.generation,
    observed: observedUsageRevision(snapshot.revision, epoch),
    birthNs: revisionBirthNs(snapshot.revision),
  };
}

/** The pre-index streaming read, used when the projection is unavailable or passive. */
function streamingStateFrom(
  accumulator: UsageSummaryAccumulator,
  scan: Awaited<ReturnType<typeof scanUsageLedgerCooperatively>>,
  overlayVersion: number,
  timeZone: string,
  epoch: number,
  publication: LedgerPublication | undefined,
): RetainedFilteredAggregate {
  return {
    accumulator,
    epoch,
    publication,
    usageIncomplete: scan.oversizedRows > 0,
    usageInvalidRows: scan.invalidRows > 0,
    revision: scan.revision,
    identityKey: usageLogIdentityKey(scan.revision),
    revisionKey: usageLogRevisionKey(scan.revision),
    processedThroughBytes: scan.processedThroughBytes,
    processedThroughDigest: scan.processedThroughDigest,
    overlayVersion,
    timeZone,
    retainedAt: Date.now(),
    indexGeneration: null,
    observed: observedUsageRevision(scan.revision, epoch),
    birthNs: revisionBirthNs(scan.revision),
  };
}

/**
 * Candidate selection for one filter.
 *
 * A passive management read must not create or write anything, so it only uses a projection
 * that is already current; otherwise the caller streams. Both paths return null when the
 * acceleration is unusable, never when the ledger itself failed.
 */
async function readCandidates(
  query: UsageFilterIndexQuery,
): Promise<UsageFilterCandidateRead | null> {
  return isPassiveRead()
    ? readUsageFilterCandidatesPassive(query)
    : readUsageFilterCandidates({ ...query, busyOnObsoleteIngest: true });
}

/**
 * Folds every candidate page into the accumulator, yielding between pages and re-reading rows
 * against the snapshot identity; closes the reader when done.
 */
async function accumulateCandidates(
  accumulator: UsageSummaryAccumulator,
  read: UsageFilterCandidateRead,
  filter: NormalizedUsageFilter,
): Promise<void> {
  try {
    let first = true;
    for (;;) {
      // Candidate selection and row decoding are synchronous bounded chunks. A timer yield
      // between them prevents a broad authenticated query from monopolizing the event loop.
      if (!first) await new Promise<void>(resolve => setTimeout(resolve, 0));
      const offsets = read.nextPage();
      if (!first && offsets.length === 0) break;
      first = false;
      const rows = await readUsageLedgerRowsAtOffsets({
        offsets,
        // Fold inside the reader's time slice instead of retaining a page of parsed rows.
        onEntry: entry => accumulator.add(entry),
        expectedIdentityKey: read.snapshot.identityKey,
        // The offsets belong to this index snapshot. If the ledger moved since the snapshot,
        // the reader re-validates the boundary before trusting any of them, and a rewrite of
        // the indexed tail becomes a rebuild instead of a silently different row set.
        expectedRevisionKey: usageLogRevisionKey(read.snapshot.revision),
        expectedProcessedThroughBytes: read.snapshot.indexedOffset,
        expectedProcessedThroughDigest: read.snapshot.processedThroughDigest,
        // The physical size at publish time; a torn suffix makes it larger than the boundary.
        expectedFileSize: read.snapshot.revision?.size,
      });
      if (rows.unreadableOffsets.length > 0) {
        // Serving only the rows that happened to parse would silently under-report the filter.
        throw new UsageFilterIndexCorruptError();
      }
      if (offsets.length === 0) break;
    }
  } finally {
    read.close();
  }
  // Without a source filter the reported span covers the whole ledger, including rows this
  // filter never selected. A source filter derives its span from the rows that match it, so
  // only the unfiltered-source case needs the ledger-wide span restored.
  if (!filter.sourceFilter) {
    accumulator.noteLedgerSpan(read.snapshot.minTimestamp, read.snapshot.maxTimestamp);
  }
}

async function withFilterIndexRetry<T>(run: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_FILTER_INDEX_ATTEMPTS; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      if (error instanceof UsageFilterIndexCorruptError) {
        requestUsageFilterIndexRebuild();
        continue;
      }
      if (error instanceof UsageLedgerRebuildRequiredError) continue;
      if (error instanceof UsageAggregationInputsChangedError) continue;
      throw error;
    }
  }
  throw lastError ?? new Error("filtered usage aggregate did not settle");
}

/** Trims the oldest results that are neither pinned by a read nor held in a delivery slot. */
function trimRetainedFilteredAggregates(): void {
  while (retainedFilteredAggregates.size > MAX_RETAINED_FILTERED_AGGREGATES) {
    const oldest = [...retainedFilteredAggregates]
      .filter(([, state]) => !pinnedAggregates.has(state) && !isProtected(state))
      .sort(([, left], [, right]) => left.retainedAt - right.retainedAt)[0];
    if (!oldest) return;
    retainedFilteredAggregates.delete(oldest[0]);
  }
}

function publishFilteredAggregate(
  key: string,
  state: RetainedFilteredAggregate,
  update: UsageFilterQueryStats["scope"],
  read: UsageFilterCandidateRead | null,
): UsageAggregateResult {
  // A result built for a reserved delivery slot is protected before anything can trim or evict it.
  if (deliverySlots.has(key) && state.accumulator.estimatedBytes <= MAX_DELIVERY_BYTES) {
    const until = Date.now() + PUBLISHED_RESULT_HOLD_MS;
    deliverySlots.set(key, until);
    state.protectedUntil = until;
  }
  retainedFilteredAggregates.set(key, state);
  trimRetainedFilteredAggregates();
  enforceAppOwnedMemoryBudgetIfNeeded();
  return read
    ? { ...resultFrom(state, update), filterIndex: filterStats(read, update) }
    : resultFrom(state, update);
}

async function rebuildFilteredAggregate(
  key: string,
  filter: NormalizedUsageFilter,
  window: UsageTimeWindow | undefined,
  overlayVersion: number,
  timeZone: string,
  cold: UsageAggregateOptions["cold"],
): Promise<UsageAggregateResult> {
  if (cold === "background") return admitFilteredBuild(key, filter, window);
  const epoch = noteUsageRevision(currentUsageLogRevision());
  const publication = ledgerPublication();
  const read = await readCandidates(filterQuery(filter, window));
  if (!read) return rebuildFilteredAggregateStreaming(key, filter, window, overlayVersion, timeZone);
  const accumulator = createUsageSummaryAccumulator({
    filter,
    mode: "row-unique",
    ...(window ? { window } : {}),
  });
  await accumulateCandidates(accumulator, read, filter);
  if (userCostOverlayVersion() !== overlayVersion || currentTimeZone() !== timeZone
    || usageRevisionEpoch(read.snapshot.revision) !== epoch || ledgerPublication() !== publication) {
    throw new UsageAggregationInputsChangedError();
  }
  return publishFilteredAggregate(
    key,
    filteredStateFrom(accumulator, read.snapshot, overlayVersion, timeZone, epoch, publication),
    "rebuild",
    read,
  );
}

/**
 * Admit a full filtered build (index ingest and candidate pages, or the streaming fallback) into the
 * cold-rebuild slot and answer pending. The build runs this same refresh in await mode, so a switch to
 * streaming inside it does not ask for the slot again; its result is protected until the retry.
 */
function admitFilteredBuild(
  key: string,
  filter: NormalizedUsageFilter,
  window: UsageTimeWindow | undefined,
  onBuilt?: UsageAggregateOptions["onBuilt"],
): never {
  // A remembered failure of this key's last build is reported as that failure, as before.
  const failure = usageColdRebuildFailure(`filtered:${key}`, ledgerPublication());
  if (failure !== undefined) throw failure;
  // Every slot holding an undelivered answer is busy, without starting a scan whose result has no room.
  const state = startFilteredBuildCarryingIndex(key, filter, window, onBuilt);
  throw new UsageColdReadPendingError(state === "full" ? "busy" : state);
}

/** Starts `key`'s background build; the index is carried across a published cut meanwhile, so the build only re-reads rows. */
function startFilteredBuildCarryingIndex(
  key: string,
  filter: NormalizedUsageFilter,
  window: UsageTimeWindow | undefined,
  onBuilt?: UsageAggregateOptions["onBuilt"],
): ReturnType<typeof startFilteredBuild> {
  const state = startFilteredBuild(key, () => buildFilteredInBackground(key, filter, window, onBuilt));
  if (state === "busy" || state === "started") scheduleUsageFilterIndexRefresh("restage");
  return state;
}

async function buildFilteredInBackground(
  key: string,
  filter: NormalizedUsageFilter,
  window: UsageTimeWindow | undefined,
  onBuilt?: UsageAggregateOptions["onBuilt"],
): Promise<void> {
  let result: UsageAggregateResult;
  try {
    result = await refreshFilteredAggregate(key, filter, window, "await");
  } catch (error) {
    deliverySlots.delete(key);
    throw error;
  }
  const published = retainedFilteredAggregates.get(key);
  if (published && published.publication !== ledgerPublication()) {
    // The answer describes a ledger a cutover retired: neither held for the retry nor offered to it.
    retainedFilteredAggregates.delete(key);
    deliverySlots.delete(key);
    return;
  }
  if (published?.protectedUntil === undefined) {
    // A delivered or cancelled reservation has no recipient; it is not a size refusal.
    if (!deliverySlots.delete(key)) return;
    if (result.accumulator.estimatedBytes > MAX_DELIVERY_BYTES) {
      throw new UsageAnswerTooLargeError("the filtered usage answer exceeds its delivery bound");
    }
    throw new Error("the filtered usage answer was not retained for delivery");
  }
  onBuilt?.(result);
}

/**
 * Background mode's decision before any ledger or index read: an exact revision match is unchanged;
 * a different file, a shrink or a non-growing change drops the result and admits a rebuild, except the
 * file one adjacent cut replaced, whose result is served dated while the rebuild runs; growth
 * extends an indexed result by its appended rows (`null`: continue the ordinary refresh), and refreshes
 * a streaming result in the slot while serving it dated.
 */
function backgroundFilteredAnswer(
  key: string,
  filter: NormalizedUsageFilter,
  window: UsageTimeWindow | undefined,
  onBuilt?: UsageAggregateOptions["onBuilt"],
): UsageAggregateResult | null {
  const state = retainedFilteredAggregates.get(key);
  if (!state || state.overlayVersion !== userCostOverlayVersion() || state.timeZone !== currentTimeZone()) {
    return admitFilteredBuild(key, filter, window, onBuilt);
  }
  const current = currentUsageLogRevision();
  const publication = ledgerPublication();
  // The last observation only detects a destructive change; it never makes a result exact.
  if (observeUsageRevision(state.observed, current) === "rewritten" || state.publication !== publication) {
    // The result describes the file one adjacent cut replaced: it stays, dated, while its rebuild runs,
    // unless this key's last rebuild failed: that failure is reported rather than serving the stale answer.
    if (carriedAcrossAdjacentCut(publication, current, state)
      && usageColdRebuildFailure(`filtered:${key}`, publication) === undefined) {
      startFilteredBuildCarryingIndex(key, filter, window, onBuilt);
      return { ...resultFrom(state, "dated"), snapshotAt: state.retainedAt };
    }
    if (ledgerCutoverInFlight(getConfigDir)) throw new UsageColdReadPendingError("running");
    retainedFilteredAggregates.delete(key);
    releaseDeliverySlot(key);
    return admitFilteredBuild(key, filter, window, onBuilt);
  }
  if (state.indexGeneration !== null) {
    // An indexed result extends by appended rows only when the index can, from its metadata alone.
    if (!usageFilterIndexExtendable(state.indexGeneration, current)) return admitFilteredBuild(key, filter, window, onBuilt);
    return null;
  }
  // Exact only when the file is still the revision the accumulator was built from.
  if (usageLogRevisionKey(current) === state.revisionKey) return resultFrom(state, "unchanged");
  startFilteredBuild(key, () => buildFilteredInBackground(key, filter, window, onBuilt));
  return { ...resultFrom(state, "dated"), snapshotAt: state.retainedAt };
}

async function rebuildFilteredAggregateStreaming(
  key: string,
  filter: NormalizedUsageFilter,
  window: UsageTimeWindow | undefined,
  overlayVersion: number,
  timeZone: string,
): Promise<UsageAggregateResult> {
  const accumulator = createUsageSummaryAccumulator({
    filter,
    mode: "row-unique",
    ...(window ? { window } : {}),
  });
  const epoch = noteUsageRevision(currentUsageLogRevision());
  const publication = ledgerPublication();
  const scan = await scanUsageLedgerCooperatively({ onEntry: entry => accumulator.add(entry) });
  // A destructive change or a cutover observed during the scan keeps this answer from publishing.
  if (userCostOverlayVersion() !== overlayVersion || currentTimeZone() !== timeZone
    || usageRevisionEpoch(scan.revision) !== epoch || ledgerPublication() !== publication) {
    throw new UsageAggregationInputsChangedError();
  }
  return publishFilteredAggregate(
    key,
    streamingStateFrom(accumulator, scan, overlayVersion, timeZone, epoch, publication),
    "rebuild",
    null,
  );
}

async function appendFilteredAggregate(
  key: string,
  state: RetainedFilteredAggregate,
  filter: NormalizedUsageFilter,
  read: UsageFilterCandidateRead,
  overlayVersion: number,
  timeZone: string,
): Promise<UsageAggregateResult> {
  pinnedAggregates.add(state);
  try {
    const candidate = state.accumulator.clone();
    await accumulateCandidates(candidate, read, filter);
    if (userCostOverlayVersion() !== overlayVersion || currentTimeZone() !== timeZone
      || usageRevisionEpoch(read.snapshot.revision) !== state.epoch || ledgerPublication() !== state.publication) {
      throw new UsageAggregationInputsChangedError();
    }
    return publishFilteredAggregate(
      key,
      filteredStateFrom(candidate, read.snapshot, overlayVersion, timeZone, state.epoch, state.publication),
      "append",
      read,
    );
  } catch (error) {
    if (retainedFilteredAggregates.get(key) === state) retainedFilteredAggregates.delete(key);
    throw error;
  } finally {
    pinnedAggregates.delete(state);
    trimRetainedFilteredAggregates();
  }
}

/**
 * Serves the filtered report from the retained aggregate, appending new candidates or rebuilding
 * as needed; a candidate-page failure clears the retained state and retries the streaming scan.
 */
async function refreshFilteredAggregate(
  key: string,
  filter: NormalizedUsageFilter,
  window: UsageTimeWindow | undefined,
  cold: UsageAggregateOptions["cold"],
  onBuilt?: UsageAggregateOptions["onBuilt"],
): Promise<UsageAggregateResult> {
  if (cold === "background") {
    const answer = backgroundFilteredAnswer(key, filter, window, onBuilt);
    if (answer) return answer;
  }
  const endScan = beginUsageFilterIndexScan(usageFilterIndexPath(getConfigDir()));
  try {
    return await withFilterIndexRetry(async () => {
      const overlayVersion = userCostOverlayVersion();
      const timeZone = currentTimeZone();
      const publication = ledgerPublication();
      const state = retainedFilteredAggregates.get(key);
      if (!state
        || state.overlayVersion !== overlayVersion
        || state.timeZone !== timeZone
        || state.publication !== publication
        || state.indexGeneration === null) {
        return rebuildFilteredAggregate(key, filter, window, overlayVersion, timeZone, cold);
      }
      const read = await readCandidates({
        ...filterQuery(filter, window),
        afterOffset: state.processedThroughBytes,
        // A request may extend the index by appended rows; any full ingest is the admitted build's.
        ...(cold === "background" ? { extendOnly: true as const } : {}),
      });
      if (!read) {
        retainedFilteredAggregates.delete(key);
        return rebuildFilteredAggregate(key, filter, window, overlayVersion, timeZone, cold);
      }
      if (state.indexGeneration !== read.snapshot.generation
        || state.identityKey !== read.snapshot.identityKey
        || state.processedThroughBytes > read.snapshot.indexedOffset) {
        // This branch never pages, so it owns closing the reader before the rebuild discards it.
        read.close();
        retainedFilteredAggregates.delete(key);
        return rebuildFilteredAggregate(key, filter, window, overlayVersion, timeZone, cold);
      }
      if (state.processedThroughBytes === read.snapshot.indexedOffset) {
        // Even an unchanged retained projection validates the ledger against the snapshot, so a
        // rewrite in the window between the index refresh and this return is not served stale.
        try {
          await readUsageLedgerRowsAtOffsets({
            offsets: [],
            expectedIdentityKey: read.snapshot.identityKey,
            expectedRevisionKey: usageLogRevisionKey(read.snapshot.revision),
            expectedProcessedThroughBytes: read.snapshot.indexedOffset,
            expectedProcessedThroughDigest: read.snapshot.processedThroughDigest,
            expectedFileSize: read.snapshot.revision?.size,
          });
        } finally {
          // This branch never pages, so it owns closing the reader before publishing its stats.
          read.close();
        }
        if (ledgerPublication() !== publication) throw new UsageAggregationInputsChangedError();
        state.retainedAt = Date.now();
        // Whole-ledger diagnostics can move without the boundary moving: a torn oversized or
        // malformed suffix is observed by every append scan and never advances the offset.
        state.usageIncomplete = read.snapshot.oversizedRows > 0;
        state.usageInvalidRows = read.snapshot.invalidRows > 0;
        state.revision = read.snapshot.revision;
        state.revisionKey = usageLogRevisionKey(read.snapshot.revision);
        return publishFilteredAggregate(key, state, "unchanged", read);
      }
      return appendFilteredAggregate(key, state, filter, read, overlayVersion, timeZone);
    });
  } catch (error) {
    // An ingest from before a cutover still owns the index: streaming now would be a second scan beside it.
    if (error instanceof UsageFilterIndexObsoleteIngestError) throw new UsageColdReadPendingError("busy");
    if (error instanceof UsageFilterIndexRebuildNeededError && cold === "background") {
      return admitFilteredBuild(key, filter, window, onBuilt);
    }
    if (error instanceof UsageFilterIndexPageError) {
      // A page failed after its reader was handed out: the index cannot serve this query,
      // so answer from the authoritative ledger scan instead of failing the request.
      retainedFilteredAggregates.delete(key);
      if (cold === "background") return admitFilteredBuild(key, filter, window, onBuilt);
      return withFilterIndexRetry(() =>
        rebuildFilteredAggregateStreaming(key, filter, window, userCostOverlayVersion(), currentTimeZone()));
    }
    throw error;
  } finally {
    endScan?.();
  }
}

function jevStatsResultFrom(
  state: RetainedJevStatsAggregate,
  update: JevStatsAggregateResult["update"],
): JevStatsAggregateResult {
  return {
    accumulator: state.accumulator,
    usageIncomplete: state.usageIncomplete,
    revision: state.revision,
    processedThroughBytes: state.processedThroughBytes,
    update,
  };
}

function trimRetainedJevStatsAggregates(): void {
  while (retainedJevStatsAggregates.size > MAX_RETAINED_JEV_STATS_AGGREGATES) {
    const oldest = [...retainedJevStatsAggregates]
      .filter(([, state]) => !pinnedAggregates.has(state))
      .sort(([, left], [, right]) => left.retainedAt - right.retainedAt)[0];
    if (!oldest) return;
    retainedJevStatsAggregates.delete(oldest[0]);
  }
}

function publishJevStatsAggregate(
  key: string,
  state: RetainedJevStatsAggregate,
  update: JevStatsAggregateResult["update"],
): JevStatsAggregateResult {
  retainedJevStatsAggregates.set(key, state);
  trimRetainedJevStatsAggregates();
  enforceAppOwnedMemoryBudgetIfNeeded();
  return jevStatsResultFrom(state, update);
}

function retainedJevStatsState(
  accumulator: JevStatsAccumulator,
  scan: Awaited<ReturnType<typeof scanUsageLedgerCooperatively>>,
  publication: LedgerPublication | undefined,
  priorIncomplete = false,
): RetainedJevStatsAggregate {
  return {
    accumulator,
    publication,
    usageIncomplete: priorIncomplete || scan.oversizedRows > 0,
    revision: scan.revision,
    identityKey: usageLogIdentityKey(scan.revision),
    revisionKey: usageLogRevisionKey(scan.revision),
    processedThroughBytes: scan.processedThroughBytes,
    processedThroughDigest: scan.processedThroughDigest,
    retainedAt: Date.now(),
  };
}

async function rebuildJevStatsAggregate(
  key: string,
  comboId: string | null,
  since: number | null,
): Promise<JevStatsAggregateResult> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_REBUILD_ATTEMPTS; attempt += 1) {
    // A rebuild-required result means the opened ledger changed underneath the
    // scan. Start from a fresh accumulator so no partially observed row can be
    // returned or retained.
    const accumulator = createJevStatsAccumulator({ comboId, since });
    const publication = ledgerPublication();
    try {
      const scan = await scanUsageLedgerCooperatively({ onEntry: entry => accumulator.add(entry) });
      if (ledgerPublication() !== publication) throw new UsageLedgerRebuildRequiredError("content_changed");
      return publishJevStatsAggregate(key, retainedJevStatsState(accumulator, scan, publication), "rebuild");
    } catch (error) {
      lastError = error;
      if (!(error instanceof UsageLedgerRebuildRequiredError) || attempt + 1 >= MAX_REBUILD_ATTEMPTS) {
        throw error;
      }
    }
  }
  throw lastError ?? new Error("JEV stats aggregate rebuild did not settle");
}

function jevStatsRequiresRebuild(
  state: RetainedJevStatsAggregate,
  observed: UsageLogRevision | null,
): boolean {
  if (state.identityKey !== usageLogIdentityKey(observed)) return true;
  if (!state.revision || !observed) return state.revision !== observed;
  if (observed.size < state.revision.size) return true;
  return observed.size === state.revision.size && usageLogRevisionKey(observed) !== state.revisionKey;
}

async function appendJevStatsAggregate(
  key: string,
  state: RetainedJevStatsAggregate,
  comboId: string | null,
  since: number | null,
): Promise<JevStatsAggregateResult> {
  pinnedAggregates.add(state);
  let rebuildAfterUnpin = false;
  try {
    const candidate = state.accumulator.clone();
    const scan = await scanUsageLedgerCooperatively({
      startAtBytes: state.processedThroughBytes,
      expectedIdentityKey: state.identityKey,
      expectedProcessedThroughDigest: state.processedThroughDigest,
      onEntry: entry => candidate.add(entry),
    });
    if (ledgerPublication() !== state.publication) throw new UsageLedgerRebuildRequiredError("content_changed");
    const next = retainedJevStatsState(candidate, scan, state.publication, state.usageIncomplete);
    return publishJevStatsAggregate(key, next, "append");
  } catch (error) {
    if (retainedJevStatsAggregates.get(key) === state) retainedJevStatsAggregates.delete(key);
    if (error instanceof UsageLedgerRebuildRequiredError) rebuildAfterUnpin = true;
    else throw error;
  } finally {
    pinnedAggregates.delete(state);
    trimRetainedJevStatsAggregates();
  }
  if (rebuildAfterUnpin) return rebuildJevStatsAggregate(key, comboId, since);
  throw new Error("JEV stats aggregate append did not settle");
}

async function refreshJevStatsAggregate(
  key: string,
  comboId: string | null,
  since: number | null,
): Promise<JevStatsAggregateResult> {
  const state = retainedJevStatsAggregates.get(key);
  if (!state) return rebuildJevStatsAggregate(key, comboId, since);
  const observed = currentUsageLogRevision();
  if (state.publication !== ledgerPublication() || jevStatsRequiresRebuild(state, observed)) {
    retainedJevStatsAggregates.delete(key);
    return rebuildJevStatsAggregate(key, comboId, since);
  }
  if (state.revisionKey === usageLogRevisionKey(observed)) {
    state.retainedAt = Date.now();
    return jevStatsResultFrom(state, "unchanged");
  }
  return appendJevStatsAggregate(key, state, comboId, since);
}

/**
 * Return one checkpointed JEV projection for a combo and fixed calendar range.
 * Concurrent readers share a flight; later polls scan only a verified append
 * suffix, and unchanged ledgers perform no file read.
 */
export async function getJevStatsAggregate(options: {
  comboId?: string | null;
  since?: number | null;
} = {}): Promise<JevStatsAggregateResult> {
  const comboId = options.comboId ?? null;
  const since = options.since ?? null;
  const key = JSON.stringify([comboId, since]);
  const publication = ledgerPublication();
  const existing = jevStatsFlights.get(key);
  if (existing) {
    if (flightPublications.get(existing) === publication) return existing;
    await existing.catch(() => undefined);
    return getJevStatsAggregate(options);
  }
  if (jevStatsFlights.size >= MAX_CONCURRENT_JEV_STATS_AGGREGATES) {
    throw new Error("too many concurrent JEV stats aggregates");
  }
  const flight = refreshJevStatsAggregate(key, comboId, since);
  flightPublications.set(flight, publication);
  jevStatsFlights.set(key, flight);
  try {
    return await flight;
  } finally {
    if (jevStatsFlights.get(key) === flight) jevStatsFlights.delete(key);
  }
}

export function usageAggregateRetainedStats(): UsageAggregateRetainedStats {
  const states = [
    ...(retainedAggregate ? [retainedAggregate] : []),
    ...retainedFilteredAggregates.values(),
    ...retainedJevStatsAggregates.values(),
  ];
  if (states.length === 0) {
    return { count: 0, bytes: 0, evictableBytes: 0, pinnedBytes: 0, oldestAt: null };
  }
  let bytes = 0;
  let evictableBytes = 0;
  let pinnedBytes = 0;
  let oldestAt: number | null = null;
  const heldForDelivery = new Set<RetainedAggregateState>([...retainedFilteredAggregates.values()].filter(isProtected));
  for (const state of states) {
    const stateBytes = state.accumulator.estimatedBytes;
    bytes += stateBytes;
    // A result held in a delivery slot cannot be evicted either, so the budget sees it as pinned.
    if (pinnedAggregates.has(state) || heldForDelivery.has(state)) pinnedBytes += stateBytes;
    else {
      evictableBytes += stateBytes;
      oldestAt = oldestAt === null ? state.retainedAt : Math.min(oldestAt, state.retainedAt);
    }
  }
  return {
    count: states.length,
    bytes,
    evictableBytes,
    pinnedBytes,
    oldestAt,
  };
}

export function discardRetainedUsageAggregate(): number {
  const candidates: Array<{
    kind: "base" | "filtered" | "jev";
    key: string | null;
    state: RetainedAggregateState;
  }> = [
    ...(retainedAggregate && !pinnedAggregates.has(retainedAggregate)
      ? [{ kind: "base" as const, key: null, state: retainedAggregate }]
      : []),
    ...[...retainedFilteredAggregates]
      .filter(([, state]) => !pinnedAggregates.has(state) && !isProtected(state))
      .map(([key, state]) => ({ kind: "filtered" as const, key, state })),
    ...[...retainedJevStatsAggregates]
      .filter(([, state]) => !pinnedAggregates.has(state))
      .map(([key, state]) => ({ kind: "jev" as const, key, state })),
  ];
  const oldest = candidates.sort((left, right) => left.state.retainedAt - right.state.retainedAt)[0];
  if (!oldest) return 0;
  const released = oldest.state.accumulator.estimatedBytes;
  if (oldest.kind === "base") retainedAggregate = null;
  else if (oldest.kind === "filtered") retainedFilteredAggregates.delete(oldest.key!);
  else retainedJevStatsAggregates.delete(oldest.key!);
  return released;
}

export function resetUsageAggregateCacheForTests(): void {
  deliverySlots.clear();
  retainedAggregate = null;
  pinnedAggregates.clear();
  baseFlight = null;
  filteredFlights.clear();
  retainedFilteredAggregates.clear();
  jevStatsFlights.clear();
  retainedJevStatsAggregates.clear();
  resetUsageFilterIndexForTests();
}
