/**
 * The worker's side of server startup for one config home: inspect the binding, bind a home that has none when the caller
 * allows it, resolve the trim a crashed process left, apply the held rows the previous process journaled, and sample the
 * storage and the ledger's tail. Everything bulk happens here, on the worker, under the lease authority the serving thread sent;
 * the serving thread keeps only the grant for activation (`runLedgerStartup` in `ledger-retention-run.ts`).
 */
import { statSync, statfsSync } from "node:fs";
import { MAX_LOG_SIZE } from "../server/request-log-filter";
import type { ArchiveRefusalReason } from "./archive-binding";
import { bindArchiveStore, inspectArchiveBinding, recoverArchiveBinding, type ArchiveBindingState, type BoundArchiveBinding } from "./archive-catalog";
import { homeIsLeased, type LeaseAuthority } from "./archive-lease";
import { workerLease } from "./archive-worker-lease";
import { applyHeldLedgerAppends } from "./ledger-append-apply";
import { resolvePendingTrim } from "./ledger-retention-resolve";
import type { RetentionRequest } from "./ledger-retention-protocol";
import type { ProvedLedgerResolution } from "./ledger-retention-run";
import { readRecentUsageEntriesWithOffsets, usageLogPath, type LocatedUsageEntry } from "./log";
import type { UsageLedgerDiskSample } from "./retention-contract";

export interface LedgerStorageSample {
  readonly currentBytes: number;
  readonly disk: UsageLedgerDiskSample;
  /** Present when the archive directory is on another filesystem than the live ledger. */
  readonly archiveDisk?: UsageLedgerDiskSample;
}

export type LedgerStartupOutcome =
  /** Nothing was written: no binding exists and none was made, with the reason when the storage cannot hold one. */
  | { readonly kind: "unbound"; readonly reason?: ArchiveRefusalReason }
  | {
    readonly kind: "bound"; readonly binding: BoundArchiveBinding; readonly resolution: ProvedLedgerResolution;
    /** The newest rows of the ledger as it stands after replay, each with its end offset. */
    readonly tail: readonly LocatedUsageEntry[]; readonly sample: LedgerStorageSample;
  }
  /** Not usable and preserved as found: no plain writer may stand in for it. */
  | { readonly kind: "refused"; readonly reason: string };

const refused = (reason: string): LedgerStartupOutcome => ({ kind: "refused", reason });

/** Reasons a bind gives before it has written anything: the ledger stays whole. */
const UNBOUND_REASONS: readonly ArchiveRefusalReason[] = ["unsupported-platform", "unqualified-storage", "archive-missing", "unsafe-path"];

function sampleDisk(path: string): UsageLedgerDiskSample {
  const sampledAt = new Date().toISOString();
  try {
    const stats = statfsSync(path);
    const available = Number(stats.bavail) * Number(stats.bsize);
    return Number.isSafeInteger(available) && available >= 0 ? { availableBytes: available, sampledAt } : { availableBytes: null, sampledAt, unknownReason: "invalid-statfs" };
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    return { availableBytes: null, sampledAt, unknownReason: typeof code === "string" ? code : "statfs-failed" };
  }
}

/** The ledger's size; a failed measurement is a refusal, never an empty ledger. */
function sampleStorage(binding: BoundArchiveBinding): LedgerStorageSample | undefined {
  let currentBytes = 0;
  try {
    currentBytes = Number(statSync(usageLogPath(binding.home), { bigint: true }).size);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "ENOENT") return undefined;
  }
  const sameVolume = statSync(binding.home).dev === statSync(binding.archiveDir).dev;
  return { currentBytes, disk: sampleDisk(binding.home), ...(sameVolume ? {} : { archiveDisk: sampleDisk(binding.archiveDir) }) };
}

/** The binding to continue with: found, finished from an interrupted creation, or created now when `allowBind` says so. */
function bindingFor(home: string, lease: LeaseAuthority, allowBind: boolean): ArchiveBindingState {
  const found = recoverArchiveBinding(home, lease);
  if (found.state === "creating" || (found.state === "unbound" && allowBind)) return bindArchiveStore(home, lease);
  return found;
}

export async function startupCommand(request: Extract<RetentionRequest, { type: "startup" }>): Promise<LedgerStartupOutcome> {
  const { ticket } = request;
  const lease = workerLease(ticket);
  if (!lease.held()) return refused("lease-not-held");
  if (!homeIsLeased(lease)) return refused("home-replaced");
  const state = bindingFor(ticket.home, lease, request.allowBind);
  if (state.state === "unbound") return { kind: "unbound" };
  if (state.state === "refused") {
    // A bind that stopped before it wrote the marker leaves the home as it was; any other refusal is a store to preserve.
    return UNBOUND_REASONS.includes(state.reason) && inspectArchiveBinding(ticket.home, "marker").state === "unbound"
      ? { kind: "unbound", reason: state.reason } : refused(state.reason);
  }
  if (state.state !== "bound") return refused("binding-invalid");
  const resolution = await resolvePendingTrim(state, lease);
  // The resolver's transaction found another connection on the catalog: the same passing condition as a busy open, so startup retries it.
  if (resolution.kind === "refused") return refused(resolution.refusal === "busy" ? "catalog-busy" : resolution.refusal);
  if (resolution.kind === "cutover-uncertain") return refused("cutover-uncertain");
  if (resolution.kind === "aborted" && resolution.defect) return refused("cleanup-failed");
  try {
    if (!homeIsLeased(lease)) return refused("home-replaced");
    const home = statSync(state.home, { bigint: true });
    if (home.ino.toString() !== state.identities.home.ino || home.birthtimeNs.toString() !== state.identities.home.birthNs) return refused("store-relocated");
    applyHeldLedgerAppends(state, resolution, lease, { path: state.home, identity: { dev: home.dev, ino: home.ino } });
  } catch (error) {
    return refused((error as { code?: unknown } | null)?.code === "EJOURNAL_BLOCKED" ? "journal-lost" : "replay-unavailable");
  }
  const sample = sampleStorage(state);
  if (!sample) return refused("storage-unsampled");
  return { kind: "bound", binding: state, resolution, tail: readRecentUsageEntriesWithOffsets(MAX_LOG_SIZE, state.home), sample };
}
