/**
 * Antigravity CLI pass-through: `agy` with `CLOUD_CODE_URL=<hub>/agy` talks to Google through the hub.
 *
 * The hub forwards each Cloud Code call exactly as agy sent it: method, `v1internal` path, query,
 * every end-to-end header (agy's own `User-Agent` included) and the request bytes. It changes one
 * thing, the bearer, to a pooled account's token; that swap is the load balancing. It strips only
 * what agy did not send to Google: the `/agy` prefix, the `X-OpenCodex-API-Key` hub key (a loopback
 * relay adds it, because agy cannot; the key is never in the URL), hop-by-hop framing, Host, and the headers the hub's own ingress proxies add.
 * Google's answer, errors and SSE streams included, returns with its status and bytes unchanged.
 *
 * Same-account pass-through for agy (`agy-passthrough-send.ts`): no account failover mid-request
 * (the body names its account's project) and no translation, with at most one bounded resend when
 * Google returns an unstarted headers-only HTTP 503 (`upstream-declined`). The lane serves only
 * while `nativeHarnessOnly` is on, because only then does the hub itself send Google nothing faked.
 * `agy-passthrough-accounts.ts` owns the account choice.
 */
import { createHash, randomInt } from "node:crypto";
import { promisify } from "node:util";
import { brotliDecompress, gunzip, inflate, zstdDecompress } from "node:zlib";
import { admissionFields, isLoopbackHostname, resolveDataPlaneAdmissionSecret, withRequestAttribution, type DataPlaneAdmission } from "./auth-cors";
import { admissionScopeDenial, resolveAdmissionModelScope, scopeAllowsProvider } from "./admission-model-scope";
import { createPassthroughMask, maskNonOkPassthroughBody, scrubbedPassthroughHeaders } from "./passthrough-response-scrub";
import { resolvePublicAddresses } from "../lib/destination-policy";
import { logUnlabelledGenerateShape, type JsonScanners } from "./agy-unlabelled-shape";
import { observeAgyUsage } from "./agy-passthrough-usage";
import { withBodyHarnessSession, withHubWorkloadOperation } from "./request-attribution";
import { decodeRelayTransportBody, readBoundedRequestBytes, RELAY_BODY_ENCODING_HEADER } from "./index/bounded-request";
import { withRequestLogId } from "./index/startup-warnings";
import { inboundBodyBudget, type InboundBodyLease } from "./inbound-body-budget";
import { inferenceRefused, isDraining, tryAdmitTurn } from "./lifecycle";
import { messagesEndToEndHeaders } from "./messages-native-integrity";
import { disableResponsesRequestTimeout } from "./responses/fetch-helpers";
import { beginInferenceAttempt } from "./inference/attempt";
import { addFinalRequestLog, nextRequestLogId, noteAttemptSend, notePendingUpstreamResponseHeaders, recordFirstOutput, type RequestLogContext } from "./request-log";
import type { RequestMetricsRecorder } from "./request-metrics";
import { attributePhysicalAttempt } from "./request-log-failure-attribution";
import { decodeRequestBody } from "./request-decompress";
import { noteAttemptProviderErrorType, recordUpstreamProviderErrorDetail } from "./request-log-failure-detail";
import {
  agyReadingShowsCapacity, agySpentHoldSeconds, agyWarmPinTransientWaitMs, AGY_WARM_PIN_TRANSIENT_WAIT_MAX_MS, AGY_WARM_PIN_TRANSIENT_WAIT_MIN_BYTES, beginAgyAccountInFlight, chooseAgy503RetryAccount, chooseAgyAccount, chooseAgyRecheckAccount, chooseAlternateAgyOwnerOnRefreshFailure, confirmAgyDetourHome, extendAgyHold, isAgyRecheckDue, spentGeminiLabels, learnAgyAccountProject, noteAgyDetourForSession, noteAgySent, rebindAgyFallbackAccount, releaseAgyHold, remainingAgyHoldSeconds,
  type AgyAccountChoice, type AgyAccountDecisionMeta,
} from "./agy-passthrough-accounts";
import {
  createSettledPassthroughBody,
  DEFAULT_AGY_RPC_HEADER_TIMEOUT_MS,
  logPassthroughUpstreamFailure,
  PassthroughEgressPolicyError,
  resolveAndSendExactly,
  type ExactResponse,
} from "./agy-passthrough-send";
import { forceRefreshOAuthAccessSnapshot, getValidAccessSnapshotForAccount } from "../oauth";
import { rotateGenericOAuthAccountOn429 } from "../oauth/generic-account-failover";
import { extractProjectId } from "../oauth/google-antigravity";
import { parseRetryAfterMs } from "../combos";
import { oauthAccountLogLabel } from "../codex/account-label";
import type { ClaudeRequestShape } from "./claude-request-shape";
import { nativeHarnessOnly } from "../lib/native-harness";
import { recordPoolSeatRelease } from "../lib/pool-seat-release";
import { readBoundedResponseBody } from "../lib/bounded-body";
import { deriveRequestFailureCause } from "../lib/request-failure-attribution";
import { authorizeResend } from "../lib/request-resend-gate";
import {
  REPLAY_REFUSAL_NO_RETRY_HEADER,
  REPLAY_REFUSAL_NO_RETRY_VALUE,
  RETRY_AFTER_CEILING_MS,
  retryBackoffDelayMs,
  sleepWithAbort,
} from "../lib/upstream-retry";
import { ANTIGRAVITY_OAUTH_STORE_KEY } from "../providers/antigravity-quota-identity";
import { PROVIDER_REGISTRY } from "../providers/registry";
import { observedAntigravityAccountQuota, recordPassiveAccountQuota } from "../providers/quota/account-cache";
import { antigravityLoginIdentity } from "../providers/antigravity-quota-identity";
import { getAccountCredential, markAccountNeedsReauthIfGeneration } from "../oauth/store";
import { classifyAntigravityRefusal } from "../adapters/antigravity-refusal";
import { extractGoogleRetryAfterSeconds, isQuotaExhaustedBody, isTransientRateLimitBody } from "../adapters/google-errors";
import { antigravityQuotaFromRelayedAnswer } from "../providers/quota/antigravity";
import { captureConfigGeneration } from "../lib/state-store-sweeper";
import type { OcxConfig, OcxProviderConfig } from "../types";

const MAX_AGY_REQUEST_BYTES = 32 * 1024 * 1024;
/**
 * How long an admitted `/agy` request may spend uploading its body. A turn is taken before the
 * read so a hub drain waits for an upload already in flight; this deadline bounds that wait well
 * inside the hub's 240 s shutdown deadline, after which the drain aborts held turns itself.
 */
const AGY_UPLOAD_DEADLINE_MS = 120_000;
let agyUploadDeadlineMs = AGY_UPLOAD_DEADLINE_MS;
/** Test-only: shrink the upload deadline so a stalled-upload case does not wait two minutes. */
export function setAgyUploadDeadlineMsForTests(value: number | undefined): void {
  agyUploadDeadlineMs = value ?? AGY_UPLOAD_DEADLINE_MS;
}
/**
 * Uploads allowed to hold a turn at once, kept well below the 1,024-turn gate so a burst of slow
 * uploads cannot occupy every slot and refuse unrelated inference. Small non-generation RPCs bypass
 * this bulk-upload cap so control calls never starve behind large prompt uploads.
 */
const MAX_CONCURRENT_AGY_UPLOADS = 192;
const AGY_CONTROL_RPC_MAX_DECLARED_BYTES = 16 * 1024;
const AGY_DEFAULT_UPLOAD_RESERVE_BYTES = 4 * 1024 * 1024;
let agyMaxConcurrentUploads = MAX_CONCURRENT_AGY_UPLOADS;
let agyUploadsInFlight = 0;
/** Test-only: shrink the concurrent-upload bound so the refusal is reachable in one test. */
export function setAgyMaxConcurrentUploadsForTests(value: number | undefined): void {
  agyMaxConcurrentUploads = value ?? MAX_CONCURRENT_AGY_UPLOADS;
}
/** Bound on a relayed answer copied for reading; a larger one is not read (agy still gets it whole). */
const MAX_OBSERVED_ANSWER_BYTES = 4 * 1024 * 1024;
const MAX_AGY_503_SENDS = 2;
const MAX_AGY_WARM_503_SENDS = 3;
const AGY_503_RETRY_BASE_DELAY_MS = 400;
const AGY_DISCARDED_ERROR_BYTES = 16_384;
const AGY_DISCARDED_ERROR_READ_MS = 1_000;
const AGY_503_RETRY_MAX_DELAY_MS = 5_000;
/** agy's own quota calls; Google's answers to them are this pool's only quota reading. */
const QUOTA_METHODS = new Set(["retrieveUserQuotaSummary", "fetchAvailableModels"] as const);
type QuotaMethod = typeof QUOTA_METHODS extends Set<infer M> ? M : never;
const isQuotaMethod = (method: string): method is QuotaMethod => QUOTA_METHODS.has(method as QuotaMethod);

/** The sign-in a pooled slot holds now; undefined when the slot is gone or has no credential. */
function agyLogin(accountId: string): string | undefined {
  const credential = getAccountCredential(ANTIGRAVITY_OAUTH_STORE_KEY, accountId);
  return credential ? antigravityLoginIdentity(accountId, credential) : undefined;
}
const CLOUD_CODE_METHOD = /^\/v1internal:[A-Za-z]+$/;
/**
 * Read-only Cloud Code REST endpoints (`JetskiService`) that `agy` calls with HTTP GET rather than
 * `POST /v1internal:<rpc>`. Kept as a closed allowlist so unknown paths (including stale keyed URLs)
 * still fail closed with a local 404.
 */
