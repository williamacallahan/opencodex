/**
 * Devin CLI pass-through: `devin` with `WINDSURF_API_SERVER_URL` set to a loopback relay that adds
 * `X-OpenCodex-API-Key` and forwards to `<hub>/devin/exa.*` talks to Cognition/Windsurf Connect-RPC
 * (`server.codeium.com`, or per-account EU/FedStart tenant) through the hub's pooled `devin`
 * accounts. The key is admitted only from that header: an ingress access log records every request
 * path, so no path segment is ever read as a key.
 */
import { createHash, randomInt } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { admissionFields, resolveDataPlaneAdmissionSecret, withRequestAttribution, type DataPlaneAdmission } from "./auth-cors";
import { admissionScopeDenial } from "./admission-model-scope";
import { decodeRelayTransportBody, readBoundedRequestBytes } from "./index/bounded-request";
import { isDraining, tryAdmitTurn } from "./lifecycle";
import { messagesEndToEndHeaders } from "./messages-native-integrity";
import { disableResponsesRequestTimeout } from "./responses/fetch-helpers";
import { beginInferenceAttempt } from "./inference/attempt";
import { addFinalRequestLog, nextRequestLogId, noteAttemptSend, notePendingUpstreamResponseHeaders, recordFirstOutput, type RequestLogContext } from "./request-log";
import type { RequestMetricsRecorder } from "./request-metrics";
import {
  createSettledPassthroughBody,
  logPassthroughUpstreamFailure,
  PassthroughEgressPolicyError,
  resolveAndSendExactly,
  type ExactResponse,
} from "./agy-passthrough-send";
import { assessUrlDestination, resolvePublicAddresses } from "../lib/destination-policy";
import { classifyContentCoding, publicHeaderValue } from "../lib/http-response-semantics";
import { combineCredentialMasks, createOutboundCredentialMask, type CredentialMask } from "../lib/outbound-credential-registry";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import {
  createPassthroughMask,
  maskNonOkPassthroughBody,
  scrubbedPassthroughHeaders,
} from "./passthrough-response-scrub";
import { getAccountCredential, listAccounts } from "../oauth/store";
import { forceRefreshOAuthAccessSnapshot, getValidAccessSnapshotForAccount } from "../oauth";
import { eligibleFailoverAccounts, genericFailoverRetryAfterSeconds, rotateGenericOAuthAccountOn429 } from "../oauth/generic-account-failover";
import { DEVIN_DEFAULT_API_SERVER, validateDevinApiBaseUrl } from "../oauth/devin/api-base";
import { normalizeDevinSessionToken } from "../adapters/devin/cloud-direct/metadata";
import { encodeMessage, encodeString } from "../adapters/devin/cloud-direct/wire";
import { oauthAccountLogLabel } from "../codex/account-label";
import type { OcxConfig, OcxProviderConfig } from "../types";
import { ServerShutdownError } from "../lib/abort";

