/**
 * The durable record that binds a config home to one archive store, and the filesystem checks around it.
 *
 * `usage-store.json` in the home and `catalog.sqlite` in the store directory under the archive hold the
 * same store id and the same directory identities. The hub treats an object as its own only when both
 * records name it; a name, an empty directory or a file that merely looks right proves nothing.
 * `src/usage/archive-catalog.ts` owns the creation sequence and the catalog.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, readSync, renameSync,
  unlinkSync, writeSync, type BigIntStats,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ARCHIVE_MARKER_FILENAME } from "./archive-names";

export { ARCHIVE_MARKER_FILENAME };
export const ARCHIVE_STORE_DIRNAME = ".opencodex-usage-store";
export const ARCHIVE_CATALOG_FILENAME = "catalog.sqlite";
export const ARCHIVE_SCHEMA_VERSION = 5;
const MARKER_MAX_BYTES = 16 * 1024;
const CANONICAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The one test for an id that may become part of a file name: a canonical lower-case UUID, never a separator or a dot. */
export const isCanonicalObjectId = (id: string): boolean => CANONICAL_ID.test(id);
/** Throws before a path is derived from an id the catalog should never have held. */
export function assertCanonicalObjectId(id: string): string {
  if (!isCanonicalObjectId(id)) throw new ArchiveRefusalError("binding-invalid");
  return id;
}

import { ARCHIVE_GZIP_SUFFIX } from "./archive-gzip";

/** The one name an archived prefix has inside the store directory, fixed by its object id. */
export const archiveSegmentFileName = (objectId: string, options?: { compressed?: boolean }): string =>
  `segment-${assertCanonicalObjectId(objectId)}.jsonl${options?.compressed ? ARCHIVE_GZIP_SUFFIX : ""}`;
/** The object id a store entry named like a segment claims, or undefined for any other name. */
export const archiveSegmentIdOf = (name: string): string | undefined => {
  if (!name.startsWith("segment-")) return undefined;
  const suffix = name.endsWith(`.jsonl${ARCHIVE_GZIP_SUFFIX}`)
    ? `.jsonl${ARCHIVE_GZIP_SUFFIX}`
    : name.endsWith(".jsonl")
      ? ".jsonl"
      : undefined;
  if (!suffix) return undefined;
  const id = name.slice(8, -suffix.length);
  return isCanonicalObjectId(id) ? id : undefined;
};
/** Resolve an existing store segment filename on disk, preferring `.jsonl.gz` and falling back to `.jsonl`. */
export function resolveStoreSegmentFileName(storeDir: string, objectId: string): string {
  const compressed = archiveSegmentFileName(objectId, { compressed: true });
  try {
    lstatSync(join(storeDir, compressed), { bigint: true });
    return compressed;
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return archiveSegmentFileName(objectId);
    }
    throw error;
  }
}
export const resolveStoreSegmentPath = (storeDir: string, objectId: string): string =>
  join(storeDir, resolveStoreSegmentFileName(storeDir, objectId));
/** The one name a segment's totals object has in the store directory: its own namespace, never the legacy `usage-archive/` files. */
export const catalogTotalsFileName = (segmentId: string): string => `totals-${assertCanonicalObjectId(segmentId)}.json`;
/** Whether a store entry is named like an object this store creates: a segment prefix or a totals object. */
export const isStoreObjectName = (name: string): boolean => archiveSegmentIdOf(name) !== undefined
  || (name.startsWith("totals-") && name.endsWith(".json") && isCanonicalObjectId(name.slice(7, -5)));

