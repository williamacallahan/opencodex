/**
 * The durable archive catalog and its binding to one config home. Nothing in the hub calls this yet:
 * a home with no marker and no store directory is `unbound` and behaves exactly as before.
 *
 * What the hub may later delete is decided by what this module wrote, so every "is this mine" answer
 * comes from two records that agree: `<home>/usage-store.json` and
 * `<home>/usage-archive/.opencodex-usage-store/catalog.sqlite`. Absent and invalid are different
 * answers: a malformed or mismatched binding is `refused`, never `unbound`, never adopted, never deleted.
 *
 * Creation is a fixed sequence of durable steps (`ArchiveCreationStep`); a fresh call resumes only from
 * a state whose ownership an earlier step recorded. The catalog's table definitions and structural
 * checks are in `archive-catalog-schema.ts`.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { assertPrivateSqliteEntryOrMissing, UnsafeSqlitePathError } from "../lib/private-sqlite-path";
import { assertStorageOwned, spendLedgerStoragePath, type SpendLedgerStorage } from "../lib/spend-ledger-owner";
import { canonicalHome, homeIsLeased, servingThreadLease, type LeaseAuthority } from "./archive-lease";
import {
  ARCHIVE_CATALOG_FILENAME, ARCHIVE_CREATION_STEPS, ARCHIVE_MARKER_FILENAME, ARCHIVE_SCHEMA_VERSION, ARCHIVE_STORE_DIRNAME,
  ArchiveRefusalError, assertArchiveStorageQualified, assertOwnDirectory, assertOwnFile, assertRollbackJournalHeader,
  directoryIdentityOf, identityOf, liveLedgerRefusal, isStoreObjectName, lstatOrAbsent, markerTempName, newStoreId, parseMarker, publishMarkerExclusive,
  readMarkerFile, replaceMarker, sameDirectoryIdentity, sameIdentity, syncDirectory, syncFile,
  type ArchiveCreationStep, type ArchiveRefusalReason, type BindingIdentities, type BindingMarker, type FileIdentity,
} from "./archive-binding";
import { trimOperations, type TrimOperations } from "./archive-catalog-trim";
import {
  accountedObjectNames, assertCatalogSidecars, assertStoreRow, createCatalogFile, isBusyError, isHotJournalError, readCatalogContent, rollBackHotJournal,
  writeCatalogSchema,
} from "./archive-catalog-schema";
import { usageArchiveDirectory } from "./archive-segments";
import { usageLogPath } from "./log";

/** Proof that the caller holds the home-wide spend-ledger lease: the storage token minted for the marker file. */
export type UsageOwnerTicket = SpendLedgerStorage;

export interface BoundArchiveBinding {
  readonly state: "bound";
  readonly storeId: string;
  readonly schemaVersion: number;
  /** The canonical home the binding was found under. */
  readonly home: string;
  readonly markerPath: string;
  readonly archiveDir: string;
  readonly storeDir: string;
  readonly catalogPath: string;
  readonly identities: BindingIdentities;
}

export type ArchiveBindingState =
  | { readonly state: "unbound" }
  /** An interrupted creation whose marker proves what exists; `next` is the step a bind performs. */
  | { readonly state: "creating"; readonly storeId: string; readonly next: "create-store" | "create-catalog" | "initialize-catalog" | "mark-bound" }
  | BoundArchiveBinding
  /** `step` is set only for `creation-interrupted`; `detail` names the obstructing entry or says what the operator does when there is one thing to do. */
  | { readonly state: "refused"; readonly reason: ArchiveRefusalReason; readonly step?: ArchiveCreationStep; readonly detail?: string };

const UNRECORDED_CATALOG_DETAIL = "The store directory is this hub's own (its identity is recorded), but the catalog.sqlite in it is not provably its own: remove that one file by hand to let creation continue.";

export interface Layout {
  readonly home: string;
  readonly markerPath: string;
  readonly archiveDir: string;
  readonly storeDir: string;
  readonly catalogPath: string;
}

