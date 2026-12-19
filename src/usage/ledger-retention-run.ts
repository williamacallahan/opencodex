/**
 * The serving-thread side of a ledger trim and of the resolution of a crashed one. Loaded on demand by
 * `ledger-retention.ts`, so importing the retention module opens no database and starts no thread.
 *
 * A run takes its own reference on the spend lease before the first worker command and gives it back only
 * after the worker has exited, so a shutdown that releases the server's reference cannot let the final
 * release complete while a native call in the worker could still be mutating. When a trim ends with the
 * appender frozen (`trim-unresolved`, `cutover-uncertain`) the fence is kept here, and a resolution in
 * this process that proves which file is live resumes that exact fence.
 */
import { randomUUID } from "node:crypto";
import { fstatSync } from "node:fs";
import {
  acquireSpendLedgerOwner, assertSpendLedgerOwnerHeld, currentSpendLedgerOwnerGeneration, mintSpendLedgerStorage, onSpendLedgerOwnerReleasing, spendLedgerStorageHomeIdentity,
  type SpendLedgerOwnerLease,
} from "../lib/spend-ledger-owner";
import { spawnWorker } from "../lib/worker-embed";
import { identityOf, sameIdentity, type FileIdentity } from "./archive-binding";
import { inspectArchiveBinding } from "./archive-catalog";
import type { LiveIdentity, PublishedCutover } from "./archive-catalog-trim";
import { canonicalHome, createLivenessCell, type WorkerLeaseTicket } from "./archive-lease";
import {
  fencedLedgerAppendsActive, freezeLedgerAppends, heldLedgerAppends, ledgerJournalPending, quiesceLedgerAppendWorker, resumeLedgerAppends, type LedgerAppendFence,
} from "./ledger-append";
import { closeLedgerFd, openLedgerSuccessor } from "./ledger-append-io";
import { getConfigDir } from "../config";
import { currentLedgerPublication, markLedgerCutoverInFlight, publishLedgerCutover, registerLedgerHomeSpelling, type LedgerCutover } from "./ledger-publication";
import { clearReplayGrant, issueReplayGrant, setLedgerOperationRunning } from "./ledger-replay-grant";
import { WorkerChannel, WorkerTimeoutError } from "./ledger-retention-channel";
import { OwnedFd } from "./ledger-retention-files";
import type { CatalogTotalsOutcome } from "./ledger-retention-catalog-totals";
import type { ArchiveExpiryDeferral, ArchiveExpiryOutcome } from "./ledger-retention-expiry";
import type { TrimDeferReason } from "./ledger-retention-engine";
import type { RetentionReply } from "./ledger-retention-protocol";
import type { ResolveOutcome } from "./ledger-retention-resolve";
import type { LedgerStartupOutcome } from "./ledger-retention-startup";
import { usageLogPath } from "./log";
import { USAGE_LEDGER_TRIM_ATTEMPT_MS } from "./retention-contract";
import { userCostSnapshot } from "./user-cost-overlays";

export type LedgerTrimDeferReason = TrimDeferReason | "not-bound" | "lease-not-held" | "worker-failed" | "trim-in-progress" | "appender-frozen" | "appender-inactive" | "cancelled";

export type LedgerTrimOutcome =
  | { kind: "unchanged"; bytes: number }
  /** `cleanup` is set when an operation was aborted: `confirmed`, or `outstanding` (an object remains, which only blocks the next trim). */
  | { kind: "deferred"; reason: LedgerTrimDeferReason; cleanup?: "confirmed" | "outstanding" }
  | { kind: "published"; publication: PublishedCutover; prefixBytes: number; successorBytes: number; durationMs: number }
  /** The abort was not recorded, so an operation may still be pending: the appender stays frozen until a resolution decides it. */
  | { kind: "trim-unresolved"; detail: string }
  /** The appender stays frozen: rows queue to its bound and are then refused and counted. An operation may or may not be pending. */
  | { kind: "cutover-uncertain"; detail: string };

/** Inputs that only tests change: deadlines and the worker factory. */
export interface LedgerTrimTestOptions {
  readonly attemptMs?: number;
  readonly finalizeMs?: number;
  readonly spawn?: () => Worker;
  /** Archive expiry's time source; its anchor lives on the object, so a test that needs a fresh one passes a fresh clock. */
  readonly clock?: ExpiryClock;
}

