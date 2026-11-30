import {
  currentUsageLogRevision,
  usageLogRevisionKey,
  type PersistedUsageEntry,
  type UsageLogRevision,
} from "../../usage/log";
import { getConfigDir } from "../../config/paths";
import { currentLedgerPublication, type LedgerPublication } from "../../usage/ledger-publication";
import { scanUsageLedgerCooperatively } from "../../usage/ledger-scanner";
import { startUsageColdRebuild, usageColdRebuildFailedRecently } from "../../usage/cold-rebuild-slot";
import { noteUsageRevision, observedUsageRevision, observeUsageRevision, usageRevisionEpoch, type ObservedUsageRevision } from "../../usage/revision-observation";

/**
 * Per-key usage as the API tab renders it.
 *
 * A discriminated union rather than numbers with a flag beside them: when two
 * config entries share an id there IS no per-key total, and an optional marker
 * next to `requests7d: 7` invites a consumer to render the 7 anyway.
 */
export type ApiKeyUsage =
  | { ambiguous: true }
  | { ambiguous?: false; requests7d: number; totalRequests: number; lastUsedAt?: string };

export interface ApiKeyUsageSnapshot {
  rollup: Map<string, ApiKeyUsage>;
  historyTruncated?: true;
  /** Positive evidence of skipped oversized rows; absence is not a completeness guarantee. */
  usageIncomplete?: true;
  usageIncompleteReason?: "oversized_rows";
  /**
   * Earliest row carrying a recognized `admissionKind`. A property of the DATA
   * SET, not of a key, so it is singular and lives beside the map: it is what
   * lets the GUI tell "this key was used zero times" from "nothing is
   * attributable yet". Keyed on the kind rather than on `apiKeyId`, because an
   * environment or loopback row is attributed traffic with no configured key.
   */
  attributionSince?: string;
}