interface Examined {
  readonly binding: Exclude<ArchiveBindingState, { state: "refused" }>;
  readonly marker?: BindingMarker;
  readonly layout?: Layout;
  readonly homeStat?: ReturnType<typeof lstatOrAbsent>;
  readonly archiveStat?: ReturnType<typeof lstatOrAbsent>;
  /** The first marker's temp name, proved to be a second link to the marker itself. */
  readonly strayMarkerTemp?: string;
}

const refusal = (reason: ArchiveRefusalReason, step?: ArchiveCreationStep, detail?: string): ArchiveRefusalError =>
  new ArchiveRefusalError(reason, step, detail);
/** The obstructing entry as the detail: its bare name (the store directory's own name, or an entry's name inside it), never a path. */
const obstruction = (name: string): string => name;
const systemCode = (error: unknown): unknown => (error !== null && typeof error === "object" && "code" in error ? error.code : undefined);

/** A returned refusal for a refusal or an operating-system failure; anything else is a defect and propagates. */
function refusedFrom(error: unknown): ArchiveBindingState {
  if (error instanceof ArchiveRefusalError) {
    return {
      state: "refused", reason: error.reason, ...(error.step ? { step: error.step } : {}), ...(error.detail ? { detail: error.detail } : {}),
    };
  }
  if (error instanceof UnsafeSqlitePathError) return { state: "refused", reason: "unsafe-path" };
  const code = systemCode(error);
  if (typeof code === "string" && code.startsWith("E")) return { state: "refused", reason: "unsafe-path" };
  throw error;
}

function layoutFor(canonical: string): Layout {
  const archiveDir = usageArchiveDirectory(canonical);
  return {
    home: canonical,
    markerPath: join(canonical, ARCHIVE_MARKER_FILENAME),
    archiveDir,
    storeDir: join(archiveDir, ARCHIVE_STORE_DIRNAME),
    catalogPath: join(archiveDir, ARCHIVE_STORE_DIRNAME, ARCHIVE_CATALOG_FILENAME),
  };
}

/** A segment- or totals-shaped entry is tolerated only as a regular single-link file the catalog accounts for; one unlinked since the listing is skipped. */
export function assertSegmentEntriesAccounted(layout: Layout, entries: readonly string[]): void {
  const shaped = entries.filter(isStoreObjectName);
  if (shaped.length === 0) return;
  const accounted = accountedObjectNames(layout.catalogPath);
  for (const name of shaped) {
    const stat = lstatOrAbsent(join(layout.storeDir, name));
    if (stat && (!stat.isFile() || stat.nlink !== 1n || !accounted.has(name))) throw refusal("foreign-store", undefined, obstruction(name));
  }
}

