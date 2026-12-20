import { createHash } from "node:crypto";
import { flushAntigravityReplay } from "../adapters/google-antigravity-replay";
import { flushResponseState } from "../responses/state";
import { setStorageCleanupPolicyLiveSink } from "../storage/policy";
import {
  abortStorageCleanupPolicyJobAsync,
  setStorageCleanupPolicyJobLiveApply,
} from "../storage/policy-job";
import { abortRestoreTrashJobAsync } from "../storage/restore-job";
import { stopStorageCleanupScheduler } from "../storage/policy-scheduler";
import { inferenceHoldActive } from "../lib/inference-hold";
import { runDrainStartHooks, runOptionalAsyncFlushHooks, runOptionalShutdownHooks } from "../lib/optional-shutdown-hooks";
import { inboundBodyBudget } from "./inbound-body-budget";
import { stopStateStoreSweeper } from "../lib/state-store-sweeper";
import {
  cancelQueuedStorageWorkerSpawns,
  drainStorageWorkers,
} from "../storage/worker-lifecycle";
import { createAdmissionGate, MAX_ACTIVE_TURNS, type AdmissionLease, type AdmissionMetrics } from "../lib/admission";
import { codexWebSocketAdmissionMetrics } from "../codex/websocket-registry";
import { storageMutationAdmissionMetrics } from "../storage/storage-mutation-coordinator";
import { storageWorkerAdmissionMetrics } from "../storage/worker-lifecycle";
import {
  backgroundShellAdmissionMetrics,
  beginBackgroundShellShutdown,
  terminateAllBackgroundShells,
} from "../adapters/cursor/native-exec-shell";
import type { CodexAccountSelectionAdmission } from "../codex/auth-context";
import { releaseNativeMainStartupLifecycle } from "../codex/native-profile-startup";
import { ServerShutdownError } from "../lib/abort";
import { createTurnDispatchReceipt, type TurnDispatchReceipt } from "../lib/provider-admission-wait";
import { usageLedgerAdmissionStatus, usageLedgerUnderPressure } from "../usage/ledger-admission";

// ---------------------------------------------------------------------------
// Active turn tracking + graceful shutdown drain
// ---------------------------------------------------------------------------

export { MAX_ACTIVE_TURNS };
// Lanes stay below the turn cap so a lane-saturated hub still admits laneless native turns (f7d66e078 raised both to equal values).
export const MAX_ACTIVE_SESSION_LANES = MAX_ACTIVE_TURNS * 3 / 4;
export const SESSION_LANE_ID_BYTES = 32;
const turnGate = createAdmissionGate("active_turns", MAX_ACTIVE_TURNS);
export interface ActiveTurnLease extends AdmissionLease {
  /** The turn's single answer to "may this turn already have run?"; capacity release never clears it. */
  readonly dispatchReceipt: TurnDispatchReceipt;
  attach(lease: AdmissionLease): void;
  /** Claim a conversation lane once its authenticated identity becomes known. */
  claimSessionLane(sessionLaneId: string): boolean;
  cancel(reason: unknown): void;
  bindAbortSignal(signal: AbortSignal): () => void;
  bindAbortController(ac: AbortController): void;
  unbindAbortController(ac: AbortController): void;
  /**
   * Abort `ac` when this lease is cancelled, without holding the lease open: unlike
   * `bindAbortController`, unlinking never releases the turn. A cancellation recorded before
   * the link aborts `ac` at once, so work that starts after a forced cut never sends.
   */
  linkCancellation(ac: AbortController): () => void;
  beginCodexAccountSelection(): CodexAccountSelectionAdmission;
  isTransferred(): boolean;
}
const activeTurns = new Map<AbortController, ActiveTurnLease>();
const admittedTurns = new Set<ActiveTurnLease>();
const activeSessionLaneRefCounts = new Map<string, number>();
let sessionLanePeak = 0;
let sessionLaneAdmitted = 0;
let sessionLaneRejected = 0;
const knownTurnControllers = new WeakSet<AbortController>();
let turnReleaseMisses = 0;
/**
 * One process-lifetime shutdown state, so every predicate below derives from one value instead of
 * re-reading a latch: `serving` admits inference and reports ready; `announcing` still admits but
 * reports pending, which is how the holding gate learns to stop forwarding before `draining`
 * begins to refuse; `draining` refuses inference and reports pending.
 */
