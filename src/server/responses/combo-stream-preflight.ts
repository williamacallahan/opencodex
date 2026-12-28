import type { PrefixBodyReader } from "../../usage/outbound-prefix";
import {
  codexAccountModelRefusal,
  codexAccountModelRefusalPayload,
  envelopeErrorRecord,
  envelopeRecordCode,
  hasConflictingCodexModelRefusalEnvelopes,
  isMalformedResponseFormatRecord,
  isOpenRouterOpaque400EnvelopeRoot,
  isProviderModerationRefusal,
  isOpenRouterOpaque400Record,
  type CodexAccountModelRefusal,
} from "../../combos/failover";
import type { ResponsesTerminalStatus } from "../../bridge";
import { comboFailureDecision } from "../../combos";
import { cyberPolicyTerminalError, httpStatusFromTerminalError } from "../../lib/errors";
import { hasResponseMediaType } from "../../lib/http-response-semantics";
import type { RequestFailureStage } from "../../lib/request-failure-model";
import type { RequestLogContext } from "../request-log";
import { carryProviderResponseProvenance } from "../../providers/request-pacing";
import { httpCodexTurnStates, TURN_STATE_HEADER } from "../turn-state-handles";
import { carryResponseToolOwnership } from "./response-tool-ownership";
import { attachCredentialMask, carryCredentialMask, combineCredentialMasks, physicalCredentialMasks, type CredentialMask } from "../../lib/outbound-credential-registry";
import { createSseInspector, isNativePassthroughSseResponse } from "../relay";
import { carryTranslatedMessagesHttpObservation, translatedMessagesHttpEventObserver } from "../translated-messages-timing";
import { sseDataPayload } from "../sse-payload-rewrite";
import { MAX_CLIENT_SSE_FRAME_BYTES } from "../sse-frame-buffer";
import { REQUIRED_TOOL_CONTRACT_CODE } from "../../lib/errors";
import {
  attachComboFailureEvidence, hasProxySynthesizedTerminal, isPausedTurn, recordServerResponse, terminalDisplayCode,
} from "../../lib/client-error-body";
import { recordUpstreamProviderErrorDetail } from "../request-log-failure-detail";
import { requiredToolReasoningPrelude } from "./combo-required-tool-stream";
import { ProtocolPreOutputEof, isNonReplayableResponse } from "../../lib/upstream-retry";
import { CodexWsMetadata } from "./codex-ws-metadata";
import { codexWsFrameResponseIds, codexWsWrapperStatus, isCodexWsUpstreamResponse, readCodexWsResponseEvidence, markCodexWsPreOutputRefusal, type CodexWsPreOutputRefusalHold } from "./codex-ws-wire";
import { NATIVE_RESERVE_MODEL } from "../../codex/catalog/native-models";
import {
  PRE_OUTPUT_CONTROL_EVENTS, emptyComboLifecycle, isRecord, recordWithOnly, snapshotMetadataIsSafe,
  comboWsOpener, selectedComboWsEvidence, type ComboWsOpener,
} from "./combo-stream-evidence";

const COMBO_STREAM_PREFLIGHT_MAX_BYTES = MAX_CLIENT_SSE_FRAME_BYTES;
// Required-tool reasoning may delay delivery, but never for an unbounded/trickling prelude.
const COMBO_REQUIRED_TOOL_REASONING_HOLD_MS = 1_000;
const RESET_PREFLIGHT_HEARTBEAT_MS = 15_000;
// Keep retained object count proportional to the same byte budget used by the
// shared SSE framer. Tiny or empty upstream reads must not bypass the byte cap.
const COMBO_STREAM_PREFLIGHT_MAX_CHUNKS = Math.max(
  1,
  Math.ceil(COMBO_STREAM_PREFLIGHT_MAX_BYTES / 1024),
);

// The Codex WebSocket metadata channel (`codex-ws-metadata.ts`) writes these into the same SSE
// body, typically ahead of `response.created`. They are rebuilt field by field from quota and
// header metadata, so they are neither output nor a terminal. Committing on them made a native
// target that declined before any output (#8107) final for the whole combo. Every other unknown
// type still commits.
const CODEX_METADATA_CONTROL_EVENTS = new Set([
  "codex.rate_limits",
  "codex.response.metadata",
]);

const TERMINAL_EVENTS = new Set([
  "response.completed",
  "response.failed",
  "response.incomplete",
]);

// A failed terminal carrying one of these codes is a contract verdict, not a transient
// upstream failure: another target would spend a request the adapter already refused.
const NON_REPLAYABLE_FAILED_CODES = new Set(["required_tool_not_called"]);

const RETRYABLE_ZERO_OUTPUT_INCOMPLETE_REASONS = new Set([
  "adapter_eof",
  "missing_terminal_event",
  "upstream_stall_timeout",
]);

export function explicitErrorEventStatus(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const event = payload as Record<string, unknown>;
  const nested = event.error;
  const error = nested && typeof nested === "object" && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : event;
  return [
    event.status,
    event.status_code,
    event.http_status,
    error.status,
    error.status_code,
    error.http_status,
  ]
    .map(value => typeof value === "number" && Number.isInteger(value)
      ? value
      : typeof value === "string" && /^\d{3}$/.test(value.trim())
        ? Number(value)
        : undefined)
    .find(value => value !== undefined && value >= 400 && value <= 599);
}

function ambiguousSseFrame(frame: string): boolean {
  let event: string | undefined;
  let hasNonComment = false;
  for (const line of frame.split(/\r\n|\r|\n/)) {
    if (!line || line.startsWith(":")) continue;
    hasNonComment = true;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    if (field === "event") {
      const value = colon < 0 ? "" : line.slice(colon + 1);
      event = value.startsWith(" ") ? value.slice(1) : value;
    }
  }
  const data = sseDataPayload(frame);
  if (data === null || data === "") return hasNonComment;
  if (!event) return false;
  try {
    const payload: unknown = JSON.parse(data);
    return !payload || typeof payload !== "object" || Array.isArray(payload)
      || (payload as { type?: unknown }).type !== event;
  } catch {
    return true;
  }
}

function bareErrorStatus(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const event = payload as Record<string, unknown>;
  if (event.type !== "error") return undefined;
  const nested = event.error;
  const error = nested && typeof nested === "object" && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : event;
  const explicitStatus = explicitErrorEventStatus(payload);
  const rawCode = error.code ?? event.code;
  const code = typeof rawCode === "string"
    ? rawCode
    : typeof rawCode === "number" && Number.isFinite(rawCode)
      ? String(rawCode)
      : null;
  if (explicitStatus === undefined && code === "invalid_request_error") return 400;
  // A structured moderation verdict with no stated status is the request-level 400 the HTTP and
  // native readers judge it as, not an unknown code's 5xx.
  if (explicitStatus === undefined && isProviderModerationRefusal(400, JSON.stringify(event), undefined, true)) {
    return 400;
  }
  // Status is the record's own evidence; whether that record speaks for the envelope is the
  // decision's question, so a root hard stop still reports 400 instead of inventing a 5xx.
  if (explicitStatus === undefined && isOpenRouterOpaque400Record(envelopeErrorRecord(event))) {
    return 400;
  }
  // OpenRouter-style envelopes carry the HTTP status as a bare numeric `code` (e.g. `code: 400`)
  // with no separate status field. `httpStatusFromTerminalError` only understands symbolic codes,
  // so without this the opaque 400 stringifies to "400", reads as unknown, and falls back to 502 —
  // which cools the target on the generic 5xx path instead of taking the intended no-cool hop.
  if (explicitStatus === undefined
    && typeof rawCode === "number" && Number.isInteger(rawCode) && rawCode >= 400 && rawCode <= 599) {
    return rawCode;
  }
  return explicitStatus ?? httpStatusFromTerminalError({
    type: typeof error.type === "string" && error.type !== "error" ? error.type : undefined,
    code,
    message: typeof error.message === "string"
      ? error.message
      : typeof event.message === "string" ? event.message : undefined,
  });
}

