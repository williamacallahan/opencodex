/**
 * Resolving a trim a process left unfinished, for a fresh process that holds the spend lease.
 *
 * Each phase follows the crash table in `structure/usage-archive.md`. The live path and the catalog are
 * compared by identity, length and hash; whatever is not provably this operation's work is reported
 * `cutover-uncertain` and nothing is changed, so a restored suffix, a third file or a swapped inode
 * can never be mistaken for a finished or an abortable cutover. This runs on the trim worker: the
 * serving thread asks for it through `runLedgerTrimResolution` and never hashes a ledger file.
 */
import { fstatSync } from "node:fs";
import { identityOf, resolveStoreSegmentPath, syncDirectory } from "./archive-binding";
import { hashAndMeasureGunzipFd, isCompressedArchivePath } from "./archive-gzip";
import { ArchiveCatalogError, openArchiveCatalog, type ArchiveCatalog, type BoundArchiveBinding } from "./archive-catalog";
import { ArchiveTrimError, type LiveIdentity, type LiveState, type PendingTrim, type PublishedCutover } from "./archive-catalog-trim";
import type { LeaseAuthority } from "./archive-lease";
import { OwnedFd, hashRange, openReadOnly } from "./ledger-retention-files";
import {
  abortAndClean, cleanAborted, lstatOrUndefined, livePathOf, observeLive, onHomeMount, sameLiveIdentity, successorPathOf,
  type AbortOutcome, type CleanupContext,
} from "./ledger-retention-objects";

export type ResolveOutcome =
  /** `live` is the identity the ledger path was proved to name, when a trim ever ran; appends may resume on it. */
  | { readonly kind: "nothing-pending"; readonly epoch: number; readonly live: LiveIdentity | null; readonly trimmedPrefixBytes: number }
  /** The operation was aborted before any cutover; `cleanup` says whether its objects are all gone. */
  | {
    readonly kind: "aborted"; readonly cleanup: "confirmed" | "outstanding"; readonly live: LiveIdentity;
    /** The committed epoch and cumulative cut, which an abort leaves as they were: a restart installs them like `nothing-pending`. */
    readonly epoch: number; readonly trimmedPrefixBytes: number;
    /** A cleanup exception that was not an expected I/O failure; the caller raises it after settling the appender. */
    readonly defect?: { readonly name: string; readonly message: string; readonly stack?: string };
  }
  | { readonly kind: "finished"; readonly publication: PublishedCutover }
  | { readonly kind: "cutover-uncertain"; readonly detail: string }
  | { readonly kind: "refused"; readonly refusal: string };

const cleanupOf = (outcome: AbortOutcome, live: LiveIdentity, { epoch, trimmedPrefixBytes }: LiveState): ResolveOutcome =>
  outcome.kind === "abort-refused" ? { kind: "refused", refusal: outcome.refusal }
    : {
      kind: "aborted", cleanup: outcome.kind === "cleaned" ? "confirmed" : "outstanding", live, epoch, trimmedPrefixBytes,
      ...(outcome.kind === "cleanup-outstanding" && outcome.defect ? { defect: outcome.defect } : {}),
    };

/** The ledger path must name `expected` (a regular single-link file) before any result that lets appends resume; growth is fine. */
function livePathNames(binding: BoundArchiveBinding, expected: LiveIdentity): boolean {
  const observed = observeLive(binding);
  return observed !== undefined && sameLiveIdentity(observed.identity, expected);
}

const notTheLedger = (): ResolveOutcome => ({ kind: "cutover-uncertain", detail: "the ledger path does not name the file this operation expects" });

/**
 * No trim ever ran: the ledger path itself decides what appends may resume on. A literal regular single-link file on the
 * home's mount is the one recorded at the first bind (a ledger that was empty or absent then, and created since, is proved by
 * its present identity); one at a path that was recorded and is now another file or gone is never replaced by creating anew.
 */
function proveEpochZeroLive(catalog: ArchiveCatalog, binding: BoundArchiveBinding): ResolveOutcome {
  const { epoch, trimmedPrefixBytes } = catalog.liveState();
  const named = lstatOrUndefined(livePathOf(binding));
  const recorded = binding.identities.live;
  if (!named) return recorded ? notTheLedger() : { kind: "nothing-pending", epoch, live: null, trimmedPrefixBytes };
  const observed = observeLive(binding);
  if (!observed || !onHomeMount(binding, named) || (recorded && (observed.identity.ino !== recorded.ino || observed.identity.birthNs !== recorded.birthNs))) return notTheLedger();
  return { kind: "nothing-pending", epoch, live: observed.identity, trimmedPrefixBytes };
}

interface Hashed { readonly ino: string; readonly birthNs: string; readonly bytes: number; readonly revision: string }

/** The regular single-link file at `path` as recorded, hashed over its recorded uncompressed length; its identity and revision as hashed, or undefined. */
async function hashedFile(path: string, recorded: { ino: string; birthNs: string } | null, bytes: number, sha256: string, lease: LeaseAuthority): Promise<Hashed | undefined> {
  if (!recorded) return undefined;
  let file: OwnedFd;
  try {
    file = new OwnedFd(openReadOnly(path));
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(file.fd, { bigint: true });
    const actual = identityOf(stat);
    if (!stat.isFile() || stat.nlink !== 1n || actual.ino !== recorded.ino || actual.birthNs !== recorded.birthNs) return undefined;
    const check = (): void => { if (!lease.held()) throw new Error("the lease was released while hashing"); };
    const size = Number(stat.size);
    if (isCompressedArchivePath(path)) {
      let decompressed: { bytes: number; sha256: string };
      try {
        decompressed = await hashAndMeasureGunzipFd(file.fd, size, { shouldContinue: check });
      } catch (error) {
        if (!lease.held()) throw error;
        return undefined;
      }
      if (decompressed.bytes !== bytes || decompressed.sha256 !== sha256) return undefined;
      return { ...actual, bytes: size, revision: `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` };
    }
    if (size !== bytes) return undefined;
    const digest = await hashRange(file.fd, 0, bytes, check);
    return digest === sha256 ? { ...actual, bytes, revision: `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` } : undefined;
  } finally {
    file.close();
  }
}

