/**
 * Mistral Vibe CLI pass-through (`/vibe/*`).
 *
 * Forwards native Mistral Vibe HTTP calls byte-for-byte (swapping only the upstream `Authorization`
 * bearer and `Host`), strictly gated to genuine Vibe User-Agent identities on an explicit
 * path/method allowlist while reserving `mistral-vibe` pooled CHAT-plan keys away from hub-built
 * translated routes (`nativeHarnessOnly`).
 */
import {
  admissionFields,
  isApiAuthRequired,
  isLoopbackHostname,
  isLoopbackRequestHost,
  resolveApiAuth,
  type DataPlaneAdmission,
  type RequestPolicyView,
} from "./auth-cors";
import { admissionScopeDenial, resolveAdmissionModelScope, scopeAllowsProvider } from "./admission-model-scope";
import { createPassthroughMask, maskNonOkPassthroughBody, scrubbedPassthroughHeaders } from "./passthrough-response-scrub";
import { resolvePublicAddresses } from "../lib/destination-policy";
import { decodeRelayTransportBody, readBoundedRequestBytes } from "./index/bounded-request";
import { readBoundedPrefix } from "./ws-bridge";
import { withRequestLogId } from "./index/startup-warnings";
import { beginInferenceAttempt } from "./inference/attempt";
import { isDraining, tryAdmitTurn } from "./lifecycle";
import { messagesEndToEndHeaders } from "./messages-native-integrity";
import { disableResponsesRequestTimeout } from "./responses/fetch-helpers";
import { addFinalRequestLog, nextRequestLogId, noteAttemptSend, notePendingUpstreamResponseHeaders, recordFirstOutput, type RequestLogContext } from "./request-log";
import type { RequestMetricsRecorder } from "./request-metrics";
import {
  createSettledPassthroughBody,
  createPassthroughPayloadObserver,
  logPassthroughUpstreamFailure,
  PassthroughEgressPolicyError,
  resolveAndSendExactly,
  type ExactResponse,
} from "./agy-passthrough-send";
import { decodeBoundedPayload, extractUniqueTopLevelJsonStringField } from "./agy-passthrough";
import {
  chooseVibeKey,
  forgetVibeAffinity,
  isVibeBudgetExhausted402,
  parkVibeKeyUntilNextMonthUtc,
  recordVibe429Cooldown,
  recordVibeAuthFailureCooldown,
  rememberVibeAffinity,
  type VibeKeyChoice,
} from "./vibe-passthrough-keys";
import { nativeHarnessOnly, VIBE_PROVIDER_ID } from "../lib/native-harness";
import { sanitizeLogMetadataString } from "../lib/redact";
import type { OcxConfig, OcxUsage } from "../types";
import { ServerShutdownError } from "../lib/abort";

const MAX_VIBE_REQUEST_BYTES = 32 * 1024 * 1024;
const VIBE_UPLOAD_DEADLINE_MS = 60_000;
let vibeUploadDeadlineMs = VIBE_UPLOAD_DEADLINE_MS;
/** Test-only: shrink the upload deadline so a stalled-upload case does not wait a full minute. */
export function setVibeUploadDeadlineMsForTests(value: number | undefined): void {
  vibeUploadDeadlineMs = value ?? VIBE_UPLOAD_DEADLINE_MS;
}
const MAX_CONCURRENT_VIBE_UPLOADS = 16;
let vibeMaxConcurrentUploads = MAX_CONCURRENT_VIBE_UPLOADS;
let vibeUploadsInFlight = 0;
/** Test-only: shrink the concurrent-upload bound for capacity refusal tests. */
export function setVibeMaxConcurrentUploadsForTests(value: number | undefined): void {
  vibeMaxConcurrentUploads = value ?? MAX_CONCURRENT_VIBE_UPLOADS;
}
const MAX_MODEL_SNIFF_DECODE_BYTES = 4 * 1024 * 1024;
const MAX_RETRY_ERROR_PEEK_BYTES = 64 * 1024;
const MAX_OBSERVED_JSON_USAGE_BYTES = 512 * 1024;
const CANONICAL_MISTRAL_API_ORIGIN = "https://api.mistral.ai";
const CANONICAL_MISTRAL_CHAT_ORIGIN = "https://chat.mistral.ai";
const SAFE_MODEL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const VIBE_CLI_UA_PATTERN = /^mistral-client-python\/Mistral-Vibe\/\S+/;
const VIBE_HTTPX_UA_PATTERN = /^python-httpx2\/\S+/;
const RETRYABLE_PRE_OUTPUT_STATUSES = new Set([401, 429, 502, 503, 504]);
const MAX_VIBE_BUDGET_EXHAUSTED_FAILOVERS = 12;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export interface VibePassthroughContext {
  readonly config: OcxConfig;
  readonly policy: RequestPolicyView;
  readonly draining: boolean;
  readonly server?: Parameters<typeof disableResponsesRequestTimeout>[1];
  readonly requestMetrics?: RequestMetricsRecorder;
}