/** Match the selected SSE error envelope before projection drops competing fields. */
function terminalModelRefusal(status: number, event: Record<string, unknown>): CodexAccountModelRefusal {
  if (hasConflictingCodexModelRefusalEnvelopes(status, event)) return "ambiguous";
  const outer = codexAccountModelRefusalPayload(status, event);
  if (outer === "ambiguous") return outer;
  const nested = event.response;
  if (event.type !== "error" && nested && typeof nested === "object" && !Array.isArray(nested)) {
    const nestedKind = codexAccountModelRefusalPayload(status, nested);
    if (nestedKind === "ambiguous") return nestedKind;
    const nestedError = (nested as Record<string, unknown>).error;
    if (nestedError && typeof nestedError === "object" && !Array.isArray(nestedError)) {
      return nestedKind;
    }
  }
  if (event.type === "error" && !Object.hasOwn(event, "error") && typeof event.message === "string") {
    return codexAccountModelRefusal(status, event.message, { allowNestedResponse: false });
  }
  return outer;
}

function bareErrorIsRetryable(payload: unknown): boolean {
  const status = bareErrorStatus(payload);
  if (status === undefined || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  const event = payload as Record<string, unknown>;
  // The record selection, the opaque verdict and the code conflict rule are shared with the HTTP
  // consumer; only the carrier (one parsed frame here, one body there) differs.
  const record = envelopeErrorRecord(event);
  const error = record ?? event;
  const rootCode = envelopeRecordCode(event);
  const recordCode = envelopeRecordCode(record);
  const message = typeof error.message === "string"
    ? error.message
    : typeof event.message === "string" ? event.message : "";
  const rawRecord = {
    ...(error as Record<string, unknown>),
    ...(typeof event.detail === "string" ? { detail: event.detail } : {}),
  };
  const malformedResponseFormat = status === 400 ? isMalformedResponseFormatRecord(rawRecord, message) : undefined;
  const openRouterOpaque400 = status === 400 ? isOpenRouterOpaque400EnvelopeRoot(event) : undefined;
  // The parsed event is the whole terminal record, so its moderation verdict is not cut short.
  const providerModerationRefusal = status === 400 || status === 422
    ? isProviderModerationRefusal(status, JSON.stringify(event), undefined, true) : undefined;
  // A conflicting root and record code hop only when each would hop on its own, so a root hard
  // stop is never hidden behind a retryable record code (and a retryable pair keeps dev's hop).
  return comboFailureDecision(status, message, {
    code: recordCode ?? rootCode, rootCode, cyberPolicy: cyberPolicyTerminalError(event) !== undefined,
    codexModelRefusal: terminalModelRefusal(status, event),
    malformedResponseFormat, openRouterOpaque400, providerModerationRefusal,
  }) === "hop";
}

/**
 * Only text and reasoning items, which the required-tool guard holds back until it decides. Both the
 * snapshot's and the event's own `output` are read; an absent or empty one contributes nothing.
 */
function heldOnlyOutput(...outputs: unknown[]): boolean {
  const items = outputs.flatMap(output => Array.isArray(output) ? output : []);
  if (outputs.some(output => output !== undefined && !Array.isArray(output))) return false;
  return items.length > 0 && items.every(item => item !== null && typeof item === "object"
    && !Array.isArray(item) && ["message", "reasoning"].includes((item as { type?: unknown }).type as string));
}

function retryableZeroOutputTerminal(payload: unknown, context?: object): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const event = payload as {
    type?: unknown;
    status?: unknown;
    end_turn?: unknown;
    incomplete_details?: { reason?: unknown; retryable?: unknown };
    output?: unknown;
    error?: { code?: unknown; retryable?: unknown };
    response?: {
      status?: unknown;
      end_turn?: unknown;
      incomplete_details?: { reason?: unknown; retryable?: unknown };
      output?: unknown;
      error?: { code?: unknown; retryable?: unknown };
    };
  };
  if (bareErrorIsRetryable(event)) return true;
  const target = (event.response && typeof event.response === "object" && !Array.isArray(event.response))
    ? event.response as Record<string, unknown>
    : event as Record<string, unknown>;
  const emptyOutput = (!Array.isArray(event.output) || event.output.length === 0)
    && (!Array.isArray(target.output) || target.output.length === 0);

  if (event.type === "response.failed" || event.status === "failed") {
    const error = (event.response as { error?: { code?: unknown; retryable?: unknown } } | undefined)?.error
      ?? event.error;
    const code = error?.code;
    // The required-tool guard synthesizes this terminal over output it held back from the client,
    // so held text and reasoning are not evidence of anything sent; it keeps the retryability it
    // carries. Any other output item (a tool call, an action) still commits it.
    if (code === REQUIRED_TOOL_CONTRACT_CODE) {
      return error?.retryable !== false && (emptyOutput || heldOnlyOutput(target.output, event.output));
    }
    if (!emptyOutput) return false;
    return !(typeof code === "string" && NON_REPLAYABLE_FAILED_CODES.has(code));
  }
  const isIncomplete = event.type === "response.incomplete" || event.status === "incomplete";
  if (!isIncomplete) return false;
  if (!emptyOutput) return false;
  const details = (target.incomplete_details && typeof target.incomplete_details === "object" && !Array.isArray(target.incomplete_details))
    ? target.incomplete_details as { reason?: unknown; retryable?: unknown }
    : undefined;
  const reason = details?.reason;
  if (reason === undefined) return true;
  if (reason === "max_output_tokens") {
    // Same evidence the run-turn classifier requires before it treats an output limit as a
    // replayable zero-output terminal: an explicitly unfinished turn or an explicitly
    // non-retryable limit is an answer, not a target failure. A normalized Anthropic
    // `pause_turn` also reads as max_output_tokens on the wire, so the request-scoped marker
    // keeps a paused turn the client must continue from hopping to another provider.
    if (isPausedTurn(context)) return false;
    const endTurn = target.end_turn ?? event.end_turn;
    if (endTurn === false) return false;
    if (details?.retryable === false) return false;
    return true;
  }
  return typeof reason === "string" && RETRYABLE_ZERO_OUTPUT_INCOMPLETE_REASONS.has(reason);
}

/**
 * Decide when replaying the request on another combo target would risk duplicating
 * client-visible output or a tool-side effect. Unknown event types commit the child
 * conservatively; only the small Responses lifecycle preamble and Codex metadata control frames
 * remain replayable.
 */
export function comboStreamPayloadCommitsOutput(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return true;
  const type = (payload as { type?: unknown }).type;
  if (typeof type !== "string") return true;
  if (PRE_OUTPUT_CONTROL_EVENTS.has(type)) return !emptyComboLifecycle(payload as Record<string, unknown>);
  if (type === "response.output_text.delta") {
    const delta = (payload as { delta?: unknown }).delta;
    if (delta === undefined || (typeof delta === "string" && delta.length === 0)) return false;
  }
  return !PRE_OUTPUT_CONTROL_EVENTS.has(type) && !CODEX_METADATA_CONTROL_EVENTS.has(type)
    && !TERMINAL_EVENTS.has(type);
}