const DEVIN_PROVIDER = "devin";
const MAX_DEVIN_REQUEST_BYTES = 32 * 1024 * 1024;
const DEVIN_UPLOAD_DEADLINE_MS = 120_000;
let devinUploadDeadlineMs = DEVIN_UPLOAD_DEADLINE_MS;
export function setDevinUploadDeadlineMsForTests(value: number | undefined): void {
  devinUploadDeadlineMs = value ?? DEVIN_UPLOAD_DEADLINE_MS;
}
const MAX_CONCURRENT_DEVIN_UPLOADS = 64;
let devinMaxConcurrentUploads = MAX_CONCURRENT_DEVIN_UPLOADS;
let devinUploadsInFlight = 0;
export function setDevinMaxConcurrentUploadsForTests(value: number | undefined): void {
  devinMaxConcurrentUploads = value ?? MAX_CONCURRENT_DEVIN_UPLOADS;
}
const MAX_CONNECT_FRAMES = 64;
const MAX_OBSERVED_TRAILER_BYTES = 64 * 1024;
const MAX_MASKED_ERROR_BYTES = 512 * 1024;
const MAX_VARINT_BYTES = 10;
const CALLER_AFFINITY_LIMIT = 1024;
const CALLER_AFFINITY_TTL_MS = 6 * 60 * 60_000;
const DEVIN_SENSITIVE_METHOD_RE = /Auth|Jwt|Token|Key|Secret|Password|Credential|Register/i;
const DEVIN_CORTEX_OR_CHAT_RE = /^\/exa\.(?:cortex_pb|chat_pb)\.[A-Za-z0-9_]+\/([A-Za-z0-9_]+)$/;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/** Explicit Connect-RPC method allowlist; credential/auth/signup RPCs stay blocked. */
export function isAllowedDevinRpcPath(rpcPath: string): boolean {
  if (rpcPath.startsWith("/exa.auth_pb.")) return false;
  if (/^\/exa\.seat_management_pb\.SeatManagementService\/(?:GetUserStatus|GetPlanStatus|GetCliTeamSettings)$/.test(rpcPath)) return true;
  const apiMatch = /^\/exa\.api_server_pb\.ApiServerService\/([A-Za-z0-9_]+)$/.exec(rpcPath);
  if (apiMatch) return !DEVIN_SENSITIVE_METHOD_RE.test(apiMatch[1]!);
  const analyticsMatch = /^\/exa\.product_analytics_pb\.ProductAnalyticsService\/([A-Za-z0-9_]+)$/.exec(rpcPath);
  if (analyticsMatch) return !DEVIN_SENSITIVE_METHOD_RE.test(analyticsMatch[1]!);
  const chatOrCortexMatch = DEVIN_CORTEX_OR_CHAT_RE.exec(rpcPath);
  if (chatOrCortexMatch) return !DEVIN_SENSITIVE_METHOD_RE.test(chatOrCortexMatch[1]!);
  return false;
}
const CONNECT_CODE: Record<number, string> = {
  400: "invalid_argument", 401: "unauthenticated", 403: "permission_denied", 404: "not_found",
  405: "unimplemented", 413: "resource_exhausted", 415: "invalid_argument", 429: "resource_exhausted",
  499: "canceled", 502: "unavailable", 503: "unavailable",
};

const callerAccounts = new Map<string, { accountId: string; at: number }>();
let rotationCursor = randomInt(1_000_000);

export interface DevinPassthroughContext {
  readonly config: OcxConfig;
  readonly draining: boolean;
  readonly server?: Parameters<typeof disableResponsesRequestTimeout>[1];
  readonly requestMetrics?: RequestMetricsRecorder;
}

function refuse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ code: CONNECT_CODE[status] ?? "internal", message: `opencodex: ${message}` }), {
    status, headers: { "content-type": "application/json; charset=UTF-8", ...headers },
  });
}

/** `/devin/exa.<service>/<method>` becomes `/exa.<service>/<method>`; any other first segment, a key included, is no RPC path. */
function devinRpcPath(pathname: string): string | undefined {
  const rest = pathname.slice("/devin/".length);
  return rest.startsWith("exa.") ? `/${rest}` : undefined;
}

function callerKey(admission: DataPlaneAdmission, authorization: string): string {
  const principal = admission.kind === "configured" ? `configured:${admission.keyId}` : admission.kind;
  return createHash("sha256").update(principal).update("\0").update(authorization).digest("hex");
}

function rememberCaller(key: string, accountId: string, now: number): void {
  callerAccounts.delete(key);
  callerAccounts.set(key, { accountId, at: now });
  while (callerAccounts.size > CALLER_AFFINITY_LIMIT) {
    const oldest = callerAccounts.keys().next().value;
    if (oldest === undefined) break;
    callerAccounts.delete(oldest);
  }
}

