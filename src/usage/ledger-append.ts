/**
 * Fenced usage-ledger appender coordinator.
 *
 * While active it owns every write to `usage.jsonl`. A trim can then stop the writes
 * (`freezeLedgerAppends`), swap the file, and let rows that finished meanwhile land in the
 * successor in order and exactly once (`resumeLedgerAppends`). On production servers,
 * `src/server/usage-ledger-retention.ts` activates it with `{ asyncWorker: true }` so steady-state
 * appends run on `usage-ledger-append-worker.ts` without stalling the serving event loop.
 *
 * A row is written only after the spend lease is proved current and the open descriptor is
 * proved to be the file the literal path names. A failed or short write is counted once, never
 * retried, and the file's tail is quarantined before the next row so the fragment is not a row.
 *
 * A row refused inside the call is counted once and then thrown, as the plain append does; a row
 * already accepted that fails later is counted once. A resumed descriptor that is not the literal
 * file refuses the resume: it is closed, every held row stays in order, and the appender is frozen
 * again under a new fence. A home bound to an archive journals every held row
 * (`ledger-append-journal.ts`) before the call returns; replay applies it at startup.
 *
 * Bun has no descriptor-relative opens, so a path can still be swapped between a check and the next
 * syscall; the checks narrow that window. The caller opens the successor in its own turn before the resume turn.
 */
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { getConfigDir } from "../config";
import { recordStorageWrite } from "../lib/runtime-telemetry-store";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import {
  currentSpendLedgerOwnerGeneration,
  mintSpendLedgerStorage,
  onSpendLedgerOwnerReleased,
  spendLedgerOwnerSnapshot,
  spendLedgerStorageHomeIdentity,
  spendLedgerStoragePath,
} from "../lib/spend-ledger-owner";
import type { BoundArchiveBinding } from "./archive-catalog";
import { recordFencedLedgerAppendFailure } from "./ledger-append-accounting";
import {
  closeLedgerFd,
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
import { HeldLedgerJournal, type JournalSliceResult } from "./ledger-append-journal";
import { appendPressure } from "./ledger-append-pressure";
import { setUsageLedgerPressureProbe } from "./ledger-admission";
import { HELD_BYTE_LIMIT, HELD_ROW_LIMIT, isJournalNameFailure } from "./ledger-append-journal-file";
import {
  closeUsageAppendWorker,
  runUsageAppendWorkerRequest,
} from "./ledger-append-worker-client";
import { takeReplayGrant, type ProvedLive } from "./ledger-replay-grant";

export type { LedgerFileIdentity, LedgerSuccessorHandle } from "./ledger-append-io";
export type LedgerAppendFence = Readonly<{ ownerGeneration: number; epoch: number }>;

const DRAIN_SLICE_ROWS = 32;
const DRAIN_SLICE_BYTES = 256 * 1024;
const USAGE_APPEND_BATCH_DELAY_MS = 100;
/** Where a row ended up: the byte offset in the live file just past its LF. */
export interface LandedUsageRow { readonly endOffset: number }

interface HeldRow {
  readonly bytes: Buffer;
  readonly onLanded: (row: LandedUsageRow) => void;
}

interface InFlightBatch {
  readonly rows: HeldRow[];
  readonly bytes: number;
  readonly postedAt: number;
}

interface Coordinator {
  state: "open" | "frozen";
  readonly path: string;
  readonly home: LedgerHome;
  readonly ownerGeneration: number;
  /** The config home the appender was activated for; a row resolved under another one is refused. */
  readonly configHome: string;
  /** When true, steady-state appends run on `usage-ledger-append-worker` instead of the serving thread. */
  readonly asyncWorker: boolean;
  readonly workerConfigId: number;
  /** Only a file that was absent at activation and never opened since may be created. */
  mayCreate: boolean;
  handle: LedgerHandle | null;
  /** True from a resume until the installed descriptor first proves to be the literal file. */
  resumedUnproven: boolean;
  epoch: number;
  refusedResumes: number;
  held: HeldRow[];
  heldBytes: number;
  pendingBatch: HeldRow[];
  pendingBatchBytes: number;
  pendingBatchTimer: ReturnType<typeof setTimeout> | null;
  inFlight: InFlightBatch[];
  inFlightRows: number;
  inFlightBytes: number;
  draining: boolean;
  /** Only a home bound to an archive journals its held rows; any other holds them in memory as before. */
  readonly journal: HeldLedgerJournal | null;
  /** Rows at the head of the batch being applied whose bytes landed and whose held entry was taken. */
  settled: number;
  /** Index of the batch row whose failed write was counted: neither a retry nor a confirmed loss counts it again. */
  countedRow: number;
  /** The file the resolution proved live: the first open must find exactly it. */
  expectedLive: ProvedLive;
}

let coordinator: Coordinator | null = null;
let epochCounter = 0; // never reset: a fence from an earlier activation can never match a later one
let workerConfigCounter = 0;
let drainWaiters: Array<() => void> = [];
let releaseHookRegistered = false;

function fail(error: unknown): void {
  recordFencedLedgerAppendFailure(error, Date.now());
}

const report = (message: string): void => { try { console.error(message); } catch { /* reporting must never strand the rows behind it */ } };

function leaseHeld(active: Coordinator): boolean {
  return spendLedgerOwnerSnapshot().ownership === "held" && currentSpendLedgerOwnerGeneration() === active.ownerGeneration;
}

function wakeDrainWaiters(): void { const waiters = drainWaiters; drainWaiters = []; for (const wake of waiters) wake(); }

const idle = (active: Coordinator): boolean =>
  active.held.length === 0 && active.pendingBatch.length === 0 && active.inFlightRows === 0 && !active.journal?.pending;

function notifyIfDrained(): void {
  if (coordinator && !idle(coordinator)) return;
  wakeDrainWaiters();
}

/** Close the appender's own descriptor, fencing a possible fragment first so a plain append cannot join it. */
function retire(handle: LedgerHandle): void {
  const failure = retireLedgerHandle(handle);
  if (failure !== undefined) report(`[usage-ledger] the unfinished tail could not be fenced on close (${failure})`);
}

/** One slot for the owner: told when a journal file is confirmed lost, and when the appender freezes again (a refused resume, a failed drain write). */
let appenderListener: { readonly journalLost: () => void; readonly refrozen: () => void } | null = null;
export const setLedgerAppenderListener = (listener: typeof appenderListener): void => { appenderListener = listener; };

/** Turn on the fenced appender for this process's leased home (throws without the lease). A binding journals held rows and needs the grant of its replay, whose proved live file the first open must find. */
export function activateFencedLedgerAppends(binding?: BoundArchiveBinding, options?: { asyncWorker?: boolean }): void {
  if (coordinator) return;
  const asyncWorker = options?.asyncWorker === true;
  const token = mintSpendLedgerStorage("usage.jsonl");
  const path = spendLedgerStoragePath(token);
  const home = { path: dirname(path), identity: spendLedgerStorageHomeIdentity(token) };
  let journal: HeldLedgerJournal | null = null;
  let proved: ProvedLive = null;
  if (binding) {
    const granted = takeReplayGrant(binding, currentSpendLedgerOwnerGeneration());
    if (!granted) throw ledgerError("EJOURNAL_NOT_REPLAYED");
    proved = granted.live;
    if (proved === "absent" && existsSync(path)) throw ledgerError("EJOURNAL_UNPROVEN");
    const generation = currentSpendLedgerOwnerGeneration();
    journal = new HeldLedgerJournal(home, path, binding.storeId, {
      leaseHeld: () => spendLedgerOwnerSnapshot().ownership === "held" && currentSpendLedgerOwnerGeneration() === generation,
      onLoss: recorded => {
        report(`[usage-ledger] a journal file was lost; the appender stays fenced${recorded ? " and a restart will refuse to replay" : ", and the refusal marker could not be recorded"}`);
        appenderListener?.journalLost();
      },
    });
  }
  recordOwnedConfigPath(home.path, path);
  const mayCreate = proved === "absent" || (proved === null && !existsSync(path));
  const workerConfigId = ++workerConfigCounter;
  coordinator = {
    state: "open",
    path,
    home,
    ownerGeneration: currentSpendLedgerOwnerGeneration(),
    configHome: getConfigDir(),
    asyncWorker,
    workerConfigId,
    mayCreate,
    handle: null,
    resumedUnproven: false,
    epoch: 0,
    refusedResumes: 0,
    held: [],
    heldBytes: 0,
    pendingBatch: [],
    pendingBatchBytes: 0,
    pendingBatchTimer: null,
    inFlight: [],
    inFlightRows: 0,
    inFlightBytes: 0,
    draining: false,
    journal,
    settled: 0,
    countedRow: -1,
    expectedLive: proved,
  };
  if (asyncWorker) {
    void runUsageAppendWorkerRequest({ op: "configure", configId: workerConfigId, path, home, mayCreate, expectedLive: proved }).catch(() => {
      // Errors surface on the next append command if the worker cannot start.
    });
  }
  if (!releaseHookRegistered) {
    releaseHookRegistered = true;
    onSpendLedgerOwnerReleased(() => { deactivateFencedLedgerAppends(); });
  }
}

/** Turn it off (final lease release, tests). Rows held in memory only, and journaled rows confirmed lost, are counted failed once; the rest stay on disk for a replay. */
export function deactivateFencedLedgerAppends(): { failedRows: number } {
  const active = coordinator;
  if (!active) return { failedRows: 0 };
  coordinator = null;
  clearPendingBatchTimer(active);
  const journalLost = active.journal ? active.journal.lostRows(active.countedRow) : active.held.length;
  const pendingRows = active.pendingBatch.length;
  const inFlightRows = active.inFlightRows;
  const failedRows = journalLost + pendingRows + inFlightRows;
  active.held = [];
  active.heldBytes = 0;
  active.pendingBatch = [];
  active.pendingBatchBytes = 0;
  active.inFlight = [];
  active.inFlightRows = 0;
  active.inFlightBytes = 0;
  active.journal?.close();
  if (active.handle) retire(active.handle);
  active.handle = null;
  if (active.asyncWorker) void closeUsageAppendWorker();
  for (let index = 0; index < journalLost; index++) fail({ code: active.journal ? "EJOURNAL_LOST" : "ESHUTDOWN" });
  for (let index = 0; index < pendingRows + inFlightRows; index++) fail({ code: "ESHUTDOWN" });
  wakeDrainWaiters();
  return { failedRows };
}

export const fencedLedgerAppendsActive = (): boolean => coordinator !== null;

/** What is accepted and not yet gone: for a journaled home, the rows still on disk plus micro-batched and in-flight worker writes. */
const outstanding = (active: Coordinator): { rows: number; bytes: number } => {
  const base = active.journal ? active.journal.outstanding : { rows: active.held.length, bytes: active.heldBytes };
  return {
    rows: base.rows + active.pendingBatch.length + active.inFlightRows,
    bytes: base.bytes + active.pendingBatchBytes + active.inFlightBytes,
  };
};
setUsageLedgerPressureProbe(() => coordinator !== null && appendPressure(
  coordinator.epoch,
  coordinator.state === "frozen" || coordinator.pendingBatch.length > 0 || coordinator.inFlightRows > 0 || (coordinator.journal?.pending ?? coordinator.held.length > 0),
  outstanding(coordinator),
));

/** Beyond the bound the newest row is counted failed and thrown. */
function checkRoom(active: Coordinator, row: HeldRow): void {
  const held = outstanding(active);
  if (held.rows >= HELD_ROW_LIMIT || held.bytes + row.bytes.length > HELD_BYTE_LIMIT) {
    const error = ledgerError("ENOBUFS");
    fail(error);
    throw error;
  }
}

/** A row put back at the head after a refused write; it was held before, so it is never journaled twice. */
function requeueFront(active: Coordinator, row: HeldRow): void {
  checkRoom(active, row);
  active.held.unshift(row);
  active.heldBytes += row.bytes.length;
}

/**
 * The one place a new row is held. A journal write that fails counts once and throws, and the row
 * is never queued or tried again; rows already journaled stay replayable.
 */
function admit(active: Coordinator, row: HeldRow): void {
  checkRoom(active, row);
  try {
    active.journal?.append(row.bytes);
  } catch (error) {
    fail(error);
    // A journal name that is lost or cannot be verified fences at once; only a resolution resumes the appender.
    if (isJournalNameFailure(error) && active.state === "open") refuseResume(active, false);
    throw error;
  }
  active.held.push(row);
  active.heldBytes += row.bytes.length;
  if (active.journal && active.state === "open") scheduleDrain(active);
}

/** Called by appendUsageEntry with one serialized row ending in LF. `onLanded` runs once after the LF byte is written. */
export function appendFencedLedgerRow(lineWithLF: string, onLanded: (row: LandedUsageRow) => void): void {
  const active = coordinator;
  if (!active) throw ledgerError("ESHUTDOWN");
  // Judged at admission as well as at dispatch, so a row for another home is never queued here.
  if (getConfigDir() !== active.configHome) {
    const error = ledgerError("ELEDGER_HOME");
    fail(error);
    throw error;
  }
  const row: HeldRow = { bytes: Buffer.from(lineWithLF, "utf-8"), onLanded };
  // A journaled home writes directly only once its journal is gone, callbacks included.
  if (active.state === "open" && active.held.length === 0 && !active.journal?.pending) {
    if (active.asyncWorker && !active.handle && !active.resumedUnproven) {
      enqueueWorkerBatchRow(active, row);
      return;
    }
    const outcome = landRow(active, row);
    if (outcome.status === "failed") throw outcome.error;
    if (outcome.status === "refused") admit(active, row);
    else if (active.asyncWorker && active.handle && !active.resumedUnproven) handHandleBackToWorker(active);
    return;
  }
  admit(active, row);
}

function clearPendingBatchTimer(active: Coordinator): void {
  if (active.pendingBatchTimer === null) return;
  clearTimeout(active.pendingBatchTimer);
  active.pendingBatchTimer = null;
}

function requeueFrontBatch(active: Coordinator, rows: readonly HeldRow[]): void {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    requeueFront(active, rows[index]!);
  }
}

