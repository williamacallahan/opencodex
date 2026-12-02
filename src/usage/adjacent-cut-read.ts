import { statSync } from "node:fs";
import type { LedgerPublication } from "./ledger-publication";
import { USAGE_LEDGER_BOUNDARY_DIGEST_BYTES } from "./ledger-scanner";
import { usageLogIdentityKey, type UsageLogRevision } from "./log";
import { usageIdentityEpoch, type ObservedUsageRevision } from "./revision-observation";

// Match the numeric stat used by usage revisions without first rounding a nanosecond epoch to a double.
function birthMs(ns: bigint): number {
  return Number(ns / 1_000_000_000n) * 1000 + Number(ns % 1_000_000_000n) / 1e6;
}

export function revisionBirthNs(revision: UsageLogRevision | null): string | undefined {
  if (!revision) return undefined;
  try {
    const stat = statSync(revision.path, { bigint: true, throwIfNoEntry: false });
    return stat?.isFile() && String(stat.dev) === revision.dev && String(stat.ino) === revision.ino
      && birthMs(stat.birthtimeNs) === revision.birthtimeMs ? String(stat.birthtimeNs) : undefined;
  } catch (error) {
    // An unsuccessful optional stat disables carry; it is not a failure of the ledger read itself.
    if (error instanceof Error && "syscall" in error && error.syscall === "stat") return undefined;
    throw error;
  }
}

/**
 * The archived byte count when the filter index's published generation can be carried onto the live file by moving
 * its rows down by that count: the index describes this cut's predecessor, it ends inside the file that was cut, and
 * at least the 64 KiB its boundary digest covers survives the cut, so the successor can verify that digest at the
 * moved offset, and every row it counted invalid or oversized was archived (an unknown position never qualifies), so
 * the kept rows add none to those counts. Undefined means rebuild.
 */
export function filterIndexCutProof(
  publication: LedgerPublication | undefined,
  live: UsageLogRevision,
  indexed: { revision: UsageLogRevision | null; indexedOffset: number; anomalyThrough: number | null | undefined },
): number | undefined {
  const cut = publication?.adjacentCut;
  if (!cut || !indexed.revision || indexed.anomalyThrough === undefined) return undefined;
  const cutSourceBytes = cut.archivedBytes + cut.successorBytes;
  if (!Number.isSafeInteger(cutSourceBytes) || indexed.revision.size > cutSourceBytes
    || (indexed.anomalyThrough !== null && indexed.anomalyThrough >= cut.archivedBytes)
    || indexed.indexedOffset - cut.archivedBytes < USAGE_LEDGER_BOUNDARY_DIGEST_BYTES
    || usageLogIdentityKey(indexed.revision) !== cutPredecessorKey(publication, live)) return undefined;
  return cut.archivedBytes;
}

/**
 * Whether an answer built from the file `held` describes is the direct predecessor of the live file: the publication
 * advanced by exactly one adjacent cut, the answer was built from the file that cut replaced, fits inside it and
 * predates no destructive change seen on it. Such an answer may be served dated until its rebuild publishes.
 */
export function carriedAcrossAdjacentCut(
  publication: LedgerPublication | undefined,
  live: UsageLogRevision | null,
  held: { publication?: LedgerPublication | undefined; birthNs?: string | undefined; observed: ObservedUsageRevision },
): boolean {
  const cut = publication?.adjacentCut;
  return publication !== undefined && cut !== undefined && held.publication !== publication
    && held.birthNs === cut.predecessor.birthNs
    && publication.epoch === (held.publication?.epoch ?? 0) + 1
    && held.observed.identityKey === cutPredecessorKey(publication, live)
    && held.observed.size <= cut.archivedBytes + cut.successorBytes
    && held.observed.epoch === usageIdentityEpoch(held.observed.identityKey);
}

/** The rename stays on one device at one path. Neither is persisted in the catalog identity. */
export function cutPredecessorKey(publication: LedgerPublication, revision: UsageLogRevision | null): string | undefined {
  const cut = publication.adjacentCut;
  if (!cut || !revision || revision.size < cut.successorBytes || revision.ino !== publication.live.ino
    || revisionBirthNs(revision) !== publication.live.birthNs) return undefined;
  return usageLogIdentityKey({ ...revision, ino: cut.predecessor.ino, birthtimeMs: birthMs(BigInt(cut.predecessor.birthNs)) });
}
