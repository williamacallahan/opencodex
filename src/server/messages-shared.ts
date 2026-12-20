import type { MessagesSseErrorFilter } from "./messages-sse-error-filter";
import { MessagesSseFrameContext, messagesSseLocalFrame, type MessagesSseLocalOrigin } from "../lib/messages-sse-error-presentation";
import { markProxyError } from "../lib/client-error-body";
/**
 * Accounting and measurement pieces shared by the two Claude Messages lanes.
 *
 * claude-messages.ts (caller-credential passthrough and translate-and-replay) and
 * messages-native.ts (the proxy-managed native lane) both need this layer, and
 * neither may import the other. It once closed a cycle: messages-native.ts took this
 * code statically from claude-messages.ts while claude-messages.ts reached back
 * dynamically to dispatch, so every install that only serves caller-forward
 * passthrough still loaded the whole native lane.
 *
 * Everything here is a leaf: lib/, adapters/ primitives, and types only. Nothing
 * reaches another server/ module, so either lane can take it without pulling in the
 * other.
 */
import { sniffImageDimensions } from "../adapters/anthropic-image-guard";
import { anthropicCacheWrite1hTokens } from "../adapters/anthropic/cache-retention";
import { createToolCallIdAllocator } from "../adapters/tool-call-id";
import { idleDeadline } from "../lib/abort";
import {
  CLAUDE_NATIVE_THINKING,
  projectClaudeRequest,
  type ClaudeThinkingProjection,
} from "../lib/claude-request-projection";
import { redactSecretString } from "../lib/redact";
import { sseFieldOffset, sseFieldValue } from "../lib/sse-decoder";
import { countCjk, estimateTokensFromCharacterCounts } from "../lib/token-estimate";
import { isTranslatorBudgetExceededError } from "../lib/translator-budget";
import { httpStatusFromTerminalError } from "../lib/errors";
import { AnthropicRequestError, isRec, type Rec } from "../claude/inbound-records";
import type { TurnStringSizes } from "../lib/turn-string-sizes";
import type { RequestLogContext } from "./request-log";
import { recordGenerationEvent } from "./request-log-generation-window";
import { recordLocalFailureDetail } from "./request-log-failure-detail";
import { captureUpstreamErrorClass } from "./request-log-terminal-status";
import type { OcxConfig, OcxUsage } from "../types";

export function anthropicUsageToOcx(usage: Rec | undefined): { inputTokens: number; outputTokens: number; cachedInputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number; cacheCreation1hInputTokens?: number } | undefined {
  if (!usage) return undefined;
  const num = (v: unknown) => typeof v === "number" ? v : 0;
  const hasCache = usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined;
  const read = num(usage.cache_read_input_tokens);
  const write = num(usage.cache_creation_input_tokens);
  const write1h = anthropicCacheWrite1hTokens(usage, write);
  // Anthropic input_tokens excludes cache read/write; normalize to the canonical
  // inclusive convention (types.ts OcxUsage / devlog 070). cached = READS only.
  return {
    inputTokens: num(usage.input_tokens) + read + write,
    outputTokens: num(usage.output_tokens),
    ...(hasCache ? {
      cachedInputTokens: read,
      cacheReadInputTokens: read,
      cacheCreationInputTokens: write,
      ...(write1h !== undefined ? { cacheCreation1hInputTokens: write1h } : {}),
    } : {}),
  };
}

/** Body-occupancy guard for the native passthrough (devlog 260716_passthrough_followups/010). */
/**
 * True when an undelimited SSE tail (LF-normalized) holds nothing a client would act on: only
 * whitespace, comments, or a ping. Anything else is a message event cut off at EOF.
 */
export function isHarmlessSseTail(tail: string): boolean {
  const lines = tail.split("\n").filter(line => line.trim() !== "");
  let event: string | null = null;
  const data: string[] = [];
  for (const line of lines) {
    if (line.startsWith(":")) continue;
    const eventValue = sseFieldValue(line, "event");
    if (eventValue !== null) { event = eventValue; continue; }
    const dataValue = sseFieldValue(line, "data");
    if (dataValue !== null) { data.push(dataValue); continue; }
    return false;
  }
  if (data.length === 0) return event === null || event === "ping";
  try {
    const payload: unknown = JSON.parse(data.join("\n"));
    return isRec(payload) && payload.type === "ping" && (event === null || event === "ping");
  } catch {
    return false;
  }
}

export interface PreDecodedSseFrames {
  attach(onFrame: (block: Uint8Array, delivered: boolean) => void): void;
  drain(): void;
  stop(): void;
}

export interface PassthroughBodyGuard {
  /** Idle window in ms — raw upstream-byte inactivity while a read is pending. 0 disables. */
  stallMs: number;
  /** Cumulative body byte cap. 0 disables. */
  maxBytes: number;
  /** Client request signal for deterministic cancel classification. */
  reqSignal?: AbortSignal;
  /**
   * The routed provider opted into anthropicEofTolerance: a content-only clean EOF (no
   * message_stop, no stop_reason, nothing cut) stays a completed turn, as it always was.
   */
  eofTolerant?: boolean;
  /** Strict relay preserves wire bytes; decoding is bounded usage observation only. */
  verbatim?: { status: number; inspectSse: boolean; contentEncoding?: string | null; preDecodedFrames?: PreDecodedSseFrames };
  onPrefill?: ((message: unknown) => void) & { usage?: (usage: OcxUsage | undefined) => void };
  /** One-shot callback fired as soon as the first generation SSE event is decoded (including compressed SSE). */
  onFirstOutput?: () => void;
}

