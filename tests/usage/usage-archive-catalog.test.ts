import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { trimDescribe, trimTest } from "../helpers/archive-host";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync,
  statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireSpendLedgerOwner, mintSpendLedgerStorage, type SpendLedgerOwnerLease } from "../../src/lib/spend-ledger-owner";
import {
  ARCHIVE_CREATION_STEPS, mountForPath, setArchiveStorageProbeForTests, type ArchiveCreationStep, type ArchiveRefusalReason,
  type MountRecord,
} from "../../src/usage/archive-binding";
import {
  advanceArchiveCreation, ArchiveCatalogError, bindArchiveStore, inspectArchiveBinding, openArchiveCatalog,
  type ArchiveBindingState, type BoundArchiveBinding, type UsageOwnerTicket,
} from "../../src/usage/archive-catalog";
import { CATALOG_DDL } from "../../src/usage/archive-catalog-schema";
import { readArchiveListing } from "../../src/usage/archive-query";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
let previousHome: string | undefined;
let lease: SpendLedgerOwnerLease | undefined;
const archiveDirectory = (): string => join(home, "usage-archive");
const storeDirectory = (): string => join(archiveDirectory(), ".opencodex-usage-store");
const catalogPath = (): string => join(storeDirectory(), "catalog.sqlite");
const markerPath = (): string => join(home, "usage-store.json");
const legacyBytes = Buffer.from('{"requestId":"legacy"}\n');

/** Two mounts of one local filesystem, as the hub's two volumes are; `overrides` change what the mount table says. */
function useLinuxStorage(overrides: { home?: Partial<MountRecord>; archive?: Partial<MountRecord>; platform?: string } = {}): void {
  setArchiveStorageProbeForTests({
    platform: overrides.platform ?? "linux",
    mountOf: path => (path === archiveDirectory()
      ? { root: "/vol/archive", source: "/dev/test", fsType: "ext4", ...overrides.archive }
      : { root: "/vol/home", source: "/dev/test", fsType: "ext4", ...overrides.home }),
  });
}

function ticket(): UsageOwnerTicket {
  return mintSpendLedgerStorage("usage-store.json");
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocx-archive-catalog-")));
  process.env.OPENCODEX_HOME = home;
  mkdirSync(archiveDirectory());
  writeFileSync(join(archiveDirectory(), "2026-11-01T08-30-00.000Z_1-23.jsonl"), legacyBytes);
  lease = acquireSpendLedgerOwner(home);
  useLinuxStorage();
});

afterEach(() => {
  setArchiveStorageProbeForTests(null);
  lease?.release();
  lease = undefined;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

/** Every entry under `root` with its type, bytes, link target and inode, so any create, write, delete or swap shows. */
function snapshot(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const name = `${prefix}${entry.name}`;
      const ino = statSync(path, { bigint: true }).ino;
      if (entry.isSymbolicLink()) entries[name] = `link:${readlinkSync(path)}`;
      else if (entry.isDirectory()) { entries[`${name}/`] = `dir:${ino}`; walk(path, `${name}/`); }
      else entries[name] = `${ino}:${readFileSync(path).toString("base64")}`;
    }
  };
  walk(root, "");
  return entries;
}

const refused = (reason: ArchiveRefusalReason, step?: ArchiveCreationStep, detail?: string): ArchiveBindingState =>
  ({ state: "refused", reason, ...(step ? { step } : {}), ...(detail ? { detail } : {}) });
const STORE_NAME = ".opencodex-usage-store";

function bound(state: ArchiveBindingState): BoundArchiveBinding {
  if (state.state !== "bound") throw new Error(`expected a bound binding, got ${JSON.stringify(state)}`);
  return state;
}

function readMarker(): { state: string; storeId: string; identities: { store: unknown } } {
  return JSON.parse(readFileSync(markerPath(), "utf8")) as { state: string; storeId: string; identities: { store: unknown } };
}

function catalogRows(): { tables: string[]; storeId: string; schemaVersion: number } {
  const db = new Database(catalogPath(), { readonly: true });
  try {
    const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(row => row.name);
    const row = db.query<{ store_id: string; schema_version: number }, []>("SELECT store_id, schema_version FROM store").get()!;
    return { tables, storeId: row.store_id, schemaVersion: row.schema_version };
  } finally { db.close(); }
}

