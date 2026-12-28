import type { PrefixBodyReader } from "../usage/outbound-prefix";
import type { TurnDispatchReceipt } from "../lib/provider-admission-wait";
import { rememberProxySynthesizedTerminal } from "../lib/client-error-body";
import { ServerShutdownError } from "../lib/abort";
import { restartRefusalFrame } from "./restart-refusal-tail";
import type { ResponsesTerminalStatus } from "../bridge/sse";
/**
 * Eager bounded single-reader SSE relay (#314 mitigation, WP2).
 *
 * Replaces the tee()+background-inspection passthrough shape on runtimes where
 * the Bun#32111 async-pull cancel fix is present (src/lib/bun-stream-caps.ts):
 * ONE eager producer loop reads upstream, feeds every chunk through the shared
 * SSE inspector (terminal outcome, quota, request log, context cache), and
 * enqueues it into a byte-bounded client queue. When the queue is full the
 * producer pauses — no unbounded tee branch queue can build up behind a slow
 * client.
 *
 * Honesty caveats (audit M5): full leak relief additionally assumes the
 * runtime carries the Bun#29831 fetch receive-backpressure fix and that Bun's
 * native Response sink pull-paces a JS ReadableStream. Neither is provable in
 * bun:test (a JS reader always paces); both remain "awaiting Windows user
 * verification".
 *
 * #44 cancel semantics: after client cancel the relay keeps reading upstream in
 * DISCARD-DRAIN mode (inspection only) until a terminal is seen or the bounded
 * drain window (ms/bytes) expires — a genuinely reached terminal records as
 * completed/failed, never downgraded to cancel. Only when no terminal arrives
 * within bounds does onClientCancel fire. This bounds today's unbounded tee
 * drain; the tradeoff is that client-cancel log finalization may be delayed by
 * up to the drain window.
 */

import { Buffer } from "node:buffer";
import {
  adapterEofIncompleteFrame,
  type CodexSafetyBufferingFilterOptions,
  type RelayFailurePoint,
  createSseTerminalOutputBoundary,
  doneFrame,
  failedTailFrame,
  refusalFailedTailFrame,
  upstreamErrorTailFrame,
  terminalStatusFromSsePayload,
} from "./relay";
import {
  payloadRewriteAsBlockRewrite,
  sseDataPayload,
  type SseBlockRewrite,
  type SsePayloadRewrite,
} from "./sse-payload-rewrite";
import type { TranslatorBudget } from "../lib/translator-budget";

export type EagerRelayHooks = {
  /** Feed one upstream chunk through SSE inspection (createSseInspector.feed). */
  inspectChunk: (chunk: Uint8Array) => void;
  /**
   * Optional inline client-facing payload rewrite, framed to complete SSE
   * blocks inside the single reader. This is what lets win32 rewrite traffic
   * (image_gen restore, item-id repair) use this relay instead of the
   * Bun#32111-unsafe tee()+JS-pull chain (#864).
   */
  rewritePayload?: SsePayloadRewrite;
  /**
   * Optional block-level rewrite (zero or more blocks out per upstream
   * block) for lifecycle event injection (#893). Takes precedence over
   * rewritePayload when both are set.
   */
  rewriteBlocks?: SseBlockRewrite;
  onDeliveredTerminal?: (status: ResponsesTerminalStatus) => void;
  onDeliveryAbandoned?: () => void;
  clientRead?: PrefixBodyReader;
  /** Flush inspection at upstream end (createSseInspector.finish). */
  finishInspection: (afterReadFailure?: true) => void;
  /** Drop inspector-owned frame/item state during producer teardown. */
  disposeInspection?: () => void;
  /** True once inspection has reported a protocol terminal (inspector.reported). */
  sawTerminal: () => boolean;
  /** Record a synthetic terminal (caller decides incomplete vs failed-502). */
  onSynthetic: (kind: "incomplete" | "failed", reason?: "upstream_error", point?: RelayFailurePoint) => void;
  /** Client left; later bytes may still be inspected for accounting. */
  onClientGone?: () => void;
  /** Client cancelled and NO terminal arrived within the drain bounds. */
  onClientCancel: () => void;
  /** Exactly once, after the producer fully stops (unregisterTurn parity). */
  onDone: () => void;
};

