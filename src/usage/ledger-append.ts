/**
 * Fenced usage-ledger appender, on the serving thread.
 *
 * While active it owns every write to `usage.jsonl`. A trim can then stop the writes
 * (`freezeLedgerAppends`), swap the file, and let rows that finished meanwhile land in the
 * successor in order and exactly once (`resumeLedgerAppends`). Nothing activates it yet.
 *
 * A row is written only after the spend lease is proved current and the open descriptor is
 * proved to be the file the literal path names. A failed or short write is counted once, never
 * retried, and the file's tail is quarantined before the next row so the fragment is not a row.
 *
 * A row refused inside the call is counted once and then thrown, as the plain append does; a row
 * already accepted into the FIFO that fails later is counted once and cannot throw to anyone.
 * A resumed descriptor that is not the literal file refuses the resume instead: it is closed,
 * every held row stays in order, and the appender is frozen again under a new fence.
 *
 * Bun has no descriptor-relative opens or directory-descriptor chmod, so a path can still be
 * swapped between a check and the next syscall; the checks narrow that window, they do not close it.
 * The caller opens the successor on the serving thread, in its own turn before the resume turn.
 * A plain append after a failed retirement marker can still join the fragment; a later activation inspects the tail.
 */
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { getConfigDir } from "../config";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import {
  currentSpendLedgerOwnerGeneration,
  mintSpendLedgerStorage,
  onSpendLedgerOwnerReleased,
  spendLedgerOwnerSnapshot,
  spendLedgerStorageHomeIdentity,
  spendLedgerStoragePath,
} from "../lib/spend-ledger-owner";
import { recordFencedLedgerAppendFailure } from "./ledger-append-accounting";
import {
  consumeLedgerSuccessor,
  handleFor,
  isIssuedLedgerSuccessor,
  ledgerError,
  ledgerErrorCode,
  openVerifiedLedger,
  repairLedgerPermissions,
  retireLedgerHandle,
  reverifyLedger,
  settleLedgerTail,
  writeAll,
  type LedgerFileIdentity,
  type LedgerHandle,
  type LedgerHome,
  type LedgerSuccessorHandle,
} from "./ledger-append-io";

export type { LedgerFileIdentity, LedgerSuccessorHandle } from "./ledger-append-io";
export type LedgerAppendFence = Readonly<{ ownerGeneration: number; epoch: number }>;

const HELD_ROW_LIMIT = 256;
const HELD_BYTE_LIMIT = 8 * 1024 * 1024;
const DRAIN_SLICE_ROWS = 32;
const DRAIN_SLICE_BYTES = 256 * 1024;

interface HeldRow {
  readonly bytes: Buffer;
  readonly onLanded: () => void;
}

interface Coordinator {
  state: "open" | "frozen";
  readonly path: string;
  readonly home: LedgerHome;
  readonly ownerGeneration: number;
  /** The config home the appender was activated for; a row resolved under another one is refused. */
  readonly configHome: string;
  /** Only a file that was absent at activation and never opened since may be created. */
  mayCreate: boolean;
  handle: LedgerHandle | null;
  /** True from a resume until the installed descriptor first proves to be the literal file. */
  resumedUnproven: boolean;
  epoch: number;
  refusedResumes: number;
  held: HeldRow[];
  heldBytes: number;
  draining: boolean;
}

let coordinator: Coordinator | null = null;
/** Never reset while the process lives, so a fence from an earlier activation can never match a later one. */
let epochCounter = 0;
let drainWaiters: Array<() => void> = [];
let releaseHookRegistered = false;

function fail(error: unknown): void {
  recordFencedLedgerAppendFailure(error, Date.now());
}

function report(message: string): void {
  try { console.error(message); } catch { /* reporting must never strand the rows behind it */ }
}

function leaseHeld(active: Coordinator): boolean {
  return spendLedgerOwnerSnapshot().ownership === "held" && currentSpendLedgerOwnerGeneration() === active.ownerGeneration;
}

function wakeDrainWaiters(): void {
  const waiters = drainWaiters;
  drainWaiters = [];
  for (const wake of waiters) wake();
}

function notifyIfDrained(): void {
  if (coordinator && coordinator.held.length > 0) return;
  wakeDrainWaiters();
}

/** Close the appender's own descriptor, fencing a possible fragment first so a plain append cannot join it. */
function retire(handle: LedgerHandle): void {
  const failure = retireLedgerHandle(handle);
  if (failure !== undefined) report(`[usage-ledger] the unfinished tail could not be fenced on close (${failure})`);
}

