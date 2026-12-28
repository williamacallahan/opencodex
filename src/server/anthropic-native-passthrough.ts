/** The raw Anthropic passthrough: a caller's own Anthropic credential forwarded verbatim, with its bounded reads and error mapping. */
import { MessagesSseFrameContext } from "../lib/messages-sse-error-presentation";
import { createMessagesSseErrorFilter } from "./messages-sse-error-filter";
import { ownedAnthropicErrorPayload, ownedAnthropicErrorResponse, boundedMessagesDisplayCount, messagesRelayedOverflowPresentation } from "../lib/messages-error-body";
import { markProxyError, attachComboFailureEvidence, recordServerResponse } from "../lib/client-error-body";
import { isGatewayAttributionHeader } from "../lib/provider-client-headers";
import { classifyUpstreamCondition } from "../lib/upstream-condition";
import { recordLocalFailureDetail, type FailureDetail } from "./request-log-failure-detail";
import { redactSecretString } from "../lib/redact";
import { enforceAnthropicImageLimits } from "../adapters/anthropic-image-guard";
import { normalizeAnthropicImages } from "../adapters/anthropic-image-normalize";
import { isRec, type Rec } from "../claude/inbound-records";
import { formatClientRetryAfter } from "../lib/retry-after";
import { anthropicRateLimitHeaders } from "./anthropic-rate-limit-headers";
import { messagesSuccessContentType, upstreamMessagesRequestIdHeaders } from "./messages-response-headers";
import { anthropicErrorBody, isThroughputLimitText } from "../claude/outbound";
import { clearableDeadline, idleDeadline } from "../lib/abort";
import { isLocalUpstream } from "../lib/local-upstream";
import { resolveConnectTimeoutMs } from "../stall-timeout";
import { type OcxConfig } from "../types";
import { clearUpstreamRequestState, notePendingUpstreamResponseHeaders, recordFirstOutput, type RequestLogContext } from "./request-log";
import { outboundCredentials } from "../lib/outbound-credential-registry";
import { createFinalRequestLog } from "./inference/final-log";
import { isProxyAdmissionSecret } from "./auth-cors";
import { anthropicUsageToOcx, resolvePassthroughBodyGuard, sanitizePassthroughToolCallIds, tapAnthropicSseForLog, type PassthroughBodyGuard, type PassthroughCloseReason } from "./messages-shared";
import { ServerShutdownError } from "../lib/abort";
import { dispatchReceiptOf, linkTurnCancellation } from "./lifecycle";
import type { AdmissionLease } from "../lib/admission";
import type { TurnDispatchReceipt } from "../lib/provider-admission-wait";
import { applyReplayRefusalClientHeaders, markResponseNonReplayable, markShutdownInterrupted, REPLAY_REFUSED_STATUS, retainReplayRefusal, UPSTREAM_RESET_REPLAY_REFUSED_CODE } from "../lib/upstream-retry";

// ── Native Anthropic passthrough (subscription OAuth pierce) ──────────────────────
// When Claude Code runs with ONLY ANTHROPIC_BASE_URL set (subscription mode — the
// connectors warning stays off), it sends its OWN claude.ai OAuth Bearer to us.
// Requests for genuine claude/anthropic models that no alias/modelMap claims are
// forwarded VERBATIM to api.anthropic.com with the caller's credential and all
// end-to-end headers, so betas/thinking signatures/billing identity stay native.
// (Evidence: teamclaude --no-mitm + Vercel gateway docs, devlog 003/060.)

const PASSTHROUGH_STRIP_HEADERS = new Set([
  "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer",
  "proxy-authenticate", "proxy-authorization", "proxy-connection", "host", "content-length",
  "content-encoding", "accept-encoding", "x-opencodex-api-key", "origin", "cookie", "referer",
  "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded",
  "x-real-ip", "cf-connecting-ip", "true-client-ip",
  "tailscale-user-login", "tailscale-user-name", "tailscale-user-profile-pic",
]);