const CLOUD_CODE_GET_PATH = /^\/v1internal\/(?:cascadeNuxes|buildWithGooglePlugins|webDocsOptions|agentPlugins(?:\/[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*)?)$/;
/** Generation calls always carry their account's project; refusing a project-less one keeps them off rotation. */
const PROJECT_REQUIRED = /^\/v1internal:(?:streamGenerateContent|generateContent|countTokens)$/;
/** The generation calls whose body should name an agy session. */
const GENERATE_METHOD = /^\/v1internal:(?:streamGenerateContent|generateContent)$/;
/** agy's mode for a monitoring generate call, which carries no session (agy sets none on it). */
const MONITORING_REQUEST_TYPE = "agent_monitoring";
/** A `requestType` string token longer than this is not a mode: 32 characters, each possibly spelled `\uXXXX`. */
const MAX_REQUEST_TYPE_TOKEN_BYTES = 32 * 6;
/**
 * How far past the point where project and session are settled the walk looks for `requestType`. agy writes it
 * after `request` among short scalars (`model`, `userAgent`, `requestId`), so a few hundred bytes reach it; a
 * `requestType` further out is left unread and the call keeps the hub's own label.
 */
export const REQUEST_TYPE_SEARCH_BYTES = 4096;
/**
 * The workload operation of a background call that names no session, so each class can be filtered on its own:
 * the account and sign-in calls, the quota and model-list reads, and trajectory analytics.
 */
const SESSIONLESS_OPERATIONS: Readonly<Record<string, string>> = {
  "/v1internal:loadCodeAssist": "account",
  "/v1internal:onboardUser": "account",
  "/v1internal:fetchUserInfo": "account",
  "/v1internal:retrieveUserQuotaSummary": "quota",
  "/v1internal:fetchAvailableModels": "models",
  "/v1internal:recordTrajectoryAnalytics": "analytics",
};
/** Read-only Cloud Code control RPCs safe to retry once on a pre-header transport reset. */
const IDEMPOTENT_CONTROL_METHODS: ReadonlySet<string> = new Set([
  "/v1internal:loadCodeAssist",
  "/v1internal:fetchAvailableModels",
  "/v1internal:retrieveUserQuotaSummary",
  "/v1internal:fetchUserInfo",
  "/v1internal:fetchAdminControls",
  "/v1internal:listExperiments",
]);
const AGY_USER_AGENT = /^antigravity\/cli\//;
const REGISTRY_ORIGIN = new URL(PROVIDER_REGISTRY.find(entry => entry.id === ANTIGRAVITY_OAUTH_STORE_KEY)!.baseUrl).origin;

export interface AgyPassthroughContext {
  readonly config: OcxConfig;
  readonly draining: boolean;
  readonly server?: Parameters<typeof disableResponsesRequestTimeout>[1];
  readonly requestMetrics?: RequestMetricsRecorder;
}

const GOOGLE_STATUS: Record<number, string> = {
  400: "FAILED_PRECONDITION", 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 404: "NOT_FOUND",
  405: "METHOD_NOT_ALLOWED", 408: "DEADLINE_EXCEEDED", 413: "INVALID_ARGUMENT", 415: "INVALID_ARGUMENT",
  429: "RESOURCE_EXHAUSTED", 499: "CANCELLED", 502: "UNAVAILABLE", 503: "UNAVAILABLE",
};

/** A refusal in Google's own error shape, so agy shows the message; it never reaches Google. */
function refuse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { code: status, message: `opencodex: ${message}`, status: GOOGLE_STATUS[status] } }), {
    status, headers: { "content-type": "application/json; charset=UTF-8", ...headers },
  });
}

type AgyUploadTimeoutCause = "queue" | "total" | "body-idle";
export type AgyRelayEncodingLabel = "gzip" | "zstd" | "identity" | "other";
export type AgyContentEncodingLabel = "gzip" | "deflate" | "br" | "zstd" | "identity" | "other";

export interface AgyRelayUploadTelemetry {
  readonly relayDecoded: boolean;
  readonly relayEncoding: AgyRelayEncodingLabel | "none";
  readonly contentEncoding?: AgyContentEncodingLabel;
  readonly wireBytes: number;
  readonly decodedBytes: number;
}

interface AgyRefusalUploadMetadata {
  readonly relayEncoding: AgyRelayEncodingLabel | null;
  readonly relayDecoded: boolean;
  readonly contentEncoding: AgyContentEncodingLabel | null;
  readonly declaredBytes: number | null;
  readonly wireBytes: number | null;
  readonly decodedBytes: number | null;
}

function classifyRelayEncoding(raw: string | null): AgyRelayEncodingLabel | null {
  const coding = raw?.trim().toLowerCase();
  if (!coding) return null;
  if (coding === "gzip" || coding === "x-gzip") return "gzip";
  if (coding === "zstd") return "zstd";
  if (coding === "identity") return "identity";
  return "other";
}

function classifyContentEncoding(raw: string | null): AgyContentEncodingLabel | null {
  const coding = raw?.trim().toLowerCase();
  if (!coding) return null;
  if (coding === "gzip" || coding === "x-gzip") return "gzip";
  if (coding === "deflate") return "deflate";
  if (coding === "br") return "br";
  if (coding === "zstd") return "zstd";
  if (coding === "identity") return "identity";
  return "other";
}

function agyOperationName(methodPath: string): string {
  if (methodPath.startsWith("/v1internal:")) return methodPath.slice("/v1internal:".length);
  if (methodPath.startsWith("/v1internal/agentPlugins/")) return "agentPlugins";
  return methodPath.slice("/v1internal/".length);
}

/**
 * One line per refusal this lane decides before sending Google anything, so an episode can be
 * attributed from the record instead of from a response body's byte count. It carries no request
 * path, no body, and no account. `stage` separates a refusal that never admitted a turn from one
 * that fails after admission, because both can report `reason: "draining"`. Closed-enum encoding
 * state and byte counts make relay compression observable without echoing raw headers. An upload
 * deadline also names when body reading started and which timer ended the upload.
 */
function logLocalRefusal(
  requestId: string, status: number, reason: string, arrivedAt: number, stage: "admission" | "post-admission",
  uploadMeta: AgyRefusalUploadMetadata,
  upload?: { bodyReadStartMs: number | null; timeoutCause: AgyUploadTimeoutCause },
): void {
  console.warn(`[agy-passthrough] local refusal ${JSON.stringify({ request: requestId, status, reason, stage, elapsedMs: Date.now() - arrivedAt, ...uploadMeta, ...upload })}`);
}

function choiceRefusal(choice: Exclude<AgyAccountChoice, { kind: "account" }>): Response {
  switch (choice.kind) {
    case "pool-empty":
      return refuse(503, "no Antigravity account is signed in to this hub");
    case "pool-exhausted":
      return refuse(429, "every pooled Antigravity account is cooling down",
        choice.retryAfterSeconds === null ? {} : { "retry-after": String(choice.retryAfterSeconds) });
    case "project-unowned":
      return refuse(400, "this request names a Cloud Code project no pooled account owns; restart agy so it asks the hub for its project");
    case "project-account-unavailable":
      return refuse(503, "every pooled account that owns this project is paused or needs sign-in; restart agy to move to another account");
    case "recheck-idle":
      return refuse(409, "no held Antigravity account is due for a recheck");
  }
}

/**
 * `CLOUD_CODE_URL=<hub>/agy/recheck/<run id>` marks one recheck run (`chooseAgyRecheckAccount`); agy keeps the
 * prefix on every call, and the launcher (`agy-recheck`) gives each invocation its own id.
 */
const RECHECK_PATH = /^\/recheck\/([A-Za-z0-9-]{8,64})(\/.*)$/;
/**
 * The only calls a recheck run may send: what `agy models` was seen sending live (start-up, account and quota reads).
 * Anything else, including agy's other inference and quota-changing calls, is refused before an account is chosen.
 */
function isRecheckMethod(method: string): boolean {
  return IDEMPOTENT_CONTROL_METHODS.has(method) || method === "/v1internal/cascadeNuxes";
}

/**
 * The Cloud Code method (and recheck run id) after `/agy/`: `/agy/v1internal:<method>`, an
 * allowlisted read-only `/agy/v1internal/<resource>`, or `/agy/recheck/<run id>/v1internal...`.
 * Any other first segment, a key included, is no agy path, so a credential placed in the URL is
 * refused locally and never examined.
 */
function splitAgyPath(pathname: string): { method: string; recheckRun: string | undefined } | undefined {
  if (!pathname.startsWith("/agy/")) return undefined;
  const rest = pathname.slice("/agy/".length);
  if (rest.startsWith("v1internal:") || rest.startsWith("v1internal/")) return { method: `/${rest}`, recheckRun: undefined };
  const recheck = RECHECK_PATH.exec(`/${rest}`);
  return recheck ? { method: recheck[2]!, recheckRun: recheck[1] } : undefined;
}

const gunzipAsync = promisify(gunzip);
const inflateAsync = promisify(inflate);
const brotliDecompressAsync = promisify(brotliDecompress);
const zstdDecompressAsync = promisify(zstdDecompress);
const utf8Decoder = new TextDecoder();

function skipWs(bytes: Uint8Array, pos: number): number {
  while (pos < bytes.length) {
    const b = bytes[pos]!;
    if (b !== 0x20 && b !== 0x09 && b !== 0x0A && b !== 0x0D) break;
    pos += 1;
  }
  return pos;
}

/** Advance from an opening quote to its matching unescaped closing quote, or -1 if unterminated. */
function skipStr(buf: Buffer, start: number): number {
  if (buf[start] !== 0x22) return -1;
  let pos = start + 1;
  while (pos < buf.length) {
    const quote = buf.indexOf(0x22, pos);
    if (quote < 0) return -1;
    let backslashes = 0;
    for (let i = quote - 1; i >= pos && buf[i] === 0x5C; i -= 1) backslashes += 1;
    if ((backslashes & 1) === 0) return quote;
    pos = quote + 1;
  }
  return -1;
}

function scanStr(bytes: Uint8Array, start: number): { end: number; escaped: boolean } | null {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = skipStr(buf, start);
  if (end < 0) return null;
  const firstSlash = buf.indexOf(0x5C, start + 1);
  return { end, escaped: firstSlash !== -1 && firstSlash < end };
}

function skipVal(bytes: Uint8Array, start: number): number {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const b = buf[start];
  if (b === undefined) return -1;
  if (b === 0x22) {
    const end = skipStr(buf, start);
    return end >= 0 ? end + 1 : -1;
  }
  if (b === 0x7B || b === 0x5B) {
    let depth = 1;
    let pos = start + 1;
    while (pos < buf.length && depth > 0) {
      const ch = buf[pos]!;
      if (ch === 0x22) {
        const end = skipStr(buf, pos);
        if (end < 0) return -1;
        pos = end + 1;
        continue;
      }
      if (ch === 0x7B || ch === 0x5B) depth += 1;
      else if (ch === 0x7D || ch === 0x5D) depth -= 1;
      pos += 1;
    }
    return depth === 0 ? pos : -1;
  }
  let pos = start;
  while (pos < buf.length) {
    const ch = buf[pos]!;
    if (ch === 0x20 || ch === 0x09 || ch === 0x0A || ch === 0x0D || ch === 0x2C || ch === 0x7D || ch === 0x5D) break;
    // A quote, bracket or colon inside a bare value is malformed JSON; a member walk must not take it for a value end.
    if (ch === 0x22 || ch === 0x7B || ch === 0x5B || ch === 0x3A) return -1;
    pos += 1;
  }
  return pos > start ? pos : -1;
}

/** The byte-level JSON skippers, shared with the unlabelled-shape diagnostic. */
export const AGY_JSON_SCANNERS: JsonScanners = { skipWs, scanStr, skipVal };

interface WantedKeys {
  readonly names: readonly string[];
  readonly encoded: readonly Uint8Array[];
}
const wantKeys = (...names: string[]): WantedKeys => ({ names, encoded: names.map(name => Buffer.from(name, "utf8")) });

/** Which wanted key the string token at `keyStart` spells: its index, -1 for none, -2 for an unreadable escape. */
function wantedIndex(bytes: Uint8Array, keyStart: number, token: { end: number; escaped: boolean }, wanted: WantedKeys): number {
  if (token.escaped) {
    try {
      const name: unknown = JSON.parse(utf8Decoder.decode(bytes.subarray(keyStart, token.end + 1)));
      return typeof name === "string" ? wanted.names.indexOf(name) : -1;
    } catch {
      return -2;
    }
  }
  const length = token.end - (keyStart + 1);
  for (let index = 0; index < wanted.encoded.length; index += 1) {
    const candidate = wanted.encoded[index]!;
    if (candidate.length !== length) continue;
    let same = true;
    for (let i = 0; i < length; i += 1) {
      if (bytes[keyStart + 1 + i] !== candidate[i]) {
        same = false;
        break;
      }
    }
    if (same) return index;
  }
  return -1;
}

/**
 * Walk the members of the JSON object whose `{` is at `start`, once, without building an AST. A member whose
 * key is in `wanted` goes to `visit(index, valueStart)`, which consumes the value and returns the position after
 * it (a nested walk is how a caller descends instead of skipping); every other value is skipped. Returns the
 * position after this object's `}`, or -1 when the object is malformed or `visit` returned -1 to stop early.
 */
