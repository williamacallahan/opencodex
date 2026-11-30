/**
 * The disk copy of the rows a bound home's fenced appender holds while it cannot write.
 *
 * A row that waits in process memory is lost to a process kill, which the plain append never
 * loses once its call returned (a synchronous write, no fsync). Each held row is therefore written
 * here before the call returns, and applied to the ledger the trim resolution proved live: by the
 * appender after a resume, or by a replay at startup.
 *
 * Two files in the leased home, `usage-replay-<storeId>.pending` (rows arriving) and
 * `usage-replay-<storeId>.applying` (the batch being applied; arrivals queue behind it). Both are
 * UTF-8: the header `OCX-HOLD-1 <storeId>`, then `R <row JSON>` records each ending in LF. Only
 * `.applying` ends with an anchor record `T <inode> <birthNs> <EOF>` (decimal): the destination
 * file and its size when the batch was sealed, written BEFORE a batch byte reaches the ledger.
 *
 * Replay never looks for the batch in the ledger's tail, because two rows can be byte-identical
 * and a suffix match would call one occurrence two. The anchor says which bytes of which file
 * belong to the batch, so what must already be there is a prefix of the batch at exactly that offset.
 *
 * A name that is missing (ENOENT) or now another object (different device, inode or birth time) is a
 * confirmed loss: it latches at once, writes `usage-replay-<storeId>.blocked` (a startup replay then
 * refuses) and nothing recreates the file. A name that proves neither (another link to the same inode, a
 * refused or failed lookup) keeps the rows and both names and is tried again by the next resume.
 *
 * The names are verified at every use: a retained descriptor must still be the single-link regular
 * file its name refers to before it is written, and the sealed batch's identity is rechecked before
 * each slice and before the unlink. The rename that seals the intake follows an absence check and
 * could replace a name another process created in between; the home is a private directory under
 * this process's own lease, so no mechanism guards that.
 */
import { closeSync, fstatSync, ftruncateSync, lstatSync, openSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  closeLedgerFd, ledgerError, settleLedgerTail, verifyHome, writeAll,
  type LedgerHandle, type LedgerHome,
} from "./ledger-append-io";
import {
  APPEND_FLAGS, CREATE_EXCLUSIVE_FLAGS, HELD_BYTE_LIMIT, HELD_ROW_LIMIT, JOURNAL_HEADER, STORE_ID, journalNameError, journalNameState, observeJournalName, parseJournal, writeBlockedMarker,
  readJournalFile, readJournalFileAsync, sameBytesAt, sameBytesAtAsync, sameJournalIdentity, verifyPrivateFile,
  type Anchor, type JournalFile, type JournalIdentity,
} from "./ledger-append-journal-file";

export type HeldLedgerJournalCheckpoint = "sealed" | "anchored" | "row-writing" | "row-written" | "unlinked";
let checkpoint: ((point: HeldLedgerJournalCheckpoint) => void) | null = null;

/** Test seam: the crash tests kill the process at a named step. Pass null to remove it. */
export function setHeldLedgerJournalCheckpointForTests(hook: ((point: HeldLedgerJournalCheckpoint) => void) | null): void {
  checkpoint = hook;
}

interface Batch {
  readonly rows: Buffer;
  /** Cumulative end offset of each row within `rows`. */
  readonly ends: readonly number[];
  readonly validLength: number;
  /** The file the batch was read from; the name must still be it before each slice and the unlink. */
  readonly identity: JournalIdentity;
  anchor: Anchor | null;
  /** Bytes of the batch known to be in the ledger. */
  cursor: number;
  /** Index of the row holding the byte at `cursor`. */
  next: number;
  verified: boolean;
}

/** `applied`: a batch was applied and removed; `partial`: the slice budget ended; `done`: nothing is left. */
export type JournalSliceResult = "applied" | "partial" | "done";

/** What the owner lends the journal: whether the lease is still held, and where a confirmed loss is reported. */
export interface HeldLedgerJournalOptions {
  readonly leaseHeld?: () => boolean;
  /** Once, at the first confirmed loss; `recorded` is whether the refusal marker is on disk. */
  readonly onLoss?: (recorded: boolean) => void;
}

type LoadResult = "none" | "empty" | "loaded";