type DevinAccountChoice =
  | { kind: "account"; accountId: string; apiKey: string; apiBaseUrl?: string }
  | { kind: "pool-empty" }
  | { kind: "pool-unavailable" }
  | { kind: "pool-exhausted"; retryAfterSeconds: number };

function chooseDevinAccount(key: string, now = Date.now()): DevinAccountChoice {
  if (listAccounts(DEVIN_PROVIDER).length === 0) return { kind: "pool-empty" };
  const eligible = eligibleFailoverAccounts(DEVIN_PROVIDER, now).filter(id => Boolean(getAccountCredential(DEVIN_PROVIDER, id)?.access));
  if (eligible.length === 0) {
    const retryAfter = genericFailoverRetryAfterSeconds(DEVIN_PROVIDER, now);
    return retryAfter !== null ? { kind: "pool-exhausted", retryAfterSeconds: retryAfter } : { kind: "pool-unavailable" };
  }
  const previous = callerAccounts.get(key);
  const accountId = previous && now - previous.at <= CALLER_AFFINITY_TTL_MS && eligible.includes(previous.accountId)
    ? previous.accountId
    : eligible[rotationCursor++ % eligible.length]!;
  const cred = getAccountCredential(DEVIN_PROVIDER, accountId)!;
  rememberCaller(key, accountId, now);
  return { kind: "account", accountId, apiKey: normalizeDevinSessionToken(cred.access), apiBaseUrl: cred.apiBaseUrl };
}

/** Test seam: forget process-local caller affinity and rotation cursor. */
export function resetDevinAccountState(): void {
  callerAccounts.clear();
  rotationCursor = 0;
}

/** Bounded protobuf varint decoder (at most 10 bytes, preventing unbounded BigInt DoS). */
function decodeBoundedVarint(buf: Buffer, offset: number): [bigint, number] | null {
  let res = 0n, shift = 0n, i = offset, count = 0;
  while (i < buf.length && count < MAX_VARINT_BYTES) {
    const b = buf[i++]!;
    res |= BigInt(b & 0x7f) << shift;
    count++;
    if (!(b & 0x80)) return [res, i];
    shift += 7n;
  }
  return null;
}

interface RawField { readonly num: number; readonly wire: number; readonly raw: Buffer; readonly payload?: Buffer; }

function scanRawFields(buf: Buffer): RawField[] | null {
  const fields: RawField[] = [];
  let i = 0;
  while (i < buf.length) {
    const start = i;
    const tagDecoded = decodeBoundedVarint(buf, i);
    if (!tagDecoded) return null;
    const [tagBig, afterTag] = tagDecoded;
    if (tagBig <= 0n || tagBig > 0xffffffffn) return null;
    i = afterTag;
    const num = Number(tagBig >> 3n);
    const wire = Number(tagBig & 7n);
    if (num <= 0) return null;
    if (wire === 0) {
      const valDecoded = decodeBoundedVarint(buf, i);
      if (!valDecoded) return null;
      i = valDecoded[1];
      fields.push({ num, wire, raw: buf.subarray(start, i) });
    } else if (wire === 1) {
      if (i + 8 > buf.length) return null;
      i += 8;
      fields.push({ num, wire, raw: buf.subarray(start, i) });
    } else if (wire === 2) {
      const lenDecoded = decodeBoundedVarint(buf, i);
      if (!lenDecoded) return null;
      const [lenBig, valStart] = lenDecoded;
      const len = Number(lenBig);
      if (!Number.isSafeInteger(len) || len < 0 || valStart + len > buf.length) return null;
      i = valStart + len;
      fields.push({ num, wire, raw: buf.subarray(start, i), payload: buf.subarray(valStart, i) });
    } else if (wire === 5) {
      if (i + 4 > buf.length) return null;
      i += 4;
      fields.push({ num, wire, raw: buf.subarray(start, i) });
    } else {
      return null;
    }
  }
  return fields;
}

