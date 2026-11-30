import { getConfigDir } from "../../config/paths";
import { USAGE_COLD_READ_RETRY_AFTER_SECONDS } from "../../usage/cold-rebuild-slot";
import { currentLedgerPublication, type LedgerPublication } from "../../usage/ledger-publication";
import { readUsageSnapshotForManagement } from "../../usage/log";
import { createTimelineAccumulator, parseTimelineQuery } from "../../usage/timeline";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";

const TIMELINE_CACHE_TTL_MS = 15_000;
/** `publication` is the published ledger the fold read; a later cutover retires it before its TTL. */
const cache = new Map<string, { expiresAt: number; publication: LedgerPublication | undefined; promise: Promise<ReturnType<ReturnType<typeof createTimelineAccumulator>["finish"]>> }>();

export async function handleUsageTimelineRoutes(ctx: ManagementContext): Promise<Response | undefined> {
  const { req, url } = ctx;
  if (url.pathname !== "/api/usage/timeline" || req.method !== "GET") return undefined;
  const query = parseTimelineQuery(url.searchParams, Date.now());
  if ("error" in query) return jsonResponse(query, 400, req, ctx.config);
  const bucketMs = query.bucketMinutes * 60_000;
  const roundedNow = Math.floor(query.now / bucketMs) * bucketMs;
  const normalized = { ...query, now: roundedNow };
  const key = JSON.stringify(normalized);
  const current = Date.now();
  const publication = currentLedgerPublication(getConfigDir);
  // A fold that finished, or is running, for a ledger a cutover has since replaced is neither served nor joined.
  const crossed = (): boolean => currentLedgerPublication(getConfigDir) !== publication;
  const rebuilding = (): Response => Response.json({ error: "usage_rebuilding" }, {
    status: 503,
    headers: { "cache-control": "no-store", "retry-after": String(USAGE_COLD_READ_RETRY_AFTER_SECONDS) },
  });
  const cached = cache.get(key);
  if (cached && cached.expiresAt > current && cached.publication === publication) {
    try {
      const folded = await cached.promise;
      if (crossed()) return rebuilding();
      return jsonResponse(folded, 200, req, ctx.config);
    } catch (error) {
      if (crossed()) return rebuilding();
      throw error;
    }
  }
  let promise: Promise<ReturnType<ReturnType<typeof createTimelineAccumulator>["finish"]>>;
  promise = (async () => {
    const accumulator = createTimelineAccumulator(normalized);
    const snapshot = await readUsageSnapshotForManagement(ctx.config.managementUsageMaxReadBytes);
    for (const entry of snapshot.entries) accumulator.add(entry);
    return {
      ...accumulator.finish(),
      truncated: snapshot.truncatedPrefixBytes > 0 || snapshot.entriesTruncated,
    };
  })().catch(error => {
    const entry = cache.get(key);
    if (entry?.promise === promise) cache.delete(key);
    throw error;
  });
  cache.set(key, { expiresAt: current + TIMELINE_CACHE_TTL_MS, publication, promise });
  try {
    const folded = await promise;
    if (crossed()) return rebuilding();
    return jsonResponse(folded, 200, req, ctx.config);
  } catch (error) {
    if (crossed()) return rebuilding();
    throw error;
  } finally {
    setTimeout(() => {
      const entry = cache.get(key);
      if (entry?.promise === promise && entry.expiresAt <= Date.now()) cache.delete(key);
    }, TIMELINE_CACHE_TTL_MS + 1);
  }
}