function walkMembers(bytes: Uint8Array, start: number, wanted: WantedKeys, visit: (index: number, valueStart: number) => number): number {
  return bytes[start] === 0x7B ? membersFrom(bytes, start + 1, wanted, visit) : -1;
}

/** `walkMembers` resumed just after a member value at `pos`: the remaining members of that object, then its end. */
function continueMembers(bytes: Uint8Array, pos: number, wanted: WantedKeys, visit: (index: number, valueStart: number) => number): number {
  const next = skipWs(bytes, pos);
  if (bytes[next] === 0x2C) return membersFrom(bytes, next + 1, wanted, visit);
  return bytes[next] === 0x7D ? next + 1 : -1;
}

function membersFrom(bytes: Uint8Array, start: number, wanted: WantedKeys, visit: (index: number, valueStart: number) => number): number {
  let pos = start;
  while (pos < bytes.length) {
    pos = skipWs(bytes, pos);
    if (bytes[pos] === 0x7D) return pos + 1;
    const keyToken = scanStr(bytes, pos);
    if (!keyToken) return -1;
    const index = wantedIndex(bytes, pos, keyToken, wanted);
    if (index === -2) return -1;
    pos = skipWs(bytes, keyToken.end + 1);
    if (bytes[pos] !== 0x3A) return -1;
    pos = skipWs(bytes, pos + 1);
    if (pos >= bytes.length) return -1;
    const valueEnd = index >= 0 ? visit(index, pos) : skipVal(bytes, pos);
    if (valueEnd < 0) return -1;
    pos = skipWs(bytes, valueEnd);
    if (bytes[pos] === 0x2C) {
      pos += 1;
      continue;
    }
    return bytes[pos] === 0x7D ? pos + 1 : -1;
  }
  return -1;
}

/** The value at `start` when it is a non-empty string, and the position after the value (-1 when unterminated). */
function captureString(bytes: Uint8Array, start: number): { value?: string; end: number } {
  if (bytes[start] !== 0x22) return { end: skipVal(bytes, start) };
  const token = scanStr(bytes, start);
  if (!token) return { end: -1 };
  const value = decodeStringToken(bytes, start, token);
  return value ? { value, end: token.end + 1 } : { end: token.end + 1 };
}

