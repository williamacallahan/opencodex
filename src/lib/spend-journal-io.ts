import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type BigIntStats,
  type Stats,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { assertNotRealHomeUnderTest } from "./test-home-guard";
import { hardenSecretPath } from "./windows-secret-acl";
import { SpendLedgerOwnerError } from "./spend-ledger-owner";

export type SpendJournalFaultStep = "stat" | "create" | "write" | "validate" | "harden" | "rename";

let journalFaultForTests: ((step: SpendJournalFaultStep, temp: string) => void) | undefined;

export function setSpendJournalFaultForTests(
  fault: ((step: SpendJournalFaultStep, temp: string) => void) | undefined,
): void {
  journalFaultForTests = fault;
}

/** Which ledger file a refusal is about. A role, never a path: the path names the user's home. */
export type SpendLedgerFileRole = "journal" | "journal-compaction" | "salt";

/** The one condition that refused the file, so a report can say which guard fired. */
export type SpendLedgerFileRefusal =
  | "not-regular-file"
  | "symbolic-link"
  | "extra-hard-link"
  | "foreign-owner"
  | "invalid-salt";

/**
 * A ledger file failed a safety condition. Role and condition are fixed vocabulary, so the
 * message carries no path, salt, alias or request content.
 */
export class SpendLedgerFileRefusedError extends SpendLedgerOwnerError {
  constructor(readonly role: SpendLedgerFileRole, readonly refusal: SpendLedgerFileRefusal) {
    super(
      "SPEND_LEDGER_OWNER_UNAVAILABLE",
      `Spend-ledger storage could not be opened safely (${role}: ${refusal}).`
        + (refusal === "extra-hard-link"
          ? " Another directory entry links to this file; if the opencodex state directory is inside an iCloud Drive or other synced folder, move it out."
          : ""),
    );
    this.name = "SpendLedgerFileRefusedError";
  }
}

export function refusalForLedgerStat(stat: Stats | BigIntStats): SpendLedgerFileRefusal | undefined {
  if (stat.isSymbolicLink()) return "symbolic-link";
  if (!stat.isFile()) return "not-regular-file";
  if (Number(stat.nlink) !== 1) return "extra-hard-link";
  if (process.platform !== "win32" && Number(stat.uid) !== process.getuid!()) return "foreign-owner";
  return undefined;
}

/**
 * Re-apply owner-only permissions to a file that already exists. On POSIX the mode is checked
 * and repaired when it drifts; Windows runs icacls only at creation, compaction, and replay.
 */
export function hardenLedgerFile(path: string, options: { readonly force?: boolean } = {}): void {
  if (process.platform === "win32") {
    if (options.force) hardenSecretPath(path, { required: false });
    return;
  }
  try {
    if ((statSync(path).mode & 0o777) === 0o600) return;
    chmodSync(path, 0o600);
  } catch { /* best-effort: a non-owner cannot chmod */ }
}

/** Does a directory entry exist here, without following a symlink at the entry? */
export function ledgerEntryExists(path: string): boolean {
  try {
    journalFaultForTests?.("stat", path);
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return false;
    throw new SpendLedgerOwnerError(
      "SPEND_LEDGER_OWNER_UNAVAILABLE",
      "Spend-ledger storage could not be inspected safely.",
      { cause: error },
    );
  }
}

export function inspectSafeLedgerFile(path: string, role: SpendLedgerFileRole): BigIntStats | null {
  let stat: BigIntStats;
  try {
    journalFaultForTests?.("stat", path);
    stat = lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw new SpendLedgerOwnerError(
      "SPEND_LEDGER_OWNER_UNAVAILABLE",
      "Spend-ledger storage could not be inspected safely.",
      { cause: error },
    );
  }
  const refusal = refusalForLedgerStat(stat);
  if (refusal !== undefined) throw new SpendLedgerFileRefusedError(role, refusal);
  return stat;
}

export function assertSafeLedgerFile(path: string, role: SpendLedgerFileRole): void {
  const refusal = refusalForLedgerStat(lstatSync(path));
  if (refusal !== undefined) throw new SpendLedgerFileRefusedError(role, refusal);
}

function writeBufferAll(fd: number, payload: Buffer): void {
  let offset = 0;
  while (offset < payload.byteLength) {
    offset += writeSync(fd, payload, offset, payload.byteLength - offset);
  }
}

/**
 * Low-level single-writer file operations for `spend-ledger.jsonl`, shared by the serving-thread
 * synchronous journal and the off-serving-thread observe-only worker.
 */
export class SpendJournalFileWriter {
  private readonly dir: string;
  private dirEnsured = false;
  private appendFd: number | undefined;
  private appendDev: bigint | undefined;
  private appendIno: bigint | undefined;
  private appendCheckedAt: number | undefined;

  constructor(readonly path: string, private readonly statRecheckMs = 0) {
    this.dir = dirname(path);
  }