export interface ApiKeyUsageAccumulator {
  add(entry: PersistedUsageEntry): void;
  snapshot(): ApiKeyUsageSnapshot;
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A timestamp we can actually do date arithmetic with.
 *
 * `usage.jsonl` is hand-editable and JSON permits numbers outside the Date
 * range: `1e309` survives normalization and then throws `RangeError` from
 * `toISOString()`. Since the caller catches to protect key management, one bad
 * row would have zeroed the rollup for EVERY key — active keys reported as
 * unused is exactly the wrong answer to hand someone deciding what to delete.
 */
function usableTimestamp(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Number.isNaN(new Date(value).getTime()) ? null : value;
}

/**
 * Pure: one pass over an already-read snapshot, so it is unit-testable without
 * touching the filesystem.
 *
 * Rows are bucketed only when `admissionKind === "configured"`. Keying on
 * `apiKeyId` alone would let a hand-edited entry whose id is `loopback` absorb
 * traffic it never admitted.
 */
export function rollupApiKeyUsage(
  entries: PersistedUsageEntry[],
  configuredIds: string[],
  now: number = Date.now(),
): ApiKeyUsageSnapshot {
  const accumulator = createApiKeyUsageAccumulator(configuredIds, now);
  for (const entry of entries) accumulator.add(entry);
  return accumulator.snapshot();
}

/**
 * Constant-memory fold for API-key attribution while the usage ledger streams.
 *
 * Only configured IDs are retained, so a hand-edited ledger containing an
 * unbounded set of arbitrary `apiKeyId` values cannot grow this accumulator.
 */
export function createApiKeyUsageAccumulator(
  configuredIds: string[],
  now: number = Date.now(),
): ApiKeyUsageAccumulator {
  const duplicated = new Set<string>();
  const seen = new Set<string>();
  for (const id of configuredIds) {
    if (seen.has(id)) duplicated.add(id);
    seen.add(id);
  }

  const totals = new Map<string, { requests7d: number; totalRequests: number; lastUsedAt?: string }>();
  let attributionSince: number | undefined;
  const cutoff = now - SEVEN_DAYS_MS;

  return {
    add(entry) {
      if (!entry.admissionKind) return;
      const timestamp = usableTimestamp(entry.timestamp);
      if (timestamp !== null && (attributionSince === undefined || timestamp < attributionSince)) {
        attributionSince = timestamp;
      }
      if (entry.admissionKind !== "configured" || !entry.apiKeyId || !seen.has(entry.apiKeyId)) return;

      const bucket = totals.get(entry.apiKeyId) ?? { requests7d: 0, totalRequests: 0 };
      // The request happened even if its clock reading is unusable, so it still
      // counts toward the total; only the time-based fields are skipped.
      bucket.totalRequests += 1;
      if (timestamp !== null) {
        if (timestamp >= cutoff) bucket.requests7d += 1;
        const iso = new Date(timestamp).toISOString();
        if (!bucket.lastUsedAt || iso > bucket.lastUsedAt) bucket.lastUsedAt = iso;
      }
      totals.set(entry.apiKeyId, bucket);
    },
    snapshot() {
      const rollup = new Map<string, ApiKeyUsage>();
      for (const id of configuredIds) {
        if (duplicated.has(id)) {
          rollup.set(id, { ambiguous: true });
          continue;
        }
        rollup.set(id, totals.get(id) ?? { requests7d: 0, totalRequests: 0 });
      }
      return {
        rollup,
        ...(attributionSince !== undefined ? { attributionSince: new Date(attributionSince).toISOString() } : {}),
      };
    },
  };
}

/**
 * Rollup cache keyed by the exact usage-log revision, mirroring the /api/usage
 * summary cache. Without it, every key-list read reparses an append-only log
 * that only ever grows — and the GUI fetches this route on mount and after every
 * create/rename/delete. The compact rollup is a handful of counters per key, so
 * caching it costs nothing; a new row changes the revision and invalidates it.
 */
let rollupCache: {
  idsKey: string;
  /** The published ledger the rollup was built under; a later cutover retires it. */
  publication: LedgerPublication | undefined;
  /** The ledger revision last observed with this rollup: only a destructive change is read from it. */
  observed: ObservedUsageRevision;
  /** The revision the rollup was built from: it is exact only while the ledger is still this. */
  builtRevisionKey: string;
  expiresAt: number;
  builtAt: number;
  snapshot: ApiKeyUsageSnapshot;
} | null = null;
const rollupFlights = new Map<string, Promise<ApiKeyUsageSnapshot>>();
/** Which published ledger each rollup flight began under; a later request joins only a flight of its own. */
const flightPublications = new WeakMap<Promise<ApiKeyUsageSnapshot>, LedgerPublication | undefined>();
const ledgerPublication = (): LedgerPublication | undefined => currentLedgerPublication(getConfigDir);

/**
 * The rollup is a function of the log AND of the clock: a request ages out of
 * the seven-day window with no write to bump the file revision, so a purely
 * revision-keyed entry would report a stale `requests7d` indefinitely.
 *
 * A minute is the whole rule. Deriving the exact next-transition instant would
 * mean tracking the OLDEST counted request per key, which the compact rollup
 * deliberately does not keep — and a count that can be at most 60s stale is
 * already far tighter than the window it describes.
 */
const ROLLUP_CACHE_TTL_MS = 60_000;

/** Test seam: the cache is module state and would otherwise leak between cases. */
export function clearApiKeyUsageCacheForTests(): void {
  rollupCache = null;
  rollupFlights.clear();
}

/** Seed the API-key cache from a completed whole-ledger pass, such as the one `/api/usage` runs. */
export function cacheApiKeyUsageFromRollup(
  snapshot: ApiKeyUsageSnapshot,
  configuredIds: string[],
  revision: UsageLogRevision | null,
  maxReadBytes: number | undefined,
  now: number = Date.now(),
  epoch: number = usageRevisionEpoch(revision),
  publication: LedgerPublication | undefined = ledgerPublication(),
): ApiKeyUsageSnapshot {
  // A pass that started before a destructive change or a cutover observed since publishes nothing.
  if (usageRevisionEpoch(revision) !== epoch || ledgerPublication() !== publication) return snapshot;
  rollupCache = {
    idsKey: JSON.stringify([configuredIds, maxReadBytes]),
    publication,
    observed: observedUsageRevision(revision, epoch),
    builtRevisionKey: usageLogRevisionKey(revision),
    expiresAt: now + ROLLUP_CACHE_TTL_MS,
    builtAt: now,
    snapshot,
  };
  return snapshot;
}

/**
 * What a key list can say about per-key usage. Only `completed` carries counts, because only a
 * completed scan establishes that a key was unused; `dated` marks counts read from an earlier
 * revision or past their freshness, shown with `asOf`. `pending` is being built and worth asking
 * again; `unavailable` failed and is not.
 */
export type ApiKeyUsageRead =
  | { status: "completed"; snapshot: ApiKeyUsageSnapshot; asOf: number; dated: boolean }
  | { status: "pending" }
  | { status: "unavailable" };

/**
 * The per-key rollup. A cached rollup is dropped the moment the ledger is seen to shrink, be
 * replaced, or change without growing, since a row it counted may now belong to another key.
 * `background` is for request handlers: a stale rollup is served dated while its replacement builds
 * in the cold-rebuild slot; without one the build is registered there and the answer is `pending` at
 * once (or `unavailable` when the last build failed). A request never waits for, or races, the scan.
 */
export async function readApiKeyUsageRollup(
  configuredIds: string[],
  maxReadBytes?: number,
  cold: "await" | "background" = "await",
): Promise<ApiKeyUsageRead> {
  // JSON rather than a joined string: ids are only validated as non-empty
  // strings, so `["a\0b","c"]` and `["a","b\0c"]` join to the same value and one
  // config could be served the other's cached rollup.
  const idsKey = JSON.stringify([configuredIds, maxReadBytes]);
  const slotKey = `api-key-rollup:${idsKey}`;
  const now = Date.now();
  const publication = ledgerPublication();
  const build = (): Promise<ApiKeyUsageSnapshot> => {
    const existing = rollupFlights.get(idsKey);
    if (existing) {
      if (flightPublications.get(existing) === ledgerPublication()) return existing;
      // A scan of the retired ledger still owns the key: wait it out rather than join it or scan beside it.
      return existing.then(() => undefined, () => undefined).then(build);
    }
    const flight = (async (): Promise<ApiKeyUsageSnapshot> => {
      for (let attempt = 0; ; attempt += 1) {
        const builtAt = Date.now();
        const epoch = noteUsageRevision(currentUsageLogRevision());
        const builtUnder = ledgerPublication();
        const accumulator = createApiKeyUsageAccumulator(configuredIds, builtAt);
        let scan: Awaited<ReturnType<typeof scanUsageLedgerCooperatively>>;
        try {
          scan = await scanUsageLedgerCooperatively({ onEntry: entry => accumulator.add(entry) });
        } catch (error) {
          // The scanner rejects a file a cutover replaced under it: retired work, read again from the successor.
          if (attempt === 0 && ledgerPublication() !== builtUnder) continue;
          throw error;
        }
        if (usageRevisionEpoch(scan.revision) !== epoch) throw new Error("the usage log was rewritten during the key usage read");
        // A cutover installed during the scan retires its rows; the successor gets one more read before the failure.
        if (ledgerPublication() !== builtUnder) {
          if (attempt === 0) continue;
          throw new Error("the usage log was rewritten during the key usage read");
        }
        return cacheApiKeyUsageFromRollup(
          {
            ...accumulator.snapshot(),
            ...(scan.oversizedRows > 0 ? { usageIncomplete: true as const, usageIncompleteReason: "oversized_rows" as const } : {}),
          },
          configuredIds,
          scan.revision,
          maxReadBytes,
          builtAt,
          epoch,
          builtUnder,
        );
      }
    })().finally(() => {
      if (rollupFlights.get(idsKey) === flight) rollupFlights.delete(idsKey);
    });
    flightPublications.set(flight, ledgerPublication());
    rollupFlights.set(idsKey, flight);
    return flight;
  };
  try {
    const current = currentUsageLogRevision();
    let cached = rollupCache?.idsKey === idsKey ? rollupCache : null;
    if (cached && (observeUsageRevision(cached.observed, current) === "rewritten" || cached.publication !== publication)) {
      rollupCache = null;
      cached = null;
    }
    if (cached) {
      const exact = now < cached.expiresAt && usageLogRevisionKey(current) === cached.builtRevisionKey;
      // Within its freshness a rollup also covers rows appended since, as it always has.
      if (now < cached.expiresAt) return { status: "completed", snapshot: cached.snapshot, asOf: cached.builtAt, dated: !exact };
      if (cold === "background") {
        startUsageColdRebuild(slotKey, build, ledgerPublication);
        return { status: "completed", snapshot: cached.snapshot, asOf: cached.builtAt, dated: true };
      }
    }
    if (cold === "background") {
      if (usageColdRebuildFailedRecently(slotKey, publication)) return { status: "unavailable" };
      startUsageColdRebuild(slotKey, build, ledgerPublication);
      return { status: "pending" };
    }
    const snapshot = await build();
    // A cutover since this read began retires what it waited for; the key list asks again.
    if (ledgerPublication() !== publication) return { status: "pending" };
    return { status: "completed", snapshot, asOf: rollupCache?.builtAt ?? now, dated: false };
  } catch (error) {
    console.warn(`[api-keys] key usage could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return { status: "unavailable" };
  }
}