interface VibeRouteMatch {
  readonly method: "GET" | "POST";
  readonly subPath: string;
  readonly targetUrl: URL;
  readonly uaPolicy: "vibe-cli" | "vibe-or-httpx";
  readonly logModel: string;
  readonly isInference: boolean;
}

function refuse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { message: `opencodex: ${message}`, type: "invalid_request_error", code: status } }), {
    status,
    headers: { "content-type": "application/json; charset=UTF-8", ...headers },
  });
}

function keyChoiceRefusal(choice: Exclude<VibeKeyChoice, { kind: "key" }>): Response {
  switch (choice.kind) {
    case "pool-empty":
      return refuse(503, "no Mistral Vibe subscription key is configured on this hub");
    case "pool-unavailable":
      return refuse(503, "every pooled Mistral Vibe key is disabled or unavailable");
    case "pool-exhausted":
      return refuse(429, "every pooled Mistral Vibe key is cooling down or exhausted", {
        "retry-after": String(choice.retryAfterSeconds),
      });
  }
}

function resolveVibeOrigins(config: OcxConfig): { apiOrigin: string; chatOrigin: string; loopback: boolean } {
  const row = config.providers[VIBE_PROVIDER_ID];
  if (!row?.baseUrl) {
    return { apiOrigin: CANONICAL_MISTRAL_API_ORIGIN, chatOrigin: CANONICAL_MISTRAL_CHAT_ORIGIN, loopback: false };
  }
  try {
    const parsed = new URL(row.baseUrl);
    if (parsed.username || parsed.password) {
      return { apiOrigin: CANONICAL_MISTRAL_API_ORIGIN, chatOrigin: CANONICAL_MISTRAL_CHAT_ORIGIN, loopback: false };
    }
    if (row.allowPrivateNetwork === true && parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) {
      return { apiOrigin: parsed.origin, chatOrigin: `${parsed.origin}/chat`, loopback: true };
    }
    if (parsed.protocol === "https:" && parsed.origin === CANONICAL_MISTRAL_API_ORIGIN) {
      return { apiOrigin: CANONICAL_MISTRAL_API_ORIGIN, chatOrigin: CANONICAL_MISTRAL_CHAT_ORIGIN, loopback: false };
    }
  } catch {
    // Fall back to canonical endpoints on unparseable configuration.
  }
  return { apiOrigin: CANONICAL_MISTRAL_API_ORIGIN, chatOrigin: CANONICAL_MISTRAL_CHAT_ORIGIN, loopback: false };
}

function rawRequestPathname(rawUrl: string): string {
  const withoutOrigin = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, "");
  const queryIdx = withoutOrigin.search(/[?#]/);
  return queryIdx === -1 ? withoutOrigin : withoutOrigin.slice(0, queryIdx);
}

function hasUnsafePathSequence(rawPathname: string): boolean {
  if (!rawPathname.startsWith("/vibe/")) return true;
  if (rawPathname.includes("//") || rawPathname.includes("\\")) return true;
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(rawPathname)) return true;
  if (/[\u0000-\u001f\u007f]/.test(rawPathname)) return true;
  if (/%2e|%2f|%5c|%00/i.test(rawPathname)) return true;
  return false;
}