const FINALIZE_REPLY_LIMIT_MS = 30_000;
/** The fence this coordinator kept, if the appender is still frozen under exactly it; a deactivated or resumed appender drops it. */
function keptFence(): LedgerAppendFence | null {
  const frozen = heldLedgerAppends().fence;
  if (!heldFence || !frozen || frozen.epoch !== heldFence.epoch || frozen.ownerGeneration !== heldFence.ownerGeneration) heldFence = null;
  return heldFence;
}

const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
const liveCells = new Set<{ release(): void }>();
let releaseHookRegistered = false;
let inFlight: Promise<unknown> | null = null;
let heldFence: LedgerAppendFence | null = null;
/** Counts cancellations, so a startup can tell that one arrived while it ran. */
let cancellations = 0;

/**
 * Resolves once no trim command is outstanding, the worker has exited and the lease reference is released.
 * It waits with no time bound: releasing the lease while a native call in the worker can still mutate would be worse.
 */
export function settleLedgerTrim(): Promise<void> {
  return inFlight ? inFlight.then(() => undefined, () => undefined) : Promise.resolve();
}

/** Ask the running trim to stop at its next check; the worker replies and exits, and `settleLedgerTrim` then resolves. */
export function cancelLedgerTrim(): void {
  cancellations += 1;
  for (const cell of liveCells) cell.release();
}

/**
 * Turn 1 opens the file the path names and checks it is the expected one (file I/O is allowed here); the
 * next turn resumes with no I/O; a handle the appender did not consume is closed in a third turn. A cutover is
 * installed in the resume turn itself: resuming only queues draining on a later turn, so no append callback and
 * no reader runs between the resume and the install, and nothing here awaits or touches a file after it.
 */
async function reopenAndResume(fence: LedgerAppendFence, path: string, expected: FileIdentity, change?: LedgerCutover): Promise<boolean> {
  await turn();
  let handle: ReturnType<typeof openLedgerSuccessor> | undefined;
  let matches = false;
  try {
    handle = openLedgerSuccessor(path);
    const identity = identityOf(fstatSync(handle.fd, { bigint: true }));
    matches = identity.ino === expected.ino && identity.birthNs === expected.birthNs;
  } catch { /* an unreadable path is not the expected file */ }
  await turn();
  let resumed = false;
  if (handle && matches) {
    try {
      resumeLedgerAppends(fence, handle);
      resumed = true;
    } catch { /* the descriptor is still the caller's */ }
  }
  if (resumed && change) publishLedgerCutover(change);
  if (handle && !resumed) {
    await turn();
    closeLedgerFd(handle.fd);
  }
  return resumed;
}

interface Session {
  readonly channel: WorkerChannel;
  readonly cell: ReturnType<typeof createLivenessCell>;
  readonly home: string;
  readonly storeId: string | undefined;
  readonly generation: number;
  /** The home directory as the lease owner recorded it when the lease was taken; the worker refuses any other directory at that path. */
  readonly homeIdentity: WorkerLeaseTicket["homeIdentity"];
  /** The appender's old descriptor: the worker borrows it, and only this side closes it, once the worker is gone. */
  detached?: OwnedFd;
}

const ticketFor = (session: Session): WorkerLeaseTicket => ({
  home: session.home, ...(session.storeId === undefined ? {} : { storeId: session.storeId }),
  generation: session.generation, bootNonce: randomUUID(), liveness: session.cell.buffer, homeIdentity: session.homeIdentity,
});