/** `passive` leaves the raw entries unexamined (a reader must not stat objects a worker is replacing); `reader` is `full` without a raw descriptor on the catalog (serving thread). */
function examine(home: string, scope: "full" | "marker" | "passive" | "reader" = "full"): Examined {
  const configured = lstatOrAbsent(home);
  if (!configured) return { binding: { state: "unbound" } };
  // A reader's question is only whether a bound store exists: without the literal marker no ownership or link rule applies, so a linked home or archive keeps its legacy reads.
  if (scope === "marker" && !lstatOrAbsent(join(home, ARCHIVE_MARKER_FILENAME))) return { binding: { state: "unbound" } };
  // The configured path itself must not be a link; only the directories above it are resolved.
  assertOwnDirectory(configured, "writableByOthers");
  const canonical = realpathSync.native(home);
  const homeStat = lstatOrAbsent(canonical);
  if (!homeStat) throw refusal("unsafe-path");
  assertOwnDirectory(homeStat, "writableByOthers");
  const layout = layoutFor(canonical);
  const archiveStat = lstatOrAbsent(layout.archiveDir);
  if (archiveStat) assertOwnDirectory(archiveStat, "writableByOthers");
  const markerStat = lstatOrAbsent(layout.markerPath);
  const storeStat = archiveStat ? lstatOrAbsent(layout.storeDir) : undefined;
  if (!markerStat) {
    // A store directory nothing recorded is not ours, even when it is empty.
    if (storeStat) throw refusal("foreign-store", undefined, obstruction(ARCHIVE_STORE_DIRNAME));
    return { binding: { state: "unbound" }, layout, homeStat, archiveStat };
  }
  const marker = parseMarker(readMarkerFile(layout.markerPath, markerStat));
  if (!marker) throw refusal("binding-invalid");
  if (marker.schemaVersion !== ARCHIVE_SCHEMA_VERSION) throw refusal("schema-unsupported");
  let strayMarkerTemp: string | undefined;
  if (markerStat.nlink !== 1n) {
    // The only second link this code leaves is the first marker's temp, between its link and its unlink.
    const temp = join(layout.home, markerTempName(marker.storeId));
    const tempStat = lstatOrAbsent(temp);
    const proved = markerStat.nlink === 2n && marker.state === "creating" && marker.identities.store === null
      && tempStat !== undefined && tempStat.dev === markerStat.dev && tempStat.ino === markerStat.ino;
    if (!proved) throw marker.state === "creating" ? refusal("creation-interrupted", "marker-creating") : refusal("unsafe-path");
    strayMarkerTemp = temp;
  }
  const interrupted = marker.state === "creating";
  if (!sameDirectoryIdentity(marker.identities.home, directoryIdentityOf(layout.home, homeStat))) throw refusal("store-relocated");
  if (!archiveStat) throw refusal("store-missing");
  if (!sameDirectoryIdentity(marker.identities.archive, directoryIdentityOf(layout.archiveDir, archiveStat))) throw refusal("store-relocated");
  const recordedStore = marker.identities.store;
  const recordedCatalog = marker.identities.catalog;
  const context = { marker, layout, homeStat, archiveStat, strayMarkerTemp };
  if (scope === "marker") {
    // Marker scope stops here for every marker state: no store listing, no catalog stat and no SQLite, for a caller that inspects fully itself.
    if (marker.state === "bound") {
      return {
        binding: {
          state: "bound", storeId: marker.storeId, schemaVersion: marker.schemaVersion, home: layout.home, markerPath: layout.markerPath,
          archiveDir: layout.archiveDir, storeDir: layout.storeDir, catalogPath: layout.catalogPath, identities: marker.identities,
        },
        ...context,
      };
    }
    // `next` is only what the marker alone shows; a full inspection decides the step a bind performs.
    const next = recordedStore === null ? "create-store" : recordedCatalog === null ? "create-catalog" : "initialize-catalog";
    return { binding: { state: "creating", storeId: marker.storeId, next }, ...context };
  }
  if (recordedStore === null) {
    if (marker.state === "bound" || recordedCatalog !== null) throw refusal("binding-invalid");
    // The directory may exist without proof that this sequence made it: keep it and refuse.
    if (storeStat) throw refusal("creation-interrupted", "store-created", obstruction(ARCHIVE_STORE_DIRNAME));
    return { binding: { state: "creating", storeId: marker.storeId, next: "create-store" }, ...context };
  }
  if (!storeStat) throw refusal("store-missing");
  assertOwnDirectory(storeStat, "private");
  if (!sameIdentity(recordedStore, identityOf(storeStat))) throw refusal("store-replaced");
  const entries = readdirSync(layout.storeDir);
  const stuckStep: ArchiveCreationStep = recordedCatalog === null ? "catalog-created" : "catalog-initialized";
  const sidecars = ["-journal", "-wal", "-shm"].map(suffix => `${ARCHIVE_CATALOG_FILENAME}${suffix}`);
  const stray = entries.find(name => name !== ARCHIVE_CATALOG_FILENAME && !sidecars.includes(name) && !(!interrupted && isStoreObjectName(name)));
  if (stray !== undefined) {
    throw interrupted ? refusal("creation-interrupted", stuckStep, obstruction(stray)) : refusal("foreign-store", undefined, obstruction(stray));
  }
  // Before any open: a WAL or shared-memory file means the database is not in the mode this store writes.
  if (entries.some(name => name.endsWith("-wal") || name.endsWith("-shm"))) throw refusal("unsafe-path");
  if (!entries.includes(ARCHIVE_CATALOG_FILENAME)) {
    const [first] = entries;
    if (first !== undefined) {
      throw interrupted ? refusal("creation-interrupted", stuckStep, obstruction(first)) : refusal("foreign-store", undefined, obstruction(first));
    }
    if (!interrupted || recordedCatalog !== null) throw refusal("store-missing");
    return { binding: { state: "creating", storeId: marker.storeId, next: "create-catalog" }, ...context };
  }
  if (interrupted && recordedCatalog === null) {
    // A file at the catalog name that no record names is not provably this code's; nothing is read, opened or changed.
    throw refusal("creation-interrupted", "catalog-created", UNRECORDED_CATALOG_DETAIL);
  }
  assertCatalogSidecars(layout.catalogPath);
  try {
    if (!assertPrivateSqliteEntryOrMissing(layout.catalogPath)) throw refusal("store-missing");
  } catch (error) {
    if (error instanceof UnsafeSqlitePathError) throw refusal("unsafe-path");
    throw error;
  }
  const catalogStat = lstatOrAbsent(layout.catalogPath);
  if (!catalogStat) throw refusal("store-missing");
  if (recordedCatalog === null) throw refusal("binding-invalid");
  if (!sameIdentity(recordedCatalog, identityOf(catalogStat))) throw refusal("store-replaced");
  const content = readCatalogContent(layout.catalogPath, marker, interrupted ? "creating" : "bound", scope === "reader" || scope === "passive");
  if (!interrupted && (scope === "full" || scope === "reader")) assertSegmentEntriesAccounted(layout, entries);
  if (interrupted) {
    return { binding: { state: "creating", storeId: marker.storeId, next: content === "empty" ? "initialize-catalog" : "mark-bound" }, ...context };
  }
  return {
    binding: {
      state: "bound", storeId: marker.storeId, schemaVersion: marker.schemaVersion, home: layout.home,
      markerPath: layout.markerPath, archiveDir: layout.archiveDir, storeDir: layout.storeDir,
      catalogPath: layout.catalogPath, identities: marker.identities,
    },
    ...context,
  };
}