function invokeOnLanded(row: HeldRow, endOffset: number): void {
  try {
    row.onLanded({ endOffset });
  } catch (error) {
    // The row is already on disk: report it, never rewrite it and never count it as failed.
    report(`[usage-ledger] the append hook failed (${ledgerErrorCode(error)})`);
  }
}

function removeInFlight(active: Coordinator, entry: InFlightBatch): boolean {
  const index = active.inFlight.indexOf(entry);
  if (index < 0) return false;
  active.inFlight.splice(index, 1);
  active.inFlightRows = Math.max(0, active.inFlightRows - entry.rows.length);
  active.inFlightBytes = Math.max(0, active.inFlightBytes - entry.bytes);
  return true;
}

function enqueueWorkerBatchRow(active: Coordinator, row: HeldRow): void {
  checkRoom(active, row);
  if (!leaseHeld(active)) {
    const error = ledgerError("SPEND_LEDGER_OWNER_NOT_HELD");
    fail(error);
    throw error;
  }
  active.pendingBatch.push(row);
  active.pendingBatchBytes += row.bytes.length;
  if (active.pendingBatch.length >= DRAIN_SLICE_ROWS || active.pendingBatchBytes >= DRAIN_SLICE_BYTES) {
    flushPendingBatch(active);
    return;
  }
  if (active.pendingBatchTimer === null) {
    const timer = setTimeout(() => {
      active.pendingBatchTimer = null;
      if (coordinator === active) flushPendingBatch(active);
    }, USAGE_APPEND_BATCH_DELAY_MS);
    (timer as { unref?: () => void }).unref?.();
    active.pendingBatchTimer = timer;
  }
}

