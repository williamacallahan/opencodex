/**
 * Startup replay of the held-row journal (`ledger-append-journal.ts`). Nothing in production calls
 * it yet: the enabling change resolves the home, replays, then activates the appender with the
 * same binding.
 */
import { statSync } from "node:fs";
import { dirname } from "node:path";
import {
  currentSpendLedgerOwnerGeneration, mintSpendLedgerStorage, spendLedgerStorageHomeIdentity, spendLedgerStoragePath,
} from "../lib/spend-ledger-owner";
import type { BoundArchiveBinding } from "./archive-catalog";
import { servingThreadLease } from "./archive-lease";
import { fencedLedgerAppendsActive } from "./ledger-append";
import { applyHeldLedgerAppends } from "./ledger-append-apply";
import { ledgerError } from "./ledger-append-io";
import { clearReplayGrant, issueReplayGrant, ledgerOperationRunning } from "./ledger-replay-grant";
import type { LedgerResolutionOutcome } from "./ledger-retention-run";

/**
 * Apply the journals a previous process left (`applyHeldLedgerAppends`, under the serving thread's lease) to the ledger
 * `resolution` proved live, and allow one bound activation for `binding`.
 *
 * It throws, touching no journal file, while an appender exists in this process (its descriptor may
 * hold an intake whose name replay would remove; the appender resumes through its fence instead).
 * Past that guard it withdraws any earlier activation grant, then throws for any resolution that is
 * not `finished`, `aborted` or `nothing-pending`: a refused or uncertain trim may still need the ledger as it is, and a direct
 * append would change what the next resolution compares.
 */
export function replayHeldLedgerAppends(binding: BoundArchiveBinding, resolution: LedgerResolutionOutcome): void {
  if (fencedLedgerAppendsActive()) throw ledgerError("EJOURNAL_ACTIVE");
  // A startup worker may be applying the same journal: a replay beside it could write a row it is about to write.
  if (ledgerOperationRunning()) throw ledgerError("EJOURNAL_BUSY");
  // Only the most recent replay may authorize an activation: a refusal withdraws an earlier success.
  clearReplayGrant();
  if (resolution.kind !== "finished" && resolution.kind !== "aborted" && resolution.kind !== "nothing-pending") throw ledgerError("EJOURNAL_UNPROVEN");
  const token = mintSpendLedgerStorage("usage.jsonl");
  const home = { path: dirname(spendLedgerStoragePath(token)), identity: spendLedgerStorageHomeIdentity(token) };
  const named = statSync(binding.home, { bigint: true });
  if (named.dev !== home.identity.dev || named.ino !== home.identity.ino) throw ledgerError("ELEDGER_IDENTITY");
  applyHeldLedgerAppends(binding, resolution, servingThreadLease(binding.home), home);
  issueReplayGrant(binding, currentSpendLedgerOwnerGeneration(), resolution.kind === "finished" ? resolution.publication.live : resolution.live);
}
