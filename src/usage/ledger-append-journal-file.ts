/**
 * The held-row journal's file format and the checked reads of it (see `ledger-append-journal.ts`).
 *
 * A journal file is read only after its type, owner, link count and size were checked on the opened
 * descriptor, and a complete record is accepted only when its row decodes as UTF-8 and parses as a
 * JSON object, so no byte that is not a row can be copied into the ledger. The bytes appended are
 * the original ones, never a re-encoding.
 */
import { constants, type BigIntStats, fstatSync, lstatSync, openSync, read as readCallback, readSync } from "node:fs";
import { promisify } from "node:util";
import {
  closeLedgerFd, ledgerError, ledgerErrorCode, verifyFile, verifyHome, writeAll,
  type LedgerFileIdentity, type LedgerHome,
} from "./ledger-append-io";

/** Outstanding rows and bytes a home may hold, across the intake and the batch being applied. */
export const HELD_ROW_LIMIT = 256;
export const HELD_BYTE_LIMIT = 8 * 1024 * 1024;
/** One journal file: the limit's bytes, the `R ` framing of every row, the header and an anchor record. */
export const JOURNAL_FILE_MAX_BYTES = HELD_BYTE_LIMIT + HELD_ROW_LIMIT * 2 + 512;
export const JOURNAL_HEADER = "OCX-HOLD-1";
export const STORE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
/** Non-blocking, so a FIFO at the name fails the type check instead of waiting for a writer. */
const READ_FLAGS = constants.O_RDONLY | NOFOLLOW | (constants.O_NONBLOCK ?? 0);
export const APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND | NOFOLLOW;
export const CREATE_EXCLUSIVE_FLAGS = APPEND_FLAGS | constants.O_CREAT | constants.O_EXCL;
const COMPARE_CHUNK_BYTES = 1024 * 1024;
/** One awaited read of the serving thread: small enough that the turn between two of them stays short. */
const ASYNC_CHUNK_BYTES = 256 * 1024;
const readAt = promisify(readCallback) as (fd: number, buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number }>;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** A journal file's identity: the inode alone is reused, so the birth time is part of it. */
export type JournalIdentity = LedgerFileIdentity & Readonly<{ birthNs: bigint }>;

export const sameJournalIdentity = (left: JournalIdentity, right: JournalIdentity): boolean =>
  left.dev === right.dev && left.ino === right.ino && left.birthNs === right.birthNs;

/**
 * What a journal name shows now compared with the file it was expected to be. `missing` is only ENOENT,
 * `replaced` a successful observation of another object, and `unverified` anything that proves neither
 * (the same inode with another link, a refused or failed lookup): retained and retried, never lost.
 */
export type JournalNameState = "same" | "missing" | "replaced" | "unverified";

export function observeJournalName(path: string, expected: JournalIdentity): JournalNameState {
  let named: BigIntStats;
  try {
    named = lstatSync(path, { bigint: true });
  } catch (error) {
    return ledgerErrorCode(error) === "ENOENT" ? "missing" : "unverified";
  }
  if (!named.isFile() || named.dev !== expected.dev || named.ino !== expected.ino || named.birthtimeNs !== expected.birthNs) return "replaced";
  return named.nlink === 1n ? "same" : "unverified";
}

/** Only ENOENT proves a name absent; any other failure to look is `unverified`, and nothing may be renamed onto or over it. */
export function journalNameState(path: string): "absent" | "present" | "unverified" {
  try {
    lstatSync(path);
    return "present";
  } catch (error) {
    return ledgerErrorCode(error) === "ENOENT" ? "absent" : "unverified";
  }
}

/** A failure about a journal name itself, which the appender answers by fencing: `lost` is confirmed, `unverified` is not proved either way. */
export const journalNameError = (code: string, failure: "lost" | "unverified"): Error => Object.assign(ledgerError(code), { journalName: failure });
export const isJournalNameFailure = (error: unknown): boolean => (error as { journalName?: unknown } | null)?.journalName !== undefined;