/** Why a home cannot be bound or opened. Carries no path. */
export type ArchiveRefusalReason =
  /** Creation is Linux-only; other platforms never enter it. */
  | "unsupported-platform"
  /** The home or archive mount is not a local filesystem with working directory syncs and a stable birth time. */
  | "unqualified-storage"
  /** The caller does not hold the spend-ledger lease for this home. */
  | "not-owner"
  /** The archive directory does not exist; creating it is not part of binding. */
  | "archive-missing"
  /** A link, a non-directory, a wrong owner, loose permissions, an unreadable parent or an unsafe SQLite entry. */
  | "unsafe-path"
  /** A store directory or entry that no durable record of this code proves it created. */
  | "foreign-store"
  /** The recorded store directory or catalog is gone. */
  | "store-missing"
  /** A malformed marker or catalog, or records and directories that disagree. */
  | "binding-invalid"
  /** The home or archive directory is on a different mount, or is a different directory, than the marker records. */
  | "store-relocated"
  /** The store directory or catalog file is not the object the marker records, even when its bytes are identical. */
  | "store-replaced"
  /** A `creating` marker whose next step cannot be proved resumable; the refusal names the step. */
  | "creation-interrupted"
  /** SQLite needs to roll back a hot journal before the catalog can be read; only a lease-holding open does that. */
  | "rollback-required"
  /** The lease holder's rollback of a hot journal did not complete; the journal and database are left as SQLite left them. */
  | "rollback-failed"
  /** Another connection holds a lock on the catalog; the same call succeeds once it is released. */
  | "catalog-busy"
  /** The marker records a schema version this code does not read. A catalog is never migrated in place. */
  | "schema-unsupported";

/** The durable steps of creation, in order; each name is the boundary reached once the step is synced. */
export const ARCHIVE_CREATION_STEPS = [
  "marker-creating", "store-created", "store-recorded", "catalog-created", "catalog-recorded", "catalog-initialized", "bound",
] as const;
export type ArchiveCreationStep = (typeof ARCHIVE_CREATION_STEPS)[number];

/** Thrown inside the module and turned into a returned refusal at its boundary. */
export class ArchiveRefusalError extends Error {
  constructor(readonly reason: ArchiveRefusalReason, readonly step?: ArchiveCreationStep, readonly detail?: string) {
    super(`archive store refused: ${reason}`);
    this.name = "ArchiveRefusalError";
  }
}

/**
 * What names an object across restarts. `st_dev` is deliberately absent: btrfs allocates it anonymously
 * at mount time, so it can change across a reboot while inode numbers and birth times do not.
 */
export interface FileIdentity { readonly ino: string; readonly birthNs: string }
/** The mount-table line that covers a directory: where inside its filesystem it is rooted, and which one. */
export interface MountRecord { readonly root: string; readonly source: string; readonly fsType: string }
export interface DirectoryIdentity extends FileIdentity { readonly mount: MountRecord }
/** `store`, `catalog` and `live` are null until recorded (or, for `live`, when no ledger existed). */
export interface BindingIdentities {
  readonly home: DirectoryIdentity;
  readonly archive: DirectoryIdentity;
  readonly store: FileIdentity | null;
  readonly catalog: FileIdentity | null;
  readonly live: FileIdentity | null;
}
export interface BindingMarker {
  readonly format: 1;
  readonly state: "creating" | "bound";
  readonly storeId: string;
  readonly schemaVersion: number;
  readonly identities: BindingIdentities;
}

const digits = z.string().regex(/^\d+$/);
const fileIdentitySchema = z.object({ ino: digits, birthNs: digits }).strict();
const directoryIdentitySchema = z.object({
  ino: digits, birthNs: digits,
  mount: z.object({ root: z.string().min(1), source: z.string().min(1), fsType: z.string().min(1) }).strict(),
}).strict();
const markerSchema = z.object({
  format: z.literal(1),
  state: z.enum(["creating", "bound"]),
  storeId: z.string().regex(CANONICAL_ID),
  schemaVersion: z.number().int().positive(),
  identities: z.object({
    home: directoryIdentitySchema, archive: directoryIdentitySchema,
    store: fileIdentitySchema.nullable(), catalog: fileIdentitySchema.nullable(), live: fileIdentitySchema.nullable(),
  }).strict(),
}).strict();

export function newStoreId(): string {
  return randomUUID();
}