type ShutdownPhase = "serving" | "announcing" | "draining";
let shutdownPhase: ShutdownPhase = "serving";
const temporaryDrainOwners = new Set<symbol>();
const nativeMainDrainOwners = new Set<symbol>();
const temporaryDrainWaiters = new Set<() => void>();
const nativeMainTurns = new Set<ActiveTurnLease>();
let nativeMainSelections = 0;
let legacyDrainLease: AdmissionLease | null = null;
let recyclingForExit = false;
let _serverRef: ReturnType<typeof Bun.serve> | undefined;
let serverStopFlights = new WeakMap<ReturnType<typeof Bun.serve>, Promise<void>>();
let serverStartupReleaseFlights = new WeakMap<ReturnType<typeof Bun.serve>, Promise<void>>();
let releaseServerStartupLifecycleImpl: typeof releaseNativeMainStartupLifecycle = releaseNativeMainStartupLifecycle;

export function setServerRef(server: ReturnType<typeof Bun.serve> | undefined): void { _serverRef = server; }
/**
 * Legacy/test-only drain control. Production scoped operations must use a lease,
 * while process shutdown uses the irreversible shutdown latch.
 */
export function setDraining(value: boolean): void {
  if (value) {
    legacyDrainLease ??= acquireTemporaryDrain("legacy");
  } else {
    legacyDrainLease?.release();
    legacyDrainLease = null;
  }
}

function temporaryDrainCount(): number {
  return temporaryDrainOwners.size + nativeMainDrainOwners.size;
}

function notifyTemporaryDrainsSettled(): void {
  if (temporaryDrainCount() !== 0) return;
  for (const resolve of temporaryDrainWaiters) resolve();
  temporaryDrainWaiters.clear();
}

/** Acquire the single owner-scoped global data-plane fence. */
export function acquireTemporaryDrain(owner: string): AdmissionLease | null {
  if (shutdownPhase !== "serving" || temporaryDrainCount() > 0) return null;
  const token = Symbol(owner);
  temporaryDrainOwners.add(token);
  let active = true;
  return {
    release() {
      if (!active) return;
      active = false;
      temporaryDrainOwners.delete(token);
      notifyTemporaryDrainsSettled();
    },
  };
}

/** Fence only turns that select the native Codex `__main__` account. */
export function acquireNativeMainProfileDrain(owner: string): AdmissionLease | null {
  if (shutdownPhase !== "serving" || temporaryDrainCount() > 0) return null;
  const token = Symbol(owner);
  nativeMainDrainOwners.add(token);
  let active = true;
  return {
    release() {
      if (!active) return;
      active = false;
      nativeMainDrainOwners.delete(token);
      notifyTemporaryDrainsSettled();
    },
  };
}

/** Permanently fence this process for shutdown; scoped lease release cannot clear it. */
/**
 * Announce an imminent drain while still admitting inference, so `/readyz` reports pending for the
 * holding gate and it stops forwarding before the drain begins to refuse.
 */
export function beginShutdownAnnouncement(): boolean {
  if (shutdownPhase !== "serving") return false;
  shutdownPhase = "announcing";
  return true;
}

export function beginShutdownDrain(): boolean {
  if (shutdownPhase === "draining") return false;
  shutdownPhase = "draining";
  return true;
}

export function isShutdownDraining(): boolean { return shutdownPhase === "draining"; }

/** True from the first shutdown phase: new work must no longer be scheduled once a stop has begun. */
export function isShutdownStarted(): boolean { return shutdownPhase !== "serving"; }

export function waitForTemporaryDrains(): Promise<void> {
  if (temporaryDrainCount() === 0) return Promise.resolve();
  return new Promise(resolve => temporaryDrainWaiters.add(resolve));
}

