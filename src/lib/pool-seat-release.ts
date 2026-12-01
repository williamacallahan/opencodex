/**
 * Anthropic pool seats released for a usage limit, so a later account move can name its cause.
 *
 * The pool clears a seat's session affinity when it answers a shared-quota 429, and every
 * conversation bound to that seat then moves on its next turn. That move is the pool working as
 * designed, but the outcome line alone cannot tell it from a reauthentication or a manual change:
 * the first turn on the replacement seat reports `reuse_reason=credential_changed` either way.
 * Recording the release here lets the outcome emitter label only the moves a release caused.
 *
 * The provider id is what the outcome line's `provider_id` carries (`anthropic-p4d9928`), not the
 * bare account label.
 */
const released = new Map<string, number>();
/** A move off a released seat happens on its next turn; nothing needs a release older than a day. */
const RELEASE_RETENTION_MS = 24 * 60 * 60_000;
/** Bounds the map: two pools' seats over a day fit far inside this. */
const MAX_RELEASES = 128;

export function recordPoolSeatRelease(providerId: string, at = Date.now()): void {
  // Re-inserting keeps the map in recency order, so the first key is always the oldest.
  released.delete(providerId);
  released.set(providerId, at);
  if (released.size > MAX_RELEASES) released.delete(released.keys().next().value!);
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