export type EagerRelayOptions = {
  /** Where a synthesized terminal is recorded, so a consumer can tell it from one the provider sent. */
  proxyErrorContext?: object;
  /** The turn's receipt: a forced-restart tail after a possible send is the no-retry refusal. */
  restartReceipt?: TurnDispatchReceipt;
  /** Called once the restart refusal was enqueued for the caller. */
  onRestartRefusal?: () => void;
  /** Caller cancellation, independent of the turn/shutdown controller. */
  clientGoneSignal?: AbortSignal;
  /** Bounded client queue in bytes; producer pauses above it. Default 8 MiB. */
  maxQueueBytes?: number;
  /** Transient-budget owner for the inline-rewrite frame buffer. */
  rewriteBudget?: TranslatorBudget;
  /** Post-cancel discard-drain wall-clock bound. Default 15 000 ms. */
  postCancelDrainMs?: number;
  /** Post-cancel discard-drain byte bound. Default 32 MiB. */
  postCancelDrainBytes?: number;
  /** Last known upstream failure to preserve when EOF would otherwise become adapter_eof. */
  upstreamError?: string;
  onSyntheticServerStatus?: (status: number) => void;
  /** Optional client-facing hint policy; inspection retains original frames. */
  terminalBoundary?: CodexSafetyBufferingFilterOptions;
  /** Mask the selected outbound credential in synthetic failures. */
  maskCredential?: (text: string) => string;
  /** Injectable clock for tests. */
  now?: () => number;
};

const DEFAULT_MAX_QUEUE_BYTES = 8 * 1024 * 1024;
const DEFAULT_DRAIN_MS = 15_000;
const DEFAULT_DRAIN_BYTES = 32 * 1024 * 1024;

/**
 * Relay `body` to the returned stream with eager bounded reading and inline
 * inspection. `upstream` is aborted on cancel-drain expiry and observed for
 * shutdown teardown (its abort wakes a paused producer and suppresses
 * synthetic terminals — audit M3).
 */