/**
 * How far this SSE body got, in the vocabulary of src/lib/request-failure-model.ts.
 *
 * The preflight cannot separate `semantic-output` from `side-effect`: it classifies any event
 * that is not a lifecycle control frame as committing, without reading item types. Both stages
 * refuse a resend, so the distinction would change no decision -- it is named here so a later
 * reader does not mistake the collapse for an omission.
 *
 * A terminal that settled carrying no output is `protocol-prelude`, not `terminal`. That is
 * the failure model's own rule: `terminal` means the answer was delivered, and an empty
 * completion delivered none.
 *
 * Only the two nothing-observed stages actually reach a read error today: the loop below hands
 * the body back as `accepted` the moment output commits or a terminal arrives, so a stream
 * that committed anything never reports a stage at all. The committed branches stay because
 * this has to be total for any other caller, and because a later change to that loop must not
 * be able to promote a committed stream into a replaceable one by omission.
 */
function observedResponsesStage(state: {
  readonly outputCommitted: boolean;
  readonly terminalStatus: ResponsesTerminalStatus | undefined;
  readonly responseCreated: boolean;
}): RequestFailureStage {
  if (state.outputCommitted) return "semantic-output";
  if (state.terminalStatus === "completed") return "terminal";
  if (state.responseCreated || state.terminalStatus !== undefined) return "protocol-prelude";
  return "headers-only";
}

export function isReserveQuotaCode(code: unknown): boolean {
  return code === "usage_limit_reached" || code === "usage_not_included" || code === "rate_limit_exceeded"
    || code === "rate_limit_error" || code === "insufficient_quota";
}

/** Only a refusal for the response whose empty prelude we held can undo first placement. */
export function reserveQuotaPrelude() {
  let responseId: string | undefined;
  return (frame: unknown, metadata = false): "hold" | 402 | 429 | undefined => {
    if (!isRecord(frame) || frame.stream_id !== undefined
      || (frame.sequence_number !== undefined && !(typeof frame.sequence_number === "number"
        && Number.isSafeInteger(frame.sequence_number) && frame.sequence_number >= 0))) return undefined;
    const ids = codexWsFrameResponseIds(frame);
    if (metadata) {
      // A control frame has no turn of its own. It cannot establish correlation or hide a foreign id or output.
      if (!ids || ids.some(id => id !== responseId) || frame.response !== undefined || frame.replayUnsafe === true) return undefined;
      const fields = frame.type === "codex.rate_limits" ? ["plan_type", "limit_name", "metered_limit_name", "credits", "rate_limits"] : ["headers"];
      return recordWithOnly(frame, ["type", "sequence_number", "response_id", ...fields]) ? "hold" : undefined;
    }
    if (ids?.length !== 1 || !ids[0]?.trim() || (responseId !== undefined && ids[0] !== responseId)) return undefined;
    const snapshot = isRecord(frame.response) ? frame.response : undefined;
    if (isRecord(snapshot?.usage) && ((snapshot.usage.output_tokens ?? 0) !== 0 || (isRecord(snapshot.usage.output_tokens_details)
      && (snapshot.usage.output_tokens_details.reasoning_tokens ?? 0) !== 0))) return undefined;
    if (typeof frame.type === "string" && PRE_OUTPUT_CONTROL_EVENTS.has(frame.type)) {
      if (!snapshot || comboStreamPayloadCommitsOutput(frame)) return undefined;
      responseId = ids[0];
      return "hold";
    }
    if (!responseId) return undefined;
    const wrapped = frame.type === "error";
    if (!wrapped && frame.type !== "response.failed") return undefined;
    if (!recordWithOnly(frame, wrapped ? ["type", "response_id", "sequence_number", "status", "status_code", "error"]
      : ["type", "response_id", "sequence_number", "response"])) return undefined;
    if (!wrapped && (!isRecord(snapshot) || snapshot.status !== "failed" || !Array.isArray(snapshot.output)
      || snapshot.output.length || snapshot.incomplete_details != null || snapshot.last_error != null
      || (snapshot.background != null && snapshot.background !== false) || (snapshot.replayUnsafe !== undefined && snapshot.replayUnsafe !== false)
      || !snapshotMetadataIsSafe(snapshot))) return undefined;
    const error = wrapped ? frame.error : snapshot?.error;
    if (!recordWithOnly(error, ["type", "code", "message", "param"]) || (error.message != null && typeof error.message !== "string")) return undefined;
    const code = error.code ?? error.type;
    if (error.type != null && error.type !== code && error.type !== "rate_limit_error" && error.type !== "insufficient_quota") return undefined;
    if (!isReserveQuotaCode(code)) return undefined;
    if (wrapped && (Object.hasOwn(frame, "status") || Object.hasOwn(frame, "status_code"))) {
      const status = codexWsWrapperStatus(frame);
      return status === 402 || status === 429 ? status : undefined;
    }
    return code === "usage_not_included" ? 402 : 429;
  };
}

interface ReplayPrefix {
  child: PrefixBodyReader;
  client: PrefixBodyReader;
  terminalIndex?: number;
}

function replayBufferedResponse(
  response: Response,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  buffered: Uint8Array[],
  pendingRead?: ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>,
  prefix?: ReplayPrefix,
): Response {
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let consumed = false;
      prefix?.client.begin();
      try {
        let chunk: Uint8Array, terminal: boolean;
        if (index < buffered.length) {
          terminal = index === prefix?.terminalIndex;
          chunk = buffered[index++]!;
        } else {
          const next = await (pendingRead ?? reader.read());
          pendingRead = undefined;
          if (next.done) { prefix?.client.finish(false); controller.close(); return; }
          chunk = next.value;
          terminal = prefix?.child.completed === true;
        }
        controller.enqueue(chunk);
        if (prefix) {
          consumed = chunk.byteLength > 0 && controller.desiredSize === 0;
          if (terminal) prefix.client.finish(consumed);
        }
      } catch (error) {
        prefix?.client.finish(false);
        try { controller.error(error); } catch { /* consumer already closed */ }
      } finally { prefix?.client.end(consumed); }
    },
    cancel(reason) {
      prefix?.client.finish(false);
      reader.cancel(reason).catch(() => undefined);
    },
  }, prefix ? { highWaterMark: 0 } : undefined);
  const replay = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  carryTranslatedMessagesHttpObservation(response, replay);
  return carryProviderResponseProvenance(response, carryResponseToolOwnership(response, replay));
}