export class HeldLedgerJournal {
  private readonly pendingPath: string;
  private readonly applyingPath: string;
  private readonly blockedPath: string;
  private intakeFd: number | null = null;
  private intakeIdentity: JournalIdentity | null = null;
  private intakeValid = 0;
  private intakeDirty = false;
  private applyingPresent = false;
  private batch: Batch | null = null;
  private outstandingRows = 0;
  private outstandingBytes = 0;
  /**
   * The identity of the sealed `.applying` file, held from the moment it is sealed (or first read) until
   * its unlink succeeds, independently of the parsed batch: while it is held, a missing or different
   * `.applying` is refused on every retry and never read as a new batch.
   */
  private expectedApplying: JournalIdentity | null = null;
  /** A name was confirmed missing or replaced: the rows behind it are no longer durable, and nothing recreates them. */
  private lostIntake = false;
  private lostBatch = false;
  /** The error code every later call raises once a loss is confirmed. */
  private lostCode: string | null = null;
  private blockedState: "recorded" | "unrecorded" | null = null;
  private intakeRows = 0;
  private batchRows = 0;
  private batchLanded = 0;
  /** The batch `batchLanded` counts rows of: a reload of the same file keeps that progress, a settled or new batch starts at zero. */
  private landedIdentity: JournalIdentity | null = null;

  constructor(
    private readonly home: LedgerHome, ledgerPath: string, private readonly storeId: string, private readonly options: HeldLedgerJournalOptions = {},
  ) {
    if (!STORE_ID.test(storeId) || ledgerPath !== join(home.path, "usage.jsonl")) throw ledgerError("EJOURNAL_STORE");
    this.pendingPath = join(home.path, `usage-replay-${storeId}.pending`);
    this.applyingPath = join(home.path, `usage-replay-${storeId}.applying`);
    this.blockedPath = join(home.path, `usage-replay-${storeId}.blocked`);
  }

  /** True while a journal file may exist; direct writes stay refused until it is false. */
  get pending(): boolean {
    return this.intakeFd !== null || this.applyingPresent;
  }

  /** True once a journal name was confirmed missing or replaced. */
  get lost(): boolean {
    return this.lostIntake || this.lostBatch;
  }

  /** Whether the refusal marker of a confirmed loss is on disk; null while nothing was lost. */
  get blocked(): "recorded" | "unrecorded" | null {
    return this.blockedState;
  }

  /**
   * Rows accepted and no longer durable because their journal name was confirmed lost: the intake's rows, and the sealed
   * batch's rows not yet in the ledger, less the one row (`alreadyCountedBatchRow`, its index in the batch, or -1) whose failed
   * write was already counted, so it is not counted twice.
   */
  lostRows(alreadyCountedBatchRow: number): number {
    const unapplied = Math.max(0, this.batchRows - this.batchLanded);
    const counted = alreadyCountedBatchRow >= this.batchLanded && alreadyCountedBatchRow < this.batchRows ? 1 : 0;
    return (this.lostIntake ? this.intakeRows : 0) + (this.lostBatch ? Math.max(0, unapplied - counted) : 0);
  }

  /** Rows and bytes accepted and not yet removed from disk: the intake plus the batch being applied. */
  get outstanding(): { rows: number; bytes: number } {
    return { rows: this.outstandingRows, bytes: this.outstandingBytes };
  }

  /** Write one row (ending in LF) completely before returning; a failure leaves earlier rows replayable. */
  append(row: Buffer): void {
    if (this.lostCode !== null) throw journalNameError(this.lostCode, "lost");
    verifyHome(this.home);
    if (this.intakeFd === null) {
      const fd = openSync(this.pendingPath, CREATE_EXCLUSIVE_FLAGS, 0o600);
      this.intakeFd = fd;
      this.intakeValid = 0;
      this.intakeDirty = false;
      this.intakeRows = 0;
      try {
        this.intakeIdentity = verifyPrivateFile(fd, this.pendingPath);
      } catch (error) {
        closeLedgerFd(fd);
        this.intakeFd = null;
        throw error;
      }
    } else {
      // The name may have been removed or linked since the last row: a write to such a file is no journal.
      this.verifyIntake(this.intakeFd);
      if (this.intakeDirty) {
        // A frame of ours was cut short; no row is ever written behind a fragment.
        ftruncateSync(this.intakeFd, this.intakeValid);
        this.intakeDirty = false;
      }
    }
    const frame = Buffer.concat([...(this.intakeValid === 0 ? [Buffer.from(`${JOURNAL_HEADER} ${this.storeId}\n`)] : []), Buffer.from("R "), row]);
    this.intakeDirty = true;
    writeAll(this.intakeFd, frame);
    this.intakeValid += frame.length;
    this.intakeDirty = false;
    this.outstandingRows += 1;
    this.outstandingBytes += row.length;
    this.intakeRows += 1;
  }