  close(): void {
    if (this.appendFd === undefined) return;
    const fd = this.appendFd;
    this.appendFd = undefined;
    this.appendDev = undefined;
    this.appendIno = undefined;
    this.appendCheckedAt = undefined;
    try { closeSync(fd); } catch { /* best effort */ }
  }

  private ensureDir(): string {
    if (this.dirEnsured) return this.dir;
    assertNotRealHomeUnderTest(this.dir);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.dirEnsured = true;
    return this.dir;
  }

  read(): string[] {
    if (inspectSafeLedgerFile(this.path, "journal") === null) return [];
    hardenLedgerFile(this.path, { force: true });
    return readFileSync(this.path, "utf8").split("\n").filter((line) => line.length > 0);
  }

  appendLines(lines: readonly string[], beforeWrite?: () => void): void {
    if (lines.length === 0) return;
    this.ensureDir();
    const text = `${lines.join("\n")}\n`;
    const now = process.platform !== "win32" && this.statRecheckMs > 0 ? Date.now() : 0;
    const payload = process.platform !== "win32" ? Buffer.from(text, "utf8") : undefined;
    if (
      payload !== undefined
      && this.appendFd !== undefined
      && this.statRecheckMs > 0
      && this.appendCheckedAt !== undefined
      && now >= this.appendCheckedAt
      && now - this.appendCheckedAt < this.statRecheckMs
    ) {
      try {
        beforeWrite?.();
        writeBufferAll(this.appendFd, payload);
        return;
      } catch {
        this.close();
        // Fall through to inspect and reopen on a stale handle; real I/O errors rethrow below.
      }
    }
    const before = inspectSafeLedgerFile(this.path, "journal");
    if (process.platform === "win32") {
      const created = before === null;
      beforeWrite?.();
      appendFileSync(this.path, text, { encoding: "utf8", mode: 0o600 });
      assertSafeLedgerFile(this.path, "journal");
      hardenLedgerFile(this.path, { force: created });
      return;
    }
    if (before !== null && this.appendFd !== undefined && before.dev === this.appendDev && before.ino === this.appendIno) {
      if ((Number(before.mode) & 0o777) !== 0o600) {
        try { chmodSync(this.path, 0o600); } catch { /* best-effort: a non-owner cannot chmod */ }
      }
      try {
        beforeWrite?.();
        writeBufferAll(this.appendFd, payload!);
        this.appendCheckedAt = this.statRecheckMs > 0 ? now : undefined;
        return;
      } catch {
        this.close();
        // Fall through to reopen on a stale handle; real I/O errors rethrow below.
      }
    }
    this.close();
    let fd: number;
    const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
    try {
      fd = openSync(this.path, flags, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        this.dirEnsured = false;
        this.ensureDir();
        fd = openSync(this.path, flags, 0o600);
      } else {
        throw error;
      }
    }
    try {
      const opened = fstatSync(fd, { bigint: true });
      const refusal = refusalForLedgerStat(opened);
      if (refusal !== undefined) throw new SpendLedgerFileRefusedError("journal", refusal);
      if ((Number(opened.mode) & 0o777) !== 0o600) {
        try { chmodSync(this.path, 0o600); } catch { /* best-effort: a non-owner cannot chmod */ }
      }
      beforeWrite?.();
      writeBufferAll(fd, payload!);
      this.appendFd = fd;
      this.appendDev = opened.dev;
      this.appendIno = opened.ino;
      this.appendCheckedAt = this.statRecheckMs > 0 ? now : undefined;
    } catch (error) {
      try { closeSync(fd); } catch { /* best effort */ }
      throw error;
    }
  }

  rewrite(lines: readonly string[], beforeWrite?: () => void): void {
    this.ensureDir();
    this.close();
    inspectSafeLedgerFile(this.path, "journal");
    const temp = `${this.path}.compact-${process.pid}-${randomBytes(6).toString("hex")}`;
    let fd: number | undefined;
    let created = false;
    let renamed = false;
    try {
      journalFaultForTests?.("create", temp);
      fd = openSync(temp, "wx", 0o600);
      created = true;
      journalFaultForTests?.("write", temp);
      beforeWrite?.();
      writeFileSync(fd, lines.length > 0 ? `${lines.join("\n")}\n` : "", { encoding: "utf8" });
      closeSync(fd);
      fd = undefined;
      journalFaultForTests?.("validate", temp);
      assertSafeLedgerFile(temp, "journal-compaction");
      journalFaultForTests?.("harden", temp);
      hardenLedgerFile(temp, { force: true });
      journalFaultForTests?.("rename", temp);
      renameSync(temp, this.path);
      renamed = true;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* the compaction failure is the one to report */ }
      }
      if (created && !renamed) {
        try { unlinkSync(temp); } catch { /* same */ }
      }
    }
    assertSafeLedgerFile(this.path, "journal");
    hardenLedgerFile(this.path, { force: true });
  }
}