/** Everything a run needs before its first command: the lease reference, the cancellation cell and a constructed worker. */
async function withSession<T>(
  home: string, scope: "marker" | "none", test: LedgerTrimTestOptions | undefined,
  stopped: (reason: LedgerTrimDeferReason) => T, use: (session: Session) => Promise<T>,
  precondition?: () => LedgerTrimDeferReason | undefined,
): Promise<T> {
  // A resolution may start from a store that is not intact; the worker, holding the lease, inspects and repairs it.
  const binding = scope === "marker" ? inspectArchiveBinding(home, "marker") : undefined;
  if (binding && binding.state !== "bound") return stopped("not-bound");
  const refused = precondition?.();
  if (refused) return stopped(refused);
  const canonical = binding?.home ?? canonicalHome(home);
  // File I/O is allowed here, never in the install turn: readers may spell this directory the way the process is
  // configured rather than the way this call was given it, and a later trim must still reach them.
  registerLedgerHomeSpelling(home, canonical);
  const serving = getConfigDir();
  if (canonicalHome(serving) === canonical) registerLedgerHomeSpelling(serving, canonical);
  let reference: SpendLedgerOwnerLease;
  try {
    assertSpendLedgerOwnerHeld(canonical);
    // The reference is what keeps the lease alive until the worker has stopped mutating.
    reference = acquireSpendLedgerOwner(canonical);
  } catch {
    return stopped("lease-not-held");
  }
  let cell: ReturnType<typeof createLivenessCell> | undefined;
  let channel: WorkerChannel | undefined;
  let session: Session | undefined;
  try {
    cell = createLivenessCell();
    liveCells.add(cell);
    if (!releaseHookRegistered) {
      releaseHookRegistered = true;
      onSpendLedgerOwnerReleasing(() => cancelLedgerTrim());
    }
    channel = new WorkerChannel(test?.spawn ? test.spawn() : spawnWorker(new URL("./ledger-retention-worker.ts", import.meta.url).href, "usage-ledger-retention-worker"));
    session = {
      channel, cell, home: canonical, storeId: binding?.storeId, generation: currentSpendLedgerOwnerGeneration(),
      homeIdentity: spendLedgerStorageHomeIdentity(mintSpendLedgerStorage("usage.jsonl")),
    };
    return await use(session);
  } catch (error) {
    if (error instanceof CleanupDefectError) throw error;
    return stopped("worker-failed");
  } finally {
    cell?.release();
    if (cell) liveCells.delete(cell);
    try {
      await channel?.stop();
    } finally {
      // Only now is it certain the worker no longer uses the descriptor or the lease.
      session?.detached?.close();
      try { reference.release(); } catch { /* the lease module reports a failed final release through its own state */ }
    }
  }
}

async function runTrim(input: { home: string; maxBytes: number; maxPrefixBytes?: number }, test: LedgerTrimTestOptions | undefined): Promise<LedgerTrimOutcome> {
  // A journal still draining belongs to the open appender; a cutover must not start until it is applied and removed.
  if (keptFence() || heldLedgerAppends().fence || ledgerJournalPending()) return { kind: "deferred", reason: "appender-frozen" };
  return withSession<LedgerTrimOutcome>(input.home, "marker", test, reason => ({ kind: "deferred", reason }), async session => {
    const attemptMs = test?.attemptMs ?? USAGE_LEDGER_TRIM_ATTEMPT_MS;
    const started = Date.now();
    let reply: RetentionReply;
    try {
      reply = await session.channel.request({ type: "prepare", ticket: ticketFor(session), maxBytes: input.maxBytes, ...(input.maxPrefixBytes === undefined ? {} : { maxPrefixBytes: input.maxPrefixBytes }), attemptMs }, attemptMs);
    } catch (error) {
      session.cell.release();
      return { kind: "deferred", reason: error instanceof WorkerTimeoutError ? "attempt-timeout" : "worker-failed" };
    }
    if (reply.type === "unchanged") return { kind: "unchanged", bytes: reply.bytes };
    if (reply.type === "deferred") {
      if (reply.deferral.defect) throw new CleanupDefectError(reply.deferral.defect);
      return deferredFrom(reply.deferral);
    }
    if (reply.type !== "prepared") return { kind: "deferred", reason: "worker-failed" };
    // Readers that find the file replaced before the token is installed keep what they hold and answer busy meanwhile.
    markLedgerCutoverInFlight(session.home, input.home, true);
    try {
      return await cutOver(session, { path: usageLogPath(session.home), configuredHome: input.home, opId: reply.opId, source: reply.source, started, deadline: started + attemptMs, finalizeMs: test?.finalizeMs ?? FINALIZE_REPLY_LIMIT_MS });
    } finally {
      markLedgerCutoverInFlight(session.home, input.home, false);
    }
    // Appends are the caller's to activate, after it has resolved the home: a trim never starts them itself.
  }, () => (fencedLedgerAppendsActive() ? undefined : "appender-inactive"));
}

/** A cleanup exception that was not an expected I/O failure, raised once the appender has been settled. */
class CleanupDefectError extends Error {
  constructor(defect: { name: string; message: string; stack?: string }) {
    super(`ledger trim cleanup failed: ${defect.message}`, { cause: Object.assign(new Error(defect.message), { name: defect.name, ...(defect.stack ? { stack: defect.stack } : {}) }) });
    this.name = "CleanupDefectError";
  }
}