function classifyVibeRoute(req: Request, config: OcxConfig): VibeRouteMatch | { kind: "not-found" } | { kind: "method-not-allowed"; allow: string } {
  const rawPathname = rawRequestPathname(req.url);
  if (hasUnsafePathSequence(rawPathname)) return { kind: "not-found" };
  const url = new URL(req.url);
  if (hasUnsafePathSequence(url.pathname)) return { kind: "not-found" };
  const subPath = url.pathname.slice("/vibe".length);
  const { apiOrigin, chatOrigin } = resolveVibeOrigins(config);

  const expectMethod = (
    allowed: "GET" | "POST",
    uaPolicy: "vibe-cli" | "vibe-or-httpx",
    targetUrl: URL,
    logModel: string,
    isInference: boolean,
  ): VibeRouteMatch | { kind: "method-not-allowed"; allow: string } => {
    if (req.method !== allowed) return { kind: "method-not-allowed", allow: allowed };
    return { method: allowed, subPath, targetUrl, uaPolicy, logModel, isInference };
  };

  if (subPath === "/v1/chat/completions") {
    return expectMethod("POST", "vibe-cli", new URL(`${apiOrigin}/v1/chat/completions`), "mistral-vibe", true);
  }
  if (subPath === "/v1/models") {
    return expectMethod("GET", "vibe-cli", new URL(`${apiOrigin}/v1/models`), "vibe:models", false);
  }
  if (subPath === "/v1/model-catalog") {
    return expectMethod("GET", "vibe-or-httpx", new URL(`${apiOrigin}/v1/model-catalog${url.search}`), "vibe:model-catalog", false);
  }
  if (subPath.startsWith("/v1/models/")) {
    const modelId = subPath.slice("/v1/models/".length);
    if (!SAFE_MODEL_ID_PATTERN.test(modelId)) return { kind: "not-found" };
    return expectMethod("GET", "vibe-cli", new URL(`${apiOrigin}/v1/models/${modelId}`), modelId, false);
  }
  if (subPath === "/v1/connectors/bootstrap") {
    return expectMethod("GET", "vibe-or-httpx", new URL(`${apiOrigin}/v1/connectors/bootstrap${url.search}`), "vibe:connectors", false);
  }
  if (subPath === "/v1/billing/budget") {
    return expectMethod("GET", "vibe-cli", new URL(`${apiOrigin}/v1/billing/budget`), "vibe:billing-budget", false);
  }
  if (subPath === "/v1/users/me") {
    return expectMethod("GET", "vibe-cli", new URL(`${apiOrigin}/v1/users/me`), "vibe:users-me", false);
  }
  if (subPath === "/chat/api/v1/code/managed-config") {
    return expectMethod("GET", "vibe-or-httpx", new URL(`${chatOrigin}/api/v1/code/managed-config${url.search}`), "vibe:managed-config", false);
  }
  return { kind: "not-found" };
}

async function extractModelReadOnly(
  bytes: Uint8Array,
  contentEncoding: string | null,
): Promise<{ kind: "ok"; model: string | undefined } | { kind: "duplicate" }> {
  if (bytes.byteLength === 0) return { kind: "ok", model: undefined };
  const plain = await decodeBoundedPayload(bytes, contentEncoding, MAX_MODEL_SNIFF_DECODE_BYTES);
  if (!plain || plain.byteLength === 0) return { kind: "ok", model: undefined };
  const extracted = extractUniqueTopLevelJsonStringField(plain, "model");
  if (extracted.kind === "duplicate") return { kind: "duplicate" };
  return { kind: "ok", model: sanitizeLogMetadataString(extracted.value, 128) };
}

function parseMistralUsageObject(value: unknown): OcxUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const inputTokens = typeof raw.prompt_tokens === "number" && Number.isFinite(raw.prompt_tokens) ? raw.prompt_tokens : undefined;
  const outputTokens = typeof raw.completion_tokens === "number" && Number.isFinite(raw.completion_tokens) ? raw.completion_tokens : undefined;
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  const promptDetails = raw.prompt_tokens_details;
  const cachedTokens = promptDetails && typeof promptDetails === "object" && !Array.isArray(promptDetails)
    ? (promptDetails as Record<string, unknown>).cached_tokens
    : undefined;
  const cachedInputTokens = typeof cachedTokens === "number" && Number.isFinite(cachedTokens) && cachedTokens >= 0
    ? cachedTokens
    : undefined;
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(typeof raw.total_tokens === "number" && Number.isFinite(raw.total_tokens) ? { totalTokens: raw.total_tokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens, cacheReadInputTokens: cachedInputTokens } : {}),
  };
}

function isAllowedVibeUserAgent(ua: string, policy: VibeRouteMatch["uaPolicy"]): boolean {
  if (VIBE_CLI_UA_PATTERN.test(ua)) return true;
  if (policy === "vibe-or-httpx" && VIBE_HTTPX_UA_PATTERN.test(ua)) return true;
  return false;
}

