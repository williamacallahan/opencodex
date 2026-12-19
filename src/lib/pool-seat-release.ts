/**
 * Pooled OAuth seats released for a usage limit, so a later account move can name its cause.
 *
 * When a seat hits a rate limit (HTTP 429) or a spent quota hold, affected conversations move on
 * their next turn. That move is the pool working as designed, but the outcome line alone cannot tell
 * it from a reauthentication or an unexpected change. Recording the release here lets the outcome
 * emitter label only the moves a release caused (`account_move_cause=pool_usage_limit`).
 *
 * The key matches `provider_id` (`anthropic-p4d9928`) on Anthropic pools, and `account`
 * (`ob8d125`) on pooled Antigravity traffic.
 */
const released = new Map<string, number>();
/** A move off a released seat happens on its next turn; nothing needs a release older than a day. */
const RELEASE_RETENTION_MS = 24 * 60 * 60_000;
/** Bounds the map: two pools' seats over a day fit far inside this. */
const MAX_RELEASES = 128;
const MAX_PROVIDER_ID_BYTES = 128;
let onReleaseRecorded: (() => void) | undefined;

export function setPoolSeatReleaseObserver(observer: (() => void) | undefined): void {
  onReleaseRecorded = observer;
}

export function recordPoolSeatRelease(providerId: string, at = Date.now()): void {
  // Re-inserting keeps the map in recency order, so the first key is always the oldest.
  released.delete(providerId);
  released.set(providerId, at);
  if (released.size > MAX_RELEASES) released.delete(released.keys().next().value!);
  onReleaseRecorded?.();
}

/** Export retained releases in recency order so restart recovery keeps usage-limit attribution. */
export function exportPoolSeatReleases(now = Date.now()): Array<{ readonly providerId: string; readonly at: number }> {
  const out: Array<{ providerId: string; at: number }> = [];
  for (const [providerId, at] of released) {
    if (!Number.isFinite(at) || at > now || now - at > RELEASE_RETENTION_MS) {
      if (now - at > RELEASE_RETENTION_MS) released.delete(providerId);
      continue;
    }
    out.push({ providerId, at });
  }
  return out;
}

/** Restore persisted seat releases without overwriting newer in-memory release timestamps. */
export function importPoolSeatReleases(entries: unknown, now = Date.now()): number {
  if (!Array.isArray(entries)) return 0;
  const merged = new Map<string, number>(released);
  let loaded = 0;
  for (const raw of entries) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as { providerId?: unknown; at?: unknown };
    if (typeof item.providerId !== "string" || item.providerId.length === 0 || item.providerId.length > MAX_PROVIDER_ID_BYTES) continue;
    if (typeof item.at !== "number" || !Number.isFinite(item.at) || item.at > now || now - item.at > RELEASE_RETENTION_MS) continue;
    const existing = merged.get(item.providerId);
    if (existing !== undefined && existing >= item.at) continue;
    merged.set(item.providerId, item.at);
    loaded += 1;
  }
  const ordered = Array.from(merged.entries()).sort((a, b) => a[1] - b[1]).slice(-MAX_RELEASES);
  released.clear();
  for (const [providerId, at] of ordered) released.set(providerId, at);
  return loaded;
}

/** When this provider id's seat was last released for a usage limit, if that is still on record. */
export function poolSeatReleaseAt(providerId: string, now = Date.now()): number | undefined {
  const at = released.get(providerId);
  if (at === undefined) return undefined;
  if (now - at > RELEASE_RETENTION_MS) {
    released.delete(providerId);
    return undefined;
  }
  return at;
}

/** Test seam: drop every record so one case cannot see another's release. */
export function clearPoolSeatReleases(): void {
  released.clear();
}
