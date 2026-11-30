/**
 * File operations of the fenced usage-ledger appender.
 *
 * Everything here is synchronous and stateless apart from the handle the caller owns, so the
 * coordinator in `ledger-append.ts` decides when each step runs and tests drive the same
 * write loop through one replaceable write step.
 */
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readSync, writeSync } from "node:fs";

export type LedgerFileIdentity = Readonly<{ dev: bigint; ino: bigint }>;

export type LedgerWriteStep = (fd: number, buffer: Uint8Array, offset: number, length: number) => number;

/**
 * A descriptor opened by `openLedgerSuccessor`, the only opener that guarantees O_APPEND. The
 * module remembers the objects it issued, so an object that merely looks like one is not one.
 */
export type LedgerSuccessorHandle = Readonly<{ fd: number; dev: bigint; ino: bigint; size: bigint }>;

const issuedSuccessors = new WeakSet<object>();

export function isIssuedLedgerSuccessor(handle: object): boolean {
  return issuedSuccessors.has(handle);
}

/** One use: the handle is spent once the appender owns its descriptor. */
export function consumeLedgerSuccessor(handle: object): void {
  issuedSuccessors.delete(handle);
}

export interface LedgerHandle {
  readonly fd: number;
  readonly identity: LedgerFileIdentity;
  /** False until the last byte has been inspected (and a marker written) through this handle. */
  tailSettled: boolean;
  /** A write through this handle began and has not completed, so the file may end in a fragment. */
  torn: boolean;
  permissionCheckedAt: number;
  /** The file's length as the last verification or write left it: where the next appended byte lands. */
  endOffset: number;
}

export interface LedgerHome {
  readonly path: string;
  readonly identity: LedgerFileIdentity;
}

const PERMISSION_RECHECK_MS = 1_000;
const NUL_THEN_LF = Uint8Array.of(0x00, 0x0a);
const LF = Uint8Array.of(0x0a);

let writeStep: LedgerWriteStep = (fd, buffer, offset, length) => writeSync(fd, buffer, offset, length);

/** Test seam: replace the one syscall wrapper the write loop uses. Pass null to restore it. */
export function setLedgerWriteStepForTests(step: LedgerWriteStep | null): void {
  writeStep = step ?? ((fd, buffer, offset, length) => writeSync(fd, buffer, offset, length));
}

export function ledgerError(code: string): Error {
  return Object.assign(new Error(`usage ledger ${code}`), { code });
}

export function ledgerErrorCode(error: unknown): string {
  return error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : "unknown";
}

export function closeLedgerFd(fd: number): void {
  try { closeSync(fd); } catch { /* the descriptor is already unusable */ }
}

export function sameIdentity(left: LedgerFileIdentity, right: LedgerFileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/** The leased directory must still be the one that was leased; a swapped or removed one fails. */
export function verifyHome(home: LedgerHome): { mode: number } {
  const stat = lstatSync(home.path, { bigint: true });
  if (!stat.isDirectory() || !sameIdentity(stat, home.identity)) throw ledgerError("ELEDGER_IDENTITY");
  return { mode: Number(stat.mode & 0o777n) };
}

/** The descriptor and the literal path must name one single-link regular file. */
export function verifyFile(fd: number, path: string): LedgerFileIdentity & Readonly<{ size: bigint }> {
  const opened = fstatSync(fd, { bigint: true });
  const named = lstatSync(path, { bigint: true });
  if (!opened.isFile() || !named.isFile() || opened.nlink !== 1n || named.nlink !== 1n || !sameIdentity(opened, named)) {
    throw ledgerError("ELEDGER_IDENTITY");
  }
  return { dev: opened.dev, ino: opened.ino, size: opened.size };
}

/**
 * Open the literal path O_RDWR | O_APPEND | O_NOFOLLOW and require a regular single-link file.
 * `create` is true only when the file was absent at activation and nothing opened it since;
 * `onOpened` runs as soon as a descriptor exists, so that rule is consumed only by a real open.
 */
export function openLedgerSuccessor(
  path: string,
  options: { create?: boolean; exclusive?: boolean; onOpened?: () => void } = {},
): LedgerSuccessorHandle {
  const flags = constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) | (options.create ? constants.O_CREAT | (options.exclusive ? constants.O_EXCL : 0) : 0);
  const fd = openSync(path, flags, 0o600);
  try {
    options.onOpened?.();
    const identity = verifyFile(fd, path);
    const handle: LedgerSuccessorHandle = Object.freeze({ fd, dev: identity.dev, ino: identity.ino, size: identity.size });
    issuedSuccessors.add(handle);
    return handle;
  } catch (error) {
    closeLedgerFd(fd);
    throw error;
  }
}