/**
 * Swap `Metadata.api_key` (field 3) and strip `Metadata.user_jwt` (field 21) across every top-level
 * field 1 (`Metadata`) chunk, preserving all other protobuf fields byte-for-byte. Returns `null`
 * if the protobuf wire format is malformed so authenticated RPCs fail closed.
 */
export function rewriteDevinProtoCredentials(proto: Buffer, apiKey: string): Buffer | null {
  if (proto.length === 0) return proto;
  const topFields = scanRawFields(proto);
  if (!topFields) return null;
  let changed = false;
  const out: Buffer[] = [];
  for (const field of topFields) {
    if (field.num === 1 && field.wire === 2 && field.payload) {
      const metaFields = scanRawFields(field.payload);
      if (!metaFields) return null;
      const metaOut: Buffer[] = [];
      for (const mf of metaFields) {
        if (mf.num === 3 && mf.wire === 2) { metaOut.push(encodeString(3, apiKey)); changed = true; }
        else if (mf.num === 21 && mf.wire === 2) { changed = true; }
        else { metaOut.push(mf.raw); }
      }
      out.push(encodeMessage(1, Buffer.concat(metaOut)));
      continue;
    }
    out.push(field.raw);
  }
  return changed ? Buffer.concat(out) : proto;
}

function rewriteRequestBody(
  bytes: Uint8Array, contentType: string | null, contentEncoding: string | null,
  connectContentEncoding: string | null, apiKey: string,
): Buffer | null {
  const ct = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (ct === "application/connect+proto") {
    const enc = connectContentEncoding?.trim().toLowerCase();
    if (enc && enc !== "identity" && enc !== "gzip") return null;
    const out: Buffer[] = [];
    let i = 0, frameCount = 0, totalDecompressed = 0;
    try {
      while (i + 5 <= buf.length) {
        if (++frameCount > MAX_CONNECT_FRAMES) return null;
        const flags = buf[i]!;
        const len = buf.readUInt32BE(i + 1);
        if (i + 5 + len > buf.length) return null;
        const rawPayload = buf.subarray(i + 5, i + 5 + len);
        i += 5 + len;
        if (flags & 0x02) {
          const hdr = Buffer.alloc(5); hdr[0] = flags; hdr.writeUInt32BE(rawPayload.length, 1);
          out.push(hdr, rawPayload);
          continue;
        }
        const remaining = MAX_DEVIN_REQUEST_BYTES - totalDecompressed;
        if (remaining <= 0) return null;
        const plain = flags & 0x01 ? gunzipSync(rawPayload, { maxOutputLength: remaining }) : rawPayload;
        totalDecompressed += plain.length;
        if (totalDecompressed > MAX_DEVIN_REQUEST_BYTES) return null;
        const rewritten = rewriteDevinProtoCredentials(plain, apiKey);
        if (rewritten === null) return null;
        const wirePayload = flags & 0x01 ? gzipSync(rewritten) : rewritten;
        const hdr = Buffer.alloc(5); hdr[0] = flags; hdr.writeUInt32BE(wirePayload.length, 1);
        out.push(hdr, wirePayload);
      }
      return i === buf.length ? Buffer.concat(out) : null;
    } catch { return null; }
  }

  if (ct === "application/proto") {
    const coding = contentEncoding?.trim().toLowerCase();
    try {
      if (!coding || coding === "identity") return rewriteDevinProtoCredentials(buf, apiKey);
      if (coding === "gzip" || coding === "x-gzip") {
        const plain = gunzipSync(buf, { maxOutputLength: MAX_DEVIN_REQUEST_BYTES });
        const rewritten = rewriteDevinProtoCredentials(plain, apiKey);
        return rewritten === null ? null : gzipSync(rewritten);
      }
      return null;
    } catch { return null; }
  }
  return null;
}

/**
 * Resolve upstream base URL preserving tenant path prefixes (EU/FedStart `/_route/api_server`).
 * Loopback overrides require explicit `providers.devin.allowPrivateNetwork: true`; every other
 * host must pass the Cognition allowlist in `validateDevinApiBaseUrl`.
 */