function buildOutgoingHeaders(source: Headers, upstreamApiKey: string): Headers {
  const headers = messagesEndToEndHeaders(source, true);
  for (const name of [...headers.keys()]) {
    if (
      name === "authorization"
      || name === "cookie"
      || name === "x-api-key"
      || name.startsWith("x-opencodex-")
    ) {
      headers.delete(name);
    }
  }
  headers.set("authorization", `Bearer ${upstreamApiKey}`);
  return headers;
}

export async function handleVibePassthrough(req: Request, ctx: VibePassthroughContext): Promise<Response> {
  const { config, policy } = ctx;
  const arrivedAt = Date.now();
  const refuseLocal = (status: number, message: string, headers: Record<string, string> = {}): Response => {
    if (ctx.requestMetrics && status >= 400) {
      ctx.requestMetrics.recordFinalRequest({
        protocol: "vibe",
        status,
        durationMs: Math.max(0, Date.now() - arrivedAt),
        failureCause: status === 499 ? "client-cancelled" : "local-refusal",
      });
    }
    return refuse(status, message, headers);
  };
  const route = classifyVibeRoute(req, config);
  if ("kind" in route) {
    if (route.kind === "not-found") return refuseLocal(404, "unknown Mistral Vibe pass-through path");
    if (req.headers.has("origin") || [...req.headers.keys()].some(name => name.startsWith("sec-fetch-"))) {
      return refuseLocal(403, "the Mistral Vibe pool serves only native Mistral Vibe CLI requests");
    }
    // Authenticate before exposing 405 on valid paths when auth is required.
    const authorization = req.headers.get("authorization") ?? "";
    if (isApiAuthRequired(policy) && (!/^Bearer \S+$/i.test(authorization) || !resolveApiAuth(req, policy))) {
      return refuseLocal(401, "opencodex API key required for /vibe pass-through");
    }
    if (!isApiAuthRequired(policy) && !isLoopbackRequestHost(req.headers.get("Host"))) {
      return refuseLocal(403, "non-loopback Host header rejected");
    }
    return refuseLocal(405, `Mistral Vibe ${route.allow} endpoint only`, { allow: route.allow });
  }
  if (ctx.draining) return refuseLocal(503, "hub is restarting");

  const authorization = req.headers.get("authorization") ?? "";
  if (isApiAuthRequired(policy) && !/^Bearer \S+$/i.test(authorization)) {
    return refuseLocal(401, "opencodex Bearer API key required in Authorization header");
  }
  const admission: DataPlaneAdmission | null = resolveApiAuth(req, policy);
  if (!admission) return refuseLocal(401, "opencodex API key required for /vibe pass-through");
  if (!isApiAuthRequired(policy) && !isLoopbackRequestHost(req.headers.get("Host"))) {
    return refuseLocal(403, "non-loopback Host header rejected");
  }

  const keyEntry = admission.kind === "configured" ? config.apiKeys?.find(entry => entry.id === admission.keyId) : undefined;
  if (!scopeAllowsProvider(resolveAdmissionModelScope(config, admission), VIBE_PROVIDER_ID)) {
    return refuseLocal(403, "this opencodex key may not use the Mistral Vibe pool");
  }
  if (req.headers.has("origin") || [...req.headers.keys()].some(name => name.startsWith("sec-fetch-"))) {
    return refuseLocal(403, "the Mistral Vibe pool serves only native Mistral Vibe CLI requests");
  }
  const userAgent = req.headers.get("user-agent") ?? "";
  if (!isAllowedVibeUserAgent(userAgent, route.uaPolicy)) {
    return refuseLocal(403, "the Mistral Vibe pool serves only genuine Mistral Vibe CLI clients");
  }
  if (!nativeHarnessOnly()) {
    return refuseLocal(503, "the /vibe pass-through requires nativeHarnessOnly on this hub");
  }

  if (route.method === "POST" && vibeUploadsInFlight >= vibeMaxConcurrentUploads) {
    return refuseLocal(503, "too many Mistral Vibe uploads are in flight; retry");
  }
  const logCtx: RequestLogContext = {
    model: route.logModel,
    provider: VIBE_PROVIDER_ID,
    ...(ctx.requestMetrics ? { requestMetricsRecorder: ctx.requestMetrics } : {}),
    metricsProtocol: "vibe",
    route: "/vibe",
    ...admissionFields(admission),
  };
  const lease = tryAdmitTurn(undefined, req.signal, logCtx);
  if (!lease) return refuseLocal(503, "hub is at its active-turn limit or restarting");
  let uploadSlotHeld = false;
  if (route.method === "POST") {
    vibeUploadsInFlight += 1;
    uploadSlotHeld = true;
  }
  const releaseUploadSlot = () => {
    if (!uploadSlotHeld) return;
    uploadSlotHeld = false;
    vibeUploadsInFlight -= 1;
  };
  let handedOff = false;
  let settled = false;
  try {
    disableResponsesRequestTimeout(req, ctx.server);
    let requestBytes: Uint8Array<ArrayBuffer> = new Uint8Array(0);
    let relayDecoded = false;
    if (route.method === "POST") {
      const uploadAbort = new AbortController();
      let uploadTerminal: "timeout" | "client-abort" | undefined;
      const abortUploadOnClientAbort = () => {
        uploadTerminal ??= "client-abort";
        uploadAbort.abort(req.signal.reason);
      };
      if (req.signal.aborted) abortUploadOnClientAbort();
      else req.signal.addEventListener("abort", abortUploadOnClientAbort, { once: true });
      const uploadDeadline = setTimeout(() => {
        uploadTerminal ??= "timeout";
        uploadAbort.abort(new Error("vibe upload deadline"));
      }, vibeUploadDeadlineMs);
      let bytes: Uint8Array<ArrayBuffer> | null;
      try {
        bytes = await readBoundedRequestBytes(req, MAX_VIBE_REQUEST_BYTES, uploadAbort.signal, {
          chunkIdleTimeoutMs: Math.min(60_000, vibeUploadDeadlineMs),
          onChunkIdleTimeout: () => { uploadTerminal ??= "timeout"; },
        });
      } finally {
        clearTimeout(uploadDeadline);
        req.signal.removeEventListener("abort", abortUploadOnClientAbort);
        releaseUploadSlot();
      }
      if (bytes === null) {
        if (uploadTerminal === "client-abort") return refuseLocal(499, "request cancelled");
        if (uploadTerminal === "timeout") return refuseLocal(408, "the request body did not finish uploading before the pass-through deadline");
        return refuseLocal(413, "request body exceeds the pass-through limit");
      }
      if (req.signal.aborted) return refuseLocal(499, "request cancelled");
      const decodedResult = await decodeRelayTransportBody(req, bytes, MAX_VIBE_REQUEST_BYTES);
      bytes = null;
      if (!decodedResult.ok) return refuseLocal(decodedResult.status, decodedResult.message);
      requestBytes = decodedResult.bytes;
      relayDecoded = decodedResult.decoded;
    }

    const affinityHeader = req.headers.get("x-affinity");
    const providerRow = config.providers[VIBE_PROVIDER_ID];
    const initialChoice = chooseVibeKey(providerRow, affinityHeader);
    if (initialChoice.kind !== "key") {
      const choiceResp = keyChoiceRefusal(initialChoice);
      ctx.requestMetrics?.recordFinalRequest({
        protocol: "vibe",
        status: choiceResp.status,
        durationMs: Math.max(0, Date.now() - arrivedAt),
        failureCause: "local-refusal",
      });
      return choiceResp;
    }

    const modelCheck = route.isInference
      ? await extractModelReadOnly(requestBytes, req.headers.get("content-encoding"))
      : undefined;
    if (modelCheck?.kind === "duplicate") {
      return refuseLocal(400, "request body must not contain duplicate top-level model fields");
    }
    const extractedModel = modelCheck?.model;
    if (route.isInference) {
      const denial = admissionScopeDenial(config, admission, extractedModel, {
        providerName: VIBE_PROVIDER_ID,
        modelId: extractedModel,
      });
      if (denial) {
        ctx.requestMetrics?.recordFinalRequest({
          protocol: "vibe",
          status: denial.status,
          durationMs: Math.max(0, Date.now() - arrivedAt),
          failureCause: "local-refusal",
        });
        return denial;
      }
    }
    const inferredModel = extractedModel ?? route.logModel;

    const start = Date.now();
    const requestId = nextRequestLogId(start);
    logCtx.model = inferredModel;
    logCtx.accountLogLabel = initialChoice.accountLogLabel;

    const controller = new AbortController();
    const onClientAbort = () => controller.abort(req.signal.reason);
    req.signal.addEventListener("abort", onClientAbort, { once: true });
    lease.bindAbortController(controller);

    let upstreamStatus = 0;
    const settle = (status: number | "complete") => {
      if (settled) return;
      settled = true;
      if (status !== "complete" && upstreamStatus >= 200 && upstreamStatus < 300 && logCtx.activeAttempt) {
        logCtx.activeAttempt.streamAborted = true;
      }
      req.signal.removeEventListener("abort", onClientAbort);
      lease.unbindAbortController(controller);
      lease.release();
      addFinalRequestLog(requestId, start, logCtx, status === "complete" ? upstreamStatus : status);
    };

    const failLog = (defaultPhase: "unknown" | "body", error: unknown, reusedSocket?: boolean) => logPassthroughUpstreamFailure({
      prefix: "[vibe-passthrough]",
      targetKey: "path",
      target: route.subPath,
      account: logCtx.accountLogLabel,
      defaultPhase,
      startedAt: start,
      cancelled: req.signal.aborted || controller.signal.aborted,
      draining: isDraining(),
      reusedSocket,
    }, error);

    const responseFor = (response: Response) => route.isInference ? withRequestLogId(response, requestId) : response;
    const allowPrivateNetwork = providerRow?.allowPrivateNetwork === true;
    let pinnedAddresses: readonly { address: string; family: number }[] = [];
    try {
      const resolved = await resolvePublicAddresses(route.targetUrl.toString(), {
        context: "Mistral Vibe upstream",
        allowPrivateNetwork,
        cacheTtlMs: 60_000,
      });
      pinnedAddresses = resolved.addresses;
    } catch (error) {
      failLog("unknown", error);
      settle(502);
      return responseFor(refuse(502, "Mistral upstream destination blocked by policy"));
    }
  const maxSends = route.isInference && keyEntry?.allowedProviders?.length
    && keyEntry.allowedProviders.every(provider => provider === VIBE_PROVIDER_ID) && req.headers.get("x-opencodex-max-sends") === "1" ? 1 : 2;
  const triedKeyIds = new Set<string>();
  let activeChoice: Extract<VibeKeyChoice, { kind: "key" }> = initialChoice;
  let finalOutgoingHeaders: Headers | undefined;
  let nextChoice: Extract<VibeKeyChoice, { kind: "key" }> | undefined;
  let upstream: ExactResponse | undefined;
  let bufferedTerminalBody: Uint8Array<ArrayBuffer> | undefined;
  let overflowTerminalStream: ReadableStream<Uint8Array> | undefined;
  let budgetExhaustedFailovers = 0;

  for (let attempt = 0; attempt < maxSends; attempt++) {
    let isBudgetExhausted402 = false;
    if (nextChoice) {
      activeChoice = nextChoice;
      nextChoice = undefined;
    }
    triedKeyIds.add(activeChoice.key.id);
    logCtx.accountLogLabel = activeChoice.accountLogLabel;
    const outgoingHeaders = buildOutgoingHeaders(req.headers, activeChoice.key.apiKey);
    if (relayDecoded) outgoingHeaders.set("content-length", String(requestBytes.byteLength));
    finalOutgoingHeaders = outgoingHeaders;

    const inferenceAttempt = route.isInference
      ? beginInferenceAttempt(logCtx, { provider: VIBE_PROVIDER_ID, model: inferredModel, adapter: "openai-chat" })
      : undefined;
    inferenceAttempt?.seal(activeChoice.accountLogLabel);
    const retryAfterFailure = (error: unknown, phase: "unknown" | "body", reusedSocket?: boolean): Response | null => {
      const cancelled = req.signal.aborted || controller.signal.aborted;
      if (phase === "unknown" && inferenceAttempt?.attempt.sendCount) inferenceAttempt.attempt.failureCause = "transport-ambiguous";
      failLog(phase, error, reusedSocket);
      if (!cancelled && !isDraining() && attempt + 1 < maxSends) {
        const sibling = chooseVibeKey(providerRow, null, triedKeyIds);
        if (sibling.kind === "key") {
          inferenceAttempt?.finish(502);
          nextChoice = sibling;
          upstream = undefined;
          return null;
        }
      }
      if (phase === "unknown" && inferenceAttempt?.attempt.sendCount) {
        logCtx.causeHint = "transport-ambiguous";
        logCtx.terminalSource = "synthetic";
      }
      settle(isDraining() ? 503 : cancelled ? 499 : 502);
      // A forced restart after the request was handed to the origin may already have run it.
      if (lease.dispatchReceipt.mayHaveSent && controller.signal.reason instanceof ServerShutdownError) {
        return responseFor(refuse(429, "the hub restarted after the request was sent; it was not retried", { "x-should-retry": "false" }));
      }
      return responseFor(isDraining() ? refuse(503, "hub is restarting") : cancelled
        ? refuse(499, "request cancelled") : phase === "body"
          ? refuse(502, "Mistral upstream response failed") : refuse(503, "could not reach Mistral upstream"));
    };
    try {
      // The last hub-controlled handoff of this turn, after every local check above.
      lease.dispatchReceipt.commit();
      const sent = await resolveAndSendExactly(
        route.targetUrl,
        outgoingHeaders,
        requestBytes,
        controller.signal,
        {
          context: "Mistral Vibe upstream",
          allowPrivateNetwork,
          cacheTtlMs: 60_000,
          initialAddresses: pinnedAddresses,
          method: route.method,
          onSend: () => noteAttemptSend(inferenceAttempt?.attempt, undefined),
          onAddressesRefreshed: next => { pinnedAddresses = next; },
        },
      );
      upstream = sent.response;
      pinnedAddresses = sent.addresses;
    } catch (error) {
      if (error instanceof PassthroughEgressPolicyError) {
        failLog("unknown", error);
        settle(502);
        return responseFor(refuse(502, "Mistral upstream destination blocked by policy"));
      }
      const response = retryAfterFailure(error, "unknown");
      if (response) return response;
      continue;
    }

    upstreamStatus = upstream.status;
    notePendingUpstreamResponseHeaders(logCtx, upstream.headers, inferenceAttempt?.attempt);

    if (upstream.status === 429) {
      recordVibe429Cooldown(activeChoice.key.id, upstream.headers);
      forgetVibeAffinity(affinityHeader);
    } else if (upstream.status === 401 || upstream.status === 403) {
      recordVibeAuthFailureCooldown(activeChoice.key.id);
      forgetVibeAffinity(affinityHeader);
    } else if (upstream.status === 402) {
      let peek: Awaited<ReturnType<typeof readBoundedPrefix>>;
      try {
        peek = await readBoundedPrefix(upstream.body, MAX_RETRY_ERROR_PEEK_BYTES + 1);
      } catch (error) {
        void upstream.body.cancel().catch(() => {});
        const response = retryAfterFailure(error, "body", upstream.reusedSocket);
        if (response) return response;
        continue;
      }
      if (peek.prefix.byteLength <= MAX_RETRY_ERROR_PEEK_BYTES) {
        bufferedTerminalBody = Uint8Array.from(peek.prefix);
        const decodedPeek = await decodeBoundedPayload(
          peek.prefix,
          upstream.headers.get("content-encoding"),
          MAX_RETRY_ERROR_PEEK_BYTES,
        );
        if (decodedPeek && isVibeBudgetExhausted402(402, decodedPeek)) {
          isBudgetExhausted402 = true;
          parkVibeKeyUntilNextMonthUtc(activeChoice.key.id);
          forgetVibeAffinity(affinityHeader);
        } else {
          // Non-budget 402 should be returned unchanged without retrying a sibling key.
          break;
        }
      } else {
        // Non-budget >64 KiB 402 passes through untruncated without retrying.
        overflowTerminalStream = peek.stream;
        break;
      }
    }

    const canFailoverAfterBudget402 = isBudgetExhausted402
      && maxSends > 1
      && budgetExhaustedFailovers < MAX_VIBE_BUDGET_EXHAUSTED_FAILOVERS;
    const canRetryTransient = attempt + 1 < maxSends && RETRYABLE_PRE_OUTPUT_STATUSES.has(upstream.status);
    if (
      (canFailoverAfterBudget402 || canRetryTransient)
      && !req.signal.aborted
      && !controller.signal.aborted
    ) {
      const siblingAvailable = chooseVibeKey(providerRow, null, triedKeyIds);
      if (siblingAvailable.kind === "key") {
        if (!bufferedTerminalBody) void upstream.body.cancel().catch(() => {});
        bufferedTerminalBody = undefined;
        overflowTerminalStream = undefined;
        inferenceAttempt?.finish(upstream.status);
        nextChoice = siblingAvailable;
        upstream = undefined;
        if (isBudgetExhausted402) {
          budgetExhaustedFailovers += 1;
          // Exhausted-key scans must not consume the single transient 429/5xx retry budget.
          attempt -= 1;
        }
        continue;
      }
    }
    break;
  }
  requestBytes = new Uint8Array(0);

  if (!upstream) {
    settle(503);
    return responseFor(refuse(503, "could not reach Mistral upstream"));
  }

  if (upstream.status >= 200 && upstream.status < 300) {
    rememberVibeAffinity(affinityHeader, activeChoice.key.id);
  }

  const responseMask = createPassthroughMask(
    finalOutgoingHeaders ?? buildOutgoingHeaders(req.headers, activeChoice.key.apiKey),
    activeChoice.key.apiKey,
  );
  const respHeaders = scrubbedPassthroughHeaders(upstream.headers, responseMask);
  if (NULL_BODY_STATUSES.has(upstream.status)) {
    settle("complete");
    void upstream.body.cancel().catch(() => {});
    return responseFor(new Response(null, { status: upstream.status, statusText: upstream.statusText, headers: respHeaders }));
  }
  const settleMaskFailure = (error: unknown, streamToCancel?: ReadableStream<Uint8Array>): Response => {
    const cancelled = req.signal.aborted || controller.signal.aborted;
    failLog("body", error, upstream?.reusedSocket);
    void streamToCancel?.cancel().catch(() => {});
    settle(isDraining() ? 503 : cancelled ? 499 : 502);
    // The same no-retry decision as before the headers: the origin already has the request.
    if (lease.dispatchReceipt.mayHaveSent && controller.signal.reason instanceof ServerShutdownError) {
      return responseFor(refuse(429, "the hub restarted after the request was sent; it was not retried", { "x-should-retry": "false" }));
    }
    return responseFor(isDraining()
      ? refuse(503, "hub is restarting")
      : cancelled
        ? refuse(499, "request cancelled")
        : refuse(502, "Mistral upstream response failed"));
  };
  if (bufferedTerminalBody !== undefined) {
    let terminalBody: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> = bufferedTerminalBody;
    if (upstream.status < 200 || upstream.status >= 300) {
      const captured = bufferedTerminalBody;
      const singleChunk = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(captured);
          c.close();
        },
      });
      try {
        const scrubbed = await maskNonOkPassthroughBody(singleChunk, upstream.headers, respHeaders, responseMask, controller.signal);
        terminalBody = scrubbed.buffered ?? scrubbed.stream;
      } catch (error) {
        return settleMaskFailure(error);
      }
    }
    settle("complete");
    return responseFor(new Response(terminalBody, { status: upstream.status, statusText: upstream.statusText, headers: respHeaders }));
  }

  const observer = route.isInference && upstream.status >= 200 && upstream.status < 300
    ? createPassthroughPayloadObserver(
      upstream.headers.get("content-type"), upstream.headers.get("content-encoding"), MAX_OBSERVED_JSON_USAGE_BYTES,
      payload => {
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
        const usage = parseMistralUsageObject((payload as Record<string, unknown>).usage);
        if (usage) logCtx.usage = usage;
      },
    )
    : null;

  let baseStream = overflowTerminalStream ?? upstream.body;
  if (upstream.status < 200 || upstream.status >= 300) {
    try {
      const scrubbed = await maskNonOkPassthroughBody(baseStream, upstream.headers, respHeaders, responseMask, controller.signal);
      if (scrubbed.buffered !== undefined) {
        settle("complete");
        return responseFor(new Response(scrubbed.buffered, { status: upstream.status, statusText: upstream.statusText, headers: respHeaders }));
      }
      baseStream = scrubbed.stream;
    } catch (error) {
      return settleMaskFailure(error, baseStream);
    }
  }
  const source = observer
    ? baseStream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, transformController) {
        observer.observe(chunk);
        transformController.enqueue(chunk);
      },
      flush() {
        observer.finish();
      },
    }))
    : baseStream;

  const recordVibeFirstOutput = upstream.status >= 200 && upstream.status < 300;
  let vibeFirstOutputSeen = false;
  const reusedSocket = upstream.reusedSocket;
  const response = responseFor(new Response(
    createSettledPassthroughBody({
      source,
      settle,
      onChunk: chunk => {
        if (recordVibeFirstOutput && !vibeFirstOutputSeen && chunk.byteLength > 0) {
          vibeFirstOutputSeen = true;
          recordFirstOutput(logCtx, start);
        }
      },
      abort: () => controller.abort(),
      abortStatus: () => req.signal.aborted ? 499 : undefined,
      onError: error => failLog("body", error, reusedSocket),
    }),
    { status: upstream.status, statusText: upstream.statusText, headers: respHeaders },
  ));
  handedOff = true;
  return response;
  } finally {
    releaseUploadSlot();
    if (!handedOff && !settled) lease.release();
  }
}
