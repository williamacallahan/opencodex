/** Messages between the serving thread and the ledger trim worker. One trim, one worker, one command at a time. */
import type { LiveIdentity } from "./archive-catalog-trim";
import type { WorkerLeaseTicket } from "./archive-lease";
import type { FinalizeOutcome, TrimDeferral } from "./ledger-retention-engine";
import type { ResolveOutcome } from "./ledger-retention-resolve";

export type RetentionRequest =
  | { readonly type: "prepare"; readonly ticket: WorkerLeaseTicket; readonly maxBytes: number; readonly attemptMs: number }
  /** Resolve an operation a crashed process left behind; the worker hashes, the serving thread does not. */
  | { readonly type: "resolve"; readonly ticket: WorkerLeaseTicket }
  /** `detachedFd` is the descriptor the append fence detached; the worker borrows it and the coordinator closes it. */
  | { readonly type: "finalize"; readonly detachedFd: number | undefined }
  | { readonly type: "abandon" };

export type RetentionReply =
  | { readonly type: "unchanged"; readonly bytes: number }
  | { readonly type: "deferred"; readonly deferral: TrimDeferral }
  | { readonly type: "prepared"; readonly opId: string; readonly source: LiveIdentity }
  | { readonly type: "finalized"; readonly outcome: FinalizeOutcome }
  | { readonly type: "resolved"; readonly outcome: ResolveOutcome }
  | { readonly type: "error"; readonly name: string; readonly message: string };