  private confirmLoss(which: "intake" | "batch", state: "missing" | "replaced"): never {
    if (which === "intake") this.lostIntake = true;
    else this.lostBatch = true;
    const code = state === "missing" ? "ENOENT" : "ELEDGER_IDENTITY";
    if (this.lostCode === null) {
      this.lostCode = code;
      this.recordBlocked();
    }
    throw journalNameError(code, "lost");
  }

  private recordBlocked(): void {
    const recorded = writeBlockedMarker(this.home, this.blockedPath, this.storeId, this.options.leaseHeld);
    this.blockedState = recorded ? "recorded" : "unrecorded";
    try { this.options.onLoss?.(recorded); } catch { /* reporting must never strand the rows behind it */ }
  }

  private requireName(path: string, expected: JournalIdentity, which: "intake" | "batch"): void {
    const state = observeJournalName(path, expected);
    if (state === "missing" || state === "replaced") this.confirmLoss(which, state);
    if (state === "unverified") throw journalNameError("ELEDGER_IDENTITY", "unverified");
  }

  private verifyIntake(fd: number): void {
    if (!this.intakeIdentity) throw journalNameError("ELEDGER_IDENTITY", "unverified");
    this.requireName(this.pendingPath, this.intakeIdentity, "intake");
    try { verifyPrivateFile(fd, this.pendingPath); } catch { throw journalNameError("ELEDGER_IDENTITY", "unverified"); }
  }

  /**
   * Whether any complete row is journaled. Both names are read and validated before either is
   * touched; files holding no row are then removed, and a malformed one throws.
   */
  hasRows(): boolean {
    const found = [this.applyingPath, this.pendingPath].map(path => {
      const file = readJournalFile(path, this.home);
      const parsed = file ? parseJournal(file.bytes, this.storeId, path === this.applyingPath) : null;
      return { path, rows: parsed ? parsed.rows.length : null, bytes: parsed ? parsed.rows.reduce((total, row) => total + row.length, 0) : 0 };
    });
    // One limit covers both names: the appender never accepted more than that between them.
    if (found.reduce((total, file) => total + (file.rows ?? 0), 0) > HELD_ROW_LIMIT || found.reduce((total, file) => total + file.bytes, 0) > HELD_BYTE_LIMIT) {
      throw ledgerError("EJOURNAL_LIMIT");
    }
    for (const { path, rows } of found) {
      if (rows === 0) unlinkSync(path);
    }
    return found.some(({ rows }) => rows !== null && rows > 0);
  }

  close(): void {
    if (this.intakeFd !== null) closeLedgerFd(this.intakeFd);
    this.intakeFd = null;
    this.batch = null;
  }

  /**
   * The reads of a drain, on the serving thread: load the batch (sealing the intake when there is none), anchor it and compare
   * the bytes already at the anchor with its prefix, all by awaited bounded positional reads. `guard` is asked after each await,
   * and again before any write, rename or unlink here; it returns false when the caller's fence moved on (`"stale"`: nothing
   * was applied) and throws when the ledger or the lease no longer verifies. Afterwards `drainSlice` finds the batch verified
   * and does no read.
   */
  async prepareDrain(handle: LedgerHandle, guard: () => boolean): Promise<"ready" | "done" | "stale"> {
    try {
      if (this.lostCode !== null) throw journalNameError(this.lostCode, "lost");
      verifyHome(this.home);
      while (!this.batch) {
        const loaded = await this.loadAsync(guard);
        if (loaded === "stale") return "stale";
        if (loaded === "none") return "done";
      }
      const { batch } = this;
      if (batch.verified) return "ready";
      this.checkBatchName(batch);
      const { anchor, present } = this.anchored(handle, batch);
      const still = (): boolean => {
        if (!guard()) return false;
        this.checkBatchName(batch);
        return true;
      };
      const same = await sameBytesAtAsync(handle.fd, anchor.eof, batch.rows.subarray(0, present), still);
      if (same === "stale") return "stale";
      if (!same) throw ledgerError("EJOURNAL_ANCHOR");
      this.markVerified(batch, present);
      return "ready";
    } catch (error) {
      this.batch = null;
      throw error;
    }
  }