function flushPendingBatch(active: Coordinator): void {
  clearPendingBatchTimer(active);
  if (active.pendingBatch.length === 0) return;
  const rows = active.pendingBatch;
  const bytes = active.pendingBatchBytes;
  active.pendingBatch = [];
  active.pendingBatchBytes = 0;
  if (!leaseHeld(active)) {
    const error = ledgerError("SPEND_LEDGER_OWNER_NOT_HELD");
    for (let index = 0; index < rows.length; index += 1) fail(error);
    notifyIfDrained();
    return;
  }
  if (getConfigDir() !== active.configHome) {
    const error = ledgerError("ELEDGER_HOME");
    for (let index = 0; index < rows.length; index += 1) fail(error);
    notifyIfDrained();
    return;
  }
  const postedAt = performance.now();
  const entry: InFlightBatch = { rows, bytes, postedAt };
  active.inFlight.push(entry);
  active.inFlightRows += rows.length;
  active.inFlightBytes += bytes;
  const command = rows.length === 1
    ? { op: "append" as const, configId: active.workerConfigId, bytes: rows[0]!.bytes, path: active.path, home: active.home }
    : { op: "appendBatch" as const, configId: active.workerConfigId, rows: rows.map(item => item.bytes), path: active.path, home: active.home };
  void runUsageAppendWorkerRequest(command).then(
    reply => {
      if (coordinator !== active || !removeInFlight(active, entry)) return;
      recordStorageWrite("usage_ledger", performance.now() - postedAt, !reply.ok);
      if (reply.opened) {
        active.mayCreate = false;
        active.expectedLive = null;
      }
      if (reply.ok) {
        const offsets = reply.endOffsets ?? (reply.endOffset !== undefined && rows.length === 1 ? [reply.endOffset] : undefined);
        if (offsets && offsets.length === rows.length) {
          active.mayCreate = false;
          active.expectedLive = null;
          active.resumedUnproven = false;
          for (let index = 0; index < rows.length; index += 1) {
            invokeOnLanded(rows[index]!, offsets[index]!);
          }
          if (active.state === "open" && active.held.length > 0) scheduleDrain(active);
        } else {
          const error = ledgerError("EIO");
          for (let index = 0; index < rows.length; index += 1) fail(error);
        }
      } else if (reply.refusedResume) {
        active.resumedUnproven = false;
        refuseResume(active);
        try {
          if (active.journal) {
            for (const row of rows) admit(active, row);
          } else {
            requeueFrontBatch(active, rows);
          }
        } catch (error) {
          report(`[usage-ledger] refused-resume row could not be re-held (${ledgerErrorCode(error)})`);
        }
      } else {
        const error = ledgerError(reply.code);
        for (let index = 0; index < rows.length; index += 1) fail(error);
      }
      notifyIfDrained();
    },
    error => {
      if (coordinator !== active || !removeInFlight(active, entry)) return;
      recordStorageWrite("usage_ledger", performance.now() - postedAt, true);
      for (let index = 0; index < rows.length; index += 1) fail(error);
      notifyIfDrained();
    },
  );
}