/** Wait for scoped drains without allowing them to outlive the shutdown deadline. */
async function waitForTemporaryDrainsUntil(deadlineMs: number): Promise<boolean> {
  if (temporaryDrainCount() === 0) return true;
  const remainingMs = Math.max(0, deadlineMs - Date.now());
  if (remainingMs === 0) return false;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (drained: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(drained);
    };
    timer = setTimeout(() => finish(false), remainingMs);
    void waitForTemporaryDrains().then(() => finish(true));
  });
}

/** Test-only process-lifetime reset. Never call from production recovery paths. */
export function resetLifecycleDrainStateForTests(): void {
  legacyDrainLease?.release();
  legacyDrainLease = null;
  temporaryDrainOwners.clear();
  nativeMainDrainOwners.clear();
  nativeMainTurns.clear();
  activeSessionLaneRefCounts.clear();
  sessionLanePeak = 0;
  sessionLaneAdmitted = 0;
  sessionLaneRejected = 0;
  nativeMainSelections = 0;
  for (const resolve of temporaryDrainWaiters) resolve();
  temporaryDrainWaiters.clear();
  shutdownPhase = "serving";
  serverStopFlights = new WeakMap<ReturnType<typeof Bun.serve>, Promise<void>>();
  serverStartupReleaseFlights = new WeakMap<ReturnType<typeof Bun.serve>, Promise<void>>();
  releaseServerStartupLifecycleImpl = releaseNativeMainStartupLifecycle;
}
/** What `/readyz` reports before the startup sync's own verdict: `pending` from the first shutdown phase or while the ledger starts, `failed` once the ledger was refused. */
export function inferenceGateStatus(): "ready" | "pending" | "failed" {
  if (shutdownPhase !== "serving" || isDraining() || inferenceHoldActive() || (usageLedgerAdmissionStatus() === "ready" && usageLedgerUnderPressure())) return "pending";
  return usageLedgerAdmissionStatus();
}

/** Admission of an inference turn: refused while the usage ledger is unproved as well as while draining. */
export function tryAdmitTurn(sessionLaneId?: string, clientSignal?: AbortSignal, cancellationContext?: { cancellationReason?: unknown }): ActiveTurnLease | null {
  return inferenceRefused() ? null : admitTurnLease(sessionLaneId, clientSignal, cancellationContext);
}

