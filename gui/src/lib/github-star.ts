import { awaitActiveClientResourceData } from "../client-resource";
import { readSessionListCacheEntry, writeSessionListCacheEntry } from "../session-list-cache";

export type StarState = "starred" | "not-starred" | "unauthenticated";

export interface StarStatus {
  state?: StarState;
  url?: string;
}

export const STAR_REPO_URL = "https://github.com/lidge-jun/opencodex";
export const STAR_POLL_MS = 30 * 60_000;
export const STAR_STALE_AFTER_MS_DEFAULT = 15 * 60_000;
export const STAR_STALE_AFTER_MS_STARRED = 60 * 60_000;

export function starResourceKey(apiBase: string): string {
  return `sidebar-star:${apiBase}`;
}

function starSessionCacheKey(apiBase: string): string {
  return `ocx.github-star.v1:${apiBase}`;
}

export function readStarSessionCacheEntry(apiBase: string) {
  const entry = readSessionListCacheEntry<StarStatus>(starSessionCacheKey(apiBase));
  if (!entry || !entry.data || typeof entry.data !== "object") return null;
  return entry;
}

export function writeStarSessionCache(apiBase: string, status: StarStatus): void {
  if (!status.state) return;
  writeSessionListCacheEntry(starSessionCacheKey(apiBase), status);
}

export function starStaleAfterMs(status: StarStatus | null | undefined): number {
  return status?.state === "starred" ? STAR_STALE_AFTER_MS_STARRED : STAR_STALE_AFTER_MS_DEFAULT;
}

/**
 * Fetches `/api/github/star` and caches successful answers in `sessionStorage` so page
 * reloads and UI edition switches do not trigger fresh GitHub checks. Throws on non-OK HTTP
 * status so `client-resource` preserves previously settled/cached star state.
 */
export async function fetchStarStatus(apiBase: string, signal: AbortSignal): Promise<StarStatus> {
  const res = await fetch(`${apiBase}/api/github/star`, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as StarStatus;
  writeStarSessionCache(apiBase, data);
  return data;
}

function isFreshStarStatus(status: StarStatus | undefined, observedAt: number | null | undefined): boolean {
  return typeof observedAt === "number" && Date.now() - observedAt < starStaleAfterMs(status);
}

/** Waits for the sidebar read, but only a fresh observation can skip the standalone GET. */
export async function readStarStatusForOnboarding(apiBase: string, signal: AbortSignal): Promise<StarStatus | null> {
  const active = await awaitActiveClientResourceData<StarStatus>(starResourceKey(apiBase), signal);
  if (signal.aborted) return null;
  if (active.hit && isFreshStarStatus(active.data, active.observedAt)) {
    return active.data ?? {};
  }
  const cached = readStarSessionCacheEntry(apiBase);
  if (cached && isFreshStarStatus(cached.data, cached.cachedAt)) {
    return cached.data;
  }
  try {
    return await fetchStarStatus(apiBase, signal);
  } catch {
    return signal.aborted ? null : {};
  }
}