type LandOutcome =
  | { status: "landed" }
  | { status: "failed"; error: unknown }
  /** The resumed descriptor is not the literal file: nothing was written and nothing failed. */
  | { status: "refused" };

/** Write one row, or count it failed. Never writes a byte of a failed row again. */
function landRow(active: Coordinator, row: HeldRow): LandOutcome {
  const startedAt = performance.now();
  let stage: "owner" | "open" | "verify" | "write" = "owner";
  let endOffset = 0;
  let wrote = false;
  try {
    // The lease is judged without touching the path, so a missing directory cannot read as a lost lease.
    if (!leaseHeld(active)) throw ledgerError("SPEND_LEDGER_OWNER_NOT_HELD");
    if (getConfigDir() !== active.configHome) throw ledgerError("ELEDGER_HOME");
    if (!active.handle) {
      stage = "open";
      recordOwnedConfigPath(active.home.path, active.path);
      active.handle = openVerifiedLedger(active.path, active.home, active.mayCreate, () => { active.mayCreate = false; }, active.expectedLive);
      active.expectedLive = null;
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
    endOffset = handle.endOffset += row.bytes.length;
    handle.tailSettled = true;
    handle.torn = false;
    wrote = true;
    recordStorageWrite("usage_ledger", performance.now() - startedAt, false);
  } catch (error) {
    if (!wrote) recordStorageWrite("usage_ledger", performance.now() - startedAt, true);
    if (stage === "verify" && active.handle) {
      retire(active.handle);
      active.handle = null;
    }
    fail(error);
    return { status: "failed", error };
  }
  try {
    row.onLanded({ endOffset });
  } catch (error) {
    // The row is already on disk: report it, never rewrite it and never count it as failed.
    report(`[usage-ledger] the append hook failed (${ledgerErrorCode(error)})`);
  }
  return { status: "landed" };
}

function refuseResume(active: Coordinator, counted = true): void {
  // The descriptor is the caller's until it proves to be the literal file, so no marker is written to it.
  if (active.handle) retireLedgerHandle(active.handle);
  active.handle = null;
  active.resumedUnproven = false;
  active.state = "frozen";
  active.epoch = ++epochCounter;
  if (counted) active.refusedResumes += 1;
  appenderListener?.refrozen();
}

/** Cutover turn 1. No file I/O. Stops writes, detaches the open descriptor (not closed) and returns it. */
export function freezeLedgerAppends(): { fence: LedgerAppendFence; detachedFd: number | undefined } {
  const active = coordinator;
  // A journal that is not yet applied and removed belongs to the open appender: a second cutover must wait for it.
  if (!active || active.state !== "open" || active.journal?.pending) throw ledgerError("EBUSY");
  // Flush any queued micro-batch ahead of freezing so rows accepted before freeze stay strictly before held rows.
  flushPendingBatch(active);
  active.state = "frozen";
  active.resumedUnproven = false;
  active.epoch = ++epochCounter;
  const detachedFd = active.handle?.fd;
  active.handle = null;
  return { fence: { ownerGeneration: active.ownerGeneration, epoch: active.epoch }, detachedFd };
}

/** Cutover turn 2. No file I/O. Installs a handle from `openLedgerSuccessor`, then drains held rows.
 * Throws and changes nothing for a stale fence; the caller still owns the descriptor then.
 */
export function resumeLedgerAppends(fence: LedgerAppendFence, verified: LedgerSuccessorHandle): void {
  const active = coordinator;
  if (!isIssuedLedgerSuccessor(verified)) throw ledgerError("EINVAL");
  if (!active || active.state !== "frozen" || fence.ownerGeneration !== active.ownerGeneration || fence.epoch !== active.epoch) {
    throw ledgerError("ESTALE");
  }
  consumeLedgerSuccessor(verified);
  // Keep resumedUnproven verification on the serving thread (one syscall check) so no second row
  // can race behind an unverified descriptor or strand a journaled drain; handHandleBackToWorker
  // transfers the verified handle to the worker right after it proves out.
  active.handle = handleFor(verified);
  active.resumedUnproven = true;
  active.state = "open";
  active.draining = false;
  scheduleDrain(active);
}

/**
 * Drain any in-flight async worker appends and detach the worker's open descriptor for a trim cutover.
 * Call immediately after `freezeLedgerAppends()` before handing the descriptor to `finalizeTrim`.
 */
export async function quiesceLedgerAppendWorker(fence: LedgerAppendFence, timeoutMs = 30_000): Promise<number | undefined> {
  const active = coordinator;
  if (!active || active.state !== "frozen" || fence.ownerGeneration !== active.ownerGeneration || fence.epoch !== active.epoch) {
    throw ledgerError("ESTALE");
  }
  if (!active.asyncWorker) return undefined;
  const reply = await runUsageAppendWorkerRequest({ op: "detach" }, timeoutMs);
  if (!reply.ok) throw ledgerError(reply.code);
  return reply.detachedFd;
}

/** Hand a clean serving-thread handle back to the append worker after verification or drain finishes. */
function handHandleBackToWorker(active: Coordinator): void {
  if (!active.asyncWorker || !active.handle || active.state !== "open" || !idle(active)) return;
  const handle = active.handle;
  if (handle.torn || !handle.tailSettled) return;
  active.handle = null;
  active.resumedUnproven = false;
  void runUsageAppendWorkerRequest({
    op: "installSuccessor",
    configId: active.workerConfigId,
    opened: { fd: handle.fd, dev: handle.identity.dev, ino: handle.identity.ino, size: BigInt(handle.endOffset) },
    resumedUnproven: false,
  }).then(
    reply => {
      if (!reply.ok) {
        closeLedgerFd(handle.fd);
        report(`[usage-ledger] failed to hand descriptor back to append worker (${reply.code})`);
      }
    },
    () => {
      closeLedgerFd(handle.fd);
      report("[usage-ledger] failed to hand descriptor back to append worker (worker error)");
    },
  );
}

function scheduleDrain(active: Coordinator): void {
  if (active.draining || idle(active)) return;
  active.draining = true;
  const epoch = active.epoch;
  setImmediate(() => (active.journal ? drainJournaled(active, epoch) : drainSlice(active, epoch)));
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
    if (landRow(active, next).status === "refused") requeueFront(active, next);
  }
  if (!current()) return;
  if (active.held.length > 0) scheduleDrain(active);
  else {
    handHandleBackToWorker(active);
    notifyIfDrained();
  }
}