describe("binding a home to an archive store", () => {
  trimTest("exclusive creation binds both locations to one store id and leaves the legacy archive alone", () => {
    expect(inspectArchiveBinding(home)).toEqual({ state: "unbound" });
    const legacyBefore = snapshot(archiveDirectory());

    const binding = bound(bindArchiveStore(home, ticket()));

    const marker = readMarker();
    expect(marker.state).toBe("bound");
    expect(marker.storeId).toBe(binding.storeId);
    expect(catalogRows()).toEqual({
      tables: ["live", "pending_deletion", "segments", "store", "totals", "trim_object", "trim_operation", "trim_receipt"], storeId: binding.storeId, schemaVersion: 5,
    });
    expect(readdirSync(storeDirectory())).toEqual(["catalog.sqlite"]);
    expect(readdirSync(home).filter(name => name.startsWith("usage-store"))).toEqual(["usage-store.json"]);
    const legacyAfter = Object.fromEntries(Object.entries(snapshot(archiveDirectory())).filter(([name]) => !name.startsWith(".opencodex-usage-store")));
    expect(legacyAfter).toEqual(legacyBefore);
    expect(statSync(storeDirectory()).mode & 0o077).toBe(0);
    expect(statSync(catalogPath()).mode & 0o077).toBe(0);

    const before = snapshot(home);
    expect(bindArchiveStore(home, ticket())).toEqual(binding);
    expect(inspectArchiveBinding(home)).toEqual(binding);
    expect(snapshot(home)).toEqual(before);
  });

  trimTest("the legacy archive listing ignores the store directory", async () => {
    bound(bindArchiveStore(home, ticket()));
    const listing = await readArchiveListing(home);
    expect(listing.segments.map(segment => segment.name)).toEqual(["2026-11-01T08-30-00.000Z_1-23.jsonl"]);
    expect(listing.ambiguous).toEqual([]);
  });

  trimTest("an empty directory at the store name and a redirected parent are refused and untouched", () => {
    mkdirSync(storeDirectory());
    const withForeignDirectory = snapshot(home);
    expect(inspectArchiveBinding(home)).toEqual(refused("foreign-store", undefined, STORE_NAME));
    expect(bindArchiveStore(home, ticket())).toEqual(refused("foreign-store", undefined, STORE_NAME));
    expect(snapshot(home)).toEqual(withForeignDirectory);
    expect(existsSync(markerPath())).toBe(false);
    removeTreeWithRetry(storeDirectory());

    // The archive directory redirected elsewhere: the target must stay empty and no marker appears.
    const elsewhere = mkdtempSync(join(tmpdir(), "ocx-archive-redirect-"));
    try {
      const archive = archiveDirectory();
      renameSync(archive, `${archive}.real`);
      symlinkSync(elsewhere, archive);
      expect(inspectArchiveBinding(home)).toEqual(refused("unsafe-path"));
      expect(bindArchiveStore(home, ticket())).toEqual(refused("unsafe-path"));
      expect(readdirSync(elsewhere)).toEqual([]);
      expect(existsSync(markerPath())).toBe(false);
    } finally { removeTreeWithRetry(elsewhere); }
  });

  trimTest("a link at the store name is refused and its target untouched", () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "ocx-archive-redirect-"));
    try {
      symlinkSync(elsewhere, storeDirectory());
      expect(bindArchiveStore(home, ticket())).toEqual(refused("foreign-store", undefined, STORE_NAME));
      expect(readdirSync(elsewhere)).toEqual([]);
      expect(existsSync(markerPath())).toBe(false);
    } finally { removeTreeWithRetry(elsewhere); }
  });

  test("an unsupported platform, an unqualified filesystem, a missing archive and a stale ticket write nothing", () => {
    const before = snapshot(home);
    useLinuxStorage({ platform: "win32" });
    expect(bindArchiveStore(home, ticket())).toEqual(refused("unsupported-platform"));
    useLinuxStorage({ archive: { fsType: "overlay" } });
    expect(bindArchiveStore(home, ticket())).toEqual(refused("unqualified-storage"));
    setArchiveStorageProbeForTests({ platform: "linux", mountOf: () => undefined });
    expect(bindArchiveStore(home, ticket())).toEqual(refused("unqualified-storage"));
    expect(snapshot(home)).toEqual(before);

    useLinuxStorage();
    const stale = ticket();
    lease?.release();
    lease = undefined;
    const afterRelease = snapshot(home);
    expect(bindArchiveStore(home, stale)).toEqual(refused("not-owner"));
    expect(snapshot(home)).toEqual(afterRelease);

    lease = acquireSpendLedgerOwner(home);
    removeTreeWithRetry(archiveDirectory());
    const withoutArchive = snapshot(home);
    expect(bindArchiveStore(home, ticket())).toEqual(refused("archive-missing"));
    expect(snapshot(home)).toEqual(withoutArchive);
  });

  trimTest("the marker records inodes, birth times and mount lines and never a device number", () => {
    bound(bindArchiveStore(home, ticket()));
    const text = readFileSync(markerPath(), "utf8");
    expect(text).not.toMatch(/"(?:st_)?dev"/);
    expect(JSON.parse(text).identities.home.mount).toEqual({ root: "/vol/home", source: "/dev/test", fsType: "ext4" });
    expect(JSON.parse(text).identities.archive.mount).toEqual({ root: "/vol/archive", source: "/dev/test", fsType: "ext4" });
    expect(Object.keys(JSON.parse(text).identities.catalog).sort()).toEqual(["birthNs", "ino"]);
  });
});

