import { rowWorkloadSource, type RequestAttribution } from "../server/request-attribution";

/** Who sent the window's requests: harness, workload and its source, device, and client address. */
export interface UsageAttributionBreakdown {
  byHarness: UsageAttributionRow[];
  /** `declared`, `harness`, or `hub`: whether the caller named its workload or the hub built it. */
  byWorkloadSource: UsageAttributionRow[];
  byWorkload: UsageAttributionRow[];
  byClientHost: UsageAttributionRow[];
  byClientAddress: UsageClientAddressRow[];
  /** Requests in the window that carried no recorded `clientAddress`. Omitted when zero. */
  unattributedClientAddressRequests?: number;
}

export interface UsageAttributionRow {
  key: string;
  requests: number;
  totalTokens: number;
}

export interface UsageClientAddressRow extends UsageAttributionRow {
  measuredRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  cacheCreationReported?: boolean;
  estimatedCostUsd?: number;
  pricedRequests: number;
  unpricedRequests: number;
  shareRatio: number;
}

export interface UsageClientAddressMetrics {
  measuredRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  cacheCreationReported: boolean;
  totalTokens: number;
  estimatedCostUsd?: number;
  pricedRequests: number;
  unpricedRequests: number;
}

const SIMPLE_DIMENSIONS = ["byHarness", "byWorkloadSource", "byWorkload", "byClientHost"] as const;
type SimpleAttributionDimension = typeof SIMPLE_DIMENSIONS[number];
type AttributionTally = { requests: number; totalTokens: number };
type ClientAddressTally = UsageClientAddressMetrics & { requests: number };
/** Per-partition tallies; rows that never carried a dimension are not counted in it. */
export type UsageAttributionCounts = {
  [dimension in SimpleAttributionDimension]: Map<string, AttributionTally>;
} & {
  byClientAddress: Map<string, ClientAddressTally>;
  unattributedClientAddressRequests: number;
};

const REPORTED_ROWS = 50;
// A day partition keeps at most this many distinct keys per dimension, so a burst of distinct
// client addresses cannot grow the retained summary without bound; later keys fold into one row.
export const RETAINED_KEYS = 1_000;
export const OVERFLOW_KEY = "(other)";

export function blankAttributionCounts(): UsageAttributionCounts {
  return {
    byHarness: new Map(),
    byWorkloadSource: new Map(),
    byWorkload: new Map(),
    byClientHost: new Map(),
    byClientAddress: new Map(),
    unattributedClientAddressRequests: 0,
  };
}

function blankClientAddressTally(): ClientAddressTally {
  return {
    requests: 0,
    measuredRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheCreationReported: false,
    totalTokens: 0,
    pricedRequests: 0,
    unpricedRequests: 0,
  };
}

function mergeClientAddressTally(target: ClientAddressTally, source: ClientAddressTally): void {
  target.requests += source.requests;
  target.measuredRequests += source.measuredRequests;
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cacheReadInputTokens += source.cacheReadInputTokens;
  target.cacheCreationInputTokens += source.cacheCreationInputTokens;
  if (source.cacheCreationReported) target.cacheCreationReported = true;
  target.totalTokens += source.totalTokens;
  target.pricedRequests += source.pricedRequests;
  target.unpricedRequests += source.unpricedRequests;
  if (source.pricedRequests > 0) {
    target.estimatedCostUsd = (target.estimatedCostUsd ?? 0) + (source.estimatedCostUsd ?? 0);
  }
}

/** The harness is the row's classified `client`; rows written before it was recorded are not counted. */
function simpleAttributionKeys(row: RequestAttribution): { [dimension in SimpleAttributionDimension]: string | undefined } {
  return {
    byHarness: row.client,
    byWorkloadSource: rowWorkloadSource(row),
    byWorkload: row.workload,
    byClientHost: row.clientHost,
  };
}

function tally(counts: Map<string, AttributionTally>, key: string, requests: number, totalTokens: number): boolean {
  const bucket = counts.has(key) || counts.size < RETAINED_KEYS ? key : OVERFLOW_KEY;
  const current = counts.get(bucket);
  if (current) {
    current.requests += requests;
    current.totalTokens += totalTokens;
    return false;
  }
  counts.set(bucket, { requests, totalTokens });
  return true;
}

function tallyClientAddress(counts: Map<string, ClientAddressTally>, key: string, delta: ClientAddressTally): boolean {
  const bucket = counts.has(key) || counts.size < RETAINED_KEYS ? key : OVERFLOW_KEY;
  const current = counts.get(bucket);
  if (current) {
    mergeClientAddressTally(current, delta);
    return false;
  }
  counts.set(bucket, { ...delta });
  return true;
}