/** An abort the worker could not record leaves an operation that may be pending, which no deferral may hide. */
const deferredFrom = (deferral: { reason: TrimDeferReason; cleanup: string }): LedgerTrimOutcome =>
  deferral.cleanup === "pending"
    ? { kind: "trim-unresolved", detail: `the trim was deferred (${deferral.reason}) and its abort was not confirmed` }
    : { kind: "deferred", reason: deferral.reason, ...(deferral.cleanup === "confirmed" || deferral.cleanup === "outstanding" ? { cleanup: deferral.cleanup } : {}) };

async function cutOver(
  session: Session, context: { path: string; configuredHome: string; opId: string; source: LiveIdentity; started: number; deadline: number; finalizeMs: number },
): Promise<LedgerTrimOutcome> {
  const { channel } = session;
  // Cutover turn 1: no file I/O and no await between the lease and deadline checks and the freeze.
  let fence: LedgerAppendFence | undefined;
  let finalizing: Promise<RetentionReply>;
  try {
    if (currentSpendLedgerOwnerGeneration() !== session.generation) throw new Error("the lease generation changed");
    if (Date.now() > context.deadline) throw new WorkerTimeoutError();
    const frozen = freezeLedgerAppends();
    fence = frozen.fence;
    let detachedFd = frozen.detachedFd;
    if (detachedFd === undefined) {
      detachedFd = await quiesceLedgerAppendWorker(fence, Math.max(1_000, context.deadline - Date.now()));
      if (detachedFd !== undefined) session.detached = new OwnedFd(detachedFd);
      if (currentSpendLedgerOwnerGeneration() !== session.generation) throw new Error("the lease generation changed");
      if (heldLedgerAppends().fence?.epoch !== fence.epoch) throw new Error("the appender fence changed");
      if (Date.now() > context.deadline) throw new WorkerTimeoutError();
    } else {
      session.detached = new OwnedFd(detachedFd);
    }
    finalizing = channel.request({ type: "finalize", detachedFd }, context.finalizeMs);
  } catch (error) {
    if (fence) heldFence = fence;
    const abandoned = await channel.request({ type: "abandon" }, context.finalizeMs).catch(() => undefined);
    const reason = error instanceof WorkerTimeoutError ? "attempt-timeout" : "appender-unavailable";
    // Only a reply that confirms a durable abort lets this be an ordinary deferral. A refused abort, a timeout or a
    // worker that exited leaves an operation that may still be pending, and a later trim would meet it with no trace of why.
    const cleanup = abandoned?.type === "deferred" ? abandoned.deferral.cleanup : undefined;
    if (cleanup === "confirmed") return { kind: "deferred", reason };
    if (cleanup === "outstanding") return { kind: "deferred", reason, cleanup };
    return { kind: "trim-unresolved", detail: `the cutover could not start (${reason}) and the abort of the prepared trim was not confirmed` };
  }
  let reply: RetentionReply;
  try {
    reply = await finalizing;
  } catch {
    // Whether the rename happened is unknown; the cell cancels what the worker has not yet done.
    session.cell.release();
    heldFence = fence;
    return { kind: "cutover-uncertain", detail: "the trim worker stopped or fell silent while the cutover was in flight" };
  }
  if (reply.type !== "finalized") {
    heldFence = fence;
    return { kind: "cutover-uncertain", detail: "the trim worker failed while the cutover was in flight" };
  }
  const { outcome } = reply;
  if (outcome.kind === "cutover-uncertain") {
    heldFence = fence;
    return outcome;
  }
  if (outcome.kind === "published") {
    // Another operation's reply, or an epoch that does not advance, is not this trim's cutover: nothing is installed.
    if (outcome.publication.opId !== context.opId || outcome.publication.epoch <= (currentLedgerPublication(session.home)?.epoch ?? 0)) {
      heldFence = fence;
      return { kind: "cutover-uncertain", detail: "the trim worker published a cutover this trim did not start" };
    }
    // Proof for readers that this publication is one direct cut of the file they last read: in-memory comparisons only.
    const previous = currentLedgerPublication(session.home);
    const base = previous ? previous.trimmedPrefixBytes : 0;
    const { publication, prefixBytes, successorBytes } = outcome;
    const adjacent = publication.epoch === (previous?.epoch ?? 0) + 1 && base !== undefined
      && (!previous || sameIdentity(previous.live, context.source)) && !sameIdentity(publication.live, context.source)
      && Number.isSafeInteger(successorBytes) && successorBytes > 0 && Number.isSafeInteger(prefixBytes) && prefixBytes > 0
      && publication.segment.epoch === publication.epoch && prefixBytes === publication.segment.bytes && publication.segment.opId === context.opId
      && Number.isSafeInteger(base + prefixBytes) && base + prefixBytes === publication.trimmedPrefixBytes;
    const change: LedgerCutover = { home: session.home, configuredHome: context.configuredHome, publication: {
      ...publication, ...(adjacent && { adjacentCut: { opId: context.opId, predecessor: context.source, archivedBytes: prefixBytes, successorBytes } }),
    } };
    if (!await reopenAndResume(fence, context.path, outcome.publication.live, change)) {
      heldFence = fence;
      return { kind: "cutover-uncertain", detail: "the ledger path no longer names the published successor" };
    }
    return {
      kind: "published", publication: outcome.publication, prefixBytes: outcome.prefixBytes, successorBytes: outcome.successorBytes,
      durationMs: Date.now() - context.started,
    };
  }
  // The old file is resumed on only after the abort is durable; cleanup that is still outstanding only blocks the next trim.
  if (outcome.cleanup === "pending" || outcome.cleanup === "none") {
    heldFence = fence;
    return { kind: "trim-unresolved", detail: `the trim stopped (${outcome.reason}) but its abort was not recorded` };
  }
  if (!await reopenAndResume(fence, context.path, context.source)) {
    heldFence = fence;
    return { kind: "cutover-uncertain", detail: "the old ledger could not be reopened after the abort" };
  }
  // Cleanup that failed unexpectedly is raised only now that the appender is running on the proved old file.
  if (outcome.defect) throw new CleanupDefectError(outcome.defect);
  return deferredFrom(outcome);
}