/** Turn on the fenced appender for this process's leased home. Throws if the spend lease is not held. */
export function activateFencedLedgerAppends(): void {
  if (coordinator) return;
  const token = mintSpendLedgerStorage("usage.jsonl");
  const path = spendLedgerStoragePath(token);
  const home = { path: dirname(path), identity: spendLedgerStorageHomeIdentity(token) };
  recordOwnedConfigPath(home.path, path);
  coordinator = {
    state: "open",
    path,
    home,
    ownerGeneration: currentSpendLedgerOwnerGeneration(),
    configHome: getConfigDir(),
    mayCreate: !existsSync(path),
    handle: null,
    resumedUnproven: false,
    epoch: 0,
    refusedResumes: 0,
    held: [],
    heldBytes: 0,
    draining: false,
  };
  if (!releaseHookRegistered) {
    releaseHookRegistered = true;
    onSpendLedgerOwnerReleased(() => { deactivateFencedLedgerAppends(); });
  }
}

/** Turn it off (final lease release, tests). Rows still held are counted failed once; returns how many. */
export function deactivateFencedLedgerAppends(): { failedRows: number } {
  const active = coordinator;
  if (!active) return { failedRows: 0 };
  coordinator = null;
  const failedRows = active.held.length;
  active.held = [];
  active.heldBytes = 0;
  if (active.handle) retire(active.handle);
  active.handle = null;
  for (let index = 0; index < failedRows; index++) fail({ code: "ESHUTDOWN" });
  wakeDrainWaiters();
  return { failedRows };
}

export function fencedLedgerAppendsActive(): boolean {
  return coordinator !== null;
}

/**
 * The one place a row is held. Beyond the bound the row is counted failed and thrown, and it is
 * the newest row that is refused.
 */
function enqueue(active: Coordinator, row: HeldRow, end: "front" | "back"): void {
  if (active.held.length >= HELD_ROW_LIMIT || active.heldBytes + row.bytes.length > HELD_BYTE_LIMIT) {
    const error = ledgerError("ENOBUFS");
    fail(error);
    throw error;
  }
  if (end === "front") active.held.unshift(row);
  else active.held.push(row);
  active.heldBytes += row.bytes.length;
}

/** Called by appendUsageEntry with one serialized row ending in LF. `onLanded` runs once after the LF byte is written. */
export function appendFencedLedgerRow(lineWithLF: string, onLanded: () => void): void {
  const active = coordinator;
  if (!active) throw ledgerError("ESHUTDOWN");
  // Judged at admission as well as at dispatch, so a row for another home is never queued here.
  if (getConfigDir() !== active.configHome) {
    const error = ledgerError("ELEDGER_HOME");
    fail(error);
    throw error;
  }
  const row: HeldRow = { bytes: Buffer.from(lineWithLF, "utf-8"), onLanded };
  if (active.state === "open" && active.held.length === 0) {
    const outcome = landRow(active, row);
    if (outcome.status === "failed") throw outcome.error;
    if (outcome.status === "refused") enqueue(active, row, "back");
    return;
  }
  enqueue(active, row, "back");
}

type LandOutcome =
  | { status: "landed" }
  | { status: "failed"; error: unknown }
  /** The resumed descriptor is not the literal file: nothing was written and nothing failed. */
  | { status: "refused" };

/** Write one row, or count it failed. Never writes a byte of a failed row again. */
function landRow(active: Coordinator, row: HeldRow): LandOutcome {
  let stage: "owner" | "open" | "verify" | "write" = "owner";
  try {
    // The lease is judged without touching the path, so a missing directory cannot read as a lost lease.
    if (!leaseHeld(active)) throw ledgerError("SPEND_LEDGER_OWNER_NOT_HELD");
    if (getConfigDir() !== active.configHome) throw ledgerError("ELEDGER_HOME");
    if (!active.handle) {
      stage = "open";
      recordOwnedConfigPath(active.home.path, active.path);
      active.handle = openVerifiedLedger(active.path, active.home, active.mayCreate, () => { active.mayCreate = false; });
    } else {
      stage = "verify";
      try {
        reverifyLedger(active.handle, active.path, active.home);
      } catch (error) {
        if (!active.resumedUnproven) throw error;
        refuseResume(active);
        return { status: "refused" };
      }
      active.resumedUnproven = false;
      // The ledger exists at the literal path now, so a later disappearance is not ours to repair.
      active.mayCreate = false;
    }
    stage = "write";
    const handle = active.handle;
    repairLedgerPermissions(handle, Date.now());
    // From here a failure may leave a fragment; the next row (or the close) inspects the tail first.
    handle.torn = true;
    if (!handle.tailSettled) settleLedgerTail(handle);
    handle.tailSettled = false;
    writeAll(handle.fd, row.bytes);
    handle.tailSettled = true;
    handle.torn = false;
  } catch (error) {
    if (stage === "verify" && active.handle) {
      retire(active.handle);
      active.handle = null;
    }
    fail(error);
    return { status: "failed", error };
  }
  try {
    row.onLanded();
  } catch (error) {
    // The row is already on disk: report it, never rewrite it and never count it as failed.
    report(`[usage-ledger] the append hook failed (${ledgerErrorCode(error)})`);
  }
  return { status: "landed" };
}