/**
 * What this home holds, read-only on every platform. `unbound` means no marker and no store directory
 * exist; anything else that is not a verified binding or a resumable creation is `refused`.
 */
export function inspectArchiveBinding(home: string, scope: "full" | "marker" | "passive" | "reader" = "full"): ArchiveBindingState {
  try {
    return examine(home, scope).binding;
  } catch (error) {
    return refusedFrom(error);
  }
}

function assertLease(lease: UsageOwnerTicket | LeaseAuthority, layout: Layout): void {
  try {
    if (!("held" in lease ? lease.held() && lease.home === layout.home && canonicalHome(layout.home) === lease.home && homeIsLeased(lease)
      : (assertStorageOwned(lease), spendLedgerStoragePath(lease) === layout.markerPath))) throw refusal("not-owner");
  } catch (error) {
    if (error instanceof ArchiveRefusalError) throw error;
    throw refusal("not-owner");
  }
}

/**
 * Examine, and when only a hot rollback journal stands in the way, let the lease holder roll it back
 * and examine again from the start (header, structure, `store` row and identities).
 */
function examineRecovering(home: string, authorize: (layout: Layout) => void, expectedStoreId?: string, lease?: LeaseAuthority): Examined {
  try {
    return examine(home);
  } catch (error) {
    if (!(error instanceof ArchiveRefusalError) || error.reason !== "rollback-required") throw error;
  }
  const layout = layoutFor(realpathSync.native(home));
  authorize(layout);
  const markerStat = lstatOrAbsent(layout.markerPath);
  const marker = markerStat ? parseMarker(readMarkerFile(layout.markerPath, markerStat)) : undefined;
  if (!marker?.identities.catalog) throw refusal("rollback-required");
  // Before any read-write open: the store on disk must be the one the caller's binding names.
  if (expectedStoreId !== undefined && marker.storeId !== expectedStoreId) throw refusal("store-replaced");
  rollBackHotJournal({ home: layout.home, catalogPath: layout.catalogPath, identities: marker.identities }, lease);
  return examine(home);
}