/**
 * One slice of a journaled home: the journal applies its batch to the proved live descriptor and
 * each landed row takes its held entry. `draining` stays set until the slice ends, so a callback
 * that appends joins the journal instead of scheduling a second drain.
 */
function drainJournaled(active: Coordinator, epoch: number): void {
  const current = (): boolean => coordinator === active && active.state === "open" && active.epoch === epoch;
  if (!current()) return;
  let result: JournalSliceResult;
  try {
    if (!leaseHeld(active)) throw ledgerError("SPEND_LEDGER_OWNER_NOT_HELD");
    if (getConfigDir() !== active.configHome) throw ledgerError("ELEDGER_HOME");
    const handle = active.handle;
    if (!handle || !active.journal) throw ledgerError("EBADF");
    try {
      reverifyLedger(handle, active.path, active.home);
    } catch (error) {
      if (!active.resumedUnproven) throw error;
      active.draining = false;
      refuseResume(active);
      return;
    }
    active.resumedUnproven = false;
    active.mayCreate = false;
    repairLedgerPermissions(handle, Date.now());
    result = active.journal.drainSlice(handle, { rows: DRAIN_SLICE_ROWS, bytes: DRAIN_SLICE_BYTES }, (index, endOffset) => landedFromJournal(active, index, endOffset, current));
  } catch (error) {
    active.draining = false;
    if (current()) applicationFailed(active, error);
    return;
  }
  if (result === "applied") {
    active.settled = 0;
    active.countedRow = -1;
  }
  if (!current()) return;
  active.draining = false;
  if (result === "done" || idle(active)) {
    handHandleBackToWorker(active);
    notifyIfDrained();
  } else scheduleDrain(active);
}