/** The coordinator's own open: the leased directory is checked on both sides of it. */
export function openVerifiedLedger(path: string, home: LedgerHome, create: boolean, onOpened: () => void, proved?: { ino: string; birthNs: string } | "absent" | null): LedgerHandle {
  verifyHome(home);
  // A ledger proved absent may only be created, never opened: a file at the name since is not the one proved.
  const opened = openLedgerSuccessor(path, { create, exclusive: proved === "absent", onOpened });
  try {
    verifyHome(home);
    // A resolution proved which file the path names; a different one now is refused before any byte goes to it.
    const stat = fstatSync(opened.fd, { bigint: true });
    if (proved && proved !== "absent" && (stat.ino.toString() !== proved.ino || stat.birthtimeNs.toString() !== proved.birthNs)) throw ledgerError("ELEDGER_IDENTITY");
  } catch (error) {
    closeLedgerFd(opened.fd);
    throw error;
  }
  return handleFor(opened);
}

export function handleFor(opened: LedgerSuccessorHandle): LedgerHandle {
  return {
    fd: opened.fd,
    identity: { dev: opened.dev, ino: opened.ino },
    tailSettled: false,
    torn: false,
    permissionCheckedAt: Number.NEGATIVE_INFINITY,
    endOffset: Number(opened.size),
  };
}

/** Before every write on an open handle: the path must still name this descriptor's file. */
export function reverifyLedger(handle: LedgerHandle, path: string, home: LedgerHome): void {
  const { mode } = verifyHome(home);
  const identity = verifyFile(handle.fd, path);
  if (!sameIdentity(identity, handle.identity)) throw ledgerError("ELEDGER_IDENTITY");
  handle.endOffset = Number(identity.size);
  if (process.platform !== "win32" && mode !== 0o700) tryChmod(home.path);
}

/**
 * Close a handle this appender owns. A handle that may end in a fragment gets its marker first,
 * so a plain append after the appender is gone cannot join the fragment. Returns the failure
 * code of the marker write, if any; the descriptor is closed either way.
 */
export function retireLedgerHandle(handle: LedgerHandle): string | undefined {
  let failure: string | undefined;
  if (handle.torn) {
    try { settleLedgerTail(handle); } catch (error) { failure = ledgerErrorCode(error); }
  }
  closeLedgerFd(handle.fd);
  return failure;
}

function tryChmod(path: string): void {
  try { chmodSync(path, 0o700); } catch { /* best-effort on platforms that ignore chmod */ }
}

/** Narrow the file mode only when it is wrong: a needless fchmod moves ctime, which readers take for a rewrite. */
export function repairLedgerPermissions(handle: LedgerHandle, now: number): void {
  if (now >= handle.permissionCheckedAt && now - handle.permissionCheckedAt < PERMISSION_RECHECK_MS) return;
  handle.permissionCheckedAt = now;
  try {
    if ((fstatSync(handle.fd).mode & 0o777) !== 0o600) fchmodSync(handle.fd, 0o600);
  } catch { /* best-effort on platforms that ignore chmod */ }
}

/**
 * Write every byte of `bytes`, advancing only by what each call confirms. A zero return or an
 * exception ends the attempt; nothing is ever written twice.
 */
export function writeAll(fd: number, bytes: Uint8Array): void {
  let cursor = 0;
  while (cursor < bytes.length) {
    const progressed = writeStep(fd, bytes, cursor, bytes.length - cursor);
    if (progressed <= 0) throw ledgerError("EIO");
    cursor += progressed;
  }
}

/**
 * Make the end of the file safe for a new row: LF or empty needs nothing, NUL needs an LF, and
 * anything else is an unfinished row and gets NUL then LF, so the fragment is never a row.
 */
export function settleLedgerTail(handle: LedgerHandle): void {
  const size = Number(fstatSync(handle.fd, { bigint: true }).size);
  let repair: Uint8Array | undefined;
  if (size > 0) {
    const last = Buffer.alloc(1);
    if (readSync(handle.fd, last, 0, 1, size - 1) !== 1) throw ledgerError("EIO");
    if (last[0] === 0x00) repair = LF;
    else if (last[0] !== 0x0a) repair = NUL_THEN_LF;
  }
  if (repair) writeAll(handle.fd, repair);
  handle.endOffset = size + (repair?.length ?? 0);
  handle.tailSettled = true;
}