export type PassthroughCloseReason = "terminal" | "client_cancel" | "body_stall" | "body_overflow";
export type PassthroughFinalizeMeta = { closeReason: PassthroughCloseReason; terminalStatus?: "failed" | "incomplete" };

/**
 * Tap an Anthropic-vocabulary SSE stream for the request log (usage + terminal),
 * bounding body occupancy: idle (silence-only, timed ONLY while a reader.read() is
 * pending so downstream backpressure never counts as upstream inactivity) and a
 * cumulative byte cap. On stall/overflow, or when the upstream read fails after the
 * headers went out, it appends a protocol-compatible Anthropic `event: error` terminal
 * frame after a blank-line boundary, closes, and cancels the upstream reader — never a
 * total-wall-clock bound (slow-but-alive streams live).
 * Exported for deterministic unit tests.
 */
export function tapAnthropicSseForLog(
  upstream: ReadableStream<Uint8Array>,
  logCtx: RequestLogContext,
  finalize: (status: number, meta: PassthroughFinalizeMeta) => void,
  guard?: PassthroughBodyGuard,
  frames?: MessagesSseFrameContext,
  clientFilter?: MessagesSseErrorFilter,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let frameParts: string[] = [];
  let pendingParts: string[] = [];
  let pendingChars = 0;
  let heldCr = false;
  let heldLf = false;
  // A verbatim JSON (non-SSE) body is parsed once at EOF for its usage block.
  let verbatimJson = "";
  const appendPart = (part: string) => {
    if (!part) return;
    pendingParts.push(part);
    pendingChars += part.length;
    // Coalesce tiny transport fragments: a one-byte feed must not retain one array
    // entry per byte for the entire event. Each character is joined at most twice.
    if (pendingChars >= 4096) {
      frameParts.push(pendingParts.join(""));
      pendingParts = [];
      pendingChars = 0;
    }
  };
  const takeFrame = () => {
    if (pendingParts.length) frameParts.push(pendingParts.join(""));
    const frame = frameParts.join("");
    frameParts = [];
    pendingParts = [];
    pendingChars = 0;
    return frame;
  };
  let usageAcc: Rec = {};
  // message_stop or an upstream error event: the turn's own terminal already went through.
  let terminalSeen = false;
  // An `event: error` terminal on a 200 stream is a failed turn; the relayed status and bytes stay.
  let errorSeen = false;
  const seenTerminalMeta = (): PassthroughFinalizeMeta =>
    errorSeen ? { terminalStatus: "failed", closeReason: "terminal" } : { closeReason: "terminal" };
  // stop_reason of the latest message event the client received as a complete SSE event. Any
  // later message event (resumed content) clears it; pings and comments do not.
  let lastDeliveredStop: string | null = null;
  let firstOutputNotified = false;
  // A frame is evidence of an event only when its payload type and its event name agree (or the
  // event line is absent): clients and the non-stream fold dispatch on the event name.
  const named = (event: string | null, data: Rec, type: string) => data.type === type && (event === null || event === type);
  const inspectFrame = (frame: string, delivered = true) => {
    const normalized = frame.includes("\r") ? frame.replace(/\r\n?/g, "\n") : frame;
    // SSE dispatches on the last event field of a frame.
    // The value is used as SSE delivers it (one leading space stripped, nothing trimmed).
    let event: string | null = null;
    let firstData: string | null = null;
    let dataParts: string[] | undefined;
    let lineStart = 0;
    const len = normalized.length;
    while (lineStart <= len) {
      let lineEnd = normalized.indexOf("\n", lineStart);
      if (lineEnd === -1) lineEnd = len;
      if (lineEnd > lineStart) {
        const eventStart = sseFieldOffset(normalized, lineStart, lineEnd, "event");
        if (eventStart >= 0) {
          event = normalized.slice(eventStart, lineEnd);
        } else {
          const dataStart = sseFieldOffset(normalized, lineStart, lineEnd, "data");
          if (dataStart >= 0) {
            const val = normalized.slice(dataStart, lineEnd);
            if (firstData === null) firstData = val;
            else {
              dataParts ??= [firstData];
              dataParts.push(val);
            }
          }
        }
      }
      if (lineEnd === len) break;
      lineStart = lineEnd + 1;
    }
    const dataLine = dataParts ? dataParts.join("\n") : (firstData ?? "");
    if (!dataLine) return;
    // Fast prefilter for the hot content_block_delta path once first output is already recorded
    // and no upstream error frame has been observed: avoids JSON.parse on every streamed token delta.
    if (
      delivered
      && firstOutputNotified
      && !errorSeen
      && event === "content_block_delta"
      && dataLine.startsWith('{"type":"content_block_delta"')
      && dataLine.endsWith("}")
      && !dataLine.includes("\\u")
      && !dataLine.includes('"usage"')
      && !dataLine.includes('"stop_reason"')
    ) {
      recordGenerationEvent(logCtx, "content_block_delta");
      lastDeliveredStop = null;
      return;
    }
    let data: unknown;
    try { data = JSON.parse(dataLine); } catch { data = null; }
    if (errorSeen && !(isRec(data) && named(event, data, "ping"))) logCtx.streamErrorFollowed = true;
    if (!isRec(data)) {
      // A malformed event after a stop reason means the turn kept going and was cut.
      if (delivered) lastDeliveredStop = null;
      return;
    }
    recordGenerationEvent(logCtx, data.type);
    if (!firstOutputNotified && logCtx.generationStartedAt !== undefined) {
      firstOutputNotified = true;
      try { guard?.onFirstOutput?.(); } catch { /* metrics must not break the stream */ }
    }
    if (data.type === "message_start" && isRec(data.message) && isRec(data.message.usage)) {
      if (delivered && named(event, data, "message_start")) guard?.onPrefill?.(data.message);
      usageAcc = { ...usageAcc, ...data.message.usage };
    } else if (data.type === "message_delta" && isRec(data.usage)) {
      usageAcc = { ...usageAcc, ...data.usage };
    }
    if (named(event, data, "message_stop") || named(event, data, "error")) {
      terminalSeen = true;
      if (data.type === "error") {
        errorSeen = true;
        const error = isRec(data.error) ? data.error : {};
        logCtx.streamErrorStatus = httpStatusFromTerminalError({ type: typeof error.type === "string" ? error.type : undefined,
          code: typeof error.code === "string" ? error.code : undefined, message: typeof error.message === "string" ? error.message : undefined });
      }
    } else if (delivered && !named(event, data, "ping")) {
      const delta = isRec(data.delta) ? data.delta : undefined;
      lastDeliveredStop = named(event, data, "message_delta") && typeof delta?.stop_reason === "string"
        ? delta.stop_reason
        : null;
    }
  };
  const inspect = (chunk: Uint8Array) => {
    // Normalize and scan only new text. Keep an unfinished frame in fragments so a long
    // SSE event arriving in small chunks is never flattened or rescanned on each read.
    let text = (heldCr ? "\r" : "") + decoder.decode(chunk, { stream: true });
    heldCr = text.endsWith("\r");
    text = (heldCr ? text.slice(0, -1) : text).replace(/\r\n?/g, "\n");
    let start = 0;
    if (text && heldLf) {
      heldLf = false;
      if (text[0] === "\n") {
        inspectFrame(takeFrame());
        start = 1;
      } else appendPart("\n");
    }
    let sep: number;
    while ((sep = text.indexOf("\n\n", start)) !== -1) {
      appendPart(text.slice(start, sep));
      inspectFrame(takeFrame());
      start = sep + 2;
    }
    if (start < text.length) {
      heldLf = text.endsWith("\n");
      const end = text.length - (heldLf ? 1 : 0);
      appendPart(text.slice(start, end));
    }
    // The relay may reframe this read: a combo child judges a retryable error by what followed it here.
    if (errorSeen && !logCtx.streamErrorFollowed
      && (frameParts.length > 0 || !isHarmlessSseTail(pendingParts.join("")))) logCtx.streamErrorFollowed = true;
  };
  // The last block can sit in the buffer without its blank line: an upstream that stopped after
  // it, or a held trailing CR. Count it before deciding how the turn ended (the Responses relay
  // flushes the same candidate). terminalInTail: this flush found the terminal in a block the
  // client has not seen a blank line after, so the caller restores one. tailClean: nothing but
  // comments or a ping is left undelimited, so no message event was cut off.
  const flushTail = (): { terminalInTail: boolean; tailClean: boolean } => {
    if (guard?.verbatim?.inspectSse && guard.verbatim.preDecodedFrames) {
      return { terminalInTail: false, tailClean: true };
    }
    if (guard?.verbatim && !guard.verbatim.inspectSse) {
      const text = verbatimJson + decoder.decode();
      verbatimJson = "";
      if (!inspectionStopped) {
        try {
          const message: unknown = JSON.parse(text);
          if (isRec(message) && isRec(message.usage)) {
            usageAcc = message.usage;
            guard?.onPrefill?.(message);
          }
          // A relayed refusal keeps its bytes; the row and failure line keep its type and code.
          if (guard.verbatim.status >= 400 && isRec(message)) captureUpstreamErrorClass(logCtx, message);
        } catch { usageAcc = {}; }
      }
      return { terminalInTail: false, tailClean: true };
    }
    // Rebuild the unscanned text in wire order (fragments, held LF, held CR). At EOF a held CR is
    // a line ending, so it can complete a frame the client already has.
    const rest = (takeFrame() + (heldLf ? "\n" : "") + (heldCr ? "\r" : "") + decoder.decode()).replace(/\r\n?/g, "\n");
    heldCr = false;
    heldLf = false;
    let start = 0;
    let sep: number;
    while ((sep = rest.indexOf("\n\n", start)) !== -1) {
      inspectFrame(rest.slice(start, sep));
      start = sep + 2;
    }
    const tail = rest.slice(start);
    const terminalBefore = terminalSeen;
    if (tail) inspectFrame(tail, false);
    return {
      terminalInTail: terminalSeen && !terminalBefore,
      tailClean: isHarmlessSseTail(tail),
    };
  };
  // One write at a time, with a concurrent drain: no tee queue can outlive backpressure.
  // A decoded-size limit remains finite even when the operator disables the wire-byte cap.
  const inspectionLimit = guard && Number.isFinite(guard.maxBytes) && guard.maxBytes > 0
    ? guard.maxBytes : DEFAULT_BODY_MAX_BYTES;
  let inspectionBytes = 0;
  let inspectionStopped = false;
  let inspectionWriter: WritableStreamDefaultWriter<BufferSource> | undefined;
  let inspectionReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let inspectionDone: Promise<void> | undefined;
  const preDecodedFrames = guard?.verbatim?.inspectSse ? guard.verbatim.preDecodedFrames : undefined;
  const stopInspection = () => {
    if (inspectionStopped) return;
    inspectionStopped = true;
    preDecodedFrames?.stop();
    verbatimJson = "";
    takeFrame();
    heldCr = false;
    heldLf = false;
    usageAcc = {};
    void inspectionReader?.cancel().catch(() => {});
    void inspectionWriter?.abort().catch(() => {});
  };
  const inspectDecoded = (chunk: Uint8Array) => {
    if (inspectionStopped) return;
    inspectionBytes += chunk.byteLength;
    if (inspectionBytes > inspectionLimit) { stopInspection(); return; }
    if (guard?.verbatim?.inspectSse) inspect(chunk);
    else verbatimJson += decoder.decode(chunk, { stream: true });
  };
  if (preDecodedFrames) {
    preDecodedFrames.attach((block, delivered) => {
      if (inspectionStopped || settled) return;
      inspectionBytes += block.byteLength;
      if (inspectionBytes > inspectionLimit) { stopInspection(); return; }
      inspectFrame(Buffer.from(block.buffer, block.byteOffset, block.byteLength).toString("utf8"), delivered);
    });
  } else {
    const coding = guard?.verbatim?.contentEncoding?.trim().toLowerCase();
    if (coding && coding !== "identity") {
      try {
        if (coding !== "gzip" && coding !== "deflate") throw new Error("Unsupported content coding");
        const stream = new DecompressionStream(coding);
        inspectionWriter = stream.writable.getWriter();
        const reader = stream.readable.getReader();
        inspectionReader = reader;
        inspectionDone = (async () => {
          try {
            while (!inspectionStopped) {
              const { value, done } = await reader.read();
              if (done) break;
              inspectDecoded(value);
            }
          } catch { stopInspection(); }
          finally { reader.releaseLock(); }
        })();
      } catch { stopInspection(); }
    }
  }
  const reader = upstream.getReader();
  let settled = false;
  let bodyBytes = 0;
  let tapController: ReadableStreamDefaultController<Uint8Array> | undefined;

  let deliveryFailed = false;
  const enqueue = (bytes: Uint8Array): number => {
    let count = 0;
    try {
      if (clientFilter) clientFilter.push(bytes, value => { tapController!.enqueue(value); count++; });
      else { tapController!.enqueue(bytes); count++; }
      return count;
    } catch (error) {
      deliveryFailed = clientFilter !== undefined;
      clientFilter?.dispose();
      throw error;
    }
  };
  const close = () => { clientFilter?.finish(value => tapController!.enqueue(value)); tapController!.close(); };
  const recordUsage = () => {
    logCtx.usage = anthropicUsageToOcx(Object.keys(usageAcc).length > 0 ? usageAcc : undefined);
    guard?.onPrefill?.usage?.(logCtx.usage);
  };
  const closeWithErrorFrame = (errType: string, message: string, origin: MessagesSseLocalOrigin) => {
    if (guard?.verbatim) {
      try { tapController?.error(new Error(message)); } catch { /* already closed */ }
      return;
    }
    const payload = JSON.stringify({ type: "error", error: { type: errType, message } });
    try {
      // Leading blank line terminates any partial SSE block so the frame parses cleanly
      // (relaySseWithFailedTail policy, Anthropic wire shape).
      const bytes = encoder.encode(`\n\nevent: error\ndata: ${payload}\n\n`);
      frames?.register(bytes, { client: messagesSseLocalFrame(origin, message) });
      enqueue(bytes);
      close();
    } catch { /* client already torn down */ }
  };
  const failBody = (closeReason: "body_stall" | "body_overflow", errType: string, message: string) => {
    if (settled) return;
    settled = true;
    idle.cancel();
    abortSignal?.removeEventListener("abort", onClientAbort);
    if (guard?.verbatim) stopInspection();
    const { terminalInTail } = flushTail();
    recordUsage();
    if (terminalSeen && !guard?.verbatim) {
      // The turn already ended (message_stop or an upstream error event): an upstream that then
      // idles or keeps sending did not cut it short. Same rule as the read-error branch,
      // including the restored blank line for a terminal found only in the tail.
      finalize(200, seenTerminalMeta());
      try {
        if (terminalInTail) enqueue(encoder.encode("\n\n"));
        close();
      } catch { /* client already torn down */ }
    } else {
      // A cut-short turn, logged as the Responses relay logs a stall-timeout incomplete
      // (httpStatusForRequestLogTerminal: only a max_output_tokens incomplete is a 200). A 200
      // row with no terminalStatus also lost its failure diagnostics in usage.jsonl.
      recordLocalFailureDetail(logCtx, message, closeReason === "body_stall"
        ? { code: "body_stall", value: guard?.stallMs ?? 0 } : { code: "body_overflow", value: guard?.maxBytes ?? 0 });
      finalize(502, { terminalStatus: "incomplete", closeReason });
      closeWithErrorFrame(errType, message, closeReason === "body_stall" ? "stall" : "cap");
    }
    reader.cancel(new DOMException(message, closeReason === "body_stall" ? "TimeoutError" : "QuotaExceededError")).catch(() => {});
  };
  const idle = idleDeadline(guard?.stallMs ?? 0, () => {
    failBody(
      "body_stall",
      "timeout_error",
      `anthropic passthrough body stalled: no upstream bytes for ${Math.round((guard?.stallMs ?? 0) / 1000)}s`,
    );
  });
  // Deterministic client-cancel classification: Bun may surface a client abort as a
  // reader.read() rejection OR a resolved done (src/lib/abort.ts cancelBodyOnAbort
  // rationale), so the listener performs first-wins settlement itself instead of
  // relying on which shape the read takes.
  const onClientAbort = () => {
    if (settled) return;
    settled = true;
    idle.cancel();
    abortSignal?.removeEventListener("abort", onClientAbort);
    if (guard?.verbatim) stopInspection();
    recordUsage();
    finalize(499, { closeReason: "client_cancel" });
    clientFilter?.dispose();
    try { tapController?.close(); } catch { /* downstream already torn down */ }
    reader.cancel(guard?.reqSignal?.reason).catch(() => {});
  };
  const abortSignal = guard?.reqSignal;
  if (abortSignal?.aborted) queueMicrotask(onClientAbort);
  else abortSignal?.addEventListener("abort", onClientAbort, { once: true });

  return new ReadableStream<Uint8Array>({
    start(controller) {
      tapController = controller;
    },
    async pull(controller) {
      if (settled) return;
      try {
        for (;;) {
          idle.reset();
          const { done, value } = await reader.read();
          idle.pause();
          if (settled) return; // stall/overflow/abort won the race while we awaited
          if (done) {
            // Bun can resolve a cancelled read as done before the abort listener runs: a client
            // that left is a cancel, not a cut upstream.
            if (guard?.reqSignal?.aborted) {
              onClientAbort();
              return;
            }
            if (preDecodedFrames && !inspectionStopped) {
              preDecodedFrames.drain();
              if (settled) return;
            }
            if (inspectionWriter && !inspectionStopped) {
              try { await inspectionWriter.close(); await inspectionDone; }
              catch { stopInspection(); }
              if (settled) return;
            }
            settled = true;
            idle.cancel();
            abortSignal?.removeEventListener("abort", onClientAbort);
            const { terminalInTail, tailClean } = flushTail();
            recordUsage();
            if (guard?.verbatim) {
              finalize(guard.verbatim.status, seenTerminalMeta());
              close();
              return;
            }
            // A clean EOF ends the turn only when the client already has its terminal, or a
            // complete non-error stop_reason with nothing cut after it (compatible providers may
            // omit message_stop; the translated adapter accepts the same shape). The opt-in
            // anthropicEofTolerance profile keeps a content-only EOF as it always was.
            const failure = terminalSeen
              ? null
              : lastDeliveredStop === "error"
                ? 'upstream ended the turn with stop_reason "error"'
                : !tailClean
                  ? "anthropic passthrough upstream stream ended before message_stop"
                  : lastDeliveredStop !== null || guard?.eofTolerant === true
                    ? null
                    : "anthropic passthrough upstream stream ended before message_stop";
            if (failure === null) {
              finalize(200, seenTerminalMeta());
              if (terminalInTail) enqueue(encoder.encode("\n\n"));
              close();
              return;
            }
            // A body that stopped short is a failed turn, logged and surfaced like a mid-stream
            // reset (below), so the client never reads a partial answer as a finished message.
            logCtx.transportPhase = "mid_stream";
            logCtx.terminalSource = "synthetic";
            recordLocalFailureDetail(logCtx, failure, { code: lastDeliveredStop === "error" ? "stream_error_stop" : "stream_ended_early" });
            if (logCtx.activeAttempt) logCtx.activeAttempt.streamAborted = true;
            finalize(502, { terminalStatus: "failed", closeReason: "terminal" });
            closeWithErrorFrame("api_error", failure, lastDeliveredStop === "error" ? "stop-error" : "eof");
            return;
          }
          if (value.byteLength > 0) {
            bodyBytes += value.byteLength;
            if (guard && guard.maxBytes > 0 && bodyBytes > guard.maxBytes) {
              failBody(
                "body_overflow",
                "api_error",
                `anthropic passthrough body exceeded ${guard.maxBytes} bytes`,
              );
              return;
            }
          }
          const forwarded = guard?.verbatim ? enqueue(value) : 0;
          if (!guard?.verbatim) inspect(value);
          else if (!inspectionStopped) {
            try {
              if (preDecodedFrames) preDecodedFrames.drain();
              else if (inspectionWriter) {
                const chunk = value.buffer instanceof ArrayBuffer
                  ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
                await inspectionWriter.write(chunk);
              } else inspectDecoded(value);
            } catch { stopInspection(); }
            if (settled) return;
          }
          if (guard?.verbatim ? forwarded > 0 : enqueue(value) > 0) return;
        }
      } catch (err) {
        if (settled) return;
        // Bun can settle a fetch body read before it dispatches the abort listeners
        // (consumeForInspection in relay.ts): read the signal itself before calling this
        // rejection an upstream failure.
        if (guard?.reqSignal?.aborted) {
          onClientAbort();
          return;
        }
        settled = true;
        idle.cancel();
        abortSignal?.removeEventListener("abort", onClientAbort);
        if (guard?.verbatim) stopInspection();
        const { terminalInTail } = flushTail();
        recordUsage();
        if (isTranslatorBudgetExceededError(err)) {
          // A local cap, not an upstream failure: the non-streaming native Messages fold
          // maps this error to a 413 itself, so it still errors the stream.
          finalize(200, { closeReason: "terminal" });
          clientFilter?.dispose();
          try { controller.error(err); } catch { /* torn down */ }
          return;
        }
        if (terminalSeen && !guard?.verbatim) {
          // Only the transport trailer was lost; the client already has the turn's terminal.
          // The Responses relay likewise reports a read error only without a seen terminal.
          finalize(200, seenTerminalMeta());
          try {
            // An SSE parser drops an event that EOF cuts off before its blank line, so restore
            // the delimiter when the terminal was only found in that unterminated tail.
            if (deliveryFailed) controller.error(err);
            else {
              if (terminalInTail) enqueue(encoder.encode("\n\n"));
              close();
            }
          } catch { /* torn down */ }
          reader.cancel(err).catch(() => {});
          return;
        }
        // The upstream read failed after the 200 went out (a mid-stream socket reset). Log it
        // the way the Responses relay does (onReadError): a truncated body is a failed turn,
        // not a completed one. The client gets the same Anthropic error terminal as a stall,
        // instead of a connection reset — or, on some Bun releases, a bare EOF that reads as
        // a finished message.
        const message = redactSecretString(`anthropic passthrough upstream stream failed: ${err instanceof Error ? err.message : String(err)}`);
        logCtx.transportPhase = "mid_stream";
        logCtx.terminalSource = "synthetic";
        // The runtime error text stays internal; the row keeps the fixed sentence only.
        recordLocalFailureDetail(logCtx, "anthropic passthrough upstream stream failed", { code: "stream_failed" });
        logCtx.upstreamError = message.slice(0, 500);
        if (logCtx.activeAttempt) logCtx.activeAttempt.streamAborted = true;
        finalize(502, { terminalStatus: "failed", closeReason: "terminal" });
        if (deliveryFailed) { clientFilter?.dispose(); try { controller.error(err); } catch { /* torn down */ } }
        else closeWithErrorFrame("api_error", message, "read");
        reader.cancel(err).catch(() => {});
      }
    },
    cancel(reason) {
      clientFilter?.dispose();
      if (!settled) {
        settled = true;
        idle.cancel();
        abortSignal?.removeEventListener("abort", onClientAbort);
        if (guard?.verbatim) stopInspection();
        recordUsage();
        finalize(499, { closeReason: "client_cancel" });
      }
      reader.cancel(reason).catch(() => {});
    },
  });
}