export function relaySseEagerBounded(
  body: ReadableStream<Uint8Array>,
  upstream: AbortController,
  hooks: EagerRelayHooks,
  opts?: EagerRelayOptions,
): ReadableStream<Uint8Array> {
  const maxQueueBytes = opts?.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES;
  const drainMs = opts?.postCancelDrainMs ?? DEFAULT_DRAIN_MS;
  const drainBytes = opts?.postCancelDrainBytes ?? DEFAULT_DRAIN_BYTES;
  const now = opts?.now ?? Date.now;
  const clientGoneSignal = opts?.clientGoneSignal;

  const reader = body.getReader();
  const terminalEncoder = new TextEncoder();
  const adapterEofFrame = adapterEofIncompleteFrame(terminalEncoder);
  const terminalSentinel = doneFrame(terminalEncoder);
  const terminalBoundary = createSseTerminalOutputBoundary(opts?.terminalBoundary, hooks.clientRead);
  const activeRewrite: SseBlockRewrite | undefined = hooks.rewriteBlocks
    ?? (hooks.rewritePayload ? payloadRewriteAsBlockRewrite(hooks.rewritePayload) : undefined);
  const encodeFailedTail = (error: unknown): Uint8Array | null => {
    try {
      rememberProxySynthesizedTerminal(opts?.proxyErrorContext);
      return failedTailFrame(terminalEncoder, error, opts?.maskCredential, opts?.restartReceipt);
    } catch {
      return null;
    }
  };
  /**
   * Same tail, except that a refusal the boundary already captured outranks the
   * read failure that followed it — the upstream ended the turn before the
   * socket did (#5176).
   */
  const encodeTerminalTail = (error: unknown): Uint8Array | null => {
    const refusalCode = terminalBoundary.upstreamRefusalCode();
    const refusalMessage = terminalBoundary.upstreamError();
    if (refusalCode === undefined || refusalMessage === undefined) {
      return encodeFailedTail(error);
    }
    try {
      return refusalFailedTailFrame(terminalEncoder, refusalMessage, refusalCode, opts?.maskCredential);
    } catch {
      return null;
    }
  };
  const rewriteDecoder = activeRewrite ? new TextDecoder() : null;
  const rewriteEncoder = activeRewrite ? new TextEncoder() : null;
  const rewriteBudget = opts?.rewriteBudget;
  let outputTerminal: ResponsesTerminalStatus | undefined;
  let delivered = false;
  // Identity, not a copy or a second parse. Only this chunk can prove the downstream reader
  // took a successful terminal; closing the producer with bytes still queued proves nothing.
  let successChunk: Uint8Array | undefined;
  const inspectOutput = (block: string): void => {
    if (delivered || outputTerminal) return;
    // Most output blocks are text deltas. Parse candidates only; an escaped discriminator or
    // a misleading string in a tool result is still decided by the parsed event type.
    if (!/response\.(?:completed|failed|incomplete)|\\u|"error"/.test(block)) return;
    const payload = sseDataPayload(block);
    if (payload) outputTerminal = terminalStatusFromSsePayload(payload, hooks.clientRead) ?? undefined;
  };
  // True only once the bytes that complete the terminal were actually enqueued for the caller. The boundary's
  // terminalSeen() means the terminal was PARSED (including from a tail finish() returned that a cut then kept
  // from being enqueued), so it can not stand in for "the caller received it".
  let terminalQueued = false;
  const queuedOutput = (chunk: Uint8Array): void => {
    if (terminalBoundary.terminalSeen()) terminalQueued = true;
    if (!hooks.onDeliveredTerminal || delivered || successChunk) return;
    const status = outputTerminal ?? (!activeRewrite ? terminalBoundary.terminalStatus() : undefined);
    if (status === "completed") successChunk = chunk;
    else if (status) { delivered = true; hooks.onDeliveredTerminal(status); }
  };
  const deliveredFailure = (): void => {
    if (!delivered && !successChunk) { delivered = true; hooks.onDeliveredTerminal?.("failed"); }
  };
  let frameBuffer = "";
  let frameOffset = 0;
  let frameScanOffset = 0;
  let frameNeedsScan = false;
  let frameBufferBytes = 0;
  const delimiterPattern = /(?:\r\n|\r(?!\n)|\n){2}/g;
  /** Frame complete SSE blocks in O(F) without repeated UTF-8 re-encoding or suffix copying. */
  const rewriteOutbound = (value: Uint8Array): Uint8Array => {
    const fragment = rewriteDecoder!.decode(value, { stream: true });
    const fragmentBytes = fragment.length > 0 ? Buffer.byteLength(fragment, "utf8") : 0;
    if (rewriteBudget) {
      const nextBytes = frameBufferBytes + fragmentBytes;
      const reservation = rewriteBudget.reserveTransient(nextBytes, { kind: "live_transient" });
      try {
        if (frameOffset > 0) {
          frameBuffer = frameBuffer.slice(frameOffset);
          frameScanOffset -= frameOffset;
          frameOffset = 0;
        }
        frameBuffer += fragment;
        frameNeedsScan ||= fragment.includes("\r") || fragment.includes("\n");
        reservation.commitRetained();
        rewriteBudget.releaseRetained(frameBufferBytes, { kind: "live_transient" });
        frameBufferBytes = nextBytes;
      } catch (error) {
        reservation.release();
        throw error;
      }
    } else {
      if (frameOffset > 0) {
        frameBuffer = frameBuffer.slice(frameOffset);
        frameScanOffset -= frameOffset;
        frameOffset = 0;
      }
      frameBuffer += fragment;
      frameNeedsScan ||= fragment.includes("\r") || fragment.includes("\n");
      frameBufferBytes += fragmentBytes;
    }
    if (!frameNeedsScan) {
      frameScanOffset = Math.max(frameOffset, frameBuffer.length - 3);
      return new Uint8Array(0);
    }
    let out = "";
    let consumedBytes = 0;
    for (;;) {
      delimiterPattern.lastIndex = frameScanOffset;
      const match = delimiterPattern.exec(frameBuffer);
      if (!match) {
        frameScanOffset = Math.max(frameOffset, frameBuffer.length - 3);
        frameNeedsScan = false;
        break;
      }
      const start = match.index;
      const end = start + match[0].length;
      const block = frameBuffer.slice(frameOffset, start);
      const delimiter = match[0];
      consumedBytes += Buffer.byteLength(block, "utf8") + delimiter.length;
      for (const outBlock of activeRewrite!(block)) {
        if (hooks.onDeliveredTerminal) inspectOutput(outBlock);
        out += outBlock + delimiter;
      }
      frameOffset = end;
      frameScanOffset = end;
    }
    if (frameOffset === frameBuffer.length) {
      frameBuffer = "";
      frameOffset = 0;
      frameScanOffset = 0;
      frameNeedsScan = false;
    } else if (frameOffset > 0) {
      frameBuffer = frameBuffer.slice(frameOffset);
      frameScanOffset -= frameOffset;
      frameOffset = 0;
    }
    if (consumedBytes > 0) {
      const remaining = Math.max(0, frameBufferBytes - consumedBytes);
      if (rewriteBudget) {
        rewriteBudget.releaseRetained(frameBufferBytes - remaining, { kind: "live_transient" });
      }
      frameBufferBytes = remaining;
    }
    return out.length > 0 ? rewriteEncoder!.encode(out) : new Uint8Array(0);
  };
  /** Flush any trailing partial block at upstream end (rewrite applied, matching the pull relay). */
  const flushRewriteTail = (): Uint8Array => {
    if (!activeRewrite) return new Uint8Array(0);
    // Decoder-flushed bytes logically follow everything already decoded.
    let tail = (frameOffset > 0 ? frameBuffer.slice(frameOffset) : frameBuffer) + rewriteDecoder!.decode();
    const rewritten = activeRewrite(tail);
    if (hooks.onDeliveredTerminal) for (const block of rewritten) inspectOutput(block);
    // Multiple emitted blocks must stay separately framed (#893 review);
    // join places the delimiter only between blocks, never after the last.
    tail = rewritten.join(tail.includes("\r\n") ? "\r\n\r\n" : "\n\n");
    frameBuffer = "";
    frameOffset = 0;
    frameScanOffset = 0;
    frameNeedsScan = false;
    if (rewriteBudget && frameBufferBytes > 0) {
      rewriteBudget.releaseRetained(frameBufferBytes, { kind: "live_transient" });
    }
    frameBufferBytes = 0;
    return tail.length > 0 ? rewriteEncoder!.encode(tail) : new Uint8Array(0);
  };
  let queuedBytes = 0;
  let cancelled = false;
  let drainedBytes = 0;
  let drainDeadline = Number.POSITIVE_INFINITY;
  // Pause gate: resolved by client pull, client cancel, or upstream abort so a
  // paused producer ALWAYS resumes (audit blocker 2 — no deadlock; onDone and
  // turn unregistration stay reachable, drainAndShutdown never hangs).
  let wake: (() => void) | null = null;
  const wakeUp = () => { const w = wake; wake = null; w?.(); };
  const paused = () => new Promise<void>(resolve => {
    wake = resolve;
    // A pull, cancel, or abort can win the tiny window between the loop's
    // predicate check and installing this resolver. Re-check every wake
    // predicate after installation so that an already-fired wake cannot leave
    // the producer parked forever.
    if (queuedBytes <= maxQueueBytes || cancelled || upstream.signal.aborted) {
      wakeUp();
    }
  });
  upstream.signal.addEventListener("abort", wakeUp, { once: true });

  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let doneFired = false;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  const fireDone = () => {
    if (doneFired) return;
    doneFired = true;
    clientGoneSignal?.removeEventListener("abort", markClientGone);
    if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
    try { hooks.onDone(); } catch { /* lifecycle callbacks must not break teardown */ }
  };
  // A silent upstream after cancel would park the drain loop in reader.read();
  // the wall-clock bound must fire regardless, so cancel arms a hard timer that
  // aborts upstream at the deadline (the abort wakes the read).
  const armDrainTimer = () => {
    if (drainTimer) return;
    drainTimer = setTimeout(() => {
      drainTimer = null;
      upstream.abort(new Error("post-cancel drain window expired"));
    }, drainMs);
    (drainTimer as { unref?: () => void }).unref?.();
  };

  const markClientGone = () => {
    if (cancelled || doneFired) return;
    cancelled = true;
    hooks.onClientGone?.();
    drainDeadline = now() + drainMs;
    armDrainTimer();
    wakeUp();
  };
  const canDeliver = () => {
    // A rejected fetch read can settle before every abort listener is dispatched.
    // Also re-check after error serialization, which can re-enter caller abort.
    if (clientGoneSignal?.aborted) markClientGone();
    return !cancelled && !upstream.signal.aborted;
  };

  // The consumer closed the body itself; a restart also aborts the caller-gone signal, so only this tells them apart.
  let consumerGone = false;
  const producer = async () => {
    let syntheticKind: "incomplete" | "failed" | null = null;
    let syntheticReason: "upstream_error" | undefined;
    let failurePoint: RelayFailurePoint | undefined;
    let reading = false;
    let deliveryFallbackSent = false;
    let priorRewriteFailure = false;
    let priorRewriteError: unknown;
    // reader.read() is not intrinsically tied to the upstream AbortController
    // (a fetch body usually rejects on abort, but that coupling is the fetch
    // implementation's, not the stream's), so abort must break a parked read on
    // a silent upstream. Cancelling the reader does that: the pending read
    // settles and the loop observes the abort. This is deliberately NOT a
    // shared `Promise.race([reader.read(), aborted])` companion — racing every
    // read against one never-settled promise retains a reaction per chunk, and
    // that is the exact retention class relay.ts avoids at its own drain.
    const wakeParkedRead = () => { reader.cancel(upstream.signal.reason).catch(() => {}); };
    if (upstream.signal.aborted) wakeParkedRead();
    else upstream.signal.addEventListener("abort", wakeParkedRead, { once: true });
    try {
      for (;;) {
        reading = true;
        const result = await reader.read();
        reading = false;
        const { done: upstreamDone, value } = result;
        if (clientGoneSignal?.aborted) markClientGone();
        // A chunk that already settled is INSPECTED before abort is honored. A read
        // can settle with a real chunk in the same tick the signal fires (post-cancel
        // drain: the terminal frame arrives, then the drain timer aborts upstream).
        // Checking the signal first discarded that frame, so the terminal was never
        // recorded and the turn was accounted as a plain cancel.
        if (!upstreamDone && value !== undefined) hooks.inspectChunk(value);
        if (upstream.signal.aborted) break;
        if (upstreamDone) {
          hooks.finishInspection();
          const boundedTail = terminalBoundary.finish();
          let clientTail = boundedTail;
          let rewriteFailed = false;
          let rewriteError: unknown;
          if (activeRewrite) {
            try {
              const rewritten = rewriteOutbound(boundedTail);
              clientTail = joinUint8Arrays(rewritten, flushRewriteTail());
            } catch (error) {
              failurePoint = "local-processing";
              rewriteFailed = true;
              rewriteError = error;
              clientTail = new Uint8Array(0);
            }
          }
          if (rewriteFailed) {
            const safeTail = encodeFailedTail(rewriteError);
            if (safeTail && canDeliver()) {
              if (!hooks.sawTerminal()) syntheticKind = "failed";
              queuedBytes += safeTail.byteLength;
              try { controllerRef?.enqueue(safeTail); deliveredFailure(); } catch { /* client already torn down */ }
              try { controllerRef?.close(); } catch { /* client already gone */ }
            }
            break;
          }
          if (clientTail.byteLength > 0 && !cancelled) {
            queuedBytes += clientTail.byteLength;
            try { controllerRef?.enqueue(clientTail); queuedOutput(clientTail); } catch { /* client already gone */ }
          }
          if (terminalBoundary.terminalSeen()) {
            if (!terminalBoundary.doneSeen() && !cancelled) {
              queuedBytes += terminalSentinel.byteLength;
              try { controllerRef?.enqueue(terminalSentinel); } catch { /* client already gone */ }
            }
          } else if (!hooks.sawTerminal() && canDeliver()) {
            // A clean 200 EOF without a Responses terminal must be visible to
            // Codex as one incomplete turn, followed by the normal sentinel.
            const upstreamError = terminalBoundary.upstreamError() ?? opts?.upstreamError;
            const upstreamErrorFrame = upstreamError === undefined
              ? adapterEofFrame
              : upstreamErrorTailFrame(
                terminalEncoder,
                upstreamError,
                terminalBoundary.upstreamRefusalCode(),
                opts?.maskCredential,
                terminalBoundary.upstreamErrorType(),
                terminalBoundary.upstreamErrorCode(),
              );
            const serverStatus = terminalBoundary.upstreamServerStatus();
            if (serverStatus !== undefined && upstreamError !== undefined) opts?.onSyntheticServerStatus?.(serverStatus);
            // The frame is the proxy's, not the provider's: record that beside the stream, never in it.
            rememberProxySynthesizedTerminal(opts?.proxyErrorContext, terminalBoundary.upstreamErrorCode());
            queuedBytes += upstreamErrorFrame.byteLength + terminalSentinel.byteLength;
            try {
              controllerRef?.enqueue(upstreamErrorFrame);
              controllerRef?.enqueue(terminalSentinel);
            } catch { /* client already gone */ }
            syntheticKind = upstreamError === undefined ? "incomplete" : "failed";
            syntheticReason = upstreamError === undefined ? undefined : "upstream_error";
          }
          break;
        }
        if (cancelled) {
          // Discard-drain: inspection only, nothing queued. Stop at terminal
          // or when the bounded window expires.
          drainedBytes += value.byteLength;
          if (hooks.sawTerminal() || drainedBytes >= drainBytes || now() >= drainDeadline) {
            break;
          }
          continue;
        }
        const terminalBounded = terminalBoundary.feed(value);
        let outbound: Uint8Array;
        if (activeRewrite) {
          try {
            outbound = rewriteOutbound(terminalBounded);
          } catch (error) {
            // Preserve the first rewrite failure across the teardown flush. A
            // second empty flush may succeed, but the terminal bytes still
            // must not bypass the failed rewrite or become DONE-only output.
            priorRewriteFailure = true;
            priorRewriteError = error;
            throw error;
          }
        } else {
          outbound = terminalBounded;
        }
        if (outbound.byteLength > 0) {
          queuedBytes += outbound.byteLength;
          try {
            controllerRef?.enqueue(outbound);
            queuedOutput(outbound);
          } catch {
            // Controller already torn down (client went away without cancel()).
            markClientGone();
            continue;
          }
        }
        if (terminalBoundary.terminalSeen()) {
          // The Responses terminal event ends the turn even when a compatible
          // gateway keeps its HTTP connection alive. Add the conventional
          // sentinel and stop the single-reader relay at that protocol boundary.
          if (!terminalBoundary.doneSeen()) {
            queuedBytes += terminalSentinel.byteLength;
            try { controllerRef?.enqueue(terminalSentinel); } catch { /* client already gone */ }
          }
          reader.cancel("Responses terminal event received").catch(() => {});
          break;
        }
        while (queuedBytes > maxQueueBytes && canDeliver()) {
          await paused();
        }
      }
    } catch (err) {
      failurePoint = reading ? "body-read-rejected" : "local-processing";
      if (clientGoneSignal?.aborted) markClientGone();
      // Upstream read failure. Distinguish genuine mid-stream reset from
      // abort-driven teardown (shutdown/cancel-expiry) — audit M3.
      // A read can fail after delivering an unterminated terminal block. Flush
      // both observers before deciding whether this is a synthetic reset so
      // eager mode matches the tee/pull boundary semantics at EOF.
      let boundedTail: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
      let tailTerminal = false;
      let tailDone = false;
      try { hooks.finishInspection(true); } catch { /* preserve the original read failure */ }
      try {
        boundedTail = terminalBoundary.finish();
        tailTerminal = terminalBoundary.terminalSeen();
        tailDone = terminalBoundary.doneSeen();
      } catch {
        // A near-cap ambiguous delimiter tail may itself overflow at EOF.
        // Preserve the original read/framing failure and continue emitting
        // the bounded failed tail instead of letting cleanup throw again.
      }
      let clientTail: Uint8Array<ArrayBufferLike> = boundedTail;
      let rewriteFailed = false;
      let rewriteError: unknown;
      if (priorRewriteFailure) {
        rewriteFailed = true;
        rewriteError = priorRewriteError;
        clientTail = new Uint8Array(0);
      } else if (activeRewrite) {
        try {
          const rewritten = rewriteOutbound(boundedTail);
          clientTail = joinUint8Arrays(rewritten, flushRewriteTail());
        } catch (error) {
          rewriteFailed = true;
          rewriteError = error;
          clientTail = new Uint8Array(0);
        }
      }
      if (clientTail.byteLength > 0 && canDeliver()) {
        queuedBytes += clientTail.byteLength;
        try { controllerRef?.enqueue(clientTail); queuedOutput(clientTail); } catch { /* client already torn down */ }
      }
      if (rewriteFailed && canDeliver()) {
        // Never bypass a client rewrite after it fails: boundedTail can contain
        // provider metadata or content that the active rewrite was required to
        // remove. Emit one safe failed envelope instead. When inspection has
        // already reported the real upstream terminal, this is a delivery
        // fallback only and must not create a second accounting outcome.
        const safeTail = encodeFailedTail(rewriteError ?? err);
        if (safeTail && canDeliver()) {
          if (!hooks.sawTerminal()) syntheticKind = "failed";
          deliveryFallbackSent = true;
          queuedBytes += safeTail.byteLength;
          try { controllerRef?.enqueue(safeTail); deliveredFailure(); } catch { /* client already torn down */ }
          try { controllerRef?.close(); } catch { /* client already gone */ }
        }
      } else if (tailTerminal && canDeliver()) {
        if (!tailDone) {
          queuedBytes += terminalSentinel.byteLength;
          try { controllerRef?.enqueue(terminalSentinel); } catch { /* client already gone */ }
        }
      } else if (!tailTerminal && canDeliver()) {
        // Serializing `err` can run user-defined accessors (Error.message
        // getters, toString) that re-entrantly cancel the client or abort the
        // upstream. Build the tail FIRST, then re-check eligibility before
        // committing to the synthetic terminal (adversarial review blocker).
        const tail = encodeTerminalTail(err);
        if (tail && canDeliver()) {
          // Inspection and client framing have separate bounded parsers. If
          // inspection resynchronized after an oversized frame and observed a
          // later real terminal, it still must not suppress a terminal delivery
          // to the client. Only accounting remains tied to the inspected result.
          if (!hooks.sawTerminal()) syntheticKind = "failed";
          deliveryFallbackSent = true;
          queuedBytes += tail.byteLength;
          try { controllerRef?.enqueue(tail); } catch { /* client already torn down */ }
          try { controllerRef?.close(); } catch { /* client already torn down */ }
        }
      }
    } finally {
      // A forced restart that cut the relay before a terminal reached the caller, who is still connected: end the
      // body with the final refusal Codex never retries, not a bare EOF it would resend (restart-refusal-tail.ts).
      // What gates it is the terminal ENQUEUED to the caller, not one that inspection saw or the boundary parsed: a
      // settled chunk, or an undelimited tail finish() parsed, can hold the terminal and still be dropped by the cut.
      if (opts?.restartReceipt?.mayHaveSent && upstream.signal.reason instanceof ServerShutdownError
        && !consumerGone && !(clientGoneSignal?.aborted && !(clientGoneSignal.reason instanceof ServerShutdownError)) && !terminalQueued
        && !deliveryFallbackSent && syntheticKind === null) {
        rememberProxySynthesizedTerminal(opts?.proxyErrorContext);
        try { controllerRef?.enqueue(restartRefusalFrame(terminalEncoder, "responses")); opts?.onRestartRefusal?.(); } catch { /* client already gone */ }
      }
      upstream.signal.removeEventListener("abort", wakeUp);
      upstream.signal.removeEventListener("abort", wakeParkedRead);
      // Release any retained rewrite-buffer bytes on every teardown path
      // (error, cancel, upstream abort) — consumption/EOF release alone
      // leaves them charged.
      if (rewriteBudget && frameBufferBytes > 0) {
        try { rewriteBudget.releaseRetained(frameBufferBytes, { kind: "live_transient" }); } catch { /* teardown must not throw */ }
        frameBufferBytes = 0;
      }
      terminalBoundary.dispose();
      if (canDeliver() && !delivered && !successChunk && (syntheticKind || deliveryFallbackSent)) {
        outputTerminal = undefined; // No partial output from a failed rewrite was accepted.
        delivered = true; hooks.onDeliveredTerminal?.(syntheticKind ?? "failed");
      }
      if (syntheticKind && canDeliver()) {
        hooks.onSynthetic(syntheticKind, syntheticReason, failurePoint);
      }
      if (cancelled && !hooks.sawTerminal()) {
        // Finalize transport telemetry before the cancellation hook persists its usage row.
        upstream.abort();
        hooks.onClientCancel();
      }
      if (cancelled || upstream.signal.aborted || syntheticKind === "failed" || deliveryFallbackSent) {
        upstream.abort();
        reader.cancel().catch(() => {});
      }
      // Signal-driven cancellation need not have invoked the body's cancel hook.
      try { controllerRef?.close(); } catch { /* already closed/errored */ }
      try { hooks.disposeInspection?.(); } catch { /* inspection teardown must not block lifecycle cleanup */ }
      try { activeRewrite?.dispose?.(); } catch { /* rewrite teardown must not block lifecycle cleanup */ }
      fireDone();
    }
  };

  const eager = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      clientGoneSignal?.addEventListener("abort", markClientGone, { once: true });
      if (clientGoneSignal?.aborted) markClientGone();
      void producer();
    },
    pull() {
      // The client consumed from the queue; approximate accounting: reset on
      // pull below cap. desiredSize reflects internal queue in chunks, not
      // bytes, so we track bytes ourselves and drain optimistically.
      queuedBytes = 0;
      wakeUp();
    },
    cancel() {
      consumerGone = true;
      markClientGone();
    },
  });
  if (!hooks.onDeliveredTerminal) return eager;
  const queue = eager.getReader();
  const abandon = () => {
    successChunk = undefined;
    if (!delivered) { delivered = true; hooks.onDeliveryAbandoned?.(); }
  };
  // Preserve the existing bounded eager producer (including discard-drain and origin cleanup).
  // This zero-capacity view reads its in-memory queue only on demand, never the upstream twice.
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let consumed = false;
      hooks.clientRead?.begin();
      try {
        const next = await queue.read();
        if (next.done) { abandon(); controller.close(); return; }
        controller.enqueue(next.value);
        consumed = next.value.byteLength > 0 && controller.desiredSize === 0;
        if (!delivered && successChunk === next.value) {
          successChunk = undefined;
          if (clientGoneSignal?.aborted || controller.desiredSize !== 0) abandon();
          else { delivered = true; hooks.onDeliveredTerminal!("completed"); }
        }
      } catch (error) { abandon(); controller.error(error); }
      finally { hooks.clientRead?.end(consumed); }
    },
    cancel(reason) { abandon(); return queue.cancel(reason); },
  }, { highWaterMark: 0 });
}

function joinUint8Arrays(first: Uint8Array, second: Uint8Array): Uint8Array {
  if (first.byteLength === 0) return second;
  if (second.byteLength === 0) return first;
  const joined = new Uint8Array(first.byteLength + second.byteLength);
  joined.set(first);
  joined.set(second, first.byteLength);
  return joined;
}