  /**
   * Apply at most one slice of the batch awaiting application, sealing the intake as a new batch
   * when none is. `onLanded` runs after each row's LF with the row's index in its batch and the byte
   * offset in the ledger just past it (the anchored EOF plus the row's end), and returns false to stop. Any throw leaves both files in place and the next call starts from the ledger's
   * bytes; a throw from a row's own write carries that row's index as `rowIndex`, every other
   * (rename, anchor, identity, unlink) does not.
   */
  drainSlice(handle: LedgerHandle, budget: { rows: number; bytes: number }, onLanded?: (index: number, endOffset: number) => boolean): JournalSliceResult {
    try {
      if (this.lostCode !== null) throw journalNameError(this.lostCode, "lost");
      verifyHome(this.home);
      let batch = this.batch;
      while (!batch) {
        if (this.load() === "none") return "done";
        batch = this.batch;
      }
      this.checkBatchName(batch);
      this.prepare(handle, batch);
      const origin = batch.anchor?.eof;
      if (origin === undefined) throw ledgerError("EJOURNAL_ANCHOR");
      let rows = 0;
      let bytes = 0;
      while (batch.next < batch.ends.length) {
        const index = batch.next;
        const end = batch.ends[index]!;
        if (rows >= budget.rows || (rows > 0 && bytes + (end - batch.cursor) > budget.bytes)) return "partial";
        checkpoint?.("row-writing");
        try {
          writeAll(handle.fd, batch.rows.subarray(batch.cursor, end));
        } catch (error) {
          throw Object.assign(error instanceof Error ? error : new Error(String(error)), { rowIndex: index });
        }
        rows += 1;
        bytes += end - batch.cursor;
        batch.cursor = end;
        batch.next = index + 1;
        this.batchLanded = batch.next;
        this.landedIdentity = batch.identity;
        checkpoint?.("row-written");
        if (onLanded && !onLanded(index, origin + end)) return "partial";
      }
      this.checkBatchName(batch);
      unlinkSync(this.applyingPath);
      this.applyingPresent = false;
      this.batch = null;
      this.outstandingRows = Math.max(0, this.outstandingRows - batch.ends.length);
      this.outstandingBytes = Math.max(0, this.outstandingBytes - batch.rows.length);
      this.expectedApplying = null;
      this.batchRows = 0;
      this.batchLanded = 0;
      this.landedIdentity = null;
      handle.tailSettled = true;
      handle.torn = false;
      checkpoint?.("unlinked");
      return "applied";
    } catch (error) {
      this.batch = null;
      throw error;
    }
  }

  private checkBatchName(batch: Batch): void {
    this.requireName(this.applyingPath, batch.identity, "batch");
  }

  private requireExpectedName(): void {
    if (this.expectedApplying) this.requireName(this.applyingPath, this.expectedApplying, "batch");
  }

  /** A successful read of `.applying`: with one expected, only that very file is acceptable. */
  private checkApplyingRead(file: JournalFile | null): JournalFile | null {
    if (this.expectedApplying && (file === null || !sameJournalIdentity(file.identity, this.expectedApplying))) {
      // Not reconstructed, not skipped past to the intake, and never adopted as a new batch.
      this.confirmLoss("batch", file === null ? "missing" : "replaced");
    }
    return file;
  }

  /** Read `.applying`, or seal `.pending` into it, and remember the batch. */
  private load(): LoadResult {
    this.applyingPresent = true;
    this.requireExpectedName();
    let file = this.checkApplyingRead(readJournalFile(this.applyingPath, this.home));
    if (file === null) {
      // The descriptor kept for the intake must still be the file the name refers to before it is sealed.
      if (this.intakeFd !== null) this.verifyIntake(this.intakeFd);
      const intake = readJournalFile(this.pendingPath, this.home);
      if (intake === null) {
        this.applyingPresent = false;
        return "none";
      }
      file = this.seal(intake);
    }
    return this.adopt(file);
  }

  /** `load` with awaited reads; the guard and the names are asked again after each, before anything changes. */
  private async loadAsync(guard: () => boolean): Promise<LoadResult | "stale"> {
    this.applyingPresent = true;
    this.requireExpectedName();
    // Before the first await: arrivals meanwhile open a new `.pending`, so nothing is appended to the file being read.
    if (!this.expectedApplying) this.sealOwnIntake();
    const read = await readJournalFileAsync(this.applyingPath, this.home, guard);
    if (read === "stale" || !guard()) return "stale";
    let file = this.checkApplyingRead(read);
    if (file === null) {
      if (this.intakeFd !== null) this.verifyIntake(this.intakeFd);
      const intake = await readJournalFileAsync(this.pendingPath, this.home, guard);
      if (intake === "stale" || !guard()) return "stale";
      if (intake === null) {
        this.applyingPresent = false;
        return "none";
      }
      if (this.intakeFd !== null) this.verifyIntake(this.intakeFd);
      file = this.seal(intake);
    }
    return this.adopt(file);
  }