describe("the mount table line that covers a path", () => {
  const table = [
    "30 1 8:3 / / rw - ext4 /dev/sda3 rw",
    "40 30 0:38 /root/var/lib/docker/volumes/hub_ocx-state/_data /data/state rw - btrfs /dev/nvme0n1p3 rw",
    "41 30 0:38 /root/var/lib/docker/volumes/hub_ocx-usage-archive/_data /data/state/usage-archive rw - btrfs /dev/nvme0n1p3 rw",
    "50 30 8:17 /sub /mnt/disk\\040one rw - xfs /dev/sdb1 rw",
    "51 50 8:33 / /mnt/disk\\040one/nested rw - ext4 /dev/sdc1 rw",
    "52 51 8:49 / /mnt/disk\\040one/nested rw - zfs pool/data rw",
  ].join("\n");

  test("btrfs reports a device the line does not carry, and the same record comes back whatever st_dev is", () => {
    for (const dev of [39n, 40n, 7n]) {
      expect(mountForPath(table, "/data/state/usage-archive", dev)).toEqual({
        root: "/root/var/lib/docker/volumes/hub_ocx-usage-archive/_data", source: "/dev/nvme0n1p3", fsType: "btrfs",
      });
    }
    expect(mountForPath(table, "/data/state", 39n)?.root).toBe("/root/var/lib/docker/volumes/hub_ocx-state/_data");
  });

  test("stacked mounts are told apart by device, and an unmatched non-btrfs device is not guessed", () => {
    const device = (major: number, minor: number): bigint => BigInt((major << 8) | (minor & 0xff) | ((minor & ~0xff) << 12));
    expect(mountForPath(table, "/mnt/disk one/nested/x", device(8, 33))).toEqual({ root: "/", source: "/dev/sdc1", fsType: "ext4" });
    expect(mountForPath(table, "/mnt/disk one/nested/x", device(8, 49))).toEqual({ root: "/", source: "pool/data", fsType: "zfs" });
    expect(mountForPath(table, "/mnt/disk one/y", device(8, 17))).toEqual({ root: "/sub", source: "/dev/sdb1", fsType: "xfs" });
    expect(mountForPath(table, "/mnt/disk one/y", device(9, 99))).toBeUndefined();
  });
});

