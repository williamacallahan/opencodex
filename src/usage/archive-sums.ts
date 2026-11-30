/**
 * The figures an archive answer adds up, and the views of one hourly bucket that feed them: an attribution's
 * attempts, an attribution-filtered total, and a row's own usage. Kept apart from the fold that sums them.
 */
import type { ArchiveHourBucket } from "./archive-totals";

export const ARCHIVE_SUMS = [
  "requests", "attemptCount", "inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens",
  "totalTokens", "estimatedCostUsd", "pricedRequests", "unpricedRequests", "unmeteredRequests",
] as const;
export type ArchiveSums = { [sum in typeof ARCHIVE_SUMS[number]]: number };

export function blankArchiveSums(): ArchiveSums {
  return {
    requests: 0, attemptCount: 0, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
    totalTokens: 0, estimatedCostUsd: 0, pricedRequests: 0, unpricedRequests: 0, unmeteredRequests: 0,
  };
}

/** A bucket as an attribution's figures: its attempts' tokens and cost. */
export function attemptView(bucket: ArchiveHourBucket): ArchiveSums {
  return {
    requests: bucket.requests, attemptCount: bucket.attemptCount, inputTokens: bucket.inputTokens, outputTokens: bucket.outputTokens,
    cacheReadInputTokens: bucket.cacheReadInputTokens, cacheCreationInputTokens: bucket.cacheCreationInputTokens,
    totalTokens: bucket.totalTokens, estimatedCostUsd: bucket.estimatedCostUsd, pricedRequests: bucket.pricedRequests,
    unpricedRequests: bucket.unpricedRequests, unmeteredRequests: bucket.unmeteredRequests,
  };
}

/**
 * A bucket as an attribution-filtered total: its attempts' tokens, with the cost its rows recorded once.
 * A row's cost is not the sum of its known attempt costs: an unmeasured leg can leave the row unpriced at $0.
 * The proper-subset check makes a total inexact when a filter selects only some of a row's buckets.
 */
export function filteredTotalView(bucket: ArchiveHourBucket): ArchiveSums {
  return { ...attemptView(bucket), estimatedCostUsd: bucket.rowEstimatedCostUsd };
}

/** A bucket as rows' figures: the usage and cost of the rows whose final attempt it holds. */
export function rowView(bucket: ArchiveHourBucket): ArchiveSums {
  return {
    requests: bucket.requests, attemptCount: bucket.attemptCount, inputTokens: bucket.rowInputTokens, outputTokens: bucket.rowOutputTokens,
    cacheReadInputTokens: bucket.rowCacheReadInputTokens, cacheCreationInputTokens: bucket.rowCacheCreationInputTokens,
    totalTokens: bucket.rowTotalTokens, estimatedCostUsd: bucket.rowEstimatedCostUsd, pricedRequests: bucket.pricedRequests,
    unpricedRequests: bucket.unpricedRequests, unmeteredRequests: bucket.unmeteredRequests,
  };
}

export function addSums(into: ArchiveSums, from: ArchiveSums): void {
  for (const sum of ARCHIVE_SUMS) into[sum] += from[sum];
}

export function tally<K>(map: Map<K, ArchiveSums>, key: K, sums: ArchiveSums): void {
  let current = map.get(key);
  if (!current) {
    current = blankArchiveSums();
    map.set(key, current);
  }
  addSums(current, sums);
}

export function uncount<K>(map: Map<K, ArchiveSums>, key: K, requests: number): void {
  const current = map.get(key);
  if (current) current.requests -= requests;
}
