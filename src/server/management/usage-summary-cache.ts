import type { LedgerPublication } from "../../usage/ledger-publication";
import { enforceAppOwnedMemoryBudgetIfNeeded, type RetainedStoreSnapshot } from "../../lib/app-owned-memory";
import type { ObservedUsageRevision } from "../../usage/revision-observation";
import type { UsageSummary } from "../../usage/summary";

export type CachedUsageSummary = UsageSummary & {
  usageIncomplete?: true;
  usageIncompleteReason?: "oversized_rows";
  historyTruncated: boolean;
  truncatedPrefixBytes: number;
  entriesTruncated: boolean;
  entriesDropped: number;
  snapshotWindowStart: number | null;
  snapshotWindowEnd: number | null;
};

export interface UsageSummaryCacheEntry {
  publication?: LedgerPublication;
  birthNs?: string;
  revisionKey: string;
  /** path/dev/ino/birthtime only; appends keep this stable. */
  identityKey: string;
  maxReadBytes: number;
  /** userCostOverlayVersion() when the summary was computed; overlay edits invalidate the entry. */
  overlayVersion: number;
  /** Local calendar zone used to build day/range buckets. */
  timeZone: string;
  expiresAt: number;
  /** Generation freshness: ignore size/mtime until this instant. */
  freshUntil: number;
  /** The ledger revision last observed with this summary; a shrink or non-growing change drops it. */
  observed: ObservedUsageRevision;
  summary: CachedUsageSummary;
  revisionReadAt: number;
  sizeBytes: number;
}

const MAX_USAGE_SUMMARY_CACHE_ENTRIES = 32;
const MAX_USAGE_SUMMARY_CACHE_BYTES = 8 * 1024 * 1024;
const usageSummaryCache = new Map<string, UsageSummaryCacheEntry>();
let usageSummaryCacheBytes = 0;
let oldestUsageSummaryKey: string | undefined;
let oldestUsageSummaryAt: number | null = null;

function recomputeOldestUsageSummary(): void {
  oldestUsageSummaryKey = undefined;
  oldestUsageSummaryAt = null;
  for (const [key, entry] of usageSummaryCache) {
    const readAt = entry.revisionReadAt;
    if (oldestUsageSummaryAt !== null && readAt >= oldestUsageSummaryAt) continue;
    oldestUsageSummaryKey = key;
    oldestUsageSummaryAt = readAt;
  }
}

function deleteUsageSummaryCacheEntry(key: string): number {
  const entry = usageSummaryCache.get(key);
  if (!entry) return 0;
  usageSummaryCache.delete(key);
  usageSummaryCacheBytes = Math.max(0, usageSummaryCacheBytes - entry.sizeBytes);
  if (oldestUsageSummaryKey === key) recomputeOldestUsageSummary();
  return entry.sizeBytes;
}

export function getUsageSummaryCacheEntry(key: string): UsageSummaryCacheEntry | undefined {
  return usageSummaryCache.get(key);
}

export function discardUsageSummaryCacheEntry(key: string): number {
  return deleteUsageSummaryCacheEntry(key);
}

export function setUsageSummaryCacheEntry(
  key: string,
  entry: Omit<UsageSummaryCacheEntry, "sizeBytes">,
): void {
  const held = heldSummaries.get(key);
  const cut = entry.publication?.adjacentCut;
  if (cut && held && held.entry.birthNs === cut.predecessor.birthNs && held.entry.publication !== entry.publication) heldSummaries.delete(key);
  deleteUsageSummaryCacheEntry(key);
  const sizeBytes = Buffer.byteLength(JSON.stringify({ key, ...entry }), "utf8");
  usageSummaryCache.set(key, { ...entry, sizeBytes });
  usageSummaryCacheBytes += sizeBytes;
  if (oldestUsageSummaryAt === null || entry.revisionReadAt < oldestUsageSummaryAt) {
    oldestUsageSummaryKey = key;
    oldestUsageSummaryAt = entry.revisionReadAt;
  }
  while (
    usageSummaryCache.size > MAX_USAGE_SUMMARY_CACHE_ENTRIES
    || (usageSummaryCacheBytes > MAX_USAGE_SUMMARY_CACHE_BYTES && usageSummaryCache.size > 1)
  ) {
    let victim = oldestUsageSummaryKey;
    if (victim === undefined || victim === key) {
      let victimAt = Number.POSITIVE_INFINITY;
      victim = undefined;
      for (const [k, candidate] of usageSummaryCache) {
        if (k === key) continue;
        if (candidate.revisionReadAt < victimAt) {
          victimAt = candidate.revisionReadAt;
          victim = k;
        }
      }
    }
    if (victim === undefined) break;
    deleteUsageSummaryCacheEntry(victim);
  }
  enforceAppOwnedMemoryBudgetIfNeeded();
}

/**
 * The summary a background rebuild published for the request that started it, kept for that
 * request's retry even when the memory budget evicts the cache above: without it a full budget turns
 * every completed rebuild into another 503 and another scan of the same revision. Bounded by count
 * and by one retry interval, so it never grows with usage history.
 */
const HELD_SUMMARY_MS = 15_000;
const MAX_HELD_SUMMARIES = 8;
const heldSummaries = new Map<string, { entry: Omit<UsageSummaryCacheEntry, "sizeBytes">; until: number }>();

export function holdUsageSummaryForRetry(key: string, entry: Omit<UsageSummaryCacheEntry, "sizeBytes">): void {
  heldSummaries.delete(key);
  heldSummaries.set(key, { entry, until: Date.now() + HELD_SUMMARY_MS });
  while (heldSummaries.size > MAX_HELD_SUMMARIES) heldSummaries.delete(heldSummaries.keys().next().value!);
}

export function heldUsageSummary(key: string): Omit<UsageSummaryCacheEntry, "sizeBytes"> | undefined {
  const held = heldSummaries.get(key);
  if (held && Date.now() < held.until) return held.entry;
  heldSummaries.delete(key);
  return undefined;
}

/**
 * Retire every summary of one ledger revision, cached or held, after a read saw that revision
 * rewritten or shrunk. Unlike budget eviction, nothing of it may answer again, however the file
 * grows back.
 */
export function retireUsageSummaryRevision(revisionKey: string): void {
  for (const [key, entry] of [...usageSummaryCache]) {
    if (entry.revisionKey === revisionKey) deleteUsageSummaryCacheEntry(key);
  }
  for (const [key, held] of [...heldSummaries]) {
    if (held.entry.revisionKey === revisionKey) heldSummaries.delete(key);
  }
}

export function usageSummaryRetainedStoreSnapshot(): RetainedStoreSnapshot {
  return {
    count: usageSummaryCache.size,
    bytes: usageSummaryCacheBytes,
    evictableBytes: usageSummaryCacheBytes,
    pinnedBytes: 0,
    oldestAt: oldestUsageSummaryAt,
  };
}

export function evictOldestUsageSummaryForBudget(): number {
  return oldestUsageSummaryKey === undefined ? 0 : deleteUsageSummaryCacheEntry(oldestUsageSummaryKey);
}

export function resetUsageSummaryCacheForTests(): void {
  usageSummaryCache.clear();
  heldSummaries.clear();
  usageSummaryCacheBytes = 0;
  oldestUsageSummaryKey = undefined;
  oldestUsageSummaryAt = null;
}