/**
 * `tool_use.id` / `tool_result.tool_use_id` must match Anthropic's wire contract
 * (`^[a-zA-Z0-9_-]+$`, <=64 chars). Third-party models mint other shapes — Devin's
 * swe-2 emits `Bash:0#<hex>` — and a session history carrying them 400s the moment it
 * is switched to a native Anthropic model ("messages.N.content.M.tool_use.id: String
 * should match pattern"). The adapter path normalizes these via
 * adapters/tool-call-id.ts (#1780); this passthrough bypasses that adapter, so the same
 * allocator runs here. Stateless per request: conforming ids pass through byte-identical
 * (prompt-cache keys untouched), rewritten ids keep call/result pairing stable.
 * An empty id has no representable wire form, and forwarding `""` is what Anthropic
 * rejects (#1767), so the request fails locally with a 400 before any upstream fetch.
 */
export function sanitizePassthroughToolCallIds(messages: unknown[]): void {
  const blocks: Rec[] = [];
  for (const message of messages) {
    if (!isRec(message) || !Array.isArray(message.content)) continue;
    for (const block of message.content) if (isRec(block)) blocks.push(block);
  }
  const fieldOf = (block: Rec): "id" | "tool_use_id" | undefined => {
    if (typeof block.type !== "string") return undefined;
    if (block.type.endsWith("tool_use")) return "id";
    if (block.type.endsWith("tool_result")) return "tool_use_id";
    return undefined;
  };
  const callIds = createToolCallIdAllocator();
  for (const block of blocks) {
    const field = fieldOf(block);
    if (field && typeof block[field] === "string") callIds.reserve(block[field] as string);
  }
  for (const block of blocks) {
    const field = fieldOf(block);
    if (!field || typeof block[field] !== "string") continue;
    const wire = callIds.allocate(block[field] as string);
    if (wire === undefined) throw markProxyError(new AnthropicRequestError(field === "id" ? "tool_use block has an empty id" : "tool_result block has an empty tool_use_id"));
    block[field] = wire;
  }
}

