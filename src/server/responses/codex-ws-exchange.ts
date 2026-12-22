import { confirmedResponsesEvent } from "../../responses/completion";
import { translatedMessagesTiming } from "../translated-messages-timing";
import type { PrefixObservation } from "../../usage/outbound-prefix";
import { codexAuthRejection } from "../../codex/quota-rejection";
import type { CodexWsAuthRejection } from "./codex-ws-wire";
import { NativeSteeringError } from "./native-steering";
import { envelopeRecordCode } from "../../combos/failover";
import { isTerminalRefusalCode, recognizedUpstreamError, safetyRefusalCodeFromMessage, terminalPolicyError } from "../../lib/errors";
import { hasHardRefusalInEnvelope } from "../../lib/hard-refusal";
import { terminalOwnerCapacityStatus } from "./owner-capacity-refusal";
import { reserveQuotaPrelude } from "./combo-stream-preflight";
import { MAX_COMBO_WS_OBSERVED_FRAMES, NativeComboWsEvidence, safeSnapshotUsage } from "./combo-stream-evidence";
import { NativeContinuationRefusalError } from "./native-continuation-refusal";
import { mergeSteeringContinuation } from "./native-steering-settings";
import { markNativeControlResponse } from "./native-response-control";
import type { NativeResponseControl } from "./native-response-control";
import { MAX_CLIENT_SSE_FRAME_BYTES } from "../sse-frame-buffer";
import { isSafeResponseHeader, type ResponseMetadataContext } from "../safe-response-headers";
import { CodexWsMetadata, type CodexWsQuotaObserver } from "./codex-ws-metadata";
import { CODEX_RESPONSES_HTTP_URL, clearPreParsedCodexBody, type PreparedCodexWsRequest } from "./codex-ws-request";
import { CodexWsCorrelation } from "./codex-ws-correlation";
import type { CodexWsSession } from "./codex-ws-session";
import type { TurnDispatchReceipt } from "../../lib/provider-admission-wait";
import { UPGRADE_DEADLINE_MS, CODEX_WS_LIVENESS_PING_INTERVAL_MS, CODEX_WS_RESPONSE_PRELUDE_TIMEOUT_MS,
  CODEX_WS_COMMITTED_SILENT_INTERVALS, MAX_CODEX_WS_FRAME_BYTES,
  MAX_CODEX_WS_QUEUE_BYTES, markCodexWsResponse, markCodexWsPreludeProjection, normalizeResponsesWsRelayEvent, closedBeforeTerminalMessage,
  codexWsCreateFrameExceedsLimit, codexWsFailureDetail, codexWsPreResponseFailure, markCodexWsStage, codexWsOcxVersion,
  markCodexWsSocketDeath, codexWsWrapperStatus, isCodexWsTerminalEvent, type CodexWsStageRecord,
  type CodexWsTerminalEvent, type CodexWsTerminalQuota, codexWsPreOutputRefusalStatus, isEmptyCodexWsLifecycleEvent, codexWsFrameResponseIds,
  markCodexWsPreOutputRefusal, type CodexWsPreOutputRefusalHold } from "./codex-ws-wire";

interface ExchangeOptions {
  nativeControl?: NativeResponseControl;
  beforeContinuation?: () => Promise<void>;
  session: CodexWsSession;
  url: string;
  init: RequestInit;
  prepared: PreparedCodexWsRequest;
  sseFallback: typeof globalThis.fetch;
  onQuota?: CodexWsQuotaObserver;
  beforeDispatch?: (headers: Headers) => void;
  onPhysicalDispatch?: () => void;
  /** The turn's receipt: committed immediately before a create frame is written, and refused once the turn is cut. */
  dispatchReceipt?: TurnDispatchReceipt;
  onAcceptedFrame?: (text: string, successor: boolean) => PrefixObservation | undefined;
  /** The socket closed or errored under a sent turn that had not finished. */
  onSocketDeath?: () => void;
  onContinuationDispatch?: (frame: { body: Record<string, unknown>; text: string }) => void;
  /** Bun version string the caller gated on; stamped onto the stage record. */
  bunVersion?: string;
  /**
   * Opt-in (#6969): how long empty lifecycle frames may be held so an authoritative upstream
   * refusal that follows them, before any output, can settle as a replayable gateway status instead
   * of a committed 200. Absent or zero keeps the exchange exactly as it was. Ignored on native
   * control exchanges and on transports without the metadata channel.
   */
  preOutputRefusalHold?: CodexWsPreOutputRefusalHold;
  /** Turn-state binding and known models for the metadata this exchange relays. */
  metadataContext?: ResponseMetadataContext;
}

const HTTP_HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Rebuild only permitted metadata: upstream framing describes a different body. */
function rejectionHeaders(source: Record<string, unknown>, prelude: Headers, context: ResponseMetadataContext): Headers {
  const connectionHeaders = new Set<string>();
  for (const [name, value] of Object.entries(source)) {
    if (name.toLowerCase() !== "connection" || typeof value !== "string") continue;
    for (const token of value.split(",")) {
      const lower = token.trim().toLowerCase();
      if (HTTP_HEADER_TOKEN.test(lower)) connectionHeaders.add(lower);
    }
  }
  // Reuse the metadata owner's count/value/family budgets and window freshness
  // rules, without publishing quota twice. Pool bookkeeping consumes the HTTP
  // projection; plain-main publication belongs only to the WS observer.
  // Rejections never record advisory turn-state onto healthy session bindings.
  const projected = new CodexWsMetadata(undefined, { ...context, onTurnState: undefined });
  try {
    for (const values of [Object.fromEntries(prelude), source]) {
      const headers = Object.fromEntries(Object.entries(values).filter(([name, value]) => {
        if (!HTTP_HEADER_TOKEN.test(name) || !isSafeResponseHeader(name)
          || connectionHeaders.has(name.toLowerCase())) return false;
        if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return false;
        return !(typeof value === "number" && !Number.isFinite(value)) && !/[\r\n\0]/.test(String(value));
      }));
      if (Object.keys(headers).length === 0) continue;
      const event = { type: "codex.response.metadata", headers };
      // Bound the combined serialized seed and updates, even for replacements.
      projected.consume(event, Buffer.byteLength(JSON.stringify(event)));
    }
    const headers = projected.snapshot();
    headers.set("content-type", "application/json");
    headers.set("cache-control", "no-store");
    return headers;
  } finally {
    projected.finish();
  }
}