trimDescribe("interrupted creation", () => {
  test("a creating marker resumes the sequence and keeps its store id", () => {
    expect(advanceArchiveCreation(home, ticket(), "marker-creating")).toMatchObject({ state: "creating", next: "create-store" });
    const marker = readMarker();
    expect(marker).toMatchObject({ state: "creating", identities: { store: null } });
    expect(existsSync(storeDirectory())).toBe(false);

    const binding = bound(bindArchiveStore(home, ticket()));
    expect(binding.storeId).toBe(marker.storeId);
  });

  test("a store directory whose identity was never recorded is refused and preserved, not adopted", () => {
    expect(advanceArchiveCreation(home, ticket(), "store-created")).toEqual(refused("creation-interrupted", "store-created", STORE_NAME));
    const before = snapshot(home);
    expect(readMarker().identities.store).toBeNull();
    expect(readdirSync(storeDirectory())).toEqual([]);

    expect(bindArchiveStore(home, ticket())).toEqual(refused("creation-interrupted", "store-created", STORE_NAME));
    expect(inspectArchiveBinding(home)).toEqual(refused("creation-interrupted", "store-created", STORE_NAME));
    expect(snapshot(home)).toEqual(before);
  });

  test("a recorded store directory resumes into the catalog and keeps its directory", () => {
    expect(advanceArchiveCreation(home, ticket(), "store-recorded")).toMatchObject({ state: "creating", next: "create-catalog" });
    const marker = readMarker();
    const ino = statSync(storeDirectory(), { bigint: true }).ino;
    expect(existsSync(catalogPath())).toBe(false);

    const binding = bound(bindArchiveStore(home, ticket()));
    expect(binding.storeId).toBe(marker.storeId);
    expect(statSync(storeDirectory(), { bigint: true }).ino).toBe(ino);
    expect(catalogRows().storeId).toBe(marker.storeId);
  });

  test("a finished catalog under a creating marker is bound without being rewritten", () => {
    expect(advanceArchiveCreation(home, ticket(), "catalog-initialized")).toMatchObject({ state: "creating", next: "mark-bound" });
    const catalogBefore = readFileSync(catalogPath());
    const marker = readMarker();
    expect(marker.state).toBe("creating");

    const binding = bound(bindArchiveStore(home, ticket()));
    expect(binding.storeId).toBe(marker.storeId);
    expect(readMarker().state).toBe("bound");
    expect(readFileSync(catalogPath()).equals(catalogBefore)).toBe(true);
  });

  test("every boundary of the sequence is reachable and a fresh call resumes or refuses exactly where ownership is unrecorded", () => {
    const unrecorded: Partial<Record<ArchiveCreationStep, ArchiveCreationStep>> = { "store-created": "store-created", "catalog-created": "catalog-created" };
    for (const step of ARCHIVE_CREATION_STEPS.slice(0, -1)) {
      expect(advanceArchiveCreation(home, ticket(), step).state).not.toBe("unbound");
      expect(inspectArchiveBinding(home).state).not.toBe("unbound");
      const refusedAt = unrecorded[step];
      if (refusedAt) {
        expect(bindArchiveStore(home, ticket())).toMatchObject({ state: "refused", reason: "creation-interrupted", step: refusedAt });
      } else {
        expect(bindArchiveStore(home, ticket()).state).toBe("bound");
      }
      removeTreeWithRetry(storeDirectory());
      removeTreeWithRetry(markerPath());
    }
  });

  test("a recorded store directory replaced by another is never adopted", () => {
    advanceArchiveCreation(home, ticket(), "store-recorded");
    renameSync(storeDirectory(), `${storeDirectory()}.moved`);
    mkdirSync(storeDirectory(), { mode: 0o700 });
    const before = snapshot(home);

    expect(inspectArchiveBinding(home)).toEqual(refused("store-replaced"));
    expect(bindArchiveStore(home, ticket())).toEqual(refused("store-replaced"));
    expect(snapshot(home)).toEqual(before);
  });

  test("the first marker's link without its temp unlink resumes when both names are one inode", () => {
    advanceArchiveCreation(home, ticket(), "marker-creating");
    const marker = readMarker();
    const temp = join(home, `usage-store.json.${marker.storeId}.tmp`);
    linkSync(markerPath(), temp);
    expect(statSync(markerPath()).nlink).toBe(2);
    const before = snapshot(home);

    expect(inspectArchiveBinding(home)).toMatchObject({ state: "creating", next: "create-store" });
    expect(snapshot(home)).toEqual(before);

    const binding = bound(bindArchiveStore(home, ticket()));
    expect(binding.storeId).toBe(marker.storeId);
    expect(existsSync(temp)).toBe(false);
    expect(statSync(markerPath()).nlink).toBe(1);
  });

  test("a second name that is not the marker's own temp, or is another inode, stays refused with both files untouched", () => {
    advanceArchiveCreation(home, ticket(), "marker-creating");
    const marker = readMarker();
    const temp = join(home, `usage-store.json.${marker.storeId}.tmp`);
    // Another name for the marker, while the derived temp name holds an unrelated file.
    linkSync(markerPath(), join(home, "other-name"));
    writeFileSync(temp, "unrelated", { mode: 0o600 });
    const before = snapshot(home);

    expect(inspectArchiveBinding(home)).toEqual(refused("creation-interrupted", "marker-creating"));
    expect(bindArchiveStore(home, ticket())).toEqual(refused("creation-interrupted", "marker-creating"));
    expect(snapshot(home)).toEqual(before);
    expect(readFileSync(temp, "utf8")).toBe("unrelated");
  });

  /** A scratch SQLite file, as bytes, built by `build`. */
  function sqliteBytes(build: (db: Database) => void): Buffer {
    const scratch = mkdtempSync(join(tmpdir(), "ocx-archive-scratch-"));
    try {
      const db = new Database(join(scratch, "scratch.sqlite"));
      build(db);
      db.close();
      return readFileSync(join(scratch, "scratch.sqlite"));
    } finally { removeTreeWithRetry(scratch); }
  }
  const noTables = (): Buffer => sqliteBytes(db => db.exec("CREATE TABLE gone (a INTEGER); DROP TABLE gone; VACUUM"));
  /** Replace the catalog's bytes through its own inode, so its identity stays what the marker recorded. */
  const plantInPlace = (bytes: Buffer | string): void => writeFileSync(catalogPath(), bytes);
  const operatorDetail = expect.stringContaining("remove that one file by hand");

  test.each([
    ["created by this sequence but not yet recorded", "catalog-created", () => undefined],
    ["a planted empty file", "store-recorded", () => writeFileSync(catalogPath(), "", { mode: 0o600 })],
    ["a planted SQLite file holding no tables", "store-recorded", () => writeFileSync(catalogPath(), noTables(), { mode: 0o600 })],
  ] as const)("a catalog file no record names (%s) is refused untouched, with what the operator does", (_name, stopAfter, plant) => {
    advanceArchiveCreation(home, ticket(), stopAfter);
    plant();
    expect(readdirSync(storeDirectory())).toEqual(["catalog.sqlite"]);
    const before = snapshot(home);
    const refusedState = { state: "refused", reason: "creation-interrupted", step: "catalog-created", detail: operatorDetail };

    expect(inspectArchiveBinding(home)).toMatchObject(refusedState);
    expect(bindArchiveStore(home, ticket())).toMatchObject(refusedState);
    expect(snapshot(home)).toEqual(before);

    // The operator removes that one file and creation continues in the same store directory.
    const ino = statSync(storeDirectory(), { bigint: true }).ino;
    removeTreeWithRetry(catalogPath());
    const binding = bound(bindArchiveStore(home, ticket()));
    expect(statSync(storeDirectory(), { bigint: true }).ino).toBe(ino);
    expect(catalogRows().storeId).toBe(binding.storeId);
  });

  test.each([
    ["a zero-byte file", () => undefined],
    ["a SQLite file holding no tables", () => plantInPlace(noTables())],
    ["a zero-byte file beside a leftover rollback journal", () => writeFileSync(`${catalogPath()}-journal`, "", { mode: 0o600 })],
  ] as const)("the recorded catalog, %s, is initialized in place and never deleted", (_name, plant) => {
    advanceArchiveCreation(home, ticket(), "catalog-recorded");
    plant();
    const identity = readMarker().identities as { catalog: { ino: string } };
    expect(String(statSync(catalogPath(), { bigint: true }).ino)).toBe(identity.catalog.ino);
    expect(inspectArchiveBinding(home)).toMatchObject({ state: "creating", next: "initialize-catalog" });

    const binding = bound(bindArchiveStore(home, ticket()));
    expect(String(statSync(catalogPath(), { bigint: true }).ino)).toBe(identity.catalog.ino);
    expect(catalogRows().storeId).toBe(binding.storeId);
    expect(readdirSync(storeDirectory())).toEqual(["catalog.sqlite"]);
  });

  test("a file at the catalog name with another inode than the recorded one is refused untouched", () => {
    advanceArchiveCreation(home, ticket(), "catalog-recorded");
    renameSync(catalogPath(), join(home, "moved-catalog"));
    writeFileSync(catalogPath(), "", { mode: 0o600 });
    const before = snapshot(home);

    expect(inspectArchiveBinding(home)).toEqual(refused("store-replaced"));
    expect(bindArchiveStore(home, ticket())).toEqual(refused("store-replaced"));
    expect(snapshot(home)).toEqual(before);
  });

  test("the recorded catalog holding tables that do not match is refused and untouched", () => {
    advanceArchiveCreation(home, ticket(), "catalog-recorded");
    plantInPlace(sqliteBytes(db => db.exec("CREATE TABLE foreign_notes (a TEXT)")));
    const before = snapshot(home);

    expect(inspectArchiveBinding(home)).toEqual(refused("binding-invalid"));
    expect(bindArchiveStore(home, ticket())).toEqual(refused("binding-invalid"));
    expect(snapshot(home)).toEqual(before);
  });

  test.each([
    ["a file of 1 to 99 bytes", () => plantInPlace("not a database")],
    ["a database cut off after its header", () => plantInPlace(sqliteBytes(db => db.exec("CREATE TABLE t (a TEXT); INSERT INTO t VALUES (zeroblob(20000))")).subarray(0, 150))],
  ] as const)("the recorded catalog, %s, is an interrupted creation naming its step, never empty", (_name, plant) => {
    advanceArchiveCreation(home, ticket(), "catalog-recorded");
    plant();
    const before = snapshot(home);

    expect(inspectArchiveBinding(home)).toEqual(refused("creation-interrupted", "catalog-initialized"));
    expect(bindArchiveStore(home, ticket())).toEqual(refused("creation-interrupted", "catalog-initialized"));
    expect(snapshot(home)).toEqual(before);
  });

  test("a stray entry in the store of an interrupted creation names the step", () => {
    advanceArchiveCreation(home, ticket(), "store-recorded");
    writeFileSync(join(storeDirectory(), "operator.txt"), "x");
    const before = snapshot(home);

    expect(bindArchiveStore(home, ticket())).toEqual(refused("creation-interrupted", "catalog-created", "operator.txt"));
    expect(snapshot(home)).toEqual(before);
  });

  /**
   * A real hot journal: a transaction that spilled pages to the database file and wrote its journal is
   * copied before it commits, into the catalog's own inode and a private `-journal`. (`cache_spill = 1`
   * forces the spill; SQLite's default threshold is 20000 pages.) The original rolls back and is discarded.
   */
  function plantHotJournal(write: (db: Database) => void): void {
    const scratch = mkdtempSync(join(tmpdir(), "ocx-archive-hot-"));
    try {
      const scratchPath = join(scratch, "scratch.sqlite");
      writeFileSync(scratchPath, readFileSync(catalogPath()), { mode: 0o600 });
      const db = new Database(scratchPath, { readwrite: true });
      db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA cache_size = 8; PRAGMA cache_spill = 1");
      db.exec("BEGIN");
      write(db);
      const database = readFileSync(scratchPath);
      const journal = readFileSync(`${scratchPath}-journal`);
      db.exec("ROLLBACK");
      db.close();
      writeFileSync(catalogPath(), database);
      writeFileSync(`${catalogPath()}-journal`, journal, { mode: 0o600 });
    } finally { removeTreeWithRetry(scratch); }
  }
  const spillRows = (db: Database): void => {
    const insert = db.query("INSERT INTO trim_object (object_id, op_id, role) VALUES (?, ?, 'prefix')");
    for (let index = 0; index < 5000; index += 1) insert.run(`uncommitted-${index}`, "x".repeat(2000));
  };

  test("a hot rollback journal is rollback-required to read-only inspection and open, which write nothing", () => {
    const binding = bound(bindArchiveStore(home, ticket()));
    plantHotJournal(spillRows);
    expect(readdirSync(storeDirectory()).sort()).toEqual(["catalog.sqlite", "catalog.sqlite-journal"]);
    const before = snapshot(home);

    expect(inspectArchiveBinding(home)).toEqual(refused("rollback-required"));
    expect(() => openArchiveCatalog(binding, "read-only")).toThrow(expect.objectContaining({ reason: "rollback-required" }));
    expect(snapshot(home)).toEqual(before);
  });

  test("an owner open rolls a hot journal back, leaving the committed content and no journal", () => {
    const binding = bound(bindArchiveStore(home, ticket()));
    const raw = new Database(catalogPath());
    raw.exec("INSERT INTO trim_object (object_id, op_id, role) VALUES ('committed', 'op', 'prefix')");
    raw.close();
    plantHotJournal(spillRows);

    openArchiveCatalog(binding, "owner").close();
    const reread = new Database(catalogPath(), { readonly: true });
    try {
      expect(reread.query("SELECT object_id, op_id FROM trim_object").all()).toEqual([{ object_id: "committed", op_id: "op" }]);
    } finally { reread.close(); }
    expect(readdirSync(storeDirectory())).toEqual(["catalog.sqlite"]);
    expect(catalogRows().storeId).toBe(binding.storeId);
    expect(inspectArchiveBinding(home)).toEqual(binding);
  });

  test("a bind rolls a hot journal back before it confirms the binding", () => {
    const binding = bound(bindArchiveStore(home, ticket()));
    plantHotJournal(spillRows);
    expect(inspectArchiveBinding(home)).toEqual(refused("rollback-required"));

    expect(bindArchiveStore(home, ticket())).toEqual(binding);
    expect(readdirSync(storeDirectory())).toEqual(["catalog.sqlite"]);
  });

  test("an owner open of a hot journal needs the lease", () => {
    const binding = bound(bindArchiveStore(home, ticket()));
    plantHotJournal(spillRows);
    lease?.release();
    lease = undefined;
    const before = snapshot(home);

    expect(() => openArchiveCatalog(binding, "owner")).toThrow(expect.objectContaining({ reason: "not-owner" }));
    expect(snapshot(home)).toEqual(before);
  });

  test("a hot journal under a creating marker is rolled back before the in-place initialization", () => {
    advanceArchiveCreation(home, ticket(), "catalog-recorded");
    plantHotJournal(db => {
      db.exec("CREATE TABLE t (a TEXT)");
      db.exec("INSERT INTO t SELECT zeroblob(2000) FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000) SELECT i FROM n)");
    });
    expect(inspectArchiveBinding(home)).toEqual(refused("rollback-required"));

    const binding = bound(bindArchiveStore(home, ticket()));
    expect(catalogRows().storeId).toBe(binding.storeId);
    expect(readdirSync(storeDirectory())).toEqual(["catalog.sqlite"]);
  });
});

