/**
 * What the archive catalog asks before it writes: is the spend-ledger lease the caller was handed still held,
 * and was it issued for this home.
 *
 * The lease lives in module state of the serving thread's JavaScript realm, so a worker thread cannot ask
 * it. A worker is given a ticket instead: the home and store it was issued for, the generation it runs under,
 * a boot nonce, and a shared cell the serving thread keeps at 1 for as long as it holds the lease and sets to
 * 0 when the lease starts to go. Both kinds of authority answer the same question; neither can be asked to say
 * yes after a release. The worker-side constructor is in `archive-worker-lease.ts`, which only the worker and
 * its tests import.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { assertSpendLedgerOwnerGeneration, currentSpendLedgerOwnerGeneration } from "../lib/spend-ledger-owner";

export interface LeaseAuthority {
  /** The canonical config home the authority was issued for; the catalog refuses a binding for another. */
  readonly home: string;
  readonly generation: number;
  held(): boolean;
}

/** What the serving thread sends a worker with each command. */
export interface WorkerLeaseTicket {
  readonly home: string;
  /** Absent for a resolution, which has to open a store it cannot assume is intact. */
  readonly storeId?: string;
  readonly generation: number;
  readonly bootNonce: string;
  readonly liveness: SharedArrayBuffer;
}

const HELD = 1;
const RELEASED = 0;

/** The spelling the lease module compares: the real path. */
export function canonicalHome(home: string): string {
  try {
    return realpathSync.native(resolve(home));
  } catch {
    return resolve(home);
  }
}

/** The lease module's answer, for the generation current when this is called. */
export function servingThreadLease(home: string): LeaseAuthority {
  const generation = currentSpendLedgerOwnerGeneration();
  const canonical = canonicalHome(home);
  return {
    home: canonical,
    generation,
    held() {
      try {
        assertSpendLedgerOwnerGeneration(generation, canonical);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** The serving thread's side of the cell: created held, stored 0 when the lease starts to go. */
export function createLivenessCell(): { readonly buffer: SharedArrayBuffer; release(): void } {
  const buffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const cell = new Int32Array(buffer);
  Atomics.store(cell, 0, HELD);
  return { buffer, release: () => { Atomics.store(cell, 0, RELEASED); } };
}

export const LIVENESS_HELD = HELD;