/** Whether `path` still names the file that was hashed. */
function unchanged(path: string, hashed: Hashed): boolean {
  const stat = lstatOrUndefined(path);
  return stat !== undefined && stat.isFile() && stat.nlink === 1n && stat.ino.toString() === hashed.ino
    && stat.birthtimeNs.toString() === hashed.birthNs && `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` === hashed.revision;
}

async function resolveCutoverReady(
  catalog: ArchiveCatalog, binding: BoundArchiveBinding, operation: PendingTrim, cleanup: CleanupContext,
): Promise<ResolveOutcome> {
  const { ready } = operation;
  if (!ready) return { kind: "cutover-uncertain", detail: "the cutover record is missing" };
  const observed = observeLive(binding);
  if (!observed) return { kind: "cutover-uncertain", detail: "nothing regular with one link is at the ledger path" };
  if (sameLiveIdentity(observed.identity, ready.source.identity)) {
    if (observed.bytes !== ready.source.finalBytes || observed.revision !== ready.source.revision) {
      return { kind: "cutover-uncertain", detail: "the ledger is the recorded source but it changed after the cutover was recorded" };
    }
    return cleanupOf(abortAndClean(catalog, binding, operation.opId, "cutover never happened; the ledger is the recorded source", cleanup, observed), observed.identity, catalog.liveState());
  }
  if (!sameLiveIdentity(observed.identity, ready.successor.identity) || observed.bytes !== ready.successor.bytes) {
    return { kind: "cutover-uncertain", detail: "the ledger path names neither the recorded source nor the recorded successor" };
  }
  // A rename that happened leaves no entry under the staging name.
  if (lstatOrUndefined(successorPathOf(binding, operation.successorObjectId))) {
    return { kind: "cutover-uncertain", detail: "the ledger path names the successor but its staging name still exists" };
  }
  const { lease } = cleanup;
  const successor = await hashedFile(livePathOf(binding), ready.successor.identity, ready.successor.bytes, ready.successor.sha256, lease);
  const prefixPath = resolveStoreSegmentPath(binding.storeDir, operation.prefixObjectId);
  const prefix = await hashedFile(prefixPath, operation.prefixObject, ready.prefix.bytes, ready.prefix.sha256, lease);
  if (!successor || !prefix) return { kind: "cutover-uncertain", detail: "the successor or the prefix does not match its recorded identity, length and hash" };
  // The revision recorded at the hash is what the published segment is later opened against.
  if (prefix.revision !== ready.prefixRevision) return { kind: "cutover-uncertain", detail: "the prefix was modified after the cutover was recorded" };
  // What was hashed must still be what the two paths name, right before the decision.
  const again = observeLive(binding);
  if (!unchanged(livePathOf(binding), successor) || !unchanged(prefixPath, prefix) || !again || !sameLiveIdentity(again.identity, observed.identity)
    || lstatOrUndefined(successorPathOf(binding, operation.successorObjectId))) {
    return { kind: "cutover-uncertain", detail: "a file changed while it was being verified" };
  }
  syncDirectory(binding.home);
  return { kind: "finished", publication: catalog.finishTrim(operation.opId, ready.successor.identity) };
}

/**
 * Bring an unfinished or unconfirmed trim to rest. `lease` is the authority of the process holding the
 * spend lease (a worker passes its own); the catalog is opened and closed here.
 */
export async function resolvePendingTrim(binding: BoundArchiveBinding, lease: LeaseAuthority): Promise<ResolveOutcome> {
  if (binding.home !== lease.home) return { kind: "refused", refusal: "not-owner" };
  let catalog: ArchiveCatalog;
  try {
    catalog = openArchiveCatalog(binding, "owner", lease);
  } catch (error) {
    if (error instanceof ArchiveCatalogError) return { kind: "refused", refusal: error.reason };
    throw error;
  }
  const cleanup: CleanupContext = { lease };
  try {
    const last = catalog.lastTrim();
    if (!last) return proveEpochZeroLive(catalog, binding);
    if (last.phase === "PUBLISHED") {
      const { epoch, identity, trimmedPrefixBytes } = catalog.liveState();
      return identity && livePathNames(binding, identity) ? { kind: "nothing-pending", epoch, live: identity, trimmedPrefixBytes } : notTheLedger();
    }
    if (last.phase === "CUTOVER_READY") return await resolveCutoverReady(catalog, binding, last, cleanup);
    // Before the cutover the ledger may have grown (appends were allowed) but must still be the planned file.
    const source = last.plan.source;
    if (!livePathNames(binding, source)) return notTheLedger();
    if (last.phase === "ABORTED") {
      if (last.cleanupConfirmed) {
        const { epoch, trimmedPrefixBytes } = catalog.liveState();
        return { kind: "nothing-pending", epoch, live: source, trimmedPrefixBytes };
      }
      return cleanupOf(cleanAborted(catalog, binding, last.opId, cleanup), source, catalog.liveState());
    }
    return cleanupOf(abortAndClean(catalog, binding, last.opId, `a restart found the operation in ${last.phase}`, cleanup), source, catalog.liveState());
  } catch (error) {
    if (error instanceof ArchiveTrimError) return { kind: "refused", refusal: error.kind };
    throw error;
  } finally {
    catalog.close();
  }
}
