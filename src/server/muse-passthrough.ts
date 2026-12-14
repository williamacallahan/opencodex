/**
 * Meta Muse Code CLI pass-through (`/muse/*` and product `/muse-code/*` routes).
 *
 * Forwards native Muse Code CLI HTTP calls byte-for-byte (swapping only the upstream `Authorization`
 * bearer and `Host`), strictly gated to genuine `muse-build/...` User-Agent identities on an
 * explicit path/method allowlist while reserving `meta-muse` subscription accounts away from
 * hub-built translated routes (`nativeHarnessOnly`).
 */
import { MUSE_CODE_MODELS_PATH } from "../codex/context-compat";
import { ServerShutdownError } from "../lib/abort";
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
import {
  addFinalRequestLog,
  nextRequestLogId,
  noteAttemptSend,
  notePendingUpstreamResponseHeaders,
  recordFirstOutput,
  usageFromResponsesPayload,
  type RequestLogContext,
} from "./request-log";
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
  chooseMuseAccount,
  extractMuseAffinityHeader,
  forgetMuseAffinity,
  isMuseBudgetExhausted402,
  parkMuseAccountUntilNextMonthUtc,
  recordMuse429Cooldown,
  recordMuseAuthFailureCooldown,
  rememberMuseAffinity,
  type MuseAccountChoice,
} from "./muse-passthrough-keys";
import { MUSE_PROVIDER_ID, nativeHarnessOnly } from "../lib/native-harness";
import { captureConfigGeneration } from "../lib/state-store-sweeper";
import { sanitizeLogMetadataString } from "../lib/redact";
import { isMetaMusePlanRefusal } from "../providers/meta-muse-plan-refusal";
import { isMuseSubscriptionUsagePayload, parseMuseSubscriptionUsage } from "../providers/muse-subscription-usage";
import { hasPassiveAccountQuota, recordPassiveAccountQuota } from "../providers/quota";
import type { OcxConfig } from "../types";

const MAX_MUSE_REQUEST_BYTES = 32 * 1024 * 1024;
const MUSE_UPLOAD_DEADLINE_MS = 60_000;
let museUploadDeadlineMs = MUSE_UPLOAD_DEADLINE_MS;
/** Test-only: shrink the upload deadline so a stalled-upload case does not wait a full minute. */
export function setMuseUploadDeadlineMsForTests(value: number | undefined): void {
  museUploadDeadlineMs = value ?? MUSE_UPLOAD_DEADLINE_MS;
}

const MAX_CONCURRENT_MUSE_UPLOADS = 16;
let museMaxConcurrentUploads = MAX_CONCURRENT_MUSE_UPLOADS;
let museUploadsInFlight = 0;
/** Test-only: shrink the concurrent-upload bound for capacity refusal tests. */
export function setMuseMaxConcurrentUploadsForTests(value: number | undefined): void {
  museMaxConcurrentUploads = value ?? MAX_CONCURRENT_MUSE_UPLOADS;
}