function failedTerminalResponse(
  response: Response,
  terminalPayload: Record<string, unknown>,
  logCtx: RequestLogContext,
): Response {
  const nested = terminalPayload.response;
  const terminalResponse = nested && typeof nested === "object" && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : terminalPayload;
  const nestedError = (nested as Record<string, unknown> | undefined)?.error;
  const topLevelError = terminalPayload.error;
  const error = nestedError && typeof nestedError === "object" && !Array.isArray(nestedError)
    ? nestedError as Record<string, unknown>
    : topLevelError && typeof topLevelError === "object" && !Array.isArray(topLevelError)
      ? topLevelError as Record<string, unknown>
    : isOpenRouterOpaque400Record(terminalPayload)
      ? {
        message: terminalPayload.message,
        code: terminalPayload.code,
        metadata: terminalPayload.metadata,
      }
    : {
      // A caller-validated flat error can carry its identity beside type:error.
      // Retain it when that caller established a 400, rather than discarding the
      // rejection code before the single-shot opaque-state recovery sees it.
      type: terminalPayload.type === "error" && logCtx.terminalHttpStatus === 400
        ? "invalid_request_error" : "upstream_error",
      code: terminalPayload.type === "error" && logCtx.terminalHttpStatus === 400
        ? (typeof terminalPayload.code === "string"
            ? terminalPayload.code
            : typeof terminalPayload.code === "number" && Number.isFinite(terminalPayload.code)
              ? String(terminalPayload.code)
              : null)
        : ((terminalPayload.type === "response.incomplete" || terminalPayload.status === "incomplete")
          && (terminalResponse.incomplete_details as { reason?: unknown } | undefined)?.reason === "max_output_tokens"
            ? "zero_output_token_limit" : "upstream_server_error"),
      message: typeof terminalPayload.message === "string"
        ? terminalPayload.message
        : ((terminalPayload.type === "response.incomplete" || terminalPayload.status === "incomplete")
          && (terminalResponse.incomplete_details as { reason?: unknown } | undefined)?.reason === "max_output_tokens"
            ? "Provider reached its output token limit before producing output"
            : logCtx.upstreamError ?? "Provider stream failed before producing output"),
    };
  const headers = new Headers(response.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  headers.delete("content-encoding");
  const usage = terminalResponse.usage;
  const rootCode =
    typeof terminalPayload.code === "string" || typeof terminalPayload.code === "number"
      ? terminalPayload.code
      : undefined;
  const failed = new Response(JSON.stringify({
    ...(rootCode !== undefined ? { code: rootCode } : {}),
    error,
    ...(typeof terminalPayload.detail === "string" ? { detail: terminalPayload.detail } : {}),
    // The combo classifier needs only the error and optional usage. Do not carry
    // response ids, provider metadata, or future terminal fields into the client
    // error envelope merely because they shared the terminal snapshot.
    response: {
      ...(rootCode !== undefined ? { code: rootCode } : {}),
      error,
      ...(usage && typeof usage === "object" && !Array.isArray(usage) ? { usage } : {}),
    },
  }), {
    // A structured moderation verdict on any carrier (`error` or `response.failed`) is the
    // request-level 400 the HTTP and native readers judge it as. The verdict already vetoes any
    // stated status other than 400/422, so this only replaces a status the log tap inferred (the
    // synthetic 502 for an unrecognized code).
    status: (logCtx.terminalHttpStatus !== 400 && logCtx.terminalHttpStatus !== 422
      && isProviderModerationRefusal(400, JSON.stringify(terminalPayload), undefined, true))
      ? 400
      : terminalPayload.type === "error"
        ? bareErrorStatus(terminalPayload) ?? logCtx.terminalHttpStatus ?? 502
        : logCtx.terminalHttpStatus ?? 502,
    headers,
  });
  const source = error === nestedError || error === topLevelError ? error : terminalPayload;
  return recordServerResponse(failed, terminalDisplayCode(logCtx, typeof source.code === "string" ? source.code : undefined),
    typeof source.type === "string" ? source.type : undefined, "stream");
}

export function preflightReserveFirstResponse(
  response: Response,
  sameContext: boolean,
  hold: CodexWsPreOutputRefusalHold | undefined,
  logCtx: RequestLogContext,
  signal: AbortSignal,
  stream: boolean,
): Promise<ComboStreamPreflightResult> | undefined {
  if (sameContext && hold?.reserveFirstPlacement
    && Date.now() < hold.until && !isCodexWsUpstreamResponse(response)
    && !isNonReplayableResponse(response)) {
    return preflightComboStreamResponse(response, { model: logCtx.model, provider: logCtx.provider },
      undefined, { reserveQuotaHold: hold, replayReadErrors: true, signal, allowMissingContentType: stream });
  }
  return undefined;
}

export type ComboStreamPreflightResult =
  | { kind: "accepted"; response: Response; skipped?: true }
  | { kind: "hard-stop"; response: Response; status: number }
  | { kind: "failed"; response: Response; terminalStatus?: "failed" | "incomplete"; codexModelRefusal?: CodexAccountModelRefusal;
    /** A validated provider terminal or refusal frame ended it, not a provisional bare error at EOF or a proxy-written tail. */
    providerTerminal?: boolean }
  /**
   * The body errored mid-stream and `replayReadErrors` asked for the prefix back rather than
   * a rethrow. `stage` is how far the inspection actually got; whether that permits a
   * replacement is the resend gate's decision, not this function's. Callers that only act on
   * a projected terminal can treat this exactly as `accepted`, which is what it was before
   * the stage became observable.
   */
  | { kind: "read-error"; response: Response; error: unknown; stage: RequestFailureStage }
  /** A clean EOF after control frames, retained for an explicitly opted-in recovery owner. */
  | { kind: "pre-output-eof"; response: Response; error: ProtocolPreOutputEof; stage: RequestFailureStage };

/**
 * Buffer a Responses SSE only until the request becomes unsafe to replay or reaches a
 * terminal. Combo failover and native post-header reset recovery share this protocol
 * boundary, because they are asking the same question about the same bytes. This owns exactly
 * one body reader. The aggregate buffer is capped by bytes and retained chunks; hitting either
 * cap commits the current target instead of growing memory or guessing that replay is safe.
 */
export async function preflightComboStreamResponse(
  response: Response,
  logCtx: RequestLogContext,
  retryableTerminal?: (payload: unknown) => boolean,
  options?: {
    allowMissingContentType?: boolean;
    replayReadErrors?: boolean;
    replayCleanEof?: boolean;
    requiredToolPrelude?: boolean;
    reserveQuotaHold?: CodexWsPreOutputRefusalHold;
    signal?: AbortSignal;
    onUpstreamActivity?: () => void;
    read?: (reader: ReadableStreamDefaultReader<Uint8Array>) => ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>;
  },
): Promise<ComboStreamPreflightResult> {
  const retryableTerminalFor = retryableTerminal ?? ((payload: unknown) => retryableZeroOutputTerminal(payload, logCtx));
  const contentType = response.headers.get("content-type");
  const isEventStream = hasResponseMediaType(response.headers, "text/event-stream")
    || (!contentType && options?.allowMissingContentType === true);
  if (!response.ok || !response.body || !isEventStream) {
    return { kind: "accepted", response, skipped: true };
  }

  // The child reader now serves preflight, not the HTTP client. Keep its accepted terminal's
  // position across slice()/replay without decoding the bytes again or opening a second reader.
  const delivery = isNativePassthroughSseResponse(response) ? logCtx.outboundPrefixDelivery : undefined;
  const prefix: ReplayPrefix | undefined = delivery?.reader ? { child: delivery.reader, client: delivery.takeReader() } : undefined;
  const reader = response.body.getReader();
  const cancelRead = () => { reader.cancel(options?.signal?.reason).catch(() => undefined); };
  if (options?.signal?.aborted) cancelRead();
  else options?.signal?.addEventListener("abort", cancelRead, { once: true });
  const buffered: Uint8Array[] = [];
  const replay = (chunks: Uint8Array[], pending?: ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>) =>
    replayBufferedResponse(response, reader, chunks, pending, prefix);
  let bufferedBytes = 0;
  let outputCommitted = false;
  const nativeEvidence = selectedComboWsEvidence(logCtx);
  let semanticCommit: ComboWsOpener | undefined;
  let responseCreated = false;
  let reserveAccepted = false;
  let terminalStatus: ResponsesTerminalStatus | undefined;
  let retryableTerminalPayload: Record<string, unknown> | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let holdDeadline: Promise<"hold-expired"> | undefined;
  const reserveQuota = options?.reserveQuotaHold && reserveQuotaPrelude();
  let quotaMetadata: CodexWsMetadata | undefined;
  let quotaFrame = "";
  let quotaStatus: 402 | 429 | undefined;
  if (options?.reserveQuotaHold) {
    const wait = Math.min(options.reserveQuotaHold.maxMs, options.reserveQuotaHold.until - Date.now());
    holdDeadline = new Promise(resolve => { holdTimer = setTimeout(() => resolve("hold-expired"), Math.max(0, wait)); });
  }
  const observeUpstreamEvent = translatedMessagesHttpEventObserver(response);
  const inspector = createSseInspector({
    logCtx,
    onFrame: frame => {
      if (reserveQuota) quotaFrame = frame;
      if (semanticCommit !== undefined && ambiguousSseFrame(frame)) semanticCommit = undefined;
      if (terminalStatus === undefined && !outputCommitted
        && !retryableTerminalPayload
        && ambiguousSseFrame(frame)) {
        outputCommitted = true;
        retryableTerminalPayload = undefined;
        quotaStatus = undefined;
      }
    },
    // A payload the inspector could not parse still reached this proxy, and it may be output.
    // Committing on it is what keeps an unreadable frame from reading as an empty prelude.
    onOpaquePayload: () => {
      outputCommitted = true;
      semanticCommit = undefined;
      retryableTerminalPayload = undefined;
      quotaStatus = undefined;
    },
    onParsedPayload: (payload, eventName) => {
      try {
        observeUpstreamEvent?.(payload, eventName);
        if (terminalStatus !== undefined || outputCommitted) return;
      if (retryableTerminalPayload && retryableTerminalPayload.type !== "error") return;
      if (!reserveQuota && retryableTerminalPayload?.type === "error") {
        // Only a genuine terminal supersedes a provisional bare `error`; trailing deltas or
        // non-terminal events after a bare `error` keep the provisional retry verdict intact.
        if (!isRecord(payload) || typeof payload.type !== "string" || !TERMINAL_EVENTS.has(payload.type)) return;
        if (payload.type === "response.completed") {
          retryableTerminalPayload = undefined;
          quotaStatus = undefined;
          return;
        }
        const terminalRetryable = retryableTerminalFor(payload);
        if (terminalRetryable) {
          retryableTerminalPayload = payload;
        } else {
          retryableTerminalPayload = undefined;
          quotaStatus = undefined;
        }
        return;
      }
      if (reserveQuota) {
        let controlFrame = false;
        if (isRecord(payload) && typeof payload.type === "string" && CODEX_METADATA_CONTROL_EVENTS.has(payload.type)) {
          quotaMetadata ??= new CodexWsMetadata();
          try { controlFrame = quotaMetadata.consume(payload, Buffer.byteLength(quotaFrame)) !== null; }
          catch {
            outputCommitted = true;
            retryableTerminalPayload = undefined;
            quotaStatus = undefined;
            return;
          } // Outside the native metadata limits: relay the original SSE.
        }
        quotaFrame = "";
        const verdict = reserveQuota(payload, controlFrame);
        if (verdict === undefined) {
          outputCommitted = true;
          retryableTerminalPayload = undefined;
          quotaStatus = undefined;
        } else if (verdict !== "hold" && isRecord(payload)) {
          quotaStatus = verdict;
          retryableTerminalPayload = payload;
        }
        return;
      }
      if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
        const type = (payload as { type?: unknown }).type;
        if (type === "response.created") responseCreated = true;
        if (logCtx.wireModel === NATIVE_RESERVE_MODEL && (responseCreated || type === "response.in_progress")) reserveAccepted = true;
      }
      const toolContractFailure = options?.requiredToolPrelude && payload !== null && typeof payload === "object"
        && (payload as { type?: unknown }).type === "response.failed"
        && (payload as { response?: { error?: { code?: unknown } } }).response?.error?.code === REQUIRED_TOOL_CONTRACT_CODE;
      // A started Reserve turn cannot be replayed. The held required-tool guard alone can prove
      // that a missing call had no visible output or tool effects and is safe to try elsewhere.
      const retryable = (!reserveAccepted || toolContractFailure) && retryableTerminalFor(payload);
      const matchedBareError = retryable && payload !== null && typeof payload === "object"
        && !Array.isArray(payload) && (payload as { type?: unknown }).type === "error";
      // A zero-output bare error is provisional terminal evidence until a genuine terminal
      // or committed output supersedes it. Explicit client errors stay committed.
      const heldReasoning = options?.requiredToolPrelude && requiredToolReasoningPrelude(payload);
      if (heldReasoning) holdDeadline ??= new Promise(resolve => {
        holdTimer = setTimeout(() => resolve("hold-expired"), COMBO_REQUIRED_TOOL_REASONING_HOLD_MS);
      });
      if (comboStreamPayloadCommitsOutput(payload) && !matchedBareError && !heldReasoning) {
        outputCommitted = true;
        retryableTerminalPayload = undefined;
        quotaStatus = undefined;
        if (nativeEvidence) semanticCommit = comboWsOpener(payload);
      }
      if (options?.requiredToolPrelude && payload && typeof payload === "object") {
        const event = payload as { type?: unknown; response?: { output?: unknown; error?: { code?: unknown; retryable?: unknown } } };
        const output = event.response?.output;
        const contractFailure = event.type === "response.failed" && event.response?.error?.code === REQUIRED_TOOL_CONTRACT_CODE
          && event.response.error.retryable !== false && Array.isArray(output) && output.every(item =>
            item !== null && typeof item === "object" && !Array.isArray(item)
            && ["message", "reasoning"].includes((item as { type: string }).type));
        // Other lifecycle/terminal snapshots can hide effects too. Only our checked contract
        // failure may discard a terminal-only text snapshot that was held in its entirety.
        if (output !== undefined && (!Array.isArray(output) || output.length > 0) && !contractFailure) {
          outputCommitted = true;
          retryableTerminalPayload = undefined;
          quotaStatus = undefined;
        }
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
      const payloadType = (payload as { type?: unknown }).type;
      if (retryable) {
        retryableTerminalPayload = payload as Record<string, unknown>;
      } else if (payloadType === "response.failed" || payloadType === "response.incomplete" || payloadType === "response.completed") {
        // A genuine terminal that does not permit retry supersedes an earlier bare error diagnostic.
        retryableTerminalPayload = undefined;
        quotaStatus = undefined;
      }
      } catch {
        // The generic inspector swallows observer errors. Replay requires a successful proof
        // of no effects, so a failed classification keeps this attempt and its original bytes.
        outputCommitted = true;
        semanticCommit = undefined;
        retryableTerminalPayload = undefined;
        quotaStatus = undefined;
      }
    },
    onTerminal: status => {
      terminalStatus = status;
      if (status === "completed") {
        retryableTerminalPayload = undefined;
        quotaStatus = undefined;
      }
    },
  });

  try {
    for (;;) {
      options?.signal?.throwIfAborted();
      let next: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;
      try {
        const pendingRead: ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> =
          options?.read ? options.read(reader) : reader.read();
        const observed = await (holdDeadline ? Promise.race([pendingRead, holdDeadline]) : pendingRead);
        options?.signal?.throwIfAborted();
        if (observed === "hold-expired") {
          // Expiry commits this child. Hand the in-flight read to the relay so its
          // eventual chunk/error is delivered exactly once, never lost to the race.
          return { kind: "accepted", response: replay(buffered, pendingRead) };
        }
        next = observed;
      } catch (error) {
        if (!options?.replayReadErrors) {
          // A bounded read can reject while the underlying read is still pending.
          if (options?.read) void reader.cancel(error).catch(() => undefined);
          throw error;
        }
        // A rejected read can leave an output, terminal or opaque frame buffered
        // in the inspector. Flush it before deciding whether recovery is safe.
        inspector.finish();
        // The native relay still owns post-header transport failures. Preserve
        // the bounded prefix and the errored reader; cancelling it here would
        // erase the failure before either client relay or inspection sees it.
        const replayedResponse = replay(buffered);
        if (outputCommitted || terminalStatus !== undefined || retryableTerminalPayload) {
          return { kind: "accepted", response: replayedResponse };
        }
        const stage = observedResponsesStage({ outputCommitted, terminalStatus, responseCreated });
        return { kind: "read-error", response: replayedResponse, error, stage };
      }
      if (next.done) {
        inspector.finish();
        if (options?.replayCleanEof && !outputCommitted && terminalStatus === undefined && !retryableTerminalPayload) {
          return {
            kind: "pre-output-eof",
            response: replay(buffered),
            error: new ProtocolPreOutputEof(),
            stage: observedResponsesStage({ outputCommitted, terminalStatus, responseCreated }),
          };
        }
      } else {
        if (prefix?.child.completed === true && prefix.terminalIndex === undefined) prefix.terminalIndex = buffered.length;
        if (next.value.byteLength > 0) options?.onUpstreamActivity?.();
        if (bufferedBytes + next.value.byteLength > COMBO_STREAM_PREFLIGHT_MAX_BYTES) {
          // Keep the cap about memory the preflight allocates. The upstream chunk already exists;
          // copying it before committing would transiently exceed the boundary for no
          // replay benefit. Preserve it unsliced behind the already-bounded prefix.
          return {
            kind: "accepted",
            response: replay([...buffered, next.value]),
          };
        }
        const retained = next.value.slice();
        buffered.push(retained);
        bufferedBytes += retained.byteLength;
        inspector.feed(retained);
      }

      // A genuine terminal (or reserve quota hold) fails immediately once observed. A bare
      // `error` event stays provisional until EOF or preflight buffer cap so a trailing
      // `response.completed` or `response.failed` supersedes it.
      const bareErrorSettled = retryableTerminalPayload?.type === "error"
        && (next.done || bufferedBytes >= COMBO_STREAM_PREFLIGHT_MAX_BYTES || buffered.length >= COMBO_STREAM_PREFLIGHT_MAX_CHUNKS);
      if ((terminalStatus === "failed" || terminalStatus === "incomplete"
        || quotaStatus !== undefined || bareErrorSettled)
        && !outputCommitted && retryableTerminalPayload) {
        const hardStatus = readCodexWsResponseEvidence(response)?.hardStopStatus;
        if (hardStatus !== undefined) {
          logCtx.terminalHttpStatus = hardStatus;
          return { kind: "hard-stop", status: hardStatus, response: replay(buffered) };
        }
        const canceled = reader.cancel("retrying zero-output combo stream terminal").catch(() => undefined);
        if (!options?.read) await canceled;
        if (quotaStatus !== undefined) logCtx.terminalHttpStatus = quotaStatus;
        const failed = failedTerminalResponse(response, retryableTerminalPayload, logCtx);
        const rawUpstreamRecord = isRecord(retryableTerminalPayload.response)
          ? retryableTerminalPayload.response
          : retryableTerminalPayload;
        recordUpstreamProviderErrorDetail(logCtx, failed.status, rawUpstreamRecord, response);
        if (quotaStatus !== undefined) markCodexWsPreOutputRefusal(failed, () => replay(buffered));
        // The rebuilt envelope keeps only the record. When either the whole frame or that slim
        // envelope reads as a moderation verdict, the combo loop must judge the whole frame: a
        // verdict needs the evidence the envelope dropped (a root code, an innererror), and a veto
        // the envelope dropped (a root verdict, a nested hard code) must not turn into a hop.
        if (failed.status === 400 || failed.status === 422) {
          const whole = JSON.stringify(retryableTerminalPayload);
          if (isProviderModerationRefusal(failed.status, whole, undefined, true)
            || isProviderModerationRefusal(failed.status, await failed.clone().text(), undefined, true)) {
            attachComboFailureEvidence(failed, whole);
          }
        }
        return {
          kind: "failed",
          response: failed,
          terminalStatus: terminalStatus === "incomplete" ? "incomplete" : "failed",
          providerTerminal: (terminalStatus === "failed" || terminalStatus === "incomplete" || quotaStatus !== undefined)
            && !hasProxySynthesizedTerminal(logCtx),
          ...(failed.status === 400
            ? { codexModelRefusal: terminalModelRefusal(failed.status, retryableTerminalPayload) } : {}),
        };
      }
      if (next.done || terminalStatus !== undefined || outputCommitted
        || bufferedBytes >= COMBO_STREAM_PREFLIGHT_MAX_BYTES
        || buffered.length >= COMBO_STREAM_PREFLIGHT_MAX_CHUNKS) {
        const replayedResponse = replay(buffered);
        if (semanticCommit !== undefined) nativeEvidence?.commit(semanticCommit);
        return { kind: "accepted", response: replayedResponse };
      }
    }
  } finally {
    if (holdTimer !== undefined) clearTimeout(holdTimer);
    options?.signal?.removeEventListener("abort", cancelRead);
    inspector.dispose();
  }
}

/** Produce a replacement body for a mid-stream failure at `stage`, or null to keep the error. */
export type ProtocolSafeResetRecovery = (
  error: unknown,
  stage: RequestFailureStage,
  signal: AbortSignal,
  /** Whether the selection can still publish this candidate; it narrows once a head is committed. */
  accepts: (candidate: Response) => boolean,
) => Promise<Response | null>;

/**
 * The headers a committed head promises about the body that follows it.
 *
 * A replacement never sends its own head: the client already has the original one, so only what
 * the client reads to interpret the swapped body can matter here. Comparing the whole header set
 * refused every real recovery, because origins vary `date`, `x-request-id`, `cf-ray`,
 * `server-timing`, the quota headers and `content-length` per attempt; those describe the
 * attempt that answered, not the response identity, and the client already holds the original's
 * values. Hop-by-hop headers are listed for the same reason: the connection is the proxy's.
 *
 * What is left is the identity a mismatched body would corrupt:
 * - `openai-model` is the model the origin actually served. A body produced by a different
 *   served model behind a head that advertised the first one mislabels the turn for the client's
 *   follow-ups and for usage attribution.
 * - `x-codex-turn-state` is this proxy's own handle, bound at issuance to the caller, provider
 *   and outbound account and redeemed back to the upstream turn token only at the physical send
 *   of a matching request (`src/server/turn-state-handles.ts`). Publishing a replacement body
 *   under the original handle would redeem the client's next turn against a different turn state
 *   than the one that produced the body, which is exactly the conversation corruption the handle
 *   exists to prevent.
 *
 * Everything else is ignored on purpose: `date`, `x-request-id`, `request-id`, `cf-ray`,
 * `server-timing`, `x-ratelimit-*`, `openai-processing-ms`, `content-length`,
 * `transfer-encoding`, `connection` and `keep-alive`, plus any provider header the client
 * never interprets.
 */
const responseTurnState = (response: Response): string =>
  httpCodexTurnStates.get(response)?.advisoryToken ?? response.headers.get(TURN_STATE_HEADER) ?? "";

const headerMediaType = (headers: Headers): string =>
  headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

/**
 * Whether a replacement body may be published behind an already committed head on the clean
 * pre-output EOF path. A deferred body cannot change the head, so it must at least agree on the
 * identity subset above.
 */
export function sameDeferredResponseIdentity(original: Response, replacement: Response): boolean {
  if (original.status !== replacement.status || original.statusText !== replacement.statusText) return false;
  if (headerMediaType(original.headers) !== headerMediaType(replacement.headers)) return false;
  return (original.headers.get("openai-model") ?? "") === (replacement.headers.get("openai-model") ?? "")
    && responseTurnState(original) === responseTurnState(replacement);
}

export interface DeferredResetRecoveryOptions {
  allowMissingContentType?: boolean;
  heartbeatIntervalMs?: number;
  /**
   * `periodic` comments a waiting client once per heartbeat. `upstream-activity` comments only when
   * the upstream reads non-empty bytes or a replacement head lands behind a committed head, for a
   * consumer whose silence clock sees only delivered bytes; its owner still bounds real silence.
   */
  keepalive?: "periodic" | "upstream-activity" | "none";
}

/** Which physical attempt produced the head a reset selection published. */
export type ResetSelectionOwner = "original" | "replacement";

export interface ResetSelectionOptions extends DeferredResetRecoveryOptions {
  /** Upper bound on the pre-head wait. The wait never exceeds one heartbeat interval either. */
  maxSelectionMs?: number;
  /**
   * Upper bound on how long the original's own inspection may hold the head. When it expires
   * before the original settles, the original head is committed and inspection continues behind
   * it. A replacement requested after the original failed inside this window is still bounded by
   * `maxSelectionMs`, because no healthy source is waiting behind that head.
   */
  inspectionWindowMs?: number;
  /** Ends the selection, the committed hold and an in-flight replacement without awaiting cleanup. */
  signal?: AbortSignal;
  /** Called once, synchronously, before the caller receives the published response. */
  onCommit?: (published: Response, owner: ResetSelectionOwner) => void;
  /** The replacement decision is final, even if the original head was committed earlier. */
  onSelectionSettled?: () => void;
}

const positiveMs = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;

// A fresh chunk per enqueue: a consumer may transfer the buffer it receives.
const resetPreflightKeepalive = (): Uint8Array => new TextEncoder().encode(": keepalive\n\n");

/**
 * One protocol preflight and at most one replacement for a native SSE body, behind a head that is
 * either still open (`early`) or already committed. While the head is open, any replacement the
 * caller's recovery accepts can be published with its own status and headers. Once a head is
 * committed, acceptance depends on how the stream ended: a read error keeps the permissive
 * replacement behaviour the reset lane has always had, while a clean pre-output EOF must agree on
 * the deferred identity subset. The original keeps its bytes and error when nothing is accepted.
 */
function createResetSelection(
  response: Response,
  logCtx: RequestLogContext,
  recover: ProtocolSafeResetRecovery,
  options: ResetSelectionOptions | undefined,
  early: boolean,
): { held: Response; selected?: Promise<Response> } {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let selection: { response: Response; owner: ResetSelectionOwner } | undefined;
  let initialization: Promise<void> | undefined;
  let initializationResult: { kind: "ready" } | { kind: "failed"; error: unknown } | undefined;
  let notifyInitialization: (() => void) | undefined;
  let commitEarly: ((published: Response, owner: ResetSelectionOwner) => void) | undefined;
  let inspectionTimer: ReturnType<typeof setTimeout> | undefined;
  const endInspectionWindow = (): void => {
    if (inspectionTimer !== undefined) clearTimeout(inspectionTimer);
    inspectionTimer = undefined;
  };
  let activityPending = false;
  // A replacement head behind a committed head is upstream activity the held stream must report.
  let replacementHeadPending = false;
  let heartbeatDue = false;
  let closed = false;
  let headCommitted = !early;
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const preflightAbort = new AbortController();
  const heartbeatMs = positiveMs(options?.heartbeatIntervalMs) ?? RESET_PREFLIGHT_HEARTBEAT_MS;
  const keepalive = options?.keepalive ?? "periodic";
  const signal = options?.signal;
  /**
   * Acceptance narrows with the failure, not with the selection alone.
   *
   * A read error is the reset the recovery lane has always served: the transport died, the
   * upstream attempt is over, and whatever a fresh attempt produced stands in for it. Nothing
   * about the replacement's metadata can be inferred from the original's, because a real origin
   * varies `date`, request ids and quota headers on every attempt, so requiring equality made
   * the recovery unreachable.
   *
   * A clean pre-output EOF is different: the origin closed a healthy stream after its lifecycle
   * events, so the bytes that follow are a different attempt's answer to the same turn. Behind a
   * committed head it still has to agree on the identity subset that describes what the client
   * will read.
   */
  const acceptsFor = (kind: "read-error" | "pre-output-eof"): ((candidate: Response) => boolean) =>
    kind === "pre-output-eof"
      ? (candidate: Response) => !headCommitted || sameDeferredResponseIdentity(response, candidate)
      : () => true;

  const cancelBody = (body: ReadableStream<Uint8Array> | null, reason?: unknown): void => {
    try { void body?.cancel(reason).catch(() => {}); } catch { /* already locked or closed */ }
  };
  const initialize = async (): Promise<void> => {
    const preflight = await preflightComboStreamResponse(
      response,
      logCtx,
      () => false,
      { allowMissingContentType: options?.allowMissingContentType === true, replayReadErrors: true,
        replayCleanEof: true, signal: preflightAbort.signal,
        onUpstreamActivity: keepalive === "upstream-activity" ? () => {
          activityPending = true;
          notifyInitialization?.();
        } : undefined },
    );
    // The original settled, so it no longer holds the head; only a replacement can from here.
    endInspectionWindow();
    let chosen: { response: Response; owner: ResetSelectionOwner } = { response: preflight.response, owner: "original" };
    if (!closed && (preflight.kind === "read-error" || preflight.kind === "pre-output-eof")) {
      const accepts = acceptsFor(preflight.kind);
      const replacement = await recover(preflight.error, preflight.stage, preflightAbort.signal, accepts);
      if (replacement) {
        // Checked again here: the head may have been committed while the replacement was in flight.
        if (!closed && accepts(replacement)) {
          cancelBody(chosen.response.body, "using protocol-safe replacement stream");
          chosen = { response: replacement, owner: "replacement" };
          replacementHeadPending = headCommitted && keepalive === "upstream-activity";
        } else {
          cancelBody(replacement.body, "declining protocol-safe replacement stream");
          if (!closed) console.warn("[upstream-retry] replacement response metadata differs from the committed head; preserving original stream");
        }
      }
    }
    if (closed) {
      cancelBody(chosen.response.body, "downstream cancelled before protocol preflight completed");
      return;
    }
    selection = chosen;
  };
  // Publishing a head or signalling cancellation does not settle an in-flight resend.
  const start = (): Promise<void> => initialization ??= initialize().finally(options?.onSelectionSettled).then(
    () => { initializationResult = { kind: "ready" }; notifyInitialization?.(); },
    error => { initializationResult = { kind: "failed", error }; notifyInitialization?.(); },
  );
  const detach = (): void => signal?.removeEventListener("abort", onAbort);
  const release = (reason: unknown): boolean => {
    if (closed) return false;
    closed = true;
    detach();
    preflightAbort.abort(reason);
    notifyInitialization?.();
    if (reader) {
      try { void reader.cancel(reason).catch(() => {}); } catch { /* already closed */ }
      try { reader.releaseLock(); } catch { /* already released */ }
      reader = undefined;
    } else if (selection) {
      cancelBody(selection.response.body, reason);
    } else if (initialization === undefined) {
      // Nothing has read the upstream yet, so this body is still ours to cancel.
      cancelBody(response.body, reason);
    }
    // Otherwise aborting cancels the preflight's locked reader or the in-flight replacement, and
    // initialization releases whichever body it ends up choosing. Nothing here awaits cleanup.
    return true;
  };
  function onAbort(): void {
    const reason = signal?.reason;
    if (release(reason)) {
      try { output.error(reason); } catch { /* already closed */ }
    }
    commitEarly?.(held, "original");
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) { output = controller; },
    async pull(controller) {
      try {
        void start();
        // Keep only one waiter on the initialization; racing it afresh for every heartbeat
        // would retain one promise callback per interval until a quiet upstream settles.
        if (initializationResult === undefined && !heartbeatDue && !(keepalive === "upstream-activity" && activityPending)) {
          await new Promise<void>(resolve => {
            const timer = keepalive === "periodic"
              ? setTimeout(() => { notifyInitialization = undefined; resolve(); }, heartbeatMs)
              : undefined;
            notifyInitialization = () => { if (timer !== undefined) clearTimeout(timer); notifyInitialization = undefined; resolve(); };
          });
        }
        if (closed) return;
        if (initializationResult === undefined) {
          activityPending = false;
          heartbeatDue = false;
          controller.enqueue(resetPreflightKeepalive());
          return;
        }
        if (initializationResult.kind === "failed") throw initializationResult.error;
        if (replacementHeadPending) {
          // A buffered consumer's silence clock sees only delivered bytes. Without this, a quiet
          // replacement would inherit the original's last activity and be cut short.
          replacementHeadPending = false;
          controller.enqueue(resetPreflightKeepalive());
          return;
        }
        reader ??= selection?.response.body?.getReader();
        if (!reader) {
          closed = true;
          detach();
          controller.close();
          return;
        }
        const next = await reader.read();
        if (closed) return;
        if (next.done) {
          closed = true;
          detach();
          try { reader.releaseLock(); } catch { /* already released */ }
          reader = undefined;
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        if (closed) return;
        closed = true;
        detach();
        try { reader?.releaseLock(); } catch { /* errored reader */ }
        reader = undefined;
        controller.error(error);
      }
    },
    cancel(reason) {
      release(reason);
    },
  }, { highWaterMark: 0 });
  const codexHttp = httpCodexTurnStates.get(response);
  const headers = codexHttp && response.headers.has(TURN_STATE_HEADER) ? new Headers(response.headers) : response.headers;
  if (headers !== response.headers) headers.delete(TURN_STATE_HEADER);
  const held = carryResponseToolOwnership(response, new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  }));
  // A head published before selection cannot identify the final send. A later terminal can,
  // because no bytes from the selected body are available before the selection is final.
  if (codexHttp?.advisory) httpCodexTurnStates.set(held, { advisory: true, remember: () => {
    if (selection) httpCodexTurnStates.get(selection.response)?.remember?.();
  } });
  // The head published here may later relay a replacement body; its mask must follow the body.
  if (physicalCredentialMasks.has(response)) {
    attachCredentialMask(held, combineCredentialMasks(() => [response, selection?.owner === "replacement" ? selection.response : undefined]
      .flatMap((source): CredentialMask[] => { const mask = source && physicalCredentialMasks.get(source); return mask ? [mask] : []; })));
  }

  if (!early) {
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    return { held };
  }
  const selected = new Promise<Response>(resolve => {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    commitEarly = (published, owner) => {
      commitEarly = undefined;
      headCommitted = true;
      if (deadline !== undefined) clearTimeout(deadline);
      endInspectionWindow();
      // A published selection owns its own body; the hold and its abort hook are finished.
      if (published !== held) { detach(); if (owner === "original") carryCredentialMask(response, published); }
      try { options?.onCommit?.(published, owner); } finally { resolve(published); }
    };
    if (signal?.aborted) {
      options?.onSelectionSettled?.();
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    const deadlineMs = Math.min(heartbeatMs, positiveMs(options?.maxSelectionMs) ?? Infinity);
    deadline = setTimeout(() => {
      // The client has waited one heartbeat interval for a head; its first read gets a keepalive.
      if (keepalive === "periodic") heartbeatDue = true;
      commitEarly?.(held, "original");
    }, deadlineMs);
    const inspectionMs = positiveMs(options?.inspectionWindowMs);
    // A quiet original is a healthy slow response as often as a dying one; its head goes out now.
    // Bun's server writes a head only with the first body bytes, so the held body owes a comment.
    if (inspectionMs !== undefined && inspectionMs < deadlineMs) {
      inspectionTimer = setTimeout(() => {
        inspectionTimer = undefined;
        if (keepalive === "periodic") heartbeatDue = true;
        commitEarly?.(held, "original");
      }, inspectionMs);
    }
    void start().then(() => {
      if (selection && !closed) commitEarly?.(selection.response, selection.owner);
      else commitEarly?.(held, "original");
    });
  });
  return { held, selected };
}