/** A row of the batch reached the ledger: its held entry, if it still has one, runs its hook. */
function landedFromJournal(active: Coordinator, index: number, endOffset: number, current: () => boolean): boolean {
  if (index >= active.settled) {
    active.settled = index + 1;
    const next = active.held.shift();
    if (next) {
      active.heldBytes -= next.bytes.length;
      try { next.onLanded({ endOffset }); } catch (error) { report(`[usage-ledger] the append hook failed (${ledgerErrorCode(error)})`); }
    }
  }
  return current();
}

/**
 * The batch could not be applied: both journal files stay, no hook is dropped, and the appender
 * freezes until a resolution resumes it. Only a failed write of a row's own bytes counts, once per
 * row however often it is retried; a rename, anchor, identity or unlink error counts nothing and is
 * reported. The descriptor is closed without a marker so an anchored fragment stays comparable.
 */
function applicationFailed(active: Coordinator, error: unknown): void {
  const row = (error as { rowIndex?: unknown } | null)?.rowIndex;
  if (typeof row === "number") {
    if (row !== active.countedRow) fail(error);
    active.countedRow = row;
  } else {
    report(`[usage-ledger] a journaled batch could not be applied (${ledgerErrorCode(error)})`);
  }
  if (active.handle) closeLedgerFd(active.handle.fd);
  active.handle = null;
  refuseResume(active, false);
}