function exclusive<T>(run: () => Promise<T>, busy: T): Promise<T> {
  if (inFlight) return Promise.resolve(busy);
  setLedgerOperationRunning(true);
  const started = run().finally(() => { inFlight = null; setLedgerOperationRunning(false); });
  inFlight = started;
  return started;
}

export function runLedgerTrim(input: { home: string; maxBytes: number; maxPrefixBytes?: number }, test?: LedgerTrimTestOptions): Promise<LedgerTrimOutcome> {
  return exclusive(() => runTrim(input, test), { kind: "deferred", reason: "trim-in-progress" });
}

/** The identity a resolution proved the ledger path to name, when it permits appends. */
function provedLive(outcome: ResolveOutcome): LiveIdentity | null {
  if (outcome.kind === "aborted" || outcome.kind === "nothing-pending") return outcome.live;
  return outcome.kind === "finished" ? outcome.publication.live : null;
}

/** What a resolution returns: the worker's outcome, or that outcome inside `appender-frozen` when this process could not resume the fence it holds. */
export type LedgerResolutionOutcome = ResolveOutcome | { kind: "appender-frozen"; resolved: ResolveOutcome };

/** A resolution that proves which file the ledger path names, so held rows may be applied to it. */
export type ProvedLedgerResolution = Extract<LedgerResolutionOutcome, { kind: "finished" | "aborted" | "nothing-pending" }>;

export function runLedgerTrimResolution(input: { home: string }, test?: LedgerTrimTestOptions): Promise<LedgerResolutionOutcome> {
  return exclusive(() => withSession<LedgerResolutionOutcome>(input.home, "none", test, reason => ({ kind: "refused", refusal: reason }), async session => {
    let outcome: ResolveOutcome;
    try {
      const reply = await session.channel.request({ type: "resolve", ticket: ticketFor(session) }, test?.attemptMs ?? 30 * 60_000);
      outcome = reply.type === "resolved" ? reply.outcome : { kind: "refused", refusal: "worker-failed" };
    } catch {
      session.cell.release();
      return { kind: "refused", refusal: "worker-failed" };
    }
    // A frozen appender is resumed only on a file the resolution proved live; any other outcome keeps it. The fence is the one
    // this coordinator kept, or else the appender's current one: a resumed successor that fails its first recheck refreezes the
    // appender under a fence nobody here holds, and only a resolution that proves the file can release it.
    const live = provedLive(outcome);
    const fence = keptFence() ?? heldLedgerAppends().fence;
    let result: LedgerResolutionOutcome = outcome;
    // `nothing-pending` with a positive epoch covers an acknowledgement lost after the catalog commit, and an `aborted`
    // one a restart that rolled back a later trim: both carry the cut the committed epoch proved.
    const publication = outcome.kind === "finished" ? outcome.publication
      : (outcome.kind === "nothing-pending" || outcome.kind === "aborted") && outcome.live && outcome.epoch > 0
        ? { epoch: outcome.epoch, live: outcome.live, trimmedPrefixBytes: outcome.trimmedPrefixBytes } : undefined;
    const change: LedgerCutover | undefined = publication ? { home: session.home, configuredHome: input.home, publication } : undefined;
    if (fence && live) {
      if (await reopenAndResume(fence, usageLogPath(session.home), live, change)) heldFence = null;
      else result = { kind: "appender-frozen", resolved: outcome };
    } else if (!fence && change) publishLedgerCutover(change);
    if (outcome.kind === "aborted" && outcome.defect) throw new CleanupDefectError(outcome.defect);
    return result;
  }), { kind: "refused", refusal: "trim-in-progress" });
}