export function identityOf(stat: BigIntStats): FileIdentity {
  return { ino: stat.ino.toString(), birthNs: stat.birthtimeNs.toString() };
}

export function sameIdentity(left: FileIdentity | null, right: FileIdentity | null): boolean {
  if (left === null || right === null) return left === right;
  return left.ino === right.ino && left.birthNs === right.birthNs;
}

export function sameDirectoryIdentity(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
  return sameIdentity(left, right) && left.mount.root === right.mount.root
    && left.mount.source === right.mount.source && left.mount.fsType === right.mount.fsType;
}

/**
 * The directory's identity now. A mount the host cannot describe is not the recorded mount, so this
 * refuses as relocated; creation checks the mounts first and never reaches this without them.
 */
export function directoryIdentityOf(path: string, stat: BigIntStats): DirectoryIdentity {
  const mount = (probeForTests ?? hostProbe).mountOf(path, stat.dev);
  if (!mount) throw new ArchiveRefusalError("store-relocated");
  return { ...identityOf(stat), mount };
}

/**
 * Why an existing live ledger may not be bound or resolved on, or undefined when it may: it must be a regular, single-link
 * file this user owns, on the mount the home was bound on. The mount is looked up for the ledger's own path and device, so a
 * ledger that is itself a mount point (a bind-mounted file) is not taken for part of the home's filesystem.
 */
export function liveLedgerRefusal(ledgerPath: string, stat: BigIntStats, homeMount: MountRecord): ArchiveRefusalReason | undefined {
  if (!stat.isFile() || stat.nlink !== 1n || (typeof process.getuid === "function" && stat.uid !== BigInt(process.getuid()))) return "unsafe-path";
  try {
    const { mount } = directoryIdentityOf(ledgerPath, stat);
    return mount.root === homeMount.root && mount.source === homeMount.source && mount.fsType === homeMount.fsType ? undefined : "unqualified-storage";
  } catch {
    return "unqualified-storage";
  }
}

/**
 * Key order is fixed here, so the marker and the catalog's `store` row compare as strings. The catalog
 * file's own identity is not part of it: a file cannot name itself before it exists.
 */
export function canonicalIdentities(identities: BindingIdentities): string {
  const file = (identity: FileIdentity | null) => identity && { ino: identity.ino, birthNs: identity.birthNs };
  const directory = (identity: DirectoryIdentity) => ({
    ino: identity.ino, birthNs: identity.birthNs,
    mount: { root: identity.mount.root, source: identity.mount.source, fsType: identity.mount.fsType },
  });
  return JSON.stringify({
    home: directory(identities.home), archive: directory(identities.archive), store: file(identities.store), live: file(identities.live),
  });
}

export function markerText(marker: BindingMarker): string {
  return `${JSON.stringify(marker)}\n`;
}

/** The marker the text holds, or undefined for any text that is not exactly a valid marker. */
export function parseMarker(text: string): BindingMarker | undefined {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  const parsed = markerSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
}

/** The entry's own stat, undefined when nothing is there. Any other failure, such as an unreadable parent, refuses. */
export function lstatOrAbsent(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw new ArchiveRefusalError("unsafe-path");
  }
}

const ownedByThisUser = (stat: BigIntStats): boolean => process.platform === "win32" || stat.uid === BigInt(process.getuid!());
/** Windows reports every directory as 0o777 and every file as 0o666 whatever its ACL says, so permission bits judge only POSIX entries. */
const looserThan = (stat: BigIntStats, loose: bigint): boolean => process.platform !== "win32" && (stat.mode & loose) !== 0n;

/**
 * A real directory (never a link) owned by this user. `writableByOthers` rejects a parent another
 * user could swap an entry in; `private` also rejects group and world read access.
 */
export function assertOwnDirectory(stat: BigIntStats, strictness: "writableByOthers" | "private"): void {
  const loose = strictness === "private" ? 0o077n : 0o022n;
  if (stat.isSymbolicLink() || !stat.isDirectory() || !ownedByThisUser(stat) || looserThan(stat, loose)) {
    throw new ArchiveRefusalError("unsafe-path");
  }
}