function admitTurnLease(sessionLaneId?: string, clientSignal?: AbortSignal, cancellationContext?: { cancellationReason?: unknown }): ActiveTurnLease | null {
  if (isDraining()) return null;
  let opaqueSessionLaneId = sessionLaneId
    ? createHash("sha256").update(sessionLaneId).digest("hex").slice(0, SESSION_LANE_ID_BYTES)
    : undefined;
  const sessionLaneRefCount = opaqueSessionLaneId
    ? activeSessionLaneRefCounts.get(opaqueSessionLaneId) ?? 0
    : 0;
  if (opaqueSessionLaneId && sessionLaneRefCount === 0 && activeSessionLaneRefCounts.size >= MAX_ACTIVE_SESSION_LANES) {
    sessionLaneRejected += 1;
    return null;
  }
  const gateLease = turnGate.tryAcquire();
  if (!gateLease) return null;
  if (opaqueSessionLaneId) {
    activeSessionLaneRefCounts.set(opaqueSessionLaneId, sessionLaneRefCount + 1);
    if (sessionLaneRefCount === 0) {
      sessionLaneAdmitted += 1;
      sessionLanePeak = Math.max(sessionLanePeak, activeSessionLaneRefCounts.size);
    }
  }
  const controllers = new Set<AbortController>();
  const attachedLeases = new Set<AdmissionLease>();
  const abortListeners = new Map<AbortSignal, () => void>();
  const cancellationLinks = new Set<AbortController>();
  let cancelled = false;
  let cancellationReason: unknown;
  let active = true;
  let transferred = false;
  let nativeMainClaimed = false;
  const dispatchReceipt = createTurnDispatchReceipt(() => cancelled ? { reason: cancellationReason } : undefined);
  const lease: ActiveTurnLease = {
    dispatchReceipt,
    attach(attachedLease) {
      if (!active) attachedLease.release();
      else attachedLeases.add(attachedLease);
    },
    claimSessionLane(sessionLaneId) {
      if (!active) return false;
      const next = createHash("sha256").update(sessionLaneId).digest("hex").slice(0, SESSION_LANE_ID_BYTES);
      if (opaqueSessionLaneId) return opaqueSessionLaneId === next;
      const count = activeSessionLaneRefCounts.get(next) ?? 0;
      if (count === 0 && activeSessionLaneRefCounts.size >= MAX_ACTIVE_SESSION_LANES) {
        sessionLaneRejected += 1;
        return false;
      }
      opaqueSessionLaneId = next;
      activeSessionLaneRefCounts.set(next, count + 1);
      if (count === 0) {
        sessionLaneAdmitted += 1;
        sessionLanePeak = Math.max(sessionLanePeak, activeSessionLaneRefCounts.size);
      }
      return true;
    },
    cancel(reason) {
      if (!active) return;
      cancelled = true;
      cancellationReason = reason;
      if (cancellationContext) cancellationContext.cancellationReason = reason;
      const boundControllers = [...controllers, ...cancellationLinks];
      lease.release();
      for (const controller of boundControllers) controller.abort(reason);
    },
    linkCancellation(ac) {
      if (cancelled) {
        ac.abort(cancellationReason);
        return () => {};
      }
      if (!active) return () => {};
      cancellationLinks.add(ac);
      return () => { cancellationLinks.delete(ac); };
    },
    bindAbortSignal(signal) {
      if (!active || abortListeners.has(signal)) return () => {};
      const onAbort = () => lease.cancel(signal.reason);
      abortListeners.set(signal, onAbort);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      return () => {
        if (abortListeners.get(signal) !== onAbort) return;
        signal.removeEventListener("abort", onAbort);
        abortListeners.delete(signal);
      };
    },
    bindAbortController(ac) {
      knownTurnControllers.add(ac);
      if (!active) {
        ac.abort(cancellationReason ?? new Error("turn already settled"));
        return;
      }
      transferred = true;
      controllers.add(ac);
      activeTurns.set(ac, lease);
      lease.bindAbortSignal(ac.signal);
    },
    unbindAbortController(ac) {
      if (!controllers.delete(ac)) return;
      if (activeTurns.get(ac) === lease) activeTurns.delete(ac);
      const listener = abortListeners.get(ac.signal);
      if (listener) {
        ac.signal.removeEventListener("abort", listener);
        abortListeners.delete(ac.signal);
      }
      // A completed child relay cannot retire its still-running parent turn.
      if (controllers.size === 0) lease.release();
    },
    beginCodexAccountSelection() {
      const mainProfileDraining = nativeMainDrainOwners.size > 0;
      let selectionActive = active && !mainProfileDraining;
      let released = false;
      if (selectionActive) nativeMainSelections += 1;
      const selection: CodexAccountSelectionAdmission = {
        mainProfileDraining,
        claimMainProfile() {
          if (released || mainProfileDraining || !active) return false;
          if (!nativeMainClaimed) {
            nativeMainClaimed = true;
            nativeMainTurns.add(lease);
          }
          return true;
        },
        release() {
          if (released) return;
          released = true;
          attachedLeases.delete(selection);
          if (selectionActive) {
            selectionActive = false;
            nativeMainSelections = Math.max(0, nativeMainSelections - 1);
          }
        },
      };
      lease.attach(selection);
      return selection;
    },
    isTransferred() { return transferred; },
    release() {
      if (!active) return;
      active = false;
      admittedTurns.delete(lease);
      for (const [signal, listener] of abortListeners) signal.removeEventListener("abort", listener);
      abortListeners.clear();
      for (const controller of controllers) {
        if (activeTurns.get(controller) === lease) activeTurns.delete(controller);
      }
      controllers.clear();
      cancellationLinks.clear();
      for (const attachedLease of attachedLeases) attachedLease.release();
      attachedLeases.clear();
      nativeMainTurns.delete(lease);
      if (opaqueSessionLaneId) {
        const currentRefCount = activeSessionLaneRefCounts.get(opaqueSessionLaneId);
        if (currentRefCount === 1) activeSessionLaneRefCounts.delete(opaqueSessionLaneId);
        else if (currentRefCount && currentRefCount > 1) {
          activeSessionLaneRefCounts.set(opaqueSessionLaneId, currentRefCount - 1);
        }
      }
      gateLease.release();
    },
  };
  admittedTurns.add(lease);
  if (clientSignal) lease.bindAbortSignal(clientSignal);
  return lease;
}
export function codexAccountSelectionForTurn(
  lease?: AdmissionLease,
): (() => CodexAccountSelectionAdmission | undefined) | undefined {
  if (!lease || !("beginCodexAccountSelection" in lease)) return undefined;
  const activeLease = lease as ActiveTurnLease;
  return () => activeLease.beginCodexAccountSelection();
}