const DEFAULT_BODY_STALL_SEC = 90;
const DEFAULT_BODY_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Normalize the claudeCode body-guard config (devlog 260716_passthrough_followups/010).
 * Policy: exactly 0 disables; finite positive values are honored (stall clamped to
 * min 1s); negative/non-finite/absent values fall back to the defaults.
 */
export function resolvePassthroughBodyGuard(config: OcxConfig, reqSignal?: AbortSignal): PassthroughBodyGuard {
  const rawSec = config.claudeCode?.bodyStallSec;
  const stallSec = rawSec === 0
    ? 0
    : typeof rawSec === "number" && Number.isFinite(rawSec) && rawSec > 0
      ? Math.max(1, rawSec)
      : DEFAULT_BODY_STALL_SEC;
  const rawBytes = config.claudeCode?.bodyMaxBytes;
  const maxBytes = rawBytes === 0
    ? 0
    : typeof rawBytes === "number" && Number.isFinite(rawBytes) && rawBytes > 0
      ? Math.floor(rawBytes)
      : DEFAULT_BODY_MAX_BYTES;
  return { stallMs: stallSec * 1000, maxBytes, ...(reqSignal ? { reqSignal } : {}) };
}

/** Per-attachment token estimate for a base64 payload: real image dimensions when the
 * header is sniffable (Anthropic prices images at ~pixels/750), else decoded bytes/512,
 * min 256 — the same shape as the Kiro usage estimator (estimateKiroImageTokens). */