/**
 * Server startup on the worker (`startupCommand`): bind when allowed, resolve, apply the held rows, sample. The grant for
 * `activateFencedLedgerAppends` is issued here and only here, for the binding object returned, and only after the worker
 * has exited and the pass is checked afresh: not cancelled, the lease generation current, the marker still naming the
 * returned store. A new startup withdraws any earlier unspent grant first, so a refusal or failure leaves none. The grant
 * carries the live file the worker proved, which the appender's first open must find. A positive-epoch resolution installs
 * its publication like any resolution of a crashed trim.
 */
export function runLedgerStartup(input: { home: string; allowBind: boolean }, test?: LedgerTrimTestOptions): Promise<LedgerStartupOutcome> {
  return exclusive(async () => {
    clearReplayGrant();
    const cancelledBefore = cancellations;
    let proved: { readonly home: string; readonly generation: number } | undefined;
    const outcome = await withSession<LedgerStartupOutcome>(input.home, "none", test, reason => ({ kind: "refused", reason }), async session => {
      let reply: RetentionReply;
      try {
        reply = await session.channel.request({ type: "startup", ticket: ticketFor(session), allowBind: input.allowBind }, test?.attemptMs ?? 30 * 60_000);
      } catch {
        session.cell.release();
        return { kind: "refused", reason: "worker-failed" };
      }
      if (reply.type !== "startup-complete") return { kind: "refused", reason: "worker-failed" };
      proved = { home: session.home, generation: session.generation };
      return reply.outcome;
    }, () => (fencedLedgerAppendsActive() ? "appender-frozen" : undefined));
    // Whatever the worker decided (an unbound home included), a caller must not act on it once shutdown began.
    if (cancellations !== cancelledBefore) return { kind: "refused", reason: "cancelled" };
    if (outcome.kind !== "bound" || !proved) return outcome;
    // The worker has exited: nothing below can race its journal work.
    const { binding, resolution } = outcome;
    const marker = inspectArchiveBinding(proved.home, "marker");
    if (binding.home !== proved.home || currentSpendLedgerOwnerGeneration() !== proved.generation || fencedLedgerAppendsActive()
      || marker.state !== "bound" || marker.storeId !== binding.storeId) return { kind: "refused", reason: "replay-unavailable" };
    try { assertSpendLedgerOwnerHeld(proved.home); } catch { return { kind: "refused", reason: "lease-not-held" }; }
    const live = resolution.kind === "finished" ? resolution.publication.live : resolution.live;
    issueReplayGrant(binding, proved.generation, live ?? "absent");
    const publication = resolution.kind === "finished" ? resolution.publication
      : resolution.live && resolution.epoch > 0 ? { epoch: resolution.epoch, live: resolution.live, trimmedPrefixBytes: resolution.trimmedPrefixBytes } : undefined;
    if (publication) publishLedgerCutover({ home: proved.home, configuredHome: input.home, publication });
    return outcome;
  }, { kind: "refused", reason: "trim-in-progress" });
}

/**
 * Build and attach one published segment's totals object on the worker. Needs this process to hold the home's
 * lease and spawns nothing otherwise; shares the trim's admission, so a build never overlaps a trim or another
 * build (`pending` then, to be asked again).
 */