function refuseResume(active: Coordinator): void {
  // The descriptor is the caller's until it proves to be the literal file, so no marker is written to it.
  if (active.handle) retireLedgerHandle(active.handle);
  active.handle = null;
  active.resumedUnproven = false;
  active.state = "frozen";
  active.epoch = ++epochCounter;
  active.refusedResumes += 1;
}

/** Cutover turn 1. No file I/O. Stops writes, detaches the open descriptor (not closed) and returns it. */
export function freezeLedgerAppends(): { fence: LedgerAppendFence; detachedFd: number | undefined } {
  const active = coordinator;
  if (!active || active.state !== "open") throw ledgerError("EBUSY");
  active.state = "frozen";
  active.resumedUnproven = false;
  active.epoch = ++epochCounter;
  const detachedFd = active.handle?.fd;
  active.handle = null;
  return { fence: { ownerGeneration: active.ownerGeneration, epoch: active.epoch }, detachedFd };
}

/**
 * Cutover turn 2. No file I/O. Installs a handle from `openLedgerSuccessor`, then drains held rows.
 * Throws and changes nothing for a stale fence; the caller still owns the descriptor then.
 */
export function resumeLedgerAppends(fence: LedgerAppendFence, verified: LedgerSuccessorHandle): void {
  const active = coordinator;
  if (!isIssuedLedgerSuccessor(verified)) throw ledgerError("EINVAL");
  if (!active || active.state !== "frozen" || fence.ownerGeneration !== active.ownerGeneration || fence.epoch !== active.epoch) {
    throw ledgerError("ESTALE");
  }
  consumeLedgerSuccessor(verified);
  active.handle = handleFor(verified);
  active.resumedUnproven = true;
  active.state = "open";
  active.draining = false;
  scheduleDrain(active);
}

function scheduleDrain(active: Coordinator): void {
  if (active.draining || active.held.length === 0) return;
  active.draining = true;
  const epoch = active.epoch;
  setImmediate(() => drainSlice(active, epoch));
}

function drainSlice(active: Coordinator, epoch: number): void {
  // A freeze or deactivation since this slice was scheduled retires it; a resume schedules its own.
  // The epoch guards a drain scheduled, then a freeze and resume of this coordinator before the
  // callback runs: without it the old callback would run ahead of the new drain.
  const current = (): boolean => coordinator === active && active.state === "open" && active.epoch === epoch;
  if (!current()) return;
  active.draining = false;
  let rows = 0;
  let bytes = 0;
  while (current() && active.held.length > 0) {
    const next = active.held[0]!;
    if (rows >= DRAIN_SLICE_ROWS || (rows > 0 && bytes + next.bytes.length > DRAIN_SLICE_BYTES)) break;
    active.held.shift();
    active.heldBytes -= next.bytes.length;
    rows += 1;
    bytes += next.bytes.length;
    if (landRow(active, next).status === "refused") enqueue(active, next, "front");
  }
  if (!current()) return;
  if (active.held.length > 0) scheduleDrain(active);
  else notifyIfDrained();
}

/** Resolves when no row is held (tests and shutdown). */
export function heldLedgerAppendsDrained(): Promise<void> {
  if (!coordinator || coordinator.held.length === 0) return Promise.resolve();
  return new Promise(resolve => { drainWaiters.push(resolve); });
}

/** `fence` is what a caller must present to resume; it is undefined unless the appender is frozen. */
export function heldLedgerAppends(): Readonly<{
  rows: number;
  bytes: number;
  fence: LedgerAppendFence | undefined;
  refusedResumes: number;
}> {
  const active = coordinator;
  return {
    rows: active?.held.length ?? 0,
    bytes: active?.heldBytes ?? 0,
    fence: active?.state === "frozen" ? { ownerGeneration: active.ownerGeneration, epoch: active.epoch } : undefined,
    refusedResumes: active?.refusedResumes ?? 0,
  };
}
