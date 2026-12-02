import { promisify } from "node:util";
import { gunzip, zstdDecompress } from "node:zlib";
import {
  assertServerAuthConfig,
  corsHeaders,
  managementCorsHeaders,
  isAllowedRequestOrigin,
  isAllowedManagementOrigin,
  isApiAuthRequired,
  isLoopbackHostname,
  jsonResponse,
  admissionFields,
  resolveApiAuth,
  resolveResponsesApiAuth,
  requestPolicyView,
  type DataPlaneAdmission,
  type RequestPolicyView,
  safeConfigDTO,
  setCorsOrigin,
  withCors,
  withManagementCors,
} from "../auth-cors";

const gunzipAsync = promisify(gunzip);
const zstdDecompressAsync = promisify(zstdDecompress);

/** Header set by local relays when compressing the client-to-hub hop with hop-by-hop coding. */
export const RELAY_BODY_ENCODING_HEADER = "x-opencodex-relay-encoding";
/** Advertised on `GET /readyz` `features` once passthrough lanes decode `RELAY_BODY_ENCODING_HEADER`. */
export const RELAY_BODY_ENCODING_FEATURE = "relay-body-encoding/1";
export const RELAY_BODY_ENCODING_SUPPORTED = true;

// Header-safe by construction: a key id reaches a response header, so anything outside this
// class could inject a header break or a control character into a response we control.
const REMOTE_CATALOG_KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
export const GUI_PAIRING_EXCHANGE_BODY_LIMIT = 4 * 1024;
export const REMOTE_WORKSPACE_PAIRING_BODY_LIMIT = 32 * 1024;

/**
 * Read at most `limit` bytes of a request body, or refuse.
 *
 * Returns null the moment the body is known to exceed `limit`, without retaining the excess.
 * `req.text()` cannot express that: it buffers to completion first, so a caller who omits
 * Content-Length or uses chunked framing decides how much memory the process spends. That
 * matters here because the one caller is an unauthenticated endpoint.
 *
 * limit+1 is the stopping point rather than limit, so a body exactly at the limit is still
 * accepted and only a genuinely over-limit body is rejected.
 */
export async function readBoundedRequestText(req: Request, limit: number): Promise<string | null> {
  const bytes = await readBoundedRequestBytes(req, limit);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}

/**
 * The same bounded read, returning the exact received bytes for callers that forward them unchanged.
 *
 * An optional `signal` bounds how long the peer may take to finish sending: on abort the read resolves
 * null and cancels the stream once, so a caller that admits the request before reading its body can
 * also decide how long that body may occupy the admission. The caller records which terminal condition
 * ended the read from its own signal state as it happens, because this reader reports one null for
 * every refusal.
 *
 * Cancellation never blocks the return. A stream whose `cancel()` never settles would otherwise hold
 * the caller for as long as the peer keeps the socket open, which is exactly the bound the abort
 * exists to impose.
 */
export async function readBoundedRequestBytes(
  req: Request,
  limit: number,
  signal?: AbortSignal,
  options?: { chunkIdleTimeoutMs?: number; onChunkIdleTimeout?: () => void },
): Promise<Uint8Array<ArrayBuffer> | null> {
  const contentLengthHeader = req.headers.get("content-length");
  let declaredExact: number | undefined;
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader.trim());
    if (Number.isInteger(declared) && declared > limit) {
      void req.body?.cancel().catch(() => {});
      return null;
    }
    if (Number.isInteger(declared) && declared > 0) declaredExact = declared;
  }
  const body = req.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let preallocated: Uint8Array<ArrayBuffer> | null = declaredExact !== undefined && declaredExact <= 256 * 1024
    ? new Uint8Array(declaredExact)
    : null;
  let total = 0;
  let idleTimedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const chunkIdleTimeoutMs = options?.chunkIdleTimeoutMs !== undefined && options.chunkIdleTimeoutMs > 0
    ? options.chunkIdleTimeoutMs
    : 0;
  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const armIdleTimer = () => {
    clearIdleTimer();
    if (chunkIdleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      options?.onChunkIdleTimeout?.();
      void reader.cancel(new Error("request upload chunk idle timeout")).catch(() => {});
    }, chunkIdleTimeoutMs);
  };
  // A pending read returns only when the peer sends or disconnects, so the abort must cancel the
  // stream; otherwise a stalled upload would hold the caller for as long as the peer keeps the
  // socket open.
  const onAbort = signal === undefined ? undefined : () => { void reader.cancel(signal.reason).catch(() => {}); };
  if (onAbort !== undefined && signal !== undefined) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    for (;;) {
      if (signal?.aborted || idleTimedOut) return null;
      armIdleTimer();
      const { done, value } = await reader.read();
      clearIdleTimer();
      if (signal?.aborted || idleTimedOut) return null;
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const nextTotal = total + value.byteLength;
      if (nextTotal > limit) return null;
      if (preallocated !== null) {
        if (nextTotal <= preallocated.byteLength) {
          preallocated.set(value, total);
          total = nextTotal;
          continue;
        }
        // Peer sent more bytes than its Content-Length claim (still <= limit): spill cleanly to chunks.
        chunks.push(preallocated.subarray(0, total));
        preallocated = null;
      }
      total = nextTotal;
      chunks.push(value);
    }
  } finally {
    clearIdleTimer();
    if (onAbort !== undefined && signal !== undefined) signal.removeEventListener("abort", onAbort);
    // Cancel rather than only releasing the lock: on the reject path the peer may still be
    // sending, and an uncancelled body keeps that transfer alive. The return does not wait for
    // the cancellation to settle, so a peer cannot extend the read past its abort.
    void reader.cancel().catch(() => {});
  }
  if (preallocated !== null) {
    return total === preallocated.byteLength ? preallocated : preallocated.slice(0, total);
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) {
    const single = chunks[0]!;
    if (single.buffer instanceof ArrayBuffer && single.byteOffset === 0 && single.byteLength === single.buffer.byteLength) {
      return single as Uint8Array<ArrayBuffer>;
    }
    const copy = new Uint8Array(single.byteLength);
    copy.set(single);
    return copy;
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

export type RelayBodyDecodeResult =
  | { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer>; readonly decoded: boolean }
  | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string; readonly reason: string };

