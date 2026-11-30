/**
 * Startup replay of the held-row journal (`ledger-append-journal.ts`). Nothing in production calls
 * it yet: the enabling change resolves the home, replays, then activates the appender with the
 * same binding.
 */
import { fstatSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  currentSpendLedgerOwnerGeneration, mintSpendLedgerStorage, spendLedgerStorageHomeIdentity, spendLedgerStoragePath,
} from "../lib/spend-ledger-owner";
import type { BoundArchiveBinding } from "./archive-catalog";
import { fencedLedgerAppendsActive } from "./ledger-append";
import { closeLedgerFd, ledgerError, openVerifiedLedger } from "./ledger-append-io";
import { HeldLedgerJournal, clearReplayGrant, issueReplayGrant } from "./ledger-append-journal";
import type { LedgerResolutionOutcome } from "./ledger-retention-run";

const UNBOUNDED_SLICE = { rows: Number.POSITIVE_INFINITY, bytes: Number.POSITIVE_INFINITY };

/**
 * Apply the journals a previous process left, `.applying` then `.pending`, to the ledger
 * `resolution` proved live, and allow one bound activation for `binding`.
 *
 * It throws, touching no journal file, while an appender exists in this process (its descriptor may
 * hold an intake whose name replay would remove; the appender resumes through its fence instead).
 * Past that guard it withdraws any earlier activation grant, then throws for any resolution that is
 * not `finished`, `aborted` or `nothing-pending`: a refused or uncertain trim may still need the ledger as it is, and a direct
 * append would change what the next resolution compares. It then also throws, keeping every file,
 * for malformed records, a live proof that is missing for non-empty work (`nothing-pending` with no
 * live file allows only an empty journal) or names another file, and bytes that are not the
 * anchored prefix.
 */
export function replayHeldLedgerAppends(binding: BoundArchiveBinding, resolution: LedgerResolutionOutcome): void {
  if (fencedLedgerAppendsActive()) throw ledgerError("EJOURNAL_ACTIVE");
  // Only the most recent replay may authorize an activation: a refusal withdraws an earlier success.
  clearReplayGrant();
  if (resolution.kind !== "finished" && resolution.kind !== "aborted" && resolution.kind !== "nothing-pending") throw ledgerError("EJOURNAL_UNPROVEN");
  const live = resolution.kind === "finished" ? resolution.publication.live : resolution.live;
  const token = mintSpendLedgerStorage("usage.jsonl");
  const path = spendLedgerStoragePath(token);
  const home = { path: dirname(path), identity: spendLedgerStorageHomeIdentity(token) };
  const named = statSync(binding.home, { bigint: true });
  if (named.dev !== home.identity.dev || named.ino !== home.identity.ino) throw ledgerError("ELEDGER_IDENTITY");
  const journal = new HeldLedgerJournal(home, path, binding.storeId);
  if (journal.hasRows()) {
    if (!live) throw ledgerError("EJOURNAL_UNPROVEN");
    const handle = openVerifiedLedger(path, home, false, () => {});
    try {
      const stat = fstatSync(handle.fd, { bigint: true });
      if (stat.ino.toString() !== live.ino || stat.birthtimeNs.toString() !== live.birthNs) throw ledgerError("EJOURNAL_UNPROVEN");
      while (journal.drainSlice(handle, UNBOUNDED_SLICE) !== "done") { /* one batch per call: the applying batch first, then the intake */ }
    } finally {
      closeLedgerFd(handle.fd);
    }
  }
  issueReplayGrant(binding, currentSpendLedgerOwnerGeneration());
}