const MAX_MODEL_SNIFF_DECODE_BYTES = 4 * 1024 * 1024;
const MAX_RETRY_ERROR_PEEK_BYTES = 64 * 1024;
const MAX_OBSERVED_JSON_USAGE_BYTES = 512 * 1024;
const CANONICAL_META_API_ORIGIN = "https://api.meta.ai";
const MUSE_CLI_UA_PATTERN = /^muse-build\/\S+/;
const RETRYABLE_PRE_OUTPUT_STATUSES = new Set([401, 402, 403, 429, 502, 503, 504]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

const MUSE_CODE_PRODUCT_ENDPOINTS: Readonly<Record<string, { method: "GET" | "POST"; logModel: string }>> = {
  "/muse-code/models": { method: "GET", logModel: "muse:models" },
  "/muse-code/search": { method: "POST", logModel: "muse:search" },
  "/muse-code/browser_open": { method: "POST", logModel: "muse:browser-open" },
};

const MUSE_SUBPATH_ROUTES: Readonly<Record<string, {
  method: "GET" | "POST";
  upstreamPath: string;
  logModel: string;
  isInference: boolean;
  expectsModelJson: boolean;
  adapter: "openai-responses" | "openai-chat";
}>> = {
  "/v1/responses": { method: "POST", upstreamPath: "/v1/responses", logModel: "meta-muse", isInference: true, expectsModelJson: true, adapter: "openai-responses" },
  "/responses": { method: "POST", upstreamPath: "/v1/responses", logModel: "meta-muse", isInference: true, expectsModelJson: true, adapter: "openai-responses" },
  "/v1/responses/input_tokens": { method: "POST", upstreamPath: "/v1/responses/input_tokens", logModel: "muse:input-tokens", isInference: false, expectsModelJson: true, adapter: "openai-responses" },
  "/responses/input_tokens": { method: "POST", upstreamPath: "/v1/responses/input_tokens", logModel: "muse:input-tokens", isInference: false, expectsModelJson: true, adapter: "openai-responses" },
  "/v1/chat/completions": { method: "POST", upstreamPath: "/v1/chat/completions", logModel: "meta-muse", isInference: true, expectsModelJson: true, adapter: "openai-chat" },
  "/chat/completions": { method: "POST", upstreamPath: "/v1/chat/completions", logModel: "meta-muse", isInference: true, expectsModelJson: true, adapter: "openai-chat" },
  "/v1/chat/completions/control": { method: "POST", upstreamPath: "/v1/chat/completions/control", logModel: "muse:chat-control", isInference: false, expectsModelJson: false, adapter: "openai-chat" },
  "/chat/completions/control": { method: "POST", upstreamPath: "/v1/chat/completions/control", logModel: "muse:chat-control", isInference: false, expectsModelJson: false, adapter: "openai-chat" },
  "/v1/chat/completions/input_tokens": { method: "POST", upstreamPath: "/v1/chat/completions/input_tokens", logModel: "muse:input-tokens", isInference: false, expectsModelJson: true, adapter: "openai-chat" },
  "/chat/completions/input_tokens": { method: "POST", upstreamPath: "/v1/chat/completions/input_tokens", logModel: "muse:input-tokens", isInference: false, expectsModelJson: true, adapter: "openai-chat" },
  "/v1/models": { method: "GET", upstreamPath: "/v1/models", logModel: "muse:models", isInference: false, expectsModelJson: false, adapter: "openai-responses" },
  "/models": { method: "GET", upstreamPath: "/v1/models", logModel: "muse:models", isInference: false, expectsModelJson: false, adapter: "openai-responses" },
  "/v1/embeddings": { method: "POST", upstreamPath: "/v1/embeddings", logModel: "muse:embeddings", isInference: false, expectsModelJson: true, adapter: "openai-responses" },
  "/embeddings": { method: "POST", upstreamPath: "/v1/embeddings", logModel: "muse:embeddings", isInference: false, expectsModelJson: true, adapter: "openai-responses" },
  "/v1/audio/transcriptions": { method: "POST", upstreamPath: "/v1/audio/transcriptions", logModel: "muse:audio", isInference: false, expectsModelJson: false, adapter: "openai-responses" },
  "/audio/transcriptions": { method: "POST", upstreamPath: "/v1/audio/transcriptions", logModel: "muse:audio", isInference: false, expectsModelJson: false, adapter: "openai-responses" },
};

export interface MusePassthroughContext {
  readonly config: OcxConfig;
  readonly policy: RequestPolicyView;
  readonly draining: boolean;
  readonly server?: Parameters<typeof disableResponsesRequestTimeout>[1];
  readonly requestMetrics?: RequestMetricsRecorder;
}

interface MuseRouteMatch {
  readonly method: "GET" | "POST";
  readonly subPath: string;
  readonly originRootModels: boolean;
  readonly targetUrl: URL;
  readonly logModel: string;
  readonly isInference: boolean;
  readonly expectsModelJson: boolean;
  readonly adapter: "openai-responses" | "openai-chat";
}

function refuse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { message: `opencodex: ${message}`, type: "invalid_request_error", code: status } }), {
    status,
    headers: { "content-type": "application/json; charset=UTF-8", ...headers },
  });
}