  private sealOwnIntake(): void {
    if (this.intakeFd === null || !this.intakeIdentity) return;
    this.verifyIntake(this.intakeFd);
    if (journalNameState(this.applyingPath) !== "absent") throw journalNameError("ELEDGER_IDENTITY", "unverified");
    const identity = this.intakeIdentity;
    renameSync(this.pendingPath, this.applyingPath);
    closeLedgerFd(this.intakeFd);
    this.intakeFd = null;
    this.intakeIdentity = null;
    this.intakeValid = 0;
    this.intakeDirty = false;
    this.expectedApplying = identity;
    this.batchRows = this.intakeRows;
    this.batchLanded = 0;
    this.landedIdentity = null;
    this.intakeRows = 0;
    checkpoint?.("sealed");
  }

  /** Validated as an intake (no anchor), then renamed to `.applying`; the name must still be the file that was read. */
  private seal(intake: JournalFile): JournalFile {
    parseJournal(intake.bytes, this.storeId, false);
    if (observeJournalName(this.pendingPath, intake.identity) !== "same" || journalNameState(this.applyingPath) !== "absent") throw journalNameError("ELEDGER_IDENTITY", "unverified");
    renameSync(this.pendingPath, this.applyingPath);
    if (this.intakeFd !== null) closeLedgerFd(this.intakeFd);
    this.intakeFd = null;
    this.intakeIdentity = null;
    this.intakeValid = 0;
    this.intakeDirty = false;
    this.intakeRows = 0;
    checkpoint?.("sealed");
    return intake;
  }

  private adopt(file: JournalFile): LoadResult {
    this.expectedApplying = file.identity;
    const parsed = parseJournal(file.bytes, this.storeId, true);
    if (parsed.rows.length === 0) {
      unlinkSync(this.applyingPath);
      this.applyingPresent = false;
      this.expectedApplying = null;
      return "empty";
    }
    this.batchRows = parsed.rows.length;
    if (!this.landedIdentity || !sameJournalIdentity(this.landedIdentity, file.identity)) this.batchLanded = 0;
    const ends: number[] = [];
    let total = 0;
    for (const row of parsed.rows) ends.push(total += row.length);
    this.batch = {
      rows: Buffer.concat(parsed.rows), ends, validLength: parsed.validLength, identity: file.identity, anchor: parsed.anchor,
      cursor: 0, next: 0, verified: false,
    };
    return "loaded";
  }

  /** Anchor the batch to the ledger's file and size, then prove the bytes already there are a prefix of it. */
  private prepare(handle: LedgerHandle, batch: Batch): void {
    if (batch.verified) return;
    const { anchor, present } = this.anchored(handle, batch);
    if (!sameBytesAt(handle.fd, anchor.eof, batch.rows.subarray(0, present))) throw ledgerError("EJOURNAL_ANCHOR");
    this.markVerified(batch, present);
  }

  private anchored(handle: LedgerHandle, batch: Batch): { anchor: Anchor; present: number } {
    const identity = fstatSync(handle.fd, { bigint: true });
    if (!batch.anchor) {
      // A pre-existing torn tail is repaired first, so the anchored offset is a row boundary.
      if (!handle.tailSettled) settleLedgerTail(handle);
      const anchor = {
        ino: identity.ino.toString(), birthNs: identity.birthtimeNs.toString(), eof: Number(fstatSync(handle.fd, { bigint: true }).size),
      };
      this.writeAnchor(batch, anchor);
      checkpoint?.("anchored");
    }
    const { anchor } = batch;
    if (!anchor || anchor.ino !== identity.ino.toString() || anchor.birthNs !== identity.birthtimeNs.toString()) throw ledgerError("EJOURNAL_ANCHOR");
    const present = Number(fstatSync(handle.fd, { bigint: true }).size) - anchor.eof;
    if (present < 0 || present > batch.rows.length) throw ledgerError("EJOURNAL_ANCHOR");
    return { anchor, present };
  }

  private markVerified(batch: Batch, present: number): void {
    batch.cursor = present;
    const next = batch.ends.findIndex(end => end > present);
    batch.next = next < 0 ? batch.ends.length : next;
    this.batchLanded = batch.next;
    this.landedIdentity = batch.identity;
    batch.verified = true;
  }

  private writeAnchor(batch: Batch, anchor: Anchor): void {
    const fd = openSync(this.applyingPath, APPEND_FLAGS);
    try {
      if (!sameJournalIdentity(verifyPrivateFile(fd, this.applyingPath), batch.identity)) throw ledgerError("ELEDGER_IDENTITY");
      // Nothing but complete records may precede the anchor: drop a torn fragment, or a torn earlier anchor.
      ftruncateSync(fd, batch.validLength);
      writeAll(fd, Buffer.from(`T ${anchor.ino} ${anchor.birthNs} ${anchor.eof}\n`));
    } finally {
      closeSync(fd);
    }
    batch.anchor = anchor;
  }
}