/** True while a journal is not yet applied and removed: a new cutover must wait for it. */
export function ledgerJournalPending(): boolean {
  return coordinator?.journal?.pending ?? false;
}

/** Resolves when no row is held, no worker append is in flight, and no journal file remains. */
export function heldLedgerAppendsDrained(signal?: AbortSignal): Promise<void> {
  if (coordinator && coordinator.state === "open") flushPendingBatch(coordinator);
  if (!coordinator || idle(coordinator)) return Promise.resolve();
  return new Promise(resolve => {
    drainWaiters.push(resolve);
    signal?.addEventListener("abort", () => { drainWaiters = drainWaiters.filter(waiter => waiter !== resolve); resolve(); }, { once: true });
  });
}

/** Wait for in-flight fenced worker appends to finish and close the worker's descriptor. */
export async function flushFencedLedgerAppends(timeoutMs = 5_000): Promise<void> {
  const active = coordinator;
  if (!active?.asyncWorker) return;
  const startedAt = Date.now();
  if (active.state === "open") flushPendingBatch(active);
  // A frozen or journal-lost appender cannot drain held/journaled rows at shutdown; only in-flight
  // worker writes can still land, so avoid burning the full shutdown deadline waiting on a fence.
  if (active.state === "open" && !active.journal?.lost && !idle(active)) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), Math.max(0, timeoutMs));
    try {
      await heldLedgerAppendsDrained(abort.signal);
    } finally {
      clearTimeout(timer);
    }
  } else if (active.inFlight.length > 0) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (coordinator === active && active.inFlight.length > 0 && Date.now() < deadline) {
      await Bun.sleep(5);
    }
  }
  const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
  if (remainingMs > 0) await closeUsageAppendWorker(remainingMs);
}

/** `fence` is what a caller must present to resume; it is undefined unless the appender is frozen. */
export function heldLedgerAppends(): Readonly<{
  rows: number;
  bytes: number;
  fence: LedgerAppendFence | undefined;
  refusedResumes: number;
  /** A journal file was found removed or replaced: rows behind it are not durable and no process-kill guarantee holds for them. */
  journalLost: boolean;
}> {
  const active = coordinator;
  const held = active ? outstanding(active) : { rows: 0, bytes: 0 };
  return {
    rows: held.rows,
    bytes: held.bytes,
    fence: active?.state === "frozen" ? { ownerGeneration: active.ownerGeneration, epoch: active.epoch } : undefined,
    refusedResumes: active?.refusedResumes ?? 0,
    journalLost: active?.journal?.lost ?? false,
  };
}