export interface Anchor { readonly ino: string; readonly birthNs: string; readonly eof: number }
export interface JournalFile { readonly bytes: Buffer; readonly identity: JournalIdentity }
export interface ParsedJournal { readonly rows: Buffer[]; readonly anchor: Anchor | null; readonly validLength: number }

/** The descriptor and the name must be one single-link regular file that only its owner can use. */
export function verifyPrivateFile(fd: number, path: string): JournalIdentity {
  const identity = verifyFile(fd, path);
  const stat = fstatSync(fd, { bigint: true });
  if (process.platform !== "win32" && ((stat.mode & 0o077n) !== 0n || (typeof process.getuid === "function" && stat.uid !== BigInt(process.getuid())))) throw ledgerError("ELEDGER_IDENTITY");
  return { dev: identity.dev, ino: identity.ino, birthNs: stat.birthtimeNs };
}

/** Open a journal name for reading and check the descriptor; null when the name is absent. The caller closes the descriptor. */
function openJournalForRead(path: string, home: LedgerHome): { fd: number; identity: JournalIdentity; size: number } | null {
  verifyHome(home);
  let fd: number;
  try {
    fd = openSync(path, READ_FLAGS);
  } catch (error) {
    if (ledgerErrorCode(error) === "ENOENT") return null;
    throw error;
  }
  try {
    const identity = verifyPrivateFile(fd, path);
    const size = Number(fstatSync(fd).size);
    if (size > JOURNAL_FILE_MAX_BYTES) throw ledgerError("EJOURNAL_SIZE");
    return { fd, identity, size };
  } catch (error) {
    closeLedgerFd(fd);
    throw error;
  }
}

/** The whole file (at most `JOURNAL_FILE_MAX_BYTES`) with the identity it was read under, or null when the name is absent. */
export function readJournalFile(path: string, home: LedgerHome): JournalFile | null {
  const opened = openJournalForRead(path, home);
  if (!opened) return null;
  try {
    const bytes = Buffer.alloc(opened.size);
    for (let done = 0; done < opened.size;) {
      const got = readSync(opened.fd, bytes, done, opened.size - done, done);
      if (got <= 0) throw ledgerError("EIO");
      done += got;
    }
    return { bytes, identity: opened.identity };
  } finally {
    closeLedgerFd(opened.fd);
  }
}

/**
 * `readJournalFile` for the serving thread: positional reads of at most 256 KiB, each awaited, with `stillCurrent`
 * asked after every one. `"stale"` means the caller's state changed meanwhile and nothing may be done with the bytes.
 */
export async function readJournalFileAsync(path: string, home: LedgerHome, stillCurrent: () => boolean): Promise<JournalFile | null | "stale"> {
  const opened = openJournalForRead(path, home);
  if (!opened) return null;
  try {
    const bytes = Buffer.alloc(opened.size);
    for (let done = 0; done < opened.size;) {
      const { bytesRead } = await readAt(opened.fd, bytes, done, Math.min(ASYNC_CHUNK_BYTES, opened.size - done), done);
      if (bytesRead <= 0) throw ledgerError("EIO");
      done += bytesRead;
      if (!stillCurrent()) return "stale";
    }
    return { bytes, identity: opened.identity };
  } finally {
    closeLedgerFd(opened.fd);
  }
}

function parseAnchor(text: string): Anchor {
  const match = /^(\d+) (\d+) (\d+)$/.exec(text);
  if (!match) throw ledgerError("EJOURNAL_FORMAT");
  return { ino: match[1]!, birthNs: match[2]!, eof: Number(match[3]) };
}

function assertRowObject(row: Buffer): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(UTF8.decode(row));
  } catch {
    throw ledgerError("EJOURNAL_FORMAT");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw ledgerError("EJOURNAL_FORMAT");
}