export function singleCredentialToken(name: "authorization" | "x-api-key", value: string | null): string | null {
  const raw = value?.trim() ?? "";
  // Fetch Headers comma-joins duplicate fields. Neither Anthropic credential format permits a
  // comma, so treating a joined value as one token could hide an admission secret behind a real
  // provider credential. Ambiguous credential headers fail closed.
  if (!raw || raw.includes(",")) return null;
  if (name === "authorization") {
    const match = /^Bearer\s+(.+)$/i.exec(raw);
    return match?.[1]?.trim() || null;
  }
  return raw;
}

export function shouldForwardNativeHeader(name: string, value: string, config: OcxConfig): boolean {
  const lowerName = name.toLowerCase();
  if (PASSTHROUGH_STRIP_HEADERS.has(lowerName) || isGatewayAttributionHeader(lowerName)) return false;
  if (lowerName !== "authorization" && lowerName !== "x-api-key") return true;
  const token = singleCredentialToken(lowerName, value);
  return !!token && !isProxyAdmissionSecret(token, config);
}

/** Upstream error types a non-stream passthrough failure may report in history. */
const PASSTHROUGH_ERROR_TYPES = [
  "invalid_request_error", "authentication_error", "permission_error", "not_found_error",
  "rate_limit_error", "api_error", "overloaded_error", "request_too_large",
] as const;
const PASSTHROUGH_ERROR_DETAIL_MAX_CHARS = 64 * 1024;

/**
 * The Anthropic-envelope answer to a turn a forced restart cut. Same decision as `turnCutResponse`:
 * once the receipt committed the turn may have run, so the answer is the replay refusal (429,
 * `x-should-retry: false`, no `Retry-After`, restart wording); before that it is the retryable 529
 * with `Retry-After: 5`.
 */
export function shutdownCutResponse(receipt: TurnDispatchReceipt): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (receipt.mayHaveSent) {
    applyReplayRefusalClientHeaders(headers);
    const refusal = new Response(JSON.stringify(ownedAnthropicErrorPayload({
      status: REPLAY_REFUSED_STATUS, code: UPSTREAM_RESET_REPLAY_REFUSED_CODE, evidence: { status: REPLAY_REFUSED_STATUS },
      contract: "shutdown_interrupted",
    })), { status: REPLAY_REFUSED_STATUS, headers });
    return markShutdownInterrupted(retainReplayRefusal(refusal));
  }
  headers.set("Retry-After", "5");
  const retryable = new Response(JSON.stringify(ownedAnthropicErrorPayload({
    status: 529, evidence: { status: 503, code: "server_shutdown" },
    localError: markProxyError({ message: "Proxy shutdown interrupted this request" }),
  })), { status: 529, headers });
  markResponseNonReplayable(retryable);
  return markProxyError(retryable);
}