/** Promote a physical native-main credential read onto an already admitted turn. */
export function tryClaimNativeMainProfileForTurn(lease?: AdmissionLease): boolean {
  const beginSelection = codexAccountSelectionForTurn(lease);
  if (!beginSelection) return false;
  const selection = beginSelection();
  if (!selection) return false;
  try {
    return !selection.mainProfileDraining && selection.claimMainProfile();
  } finally {
    selection.release();
  }
}

/** Acquire standalone native-main ownership for management/background work. */
export function tryAcquireNativeMainProfileClaim(): AdmissionLease | null {
  // Not an inference turn: it appends no usage row, so the ledger's state is not its business.
  const turn = admitTurnLease();
  if (!turn) return null;
  if (tryClaimNativeMainProfileForTurn(turn)) return turn;
  turn.release();
  return null;
}

export function registerTurn(ac: AbortController, lease?: AdmissionLease): void {
  if (lease && "bindAbortController" in lease) (lease as ActiveTurnLease).bindAbortController(ac);
}
/** The receipt of an admitted turn; an entry with no admission owns a fresh one at its outer boundary. */
export function dispatchReceiptOf(lease?: AdmissionLease): TurnDispatchReceipt {
  return lease && "dispatchReceipt" in lease ? (lease as ActiveTurnLease).dispatchReceipt : createTurnDispatchReceipt();
}
/** Cut `ac` with the lease's recorded cancellation (shutdown included); a no-op for a lease-less turn. */
export function linkTurnCancellation(ac: AbortController, lease?: AdmissionLease): () => void {
  return lease && "linkCancellation" in lease ? (lease as ActiveTurnLease).linkCancellation(ac) : () => {};
}
export function unregisterTurn(ac: AbortController): void {
  const lease = activeTurns.get(ac);
  if (!lease) {
    if (knownTurnControllers.has(ac)) return;
    turnReleaseMisses += 1;
    return;
  }
  lease.unbindAbortController(ac);
}
/** Marks a 503 sent before the request was read, which a holding gate may safely replay. */
export const RESTARTING_HEADER = "X-OpenCodex-Restarting";
export function isDraining(): boolean { return shutdownPhase === "draining" || temporaryDrainOwners.size > 0; }
/** A real drain, or a usage ledger that is not proved fit to take rows: the question every inference dispatch asks, as opposed to work that never appends a usage row. */
export function inferenceRefused(): boolean { return isDraining() || inferenceHoldActive() || usageLedgerAdmissionStatus() !== "ready" || usageLedgerUnderPressure(); }
export function getActiveTurnCount(): number { return turnGate.metrics().active; }
export interface SessionLaneMetrics {
  active: number;
  peak: number;
  admitted: number;
  rejected: number;
  retainedBytes: number;
}
export function sessionLaneMetrics(): SessionLaneMetrics {
  return {
    active: activeSessionLaneRefCounts.size,
    peak: sessionLanePeak,
    admitted: sessionLaneAdmitted,
    rejected: sessionLaneRejected,
    retainedBytes: activeSessionLaneRefCounts.size * SESSION_LANE_ID_BYTES,
  };
}
export function getNativeMainProfileRequestCount(): number {
  return nativeMainSelections + nativeMainTurns.size;
}
export function activeRegistryMetrics(): Record<string, AdmissionMetrics> {
  const turns = turnGate.metrics();
  return {
    activeTurns: { ...turns, releaseMisses: turns.releaseMisses + turnReleaseMisses },
    codexWebSockets: codexWebSocketAdmissionMetrics(),
    cursorBackgroundShells: backgroundShellAdmissionMetrics(),
    storageHomeSlots: storageMutationAdmissionMetrics(),
    storageWorkerReservations: storageWorkerAdmissionMetrics(),
  };
}

