/**
 * Pooled OAuth seats released for a usage limit, so a later account move can name its cause.
 *
 * When a seat hits a rate limit (HTTP 429) or a spent quota hold, affected conversations move on
 * their next turn. That move is the pool working as designed, but the outcome line alone cannot tell
 * it from a reauthentication or an unexpected change: the first turn on the replacement seat reports
 * `reuse_reason=credential_changed` either way. Recording the release here lets the outcome
 * emitter label only the moves a release caused (`account_move_cause=pool_usage_limit`).
 *
 * The key matches `provider_id` (`anthropic-p4d9928`) on Anthropic pools, and `account`
 * (`ob8d125`) on pooled Antigravity traffic.
 *
 * `transient` marks a release the pool made around failures rather than spent usage (a failure
 * streak failover), which the outcome emitter labels `pool_transient_detour`.
 */
export type PoolSeatReleaseReason = "usage_limit" | "transient";
const released = new Map<string, { at: number; reason: PoolSeatReleaseReason }>();
/** A move off a released seat happens on its next turn; nothing needs a release older than a day. */
const RELEASE_RETENTION_MS = 24 * 60 * 60_000;
/** Bounds the map: two pools' seats over a day fit far inside this. */
const MAX_RELEASES = 128;

export function recordPoolSeatRelease(providerId: string, at = Date.now(), reason: PoolSeatReleaseReason = "usage_limit"): void {
  // Re-inserting keeps the map in recency order, so the first key is always the oldest.
  released.delete(providerId);
  released.set(providerId, { at, reason });
  if (released.size > MAX_RELEASES) released.delete(released.keys().next().value!);
}

/** When this provider id's seat was last released for a usage limit, if that is still on record. */
export function poolSeatReleaseAt(providerId: string, now = Date.now()): number | undefined {
  return poolSeatRelease(providerId, now)?.at;
}

/** The seat's last release and why the pool made it, if that is still on record. */
export function poolSeatRelease(providerId: string, now = Date.now()): { at: number; reason: PoolSeatReleaseReason } | undefined {
  const release = released.get(providerId);
  if (release === undefined) return undefined;
  if (now - release.at > RELEASE_RETENTION_MS) {
    released.delete(providerId);
    return undefined;
  }
  return release;
}

/** Test seam: drop every record so one case cannot see another's release. */
export function clearPoolSeatReleases(): void {
  released.clear();
}