export async function anthropicNativePassthrough(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  logIds: { requestId: string; start: number; turnAdmissionLease?: AdmissionLease } | undefined,
  body: Rec,
  pathname: string,
): Promise<Response> {
  const model = typeof body.model === "string" ? body.model : "unknown";
  logCtx.model = model;
  logCtx.provider = "anthropic-native";
  logCtx.requestedModel = model;
  const finalize = createFinalRequestLog(logIds, logCtx).finish;
  // Locally generated diagnostics are fixed text plus validated guard limits. Runtime
  // fetch errors retain their existing client response but use a fixed stored reason.
  const fail = (status: number, closeReason: PassthroughCloseReason | "non_stream", message: string, type: string,
    detail: FailureDetail, storedReason = message, originalMessage = message) => {
    const safeMessage = redactSecretString(message);
    recordLocalFailureDetail(logCtx, storedReason, detail);
    finalize(status, { closeReason });
    const legacy = anthropicErrorBody(status, redactSecretString(originalMessage), type);
    return markProxyError(ownedAnthropicErrorResponse({ status, type, evidence: { status }, localError: markProxyError({ message: safeMessage }),
      overflow: messagesRelayedOverflowPresentation("", legacy) }, legacy), closeReason === "body_stall" ? "body_stall" : closeReason === "body_overflow" ? "body_overflow" : undefined);
  };

  const base = (config.claudeCode?.anthropicBaseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
  const search = new URL(req.url).search;
  // Native passthrough bypasses the anthropic adapter, so the generous image pipeline
  // (devlog/260714_image_normalization_pipeline/040) must run here: tier-normalize then
  // guard the already-Anthropic-wire messages before serialization. Applies to
  // count_tokens too — counts must match what the real send will contain, and the 32MB
  // body cap applies to it equally. Non-message bodies pass through untouched.
  if (Array.isArray(body.messages)) {
    await normalizeAnthropicImages(body.messages, { abortSignal: req.signal });
    enforceAnthropicImageLimits(body.messages);
    sanitizePassthroughToolCallIds(body.messages);
  }
  const headers = new Headers();
  req.headers.forEach((value, name) => {
    if (shouldForwardNativeHeader(name, value, config)) headers.set(name, value);
  });
  headers.set("content-type", "application/json");
  clearUpstreamRequestState(logCtx);
  outboundCredentials().remember(headers);

  // A forced restart cuts the admitted turn's lease, not the caller's request signal: link it so the
  // forward and its body read stop, and answer by the turn's receipt (see shutdownCutResponse).
  const turnCut = new AbortController();
  linkTurnCancellation(turnCut, logIds?.turnAdmissionLease);
  const signal = AbortSignal.any([req.signal, turnCut.signal]);
  const receipt = dispatchReceiptOf(logIds?.turnAdmissionLease);
  const cutAnswer = () => {
    finalize(503, { closeReason: "non_stream" });
    return shutdownCutResponse(receipt);
  };
  // After every local check above, the last handoff of this turn: refuses once the turn was cut.
  try { receipt.commit(); } catch { return cutAnswer(); }
  const result = await fetchWithHeaderDeadline(
    `${base}${pathname}${search}`,
    { method: "POST", headers, body: JSON.stringify(body) },
    // Local Anthropic-compatible endpoints disable the header deadline when unset; remote native Messages allows 180s for long Opus prefills.
    isLocalUpstream(base) ? resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream: true })
      : Math.max(resolveConnectTimeoutMs(config.connectTimeoutMs, { localUpstream: false }), 180_000),
    signal,
  );
  if (turnCut.signal.reason instanceof ServerShutdownError && result.kind !== "response") return cutAnswer();
  if (result.kind === "timeout") {
    return fail(504, "non_stream", "anthropic passthrough timed out waiting for response headers", "timeout_error", { code: "header_timeout" });
  }
  if (result.kind === "error") {
    const originalMessage = result.error instanceof Error ? result.error.message : String(result.error);
    return fail(502, "non_stream", "anthropic passthrough failed: upstream connection error", "api_error", { code: "connect_failed" }, "anthropic passthrough failed: upstream connection error", `anthropic passthrough failed: ${originalMessage}`);
  }
  const upstream = result.upstream;
  notePendingUpstreamResponseHeaders(logCtx, upstream.headers);

  const contentType = upstream.headers.get("content-type") ?? "application/json";
  const rateLimitHeaders = {
    ...anthropicRateLimitHeaders(upstream.headers),
    ...(pathname === "/v1/messages" ? upstreamMessagesRequestIdHeaders(upstream.headers) : {}),
  };
  const bodyGuard = resolvePassthroughBodyGuard(config, signal);
  if (upstream.ok && contentType.includes("text/event-stream") && upstream.body) {
    const frames = new MessagesSseFrameContext();
    const firstOutput = logIds ? () => recordFirstOutput(logCtx, logIds.start) : undefined;
    const tapped = tapAnthropicSseForLog(upstream.body, logCtx, finalize, firstOutput ? { ...bodyGuard, onFirstOutput: firstOutput } : bodyGuard, frames, createMessagesSseErrorFilter(frames));
    return new Response(tapped, {
      status: upstream.status,
      headers: {
        ...rateLimitHeaders,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
      },
    });
  }
  // Non-stream (count_tokens, errors, stream:false): relay verbatim under the same
  // idle/size bounds — headers are NOT yet sent here, so real statuses are available.
  const bodyResult = await readBoundedPassthroughBody(upstream, bodyGuard);
  if (bodyResult.kind === "client_cancel") {
    if (turnCut.signal.reason instanceof ServerShutdownError) return cutAnswer();
    return fail(499, "client_cancel", "client closed request during anthropic passthrough", "api_error", { code: "client_closed" });
  }
  if (bodyResult.kind === "stall") {
    return fail(504, "body_stall", boundedMessagesDisplayCount(Math.round(bodyGuard.stallMs / 1000)) !== undefined ? `anthropic passthrough body stalled: no upstream bytes for ${boundedMessagesDisplayCount(Math.round(bodyGuard.stallMs / 1000))}s` : "anthropic passthrough body stalled", "timeout_error",
      { code: "body_stall", value: bodyGuard.stallMs });
  }
  if (bodyResult.kind === "overflow") {
    return fail(502, "body_overflow", boundedMessagesDisplayCount(bodyGuard.maxBytes) !== undefined ? `anthropic passthrough body exceeded ${boundedMessagesDisplayCount(bodyGuard.maxBytes)} bytes` : "anthropic passthrough body exceeded the safe limit", "api_error",
      { code: "body_overflow", value: bodyGuard.maxBytes });
  }
  const text = bodyResult.text;
  let parsedErrorBody: unknown;
  let parsedErrorBodyReady = false;
  const parseErrorBodyOnce = (): unknown => {
    if (!parsedErrorBodyReady) {
      parsedErrorBodyReady = true;
      try { parsedErrorBody = JSON.parse(text); } catch { /* non-JSON errors keep original recognition evidence */ }
    }
    return parsedErrorBody;
  };
  if (upstream.ok) {
    if (logIds && pathname !== "/v1/messages/count_tokens") recordFirstOutput(logCtx, logIds.start);
    try {
      const parsed = JSON.parse(text) as { usage?: Rec };
      if (isRec(parsed?.usage)) logCtx.usage = anthropicUsageToOcx(parsed.usage);
    } catch { /* count_tokens etc. */ }
  } else if (upstream.status >= 400) {
    // Upstream text is untrusted: retain only a closed type vocabulary in history.
    // Bound parsing work independently of the larger response-relay body limit.
    const statusReason = `Provider error ${upstream.status}`;
    recordLocalFailureDetail(logCtx, statusReason, { code: "provider_error" }, { upstreamEvidence: true });
    if (text.length <= PASSTHROUGH_ERROR_DETAIL_MAX_CHARS) {
      const parsed = parseErrorBodyOnce();
      if (isRec(parsed) && parsed.type === "error" && isRec(parsed.error)) {
        const upstreamType = parsed.error.type;
        const knownType = PASSTHROUGH_ERROR_TYPES.find(type => type === upstreamType);
        if (knownType) {
          recordLocalFailureDetail(logCtx, `${statusReason}: ${knownType}`, { code: "provider_error", type: knownType }, { upstreamEvidence: true });
        }
        // The condition is classified here from the upstream message; only the closed member is kept.
        const upstreamMessage = typeof parsed.error.message === "string" ? parsed.error.message : undefined;
        logCtx.upstreamCondition = classifyUpstreamCondition({ status: upstream.status, type: knownType, message: upstreamMessage });
      }
    }
  }
  finalize(upstream.status, { closeReason: "non_stream" });
  const retryAfter = formatClientRetryAfter(upstream.headers.get("retry-after"));
  if (upstream.ok) return new Response(text, {
    status: upstream.status,
    headers: { ...rateLimitHeaders, "Content-Type": messagesSuccessContentType(upstream.headers), ...(retryAfter ? { "Retry-After": retryAfter } : {}) },
  });
  const parsed = parseErrorBodyOnce();
  const error = isRec(parsed) && isRec(parsed.error) ? parsed.error : isRec(parsed) ? parsed : {};
  const isError = !upstream.ok;
  const originalMessage = typeof error.message === "string" ? error.message : "";
  const throughput = isThroughputLimitText(originalMessage);
  const overflow = messagesRelayedOverflowPresentation(text, parsed);
  const clientBody = isError ? JSON.stringify(ownedAnthropicErrorPayload({ status: upstream.status,
    response: recordServerResponse(upstream, typeof error.code === "string" ? error.code : undefined,
      typeof error.type === "string" ? error.type : undefined),
    overflow, ...(throughput ? { condition: "rate_limited" as const } : {}),
    type: typeof error.type === "string" ? error.type : undefined,
    code: typeof error.code === "string" ? error.code : undefined,
    evidence: { status: upstream.status, type: typeof error.type === "string" ? error.type : undefined,
      code: typeof error.code === "string" ? error.code : undefined, message: typeof error.message === "string" ? error.message : undefined },
  })) : text;
  const out = new Response(clientBody, {
    status: upstream.status,
    headers: { ...rateLimitHeaders, "Content-Type": isError ? "application/json" : messagesSuccessContentType(upstream.headers), ...(retryAfter ? { "Retry-After": retryAfter } : {}) },
  });
  return isError ? attachComboFailureEvidence(out, text) : out;
}