export function abortAndReleaseAllTurns(reason: unknown = new ServerShutdownError()): void {
  const owners = [...admittedTurns];
  for (const owner of owners) owner.cancel(reason);
}
/** Live listen port of the Bun server, when started. */
export function getServerListenPort(): number | undefined {
  const port = _serverRef?.port;
  return typeof port === "number" && port > 0 ? port : undefined;
}

/**
 * Stop one concrete listener exactly once. Deadline restart handoff can race the
 * ordinary drain's finally block; both callers must observe the same stop result
 * before any replacement process is allowed to bind the port.
 */
/**
 * Run every shutdown step, then report whether any of them failed.
 *
 * Extracted from `startServer`'s composite `stop` because the two properties it has to hold
 * pull in opposite directions and neither is testable in place:
 *
 * - Cleanup COMPLETES. A listener whose stop rejects cannot prevent the other listener, or the
 *   native lifecycle release, from running.
 * - Failure PROPAGATES. `stopServerListener` deliberately surfaces a stop rejection so every
 *   caller sees the same result before a replacement binds the port. Swallowing it would let
 *   `drainAndShutdown` report success while a socket is still held.
 *
 * `always` runs after the listeners regardless of their outcome and receives whether every
 * listener stop succeeded. Its own failure joins the reported set rather than replacing it.
 */
export async function runListenerShutdown(
  steps: Array<() => Promise<void>>,
  always: (listenersStopped: boolean) => Promise<void>,
): Promise<void> {
  const failures: unknown[] = [];
  // Close admission and start connection-owner cleanup before waiting for any drain.
  // A graceful listener stop can itself depend on a later owner closing its sockets.
  const results = await Promise.allSettled(steps.map(async step => { await step(); }));
  for (const result of results) {
    if (result.status === "rejected") failures.push(result.reason);
  }
  try {
    await always(failures.length === 0);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "listener shutdown failed");
}

export function stopServerListener(
  server: ReturnType<typeof Bun.serve> | undefined = _serverRef,
): Promise<void> {
  if (!server) return Promise.resolve();
  const existing = serverStopFlights.get(server);
  if (existing) return existing;
  // Bun's Server.stop returns Promise<void>; fire-and-forget races a
  // follow-on listen and can leave the replacement seeing the old proxy.
  const flight = Promise.resolve().then(() => server.stop(true));
  serverStopFlights.set(server, flight);
  return flight;
}

/** Native-main startup ownership cleanup, separate from the listen socket flight. */
export function releaseServerStartupLifecycle(
  server: ReturnType<typeof Bun.serve> | undefined = _serverRef,
): Promise<void> {
  if (!server) return Promise.resolve();
  const existing = serverStartupReleaseFlights.get(server);
  if (existing) return existing;
  const flight = Promise.resolve().then(() => releaseServerStartupLifecycleImpl(server));
  serverStartupReleaseFlights.set(server, flight);
  return flight;
}

/** Test seam for a held/rejected startup lifecycle release. */
export function setServerStartupLifecycleReleaseForTests(
  release: typeof releaseNativeMainStartupLifecycle | undefined,
): void {
  releaseServerStartupLifecycleImpl = release ?? releaseNativeMainStartupLifecycle;
  serverStartupReleaseFlights = new WeakMap<ReturnType<typeof Bun.serve>, Promise<void>>();
}
/**
 * Mark this process as a recycle (dashboard drain-and-restart). Exit cleanup
 * must keep Codex/Grok/system-env injection so the replacement process inherits
 * a working fence — unlike an intentional `ocx stop` teardown.
 */
export function markRecyclingForExit(): void { recyclingForExit = true; }
export function isRecyclingForExit(): boolean { return recyclingForExit; }