export function resolveDevinPassthroughBaseUrl(config: OcxConfig, accountBaseUrl?: string): string {
  const row = config.providers[DEVIN_PROVIDER];
  if (row?.allowPrivateNetwork && row.baseUrl) {
    try {
      const url = new URL(row.baseUrl);
      const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
      const assessment = assessUrlDestination(row.baseUrl);
      const forbiddenDestination = assessment?.kind === "metadata"
        || assessment?.kind === "link-local"
        || assessment?.kind === "unspecified";
      if (!forbiddenDestination && !url.username && !url.password
        && (url.protocol === "https:" || (url.protocol === "http:" && loopback))) {
        return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
      }
    } catch { /* fall through to Cognition allowlist */ }
  }
  return validateDevinApiBaseUrl(accountBaseUrl) ?? validateDevinApiBaseUrl(row?.baseUrl) ?? DEVIN_DEFAULT_API_SERVER;
}

function cooldownDevinAccount(config: OcxConfig, accountId: string, retryAfter: string | null): void {
  try {
    const poolRow: OcxProviderConfig = { adapter: "devin", authMode: "oauth", baseUrl: DEVIN_DEFAULT_API_SERVER };
    const poolView: OcxConfig = { ...config, providers: { ...config.providers, [DEVIN_PROVIDER]: poolRow } };
    rotateGenericOAuthAccountOn429(poolView, DEVIN_PROVIDER, accountId, retryAfter, Date.now(), null, false);
  } catch { /* disk failure must never break relay or leak lease */ }
}