/** Every earlier step's syncs again: they are idempotent, and a crash may have left their effects unflushed. */
function repeatSyncs(layout: Layout, marker: BindingMarker): void {
  syncDirectory(layout.home);
  syncDirectory(layout.archiveDir);
  if (marker.identities.store === null) return;
  syncDirectory(layout.storeDir);
  if (lstatOrAbsent(layout.catalogPath)) syncFile(layout.catalogPath);
}

function advance(home: string, lease: UsageOwnerTicket | LeaseAuthority, stopAfter: ArchiveCreationStep): ArchiveBindingState {
  const examined = examineRecovering(home, layout => assertLease(lease, layout), undefined, "held" in lease ? lease : undefined);
  const { binding, layout, homeStat, archiveStat, strayMarkerTemp } = examined;
  if (!layout || !homeStat) throw refusal("archive-missing");
  assertLease(lease, layout);
  if (binding.state === "bound" && examined.marker) {
    repeatSyncs(layout, examined.marker);
    return binding;
  }
  if (!archiveStat) throw refusal("archive-missing");
  const identities = assertArchiveStorageQualified({ path: layout.home, stat: homeStat }, { path: layout.archiveDir, stat: archiveStat });
  const stop = ARCHIVE_CREATION_STEPS.indexOf(stopAfter);
  let marker: BindingMarker;
  let completed: number;
  let createdCatalog: FileIdentity | undefined; // only the call that created the catalog has its descriptor's identity
  if (binding.state === "unbound") {
    const live = lstatOrAbsent(usageLogPath(layout.home));
    const ineligible = live && liveLedgerRefusal(usageLogPath(layout.home), live, identities.home.mount);
    if (ineligible) throw refusal(ineligible);
    marker = {
      format: 1, state: "creating", storeId: newStoreId(), schemaVersion: ARCHIVE_SCHEMA_VERSION,
      identities: { ...identities, store: null, catalog: null, live: live ? identityOf(live) : null },
    };
    assertLease(lease, layout);
    publishMarkerExclusive(layout.home, marker);
    completed = 1;
  } else if (binding.state === "creating" && examined.marker) {
    marker = examined.marker;
    if (strayMarkerTemp) { assertLease(lease, layout); unlinkSync(strayMarkerTemp); }
    repeatSyncs(layout, marker);
    completed = { "create-store": 1, "create-catalog": 3, "initialize-catalog": 5, "mark-bound": 6 }[binding.next];
  } else {
    throw refusal("binding-invalid");
  }
  if (completed < 2 && stop >= 1) {
    assertLease(lease, layout);
    try {
      // Nonrecursive: an existing entry is never ownership.
      mkdirSync(layout.storeDir, { mode: 0o700 });
    } catch (error) {
      if (systemCode(error) === "EEXIST") throw refusal("foreign-store", undefined, obstruction(ARCHIVE_STORE_DIRNAME));
      throw error;
    }
    syncDirectory(layout.archiveDir);
    completed = 2;
  }
  if (completed < 3 && stop >= 2) {
    assertLease(lease, layout);
    const store = lstatOrAbsent(layout.storeDir);
    if (!store) throw refusal("store-missing");
    assertOwnDirectory(store, "private");
    marker = { ...marker, identities: { ...marker.identities, store: identityOf(store) } };
    replaceMarker(layout.home, marker);
    completed = 3;
  }
  if (completed < 4 && stop >= 3) {
    assertLease(lease, layout);
    const store = lstatOrAbsent(layout.storeDir);
    if (!store || !sameIdentity(marker.identities.store, identityOf(store))) throw refusal("store-replaced");
    const [present] = readdirSync(layout.storeDir);
    if (present !== undefined) throw refusal("creation-interrupted", "catalog-created", obstruction(present));
    createdCatalog = createCatalogFile(layout.catalogPath);
    syncFile(layout.catalogPath);
    syncDirectory(layout.storeDir);
    completed = 4;
  }
  if (completed < 5 && stop >= 4) {
    assertLease(lease, layout);
    if (!createdCatalog) throw refusal("binding-invalid");
    marker = { ...marker, identities: { ...marker.identities, catalog: createdCatalog } };
    replaceMarker(layout.home, marker);
    completed = 5;
  }
  if (completed < 6 && stop >= 5) {
    assertLease(lease, layout);
    initializeCatalog(layout, marker);
    completed = 6;
  }
  if (completed < 7 && stop >= 6) {
    assertLease(lease, layout);
    replaceMarker(layout.home, { ...marker, state: "bound" });
  }
  return examine(home).binding;
}