/** The text of the string token whose opening quote is at `start`, JSON escapes decoded; undefined for a bad escape. */
function decodeStringToken(bytes: Uint8Array, start: number, token: { end: number; escaped: boolean }): string | undefined {
  if (!token.escaped) return utf8Decoder.decode(bytes.subarray(start + 1, token.end));
  try {
    const value: unknown = JSON.parse(utf8Decoder.decode(bytes.subarray(start, token.end + 1)));
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract one top-level string field from raw UTF-8 JSON bytes without constructing
 * an AST or decoding the whole request buffer into UTF-16, flagging duplicate keys.
 */
export function extractUniqueTopLevelJsonStringField(
  bytes: Uint8Array,
  field: string,
): { kind: "ok"; value: string | undefined } | { kind: "duplicate" } {
  let found: string | undefined;
  let matches = 0;
  const end = walkMembers(bytes, skipWs(bytes, 0), wantKeys(field), (_, valueStart) => {
    matches += 1;
    const captured = captureString(bytes, valueStart);
    if (captured.end < 0) return -1;
    if (matches === 1) found = captured.value;
    return captured.end;
  });
  if (matches > 1) return { kind: "duplicate" };
  if (end < 0) return { kind: "ok", value: undefined };
  return { kind: "ok", value: found };
}

/**
 * Extract one top-level string field from raw UTF-8 JSON bytes, returning undefined when absent or duplicated.
 */
export function extractTopLevelJsonStringField(bytes: Uint8Array, field: string): string | undefined {
  const result = extractUniqueTopLevelJsonStringField(bytes, field);
  return result.kind === "ok" ? result.value : undefined;
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Cloud Code writes its session id as a leading `-` and digits (`antigravitySessionId`); only the digits are kept. */
const DECIMAL_SESSION = /^-?([0-9]{1,32})$/;
const matching = (pattern: RegExp, raw: string | undefined): string | undefined => raw !== undefined && pattern.test(raw) ? raw : undefined;

const TOP_KEYS = wantKeys("project", "request", "requestType");
const TOP_MODEL_KEYS = wantKeys("project", "request", "requestType", "model");
const TOP_ACL_KEYS = wantKeys("project", "request", "requestType", "trajectoryId");
const REQUEST_KEYS = wantKeys("labels", "sessionId");
const REQUEST_WITH_SHAPE_KEYS = wantKeys("labels", "sessionId", "systemInstruction", "tools", "contents");
const LABEL_KEYS = wantKeys("trajectory_id", "cascade_id", "root_cascade_id");
const NO_KEYS = wantKeys();
const REQUEST_TYPE_KEY = wantKeys("requestType");

/**
 * One walk over the decoded body, which stops once everything this call needs is found: the `project` it names
 * for account routing, and the agy session for the hub's own log row, which agy sends no header for. The session
 * is the trajectory id in `request.labels`, else the decimal `request.sessionId` (the trajectory UUID is preferred;
 * the decimal id is used only when no trajectory id is present), else a `writeTrajectoryAcls`
 * call's top-level `trajectoryId`; the cascade id is the agent only when the root cascade is another UUID.
 * The first occurrence of each key wins. For a generate call with no session the same walk reads the top-level
 * `requestType`, and `monitoring` says it is agy's `agent_monitoring` mode. Once project and session are settled
 * the walk reads at most `REQUEST_TYPE_SEARCH_BYTES` further for `requestType`, so a large `contents` after the
 * session fields is never walked for it. Nothing else is copied out of the body.
 */
export function scanAgyBody(
  plainInput: Uint8Array,
  method: string,
  options?: { extractModel?: boolean; extractOpeningShape?: boolean },
): {
  project?: string;
  session?: string;
  agent?: string;
  monitoring?: true;
  model?: string;
  duplicateModel?: true;
  openingShape?: ClaudeRequestShape;
} {
  // Normalize once at entry so inner string/value scans avoid wrapping `Uint8Array` views per token.
  const plain = Buffer.isBuffer(plainInput)
    ? plainInput
    : Buffer.from(plainInput.buffer, plainInput.byteOffset, plainInput.byteLength);
  const acl = method === "/v1internal:writeTrajectoryAcls";
  const wantModel = options?.extractModel === true && !acl;
  const wantShape = options?.extractOpeningShape === true && !acl;
  let model: string | undefined;
  let modelMatches = 0;
  let shapeSystem = "absent";
  let shapeTools = "absent";
  let shapeFirstMessage = "absent";
  let shapeMessageCount = -1;
  let seenSystem = false;
  let seenTools = false;
  let seenContents = false;
  let requestValidForShape = false;
  let project: string | undefined;
  let projectSeen = false;
  let requestSeen = false;
  let requestDone = false;
  let aclTrajectory: string | undefined;
  let aclSeen = false;
  let labelsSeen = false;
  let labelsRead = false;
  const labelValues: (string | undefined)[] = [undefined, undefined, undefined];
  const labelSeen = [false, false, false];
  let sessionIdSeen = false;
  let sessionId: string | undefined;
  const wantRequestType = GENERATE_METHOD.test(method);
  let requestTypeSeen = false;
  let requestType: string | undefined;
  const sessionResolved = () => (labelsRead && matching(CANONICAL_UUID, labelValues[0]) !== undefined)
    || (sessionId !== undefined && DECIMAL_SESSION.test(sessionId));
  const settled = () => projectSeen && requestDone && (!acl || aclSeen);
  const satisfied = () => settled() && (!wantRequestType || requestTypeSeen || sessionResolved());
  // Where the walk stopped with only `requestType` left to find, and whether that point is inside `request`.
  let resumeAt = -1;
  let resumeInRequest = false;
  const pauseForRequestType = (end: number, inRequest: boolean): boolean => {
    if (!settled() || !wantRequestType || requestTypeSeen || sessionResolved()) return false;
    resumeAt = end;
    resumeInRequest = inRequest;
    return true;
  };
  const readRequestType = (bytes: Uint8Array, valueStart: number): number => {
    requestTypeSeen = true;
    if (!wantRequestType || bytes[valueStart] !== 0x22) return skipVal(bytes, valueStart);
    const token = scanStr(bytes, valueStart);
    if (!token) return -1;
    if (token.end - valueStart <= MAX_REQUEST_TYPE_TOKEN_BYTES) requestType = decodeStringToken(bytes, valueStart, token);
    return token.end + 1;
  };

  const visitLabel = (index: number, valueStart: number): number => {
    const captured = captureString(plain, valueStart);
    if (!labelSeen[index]) {
      labelSeen[index] = true;
      labelValues[index] = captured.value;
    }
    return captured.end;
  };
  let halted = false;
  const visitRequest = (index: number, valueStart: number): number => {
    let end: number;
    if (index === 0 && !labelsSeen) {
      labelsSeen = true;
      if (plain[valueStart] === 0x7B) {
        end = walkMembers(plain, valueStart, LABEL_KEYS, visitLabel);
        labelsRead = end >= 0;
      } else {
        end = skipVal(plain, valueStart);
      }
    } else if (index === 1 && !sessionIdSeen) {
      sessionIdSeen = true;
      const captured = captureString(plain, valueStart);
      sessionId = captured.value;
      end = captured.end;
    } else if (wantShape && index === 2 && !seenSystem) {
      end = skipVal(plain, valueStart);
      if (end < 0) return -1;
      seenSystem = true;
      if (plain[valueStart] !== 0x6E) shapeSystem = agyDigest16(plain.subarray(valueStart, end));
    } else if (wantShape && index === 3 && !seenTools) {
      end = skipVal(plain, valueStart);
      if (end < 0) return -1;
      seenTools = true;
      if (plain[valueStart] !== 0x6E) shapeTools = agyDigest16(plain.subarray(valueStart, end));
    } else if (wantShape && index === 4 && !seenContents) {
      const inspected = inspectAgyContents(plain, valueStart);
      if (inspected.end < 0) return -1;
      seenContents = true;
      if (inspected.messageCount >= 0) {
        shapeMessageCount = inspected.messageCount;
        shapeFirstMessage = inspected.firstMessage;
      }
      end = inspected.end;
    } else {
      end = skipVal(plain, valueStart);
    }
    if (end < 0) return -1;
    const shapeReady = !wantShape || (seenSystem && seenTools && seenContents);
    if (labelsSeen && (sessionIdSeen || matching(CANONICAL_UUID, labelValues[0]))) {
      requestDone = true;
      if (!wantModel && shapeReady && (satisfied() || pauseForRequestType(end, true))) {
        halted = true;
        return -1;
      }
    }
    return end;
  };
  const visitTop = (index: number, valueStart: number): number => {
    let end: number;
    if (index === 0 && !projectSeen) {
      projectSeen = true;
      const captured = captureString(plain, valueStart);
      project = captured.value;
      end = captured.end;
    } else if (index === 1 && !requestSeen) {
      requestSeen = true;
      if (plain[valueStart] === 0x7B) {
        end = walkMembers(plain, valueStart, wantShape ? REQUEST_WITH_SHAPE_KEYS : REQUEST_KEYS, visitRequest);
        if (end < 0 && !halted) {
          // Malformed request content: skip it by bracket depth, as the project lookup always did, and read no session from it.
          const skipped = skipVal(plain, valueStart);
          if (skipped >= 0) {
            labelsRead = false;
            sessionId = undefined;
            labelValues.fill(undefined);
            shapeSystem = "absent";
            shapeTools = "absent";
            shapeFirstMessage = "absent";
            shapeMessageCount = -1;
            requestValidForShape = false;
            end = skipped;
          }
        } else {
          requestValidForShape = true;
        }
        requestDone = true;
      } else {
        end = skipVal(plain, valueStart);
        requestDone = true;
      }
    } else if (index === 2 && !requestTypeSeen) {
      end = readRequestType(plain, valueStart);
    } else if (index === 3 && wantModel) {
      modelMatches += 1;
      const captured = captureString(plain, valueStart);
      if (captured.end < 0) return -1;
      if (modelMatches === 1) model = captured.value;
      end = captured.end;
    } else if (index === 3 && !aclSeen) {
      aclSeen = true;
      const captured = captureString(plain, valueStart);
      aclTrajectory = captured.value;
      end = captured.end;
    } else {
      end = skipVal(plain, valueStart);
    }
    return end < 0 || (!wantModel && (satisfied() || pauseForRequestType(end, false))) ? -1 : end;
  };
  const topEnd = walkMembers(plain, skipWs(plain, 0), acl ? TOP_ACL_KEYS : wantModel ? TOP_MODEL_KEYS : TOP_KEYS, visitTop);
  if (resumeAt >= 0) {
    // The rest of the body is read only through this bounded view, which ends the search for `requestType`.
    const bounded = plain.subarray(0, Math.min(plain.length, resumeAt + REQUEST_TYPE_SEARCH_BYTES));
    const top = resumeInRequest ? continueMembers(bounded, resumeAt, NO_KEYS, () => -1) : resumeAt;
    if (top >= 0) continueMembers(bounded, top, REQUEST_TYPE_KEY, (_, valueStart) => {
      readRequestType(bounded, valueStart);
      return -1;
    });
  }

  const trajectory = labelsRead ? matching(CANONICAL_UUID, labelValues[0]) : undefined;
  const decimal = sessionId !== undefined ? DECIMAL_SESSION.exec(sessionId)?.[1] : undefined;
  const session = trajectory ?? decimal ?? (acl ? matching(CANONICAL_UUID, aclTrajectory) : undefined);
  const cascade = labelsRead ? matching(CANONICAL_UUID, labelValues[1]) : undefined;
  const root = labelsRead ? matching(CANONICAL_UUID, labelValues[2]) : undefined;
  const agent = cascade && root && cascade.toLowerCase() !== root.toLowerCase() ? cascade : undefined;
  const monitoring = !session && requestType === MONITORING_REQUEST_TYPE;
  const duplicateModel = wantModel && modelMatches > 1;
  const openingShape: ClaudeRequestShape | undefined = wantShape && !monitoring && !duplicateModel && requestValidForShape && shapeMessageCount >= 0
    ? {
      agentId: agent ? agyDigest16(Buffer.from(agent, "utf8")) : "absent",
      parentAgentId: "absent",
      system: shapeSystem,
      tools: shapeTools,
      messageCount: shapeMessageCount,
      firstMessage: shapeFirstMessage,
    }
    : undefined;
  return {
    ...(project !== undefined ? { project } : {}),
    ...(session ? { session } : {}),
    ...(agent ? { agent } : {}),
    ...(monitoring ? { monitoring: true as const } : {}),
    ...(duplicateModel
      ? { duplicateModel: true as const }
      : wantModel && topEnd >= 0 && model !== undefined
        ? { model }
        : {}),
    ...(openingShape ? { openingShape } : {}),
  };
}

const AGY_REQUEST_KEYS = wantKeys("request");
const AGY_SHAPE_KEYS = wantKeys("systemInstruction", "tools", "contents");
const MAX_AGY_MESSAGE_COUNT = 100_000;

function agyDigest16(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 16);
}

function inspectAgyContents(plain: Buffer, start: number): { end: number; firstMessage: string; messageCount: number } {
  if (plain[start] !== 0x5B) return { end: skipVal(plain, start), firstMessage: "absent", messageCount: -1 };
  let pos = skipWs(plain, start + 1);
  let count = 0;
  let firstMessage = "absent";
  if (plain[pos] === 0x5D) {
    return { end: pos + 1, firstMessage, messageCount: 0 };
  }
  while (pos < plain.length) {
    const elemEnd = skipVal(plain, pos);
    if (elemEnd < 0) return { end: -1, firstMessage: "absent", messageCount: -1 };
    if (count === 0) firstMessage = agyDigest16(plain.subarray(pos, elemEnd));
    count += 1;
    pos = skipWs(plain, elemEnd);
    if (plain[pos] === 0x2C) {
      pos = skipWs(plain, pos + 1);
      continue;
    }
    if (plain[pos] === 0x5D) {
      return { end: pos + 1, firstMessage, messageCount: Math.min(count, MAX_AGY_MESSAGE_COUNT) };
    }
    return { end: -1, firstMessage: "absent", messageCount: -1 };
  }
  return { end: -1, firstMessage: "absent", messageCount: -1 };
}

/**
 * Extract hash-only prompt opening shape (`tools`, `systemInstruction`, `contents[0]`, message count)
 * from a Cloud Code generate body without parsing or copying prompt text into memory.
 */
export function extractAgyOpeningShape(plainInput: Uint8Array, agentId?: string): ClaudeRequestShape | undefined {
  const plain = Buffer.isBuffer(plainInput)
    ? plainInput
    : Buffer.from(plainInput.buffer, plainInput.byteOffset, plainInput.byteLength);
  let system = "absent";
  let tools = "absent";
  let firstMessage = "absent";
  let messageCount = -1;
  let requestFound = false;

  const inspectRequest = (requestStart: number): boolean => {
    if (plain[requestStart] !== 0x7B) return skipVal(plain, requestStart) >= 0;
    let seenSystem = false;
    let seenTools = false;
    let seenContents = false;
    const end = walkMembers(plain, requestStart, AGY_SHAPE_KEYS, (index, valueStart) => {
      if (index === 0 && !seenSystem) {
        const end = skipVal(plain, valueStart);
        if (end < 0) return -1;
        seenSystem = true;
        if (plain[valueStart] !== 0x6E) system = agyDigest16(plain.subarray(valueStart, end));
        return seenTools && seenContents ? -1 : end;
      }
      if (index === 1 && !seenTools) {
        const end = skipVal(plain, valueStart);
        if (end < 0) return -1;
        seenTools = true;
        if (plain[valueStart] !== 0x6E) tools = agyDigest16(plain.subarray(valueStart, end));
        return seenSystem && seenContents ? -1 : end;
      }
      if (index === 2 && !seenContents) {
        const inspected = inspectAgyContents(plain, valueStart);
        if (inspected.end < 0) return -1;
        seenContents = true;
        if (inspected.messageCount >= 0) {
          messageCount = inspected.messageCount;
          firstMessage = inspected.firstMessage;
        }
        return seenSystem && seenTools ? -1 : inspected.end;
      }
      return skipVal(plain, valueStart);
    });
    return end >= 0 || (seenSystem && seenTools && seenContents);
  };

  let requestValid = false;
  walkMembers(plain, skipWs(plain, 0), AGY_REQUEST_KEYS, (index, valueStart) => {
    if (index === 0 && !requestFound) {
      requestFound = true;
      requestValid = inspectRequest(valueStart);
      return -1;
    }
    return skipVal(plain, valueStart);
  });

  if (!requestFound || !requestValid || messageCount < 0) return undefined;
  return {
    agentId: agentId ? agyDigest16(Buffer.from(agentId, "utf8")) : "absent",
    parentAgentId: "absent",
    system,
    tools,
    messageCount,
    firstMessage,
  };
}

/** Decode a copy for reading only; null when the coding is one this lane does not read. */
export async function decodeBoundedPayload(bytes: Uint8Array, contentEncoding: string | null, maxOutputLength = MAX_AGY_REQUEST_BYTES): Promise<Uint8Array | null> {
  const coding = contentEncoding?.trim().toLowerCase();
  // Bounded: a small compressed body must not inflate past the caller's limit.
  const bound = { maxOutputLength };
  try {
    if (!coding || coding === "identity") return bytes;
    if (coding === "gzip" || coding === "x-gzip") return await gunzipAsync(bytes, bound);
    if (coding === "deflate") return await inflateAsync(bytes, bound);
    if (coding === "br") return await brotliDecompressAsync(bytes, bound);
    if (coding === "zstd") return await zstdDecompressAsync(bytes, bound);
  } catch {
    return null;
  }
  return null;
}

/**
 * Read-only view of the body, decoded once and walked once (`scanAgyBody`). The forwarded bytes stay the
 * originals; null for a content coding this lane does not read.
 */
async function agyBodyView(
  bytes: Uint8Array,
  contentEncoding: string | null,
  method: string,
): Promise<(ReturnType<typeof scanAgyBody> & { openingShape?: ClaudeRequestShape }) | null> {
  const plain = await decodeBoundedPayload(bytes, contentEncoding);
  if (plain === null) return null;
  if (plain.byteLength === 0) return {};
  const isGenerate = GENERATE_METHOD.test(method);
  const wantModel = isGenerate || method === "/v1internal:countTokens";
  const scanned = scanAgyBody(
    plain,
    method,
    wantModel ? { extractModel: true, ...(isGenerate ? { extractOpeningShape: true } : {}) } : undefined,
  );
  if (scanned.duplicateModel) return { ...scanned };
  // The shape diagnostic walks the body again, so it runs only for a generate call that names no session and
  // is not a monitoring call, whose shape is known.
  if (isGenerate && scanned.session === undefined && !scanned.monitoring) logUnlabelledGenerateShape(plain, AGY_JSON_SCANNERS);
  return scanned;
}

/** The fixed workload operation of a call that names no session, or undefined to keep the hub's own label. */
function sessionlessOperation(method: string, body: ReturnType<typeof scanAgyBody>): string | undefined {
  if (body.session !== undefined) return undefined;
  if (body.monitoring) return "monitoring";
  return SESSIONLESS_OPERATIONS[method];
}

/**
 * agy's default Cloud Code origin from the registry. An operator's `google-antigravity` row may
 * name another HTTPS origin, or an explicit `allowPrivateNetwork` loopback origin; anything else fails closed.
 */
function cloudCodeOrigin(config: OcxConfig): string | null {
  const row = config.providers[ANTIGRAVITY_OAUTH_STORE_KEY];
  if (!row?.baseUrl) return REGISTRY_ORIGIN;
  try {
    const url = new URL(row.baseUrl);
    if (url.username || url.password) return null;
    if (url.protocol === "https:") return url.origin;
    if (row.allowPrivateNetwork === true && url.protocol === "http:" && isLoopbackHostname(url.hostname)) {
      return url.origin;
    }
    return null;
  } catch {
    return null;
  }
}

/** A bounded, decoded copy of a relayed JSON answer; undefined when it is too large or not a JSON object. */
async function readRelayedJson(copy: ReadableStream<Uint8Array>, contentEncoding: string | null): Promise<Record<string, unknown> | undefined> {
  const text = await readRelayedText(copy, contentEncoding);
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** A bounded, decoded copy of a relayed answer's text; undefined when it is too large or unreadable. */
async function readRelayedText(copy: ReadableStream<Uint8Array>, contentEncoding: string | null): Promise<string | undefined> {
  const reader = copy.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_OBSERVED_ANSWER_BYTES) return undefined;
      chunks.push(value);
    }
    // The decoded copy has the same bound, so a small compressed answer cannot expand past it.
    const plain = await decodeBoundedPayload(Buffer.concat(chunks), contentEncoding, MAX_OBSERVED_ANSWER_BYTES);
    return plain ? utf8Decoder.decode(plain) : undefined;
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Read a relayed answer agy asked for: the project Google handed this account (`loadCodeAssist`)
 * or the account's quota (agy's own quota calls). The client's bytes are never touched.
 */
async function observeRelayedAnswer(copy: ReadableStream<Uint8Array>, contentEncoding: string | null, accountId: string,
  method: string, writerGeneration: number, login: string | undefined, config: OcxConfig): Promise<void> {
  const body = await readRelayedJson(copy, contentEncoding);
  if (!body) return;
  if (method === "loadCodeAssist") {
    const project = extractProjectId(body);
    if (project) learnAgyAccountProject(accountId, project, login);
    return;
  }
  if (!isQuotaMethod(method) || !login) return;
  const quota = antigravityQuotaFromRelayedAnswer(method, body);
  // The answer belongs to the sign-in whose token was sent; a slot now holding another login gets nothing.
  if (!quota || agyLogin(accountId) !== login) return;
  const kept = observedAntigravityAccountQuota(accountId);
  // A models answer carries per-model rows only; it never replaces a kept family reading, which is
  // what usage balancing ranks by (a summary within the routing horizon replaces it instead).
  if (method === "fetchAvailableModels" && kept?.customWindows?.some(window => window.modelId === undefined)) return;
  const spentBefore = spentGeminiLabels(accountId);
  const heldBefore = remainingAgyHoldSeconds(accountId) !== undefined || agySpentHoldSeconds(accountId) !== undefined;
  // An answer that leaves out a spent bucket says nothing about it: keep that bucket until it resets or an answer
  // reports it, so repeated partial answers can never wear the evidence away and release the account.
  const freshLabels = new Set(quota.customWindows?.map(window => window.label));
  const omitted = kept ? (kept.customWindows ?? [])
    .filter(window => spentBefore.has(window.label) && !freshLabels.has(window.label))
    .map(window => ({ ...window, observedAt: window.observedAt ?? kept.updatedAt })) : [];
  const merged = omitted.length > 0 ? { ...quota, customWindows: [...(quota.customWindows ?? []), ...omitted] } : quota;
  recordPassiveAccountQuota(ANTIGRAVITY_OAUTH_STORE_KEY, accountId, merged, writerGeneration, login);
  // agy just read this account spent: hold it now, so its caller moves at the next turn instead of meeting a 429.
  // A reading that proves a held account has capacity again is the one thing that releases it early.
  const hold = agySpentHoldSeconds(accountId);
  if (hold !== undefined) coolAgyAccount(config, accountId, extendAgyHold(accountId, hold), null, true);
  else if (heldBefore && agyReadingShowsCapacity(accountId, spentBefore)) {
    releaseAgyHold(accountId);
    coolAgyAccount(config, accountId, 0);
  }
}

/** Cool an account in the generic OAuth pool; it needs no translatable provider row, only the OAuth row it keys on. */
function coolAgyAccount(
  config: OcxConfig,
  accountId: string,
  retryAfterSeconds: number | null,
  requestedModelId: string | null = null,
  forceSeatRelease = false,
): void {
  const poolRow: OcxProviderConfig = { adapter: "google", authMode: "oauth", baseUrl: REGISTRY_ORIGIN };
  const poolView: OcxConfig = { ...config, providers: { ...config.providers, [ANTIGRAVITY_OAUTH_STORE_KEY]: poolRow } };
  const now = Date.now();
  const longHold = retryAfterSeconds !== null && retryAfterSeconds > 60;
  if (longHold || forceSeatRelease) recordPoolSeatRelease(oauthAccountLogLabel(accountId, ANTIGRAVITY_OAUTH_STORE_KEY), now);
  const retryAfter = retryAfterSeconds === null ? null : String(retryAfterSeconds);
  const scopedModel = longHold ? null : requestedModelId;
  rotateGenericOAuthAccountOn429(poolView, ANTIGRAVITY_OAUTH_STORE_KEY, accountId, retryAfter, now, scopedModel, false);
}

/**
 * A quota 429 means the account is used up, not briefly busy: hold it until its spent window resets (or Google's
 * stated delay), at most a few hours, instead of the minute a transient rate limit gets. A body that names a
 * short-lived limit keeps the cooldown already applied, even when an older reading shows the account spent: Google
 * may have restored it, and this answer says nothing about quota. An unreadable body falls back to that reading.
 */
async function holdSpentAccountOn429(copy: ReadableStream<Uint8Array>, contentEncoding: string | null, accountId: string,
  config: OcxConfig): Promise<void> {
  const text = await readRelayedText(copy, contentEncoding);
  if (text !== undefined && isTransientRateLimitBody(text)) return;
  const refusal = text !== undefined && isQuotaExhaustedBody(text)
    ? { statedSeconds: Number(extractGoogleRetryAfterSeconds(text)) || undefined } : undefined;
  const hold = agySpentHoldSeconds(accountId, Date.now(), refusal);
  if (hold !== undefined) coolAgyAccount(config, accountId, extendAgyHold(accountId, hold), null, true);
}

/**
 * Take an account out of the pool when Google answers it with the verification demand: every turn sent to it
 * fails, and an unused account ranks least used, so it draws each new caller. This is the same durable mark the
 * translated lane writes (`needs-reauth(verify)`), fenced to the sign-in that was sent and cleared by a new sign-in;
 * any other 403 (a model or project refusal) leaves the account in the pool.
 */
async function quarantineVerifyRefusal(copy: ReadableStream<Uint8Array>, contentEncoding: string | null, accountId: string,
  sentGeneration: string, writerGeneration: number): Promise<void> {
  const text = await readRelayedText(copy, contentEncoding);
  if (text === undefined || classifyAntigravityRefusal(403, text).kind !== "verify_account") return;
  try {
    await markAccountNeedsReauthIfGeneration(ANTIGRAVITY_OAUTH_STORE_KEY, accountId, sentGeneration, writerGeneration, "verify_account");
  } catch (error) {
    console.warn(`[agy-passthrough] could not mark ${oauthAccountLogLabel(accountId, ANTIGRAVITY_OAUTH_STORE_KEY)} for verification: ${error instanceof Error ? error.name : "unknown"}`);
  }
}

/** One caller is one hub key plus the agy sign-in it presents; the bearer itself is never stored. */
function callerKey(admission: DataPlaneAdmission, authorization: string): string {
  const principal = admission.kind === "configured" ? `configured:${admission.keyId}` : admission.kind;
  return createHash("sha256").update(principal).update("\0").update(authorization).digest("hex");
}

export async function handleAgyPassthrough(req: Request, ctx: AgyPassthroughContext): Promise<Response> {
  const { config } = ctx;
  const requestId = nextRequestLogId();
  const arrivedAt = Date.now();
  // Set once the turn lease is held, so a refusal after admission is labelled as such.
  let admitted = false;
  const url = new URL(req.url);
  const isRecheckStatus = url.pathname === "/agy/recheck/status";
  const parts = isRecheckStatus ? undefined : splitAgyPath(url.pathname);
  const isGetPath = parts !== undefined && CLOUD_CODE_GET_PATH.test(parts.method);
  const rawContentLength = req.headers.get("content-length");
  let declaredBytes: number | undefined;
  if (rawContentLength !== null) {
    const trimmedLength = rawContentLength.trim();
    if (/^\d+$/.test(trimmedLength)) {
      const parsedLength = Number(trimmedLength);
      if (Number.isSafeInteger(parsedLength)) declaredBytes = parsedLength;
    }
  }
  const relayEncoding = classifyRelayEncoding(req.headers.get(RELAY_BODY_ENCODING_HEADER));
  const contentEncoding = classifyContentEncoding(req.headers.get("content-encoding"));
  const hasRelayEncoding = relayEncoding !== null && relayEncoding !== "identity";
  let wireBytes: number | null = null;
  let decodedBytes: number | null = null;
  let wasRelayDecoded = false;
  const refusalUploadMeta = (): AgyRefusalUploadMetadata => ({
    relayEncoding,
    relayDecoded: wasRelayDecoded,
    contentEncoding,
    declaredBytes: declaredBytes ?? null,
    wireBytes,
    decodedBytes,
  });
  const metricsProtocol: "agy" | "agy_rpc" = parts && PROJECT_REQUIRED.test(parts.method) ? "agy" : "agy_rpc";
  const recordLocalMetric = (status: number, reason: string): void => {
    if (!ctx.requestMetrics) return;
    // Idle recheck probes return HTTP 409 by design (agy-recheck contract); exclude them from failure counters.
    const isRecheckIdle = reason === "recheck-idle";
    const failureCause = isRecheckIdle || status < 400
      ? undefined
      : status === 499
        ? "client-cancelled" as const
        : "local-refusal" as const;
    ctx.requestMetrics.recordFinalRequest({
      protocol: metricsProtocol,
      status: isRecheckIdle ? 200 : status,
      durationMs: Math.max(0, Date.now() - arrivedAt),
      ...(failureCause ? { failureCause } : {}),
    });
  };
  const refuseLocal = (status: number, message: string, reason: string, headers: Record<string, string> = {}, skipMetric = false): Response => {
    logLocalRefusal(requestId, status, reason, arrivedAt, admitted ? "post-admission" : "admission", refusalUploadMeta());
    if (!skipMetric) recordLocalMetric(status, reason);
    // The id rides the response so an ingress access record that keeps this header can be joined
    // to this refusal line without guessing from the body or the timing.
    return withRequestLogId(refuse(status, message, headers), requestId);
  };
  if (!isRecheckStatus && (!parts || (!CLOUD_CODE_METHOD.test(parts.method) && !isGetPath))) return refuseLocal(404, "unknown Antigravity pass-through path", "unknown-path");
  if (ctx.draining) return refuseLocal(503, "hub is restarting", "draining");
  const keySecret = req.headers.get("x-opencodex-api-key")?.trim() ?? "";
  const admission = withRequestAttribution(req, resolveDataPlaneAdmissionSecret(keySecret, config, "dedicated"));
  if (!admission) return refuseLocal(401, "opencodex API key required for /agy pass-through", "key-required");
  if (!scopeAllowsProvider(resolveAdmissionModelScope(config, admission), ANTIGRAVITY_OAUTH_STORE_KEY)) {
    return refuseLocal(403, "this opencodex key may not use the Antigravity pool", "key-providers");
  }
  if (isRecheckStatus) {
    if (req.headers.has("origin") || [...req.headers.keys()].some(name => name.startsWith("sec-fetch-"))) {
      return refuseLocal(403, "the Antigravity pool serves only the agy harness", "harness-user-agent");
    }
    if (!nativeHarnessOnly()) return refuseLocal(503, "the agy pass-through requires nativeHarnessOnly on this hub", "harness-switch");
    if (req.method !== "GET") return refuseLocal(405, "recheck status is GET", "method");
    recordLocalMetric(200, "recheck-status");
    return withRequestLogId(new Response(JSON.stringify({ due: isAgyRecheckDue(Date.now()) }), {
      status: 200,
      headers: { "content-type": "application/json; charset=UTF-8", "cache-control": "no-store" },
    }), requestId);
  }
  if (!parts) return refuseLocal(404, "unknown Antigravity pass-through path", "unknown-path");
  const authorization = req.headers.get("authorization") ?? "";
  if (!AGY_USER_AGENT.test(req.headers.get("user-agent") ?? "") || !/^Bearer \S+$/.test(authorization)
    || req.headers.has("origin") || [...req.headers.keys()].some(name => name.startsWith("sec-fetch-"))) {
    return refuseLocal(403, "the Antigravity pool serves only the agy harness", "harness-user-agent");
  }
  if (!nativeHarnessOnly()) return refuseLocal(503, "the agy pass-through requires nativeHarnessOnly on this hub", "harness-switch");
  if (isGetPath) {
    if (req.method !== "GET") return refuseLocal(405, "Cloud Code resource reads are GET", "method");
  } else if (req.method !== "POST") {
    return refuseLocal(405, "Cloud Code calls are POST", "method");
  }

  const effectiveDeclaredBytes = isGetPath && declaredBytes === undefined && !hasRelayEncoding && !req.headers.has("transfer-encoding")
    ? 0 : declaredBytes;
  const bulkUpload = PROJECT_REQUIRED.test(parts.method)
    || hasRelayEncoding
    || effectiveDeclaredBytes === undefined
    || effectiveDeclaredBytes > AGY_CONTROL_RPC_MAX_DECLARED_BYTES;
  const withinMaxBodyLimit = effectiveDeclaredBytes === undefined || effectiveDeclaredBytes <= MAX_AGY_REQUEST_BYTES;
  if (bulkUpload && withinMaxBodyLimit && agyUploadsInFlight >= agyMaxConcurrentUploads) {
    return refuseLocal(503, "too many Antigravity uploads are in flight; retry", "upload-capacity");
  }
  // The turn is taken before the body read, so a request that is already uploading when a hub drain
  // starts is an active turn the drain waits for, instead of a 503 refused at the end of its upload.
  // The upload deadline bounds that occupancy inside the shutdown deadline, at most
  // MAX_CONCURRENT_AGY_UPLOADS bulk uploads hold a turn at once, and every exit before the upstream
  // stream starts releases the turn; `settle` releases it once an admitted stream ends.
  const lease = tryAdmitTurn(undefined, req.signal);
  if (!lease) {
    const reason = isDraining() ? "draining" : inferenceRefused() ? "ledger-not-ready" : "turn-capacity";
    return refuseLocal(503, "hub is at its active-turn limit or restarting", reason);
  }
  admitted = true;
  let uploadSlotHeld = false;
  if (bulkUpload) {
    agyUploadsInFlight += 1;
    uploadSlotHeld = true;
  }
  const releaseUploadSlot = () => {
    if (!uploadSlotHeld) return;
    uploadSlotHeld = false;
    agyUploadsInFlight -= 1;
  };
  let bodyLease: InboundBodyLease | null = null;
  let handedOff = false;
  // A throw anywhere between admission and the send must not keep the turn: the finally below owns it
  // until the streamed response hands it to settlement.
  try {
    disableResponsesRequestTimeout(req, ctx.server);
    let bodyReadStartMs: number | null = null;
    // A later client disconnect must not relabel a deadline that already fired.
    let uploadTerminal: AgyUploadTimeoutCause | "client-abort" | undefined;
    const abandonLocal = (response: Response, reason: string): Response => {
      const timeout = reason === "upload-timeout" && uploadTerminal !== undefined && uploadTerminal !== "client-abort"
        ? { bodyReadStartMs, timeoutCause: uploadTerminal } : undefined;
      logLocalRefusal(requestId, response.status, reason, arrivedAt, "post-admission", refusalUploadMeta(), timeout);
      recordLocalMetric(response.status, reason);
      return withRequestLogId(response, requestId);
    };
    const abandon = (status: number, message: string, reason: string, headers: Record<string, string> = {}): Response =>
      abandonLocal(refuse(status, message, headers), reason);
    const refusedUpload = () => uploadTerminal === "client-abort"
      ? abandon(499, "request cancelled", "client-abort")
      : uploadTerminal !== undefined
        ? abandon(408, "the request body did not finish uploading before the pass-through deadline", "upload-timeout")
        : undefined;
    const uploadAbort = new AbortController();
    const abortUploadOnClientAbort = () => {
      uploadTerminal ??= "client-abort";
      uploadAbort.abort(req.signal.reason);
    };
    if (req.signal.aborted) abortUploadOnClientAbort();
    else req.signal.addEventListener("abort", abortUploadOnClientAbort, { once: true });
    const uploadStartMs = performance.now();
    const uploadDeadline = setTimeout(() => {
      uploadTerminal ??= bodyReadStartMs === null ? "queue" : "total";
      uploadAbort.abort(new Error("agy upload deadline"));
    }, agyUploadDeadlineMs);
    let bytes: Uint8Array<ArrayBuffer> | null = null;
    try {
      if (bulkUpload && withinMaxBodyLimit) {
        const reserveBytes = Math.min(
          Math.max(1, declaredBytes ?? AGY_DEFAULT_UPLOAD_RESERVE_BYTES),
          MAX_AGY_REQUEST_BYTES,
          inboundBodyBudget.capacity(),
        );
        bodyLease = await inboundBodyBudget.acquire(reserveBytes, uploadAbort.signal, agyUploadDeadlineMs);
        if (bodyLease === null) return refusedUpload() ?? abandon(503, "hub inbound body budget is saturated; retry", "upload-capacity");
      }
      bodyReadStartMs = performance.now() - uploadStartMs;
      bytes = await readBoundedRequestBytes(req, MAX_AGY_REQUEST_BYTES, uploadAbort.signal, {
        chunkIdleTimeoutMs: Math.min(60_000, agyUploadDeadlineMs),
        onChunkIdleTimeout: () => { uploadTerminal ??= "body-idle"; },
      });
      if (bytes !== null) bodyLease?.shrink(bytes.byteLength);
    } catch (error) {
      const refusal = refusedUpload();
      if (refusal) return refusal;
      throw error;
    } finally {
      clearTimeout(uploadDeadline);
      req.signal.removeEventListener("abort", abortUploadOnClientAbort);
      releaseUploadSlot();
    }
    if (bytes === null) return refusedUpload() ?? abandon(413, "request body exceeds the pass-through limit", "body-too-large");
    wireBytes = bytes.byteLength;
    if (req.signal.aborted) return abandon(499, "request cancelled", "client-abort");
    let relayDecoded: Awaited<ReturnType<typeof decodeRelayTransportBody>> | undefined =
      await decodeRelayTransportBody(req, bytes, MAX_AGY_REQUEST_BYTES);
    bytes = null;
    if (!relayDecoded.ok) {
      bodyLease?.release();
      bodyLease = null;
      return abandon(relayDecoded.status, relayDecoded.message, relayDecoded.reason);
    }
    wasRelayDecoded = relayDecoded.decoded;
    let sendBytes: Uint8Array<ArrayBuffer> | null = relayDecoded.bytes;
    decodedBytes = sendBytes.byteLength;
    relayDecoded = undefined;
    const caller = callerKey(admission, authorization);
    const body = await agyBodyView(sendBytes, req.headers.get("content-encoding"), parts.method);
    if (body === null) return abandon(415, "unsupported request content-encoding", "content-encoding");
    if (body.duplicateModel) return abandon(400, "request body must not contain duplicate top-level model fields", "duplicate-model");
    if (GENERATE_METHOD.test(parts.method) || body.model !== undefined) {
      const denial = admissionScopeDenial(config, admission, body.model, {
        providerName: ANTIGRAVITY_OAUTH_STORE_KEY,
        modelId: body.model,
      });
      if (denial) return abandonLocal(denial, "key-scope");
    }
    const project = body.project;
    // A recheck run reads quota only: a turn on a held account would spend what the check exists to protect.
    if (parts.recheckRun !== undefined && !isRecheckMethod(parts.method)) {
      return abandon(403, "a recheck run sends only agy's start-up and quota calls", "recheck-method");
    }
    if (project === undefined && PROJECT_REQUIRED.test(parts.method)) return abandon(400, "a generation call must name its Cloud Code project", "project-required");

    // Hold warm large-context sessions briefly through short transient RPM cooldowns rather than bouncing them cold.
    if (parts.recheckRun === undefined && GENERATE_METHOD.test(parts.method) && body.session !== undefined
      && decodedBytes >= AGY_WARM_PIN_TRANSIENT_WAIT_MIN_BYTES && !isDraining() && !req.signal.aborted) {
      const transientWaitMs = agyWarmPinTransientWaitMs({ project, session: body.session, model: body.model });
      if (transientWaitMs !== undefined) {
        const waitMs = Math.min(transientWaitMs + 50 + randomInt(200), AGY_WARM_PIN_TRANSIENT_WAIT_MAX_MS + 250);
        const waitAbort = new AbortController();
        const onWaitClientAbort = () => waitAbort.abort(req.signal.reason);
        if (req.signal.aborted) onWaitClientAbort();
        else req.signal.addEventListener("abort", onWaitClientAbort, { once: true });
        const unlinkWaitCancel = lease.linkCancellation(waitAbort);
        const deadline = Date.now() + waitMs;
        try {
          while (!waitAbort.signal.aborted && !isDraining()) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            await sleepWithAbort(Math.min(remaining, 500), waitAbort.signal);
          }
        } catch {
          if (req.signal.aborted) return abandon(499, "request cancelled", "client-abort");
          if (waitAbort.signal.aborted) return abandon(503, "hub is restarting", "draining");
        } finally {
          req.signal.removeEventListener("abort", onWaitClientAbort);
          unlinkWaitCancel();
        }
        if (isDraining() || waitAbort.signal.aborted) return abandon(503, "hub is restarting", "draining");
      }
    }

    const agyFailover = config.providers?.[ANTIGRAVITY_OAUTH_STORE_KEY]?.oauthAccountFailover;
    const stickyUntilExhausted = (agyFailover?.enabled ?? config.oauthAccountFailover?.enabled) === true
      && agyFailover?.autoSwitchThreshold === 0;
    let agyDecision: AgyAccountDecisionMeta = {};
    const choice = parts.recheckRun !== undefined ? chooseAgyRecheckAccount({ project, runId: parts.recheckRun }) : chooseAgyAccount({
      project, callerKey: caller, mayRotate: parts.method === "/v1internal:loadCodeAssist", session: body.session, model: body.model,
      stickyUntilExhausted, onDecision: meta => { agyDecision = meta; },
    });
    if (choice.kind !== "account") return abandonLocal(choiceRefusal(choice), choice.kind);
    // Captured with the account choice: a roster change or another sign-in in the slot fences the quota write.
    let activeAccountId = choice.accountId;
    let hasLiveWarmPinDetour = Boolean(agyDecision.detour);
    let coldFallbackDetour = false;
    let pendingColdRebindFrom: string | undefined;
    let pendingDetourOrigin: { readonly pinnedAccountId: string; readonly detourAccountId: string } | undefined =
      hasLiveWarmPinDetour && agyDecision.poolMove
        ? { pinnedAccountId: agyDecision.poolMove.fromAccountId, detourAccountId: activeAccountId }
        : undefined;
    const quotaWriterGeneration = captureConfigGeneration();
    let quotaLogin = agyLogin(activeAccountId);
    const failedRefreshAccounts = new Set<string>();
    const refreshOwner = (accountId: string) =>
      getValidAccessSnapshotForAccount(ANTIGRAVITY_OAUTH_STORE_KEY, accountId, { requireUsableAccount: true });
    let snapshot: Awaited<ReturnType<typeof getValidAccessSnapshotForAccount>>;
    try {
      snapshot = await refreshOwner(activeAccountId);
    } catch {
      // A client that left during the refresh is a cancellation, not a pool failure.
      if (req.signal.aborted) return abandon(499, "request cancelled", "client-abort");
      const failedAccountId = activeAccountId;
      failedRefreshAccounts.add(failedAccountId);
      const alternateId = parts.recheckRun === undefined
        ? chooseAlternateAgyOwnerOnRefreshFailure(failedAccountId, project, body.model)
        : undefined;
      if (!alternateId) return abandon(503, "could not refresh the chosen pooled Antigravity account; retry", "refresh-failed");
      try {
        snapshot = await refreshOwner(alternateId);
        activeAccountId = alternateId;
        quotaLogin = agyLogin(activeAccountId);
        if (agyDecision.warmPinned || hasLiveWarmPinDetour) {
          const boundFrom = agyDecision.warmPinned ? failedAccountId : (pendingDetourOrigin?.pinnedAccountId ?? agyDecision.poolMove?.fromAccountId ?? failedAccountId);
          const moveFrom = agyDecision.returnedFromDetourAccountId ?? agyDecision.poolMove?.fromAccountId ?? boundFrom;
          pendingDetourOrigin = { pinnedAccountId: boundFrom, detourAccountId: alternateId };
          hasLiveWarmPinDetour = true;
          agyDecision = {
            detour: true,
            ...(agyDecision.returnedFromDetourAccountId ? { returnedFromDetourAccountId: agyDecision.returnedFromDetourAccountId } : {}),
            poolMove: { fromAccountId: moveFrom, cause: "pool_transient_detour" },
          };
        } else {
          pendingColdRebindFrom ??= failedAccountId;
          const priorFrom = agyDecision.poolMove?.fromAccountId ?? agyDecision.returnedFromDetourAccountId ?? failedAccountId;
          const priorCause = agyDecision.poolMove?.cause ?? "pool_transient_detour";
          coldFallbackDetour = priorCause === "pool_transient_detour";
          agyDecision = {
            ...(priorFrom !== alternateId ? { poolMove: { fromAccountId: priorFrom, cause: priorCause } } : {}),
          };
        }
      } catch {
        if (req.signal.aborted) return abandon(499, "request cancelled", "client-abort");
        return abandon(503, "could not refresh the chosen pooled Antigravity account; retry", "refresh-failed");
      }
    }
    if (req.signal.aborted) return abandon(499, "request cancelled", "client-abort");

    const headers = messagesEndToEndHeaders(req.headers, true);
    for (const name of [...headers.keys()]) {
      if (name === "authorization" || name === "cookie" || name === "x-api-key" || name === "referer" || name.startsWith("x-opencodex-")) {
        headers.delete(name);
      }
    }
    headers.set("authorization", `Bearer ${snapshot.accessToken}`);
    if (wasRelayDecoded) headers.set("content-length", String(sendBytes.byteLength));
    let responseMask = createPassthroughMask(headers, snapshot.accessToken);

    const start = Date.now();
    const accountLogLabel = oauthAccountLogLabel(activeAccountId, ANTIGRAVITY_OAUTH_STORE_KEY);
    const method = agyOperationName(parts.method);
    const logCtx: RequestLogContext = {
      model: method,
      provider: ANTIGRAVITY_OAUTH_STORE_KEY,
      cacheHistoryModel: null,
      accountLogLabel,
      agyRelayUpload: {
        relayDecoded: wasRelayDecoded,
        relayEncoding: relayEncoding ?? "none",
        ...(contentEncoding ? { contentEncoding } : {}),
        wireBytes,
        decodedBytes,
      },
      ...(body.openingShape ? { claudeRequestShape: body.openingShape, observeCacheBeforeJudge: true as const } : {}),
      ...((agyDecision.detour || coldFallbackDetour) ? { affinity: "detour" as const, affinityReason: "transient" as const }
        : agyDecision.warmPinned ? { affinity: "reused" as const, affinityReason: "healthy" as const }
        : agyDecision.poolMove ? { affinity: "rebound" as const, affinityReason: "quota_headroom" as const }
        : {}),
      ...(agyDecision.returnedFromDetourAccountId && agyDecision.returnedFromDetourAccountId !== activeAccountId
        ? { returnedFromTransientDetourAccount: oauthAccountLogLabel(agyDecision.returnedFromDetourAccountId, ANTIGRAVITY_OAUTH_STORE_KEY) }
        : {}),
      ...(agyDecision.poolMove && agyDecision.poolMove.fromAccountId !== activeAccountId
        ? {
          poolMove: {
            from: oauthAccountLogLabel(agyDecision.poolMove.fromAccountId, ANTIGRAVITY_OAUTH_STORE_KEY),
            to: accountLogLabel,
            cause: agyDecision.poolMove.cause,
          },
        }
        : {}),
      ...(ctx.requestMetrics ? { requestMetricsRecorder: ctx.requestMetrics } : {}),
      metricsProtocol,
      route: metricsProtocol === "agy_rpc" ? "/agy/rpc" : "/agy",
      ...admissionFields(admission),
      ...(admission.attribution
        ? withHubWorkloadOperation(withBodyHarnessSession(admission.attribution, body.session, body.agent), sessionlessOperation(parts.method, body))
        : {}),
    };
    const controller = new AbortController();
    const onClientAbort = () => controller.abort(req.signal.reason);
    req.signal.addEventListener("abort", onClientAbort, { once: true });
    lease.bindAbortController(controller);
    if (req.signal.aborted) onClientAbort();
    // The turn lease can forward the caller's reason before this handler's listener runs.
    const abortStatus = (): 499 | 503 | undefined =>
      controller.signal.aborted && (!req.signal.aborted || controller.signal.reason !== req.signal.reason)
        ? 503 : req.signal.aborted ? 499 : undefined;
    let releaseInFlight: (() => void) | undefined;
    let settled = false;
    let upstreamStatus = 0;
    const settle = (status: number | "complete") => {
      if (settled) return;
      settled = true;
      releaseInFlight?.();
      releaseInFlight = undefined;
      req.signal.removeEventListener("abort", onClientAbort);
      lease.unbindAbortController(controller);
      lease.release();
      if (status === 503 && abortStatus() === 503) logCtx.cancellationReason = controller.signal.reason;
      addFinalRequestLog(requestId, start, logCtx, status === "complete" ? upstreamStatus : status);
    };

    const failLog = (defaultPhase: "unknown" | "body", error: unknown, reusedSocket?: boolean) => logPassthroughUpstreamFailure({
      prefix: "[agy-passthrough]",
      requestId,
      targetKey: "method",
      target: parts.method,
      account: logCtx.accountLogLabel,
      defaultPhase,
      startedAt: start,
      cancelled: req.signal.aborted || controller.signal.aborted,
      draining: isDraining(),
      reusedSocket,
    }, error);

    const refuseAbortedOrUnreachable = () => {
      const status = abortStatus();
      const draining = status === undefined && isDraining();
      if (status === undefined && !draining) logCtx.causeHint = "transport-ambiguous";
      settle(status ?? 503);
      if (status === 499) return refuseLocal(499, "request cancelled", "client-abort", {}, true);
      // A forced restart after the request was handed to the origin may already have run it: say so, and ask the client not to resend.
      if (status === 503 && lease.dispatchReceipt.mayHaveSent) return refuseLocal(429, "the hub restarted after the request was sent; it was not retried", "hub-cancelled", { "x-should-retry": "false" }, true);
      if (status === 503) return refuseLocal(503, "hub ended the request", "hub-cancelled", {}, true);
      if (draining) return refuseLocal(503, "hub is restarting", "draining", {}, true);
      return refuseLocal(503, "could not reach Google Cloud Code", "upstream-unreachable", {}, true);
    };

    const origin = cloudCodeOrigin(config);
    if (!origin) {
      settle(502);
      return refuseLocal(502, "upstream destination blocked by network policy", "egress-blocked", {}, true);
    }
    const allowPrivateNetwork = config.providers[ANTIGRAVITY_OAUTH_STORE_KEY]?.allowPrivateNetwork === true;
    const targetUrl = new URL(origin + parts.method + url.search);
    let resolvedAddresses: readonly { address: string; family: number }[] = [];
    try {
      const resolved = await resolvePublicAddresses(targetUrl.toString(), {
        context: "Antigravity upstream",
        allowPrivateNetwork,
        cacheTtlMs: 60_000,
      });
      resolvedAddresses = resolved.addresses;
    } catch {
      settle(502);
      return refuseLocal(502, "upstream destination blocked by network policy", "egress-blocked", {}, true);
    }
    const upstreamMethod: "GET" | "POST" = isGetPath ? "GET" : "POST";
    let upstream: ExactResponse | undefined;
    const maxSends = agyDecision.warmPinned ? MAX_AGY_WARM_503_SENDS : MAX_AGY_503_SENDS;
    for (let attempt = 0; attempt < maxSends; attempt += 1) {
      if (abortStatus() !== undefined) return refuseAbortedOrUnreachable();
      releaseInFlight?.();
      releaseInFlight = beginAgyAccountInFlight(activeAccountId);
      const inferenceAttempt = beginInferenceAttempt(logCtx, {
        provider: ANTIGRAVITY_OAUTH_STORE_KEY,
        model: logCtx.model,
        adapter: "google",
      });
      inferenceAttempt.seal(logCtx.accountLogLabel);
      try {
        // The last hub-controlled handoff of this turn, after every local check above.
        lease.dispatchReceipt.commit();
        const sent = await resolveAndSendExactly(
          targetUrl,
          headers,
          sendBytes!,
          controller.signal,
          {
            context: "Antigravity upstream",
            allowPrivateNetwork,
            cacheTtlMs: 60_000,
            initialAddresses: resolvedAddresses,
            rotateIndex: attempt,
            headerTimeoutMs: GENERATE_METHOD.test(parts.method) ? undefined : DEFAULT_AGY_RPC_HEADER_TIMEOUT_MS,
            method: upstreamMethod,
            idempotent: isGetPath || IDEMPOTENT_CONTROL_METHODS.has(parts.method),
            onSend: () => noteAttemptSend(inferenceAttempt.attempt, undefined, attempt > 0 ? "transient-5xx" : undefined),
            onAddressesRefreshed: next => { resolvedAddresses = next; },
          },
        );
        upstream = sent.response;
        resolvedAddresses = sent.addresses;
      } catch (error) {
        failLog("unknown", error);
        if (error instanceof PassthroughEgressPolicyError) {
          settle(502);
          return refuseLocal(502, "upstream destination blocked by network policy", "egress-blocked", {}, true);
        }
        return refuseAbortedOrUnreachable();
      }
      upstreamStatus = upstream.status;
      notePendingUpstreamResponseHeaders(logCtx, upstream.headers, inferenceAttempt.attempt);
      noteAgySent(activeAccountId, quotaLogin);

      const retryCause = upstream.status === 503 ? deriveRequestFailureCause({ status: upstream.status }) : undefined;
      const retryAllowed = upstream.status === 503
        && attempt + 1 < maxSends
        && !req.signal.aborted
        && !controller.signal.aborted
        && !isDraining()
        && upstream.headers.get(REPLAY_REFUSAL_NO_RETRY_HEADER) !== REPLAY_REFUSAL_NO_RETRY_VALUE
        && retryCause !== undefined
        && authorizeResend("headers-only", retryCause).allowed;
      if (retryAllowed) {
        const delayMs = retryBackoffDelayMs(attempt, {
          baseDelayMs: AGY_503_RETRY_BASE_DELAY_MS,
          maxDelayMs: AGY_503_RETRY_MAX_DELAY_MS,
          headers: upstream.headers,
          retryAfterIsLowerBound: true,
        });
        if (delayMs <= RETRY_AFTER_CEILING_MS) {
          inferenceAttempt.finish(upstream.status);
          attributePhysicalAttempt(inferenceAttempt.attempt);
          // Clear the active attempt so an abort during the wait settles the request without overwriting attempt 1's 503.
          delete logCtx.activeAttempt;
          delete logCtx.activeAttemptStartedAt;
          try {
            // The resend discards this body, so read its provider class now; a slow or oversized body is released unclassified.
            const discarded = await readBoundedResponseBody(
              new Response(upstream.body, { headers: { "content-encoding": upstream.headers.get("content-encoding") ?? "identity" } }),
              { signal: controller.signal, maxBytes: AGY_DISCARDED_ERROR_BYTES, totalTimeoutMs: AGY_DISCARDED_ERROR_READ_MS, decodeBody: decodeRequestBody },
            ).catch(() => undefined);
            if (discarded && !discarded.truncated && !discarded.oversized) noteAttemptProviderErrorType(inferenceAttempt.attempt, discarded.text);
            await sleepWithAbort(delayMs, controller.signal);
          } catch {
            return refuseAbortedOrUnreachable();
          }
          if (isDraining()) {
            settle(503);
            return refuseLocal(503, "hub is restarting", "draining", {}, true);
          }
          // Warm pinned conversations keep their credential on a headers-only 503 resend because Google
          // scopes Gemini implicit prompt caches per credential. Cold or sessionless calls rotate to another
          // healthy same-project seat when one is available.
          if (parts.recheckRun === undefined && !agyDecision.warmPinned) {
            const previousAccountId = activeAccountId;
            const previousLabel = logCtx.accountLogLabel;
            const alternateId = chooseAgy503RetryAccount(activeAccountId, project, body.model, Date.now(), failedRefreshAccounts);
            if (alternateId) {
              try {
                const altSnapshot = await getValidAccessSnapshotForAccount(ANTIGRAVITY_OAUTH_STORE_KEY, alternateId, { requireUsableAccount: true });
                activeAccountId = alternateId;
                quotaLogin = agyLogin(activeAccountId);
                snapshot = altSnapshot;
                headers.set("authorization", `Bearer ${snapshot.accessToken}`);
                if (wasRelayDecoded) headers.set("content-length", String(sendBytes.byteLength));
                responseMask = createPassthroughMask(headers, snapshot.accessToken);
                const fromLabel = logCtx.poolMove?.from ?? logCtx.returnedFromTransientDetourAccount ?? previousLabel;
                const preserveCause = logCtx.poolMove?.cause ?? "pool_transient_detour";
                if (hasLiveWarmPinDetour) {
                  const boundFrom = pendingDetourOrigin?.pinnedAccountId ?? agyDecision.poolMove?.fromAccountId;
                  if (boundFrom) pendingDetourOrigin = { pinnedAccountId: boundFrom, detourAccountId: alternateId };
                } else {
                  pendingColdRebindFrom ??= previousAccountId;
                }
                logCtx.accountLogLabel = oauthAccountLogLabel(activeAccountId, ANTIGRAVITY_OAUTH_STORE_KEY);
                delete logCtx.returnedFromTransientDetourAccount;
                if (preserveCause === "pool_transient_detour") {
                  logCtx.affinity = "detour";
                  logCtx.affinityReason = "transient";
                }
                if (fromLabel && logCtx.accountLogLabel && fromLabel !== logCtx.accountLogLabel) {
                  logCtx.poolMove = { from: fromLabel, to: logCtx.accountLogLabel, cause: preserveCause };
                } else {
                  delete logCtx.poolMove;
                }
              } catch { /* fall back to retrying the current seat */ }
            }
          }
          continue;
        }
      }
      break;
    }
    sendBytes = null;
    bodyLease?.release();
    bodyLease = null;
    if (!upstream) {
      settle(503);
      return refuseLocal(503, "could not reach Google Cloud Code", "upstream-unreachable", {}, true);
    }

    // Record/clear /agy detour origin and apply cold fallback affinity strictly after upstream 2xx
    // so failed detours or failed fallback candidates never clobber valid provenance or move pins.
    if (upstream.status >= 200 && upstream.status < 300) {
      if (pendingColdRebindFrom && pendingColdRebindFrom !== activeAccountId) {
        rebindAgyFallbackAccount({
          session: body.session,
          callerKey: caller,
          fromAccountId: pendingColdRebindFrom,
          toAccountId: activeAccountId,
        });
      }
      if (pendingDetourOrigin && pendingDetourOrigin.detourAccountId === activeAccountId && pendingDetourOrigin.pinnedAccountId !== activeAccountId) {
        noteAgyDetourForSession(body.session, pendingDetourOrigin.pinnedAccountId, activeAccountId);
      } else {
        confirmAgyDetourHome(body.session, activeAccountId);
      }
    }

    // Cool at once, so agy's next loadCodeAssist already moves the caller; holdSpentAccountOn429 may lengthen it.
    // A hold still running is re-sent rather than cut short by this answer's Retry-After, and a stated delay joins it,
    // so the body check below can lengthen it but never shorten it.
    if (upstream.status === 429) {
      const header = upstream.headers.get("retry-after");
      const now = Date.now();
      const statedMs = parseRetryAfterMs(header, now, { preserveServerDelay: true });
      const statedSeconds = statedMs === undefined ? undefined : Math.ceil(statedMs / 1000);
      const seconds = statedSeconds === undefined ? remainingAgyHoldSeconds(activeAccountId, now)
        : statedSeconds > 60 ? extendAgyHold(activeAccountId, statedSeconds, now)
        : Math.max(statedSeconds, remainingAgyHoldSeconds(activeAccountId, now) ?? 0);
      // A parsed immediate delay (zero or a past HTTP date) is not a seat release.
      coolAgyAccount(
        config,
        activeAccountId,
        seconds ?? (parseRetryAfterMs(header, now, { preserveImmediate: true }) !== undefined ? 0 : null),
        body.model ?? null,
      );
    }
    // A token Google rejected before its recorded expiry: mint a fresh one for the next request.
    if (upstream.status === 401) void forceRefreshOAuthAccessSnapshot(snapshot).catch(() => {});
    let clientBody = upstream.body;
    if (upstream.status >= 200 && upstream.status < 300 && (method === "loadCodeAssist" || isQuotaMethod(method))) {
      const [forClient, forObserver] = upstream.body.tee();
      clientBody = forClient;
      void observeRelayedAnswer(forObserver, upstream.headers.get("content-encoding"), activeAccountId, method, quotaWriterGeneration, quotaLogin, config);
    } else if (upstream.status === 429) {
      const [forClient, forObserver] = upstream.body.tee();
      clientBody = forClient;
      void holdSpentAccountOn429(forObserver, upstream.headers.get("content-encoding"), activeAccountId, config);
    } else if (upstream.status === 403) {
      const [forClient, forObserver] = upstream.body.tee();
      clientBody = forClient;
      void quarantineVerifyRefusal(forObserver, upstream.headers.get("content-encoding"), activeAccountId, snapshot.generation, quotaWriterGeneration);
    }
    const finalUpstream = upstream;
    const respHeaders = scrubbedPassthroughHeaders(finalUpstream.headers, responseMask);
    const usageObserver = upstream.status >= 200 && upstream.status < 300 && GENERATE_METHOD.test(parts.method)
      ? observeAgyUsage(upstream.headers.get("content-type"), upstream.headers.get("content-encoding"), logCtx) : undefined;
    if (finalUpstream.status < 200 || finalUpstream.status >= 300) {
      respHeaders.delete("content-length");
      try {
        const scrubbed = await maskNonOkPassthroughBody(clientBody, finalUpstream.headers, respHeaders, responseMask, controller.signal);
        if (scrubbed.buffered !== undefined) {
          try {
            const text = utf8Decoder.decode(scrubbed.buffered.subarray(0, 16_384));
            recordUpstreamProviderErrorDetail(logCtx, finalUpstream.status, text, new Response(null, { status: finalUpstream.status, headers: finalUpstream.headers }));
          } catch { /* non-UTF8 or unparsable error body */ }
          settle("complete");
          handedOff = true;
          return new Response(scrubbed.buffered, { status: finalUpstream.status, statusText: finalUpstream.statusText, headers: respHeaders });
        }
        clientBody = scrubbed.stream;
      } catch (error) {
        failLog("body", error, finalUpstream.reusedSocket);
        void clientBody.cancel().catch(() => {});
        return refuseAbortedOrUnreachable();
      }
    }
    const recordAgyFirstOutput = finalUpstream.status >= 200 && finalUpstream.status < 300;
    let agyFirstOutputSeen = false;
    // Keep the relayed body's provider error class for the request row and its failure warning.
    // The prefix is captured as the stream delivers it, so the client never waits for EOF, and a
    // body that does not complete is not classified.
    const maxErrorDetailBytes = 16_384;
    let errorBytes = finalUpstream.status >= 400 && finalUpstream.status < 600
      ? new Uint8Array(maxErrorDetailBytes) : undefined;
    let errorLength = 0;
    const recordErrorDetail = () => {
      if (!errorBytes || errorLength === 0) return;
      try {
        recordUpstreamProviderErrorDetail(logCtx, finalUpstream.status, utf8Decoder.decode(errorBytes.subarray(0, errorLength)));
      } catch { /* non-UTF8 or unparsable error body */ }
    };
    const response = new Response(
      createSettledPassthroughBody({
        source: clientBody,
        // The log write and the turn lease must not depend on the usage reader: a fault there settles anyway.
        settle: status => {
          if (status === "complete") recordErrorDetail();
          if (usageObserver) void usageObserver.finish(status === "complete").catch(() => {}).then(() => settle(status)); else settle(status);
        },
        onChunk: chunk => {
          if (errorBytes) {
            if (chunk.byteLength > errorBytes.byteLength - errorLength) errorBytes = undefined;
            else {
              errorBytes.set(chunk, errorLength);
              errorLength += chunk.byteLength;
            }
          }
          if (recordAgyFirstOutput && !agyFirstOutputSeen && chunk.byteLength > 0) {
            agyFirstOutputSeen = true;
            recordFirstOutput(logCtx, start);
          }
          usageObserver?.observe(chunk);
        },
        abort: () => controller.abort(),
        abortStatus,
        onError: error => failLog("body", error, finalUpstream.reusedSocket),
      }),
      { status: finalUpstream.status, statusText: finalUpstream.statusText, headers: respHeaders },
    );
    handedOff = true;
    return response;
  } finally {
    bodyLease?.release();
    bodyLease = null;
    releaseUploadSlot();
    if (!handedOff) lease.release();
  }
}
