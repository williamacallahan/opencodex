/**
 * Applying the held-row journals a previous process left, to the ledger a resolution proved live. It owns the
 * disk work (bounded journal reads, parsing, the byte-prefix comparison and the writes) and knows nothing of the
 * serving thread's appender, so the startup worker runs it under its own lease authority and the in-process
 * `replayHeldLedgerAppends` runs it under the serving thread's.
 */
import { fstatSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type { BoundArchiveBinding } from "./archive-catalog";
import type { LeaseAuthority } from "./archive-lease";
import { closeLedgerFd, ledgerError, openVerifiedLedger, verifyHome, type LedgerHome } from "./ledger-append-io";
import { HeldLedgerJournal } from "./ledger-append-journal";
import type { ProvedLedgerResolution } from "./ledger-retention-run";

const UNBOUNDED_SLICE = { rows: Number.POSITIVE_INFINITY, bytes: Number.POSITIVE_INFINITY };

/** The marker a confirmed journal loss leaves: replay refuses while it exists, whatever the journal names hold. */
export const heldJournalBlockedName = (storeId: string): string => `usage-replay-${storeId}.blocked`;

/**
 * Apply `.applying` then `.pending` to the ledger `resolution` proved live (`nothing-pending` with no live file allows only
 * an empty journal). Throws, keeping every file, when a refusal marker exists, the lease or the home is not the one leased,
 * a record is malformed or over the limit, the live proof is missing or names another file, or the bytes at the anchor
 * are not a prefix of the batch.
 */
export function applyHeldLedgerAppends(binding: BoundArchiveBinding, resolution: ProvedLedgerResolution, lease: LeaseAuthority, leasedHome: LedgerHome): void {
  if (leasedHome.path !== binding.home || lease.home !== binding.home || !lease.held()) throw ledgerError("SPEND_LEDGER_OWNER_NOT_HELD");
  verifyHome(leasedHome);
  try {
    lstatSync(join(binding.home, heldJournalBlockedName(binding.storeId)));
    throw ledgerError("EJOURNAL_BLOCKED");
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "ENOENT") throw error;
  }
  const live = resolution.kind === "finished" ? resolution.publication.live : resolution.live;
  const path = join(binding.home, "usage.jsonl");
  const journal = new HeldLedgerJournal(leasedHome, path, binding.storeId, { leaseHeld: () => lease.held() });
  if (!journal.hasRows()) return;
  if (!live) throw ledgerError("EJOURNAL_UNPROVEN");
  const handle = openVerifiedLedger(path, leasedHome, false, () => {});
  try {
    const stat = fstatSync(handle.fd, { bigint: true });
    if (stat.ino.toString() !== live.ino || stat.birthtimeNs.toString() !== live.birthNs) throw ledgerError("EJOURNAL_UNPROVEN");
    do {
      if (!lease.held()) throw ledgerError("SPEND_LEDGER_OWNER_NOT_HELD");
    } while (journal.drainSlice(handle, UNBOUNDED_SLICE) !== "done");
  } finally {
    closeLedgerFd(handle.fd);
  }
}