type BoundedPassthroughBody =
  | { kind: "ok"; text: string }
  | { kind: "stall" }
  | { kind: "overflow" }
  | { kind: "client_cancel" };

/**
 * Bounded replacement for `await upstream.text()` on the non-stream passthrough
 * branch: same idle-only + size-cap semantics as the SSE tap. NOTE: reader.cancel()
 * resolves a pending read as done rather than rejecting, so the stalled flag is
 * re-checked after every read settlement (audit round 3).
 */
export async function readBoundedPassthroughBody(
  upstream: Response,
  guard: PassthroughBodyGuard,
): Promise<BoundedPassthroughBody> {
  if (!upstream.body) return { kind: "ok", text: await upstream.text() };
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let stalled = false;
  let aborted = false;
  const idle = idleDeadline(guard.stallMs, () => {
    stalled = true;
    reader.cancel(new DOMException("anthropic passthrough body stalled", "TimeoutError")).catch(() => {});
  });
  // Deterministic client-abort classification (audit round 4): Bun may surface the
  // abort as a read rejection OR a resolved done, so we cancel the reader ourselves
  // and classify via the flag rather than the read's settlement shape.
  const signal = guard.reqSignal;
  const onAbort = () => {
    aborted = true;
    reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      idle.reset();
      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await reader.read();
      } catch (err) {
        if (aborted) return { kind: "client_cancel" };
        if (stalled) return { kind: "stall" };
        throw err;
      } finally {
        idle.pause();
      }
      if (aborted) return { kind: "client_cancel" };
      if (stalled) return { kind: "stall" };
      if (result.done) break;
      if (result.value.byteLength === 0) continue;
      bytes += result.value.byteLength;
      if (guard.maxBytes > 0 && bytes > guard.maxBytes) {
        reader.cancel(new DOMException("anthropic passthrough body exceeded byte cap", "QuotaExceededError")).catch(() => {});
        return { kind: "overflow" };
      }
      text += decoder.decode(result.value, { stream: true });
    }
    text += decoder.decode();
    return { kind: "ok", text };
  } finally {
    idle.cancel();
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Header-phase fetch guarded by a clearable deadline (PR #136 follow-up hardening).
 *
 * The deadline covers ONLY the wait for response headers; once `fetch` settles —
 * fulfilled OR rejected — the timer must die. The `finally` block guarantees
 * `clear()` on every path (success, upstream reject, deadline expiry), fixing the
 * timer leak where a rejected fetch left the deadline running until expiry.
 * `didExpire()` stays truthful after `clear()` (see src/lib/abort.ts), so timeout
 * classification inside the catch is unaffected by the finally cleanup.
 *
 * `makeDeadline`/`fetchImpl` are injectable for deterministic unit tests.
 */
export type HeaderDeadlineFetchResult =
  | { kind: "response"; upstream: Response }
  | { kind: "timeout" }
  | { kind: "error"; error: unknown };

export async function fetchWithHeaderDeadline(
  input: string | URL,
  init: RequestInit,
  timeoutMs: number,
  parent?: AbortSignal,
  makeDeadline: typeof clearableDeadline = clearableDeadline,
  fetchImpl: typeof fetch = fetch,
): Promise<HeaderDeadlineFetchResult> {
  const deadline = makeDeadline(timeoutMs, parent);
  try {
    const upstream = await fetchImpl(input, { ...init, redirect: "manual", signal: deadline.signal, timeout: 0 });
    return { kind: "response", upstream };
  } catch (error) {
    if (deadline.didExpire()) return { kind: "timeout" };
    return { kind: "error", error };
  } finally {
    deadline.clear();
  }
}