/** Observe Connect-RPC EOS (`flags & 0x02`) trailers on a `tee()` branch to detect HTTP 200 quota exhaustion. */
async function observeConnectStreamTrailers(copy: ReadableStream<Uint8Array>, config: OcxConfig, accountId: string): Promise<void> {
  const reader = copy.getReader();
  let pending: Buffer = Buffer.alloc(0);
  let skipBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (skipBytes > 0) {
        if (chunk.length <= skipBytes) { skipBytes -= chunk.length; continue; }
        chunk = chunk.subarray(skipBytes); skipBytes = 0;
      }
      pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= 5) {
        const flags = pending[0]!, len = pending.readUInt32BE(1);
        if ((flags & 0x02) === 0) {
          const total = 5 + len;
          if (pending.length >= total) { pending = pending.subarray(total); continue; }
          skipBytes = total - pending.length; pending = Buffer.alloc(0); break;
        }
        if (len > MAX_OBSERVED_TRAILER_BYTES) return;
        if (pending.length < 5 + len) break;
        const rawTrailer = pending.subarray(5, 5 + len);
        pending = pending.subarray(5 + len);
        const plain = flags & 0x01 ? gunzipSync(rawTrailer, { maxOutputLength: MAX_OBSERVED_TRAILER_BYTES }) : rawTrailer;
        const parsed = JSON.parse(plain.toString("utf8")) as { error?: { code?: string } };
        if (parsed.error?.code === "resource_exhausted") cooldownDevinAccount(config, accountId, null);
      }
    }
  } catch { /* best-effort observer */ } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function handleDevinPassthrough(req: Request, ctx: DevinPassthroughContext): Promise<Response> {
  const { config } = ctx;
  const arrivedAt = Date.now();
  const refuseLocal = (status: number, message: string, headers: Record<string, string> = {}): Response => {
    if (ctx.requestMetrics && status >= 400) {
      ctx.requestMetrics.recordFinalRequest({
        protocol: "devin",
        status,
        durationMs: Math.max(0, Date.now() - arrivedAt),
        failureCause: status === 499 ? "client-cancelled" : "local-refusal",
      });
    }
    return refuse(status, message, headers);
  };
  const url = new URL(req.url);
  const rpcPath = devinRpcPath(url.pathname);
  if (!rpcPath || !isAllowedDevinRpcPath(rpcPath)) return refuseLocal(404, "unknown Devin pass-through RPC path");
  if (ctx.draining) return refuseLocal(503, "hub is restarting");

  const keySecret = req.headers.get("x-opencodex-api-key")?.trim() ?? "";
  const admission = withRequestAttribution(req, resolveDataPlaneAdmissionSecret(keySecret, config, "dedicated"));
  if (!admission) return refuseLocal(401, "opencodex API key required");
  if (admissionScopeDenial(config, admission, undefined, { providerName: DEVIN_PROVIDER, modelId: undefined })) {
    return refuseLocal(403, "this opencodex key may not use the Devin pool");
  }
  if (req.headers.has("origin") || [...req.headers.keys()].some(name => name.startsWith("sec-fetch-"))) {
    return refuseLocal(403, "the Devin pass-through serves only the Devin CLI");
  }
  if (req.method !== "POST") return refuseLocal(405, "Devin Connect-RPC calls are POST");

  if (devinUploadsInFlight >= devinMaxConcurrentUploads) {
    return refuseLocal(503, "too many Devin uploads are in flight; retry");
  }
  const logCtx: RequestLogContext = {
    model: rpcPath.slice(rpcPath.lastIndexOf("/") + 1),
    provider: DEVIN_PROVIDER,
    ...(ctx.requestMetrics ? { requestMetricsRecorder: ctx.requestMetrics } : {}),
    metricsProtocol: "devin",
    route: "/devin",
    ...admissionFields(admission),
  };
  const lease = tryAdmitTurn(undefined, req.signal, logCtx);
  if (!lease) return refuseLocal(503, "hub is at its active-turn limit or restarting");
  devinUploadsInFlight += 1;
  let uploadSlotHeld = true;
  const releaseUploadSlot = () => {
    if (!uploadSlotHeld) return;
    uploadSlotHeld = false;
    devinUploadsInFlight -= 1;
  };
  let handedOff = false;
  let settled = false;
  try {
    disableResponsesRequestTimeout(req, ctx.server);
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
      uploadAbort.abort(new Error("devin upload deadline"));
    }, devinUploadDeadlineMs);
    let bytes: Uint8Array<ArrayBuffer> | null;
    try {
      bytes = await readBoundedRequestBytes(req, MAX_DEVIN_REQUEST_BYTES, uploadAbort.signal, {
        chunkIdleTimeoutMs: Math.min(60_000, devinUploadDeadlineMs),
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
    const relayDecoded = await decodeRelayTransportBody(req, bytes, MAX_DEVIN_REQUEST_BYTES);
    bytes = null;
    if (!relayDecoded.ok) return refuseLocal(relayDecoded.status, relayDecoded.message);
    let sendInput: Uint8Array<ArrayBuffer> | null = relayDecoded.bytes;

    const incomingAuth = req.headers.get("authorization") ?? "";
    const authenticated = incomingAuth.length > 0;
    const cKey = callerKey(admission, incomingAuth);
    const choice = chooseDevinAccount(cKey);
    if (choice.kind === "pool-empty") return refuseLocal(503, "no Devin account is signed in to this hub");
    if (choice.kind === "pool-unavailable") return refuseLocal(503, "every pooled Devin account is paused or needs sign-in");
    if (choice.kind === "pool-exhausted") {
      return refuseLocal(429, "every pooled Devin account is cooling down", { "retry-after": String(choice.retryAfterSeconds) });
    }

    let outgoingBody: Uint8Array | null = sendInput;
    if (authenticated) {
      const rewritten = rewriteRequestBody(
        sendInput, req.headers.get("content-type"), req.headers.get("content-encoding"),
        req.headers.get("connect-content-encoding"), choice.apiKey,
      );
      if (rewritten === null) return refuseLocal(415, "unsupported or malformed Devin Connect-RPC request body");
      outgoingBody = rewritten;
    }
    sendInput = null;

    const headers = messagesEndToEndHeaders(req.headers, true);
    for (const name of [...headers.keys()]) {
      if (name === "authorization" || name === "cookie" || name === "x-api-key" || name === "referer" || name.startsWith("x-opencodex-")) {
        headers.delete(name);
      }
    }
    if (relayDecoded.decoded) headers.set("content-length", String(outgoingBody.byteLength));
    if (authenticated) headers.set("authorization", `Basic ${choice.apiKey}-${choice.apiKey}`);
    const responseMask = createPassthroughMask(headers, choice.apiKey);

    const start = Date.now(), requestId = nextRequestLogId(start);
    logCtx.accountLogLabel = oauthAccountLogLabel(choice.accountId, DEVIN_PROVIDER);

    const controller = new AbortController();
    const onClientAbort = () => controller.abort(req.signal.reason);
    req.signal.addEventListener("abort", onClientAbort, { once: true });
    lease.bindAbortController(controller);
    let upstreamStatus = 0;
    const settle = (status: number | "complete") => {
      if (settled) return;
      settled = true;
      req.signal.removeEventListener("abort", onClientAbort);
      lease.unbindAbortController(controller);
      lease.release();
      addFinalRequestLog(requestId, start, logCtx, status === "complete" ? upstreamStatus : status);
    };

    const failLog = (defaultPhase: "unknown" | "body", error: unknown, reusedSocket?: boolean) => logPassthroughUpstreamFailure({
      prefix: "[devin-passthrough]",
      targetKey: "rpcPath",
      target: rpcPath,
      account: logCtx.accountLogLabel,
      defaultPhase,
      startedAt: start,
      cancelled: req.signal.aborted || controller.signal.aborted,
      draining: isDraining(),
      reusedSocket,
    }, error);

    const allowPrivateNetwork = config.providers[DEVIN_PROVIDER]?.allowPrivateNetwork === true;
    let targetUrl: URL;
    let pinnedAddresses: readonly { address: string; family: number }[] = [];
    try {
      targetUrl = new URL(resolveDevinPassthroughBaseUrl(config, choice.apiBaseUrl) + rpcPath + url.search);
      const resolved = await resolvePublicAddresses(targetUrl.toString(), {
        context: "Devin upstream",
        allowPrivateNetwork,
        cacheTtlMs: 60_000,
      });
      pinnedAddresses = resolved.addresses;
    } catch (error) {
      failLog("unknown", error);
      settle(502);
      return refuse(502, "Devin upstream destination blocked by policy");
    }

    const inferenceAttempt = beginInferenceAttempt(logCtx, {
      provider: DEVIN_PROVIDER,
      model: logCtx.model,
      adapter: "devin",
    });
    inferenceAttempt.seal(logCtx.accountLogLabel);

    let upstream: ExactResponse;
    try {
      // The last hub-controlled handoff of this turn, after every local check above.
      lease.dispatchReceipt.commit();
      const sent = await resolveAndSendExactly(
        targetUrl,
        headers,
        outgoingBody,
        controller.signal,
        {
          context: "Devin upstream",
          allowPrivateNetwork,
          cacheTtlMs: 60_000,
          initialAddresses: pinnedAddresses,
          method: "POST",
          onSend: () => noteAttemptSend(inferenceAttempt.attempt, undefined),
        },
      );
      upstream = sent.response;
      notePendingUpstreamResponseHeaders(logCtx, upstream.headers, inferenceAttempt.attempt);
    } catch (error) {
      outgoingBody = null;
      if (error instanceof PassthroughEgressPolicyError) {
        failLog("unknown", error);
        settle(502);
        return refuse(502, "Devin upstream destination blocked by policy");
      }
      const cancelled = req.signal.aborted || controller.signal.aborted;
      if (inferenceAttempt.attempt.sendCount > 0) {
        inferenceAttempt.attempt.failureCause = "transport-ambiguous";
        logCtx.causeHint = "transport-ambiguous";
        if (!cancelled || isDraining()) logCtx.terminalSource = "synthetic";
      }
      failLog("unknown", error);
      settle(isDraining() ? 503 : cancelled ? 499 : 502);
      // A forced restart after the request was handed to the origin may already have run it.
      if (lease.dispatchReceipt.mayHaveSent && controller.signal.reason instanceof ServerShutdownError) return refuse(429, "the hub restarted after the request was sent; it was not retried", { "x-should-retry": "false" });
      if (isDraining()) return refuse(503, "hub is restarting");
      return cancelled ? refuse(499, "request cancelled") : refuse(503, "could not reach Devin upstream");
    }
    outgoingBody = null;

    try {
      upstreamStatus = upstream.status;
      if (upstream.status === 429) {
        cooldownDevinAccount(config, choice.accountId, upstream.headers.get("retry-after"));
      } else if (upstream.status === 401) {
        callerAccounts.delete(cKey);
        void getValidAccessSnapshotForAccount(DEVIN_PROVIDER, choice.accountId, { requireUsableAccount: true })
          .then(snap => forceRefreshOAuthAccessSnapshot(snap)).catch(() => {});
      }
      const respHeaders = scrubbedPassthroughHeaders(upstream.headers, responseMask);
      if (NULL_BODY_STATUSES.has(upstream.status)) {
        settle("complete");
        void upstream.body.cancel().catch(() => {});
        return new Response(null, { status: upstream.status, statusText: upstream.statusText, headers: respHeaders });
      }
      let clientBody = upstream.body;
      const respCt = (upstream.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (upstream.status === 200 && respCt === "application/connect+proto") {
        const [forClient, forObserver] = upstream.body.tee();
        clientBody = forClient;
        void observeConnectStreamTrailers(forObserver, config, choice.accountId);
      } else if (upstream.status < 200 || upstream.status >= 300) {
        const scrubbed = await maskNonOkPassthroughBody(clientBody, upstream.headers, respHeaders, responseMask, controller.signal);
        if (scrubbed.buffered !== undefined) {
          settle("complete");
          return new Response(scrubbed.buffered, { status: upstream.status, statusText: upstream.statusText, headers: respHeaders });
        }
        clientBody = scrubbed.stream;
      }
      const recordDevinFirstOutput = upstream.status >= 200 && upstream.status < 300;
      let devinFirstOutputSeen = false;
      const response = new Response(
        createSettledPassthroughBody({
          source: clientBody,
          settle,
          onChunk: chunk => {
            if (recordDevinFirstOutput && !devinFirstOutputSeen && chunk.byteLength > 0) {
              devinFirstOutputSeen = true;
              recordFirstOutput(logCtx, start);
            }
          },
          abort: () => controller.abort(),
          abortStatus: () => req.signal.aborted ? 499 : undefined,
          onError: error => failLog("body", error, upstream.reusedSocket),
        }),
        { status: upstream.status, statusText: upstream.statusText, headers: respHeaders },
      );
      handedOff = true;
      return response;
    } catch (error) {
      const cancelled = req.signal.aborted || controller.signal.aborted;
      failLog("body", error, upstream.reusedSocket);
      settle(isDraining() ? 503 : cancelled ? 499 : 502);
      void upstream.body.cancel().catch(() => {});
      // The same no-retry decision as before the headers: the origin already has the request.
      if (lease.dispatchReceipt.mayHaveSent && controller.signal.reason instanceof ServerShutdownError) return refuse(429, "the hub restarted after the request was sent; it was not retried", { "x-should-retry": "false" });
      if (isDraining()) return refuse(503, "hub is restarting");
      return cancelled ? refuse(499, "request cancelled") : refuse(502, "failed to relay Devin response");
    }
  } finally {
    releaseUploadSlot();
    if (!handedOff && !settled) lease.release();
  }
}