export function runCatalogTotals(input: { home: string; segmentId: string }, test?: LedgerTrimTestOptions): Promise<CatalogTotalsOutcome> {
  const failed: CatalogTotalsOutcome = { kind: "failed", failure: { reason: "build-error" } };
  return exclusive(() => withSession<CatalogTotalsOutcome>(input.home, "marker", test, reason => (reason === "worker-failed" ? failed : { kind: "pending" }), async session => {
    try {
      const reply = await session.channel.request({ type: "build-totals", ticket: ticketFor(session), segmentId: input.segmentId, pricing: userCostSnapshot() }, test?.attemptMs ?? 30 * 60_000);
      return reply.type === "totals-built" ? reply.outcome : failed;
    } catch {
      session.cell.release();
      return failed;
    }
  }), { kind: "pending" });
}

/** The wall clock and a monotonic one, with the anchor taken from them; tests pass their own, so the state is theirs. */
export interface ExpiryClock {
  readonly wallMs: () => number;
  readonly monotonicMs: () => number;
  anchor?: { readonly wallMs: number; readonly monotonicMs: number; cutoffMs: number };
}
const systemClock: ExpiryClock = { wallMs: () => Date.now(), monotonicMs: () => performance.now() };
const MAX_DATE_MS = 8.64e15;

/**
 * The cutoff of one admitted pass: the wall clock now, but never beyond the first admitted reading plus the monotonic
 * time since it (a wall clock that jumped forward proves nothing), and never behind the previous cutoff. The first
 * admitted pass anchors on the wall clock itself, which is why a deployment needs a synchronized clock. An invalid
 * wall reading has no cutoff.
 */
function passCutoff(clock: ExpiryClock): number | undefined {
  const wall = clock.wallMs();
  const monotonic = clock.monotonicMs();
  if (!Number.isSafeInteger(wall) || wall < 0 || wall > MAX_DATE_MS || !Number.isFinite(monotonic)) return undefined;
  clock.anchor ??= { wallMs: wall, monotonicMs: monotonic, cutoffMs: wall };
  const { anchor } = clock;
  anchor.cutoffMs = Math.max(anchor.cutoffMs, Math.min(wall, anchor.wallMs + Math.floor(monotonic - anchor.monotonicMs)));
  return anchor.cutoffMs;
}

const expiryReasonOf = (reason: LedgerTrimDeferReason): ArchiveExpiryDeferral =>
  reason === "lease-not-held" || reason === "worker-failed" || reason === "cancelled" ? reason : reason === "not-bound" ? "catalog-refused" : "busy";

const expiryPermissions = new Set<{ release(): void }>();

/** Stop the running expiry pass from retiring another segment; a deletion it already recorded still completes. */
export function withdrawArchiveExpiry(): void {
  for (const permission of expiryPermissions) permission.release();
}

/**
 * One pass of archive expiry on the worker; shares the trim's admission, so it never overlaps a trim or a totals build (`busy`).
 * The time comes from this process, read only once the binding, the lease and the worker slot are held.
 */
export function runArchiveExpiry(input: { home: string; permitted?: () => boolean }, test?: LedgerTrimTestOptions): Promise<ArchiveExpiryOutcome> {
  const failed: ArchiveExpiryOutcome = { kind: "deferred", removed: 0, reason: "worker-failed" };
  const clock = test?.clock ?? systemClock;
  return exclusive(() => withSession<ArchiveExpiryOutcome>(input.home, "marker", test, reason => ({ kind: "deferred", removed: 0, reason: expiryReasonOf(reason) }), async session => {
    const nowMs = passCutoff(clock);
    if (nowMs === undefined) return { kind: "deferred", removed: 0, reason: "clock-untrusted" };
    // The pass's own permission, so withdrawing it never ends the lease the way a shutdown does; checked once more here, where
    // a withdrawal that arrived while the worker was being built would otherwise be missed.
    const permission = createLivenessCell();
    expiryPermissions.add(permission);
    if (input.permitted && !input.permitted()) permission.release();
    try {
      const reply = await session.channel.request({ type: "expire-archive", ticket: ticketFor(session), nowMs, permission: permission.buffer }, test?.attemptMs ?? 5 * 60_000);
      return reply.type === "archive-expired" ? reply.outcome : failed;
    } catch (error) {
      session.cell.release();
      // A timeout is not an operator's cancellation: the schedule goes on.
      return error instanceof WorkerTimeoutError ? { kind: "deferred", removed: 0, reason: "attempt-timeout" } : failed;
    } finally {
      expiryPermissions.delete(permission);
    }
  }), { kind: "deferred", removed: 0, reason: "busy" });
}