export function trackStreamLifetime(
  body: ReadableStream<Uint8Array>,
  ac: AbortController,
  onDone?: () => void,
  lease?: AdmissionLease,
): ReadableStream<Uint8Array> {
  registerTurn(ac, lease);
  const reader = body.getReader();
  let closed = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  // A drain aborts the turn's controller; many callers pass a fresh one nothing else listens to,
  // so the tracked stream itself has to stop.
  const onAbort = () => {
    if (closed) return;
    // Stop the stream before the caller's onDone runs, so a throwing callback cannot leave it open.
    reader.cancel(ac.signal.reason).catch(() => {});
    try { streamController?.error(ac.signal.reason); } catch { /* already closed */ }
    finish();
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    ac.signal.removeEventListener("abort", onAbort);
    unregisterTurn(ac);
    onDone?.();
  };
  const tracked = new ReadableStream<Uint8Array>({
    start(controller) { streamController = controller; },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) { finish(); controller.close(); return; }
        controller.enqueue(value);
      } catch (err) {
        finish();
        try { controller.error(err); } catch { /* already closed */ }
      }
    },
    cancel(reason) {
      finish();
      ac.abort(reason);
      reader.cancel(reason).catch(() => {});
    },
  });
  // After registerTurn, so the lease's own abort listener (release the turn) runs first. A
  // controller registerTurn already aborted (a settled lease) keeps its previous behaviour.
  ac.signal.addEventListener("abort", onAbort, { once: true });
  return tracked;
}

/**
 * A deployed hub sits behind a holding gate (opencodex skill `deploy/gate/`) that answers Envoy's
 * admission check from its own copy of this process's readiness, which it learns by polling
 * `/readyz` once a second. Announce the drain first and wait until that gate reports it has stopped
 * admitting, so a request the gate forwarded before it saw the announcement is served here instead
 * of refused at admission (infra#1335, 2026-12-01: three such refusals in 200 ms). No gate URL means
 * no holding gate on this network and the drain starts at once, as before.
 */
const GATE_STATUS_POLL_MS = 100;
const GATE_HOLD_DEADLINE_MS = 3_000;
/** Reserved tail for post-abort flushes and teardown so total shutdown stays inside `timeoutMs`. */
const SHUTDOWN_TEARDOWN_RESERVE_MS = 15_000;
async function awaitGateStopAdmitting(): Promise<void> {
  const url = process.env.OPENCODEX_GATE_STATUS_URL;
  if (!url) return;
  const started = Date.now();
  for (;;) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(500) });
      const state = (await response.json() as { state?: string }).state;
      if (typeof state === "string" && state !== "OPEN") {
        console.log(`[shutdown] gate stopped admitting after ${Date.now() - started}ms (state=${state})`);
        return;
      }
    } catch (error) {
      // A probe that timed out says nothing about the gate; keep polling until the deadline so a
      // busy controller is never mistaken for an absent one. A refused connection means no gate
      // exists on this network, and there is nothing to wait for.
      if (!(error instanceof DOMException)) return;
    }
    if (Date.now() - started >= GATE_HOLD_DEADLINE_MS) break;
    await Bun.sleep(GATE_STATUS_POLL_MS);
  }
  console.warn(`[shutdown] gate still OPEN after ${GATE_HOLD_DEADLINE_MS}ms; draining anyway`);
}