trimDescribe("a binding that is wrong is never treated as unbound", () => {
  test.each([
    ["a marker that is not JSON", () => writeFileSync(markerPath(), "{not json", { mode: 0o600 }), "binding-invalid"],
    ["a marker with an unknown field", () => writeFileSync(markerPath(), JSON.stringify({ ...readMarker(), extra: 1 }), { mode: 0o600 }), "binding-invalid"],
    ["a marker naming another store id", () => writeFileSync(markerPath(), JSON.stringify({ ...readMarker(), storeId: "11111111-1111-4111-8111-111111111111" }), { mode: 0o600 }), "binding-invalid"],
    ["a marker readable by others", () => chmodSync(markerPath(), 0o644), "unsafe-path"],
    ["a marker of the previous schema version", () => writeFileSync(markerPath(), JSON.stringify({ ...readMarker(), schemaVersion: 2 }), { mode: 0o600 }), "schema-unsupported"],
    ["a missing marker beside a store", () => removeTreeWithRetry(markerPath()), "foreign-store", STORE_NAME],
    ["a missing store directory", () => removeTreeWithRetry(storeDirectory()), "store-missing"],
    ["a missing catalog", () => removeTreeWithRetry(catalogPath()), "store-missing"],
    ["a foreign entry in the store", () => writeFileSync(join(storeDirectory(), "operator.txt"), "x"), "foreign-store", "operator.txt"],
    ["a link planted as the SQLite rollback journal", () => symlinkSync(markerPath(), `${catalogPath()}-journal`), "unsafe-path"],
    ["a store directory open to others", () => chmodSync(storeDirectory(), 0o755), "unsafe-path"],
    ["a catalog of another store", () => {
      const db = new Database(catalogPath());
      db.exec("UPDATE store SET store_id = '11111111-1111-4111-8111-111111111111'");
      db.close();
    }, "binding-invalid"],
    ["a byte-identical catalog copied over the original", () => {
      writeFileSync(`${catalogPath()}.copy`, readFileSync(catalogPath()), { mode: 0o600 });
      renameSync(`${catalogPath()}.copy`, catalogPath());
    }, "store-replaced"],
    ["a catalog switched to write-ahead logging", () => {
      const db = new Database(catalogPath());
      db.exec("PRAGMA journal_mode = WAL");
      db.close();
    }, "binding-invalid"],
    ["a stray write-ahead log file", () => writeFileSync(`${catalogPath()}-wal`, "", { mode: 0o600 }), "unsafe-path"],
    ["a stray shared-memory file", () => writeFileSync(`${catalogPath()}-shm`, "", { mode: 0o600 }), "unsafe-path"],
    ["a catalog with a trigger added", () => {
      const db = new Database(catalogPath());
      db.exec("CREATE TRIGGER t AFTER INSERT ON segments BEGIN SELECT 1; END");
      db.close();
    }, "binding-invalid"],
    ["a generated column added to a table", () => {
      const db = new Database(catalogPath());
      db.exec("ALTER TABLE segments ADD COLUMN doubled INTEGER GENERATED ALWAYS AS (bytes * 2) VIRTUAL");
      db.close();
    }, "binding-invalid"],
    ["a table named sqlite followed by a letter", () => {
      const db = new Database(catalogPath());
      db.exec("CREATE TABLE sqliteX (a TEXT)");
      db.close();
    }, "binding-invalid"],
    ["an index named sqlite followed by a letter", () => {
      const db = new Database(catalogPath());
      db.exec("CREATE INDEX sqliteIdx ON segments (sha256)");
      db.close();
    }, "binding-invalid"],
    ["a view named sqlite followed by a digit", () => {
      const db = new Database(catalogPath());
      db.exec("CREATE VIEW sqlite1 AS SELECT id FROM segments");
      db.close();
    }, "binding-invalid"],
    ["a trigger named sqlite followed by a letter", () => {
      const db = new Database(catalogPath());
      db.exec("CREATE TRIGGER sqliteTrig AFTER INSERT ON segments BEGIN SELECT 1; END");
      db.close();
    }, "binding-invalid"],
    ["a catalog with an extra table", () => {
      const db = new Database(catalogPath());
      db.exec("CREATE TABLE extra (a TEXT)");
      db.close();
    }, "binding-invalid"],
  ] as const)("%s", (_name, damage, reason, ...rest: unknown[]) => {
    const detail = typeof rest[0] === "string" ? rest[0] : undefined;
    bound(bindArchiveStore(home, ticket()));
    damage();
    const before = snapshot(home);

    expect(inspectArchiveBinding(home)).toEqual(refused(reason, undefined, detail));
    expect(bindArchiveStore(home, ticket())).toEqual(refused(reason, undefined, detail));
    expect(snapshot(home)).toEqual(before);
  });

  test("a swapped archive mount or store mount is not the recorded one, even holding a byte-identical catalog", () => {
    const binding = bound(bindArchiveStore(home, ticket()));
    const catalogBytes = readFileSync(catalogPath());

    renameSync(storeDirectory(), `${storeDirectory()}.old`);
    mkdirSync(storeDirectory(), { mode: 0o700 });
    writeFileSync(catalogPath(), catalogBytes, { mode: 0o600 });
    expect(inspectArchiveBinding(home)).toEqual(refused("store-replaced"));
    expect(() => openArchiveCatalog(binding, "read-only")).toThrow(ArchiveCatalogError);
    removeTreeWithRetry(storeDirectory());
    renameSync(`${storeDirectory()}.old`, storeDirectory());
    expect(inspectArchiveBinding(home)).toEqual(binding);

    renameSync(archiveDirectory(), `${archiveDirectory()}.old`);
    mkdirSync(archiveDirectory());
    mkdirSync(storeDirectory(), { mode: 0o700 });
    writeFileSync(catalogPath(), catalogBytes, { mode: 0o600 });
    expect(inspectArchiveBinding(home)).toEqual(refused("store-relocated"));
    expect(bindArchiveStore(home, ticket())).toEqual(refused("store-relocated"));
  });

  test.each([
    ["the home on a mount with another root", { home: { root: "/vol/elsewhere" } }],
    ["the home on another source device", { home: { source: "/dev/other" } }],
    ["the archive on a mount with another root", { archive: { root: "/vol/elsewhere" } }],
    ["the archive on another filesystem type", { archive: { fsType: "xfs" } }],
  ] as const)("%s is relocated, not adopted or repaired", (_name, overrides) => {
    const binding = bound(bindArchiveStore(home, ticket()));
    const before = snapshot(home);
    useLinuxStorage(overrides);

    expect(inspectArchiveBinding(home)).toEqual(refused("store-relocated"));
    expect(bindArchiveStore(home, ticket())).toEqual(refused("store-relocated"));
    expect(() => openArchiveCatalog(binding, "read-only")).toThrow(ArchiveCatalogError);
    expect(snapshot(home)).toEqual(before);
    useLinuxStorage();
    expect(inspectArchiveBinding(home)).toEqual(binding);
  });

  test("a mount table that cannot describe the mounts is not the recorded mounts", () => {
    bound(bindArchiveStore(home, ticket()));
    setArchiveStorageProbeForTests({ platform: "linux", mountOf: () => undefined });
    expect(inspectArchiveBinding(home)).toEqual(refused("store-relocated"));
  });

  /** Rebuild every table of the catalog in place (same inode) from `ddl`, keeping the store and live rows. */
  function rebuildCatalog(ddl: readonly string[]): void {
    const db = new Database(catalogPath());
    const row = db.query<{ store_id: string; schema_version: number; identity: string }, []>("SELECT store_id, schema_version, identity FROM store").get()!;
    const live = db.query<{ epoch: number; identity: string | null }, []>("SELECT epoch, identity FROM live").get()!;
    for (const { name } of db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all()) db.exec(`DROP TABLE ${name}`);
    for (const statement of ddl) db.exec(statement);
    db.query("INSERT INTO store (singleton, store_id, schema_version, identity) VALUES (1, ?, ?, ?)").run(row.store_id, row.schema_version, row.identity);
    db.query("INSERT INTO live (singleton, epoch, identity) VALUES (1, ?, ?)").run(live.epoch, live.identity);
    db.close();
  }
  /** The catalog's own DDL with every space turned into a line break and indentation, and `from` replaced by `to`. */
  const reformatted = (from?: string, to?: string): string[] =>
    CATALOG_DDL.map(statement => (from && to ? statement.replace(from, to) : statement).replace(/ /g, "\n  "));

  test("a catalog whose SQL text is reformatted but whose structure is the same is accepted", () => {
    const binding = bound(bindArchiveStore(home, ticket()));
    rebuildCatalog(reformatted());
    const reread = new Database(catalogPath(), { readonly: true });
    expect(reread.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'segments'").get()!.sql).toContain("segments\n  (id\n  TEXT");
    reread.close();

    expect(inspectArchiveBinding(home)).toEqual(binding);
  });

  test("a catalog whose column type differs is refused", () => {
    bound(bindArchiveStore(home, ticket()));
    rebuildCatalog(reformatted("bytes INTEGER NOT NULL CHECK (bytes >= 0), sha256", "bytes TEXT NOT NULL CHECK (bytes >= 0), sha256"));
    expect(inspectArchiveBinding(home)).toEqual(refused("binding-invalid"));
  });
});

trimDescribe("opening the catalog", () => {
  test("read-only never writes; owner mode writes and needs the lease", () => {
    const binding = bound(bindArchiveStore(home, ticket()));
    const reader = openArchiveCatalog(binding, "read-only");
    try {
      expect(reader).toMatchObject({ storeId: binding.storeId, schemaVersion: 5, mode: "read-only" });
      expect(reader.pendingTrim()).toBeUndefined();
      expect(reader.liveState()).toMatchObject({ epoch: 0 });
    } finally { reader.close(); }
    expect(readdirSync(storeDirectory())).toEqual(["catalog.sqlite"]);

    const owner = openArchiveCatalog(binding, "owner");
    try {
      expect(owner.mode).toBe("owner");
    } finally { owner.close(); }
    expect(catalogRows().storeId).toBe(binding.storeId);
    expect(inspectArchiveBinding(home)).toEqual(binding);

    lease?.release();
    lease = undefined;
    expect(() => openArchiveCatalog(binding, "owner")).toThrow(ArchiveCatalogError);
    openArchiveCatalog(binding, "read-only").close();
  });

  test("a forged binding naming another store id is refused", () => {
    const binding = bound(bindArchiveStore(home, ticket()));
    const forged: BoundArchiveBinding = { ...binding, storeId: "11111111-1111-4111-8111-111111111111" };
    expect(() => openArchiveCatalog(forged, "read-only")).toThrow(ArchiveCatalogError);
  });
});