/**
 * Decode an optional hop-by-hop relay compression layer (`X-OpenCodex-Relay-Encoding`) on a
 * pass-through request body without changing any end-to-end `Content-Encoding` header.
 */
export async function decodeRelayTransportBody(
  req: Request,
  rawBytes: Uint8Array<ArrayBuffer>,
  maxDecodedBytes: number,
): Promise<RelayBodyDecodeResult> {
  const rawRelayHeader = req.headers.get(RELAY_BODY_ENCODING_HEADER);
  if (rawRelayHeader === null) return { ok: true, bytes: rawBytes, decoded: false };
  const relayCoding = rawRelayHeader.trim().toLowerCase();
  if (!relayCoding || relayCoding === "identity") {
    return { ok: true, bytes: rawBytes, decoded: false };
  }
  const upstreamCoding = (req.headers.get("content-encoding") ?? "").trim().toLowerCase();
  if (upstreamCoding && upstreamCoding !== "identity") {
    return {
      ok: false,
      status: 400,
      message: "relay transport encoding cannot be combined with Content-Encoding",
      reason: "relay-encoding-conflict",
    };
  }
  const isGzip = relayCoding === "gzip" || relayCoding === "x-gzip";
  const isZstd = relayCoding === "zstd";
  if (!isGzip && !isZstd) {
    return {
      ok: false,
      status: 415,
      message: "unsupported relay transport encoding",
      reason: "unsupported-relay-encoding",
    };
  }
  try {
    const out = isGzip
      ? await gunzipAsync(rawBytes, { maxOutputLength: maxDecodedBytes })
      : await zstdDecompressAsync(rawBytes, { maxOutputLength: maxDecodedBytes });
    if (out.byteLength > maxDecodedBytes) {
      return {
        ok: false,
        status: 413,
        message: "request body exceeds the pass-through limit",
        reason: "body-too-large",
      };
    }
    const bytes: Uint8Array<ArrayBuffer> =
      out.buffer instanceof ArrayBuffer && out.byteOffset === 0 && out.byteLength === out.buffer.byteLength
        ? new Uint8Array(out.buffer, 0, out.byteLength)
        : Uint8Array.from(out);
    return { ok: true, bytes, decoded: true };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
    if (code === "ERR_BUFFER_TOO_LARGE") {
      return {
        ok: false,
        status: 413,
        message: "request body exceeds the pass-through limit",
        reason: "body-too-large",
      };
    }
    return {
      ok: false,
      status: 400,
      message: "invalid relay-encoded request body",
      reason: "invalid-relay-encoding",
    };
  }
}

/**
 * Name WHICH configured credential was admitted, so a multi-key operator can attribute a
 * catalog read.
 *
 * Scoped to configured keys on purpose: an environment token or a loopback bind has no key
 * to name, and emitting one anyway would invent an attribution that does not exist. 200 only
 * — this route emits no validator and therefore never answers 304.
 *
 * An id that fails the header-safe pattern is omitted rather than sanitized, with one warning
 * that does NOT repeat the id: logging the offending value is how a malformed id becomes a
 * log-injection vector instead of a dropped header.
 */
export function withRemoteCatalogKeyId(response: Response, admission: DataPlaneAdmission): Response {
  if (response.status !== 200 || admission.kind !== "configured") return response;
  if (!REMOTE_CATALOG_KEY_ID_PATTERN.test(admission.keyId)) {
    console.warn("[remote-catalog] configured API key id is not header-safe; omitting x-opencodex-key-id");
    return response;
  }
  response.headers.set("x-opencodex-key-id", admission.keyId);
  return response;
}
