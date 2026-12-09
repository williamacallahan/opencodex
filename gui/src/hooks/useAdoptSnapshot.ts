import { useState } from "react";

/**
 * Mirror an external snapshot into this component's own mutable state without an effect.
 *
 * `adopt` runs during render, once each time `snapshot` changes identity (or `scope` changes),
 * so the state it sets is already current in the same committed render, and a handler's later
 * optimistic write is left alone until the next new snapshot. An `undefined` snapshot means
 * "nothing loaded yet" and is skipped.
 *
 * `adopt` may only call this component's own state setters. Anything else a snapshot should
 * trigger (storage writes, navigation, refs) belongs in an effect keyed on the same snapshot.
 */
export function useAdoptSnapshot<T>(
  snapshot: T | undefined,
  scope: unknown,
  adopt: (snapshot: T) => void,
): void {
  const [seen, setSeen] = useState<{ snapshot: T; scope: unknown } | null>(null);
  if (snapshot === undefined) return;
  if (seen !== null && seen.snapshot === snapshot && Object.is(seen.scope, scope)) return;
  setSeen({ snapshot, scope });
  adopt(snapshot);
}