function accountChoiceRefusal(choice: Exclude<MuseAccountChoice, { kind: "account" }>): Response {
  switch (choice.kind) {
    case "provider-disabled":
      return refuse(403, "Meta Muse provider is disabled on this hub");
    case "pool-empty":
      return refuse(503, "no Meta Muse OAuth account is configured on this hub");
    case "pool-unavailable":
      return refuse(503, "every Meta Muse OAuth account is paused or requires reauthentication");
    case "pool-exhausted":
      return refuse(429, "every Meta Muse OAuth account is cooling down or exhausted", {
        "retry-after": String(choice.retryAfterSeconds),
      });
  }
}

function resolveMuseOrigin(config: OcxConfig): string {
  const row = config.providers[MUSE_PROVIDER_ID];
  if (!row?.baseUrl) return CANONICAL_META_API_ORIGIN;
  try {
    const parsed = new URL(row.baseUrl);
    if (parsed.username || parsed.password) return CANONICAL_META_API_ORIGIN;
    if (row.allowPrivateNetwork === true && parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) {
      return parsed.origin;
    }
    if (parsed.protocol === "https:" && parsed.origin === CANONICAL_META_API_ORIGIN) {
      return CANONICAL_META_API_ORIGIN;
    }
  } catch {
    // Fall back to canonical endpoint on unparseable configuration.
  }
  return CANONICAL_META_API_ORIGIN;
}

function rawRequestPathname(rawUrl: string): string {
  const withoutOrigin = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, "");
  const queryIdx = withoutOrigin.search(/[?#]/);
  return queryIdx === -1 ? withoutOrigin : withoutOrigin.slice(0, queryIdx);
}

/** Whether `pathname` is a root-relative `/muse-code/*` product path forwarded by this pass-through. */
export function isMuseCodeProductPath(pathname: string): boolean {
  return pathname === "/muse-code/search" || pathname === "/muse-code/browser_open";
}

/** Reject dot segments, double slashes, backslashes, control bytes, or encoded traversal inside `/muse` or `/muse-code`. */
export function hasUnsafeMusePathSequence(rawPathname: string): boolean {
  if (!rawPathname.startsWith("/muse/") && !rawPathname.startsWith("/muse-code/")) return true;
  if (rawPathname.includes("//") || rawPathname.includes("\\")) return true;
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(rawPathname)) return true;
  if (/[\u0000-\u001f\u007f]/.test(rawPathname)) return true;
  if (/%2e|%2f|%5c|%00/i.test(rawPathname)) return true;
  return false;
}

