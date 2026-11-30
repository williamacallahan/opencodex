/**
 * The held-row journal's file format and the checked reads of it (see `ledger-append-journal.ts`).
 *
 * A journal file is read only after its type, owner, link count and size were checked on the opened
 * descriptor, and a complete record is accepted only when its row decodes as UTF-8 and parses as a
 * JSON object, so no byte that is not a row can be copied into the ledger. The bytes appended are
 * the original ones, never a re-encoding.
 */
import { constants, fstatSync, openSync, readSync } from "node:fs";
import {
  closeLedgerFd, ledgerError, ledgerErrorCode, verifyFile, verifyHome,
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
const UTF8 = new TextDecoder("utf-8", { fatal: true });

export interface Anchor { readonly ino: string; readonly birthNs: string; readonly eof: number }
export interface JournalFile { readonly bytes: Buffer; readonly identity: LedgerFileIdentity }
export interface ParsedJournal { readonly rows: Buffer[]; readonly anchor: Anchor | null; readonly validLength: number }

/** The descriptor and the name must be one single-link regular file that only its owner can use. */
export function verifyPrivateFile(fd: number, path: string): LedgerFileIdentity {
  const identity = verifyFile(fd, path);
  if (process.platform === "win32") return identity;
  const stat = fstatSync(fd);
  if ((stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw ledgerError("ELEDGER_IDENTITY");
  return identity;
}

/** The whole file (at most `JOURNAL_FILE_MAX_BYTES`) with the identity it was read under, or null when the name is absent. */
export function readJournalFile(path: string, home: LedgerHome): JournalFile | null {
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
    const bytes = Buffer.alloc(size);
    for (let done = 0; done < size;) {
      const got = readSync(fd, bytes, done, size - done, done);
      if (got <= 0) throw ledgerError("EIO");
      done += got;
    }
    return { bytes, identity };
  } finally {
    closeLedgerFd(fd);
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