/** Validate the native 4xx wrapper independently of whether its turn can be replayed. */
function wrappedRejection(payload: Record<string, unknown>, status: number | undefined, prelude: Headers, context: ResponseMetadataContext) {
  if (status === undefined || status < 400 || status > 499 || payload.stream_id !== undefined) return;
  const error = payload.error;
  if (error != null && (!record(error)
    || [error.code, error.message].some(value => value != null && typeof value !== "string"))) return;
  if (payload.headers != null && !record(payload.headers)) return;
  return { status, error, headers: rejectionHeaders(record(payload.headers) ? payload.headers : {}, prelude, context) };
}

/** The client-facing error of a pre-output refusal projection, from the refusal's own error object. */
function refusalErrorBody(source: unknown): Record<string, string> {
  const error = record(source) ? source : {};
  return {
    type: typeof error.type === "string" ? error.type : "server_error",
    ...(typeof error.code === "string" ? { code: error.code } : {}),
    ...(typeof error.param === "string" ? { param: error.param } : {}),
    message: typeof error.message === "string" ? error.message : "Upstream declined the request before any output",
  };
}

function refusalUsage(frame: Record<string, unknown>): unknown {
  const usage = (record(frame.response) ? frame.response.usage : undefined) ?? frame.usage;
  return safeSnapshotUsage(usage) ? usage : undefined;
}

function markFrameRefusal(response: Response, frame: Record<string, unknown>, authRejection: CodexWsAuthRejection | undefined,
  confirmedCapacity?: boolean, hardStop = hasHardRefusalInEnvelope(frame, { source: "ws-frame" })): void {
  markCodexWsPreludeProjection(response, { rootCode: envelopeRecordCode(frame),
    credentialRejected: authRejection === "credential",
    verdict: hardStop ? "hard-stop"
      : confirmedCapacity === undefined ? "ordinary-refusal" : confirmedCapacity ? "confirmed-capacity" : "unconfirmed-capacity" });
}

interface ExchangeEphemeralState {
  fallbackInit?: RequestInit;
  pendingFrameText?: string;
  initialBase?: Record<string, unknown>;
}

interface ResolvedExchangeParams {
  session: CodexWsSession;
  url: string;
  ephemeral: ExchangeEphemeralState;
  frameTextBytes: number;
  headers: Record<string, string>;
  signal: AbortSignal | undefined;
  sseFallback: typeof globalThis.fetch;
  onQuota?: CodexWsQuotaObserver;
  beforeDispatch?: (headers: Headers) => void;
  bunVersion?: string;
  nativeControl?: NativeResponseControl;
  beforeContinuation?: () => Promise<void>;
  preOutputRefusalHold?: CodexWsPreOutputRefusalHold;
  onPhysicalDispatch?: () => void;
  /** The turn's receipt: committed immediately before a create frame is written, and refused once the turn is cut. */
  dispatchReceipt?: TurnDispatchReceipt;
  onAcceptedFrame?: (text: string, successor: boolean) => PrefixObservation | undefined;
  /** The socket closed or errored under a sent turn that had not finished. */
  onSocketDeath?: () => void;
  onContinuationDispatch?: (frame: { body: Record<string, unknown>; text: string }) => void;
  metadataContext: ResponseMetadataContext;
}

/** The sole SSE exchange state machine for both one-shot and retained sockets. */
export function codexWsExchange(options: ExchangeOptions): Promise<Response> {
  const { prepared } = options;
  const frameText = prepared.frameText;
  const initialBase = options.nativeControl ? prepared.parsedFrame : undefined;
  prepared.parsedFrame = undefined;
  return runCodexWsExchange({
    session: options.session,
    url: options.url,
    ephemeral: {
      fallbackInit: options.init,
      pendingFrameText: frameText,
      initialBase,
    },
    frameTextBytes: prepared.frameTextBytes ?? Buffer.byteLength(frameText, "utf8"),
    headers: prepared.headers,
    signal: options.init.signal ?? undefined,
    sseFallback: options.sseFallback,
    onQuota: options.onQuota,
    beforeDispatch: options.beforeDispatch,
    bunVersion: options.bunVersion,
    nativeControl: options.nativeControl,
    beforeContinuation: options.beforeContinuation,
    preOutputRefusalHold: options.preOutputRefusalHold,
    onPhysicalDispatch: options.onPhysicalDispatch,
    dispatchReceipt: options.dispatchReceipt,
    onAcceptedFrame: options.onAcceptedFrame,
    onSocketDeath: options.onSocketDeath,
    onContinuationDispatch: options.onContinuationDispatch,
    metadataContext: options.metadataContext ?? {},
  });
}