/**
 * Only an unterminated final fragment is discarded. An empty or partial header is a creation
 * interrupted before any row; any other deviation in a complete record is refused.
 */
export function parseJournal(bytes: Buffer, storeId: string, mayAnchor: boolean): ParsedJournal {
  const header = Buffer.from(`${JOURNAL_HEADER} ${storeId}\n`);
  if (bytes.length < header.length) {
    if (header.subarray(0, bytes.length).equals(bytes)) return { rows: [], anchor: null, validLength: 0 };
    throw ledgerError("EJOURNAL_FORMAT");
  }
  if (!bytes.subarray(0, header.length).equals(header)) throw ledgerError("EJOURNAL_FORMAT");
  const rows: Buffer[] = [];
  let payload = 0;
  let anchor: Anchor | null = null;
  let position = header.length;
  while (position < bytes.length) {
    const lf = bytes.indexOf(0x0a, position);
    if (lf < 0) break;
    if (anchor || bytes[position + 1] !== 0x20) throw ledgerError("EJOURNAL_FORMAT");
    if (bytes[position] === 0x52) {
      const row = bytes.subarray(position + 2, lf + 1);
      assertRowObject(row);
      // The byte cap alone would let `R {}` frames hold far more rows than the appender ever accepts.
      if (rows.length >= HELD_ROW_LIMIT || payload + row.length > HELD_BYTE_LIMIT) throw ledgerError("EJOURNAL_LIMIT");
      payload += row.length;
      rows.push(row);
    } else if (mayAnchor && bytes[position] === 0x54) {
      anchor = parseAnchor(bytes.toString("latin1", position + 2, lf));
    } else {
      throw ledgerError("EJOURNAL_FORMAT");
    }
    position = lf + 1;
  }
  return { rows, anchor, validLength: position };
}

/** Whether the bytes at `position` of the descriptor's file are exactly `expected`. */
export function sameBytesAt(fd: number, position: number, expected: Buffer): boolean {
  const chunk = Buffer.alloc(Math.min(expected.length, COMPARE_CHUNK_BYTES));
  for (let done = 0; done < expected.length;) {
    const want = Math.min(chunk.length, expected.length - done);
    if (readSync(fd, chunk, 0, want, position + done) !== want) return false;
    if (!chunk.subarray(0, want).equals(expected.subarray(done, done + want))) return false;
    done += want;
  }
  return true;
}

/** `sameBytesAt` for the serving thread: bounded awaited reads, `stillCurrent` asked after each; `"stale"` ends it with no verdict. */
export async function sameBytesAtAsync(fd: number, position: number, expected: Buffer, stillCurrent: () => boolean): Promise<boolean | "stale"> {
  const chunk = Buffer.alloc(Math.min(expected.length, ASYNC_CHUNK_BYTES));
  for (let done = 0; done < expected.length;) {
    const want = Math.min(chunk.length, expected.length - done);
    const { bytesRead } = await readAt(fd, chunk, 0, want, position + done);
    if (!stillCurrent()) return "stale";
    if (bytesRead !== want || !chunk.subarray(0, want).equals(expected.subarray(done, done + want))) return false;
    done += want;
  }
  return true;
}

/** The refusal marker of a confirmed loss, created exclusively under the lease; true when it is on disk (an existing one is the same fact). */
export function writeBlockedMarker(home: LedgerHome, path: string, storeId: string, leaseHeld?: () => boolean): boolean {
  try {
    if (leaseHeld && !leaseHeld()) throw ledgerError("SPEND_LEDGER_OWNER_NOT_HELD");
    verifyHome(home);
    const fd = openSync(path, CREATE_EXCLUSIVE_FLAGS, 0o600);
    try {
      writeAll(fd, Buffer.from(`OCX-BLOCKED ${storeId}\n`));
    } finally {
      closeLedgerFd(fd);
    }
    return true;
  } catch (error) {
    return ledgerErrorCode(error) === "EEXIST";
  }
}