function estimateBase64AttachmentTokens(data: string): number {
  const dims = sniffImageDimensions(data);
  if (dims) return Math.max(256, Math.ceil((dims.width * dims.height) / 750));
  const unpadded = data.endsWith("==") ? data.length - 2 : data.endsWith("=") ? data.length - 1 : data.length;
  return Math.max(256, Math.ceil(Math.floor((unpadded * 3) / 4) / 512));
}

/**
 * Char-based token estimate for an Anthropic-shaped request body. Base64 attachment
 * payloads (image/document blocks in message content, including blocks nested in
 * tool_result.content) are counted as a bounded per-attachment estimate instead of raw
 * characters: one 2MB screenshot is ~2.7M base64 chars, which the plain chars/token
 * divide reports as hundreds of thousands of tokens versus a real cost around 1.6k.
 * That breaks the >2x drift bound the estimator is held to (devlog 260711_claude_inbound
 * 040 §3); a live 260-message turn whose replayed thinking was 78.8% of the body breached
 * it at 3.28x, which is why the estimate is projected onto the settled route. Text and url
 * sources are left in place and counted as characters, as is
 * anything outside protocol content positions (tool_use.input, tool schemas).
 *
 * `thinking` selects which replayed thinking fields the SETTLED route serializes, so the measure
 * describes the prompt this proxy forwards rather than the one the caller typed. Omitted, the
 * whole body counts — correct for the Anthropic-native wire, where nothing is projected away.
 * See `claude-request-projection.ts` for why a routed wire must project it out.
 *
 * `sizes` holds this turn's measurements of its large strings, so they are not serialized and
 * scanned for CJK again; the estimate equals the one computed without it.
 */
