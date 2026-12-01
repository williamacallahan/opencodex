/** Messages between the serving thread and the ledger trim worker. One trim, one worker, one command at a time. */
import type { LiveIdentity } from "./archive-catalog-trim";
import type { WorkerLeaseTicket } from "./archive-lease";
import type { CatalogTotalsOutcome } from "./ledger-retention-catalog-totals";
import type { UserCostSnapshot } from "./user-cost-overlays";
import type { FinalizeOutcome, TrimDeferral } from "./ledger-retention-engine";
import type { ArchiveExpiryOutcome } from "./ledger-retention-expiry";
import type { ResolveOutcome } from "./ledger-retention-resolve";
import type { LedgerStartupOutcome } from "./ledger-retention-startup";

export type RetentionRequest =
  | { readonly type: "prepare"; readonly ticket: WorkerLeaseTicket; readonly maxBytes: number; readonly maxPrefixBytes?: number; readonly attemptMs: number }
  /** Resolve an operation a crashed process left behind; the worker hashes, the serving thread does not. */
  | { readonly type: "resolve"; readonly ticket: WorkerLeaseTicket }
  /** `detachedFd` is the descriptor the append fence detached; the worker borrows it and the coordinator closes it. */
  | { readonly type: "finalize"; readonly detachedFd: number | undefined }
  | { readonly type: "abandon" }
  /** Scan one published segment and attach its totals object; the worker does every read, hash and write, pricing rows with the serving process's `pricing`. */
  | { readonly type: "build-totals"; readonly ticket: WorkerLeaseTicket; readonly segmentId: string; readonly pricing: UserCostSnapshot }
  /** Server startup: bind when `allowBind`, resolve, apply the held rows, sample the storage and the ledger's tail. */
  | { readonly type: "startup"; readonly ticket: WorkerLeaseTicket; readonly allowBind: boolean }
  /** Finish the recorded deletion, then retire and remove up to the pass limit of segments whose expiry key is before `nowMs`, the coordinator's own cutoff. */
  | { readonly type: "expire-archive"; readonly ticket: WorkerLeaseTicket; readonly nowMs: number;
    /** A liveness cell of the pass's own: released, it stops further retirements (not the completion of a recorded deletion) without ending the lease. */
    readonly permission?: SharedArrayBuffer;
  };

export type RetentionReply =
  | { readonly type: "unchanged"; readonly bytes: number }
  | { readonly type: "deferred"; readonly deferral: TrimDeferral }
  | { readonly type: "prepared"; readonly opId: string; readonly source: LiveIdentity }
  | { readonly type: "finalized"; readonly outcome: FinalizeOutcome }
  | { readonly type: "resolved"; readonly outcome: ResolveOutcome }
  | { readonly type: "totals-built"; readonly outcome: CatalogTotalsOutcome }
  | { readonly type: "startup-complete"; readonly outcome: LedgerStartupOutcome }
  | { readonly type: "archive-expired"; readonly outcome: ArchiveExpiryOutcome }
  | { readonly type: "error"; readonly name: string; readonly message: string };