export async function drainAndShutdown(
  server: ReturnType<typeof Bun.serve> | undefined,
  timeoutMs: number,
  beforeListenerStop?: () => undefined,
): Promise<boolean> {
  const s = server ?? _serverRef;
  let shutdownSucceeded = true;
  beginShutdownAnnouncement();
  await awaitGateStopAdmitting();
  // One absolute budget covers both a pre-existing scoped profile drain and
  // ordinary in-flight turns, reserving a bounded tail for flushes and teardown.
  const turnBudgetMs = timeoutMs > SHUTDOWN_TEARDOWN_RESERVE_MS * 2
    ? timeoutMs - SHUTDOWN_TEARDOWN_RESERVE_MS
    : Math.max(0, timeoutMs);
  const deadline = Date.now() + turnBudgetMs;
  beginShutdownDrain();
  inboundBodyBudget.abortQueuedWaiters();
  runDrainStartHooks();
  const temporaryDrainsSettled = await waitForTemporaryDrainsUntil(deadline);
  if (!temporaryDrainsSettled) {
    console.warn("Temporary drain lease did not settle before the shutdown deadline; forcing shutdown");
  }
  beginBackgroundShellShutdown();
  try {
    while (admittedTurns.size > 0 && Date.now() < deadline) {
      await Bun.sleep(Math.min(100, Math.max(0, deadline - Date.now())));
    }
    if (admittedTurns.size > 0) {
      console.warn(`⚠️  Aborting ${admittedTurns.size} in-flight turn(s) after ${turnBudgetMs}ms deadline`);
      abortAndReleaseAllTurns();
    }

    const shellDrain = await Promise.allSettled([terminateAllBackgroundShells()]);
    const shellResult = shellDrain[0]!;
    if (shellResult.status === "rejected") {
      console.warn("[cursor] background shell drain failed", { rejected: 1 });
    } else if (shellResult.value.unresolved > 0 || shellResult.value.killFailures > 0) {
      console.warn("[cursor] background shell drain incomplete", shellResult.value);
    }

    // Debounced replay-state snapshots may still be pending; flush so the last completed turn's
    // previous_response_id chain and antigravity thought signatures survive the restart this
    // shutdown is usually part of.
    const stateFlush = await Promise.allSettled([flushResponseState(), flushAntigravityReplay(), runOptionalAsyncFlushHooks()]);
    if (stateFlush[0]?.status === "rejected") {
      shutdownSucceeded = false;
      console.warn("[responses] state flush during shutdown failed");
    }
    if (stateFlush[1]?.status === "rejected") {
      shutdownSucceeded = false;
      console.warn("[antigravity] replay flush during shutdown failed");
    }
    if (stateFlush[2]?.status === "fulfilled") {
      for (const hookResult of stateFlush[2].value) {
        if (hookResult.status === "rejected") {
          shutdownSucceeded = false;
          console.warn("[shutdown] optional async flush hook failed");
        }
      }
    }

    // Tear down opt-in storage policy timers / worker / live-config sink so they cannot fire after stop.
    // Await worker thread exit: on Windows, a still-exiting Bun Worker under
    // `bun test --isolate` panics the whole process at the next realm reclaim.
    // Abort each job independently so one wedged join cannot skip the other,
    // then drain leftovers; failures must not prevent `server.stop`.
    stopStorageCleanupScheduler();
    // Optional subsystems (Compatibility Lab today, anything added later) tear themselves
    // down through hooks registered at activation. A process that never activated one runs
    // nothing here and never loads its module graph.
    runOptionalShutdownHooks();
    stopStateStoreSweeper();
    // The overlay reconciler is owner-scoped: the startServer stop override
    // releases THIS server's lease through runListenerShutdown →
    // userCostOverlayReconciler.stop(), which also recomputes disk-only
    // preservation for any remaining owners. A process-wide stop here would
    // kill reconciliation for every other server in the process, so drain
    // must not call stopUserCostOverlayReconciler().
    cancelQueuedStorageWorkerSpawns();
    const shutdownJoins = await Promise.allSettled([
      abortStorageCleanupPolicyJobAsync(),
      abortRestoreTrashJobAsync(),
    ]);
    for (const result of shutdownJoins) {
      if (result.status === "rejected") {
        console.warn(
          "[storage] worker abort during shutdown failed:",
          result.reason instanceof Error ? result.reason.message : result.reason,
        );
      }
    }
    try {
      await drainStorageWorkers();
    } catch (err) {
      console.warn(
        "[storage] worker drain during shutdown failed:",
        err instanceof Error ? err.message : err,
      );
    }
    setStorageCleanupPolicyLiveSink(null);
    setStorageCleanupPolicyJobLiveApply(null);
  } finally {
    try {
      // Signal cleanup restores owned client routing while this listener still owns its port.
      // Cleanup is synchronous only; a throw still releases listener and startup ownership.
      try {
        beforeListenerStop?.();
      } finally {
        await stopServerListener(s);
      }
    } finally {
      await releaseServerStartupLifecycle(s);
      // The shutdown phase is a process-lifetime state. A stopped server must
      // never resume admission merely because shutdown cleanup returned.
    }
  }
  return shutdownSucceeded;
}