export function estimateClaudeRequestTokens(
  raw: { system?: unknown; messages?: unknown; tools?: unknown },
  modelId: string | undefined,
  thinking: ClaudeThinkingProjection = CLAUDE_NATIVE_THINKING,
  sizes?: TurnStringSizes,
): number {
  let attachmentTokens = 0;
  // Blank base64 payloads ONLY in protocol content positions: message content blocks and
  // blocks nested in tool_result.content. tool_use.input and tool schemas can legitimately
  // contain attachment-shaped JSON, and those bytes ARE serialized into function_call
  // arguments / tool definitions for routed providers, so they must keep counting as text.
  // system is text-only per the Anthropic protocol (no attachment sources), so it is
  // stringified as-is.
  const sanitizeBlock = (block: unknown): unknown => {
    if (!block || typeof block !== "object") return block;
    const b = block as Record<string, unknown>;
    if (b.type === "image" || b.type === "document") {
      const source = b.source as { type?: unknown; data?: unknown } | undefined;
      if (source && typeof source === "object" && source.type === "base64" && typeof source.data === "string") {
        attachmentTokens += estimateBase64AttachmentTokens(source.data);
        return { ...b, source: { ...(source as Record<string, unknown>), data: "" } };
      }
      return block;
    }
    if (b.type === "tool_result" && Array.isArray(b.content)) {
      const orig = b.content as unknown[];
      let copy: unknown[] | null = null;
      for (let i = 0; i < orig.length; i++) {
        const sanitized = sanitizeBlock(orig[i]);
        if (sanitized !== orig[i] && copy === null) copy = orig.slice(0, i);
        if (copy !== null) copy.push(sanitized);
      }
      return copy !== null ? { ...b, content: copy } : block;
    }
    return block;
  };
  const sanitizedMessages = (messages: unknown): unknown => {
    if (!Array.isArray(messages)) return messages;
    let copy: unknown[] | null = null;
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i];
      let nextMessage = message;
      if (message && typeof message === "object") {
        const m = message as Record<string, unknown>;
        if (Array.isArray(m.content)) {
          const origContent = m.content as unknown[];
          let contentCopy: unknown[] | null = null;
          for (let j = 0; j < origContent.length; j++) {
            const sanitized = sanitizeBlock(origContent[j]);
            if (sanitized !== origContent[j] && contentCopy === null) contentCopy = origContent.slice(0, j);
            if (contentCopy !== null) contentCopy.push(sanitized);
          }
          if (contentCopy !== null) nextMessage = { ...m, content: contentCopy };
        }
      }
      if (nextMessage !== message && copy === null) copy = messages.slice(0, i);
      if (copy !== null) copy.push(nextMessage);
    }
    return copy ?? messages;
  };
  // Accumulate exact JSON.stringify UTF-16 length and CJK counts directly over the AST without
  // allocating concatenated multi-MB JSON strings or invoking a JSON.stringify replacer callback.
  let totalChars = 0;
  let totalCjk = 0;
  let partCount = 0;
  const quotedStringChars = (text: string): number => {
    let chars = text.length + 2;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x0c || code === 0x0a || code === 0x0d || code === 0x09) {
        chars += 1;
      } else if (code < 0x20) {
        chars += 5;
      } else if (code >= 0xd800 && code <= 0xdfff) {
        if (code <= 0xdbff && i + 1 < text.length) {
          const next = text.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            i += 1;
            continue;
          }
        }
        chars += 5;
      }
    }
    return chars;
  };
  const measureString = (text: string, quoted: boolean): void => {
    const recorded = sizes?.lookup(text);
    if (recorded) {
      totalChars += quoted ? recorded.chars : text.length;
      totalCjk += recorded.cjk;
      return;
    }
    totalChars += quoted ? quotedStringChars(text) : text.length;
    totalCjk += countCjk(text);
  };
  const resolveToJson = (value: unknown, key: string): unknown => {
    if (value !== null && typeof value === "object") {
      const toJson = (value as { toJSON?: (k?: string) => unknown }).toJSON;
      if (typeof toJson === "function") return toJson.call(value, key);
    }
    return value;
  };
  const walkResolvedJson = (value: unknown): boolean => {
    if (value === null) {
      totalChars += 4;
      return true;
    }
    const kind = typeof value;
    if (kind === "string") {
      measureString(value as string, true);
      return true;
    }
    if (kind === "number") {
      totalChars += Number.isFinite(value) ? String(value).length : 4;
      return true;
    }
    if (kind === "boolean") {
      totalChars += value ? 4 : 5;
      return true;
    }
    if (kind !== "object") return false;
    if (Array.isArray(value)) {
      totalChars += 2; // []
      for (let i = 0; i < value.length; i += 1) {
        if (i > 0) totalChars += 1; // ,
        if (!walkResolvedJson(resolveToJson(value[i], String(i)))) totalChars += 4; // null
      }
      return true;
    }
    totalChars += 2; // {}
    let first = true;
    for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
      if (field === undefined) continue;
      const fieldType = typeof field;
      if (fieldType === "function" || fieldType === "symbol") continue;
      const resolved = resolveToJson(field, key);
      if (resolved === undefined || typeof resolved === "function" || typeof resolved === "symbol") continue;
      if (!first) totalChars += 1; // ,
      first = false;
      measureString(key, true);
      totalChars += 1; // :
      walkResolvedJson(resolved);
    }
    return true;
  };
  const walkJson = (value: unknown): boolean => walkResolvedJson(resolveToJson(value, ""));
  const measurePart = (value: unknown): void => {
    partCount += 1;
    if (sizes && !sizes.empty) {
      const measured = sizes.projectedJsonMeasure(value);
      if (measured) {
        totalChars += measured.chars;
        totalCjk += measured.cjk;
        return;
      }
    }
    walkJson(value);
  };
  if (typeof raw.system === "string") {
    partCount += 1;
    measureString(raw.system, false);
  } else if (raw.system !== undefined) {
    measurePart(raw.system);
  }
  if (raw.messages !== undefined) {
    const projected = projectClaudeRequest(raw, thinking);
    measurePart(sanitizedMessages(projected.messages));
  }
  if (raw.tools !== undefined) measurePart(raw.tools);
  if (partCount === 0) return Math.max(1, attachmentTokens);
  totalChars += partCount - 1; // Matches "\n" join separators as non-CJK chars.
  const textTokens = totalChars === 0
    ? 0
    : estimateTokensFromCharacterCounts(totalChars - totalCjk, totalCjk, modelId);
  return Math.max(1, textTokens + attachmentTokens);
}

/** Relay an upstream body unchanged, recording first output on its first non-empty chunk once `ready`. */
export function observeFirstChunk(
  body: ReadableStream<Uint8Array>,
  onFirst: () => void,
  ready = () => true,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let seen = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      if (!seen && value.byteLength > 0 && ready()) {
        seen = true;
        onFirst();
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