function classifyMuseRoute(
  req: Request,
  config: OcxConfig,
): MuseRouteMatch | { kind: "not-found" } | { kind: "method-not-allowed"; allow: string; originRootModels: boolean } {
  const rawPathname = rawRequestPathname(req.url);
  if (hasUnsafeMusePathSequence(rawPathname)) return { kind: "not-found" };
  const url = new URL(req.url);
  if (hasUnsafeMusePathSequence(url.pathname)) return { kind: "not-found" };

  const apiOrigin = resolveMuseOrigin(config);

  const expectMethod = (
    allowed: "GET" | "POST",
    subPath: string,
    originRootModels: boolean,
    targetUrl: URL,
    logModel: string,
    isInference: boolean,
    expectsModelJson: boolean,
    adapter: "openai-responses" | "openai-chat",
  ): MuseRouteMatch | { kind: "method-not-allowed"; allow: string; originRootModels: boolean } => {
    if (req.method !== allowed) return { kind: "method-not-allowed", allow: allowed, originRootModels };
    return { method: allowed, subPath, originRootModels, targetUrl, logModel, isInference, expectsModelJson, adapter };
  };

  if (url.pathname.startsWith("/muse-code/")) {
    const product = MUSE_CODE_PRODUCT_ENDPOINTS[url.pathname];
    if (!product) return { kind: "not-found" };
    return expectMethod(
      product.method,
      url.pathname,
      url.pathname === MUSE_CODE_MODELS_PATH,
      new URL(`${apiOrigin}${url.pathname}`),
      product.logModel,
      false,
      false,
      "openai-responses",
    );
  }

  const subPath = url.pathname.slice("/muse".length);
  const subRoute = MUSE_SUBPATH_ROUTES[subPath];
  if (subRoute) {
    return expectMethod(
      subRoute.method,
      subPath,
      false,
      new URL(`${apiOrigin}${subRoute.upstreamPath}`),
      subRoute.logModel,
      subRoute.isInference,
      subRoute.expectsModelJson,
      subRoute.adapter,
    );
  }

  const product = MUSE_CODE_PRODUCT_ENDPOINTS[subPath];
  if (product) {
    return expectMethod(
      product.method,
      subPath,
      false,
      new URL(`${apiOrigin}${subPath}`),
      product.logModel,
      false,
      false,
      "openai-responses",
    );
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

function observeMusePayload(
  payload: unknown,
  logCtx: RequestLogContext,
  accountId: string,
  writerGeneration: number,
): void {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const rec = payload as Record<string, unknown>;
  const responseObj = rec.response && typeof rec.response === "object" && !Array.isArray(rec.response)
    ? rec.response as Record<string, unknown>
    : undefined;
  const usage = usageFromResponsesPayload(responseObj?.usage) ?? usageFromResponsesPayload(rec.usage);
  if (usage) logCtx.usage = usage;

  if (hasPassiveAccountQuota(MUSE_PROVIDER_ID) && isMuseSubscriptionUsagePayload(payload)) {
    const quota = parseMuseSubscriptionUsage(payload);
    if (quota) recordPassiveAccountQuota(MUSE_PROVIDER_ID, accountId, quota, writerGeneration);
  }
}

function buildOutgoingHeaders(source: Headers, upstreamApiKey: string): Headers {
  const headers = messagesEndToEndHeaders(source, true);
  for (const name of [...headers.keys()]) {
    if (
      name === "authorization"
      || name === "cookie"
      || name === "x-api-key"
      || name === "x-affinity"
      || name.startsWith("x-opencodex-")
    ) {
      headers.delete(name);
    }
  }
  headers.set("authorization", `Bearer ${upstreamApiKey}`);
  return headers;
}

function hasBrowserFetchHeaders(req: Request): boolean {
  return req.headers.has("origin") || [...req.headers.keys()].some(name => name.startsWith("sec-fetch-"));
}

async function peekUpstreamErrorBody(
  upstream: ExactResponse,
): Promise<{
  kind: "decoded";
  raw: Uint8Array<ArrayBuffer>;
  decoded: Uint8Array | null;
} | {
  kind: "overflow";
  stream: ReadableStream<Uint8Array>;
}> {
  const peek = await readBoundedPrefix(upstream.body, MAX_RETRY_ERROR_PEEK_BYTES + 1);
  if (peek.prefix.byteLength <= MAX_RETRY_ERROR_PEEK_BYTES) {
    const raw = Uint8Array.from(peek.prefix);
    const decoded = await decodeBoundedPayload(
      peek.prefix,
      upstream.headers.get("content-encoding"),
      MAX_RETRY_ERROR_PEEK_BYTES,
    );
    return { kind: "decoded", raw, decoded };
  }
  return { kind: "overflow", stream: peek.stream };
}

function parseJsonObjectSafe(bytes: Uint8Array | null): Record<string, unknown> | null {
  if (!bytes || bytes.byteLength === 0) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Handle one native Muse Code CLI request on `/muse/*` or origin-root `/muse-code/*`. */
export async function handleMusePassthrough(req: Request, ctx: MusePassthroughContext): Promise<Response> {
  const { config, policy } = ctx;
  const arrivedAt = Date.now();
  const refuseLocal = (status: number, message: string, headers: Record<string, string> = {}): Response => {
    if (ctx.requestMetrics && status >= 400) {
      ctx.requestMetrics.recordFinalRequest({
        protocol: "muse",
        status,
        durationMs: Math.max(0, Date.now() - arrivedAt),
        failureCause: status === 499 ? "client-cancelled" : "local-refusal",
      });
    }
    return refuse(status, message, headers);
  };

  const route = classifyMuseRoute(req, config);
  if ("kind" in route) {
    if (route.kind === "not-found") return refuseLocal(404, "unknown Meta Muse pass-through path");
    if (hasBrowserFetchHeaders(req)) {
      return refuseLocal(403, "the Meta Muse pool serves only native Muse Code CLI requests");
    }
    const authorization = req.headers.get("authorization") ?? "";
    if (
      isApiAuthRequired(policy)
      && ((!route.originRootModels && !/^Bearer \S+$/i.test(authorization)) || !resolveApiAuth(req, policy))
    ) {
      return refuseLocal(401, "opencodex API key required for /muse pass-through");
    }
    if (!isApiAuthRequired(policy) && !isLoopbackRequestHost(req.headers.get("Host"))) {
      return refuseLocal(403, "non-loopback Host header rejected");
    }
    return refuseLocal(405, `Meta Muse ${route.allow} endpoint only`, { allow: route.allow });
  }
  if (ctx.draining) return refuseLocal(503, "hub is restarting");

  const authorization = req.headers.get("authorization") ?? "";
  if (isApiAuthRequired(policy) && !route.originRootModels && !/^Bearer \S+$/i.test(authorization)) {
    return refuseLocal(401, "opencodex Bearer API key required in Authorization header");
  }
  const admission: DataPlaneAdmission | null = resolveApiAuth(req, policy);
  if (!admission) return refuseLocal(401, "opencodex API key required for /muse pass-through");
  if (!isApiAuthRequired(policy) && !isLoopbackRequestHost(req.headers.get("Host"))) {
    return refuseLocal(403, "non-loopback Host header rejected");
  }

  const keyEntry = admission.kind === "configured" ? config.apiKeys?.find(entry => entry.id === admission.keyId) : undefined;
  if (!scopeAllowsProvider(resolveAdmissionModelScope(config, admission), MUSE_PROVIDER_ID)) {
    return refuseLocal(403, "this opencodex key may not use the Meta Muse pool");
  }
  if (hasBrowserFetchHeaders(req)) {
    return refuseLocal(403, "the Meta Muse pool serves only native Muse Code CLI requests");
  }
  const userAgent = req.headers.get("user-agent") ?? "";
  if (!MUSE_CLI_UA_PATTERN.test(userAgent)) {
    return refuseLocal(403, "the Meta Muse pool serves only genuine Muse Code CLI clients");
  }
  if (!nativeHarnessOnly()) {
    return refuseLocal(503, "the /muse pass-through requires nativeHarnessOnly on this hub");
  }

  if (route.method === "POST" && museUploadsInFlight >= museMaxConcurrentUploads) {
    return refuseLocal(503, "too many Meta Muse uploads are in flight; retry");
  }

  const logCtx: RequestLogContext = {
    model: route.logModel,
    provider: MUSE_PROVIDER_ID,
    ...(ctx.requestMetrics ? { requestMetricsRecorder: ctx.requestMetrics } : {}),
    metricsProtocol: "muse",
    route: "/muse",
    ...admissionFields(admission),
  };
  const lease = tryAdmitTurn(undefined, req.signal, logCtx);
  if (!lease) return refuseLocal(503, "hub is at its active-turn limit or restarting");

  let uploadSlotHeld = false;
  if (route.method === "POST") {
    museUploadsInFlight += 1;
    uploadSlotHeld = true;
  }
  const releaseUploadSlot = () => {
    if (!uploadSlotHeld) return;
    uploadSlotHeld = false;
    museUploadsInFlight -= 1;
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
        uploadAbort.abort(new Error("muse upload deadline"));
      }, museUploadDeadlineMs);
      let bytes: Uint8Array<ArrayBuffer> | null;
      try {
        bytes = await readBoundedRequestBytes(req, MAX_MUSE_REQUEST_BYTES, uploadAbort.signal, {
          chunkIdleTimeoutMs: Math.min(60_000, museUploadDeadlineMs),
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
      const decodedResult = await decodeRelayTransportBody(req, bytes, MAX_MUSE_REQUEST_BYTES);
      bytes = null;
      if (!decodedResult.ok) return refuseLocal(decodedResult.status, decodedResult.message);
      requestBytes = decodedResult.bytes;
      relayDecoded = decodedResult.decoded;
    }

    const affinityHeader = extractMuseAffinityHeader(req.headers);
    const providerRow = config.providers[MUSE_PROVIDER_ID];
    const initialChoice = chooseMuseAccount(providerRow, affinityHeader);
    if (initialChoice.kind !== "account") {
      const choiceResp = accountChoiceRefusal(initialChoice);
      ctx.requestMetrics?.recordFinalRequest({
        protocol: "muse",
        status: choiceResp.status,
        durationMs: Math.max(0, Date.now() - arrivedAt),
        failureCause: "local-refusal",
      });
      return choiceResp;
    }

    const modelCheck = route.expectsModelJson
      ? await extractModelReadOnly(requestBytes, req.headers.get("content-encoding"))
      : undefined;
    if (modelCheck?.kind === "duplicate") {
      return refuseLocal(400, "request body must not contain duplicate top-level model fields");
    }
    const extractedModel = modelCheck?.model;
    const denial = admissionScopeDenial(config, admission, extractedModel, {
      providerName: MUSE_PROVIDER_ID,
      modelId: extractedModel,
    });
    if (denial) {
      ctx.requestMetrics?.recordFinalRequest({
        protocol: "muse",
        status: denial.status,
        durationMs: Math.max(0, Date.now() - arrivedAt),
        failureCause: "local-refusal",
      });
      return denial;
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
      prefix: "[muse-passthrough]",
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
        context: "Meta Muse upstream",
        allowPrivateNetwork,
        cacheTtlMs: 60_000,
      });
      pinnedAddresses = resolved.addresses;
    } catch (error) {
      failLog("unknown", error);
      settle(502);
      return responseFor(refuse(502, "Meta Muse upstream destination blocked by policy"));
    }

    const maxSends = route.isInference && keyEntry?.allowedProviders?.length
      && keyEntry.allowedProviders.every(provider => provider === MUSE_PROVIDER_ID)
      && req.headers.get("x-opencodex-max-sends") === "1"
      ? 1
      : 2;
    const triedAccountIds = new Set<string>();
    const writerGeneration = captureConfigGeneration();
    let activeChoice: Extract<MuseAccountChoice, { kind: "account" }> = initialChoice;
    let finalOutgoingHeaders: Headers | undefined;
    let nextChoice: Extract<MuseAccountChoice, { kind: "account" }> | undefined;
    let upstream: ExactResponse | undefined;
    let bufferedTerminalBody: Uint8Array<ArrayBuffer> | undefined;
    let overflowTerminalStream: ReadableStream<Uint8Array> | undefined;

    for (let attempt = 0; attempt < maxSends; attempt++) {
      if (nextChoice) {
        activeChoice = nextChoice;
        nextChoice = undefined;
      }
      triedAccountIds.add(activeChoice.account.id);
      logCtx.accountLogLabel = activeChoice.accountLogLabel;
      const outgoingHeaders = buildOutgoingHeaders(req.headers, activeChoice.account.apiKey);
      if (relayDecoded) outgoingHeaders.set("content-length", String(requestBytes.byteLength));
      finalOutgoingHeaders = outgoingHeaders;

      const inferenceAttempt = route.isInference
        ? beginInferenceAttempt(logCtx, { provider: MUSE_PROVIDER_ID, model: inferredModel, adapter: route.adapter })
        : undefined;
      inferenceAttempt?.seal(activeChoice.accountLogLabel);

      const retryAfterFailure = (error: unknown, phase: "unknown" | "body", reusedSocket?: boolean): Response | null => {
        const cancelled = req.signal.aborted || controller.signal.aborted;
        if (phase === "unknown" && inferenceAttempt?.attempt.sendCount) inferenceAttempt.attempt.failureCause = "transport-ambiguous";
        failLog(phase, error, reusedSocket);
        if (!cancelled && !isDraining() && attempt + 1 < maxSends) {
          const sibling = chooseMuseAccount(providerRow, null, triedAccountIds);
          if (sibling.kind === "account") {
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
        return responseFor(isDraining()
          ? refuse(503, "hub is restarting")
          : cancelled
            ? refuse(499, "request cancelled")
            : phase === "body"
              ? refuse(502, "Meta Muse upstream response failed")
              : refuse(503, "could not reach Meta Muse upstream"));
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
            context: "Meta Muse upstream",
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
          return responseFor(refuse(502, "Meta Muse upstream destination blocked by policy"));
        }
        const response = retryAfterFailure(error, "unknown");
        if (response) return response;
        continue;
      }

      upstreamStatus = upstream.status;
      notePendingUpstreamResponseHeaders(logCtx, upstream.headers, inferenceAttempt?.attempt);

      if (upstream.status === 429) {
        recordMuse429Cooldown(activeChoice.account.id, upstream.headers);
        forgetMuseAffinity(affinityHeader);
      } else if (upstream.status === 401) {
        recordMuseAuthFailureCooldown(activeChoice.account.id, activeChoice.account.apiKey);
        forgetMuseAffinity(affinityHeader);
      } else if (upstream.status === 403 || upstream.status === 402) {
        let peekResult: Awaited<ReturnType<typeof peekUpstreamErrorBody>>;
        try {
          peekResult = await peekUpstreamErrorBody(upstream);
        } catch (error) {
          void upstream.body.cancel().catch(() => {});
          const response = retryAfterFailure(error, "body", upstream.reusedSocket);
          if (response) return response;
          continue;
        }
        if (peekResult.kind === "overflow") {
          overflowTerminalStream = peekResult.stream;
          break;
        }
        bufferedTerminalBody = peekResult.raw;
        if (upstream.status === 403) {
          const parsed403 = parseJsonObjectSafe(peekResult.decoded);
          if (parsed403 && isMetaMusePlanRefusal(403, parsed403)) {
            recordMuseAuthFailureCooldown(activeChoice.account.id, activeChoice.account.apiKey);
            forgetMuseAffinity(affinityHeader);
          } else {
            // Preserve non-plan 403 refusals (for example content moderation) without failing over to sibling accounts.
            break;
          }
        } else if (peekResult.decoded && isMuseBudgetExhausted402(402, peekResult.decoded)) {
          parkMuseAccountUntilNextMonthUtc(activeChoice.account.id);
          forgetMuseAffinity(affinityHeader);
        } else {
          // Non-budget 402 passes through unchanged without sibling failover.
          break;
        }
      }

      if (
        attempt + 1 < maxSends
        && RETRYABLE_PRE_OUTPUT_STATUSES.has(upstream.status)
        && !req.signal.aborted
        && !controller.signal.aborted
      ) {
        const siblingAvailable = chooseMuseAccount(providerRow, null, triedAccountIds);
        if (siblingAvailable.kind === "account") {
          if (!bufferedTerminalBody) void upstream.body.cancel().catch(() => {});
          bufferedTerminalBody = undefined;
          overflowTerminalStream = undefined;
          inferenceAttempt?.finish(upstream.status);
          nextChoice = siblingAvailable;
          upstream = undefined;
          continue;
        }
      }
      break;
    }
    requestBytes = new Uint8Array(0);

    if (!upstream) {
      settle(503);
      return responseFor(refuse(503, "could not reach Meta Muse upstream"));
    }

    if (upstream.status >= 200 && upstream.status < 300) {
      rememberMuseAffinity(affinityHeader, activeChoice.account.id);
    }

    const responseMask = createPassthroughMask(
      finalOutgoingHeaders ?? buildOutgoingHeaders(req.headers, activeChoice.account.apiKey),
      activeChoice.account.apiKey,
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
          : refuse(502, "Meta Muse upstream response failed"));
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
        upstream.headers.get("content-type"),
        upstream.headers.get("content-encoding"),
        MAX_OBSERVED_JSON_USAGE_BYTES,
        payload => observeMusePayload(payload, logCtx, activeChoice.account.id, writerGeneration),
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

    const recordMuseFirstOutput = upstream.status >= 200 && upstream.status < 300;
    let firstOutputSeen = false;
    const reusedSocket = upstream.reusedSocket;
    const response = responseFor(new Response(
      createSettledPassthroughBody({
        source,
        settle,
        onChunk: chunk => {
          if (recordMuseFirstOutput && !firstOutputSeen && chunk.byteLength > 0) {
            firstOutputSeen = true;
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