/** Initialize schema and `store` row in the file the marker records, checking its identity before and after. */
function initializeCatalog(layout: Layout, marker: BindingMarker): void {
  const recorded = marker.identities.catalog;
  const before = lstatOrAbsent(layout.catalogPath);
  if (!recorded || !before || !sameIdentity(recorded, identityOf(before))) throw refusal("store-replaced");
  assertCatalogSidecars(layout.catalogPath);
  assertOwnFile(before);
  if (before.size > 0n) assertRollbackJournalHeader(layout.catalogPath);
  const db = new Database(layout.catalogPath, { readwrite: true });
  try {
    writeCatalogSchema(db, marker);
  } finally {
    db.close();
  }
  const after = lstatOrAbsent(layout.catalogPath);
  if (!after || !sameIdentity(recorded, identityOf(after))) throw refusal("store-replaced");
  syncFile(layout.catalogPath);
  syncDirectory(layout.storeDir);
}

/**
 * Run the creation sequence up to and including `stopAfter`, resuming whatever state a fresh call finds,
 * and return what a fresh `inspectArchiveBinding` finds afterwards. Crash tests stop at each durable
 * boundary through this; `bindArchiveStore` is the whole sequence. Nothing is written unless the
 * platform and both mounts qualify and `lease` is the live spend-ledger ticket for this home.
 */
export function advanceArchiveCreation(home: string, lease: UsageOwnerTicket | LeaseAuthority, stopAfter: ArchiveCreationStep): ArchiveBindingState {
  try {
    return advance(home, lease, stopAfter);
  } catch (error) {
    return refusedFrom(error);
  }
}

/** Create the binding, or finish an interrupted one, or confirm the existing one; resumed steps repeat their syncs first. */
export function bindArchiveStore(home: string, lease: UsageOwnerTicket | LeaseAuthority): ArchiveBindingState {
  return advanceArchiveCreation(home, lease, "bound");
}

/**
 * Inspection for the lease holder: like `inspectArchiveBinding`, but a hot rollback journal is rolled back
 * first, under the authority the caller was given (a worker has no access to the lease module).
 */
export function recoverArchiveBinding(home: string, lease: LeaseAuthority): ArchiveBindingState {
  if (!lease.held() || lease.home !== canonicalHome(home)) return { state: "refused", reason: "not-owner" };
  try {
    return examineRecovering(home, () => undefined, undefined, lease).binding;
  } catch (error) {
    return refusedFrom(error);
  }
}

/** The catalog could not be opened; carries the refusal reason and no path. */
export class ArchiveCatalogError extends Error {
  constructor(readonly reason: ArchiveRefusalReason) {
    super(`archive catalog unavailable: ${reason}`);
    this.name = "ArchiveCatalogError";
  }
}

export interface ArchiveCatalog extends TrimOperations {
  readonly storeId: string;
  readonly schemaVersion: number;
  readonly mode: "read-only" | "owner";
  /** The connection's `PRAGMA data_version`: it changes when another connection commits, and is comparable only on this object. */
  dataVersion(): number;
  /** Runs `read` inside one deferred read transaction, so everything it reads is one committed state; holds the shared lock only that long. */
  readSnapshot<T>(read: () => T): T;
  /** Shuts the connection; every later call on this object throws `catalog-closed`. */
  close(): void;
}