function runCodexWsExchange({
  session,
  url,
  ephemeral,
  frameTextBytes,
  headers,
  signal,
  sseFallback,
  onQuota,
  beforeDispatch,
  bunVersion,
  nativeControl,
  beforeContinuation,
  preOutputRefusalHold,
  onPhysicalDispatch,
  dispatchReceipt,
  onAcceptedFrame,
  onSocketDeath,
  onContinuationDispatch,
  metadataContext,
}: ResolvedExchangeParams): Promise<Response> {
  const clearFallbackInit = (): void => {
    clearPreParsedCodexBody(ephemeral.fallbackInit);
    ephemeral.fallbackInit = undefined;
  };
  const takeFallbackInit = (): RequestInit => {
    const next = ephemeral.fallbackInit!;
    ephemeral.fallbackInit = undefined;
    return next;
  };
  return new Promise<Response>((resolve, reject) => {
    const ws = session.socket;

    let opened = session.opened;
    let settledPreOpen = false;
    let sent = false;
    let received = false;
    let responseCommitted = false;
    let terminal = false;
    // #4191: the counters behind the failure classification. A user whose long
    // thread died here could not tell an unanswered socket from one that carried
    // only quota frames, because both arrived as the same one-line message.
    let upstreamFrames = 0;
    let controlFrames = 0;
    let relayedEvents = 0;
    let pings = 0;
    let pongs = 0;
    let sentAt: number | null = null;
    const messagesTiming = translatedMessagesTiming.getStore();
    let timedSend: ReturnType<NonNullable<typeof messagesTiming>["send"]>;
    let confirmSent: PrefixObservation | undefined;
    let firstFrameAt: number | null = null;
    let firstResponseAt: number | null = null;
    // Numeric close code for the durable stage record; the reason string stays
    // out of it on purpose (#4191 content-free contract).
    let closeCode: number | null = null;
    // #6740: which terminal frame the upstream itself sent, before any synthetic tail.
    let terminalEvent: CodexWsTerminalEvent | null = null;
    let terminalErrorStatus: number | null = null;
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    // Capture upstream turn-state per exchange and commit only when a 200 stream ends cleanly.
    let pendingTurnState: string | undefined;
    const exchangeMetadataContext = metadataContext?.onTurnState
      ? { ...metadataContext, onTurnState: (value: string) => { pendingTurnState = value; } }
      : metadataContext;
    const metadata = url === CODEX_RESPONSES_HTTP_URL ? new CodexWsMetadata(onQuota, exchangeMetadataContext) : null;
    const correlation = session.retainable ? new CodexWsCorrelation(session.reused, id => session.hasCompleted(id)) : null;
    let detachOwner = () => {};
    let detachSteering = () => {};
    let continuationBase: Record<string, unknown> | undefined;
    let base: Record<string, unknown> | undefined;
    // Liveness while waiting for the first response event (metadata path only): the
    // silence timer is re-armed by every inbound frame or pong; the pinger runs on a fixed
    // interval so a peer that answers pings can never trip the silence bound while alive.
    // After the commit, each ping tick checks whether any frame or pong arrived since the last.
    let silenceTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setTimeout> | undefined;
    let inboundAtLastTick = 0;
    let silentIntervals = 0;
    // The resolved 200, retained so a later body failure can replace its
    // success-shaped stage record with the failure-shaped one (#4191).
    let committedResponse: Response | null = null;
    let responseEvidence: ReturnType<typeof markCodexWsResponse> | undefined;
    const comboEvidence = metadata && !nativeControl ? new NativeComboWsEvidence() : undefined;
    // #6969: the pre-output refusal hold. While it is open, empty lifecycle frames are queued on the
    // not-yet-exposed stream without resolving it. Every settle other than an eligible refusal
    // commits first (deferredCommit), so the outcome is exactly what the exchange produced before.
    const holdEnabled = (preOutputRefusalHold?.maxMs ?? 0) > 0 && metadata !== null && !nativeControl;
    // Drops for good on any identity the exchange cannot tie to one response: a stream id, two
    // different ids in one frame, or an id that differs from the first one seen. Independent of
    // socket reuse, so a cold one-shot socket is held to the same rule as a pooled one.
    let refusalEligible = true;
    let quotaPrelude = holdEnabled && preOutputRefusalHold?.reserveFirstPlacement ? reserveQuotaPrelude() : undefined;
    let refusalResponseId: string | null = null;
    let heldHeaders: Headers | null = null;
    let deferredCommit = false;
    let holdTimer: ReturnType<typeof setTimeout> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(c) { controller = c; },
      cancel() {
        if (terminal) return;
        terminal = true;
        cleanup();
        session.dispose();
      },
    }, new ByteLengthQueuingStrategy({ highWaterMark: MAX_CODEX_WS_QUEUE_BYTES }));

    const cleanup = () => {
      ephemeral.pendingFrameText = undefined;
      ephemeral.initialBase = undefined;
      base = undefined;
      continuationBase = undefined;
      clearTimeout(upgradeTimer);
      clearTimeout(silenceTimer);
      clearTimeout(pingTimer);
      clearTimeout(holdTimer);
      signal?.removeEventListener("abort", onAbort);
      metadata?.finish();
      correlation?.finish();
      detachOwner();
      detachSteering();
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onClose);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("pong", onPong);
    };

    // Measure the create frame only on failure; the same counters feed messages and the live stage.
    const stageRecord = <Bytes extends number | null>(requestBytes: Bytes): CodexWsStageRecord & { requestBytes: Bytes } => ({
      requestBytes,
      sent,
      upstreamFrames,
      controlFrames,
      relayedEvents,
      firstFrameMs: sentAt !== null && firstFrameAt !== null ? Math.max(0, firstFrameAt - sentAt) : null,
      firstResponseMs: sentAt !== null && firstResponseAt !== null ? Math.max(0, firstResponseAt - sentAt) : null,
      elapsedMs: sentAt !== null ? Math.max(0, Date.now() - sentAt) : null,
      pings,
      pongs,
      closeCode,
      reused: session.reused,
      ocxVersion: codexWsOcxVersion(),
      bunVersion: bunVersion ?? "unknown",
      terminalEvent,
      terminalErrorStatus,
    });

    const failureStage = () => stageRecord(frameTextBytes);
    const commitResponse = () => {
      if (responseCommitted) return;
      responseCommitted = true;
      deferredCommit = false;
      clearTimeout(holdTimer);
      clearTimeout(silenceTimer);
      clearTimeout(pingTimer);
      // A held preamble froze the prelude headers at the first Responses event, which is the moment
      // they were frozen before the hold existed.
      const responseHeaders = heldHeaders ? new Headers(heldHeaders) : metadata?.snapshot() ?? new Headers();
      responseHeaders.set("content-type", "text/event-stream; charset=utf-8");
      const response = new Response(stream, { status: 200, headers: responseHeaders });
      metadata?.commit();
      responseEvidence = markCodexWsResponse(response, Boolean(metadata && onQuota));
      if (nativeControl) markNativeControlResponse(response);
      const stage = stageRecord(null);
      comboEvidence?.bind(stage);
      markCodexWsStage(response, stage);
      committedResponse = response;
      resolve(response);
      startCommittedLiveness();
    };

    /**
     * Open the hold at the first empty lifecycle frame: freeze the prelude and bound the wait by
     * both the hold's own maximum and its absolute end. False when no time is left, so the frame
     * commits exactly as it would without the hold.
     */
    const beginHold = (): boolean => {
      if (heldHeaders) return true;
      if (!metadata || !preOutputRefusalHold) return false;
      const waitMs = Math.min(preOutputRefusalHold.maxMs, preOutputRefusalHold.until - Date.now());
      if (waitMs <= 0) return false;
      heldHeaders = metadata.snapshot();
      metadata.commit();
      holdTimer = setTimeout(() => {
        if (!terminal && !responseCommitted) commitResponse();
      }, waitMs);
      return true;
    };

    const noteRefusalIdentity = (payload: Record<string, unknown>) => {
      const ids = codexWsFrameResponseIds(payload);
      if (payload.stream_id !== undefined || ids === null || ids.length > 1) {
        refusalEligible = false;
        return;
      }
      const id = ids[0];
      if (id === undefined) return;
      if (refusalResponseId === null) refusalResponseId = id;
      else if (id !== refusalResponseId) refusalEligible = false;
    };

    /**
     * Settle an authoritative pre-output refusal (#6969) as the gateway status the upstream stated,
     * without the non-replayable marker: nothing but empty lifecycle frames was relayed, and the
     * upstream ended that response itself. The caller's transient ladder and pool move may send the
     * turn again; if neither does, the registered restore hands the client the original stream,
     * which is already complete on `stream`.
     */
    const resolveRefusal = (status: number, payload: Record<string, unknown>, headers: Headers, prelude: Headers, hardStop: boolean) => {
      responseCommitted = true;
      deferredCommit = false;
      clearTimeout(holdTimer);
      const stage = stageRecord(null);
      const source = payload.type === "error"
        ? payload.error
        : record(payload.response) ? payload.response.error : undefined;
      const projection = new Response(JSON.stringify({ error: refusalErrorBody(source), usage: refusalUsage(payload) }), { status, headers });
      const capacity = status === 429 || status === 402
        ? terminalOwnerCapacityStatus(payload, payload.type === "error" ? status : undefined) === status : undefined;
      markFrameRefusal(projection, payload, undefined, capacity, hardStop);
      markCodexWsStage(projection, stage);
      const observed = Boolean(metadata && onQuota);
      markCodexWsPreOutputRefusal(projection, () => {
        const restoredHeaders = new Headers(prelude);
        restoredHeaders.set("content-type", "text/event-stream; charset=utf-8");
        const restored = new Response(stream, { status: 200, headers: restoredHeaders });
        const evidence = markCodexWsResponse(restored, observed);
        if (hardStop) evidence.hardStopStatus = status;
        // The same record object, so the attempt that adopted it keeps reading one stage.
        markCodexWsStage(restored, stage);
        return restored;
      });
      resolve(projection);
    };

    const failStream = (error: unknown, status: 502 | 504 = 502, { socketDied = false } = {}) => {
      if (terminal) return;
      terminal = true;
      // A held preamble or refusal was a commit deferred, not avoided: settle as the committed
      // body failure it would have been, never as a new pre-response gateway status.
      if (deferredCommit) commitResponse();
      if (sent && !responseCommitted && metadata) {
        // Nothing has been promised to the client yet, so the honest answer is a gateway
        // status, not a 200 whose body then fails. The frame may already be executing
        // upstream: the response is marked non-replayable so no retry layer of this process
        // sends it again, and the client applies its own retry policy as it would on the direct
        // path. Same settle order as a refused create: snapshot, detach, close, dispose.
        const prelude = metadata.snapshot();
        // Claim the commit slot so no later path can resolve a second, 200 Response.
        responseCommitted = true;
        cleanup();
        try { controller?.close(); } catch { /* unused stream already closed */ }
        session.dispose();
        const message = error instanceof Error ? error.message : String(error);
        const failureResponse = codexWsPreResponseFailure(status, message, prelude);
        const stage = failureStage();
        markCodexWsStage(failureResponse, stage);
        // #4191: a socket that died under the send is the one settle the dispatch may replace,
        // once, and only under the operator's `retryOnReset` grant. Native steering and injection
        // are left out: their channel may already have sent continuation frames on this socket, so
        // the create frame alone no longer describes the turn.
        if (socketDied && !nativeControl) markCodexWsSocketDeath(failureResponse, stage);
        markCodexWsPreludeProjection(failureResponse);
        resolve(failureResponse);
        return;
      }
      // A response is already flowing (or this transport has no metadata channel and
      // committed at send). Settle as a body failure, never a fetch rejection/5xx that the
      // pre-stream wrapper could resend.
      if (sent) commitResponse();
      cleanup();
      try { controller?.error(typeof error === "string" ? new Error(error) : error); } catch { /* stream already done */ }
      session.dispose();
      // A body failure replaces the success-shaped record commitResponse wrote:
      // this settle is a failure, and the frame size is evidence again.
      if (committedResponse) {
        markCodexWsStage(committedResponse, stageRecord(frameTextBytes));
      }
    };

    /** (Re)start the silence bound; every inbound frame or pong is proof of life. */
    const armSilence = () => {
      clearTimeout(silenceTimer);
      if (responseCommitted || terminal) return;
      silenceTimer = setTimeout(
        () => failStream(`codex websocket response prelude timed out${codexWsFailureDetail(failureStage())}`, 504),
        CODEX_WS_RESPONSE_PRELUDE_TIMEOUT_MS,
      );
    };
    const pingable = () => typeof (ws as WebSocket & { ping?: unknown }).ping === "function";
    /** False when ping() threw. It may also close the socket and settle the exchange. */
    const sendPing = (): boolean => {
      if (!pingable()) return false;
      try { (ws as WebSocket & { ping: (data?: string) => void }).ping(); } catch { return false; }
      pings += 1;
      return true;
    };
    /** Ping on a fixed interval for the life of the exchange; a socket without ping() is never pinged. */
    const schedulePing = () => {
      if (!pingable() || terminal) return;
      pingTimer = setTimeout(() => {
        if (terminal) return;
        if (responseCommitted && pongs > 0) {
          const inbound = upstreamFrames + pongs;
          silentIntervals = inbound === inboundAtLastTick ? silentIntervals + 1 : 0;
          inboundAtLastTick = inbound;
          if (silentIntervals >= CODEX_WS_COMMITTED_SILENT_INTERVALS) {
            failStream(`codex websocket stopped answering after the response started${codexWsFailureDetail(failureStage())}`);
            return;
          }
        }
        sendPing();
        if (!terminal) schedulePing();
      }, CODEX_WS_LIVENESS_PING_INTERVAL_MS);
    };
    /** Only a peer that has ponged is judged by its silence, so probe again if none has yet. */
    const startCommittedLiveness = () => {
      if (!metadata || terminal || !pingable()) return;
      inboundAtLastTick = upstreamFrames + pongs;
      silentIntervals = 0;
      if (pongs === 0) sendPing();
      if (!terminal) schedulePing();
    };
    const onPong = () => {
      if (terminal) return;
      pongs += 1;
      if (!responseCommitted) armSilence();
    };

    const upgradeTimer = setTimeout(() => {
      if (opened || settledPreOpen) return;
      settledPreOpen = true;
      cleanup();
      session.dispose();
      resolve(sseFallback(url, takeFallbackInit()));
    }, UPGRADE_DEADLINE_MS);

    const cancelExchange = (reason: unknown) => {
      if (terminal || settledPreOpen) return;
      if (!sent) {
        settledPreOpen = true;
        terminal = true;
        clearFallbackInit();
        cleanup();
        session.dispose();
        reject(reason);
        return;
      }
      if (!responseCommitted && metadata && !deferredCommit) {
        // Sent, unacknowledged. The proxy's own connect deadline is an origin-silence
        // verdict and settles like one; a caller abort is the caller's decision, so the
        // exchange rejects with that reason and disposing the socket cancels the turn.
        // Both arrive on the same composite signal (fetchWithHeaderTimeout joins the
        // caller's controller with its own), so the reason is the only discriminator: the
        // deadline aborts with a TimeoutError DOMException, and every caller abort in this
        // process (upstream.abort() in core.ts) carries the default AbortError. A future
        // proxy-side deadline that aborts with TimeoutError would still be honestly a 504.
        if ((reason as { name?: unknown } | null)?.name === "TimeoutError") {
          failStream(`codex websocket response did not start before the connect deadline${codexWsFailureDetail(failureStage())}`, 504);
          return;
        }
        terminal = true;
        cleanup();
        session.dispose();
        reject(reason);
        return;
      }
      failStream(reason);
    };
    const onAbort = () => cancelExchange(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    signal?.addEventListener("abort", onAbort, { once: true });

    const onOpen = () => {
      if (settledPreOpen) return;
      clearTimeout(upgradeTimer);
      opened = true;
      try {
        beforeDispatch?.(new Headers(headers));
      } catch (error) {
        // Settle and detach before close: a synchronous close event must not resend over SSE.
        settledPreOpen = true;
        terminal = true;
        cleanup();
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("message", onMessage);
        ws.removeEventListener("close", onClose);
        ws.removeEventListener("error", onError);
        ws.removeEventListener("pong", onPong);
        session.dispose();
        reject(error);
        return;
      }
      if (terminal || settledPreOpen || signal?.aborted) return;
      // New sockets have just validated their upgrade; retained sockets carry the
      // same connection signal into a fresh exchange, never its predecessor's frames.
      metadata?.seed(session.upgradeHeaders());
      const upgradeTurnState = metadata ? session.upgradeTurnState() : undefined;
      if (upgradeTurnState !== undefined && metadataContext?.onTurnState) {
        pendingTurnState = upgradeTurnState;
      }
      sent = true;
      try {
        if (nativeControl) {
          // Parsed once: the base body is immutable for this exchange, and a
          // full-replay frame runs to megabytes. It seeds continuationBase on
          // the first create frame.
          base = ephemeral.initialBase;
          ephemeral.initialBase = undefined;
          detachSteering = nativeControl.attach(frame => {
            // Build, serialize and bound-check the reconstructed frame synchronously in the
            // channel callback: a typed refusal must reach the channel's synchronous rollback
            // (continuation slot released, journal unwritten) rather than the asynchronous
            // failStream path, so a corrected continuation can still retry on this channel.
            const prepare = () => {
              let outgoing = frame;
              if (frame.type === "response.create") {
                // Generation overrides have passed route policy; identity/tools remain pinned.
                // Keep the last explicit wire settings for later explicit and automatic successors.
                if (!continuationBase) {
                  continuationBase = base ?? (JSON.parse(ephemeral.pendingFrameText!) as Record<string, unknown>);
                  base = undefined;
                }
                outgoing = nativeControl.kind === "steering"
                  ? mergeSteeringContinuation(continuationBase, frame)
                  : { ...continuationBase, input: frame.input, previous_response_id: frame.previous_response_id };
              }
              const text = JSON.stringify(outgoing);
              nativeControl.assertOutboundFrame?.(text);
              if (codexWsCreateFrameExceedsLimit(text)) {
                throw new Error("Native steering frame exceeds the transport byte limit");
              }
              return { outgoing, text };
            };
            const steeringPrepared = prepare();
            const sendControl = () => {
              if (terminal || signal?.aborted || session.closed || ws.readyState !== WebSocket.OPEN) {
                throw new Error("Native steering connection is no longer available");
              }
              beforeDispatch?.(new Headers(headers));
              if (frame.type === "response.create") {
                // The exact serialized successor and its body, so admission can price the
                // reconstructed input and the successor's own output ceiling — never the
                // opening request's stale estimate.
                onContinuationDispatch?.({ body: steeringPrepared.outgoing, text: steeringPrepared.text });
                continuationBase = steeringPrepared.outgoing;
              }
              dispatchReceipt?.commit();
              try { ws.send(steeringPrepared.text); } catch {
                // A send failure has unknown delivery. Never replay or fall back.
                failStream("Native steering send failed; delivery is unknown");
                throw new Error("Native steering send failed; delivery is unknown");
              }
              if (frame.type === "response.create") confirmSent = onAcceptedFrame?.(steeringPrepared.text, true);
            };
            if (frame.type === "response.create") {
              // Explicit tool-result continuations are physical request starts;
              // they keep provider pacing and revalidate auth AFTER the wait.
              // A typed pre-send refusal (e.g. the configured upstream body limit) is a
              // known non-delivery and keeps its own message; every other failure keeps
              // the unknown-delivery wording.
              // Keep known refusals on this stream even when no pacing hook is installed.
              void Promise.resolve().then(beforeContinuation).then(sendControl).catch(error => failStream(
                error instanceof NativeSteeringError || error instanceof NativeContinuationRefusalError ? error
                  : new Error("Native steering continuation could not be dispatched; do not automatically replay queued input"),
              ));
            } else sendControl();
          }, error => failStream(error));
        }
      } catch (error) {
        // An attach failure is an ownership conflict, not a failed send: no frame
        // left the process, but the channel can never bind, so resolving the HTTP
        // fallback here would silently degrade a multi-agent turn into an ordinary
        // one. Fail the turn visibly instead.
        failStream(error);
        return;
      }
      try { onPhysicalDispatch?.(); } catch (error) {
        // Admission refused before the frame left. This is a pre-open rejection,
        // not a transport failure and not an authorization to replay over SSE.
        settledPreOpen = true;
        sent = false;
        terminal = true;
        clearFallbackInit();
        cleanup();
        session.dispose();
        reject(error);
        return;
      }
      const outboundFrame = ephemeral.pendingFrameText!;
      // The last hub-controlled handoff of a create frame, after the accounting hook above (which is
      // fallible and shared with the HTTP fallback, so it is not proof of a frame).
      try { dispatchReceipt?.commit(); } catch (error) {
        settledPreOpen = true;
        sent = false;
        terminal = true;
        clearFallbackInit();
        cleanup();
        session.dispose();
        reject(error);
        return;
      }
      if (!nativeControl || base !== undefined) {
        ephemeral.pendingFrameText = undefined;
      }
      try {
        ws.send(outboundFrame);
        sentAt = Date.now();
        // Once the frame leaves the socket we cannot fall back to SSE; drop fallback init immediately.
        clearFallbackInit();
      } catch {
        if (received || responseCommitted) {
          if (terminal) session.dispose();
          failStream("codex websocket send failed after response activity");
          return;
        }
        // send() throwing means the frame never left, so no upstream turn
        // started and the SSE resend cannot double-generate. Falling back
        // (instead of erroring a synthetic 200 body) keeps the pre-stream
        // HTTP error/refresh/failover machinery in charge.
        settledPreOpen = true;
        sent = false;
        cleanup();
        session.dispose();
        resolve(sseFallback(url, takeFallbackInit()));
        return;
      }
      timedSend = messagesTiming?.send("websocket");
      confirmSent = onAcceptedFrame?.(outboundFrame, false);
      if (!metadata) commitResponse();
      else if (!responseCommitted && !terminal) {
        armSilence();
        // Probe now, not one interval in: the path can die seconds after the send, before a
        // held commit, and the committed check needs a pong from before that.
        sendPing();
        if (!terminal) schedulePing();
      }
    };

    const onMessage = (event: MessageEvent) => {
      if (!controller || terminal) return;
      received = true;
      if (!responseCommitted) armSilence();
      upstreamFrames += 1;
      if (firstFrameAt === null) firstFrameAt = Date.now();
      const text = typeof event.data === "string" ? event.data : "";
      if (!text) { quotaPrelude = undefined; return; }
      // UTF-8 byte length is always at least the JS string length. Reject this
      // cheap lower bound before parsing so an obviously oversized frame does
      // not create another large object graph.
      if (text.length > MAX_CODEX_WS_FRAME_BYTES) {
        failStream("codex websocket frame exceeds the response size limit");
        return;
      }
      const rawBytes = Buffer.byteLength(text);
      if (rawBytes > MAX_CODEX_WS_FRAME_BYTES) {
        failStream("codex websocket frame exceeds the response size limit");
        return;
      }
      const normalized = normalizeResponsesWsRelayEvent(text);
      if (!normalized) { quotaPrelude = undefined; return; }
      const { type } = normalized;
      let relayText = normalized.text;
      let controlFrame = false;
      let controlPreserved = false;
      if (metadata) {
        try {
          const sanitized = metadata.consume(normalized.payload, rawBytes,
            comboEvidence && upstreamFrames <= MAX_COMBO_WS_OBSERVED_FRAMES ? preserved => { controlPreserved = preserved; } : undefined);
          if (sanitized !== null) {
            relayText = sanitized;
            controlFrame = true;
            controlFrames += 1;
          }
        } catch (error) {
          failStream(error);
          return;
        }
      }
      let relayBytes = relayText === text ? rawBytes : Buffer.byteLength(relayText);
      if (relayBytes > MAX_CODEX_WS_FRAME_BYTES) {
        failStream("codex websocket frame exceeds the response size limit");
        return;
      }
      const quotaVerdict = normalized.ambiguousTerminal ? undefined : quotaPrelude?.(normalized.payload, controlFrame);
      if (quotaVerdict === undefined) quotaPrelude = undefined;
      if (!controlFrame && !type.startsWith("response.") && type !== "error") return;
      let steeringEnded = false;
      const failureFrame = !nativeControl && (type === "error" || type === "response.failed");
      const transientStatus = failureFrame ? codexWsPreOutputRefusalStatus(normalized.payload) : undefined;
      let refusalStatus: number | undefined;
      let refusalHeaders: Headers | undefined;
      let refusalPrelude: Headers | undefined;
      let terminalQuota: CodexWsTerminalQuota | undefined;
      let authRejection: CodexWsAuthRejection | undefined;
      if (!controlFrame) {
        firstResponseAt ??= Date.now();
        try {
          if (nativeControl) steeringEnded = nativeControl.observe(normalized.payload);
          else correlation?.accept(normalized.payload);
        } catch (error) { failStream(error); return; }
        if (timedSend && messagesTiming?.event(timedSend, normalized.payload)) timedSend = undefined;
        const holdOpen = holdEnabled && sent && !responseCommitted;
        const acceptedId = refusalResponseId;
        if (refusalEligible && metadata && (normalized.payload.response !== undefined || normalized.payload.response_id !== undefined
          || normalized.payload.stream_id !== undefined)) noteRefusalIdentity(normalized.payload);
        // Correlation must run first: a reused socket's foreign-stream error settles as a
        // non-replayable 502 above, never as the refused-create 4xx projection below, which
        // is the one status family that could authorize an account replay.
        const wrapperStatus = codexWsWrapperStatus(normalized.payload);
        const beforeAcceptance = !responseCommitted && !deferredCommit;
        if (metadata && sent && type === "error" && (beforeAcceptance
          || (!nativeControl && (wrapperStatus === 401 || wrapperStatus === 402 || wrapperStatus === 403 || wrapperStatus === 429)))) {
          let rejection: ReturnType<typeof wrappedRejection>;
          try { rejection = wrappedRejection(normalized.payload, wrapperStatus, metadata.snapshot(), metadataContext); }
          catch (error) {
            if (beforeAcceptance) { failStream(error); return; }
            // Rejected metadata cannot change how an accepted turn is delivered.
          }
          const projectCreateRefusal = beforeAcceptance && !(preOutputRefusalHold?.reserveFirstPlacement === false
            && (rejection?.status === 402 || rejection?.status === 429));
          if (rejection && (rejection.status === 402 || rejection.status === 429)) {
            // Before acceptance the refusal is for this create, not an independently named response.
            const correlated = projectCreateRefusal ? normalized.payload.response_id === undefined
              : !!acceptedId && normalized.payload.response_id === acceptedId;
            terminalQuota = { status: rejection.status, headers: rejection.headers, confirmedCapacity: refusalEligible && correlated
              && terminalOwnerCapacityStatus(normalized.payload, rejection.status) === rejection.status };
          }
          if (rejection && refusalEligible) authRejection = codexAuthRejection(rejection.status, normalized.payload);
          if (rejection && projectCreateRefusal) {
            const projection = new Response(JSON.stringify({
              error: rejection.error ?? { type: "upstream_error", message: "Upstream rejected the request" },
              usage: refusalUsage(normalized.payload),
            }), { status: rejection.status, headers: rejection.headers });
            terminal = true;
            cleanup();
            try { controller.close(); } catch { /* unused stream already closed */ }
            session.dispose();
            markFrameRefusal(projection, normalized.payload, authRejection, terminalQuota?.confirmedCapacity);
            resolve(projection);
            return;
          }
        }
        let holdFrame = false;
        if (holdOpen && refusalEligible) {
          refusalStatus = typeof quotaVerdict === "number" ? quotaVerdict : transientStatus;
          if (refusalStatus !== undefined) {
            // Built before anything settles: a refusal whose metadata cannot be projected within the
            // header bounds is delivered the way it was before, in the committed body.
            try {
              refusalPrelude = heldHeaders ?? metadata?.snapshot() ?? new Headers();
              const declared = normalized.payload.headers;
              refusalHeaders = rejectionHeaders(record(declared) ? declared : {}, refusalPrelude, metadataContext);
            } catch {
              refusalStatus = undefined;
            }
          }
          holdFrame = refusalStatus === undefined && isEmptyCodexWsLifecycleEvent(normalized.payload) && beginHold();
        }
        if (refusalStatus === undefined && !holdFrame) commitResponse();
        else deferredCommit = true;
        // Record the terminal the upstream sent as soon as it is accepted, before the relay-size and
        // queue checks below: a body failure that follows is still an exchange that received it.
        if (!nativeControl && isCodexWsTerminalEvent(type)) {
          terminalEvent = type;
          terminalErrorStatus = wrapperStatus ?? null;
        }
      }
      const hardStop = failureFrame && !normalized.ambiguousTerminal
        && (authRejection !== undefined || hasHardRefusalInEnvelope(normalized.payload, { source: "ws-frame" }));
      const publicType = hardStop ? "response.failed" : type;
      if (hardStop) {
        // Codex retries an unknown response.error.code regardless of the wrapper's verdict.
        const frame = normalized.payload;
        const response = record(frame.response) ? frame.response : undefined;
        const source = type === "error" ? frame.error : response?.error;
        const error = refusalErrorBody(record(source) ? source : frame);
        const policy = terminalPolicyError(frame);
        if (policy) error.message = policy.message;
        if (responseEvidence) {
          const stated = codexWsWrapperStatus(frame);
          responseEvidence.hardStopStatus = refusalStatus ?? transientStatus ?? (stated !== undefined && stated >= 400 ? stated : 400);
          responseEvidence.authRejection = authRejection;
        }
        const code = typeof frame.code === "string" && isTerminalRefusalCode(frame.code) ? frame.code
          : isTerminalRefusalCode(error.code) ? error.code : policy?.code ?? safetyRefusalCodeFromMessage(error.message ?? "") ?? "invalid_prompt";
        const param = error.param ?? frame.param;
        relayText = JSON.stringify({ type: publicType, sequence_number: frame.sequence_number,
          response: { id: response?.id ?? frame.response_id ?? refusalResponseId ?? undefined, model: response?.model,
            status: "failed", output: response?.output, usage: response?.usage ?? frame.usage, retryable: false,
            error: { type: "invalid_request_error", code, message: error.message,
              ...(typeof param === "string" && { param }) } },
        });
        relayBytes = Buffer.byteLength(relayText);
      } else if (refusalStatus !== undefined && normalized.payload.code !== undefined && (record(normalized.payload.error) || record(normalized.payload.response))) {
        const { code, ...clientFrame } = normalized.payload;
        if (typeof code !== "string" || !recognizedUpstreamError({ code })) {
          relayText = JSON.stringify(clientFrame);
          relayBytes = Buffer.byteLength(relayText);
        }
      }
      const prefix = `event: ${publicType}\ndata: `;
      const prefixBytes = Buffer.byteLength(prefix);
      const frameBytes = prefixBytes + relayBytes + 2;
      if (frameBytes > MAX_CLIENT_SSE_FRAME_BYTES) {
        failStream("codex websocket frame exceeds the response size limit");
        return;
      }
      const availableBytes = controller.desiredSize ?? 0;
      if (frameBytes > availableBytes) {
        failStream("codex websocket response exceeded the buffered queue limit");
        return;
      }
      // Encode only after admission, directly into the single owned queue entry.
      const sseFrame = Buffer.alloc(frameBytes);
      sseFrame.write(prefix);
      sseFrame.write(relayText, prefixBytes);
      sseFrame[frameBytes - 2] = sseFrame[frameBytes - 1] = 10;
      try {
        controller.enqueue(sseFrame);
      } catch {
        failStream("codex websocket response stream closed while enqueueing");
        return;
      }
      confirmSent?.progress?.();
      if (!controlFrame) {
        relayedEvents += 1;
        if (confirmSent && confirmedResponsesEvent(normalized.payload)) confirmSent();
      }
      comboEvidence?.observe(normalized.payload, controlFrame,
        refusalEligible && refusalStatus === undefined && !hardStop && !normalized.ambiguousTerminal
        && upstreamFrames <= MAX_COMBO_WS_OBSERVED_FRAMES && upstreamFrames === relayedEvents + controlFrames
        && (!controlFrame || controlPreserved));
      if (responseEvidence) {
        if (terminalQuota) responseEvidence.terminalQuota = terminalQuota;
        if (normalized.ambiguousTerminal) responseEvidence.ambiguousTerminal = true;
      }
      if (nativeControl ? steeringEnded : (type === "response.completed" || type === "response.failed" || type === "response.incomplete" || type === "error")) {
        const completedId = correlation?.completed(normalized.payload) ?? null;
        const flushAdvisoryTurnState = committedResponse !== null && !hardStop && type !== "response.failed" && type !== "error";
        terminal = true;
        cleanup();
        try { controller.close(); } catch { /* already closed */ }
        // Refresh the committed record with final counters. Explicit failures keep the
        // same create-frame size as transport failures, not the provider's error-frame size.
        if (committedResponse) {
          markCodexWsStage(committedResponse, terminalEvent === "error" || terminalEvent === "response.failed"
            ? failureStage() : stageRecord(null));
        }
        if (flushAdvisoryTurnState && pendingTurnState !== undefined) {
          metadataContext?.onTurnState?.(pendingTurnState);
        }
        session.release(completedId);
        if (refusalStatus !== undefined && refusalHeaders && refusalPrelude && !responseCommitted) {
          resolveRefusal(refusalStatus, normalized.payload, refusalHeaders, refusalPrelude, hardStop);
        }
      }
    };

    const onClose = (event: unknown) => {
      cleanup();
      const code = (event as { code?: unknown } | null)?.code;
      if (typeof code === "number") closeCode = code;
      if (!opened) {
        if (settledPreOpen) return;
        settledPreOpen = true;
        // Upgrade rejected (401/403/429/5xx). Retry over plain SSE so the real
        // HTTP status reaches the existing refresh/rotation handlers. No turn
        // started upstream, so the resend cannot double-generate.
        resolve(sseFallback(url, takeFallbackInit()));
        return;
      }
      if (sent && !terminal) {
        onSocketDeath?.();
        failStream(closedBeforeTerminalMessage(event, failureStage()), 502, { socketDied: true });
      }
    };

    const onError = () => {
      if (terminal || settledPreOpen) return;
      if (!opened && !sent) {
        settledPreOpen = true;
        terminal = true;
        cleanup();
        session.dispose();
        resolve(sseFallback(url, takeFallbackInit()));
      } else {
        if (sent) onSocketDeath?.();
        const message = `codex websocket transport error${codexWsFailureDetail(failureStage())}`;
        failStream(message, 502, { socketDied: true });
      }
    };
    detachOwner = session.bindOwner(reason => cancelExchange(reason));
    ws.addEventListener("open", onOpen);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onError);
    ws.addEventListener("pong", onPong);
    if (signal?.aborted) onAbort();
    else if (session.opened) onOpen();
  });
}