/** Count one row; returns how many new keys were retained, for the accumulator's size estimate. */
export function addAttributionCounts(
  counts: UsageAttributionCounts,
  row: RequestAttribution,
  totalTokens: number,
  clientAddressMetrics?: UsageClientAddressMetrics,
): number {
  let added = 0;
  const keys = simpleAttributionKeys(row);
  for (const dimension of SIMPLE_DIMENSIONS) {
    const key = keys[dimension];
    if (key !== undefined && tally(counts[dimension], key, 1, totalTokens)) added += 1;
  }
  if (row.clientAddress === undefined) {
    counts.unattributedClientAddressRequests += 1;
  } else {
    const metrics: ClientAddressTally = clientAddressMetrics
      ? { requests: 1, ...clientAddressMetrics }
      : { ...blankClientAddressTally(), requests: 1, totalTokens, unpricedRequests: 1 };
    if (tallyClientAddress(counts.byClientAddress, row.clientAddress, metrics)) added += 1;
  }
  return added;
}

export function mergeAttributionCounts(into: UsageAttributionCounts, from: UsageAttributionCounts): void {
  for (const dimension of SIMPLE_DIMENSIONS) {
    for (const [key, current] of from[dimension]) tally(into[dimension], key, current.requests, current.totalTokens);
  }
  for (const [key, current] of from.byClientAddress) tallyClientAddress(into.byClientAddress, key, current);
  into.unattributedClientAddressRequests += from.unattributedClientAddressRequests;
}

export function cloneAttributionCounts(counts: UsageAttributionCounts): UsageAttributionCounts {
  const cloned = blankAttributionCounts();
  mergeAttributionCounts(cloned, counts);
  return cloned;
}

/** The top rows of each dimension by requests, then tokens, then key; client IP tail beyond top 49 folds into `(other)`. */
export function summarizeAttribution(counts: UsageAttributionCounts, totalTokens = 0): UsageAttributionBreakdown {
  const top = (dimension: SimpleAttributionDimension): UsageAttributionRow[] => [...counts[dimension]]
    .map(([key, current]) => ({ key, requests: current.requests, totalTokens: current.totalTokens }))
    .sort((left, right) => right.requests - left.requests || right.totalTokens - left.totalTokens || left.key.localeCompare(right.key))
    .slice(0, REPORTED_ROWS);

  const existingOverflow = counts.byClientAddress.get(OVERFLOW_KEY);
  const real = [...counts.byClientAddress]
    .filter(([key]) => key !== OVERFLOW_KEY)
    .sort(([leftKey, left], [rightKey, right]) =>
      right.requests - left.requests || right.totalTokens - left.totalTokens || leftKey.localeCompare(rightKey));
  const hasOverflow = existingOverflow !== undefined || real.length > REPORTED_ROWS;
  const keptLimit = hasOverflow ? REPORTED_ROWS - 1 : REPORTED_ROWS;
  const rows: Array<[string, ClientAddressTally]> = real.slice(0, keptLimit);
  if (hasOverflow) {
    const overflow: ClientAddressTally = existingOverflow ? { ...existingOverflow } : blankClientAddressTally();
    for (const [, dropped] of real.slice(keptLimit)) mergeClientAddressTally(overflow, dropped);
    rows.push([OVERFLOW_KEY, overflow]);
  }
  const byClientAddress: UsageClientAddressRow[] = rows.map(([key, current]) => ({
    key,
    requests: current.requests,
    measuredRequests: current.measuredRequests,
    inputTokens: current.inputTokens,
    outputTokens: current.outputTokens,
    cacheReadInputTokens: current.cacheReadInputTokens,
    cacheCreationInputTokens: current.cacheCreationInputTokens,
    cacheCreationReported: current.cacheCreationReported,
    totalTokens: current.totalTokens,
    ...(current.pricedRequests > 0 ? { estimatedCostUsd: current.estimatedCostUsd ?? 0 } : {}),
    pricedRequests: current.pricedRequests,
    unpricedRequests: current.unpricedRequests,
    shareRatio: totalTokens <= 0 ? 0 : Math.max(0, Math.min(1, current.totalTokens / totalTokens)),
  }));

  return {
    byHarness: top("byHarness"),
    byWorkloadSource: top("byWorkloadSource"),
    byWorkload: top("byWorkload"),
    byClientHost: top("byClientHost"),
    byClientAddress,
    ...(counts.unattributedClientAddressRequests > 0
      ? { unattributedClientAddressRequests: counts.unattributedClientAddressRequests }
      : {}),
  };
}