/**
 * Open the catalog of a binding that is verified again now: the caller's object is never trusted.
 * `owner` mode needs the spend-ledger lease for the home, rolls a hot journal back first, and opens
 * read-write without creating; `read-only` never writes, leaves no sidecar, and throws
 * `rollback-required` for a hot journal. The header must show a rollback-journal database, the file's
 * identity must not change across the open, and the `store` row is read after it. `lease` is the authority
 * every owner write asks; without one the serving thread's lease module answers, which a worker thread cannot.
 */
export function openArchiveCatalog(binding: BoundArchiveBinding, mode: "read-only" | "owner", lease?: LeaseAuthority, scope: "full" | "passive" = "full"): ArchiveCatalog {
  const authority = lease ?? servingThreadLease(binding.home);
  let current: ArchiveBindingState;
  if (mode === "owner") {
    // An authority issued for another home is no authority here, whatever it says about its own.
    if (authority.home !== binding.home || !authority.held()) throw new ArchiveCatalogError("not-owner");
    try {
      current = examineRecovering(binding.home, () => undefined, binding.storeId, authority).binding;
    } catch (error) {
      const refused = refusedFrom(error);
      throw new ArchiveCatalogError(refused.state === "refused" ? refused.reason : "binding-invalid");
    }
  } else {
    current = inspectArchiveBinding(binding.home, scope);
  }
  if (current.state === "refused") throw new ArchiveCatalogError(current.reason);
  if (current.state !== "bound" || current.storeId !== binding.storeId) throw new ArchiveCatalogError("binding-invalid");
  let db: Database | undefined;
  try {
    assertCatalogSidecars(current.catalogPath);
    if (scope !== "passive") assertRollbackJournalHeader(current.catalogPath);
    const before = lstatOrAbsent(current.catalogPath);
    if (!before) throw new ArchiveCatalogError("store-missing");
    // The read-write open can roll a journal back, so the authority is asked again right before it.
    if (mode === "owner" && !authority.held()) throw new ArchiveCatalogError("not-owner");
    db = mode === "owner" ? new Database(current.catalogPath, { readwrite: true }) : new Database(current.catalogPath, { readonly: true });
    const after = lstatOrAbsent(current.catalogPath);
    // A file swapped in while it was being opened is not the verified catalog.
    if (!after || !sameIdentity(identityOf(before), identityOf(after)) || !sameIdentity(current.identities.catalog, identityOf(after))) {
      throw new ArchiveCatalogError("store-replaced");
    }
    assertStoreRow(db, current.storeId, current.schemaVersion, current.identities);
    // EXTRA, not FULL: in rollback-journal mode only EXTRA syncs the directory after the journal is deleted, so a power loss cannot bring a committed phase back.
    if (mode === "owner") db.exec("PRAGMA synchronous = EXTRA");
  } catch (error) {
    db?.close();
    if (error instanceof ArchiveCatalogError) throw error;
    if (error instanceof ArchiveRefusalError) throw new ArchiveCatalogError(error.reason);
    if (error instanceof UnsafeSqlitePathError) throw new ArchiveCatalogError("unsafe-path");
    if (isHotJournalError(error)) throw new ArchiveCatalogError("rollback-required");
    if (isBusyError(error)) throw new ArchiveCatalogError("catalog-busy");
    throw new ArchiveCatalogError("binding-invalid");
  }
  const session = trimOperations(db, mode, current.identities.home.mount, mode === "owner" ? { home: authority.home, generation: authority.generation, held: () => authority.home === current.home && authority.held() } : null);
  if (scope === "passive") db.exec("PRAGMA busy_timeout = 50");
  return {
    storeId: current.storeId, schemaVersion: current.schemaVersion, mode, close: session.close, ...session.operations,
    dataVersion: () => db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version, readSnapshot: read => db.transaction(read)(),
  };
}