/** A private regular file with one link, owned by this user. */
export function assertOwnFile(stat: BigIntStats, links = 1n): void {
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== links || !ownedByThisUser(stat) || looserThan(stat, 0o077n)) {
    throw new ArchiveRefusalError("unsafe-path");
  }
}

/** Read a marker through one descriptor that refuses a link at its name, so the checked file is the read file. */
export function readMarkerFile(path: string, stat: BigIntStats): string {
  // The link count is the caller's to judge: a crash between the first marker's link and its temp's unlink leaves two.
  assertOwnFile(stat, stat.nlink);
  if (stat.size > BigInt(MARKER_MAX_BYTES)) throw new ArchiveRefusalError("binding-invalid");
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new ArchiveRefusalError("unsafe-path");
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new ArchiveRefusalError("unsafe-path");
    const buffer = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function syncFile(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** The first marker's temp name, derived from the store id inside it so a later call can prove the temp is that marker's. */
export function markerTempName(storeId: string): string {
  return `${ARCHIVE_MARKER_FILENAME}.${storeId}.tmp`;
}

/** Write a complete, synced marker under `name` in the home and return its path. */
function writeMarkerTemp(home: string, name: string, text: string): string {
  const temp = join(home, name);
  const fd = openSync(temp, "wx", 0o600);
  try {
    let written = 0;
    const bytes = Buffer.from(text);
    while (written < bytes.length) written += writeSync(fd, bytes, written);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(temp);
    throw error;
  }
  closeSync(fd);
  return temp;
}

/**
 * Publish the first marker. A hard link fails with EEXIST when any entry holds the name, so a marker
 * that appeared meanwhile is never overwritten, and the link is complete from its first appearance.
 */
export function publishMarkerExclusive(home: string, marker: BindingMarker): void {
  const temp = writeMarkerTemp(home, markerTempName(marker.storeId), markerText(marker));
  try {
    linkSync(temp, join(home, ARCHIVE_MARKER_FILENAME));
  } catch (error) {
    if (errorCode(error) === "EEXIST") throw new ArchiveRefusalError("foreign-store");
    throw error;
  } finally {
    unlinkSync(temp);
  }
  syncDirectory(home);
}

/** Replace the marker atomically; the caller holds the lease, so nothing else is replacing it. */
export function replaceMarker(home: string, marker: BindingMarker): void {
  const temp = writeMarkerTemp(home, `${ARCHIVE_MARKER_FILENAME}.${randomUUID()}.tmp`, markerText(marker));
  try {
    renameSync(temp, join(home, ARCHIVE_MARKER_FILENAME));
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
  syncDirectory(home);
}

/** The probe's answers for the host: tests replace it, because they cannot change the platform or the mount table. */
export interface ArchiveStorageProbe {
  readonly platform: string;
  /** The mount-table line covering `path`, given the path's `st_dev` for the runtime match; undefined when it cannot say. */
  mountOf(path: string, dev: bigint): MountRecord | undefined;
}

/** Local filesystems whose directory syncs and rename ordering the creation sequence relies on. */
const QUALIFIED_FILESYSTEMS: ReadonlySet<string> = new Set(["ext4", "xfs", "btrfs", "zfs", "f2fs"]);
let probeForTests: ArchiveStorageProbe | null = null;

/** Test seam: replace the platform and mount-table answers; null restores the host's. */
export function setArchiveStorageProbeForTests(probe: ArchiveStorageProbe | null): void {
  probeForTests = probe;
}

function unescapeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/** Linux's `major:minor` encoding of a 64-bit `st_dev`. */
function deviceNumber(dev: bigint): string {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  return `${major}:${minor}`;
}

interface MountLine extends MountRecord { readonly mountPoint: string; readonly device: string }

const longestMount = (lines: readonly MountLine[]): MountLine | undefined =>
  // A later line for the same mount point is the one on top.
  lines.reduce<MountLine | undefined>((best, line) => (!best || line.mountPoint.length >= best.mountPoint.length ? line : best), undefined);

/**
 * The `/proc/self/mountinfo` line covering `path`: the longest mount point containing it whose device
 * equals the path's own `st_dev`, which separates stacked mounts. btrfs reports a subvolume's files
 * under an anonymous device that is not the line's, so a btrfs mount that no line matches by device
 * falls back to the longest containing mount point. The device is used here only, never stored.
 */
export function mountForPath(table: string, path: string, dev: bigint): MountRecord | undefined {
  const containing: MountLine[] = [];
  for (const line of table.split("\n")) {
    const fields = line.split(" ");
    const separator = fields.indexOf("-");
    if (fields.length < 7 || separator < 6 || fields.length < separator + 3) continue;
    const mountPoint = unescapeMountField(fields[4]!);
    if (mountPoint !== "/" && path !== mountPoint && !path.startsWith(`${mountPoint}/`)) continue;
    containing.push({
      mountPoint, device: fields[2]!, root: unescapeMountField(fields[3]!), fsType: fields[separator + 1]!,
      source: unescapeMountField(fields[separator + 2]!),
    });
  }
  const matched = longestMount(containing.filter(line => line.device === deviceNumber(dev)));
  const chosen = matched ?? (longestMount(containing)?.fsType === "btrfs" ? longestMount(containing) : undefined);
  return chosen && { root: chosen.root, source: chosen.source, fsType: chosen.fsType };
}

const hostProbe: ArchiveStorageProbe = {
  platform: process.platform,
  mountOf(path, dev) {
    let table: string;
    try { table = readFileSync("/proc/self/mountinfo", "utf8"); } catch { return undefined; }
    return mountForPath(table, path, dev);
  },
};

/**
 * Refuse unless creation may start: Linux, a qualified local filesystem under both the home and the
 * archive, a directory sync that works on each, and a nonzero birth time that identities can rely on.
 * Nothing is written. The two directories may share one filesystem and one `st_dev`; the mount roots
 * the marker records are what later tell a substituted mount apart. Returns each directory's identity.
 */
export function assertArchiveStorageQualified(
  home: { path: string; stat: BigIntStats },
  archive: { path: string; stat: BigIntStats },
): { home: DirectoryIdentity; archive: DirectoryIdentity } {
  const probe = probeForTests ?? hostProbe;
  if (probe.platform !== "linux") throw new ArchiveRefusalError("unsupported-platform");
  const identities = [home, archive].map(directory => {
    const mount = probe.mountOf(directory.path, directory.stat.dev);
    if (!mount || !QUALIFIED_FILESYSTEMS.has(mount.fsType) || directory.stat.birthtimeNs <= 0n) {
      throw new ArchiveRefusalError("unqualified-storage");
    }
    try { syncDirectory(directory.path); } catch { throw new ArchiveRefusalError("unqualified-storage"); }
    return { ...identityOf(directory.stat), mount };
  });
  return { home: identities[0]!, archive: identities[1]! };
}

/** Whether the file starts with a SQLite header whose format versions say write-ahead logging. */
export function hasWalHeader(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return false;
  }
  try {
    const header = Buffer.alloc(100);
    const read = readSync(fd, header, 0, header.length, 0);
    return read === header.length && header.toString("latin1", 0, 16) === "SQLite format 3\0" && (header[18] === 2 || header[19] === 2);
  } finally {
    closeSync(fd);
  }
}

/** SQLite's header must name a database that is not in WAL mode: read and write format versions both 1. */
export function assertRollbackJournalHeader(path: string): void {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new ArchiveRefusalError("unsafe-path");
  }
  try {
    const header = Buffer.alloc(100);
    const read = readSync(fd, header, 0, header.length, 0);
    if (read !== header.length || header.toString("latin1", 0, 16) !== "SQLite format 3\0" || header[18] !== 1 || header[19] !== 1) {
      throw new ArchiveRefusalError("binding-invalid");
    }
  } finally {
    closeSync(fd);
  }
}