/**
 * Defer protocol inspection behind a head the caller has already committed.
 *
 * The inspection starts at the first pull. A replacement behind the committed head is published
 * for a read error (the reset lane's long-standing behaviour) and, for a clean pre-output EOF,
 * only when it agrees on the deferred identity subset (status, status text, media type,
 * `openai-model`, `x-codex-turn-state`).
 */
export function deferProtocolSafeResetRecovery(
  response: Response,
  logCtx: RequestLogContext,
  recover: ProtocolSafeResetRecovery,
  options?: DeferredResetRecoveryOptions,
): Response {
  if (!response.body) return response;
  return createResetSelection(response, logCtx, recover, options, false).held;
}

/**
 * Choose the native response before its head is committed, within one heartbeat interval or the
 * shorter `inspectionWindowMs` while the original itself is still being inspected.
 *
 * Inspection starts immediately. If selection finishes first, the caller receives the selected
 * response, a replacement included, with its own status and headers. If the deadline wins, the
 * caller receives the original head and the same preflight continues behind it, where a read
 * error's replacement is accepted and a clean EOF's must agree on the identity subset.
 * `onCommit` names which attempt owns the published head.
 */
export function selectProtocolSafeResetResponse(
  response: Response,
  logCtx: RequestLogContext,
  recover: ProtocolSafeResetRecovery,
  options: ResetSelectionOptions = {},
): Promise<Response> {
  if (!response.body) {
    options.onSelectionSettled?.();
    options.onCommit?.(response, "original");
    return Promise.resolve(response);
  }
  return createResetSelection(response, logCtx, recover, options, true).selected!;
}
