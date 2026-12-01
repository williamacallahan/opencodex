/**
 * When an appender that has to queue appends has taken in so much that the rows still to come would not fit: either refusal mark of the
 * journal (`PRESSURE_ROWS`, `PRESSURE_BYTES`; the cap above them is reserved for turns already admitted), held until the journal has
 * drained below half of the mark or nothing is queueing any more. An ordinary trim's freeze lasts too short a
 * time to fill it; a stuck trim, an unknown cut or a failed drain does, and turns then wait with the usual retryable 503 instead of
 * their rows being dropped by a full journal. Import-light on purpose: the admission slot reads it on every turn.
 */
import { PRESSURE_BYTES, PRESSURE_ROWS } from "./ledger-append-journal-file";

/** One queueing episode at a time: a latch set during one freeze never carries into the next. */
let latch = { episode: -1, high: false };

/**
 * `episode` is the appender's freeze sequence number; `queueing` is true while appends still have to queue (frozen, or open with a held
 * batch not yet fully applied, because the journal frees its capacity only when the whole applied batch is unlinked).
 */
export function appendPressure(episode: number, queueing: boolean, held: { readonly rows: number; readonly bytes: number }): boolean {
  if (latch.episode !== episode) latch = { episode, high: false };
  const filled = Math.max(held.rows / PRESSURE_ROWS, held.bytes / PRESSURE_BYTES);
  if (!queueing || filled < 0.5) latch.high = false;
  else if (filled >= 1) latch.high = true;
  return latch.high;
}
