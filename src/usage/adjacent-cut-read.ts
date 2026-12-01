import { statSync } from "node:fs";
import type { LedgerPublication } from "./ledger-publication";
import { usageLogIdentityKey, type UsageLogRevision } from "./log";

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

/** The rename stays on one device at one path. Neither is persisted in the catalog identity. */
export function cutPredecessorKey(publication: LedgerPublication, revision: UsageLogRevision | null): string | undefined {
  const cut = publication.adjacentCut;
  if (!cut || !revision || revision.size < cut.successorBytes || revision.ino !== publication.live.ino
    || revisionBirthNs(revision) !== publication.live.birthNs) return undefined;
  return usageLogIdentityKey({ ...revision, ino: cut.predecessor.ino, birthtimeMs: birthMs(BigInt(cut.predecessor.birthNs)) });
}
