import { Buffer } from "node:buffer";
import { brotliDecompress, gunzip, inflateRaw, inflate, zstdDecompress } from "node:zlib";
import { promisify } from "node:util";
import { recordBodyPhase } from "../lib/runtime-telemetry-store";
import type { RequestLogContext } from "./request-log";
import type { TranslatorBudget } from "../lib/translator-budget";
import type { TurnStringSizes } from "../lib/turn-string-sizes";
import { createInboundBodyBudget, DEFAULT_CONCURRENT_INBOUND_BODY_BYTES, INBOUND_BODY_QUEUE_TIMEOUT_MS, takeAdmittedHttpBody, updateInboundBodyReservation, type InboundBodyLease } from "./inbound-body-budget";
import { MAX_ACTIVE_TURNS } from "../lib/admission";
import { assertNoDuplicateTopLevelKey, DuplicateJsonKeyError } from "./json-body-parse";
import { scanStrictMessagesJsonBytes, type StrictMessagesBodyScan } from "./claude-messages-byte-scan";
import { serializedJsonByteLength } from "./json-serialized-bytes";
import { OFF_THREAD_PARSE_MIN_BYTES, parseJsonBodyOffThread } from "./request-json-offload";

export { DuplicateJsonKeyError };

const decompressBrotli = promisify(brotliDecompress);
const decompressGzip = promisify(gunzip);
const decompressDeflate = promisify(inflate);
const decompressRawDeflate = promisify(inflateRaw);
const decompressZstd = promisify(zstdDecompress);

/**
 * Request-body decompression for the /v1/responses data plane.
 *
 * Codex CLI compresses Responses HTTP bodies with zstd when its
 * `enable_request_compression` feature fires (default ON): auth is the codex
 * backend AND the provider is the built-in `openai` id (codex-rs client.rs
 * responses_request_compression). Under Design B injection the provider id IS
 * `openai`, so the HTTP fallback path (WebSocket unavailable) delivers
 * `content-encoding: zstd` bodies that `req.json()` cannot parse.
 */

/**
 * Cap decompressed request bodies (a compressed bomb must not inflate unbounded). Codex compresses
 * EVERY responses request with zstd (no size threshold), and image-heavy histories inflate fast:
 * ~12 full-res screenshots as base64 already cross 64MB decompressed. The proxy is fed by the user's
 * own local Codex over loopback, so the bomb threat is weak; this cap is really an OOM guard. Keep it
 * generous enough that ordinary multi-image sessions decode, while still bounding a runaway body.
 */
export const MAX_DECOMPRESSED_BODY_BYTES = 256 * 1024 * 1024;

/**
 * Hard ceiling on the opt-in `maxInboundBodyBytes` (#3573).
 *
 * The opt-in exists because a 922k-token session serializes past the 256 MiB default, and the
 * request that crosses it is the compaction request itself — so the session can no longer
 * shrink and is stuck. An UNBOUNDED inbound cap is not an acceptable answer: this admission
 * limit is the only thing standing between one request and the process heap, and
 * `readBoundedJsonRequestBody` materializes the body several times over (retained wire bytes,
 * decoded bytes, the decoded string, the serialized measurement string, and the parsed object
 * graph), so peak RSS is a MULTIPLE of whatever is admitted here. 512 MiB is the largest value
 * that keeps that multiple survivable on an ordinary machine, and it is what #3573 asked for.
 */
export const MAX_CONFIGURABLE_INBOUND_BODY_BYTES = 512 * 1024 * 1024;

/** Floor for the opt-in. Below this an ordinary multi-image turn cannot be admitted at all. */
export const MIN_CONFIGURABLE_INBOUND_BODY_BYTES = 1024 * 1024;

/**
 * Resolve the configured inbound admission limit, clamped to the supported range.
 *
 * Pure and total on purpose: the schema in `src/config.ts` degrades an invalid hand edit to
 * `undefined` rather than failing the parse, so the schema cannot be the place the ceiling is
 * enforced. Every caller resolves through here, which makes this the single auditable bound
 * regardless of how the config object was produced.
 *
 * Omitted, zero, or non-finite = the 256 MiB default, so an unconfigured proxy admits exactly
 * what it admits today.
 */
export function resolveInboundBodyLimitBytes(configured: number | undefined): number {
  if (configured === undefined || !Number.isFinite(configured) || configured <= 0) {
    return MAX_DECOMPRESSED_BODY_BYTES;
  }
  return Math.min(
    Math.max(Math.floor(configured), MIN_CONFIGURABLE_INBOUND_BODY_BYTES),
    MAX_CONFIGURABLE_INBOUND_BODY_BYTES,
  );
}

/**
 * Render a byte count, or nothing at all. `DecompressedBodyTooLargeError` accepts non-finite
 * and untyped values from legacy callers and deliberately keeps them out of its own message;
 * the client-facing message inherits that rule rather than printing `NaN MB`.
 */
function megabytes(bytes: number): string | null {
  return Number.isFinite(bytes) && bytes >= 0 && bytes <= Number.MAX_SAFE_INTEGER
    ? (bytes / (1024 * 1024)).toFixed(1)
    : null;
}

const INBOUND_CEILING_MB = (MAX_CONFIGURABLE_INBOUND_BODY_BYTES / (1024 * 1024)).toFixed(1);


export class UnsupportedContentEncodingError extends Error {
  constructor(readonly encoding: string) {
    super(`Unsupported content-encoding: ${encoding}`);
  }
}

/**
 * Bounds how long a JSON data-plane request may spend uploading its body once Bun's raw socket
 * idleTimeout is disabled, keeping uploads inside the 240 s hub shutdown drain budget (matching
 * `/agy`'s 120 s total / 60 s chunk-idle limits).
 */
export const DEFAULT_REQUEST_BODY_UPLOAD_TIMEOUT_MS = 120_000;
export const DEFAULT_REQUEST_BODY_CHUNK_IDLE_TIMEOUT_MS = 60_000;
export const REQUEST_BODY_UPLOAD_TIMEOUT_MESSAGE = "The request body did not finish uploading before the proxy deadline";
let requestBodyUploadTimeoutMs = DEFAULT_REQUEST_BODY_UPLOAD_TIMEOUT_MS;
let requestBodyChunkIdleTimeoutMs = DEFAULT_REQUEST_BODY_CHUNK_IDLE_TIMEOUT_MS;

/** Test-only: shrink upload deadlines so slow-upload cases complete in milliseconds. */
export function setRequestBodyUploadTimeoutsForTests(totalMs: number | undefined, chunkIdleMs?: number | undefined): void {
  requestBodyUploadTimeoutMs = totalMs ?? DEFAULT_REQUEST_BODY_UPLOAD_TIMEOUT_MS;
  requestBodyChunkIdleTimeoutMs = chunkIdleMs ?? (totalMs !== undefined
    ? Math.min(DEFAULT_REQUEST_BODY_CHUNK_IDLE_TIMEOUT_MS, totalMs)
    : DEFAULT_REQUEST_BODY_CHUNK_IDLE_TIMEOUT_MS);
}

export type RequestBodyUploadTimeoutCause = "total" | "body-idle";

export class RequestBodyUploadTimeoutError extends Error {
  constructor(
    readonly causeKind: RequestBodyUploadTimeoutCause,
    readonly elapsedMs: number,
    readonly wireBytes: number,
    readonly stage: "wire" | "identity-admission" | "parse-admission" = "wire",
  ) {
    super(`Request body upload timed out (${causeKind}) after ${elapsedMs}ms`);
    this.name = "RequestBodyUploadTimeoutError";
  }
}

/**
 * This proxy failed while reading a request body; the caller's bytes were not the cause.
 *
 * Bad input reaches the readers as a plain `Error` with a zlib code or as a `SyntaxError`, and a
 * cancelled upload as an `AbortError`. A `TypeError` or `ReferenceError` comes only from this
 * proxy's own calls, so it is answered as a server error and never as an invalid request.
 */
export class RequestBodyReadFaultError extends Error {
  constructor(cause: TypeError | ReferenceError) {
    super("OpenCodex could not read this request because of an internal error. It was not sent to a provider.", { cause });
    this.name = "RequestBodyReadFaultError";
  }
}

function classifyBodyReadError(error: unknown): unknown {
  if (!(error instanceof TypeError || error instanceof ReferenceError)) return error;
  const code = (error as NodeJS.ErrnoException).code;
  console.error(`[request-body] internal read fault: ${error.name}${code ? ` ${code}` : ""}: ${error.message.slice(0, 200)}`);
  return new RequestBodyReadFaultError(error);
}

/** Emit one single-line redacted warning for a data-plane JSON upload deadline refusal. */
export function logRequestBodyUploadTimeout(
  label: string, error: RequestBodyUploadTimeoutError, logCtx?: RequestLogContext, requestId?: string,
): void {
  // Only a failure of this inbound read proves the turn was never sent. An origin 408 does not.
  if (logCtx && !logCtx.activeAttempt && !logCtx.attempts?.length && !logCtx.sentProvider && logCtx.firstOutputMs === undefined) {
    logCtx.terminalSource = "synthetic";
    logCtx.errorCode = logCtx.localTerminalReason = "request_body_upload_timeout";
    logCtx.causeHint = "transport-unsent";
  }
  console.warn(`[${label}] request body upload timeout ${JSON.stringify({
    timeoutCause: error.causeKind,
    elapsedMs: error.elapsedMs,
    wireBytes: error.wireBytes,
    stage: error.stage,
    request: requestId && /^ocx-[0-9a-f]{32}$/.test(requestId) ? requestId : undefined,
  })}`);
}

export type BodySizeMeasurement =
  | "declared_wire"
  | "observed_wire_lower_bound"
  | "decoded_exact"
  | "decoded_lower_bound";

export class DecompressedBodyTooLargeError extends Error {
  readonly measurement: BodySizeMeasurement | null;

  constructor(
    readonly bytes: number,
    readonly limit: number = MAX_DECOMPRESSED_BODY_BYTES,
    measurement: BodySizeMeasurement | null = null,
  ) {
    // Legacy callers supply no provenance. Only fixed categories and finite
    // numbers may reach the public message, including calls from untyped code.
    const category = measurement === "declared_wire" || measurement === "observed_wire_lower_bound"
      || measurement === "decoded_exact" || measurement === "decoded_lower_bound"
      ? measurement : null;
    const suffix = category !== null && Number.isFinite(bytes) && bytes >= 0
      && Number.isFinite(limit) && limit >= 0
      ? ` [measurement=${category}; bytes=${bytes}]` : "";
    super(`Decompressed request body exceeds ${Number.isFinite(limit) ? limit : "unknown"} bytes${suffix}`);
    this.measurement = category;
  }
}

/**
 * Name OpenCodex as the refuser, and name the lever.
 *
 * #4112 gave the UPSTREAM context refusal on `/v1/responses` its own HTTP 413 with
 * `context_length_exceeded`. That makes the two 413s on this surface look alike to a client
 * while having opposite remedies: the upstream one means the provider will not take the turn,
 * this one means the proxy never read it and a config key would have let it through. The
 * wording deliberately avoids "context window"/"context length", which `classifyError` treats
 * as evidence of an upstream context verdict.
 */
export function describeInboundBodyRefusal(error: DecompressedBodyTooLargeError, limitSource?: "xai-edit"): string {
  // A lower-bound measurement stopped counting at the cap; reporting it as exact would be a lie.
  const approximate = error.measurement === "declared_wire" || error.measurement === "decoded_exact"
    ? "" : "at least ";
  const observed = megabytes(error.bytes);
  const limit = megabytes(error.limit);
  const sizes = limit === null
    ? "the body is above the inbound admission limit"
    : observed === null
      ? `the body is above the ${limit} MB inbound admission limit`
      : `the body is ${approximate}${observed} MB, above the ${limit} MB inbound admission limit`;
  if (limitSource === "xai-edit") {
    return `OpenCodex refused this xAI image edit: ${sizes}. Reduce the edit payload to fit the fixed per-request limit.`;
  }
  return `OpenCodex refused this request before reading it: ${sizes}. `
    + "This is a local proxy limit, not a provider refusal. Raise \"maxInboundBodyBytes\" in "
    + `config.json (ceiling ${INBOUND_CEILING_MB} MB) and restart the proxy, or compact the `
    + "conversation earlier.";
}

function assertBodySizeWithinLimit(
  body: Uint8Array,
  maxBytes: number,
  measurement: BodySizeMeasurement = "decoded_exact",
): Uint8Array {
  if (body.byteLength > maxBytes) throw new DecompressedBodyTooLargeError(body.byteLength, maxBytes, measurement);
  return body;
}

function declaredBodyLength(req: Request): number | null {
  const raw = req.headers.get("content-length");
  if (raw === null || raw.trim() === "") return null;
  const length = Number(raw);
  return Number.isFinite(length) && length >= 0 ? length : null;
}

function cancelStreamWithoutWaiting(stream: ReadableStream<Uint8Array> | null, reason: unknown): void {
  if (!stream || stream.locked) return;
  try {
    void stream.cancel(reason).catch(() => undefined);
  } catch {
    // A non-standard stream may throw synchronously from cancel().
  }
}

function cancelReaderWithoutWaiting(reader: ReadableStreamDefaultReader<Uint8Array>, reason: unknown): void {
  // Request.clone() tees can leave cancel() pending until the other branch
  // drains. Cancellation must never extend this reader's own admission bound.
  try {
    void reader.cancel(reason).catch(() => undefined);
  } catch {
    // A non-standard reader may throw synchronously from cancel().
  }
}

function finalizeUploadBuffer(retained: Uint8Array<ArrayBuffer>, retainedBytes: number): Uint8Array<ArrayBuffer> {
  if (retained.buffer.resizable) {
    // node:zlib rejects TypedArrays backed by a resizable ArrayBuffer
    // (ERR_INVALID_ARG_VALUE); convert to a fixed-length buffer once
    // streaming finishes while preserving resizable growth during read.
    return typeof retained.buffer.transferToFixedLength === "function"
      ? new Uint8Array(retained.buffer.transferToFixedLength(retainedBytes))
      : retained.slice(0, retainedBytes);
  }
  return retainedBytes === retained.byteLength
    ? retained
    : retained.slice(0, retainedBytes);
}

async function readRequestBodyBytesCapped(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  declaredLength: number | null,
  signal?: AbortSignal,
  reserveLargeInput?: (signal: AbortSignal) => Promise<void>,
): Promise<Uint8Array> {
  if (signal?.aborted) {
    cancelStreamWithoutWaiting(body, signal.reason);
    throw signal.reason;
  }
  if (!body) return new Uint8Array(0);

  const reader = body.getReader();
  // Keep one geometric buffer instead of one object per transport chunk. A
  // hostile peer can fragment a bounded payload into arbitrarily many chunks.
  // A declaration may reduce an allocation but must never enlarge one or truncate a read.
  const hint = declaredLength !== null && Number.isSafeInteger(declaredLength) && declaredLength > 0 ? declaredLength : maxBytes;
  let retained = new Uint8Array(Math.min(hint, 64 * 1024));
  // Limit virtual reservations even if the client lies. Larger bodies still
  // use the ordinary geometric reader and the same configured byte limit.
  let reserve = declaredLength !== null && Number.isSafeInteger(declaredLength)
    && declaredLength >= 2 * 1024 * 1024 && declaredLength <= 16 * 1024 * 1024
    && typeof ArrayBuffer.prototype.resize === "function" ? declaredLength : 0;
  let retainedBytes = 0;
  let aborted = false;
  let abortReason: unknown;
  let uploadTimeoutError: RequestBodyUploadTimeoutError | undefined;
  let waitingForInput: AbortController | undefined;
  let cancellationStarted = false;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const startedAt = Date.now();
  const clearIdleTimer = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const cancel = (reason: unknown): void => {
    if (cancellationStarted) return;
    cancellationStarted = true;
    waitingForInput?.abort(reason);
    cancelReaderWithoutWaiting(reader, reason);
  };
  const triggerUploadTimeout = (causeKind: RequestBodyUploadTimeoutCause): void => {
    if (aborted || uploadTimeoutError !== undefined) return;
    uploadTimeoutError = new RequestBodyUploadTimeoutError(causeKind, Math.max(0, Date.now() - startedAt), retainedBytes,
      waitingForInput ? "identity-admission" : "wire");
    cancel(uploadTimeoutError);
  };
  const armIdleTimer = (): void => {
    clearIdleTimer();
    if (requestBodyChunkIdleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => triggerUploadTimeout("body-idle"), requestBodyChunkIdleTimeoutMs);
  };
  const onAbort = (): void => {
    if (uploadTimeoutError !== undefined) return;
    aborted = true;
    abortReason = signal?.reason;
    cancel(abortReason);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  // Close the narrow race between the preflight check and listener install.
  if (signal?.aborted) onAbort();
  if (!aborted && requestBodyUploadTimeoutMs > 0) {
    totalTimer = setTimeout(() => triggerUploadTimeout("total"), requestBodyUploadTimeoutMs);
  }

  try {
    while (true) {
      if (uploadTimeoutError !== undefined) throw uploadTimeoutError;
      if (aborted) throw abortReason;
      armIdleTimer();
      const { value, done } = await reader.read();
      clearIdleTimer();
      // cancel() can resolve a pending read as EOF. Preserve the caller's
      // original abort reason or upload timeout instead of misclassifying that as a clean body.
      if (uploadTimeoutError !== undefined) throw uploadTimeoutError;
      if (aborted) throw abortReason;
      if (done) return finalizeUploadBuffer(retained, retainedBytes);
      if (!value || value.byteLength === 0) continue;

      if (value.byteLength > maxBytes - retainedBytes) {
        const error = new DecompressedBodyTooLargeError(retainedBytes + value.byteLength, maxBytes, "observed_wire_lower_bound");
        cancel(error);
        throw error;
      }

      const required = retainedBytes + value.byteLength;
      if (reserveLargeInput && required >= OFF_THREAD_PARSE_MIN_BYTES) {
        waitingForInput = new AbortController();
        await reserveLargeInput(waitingForInput.signal);
        waitingForInput = undefined;
        reserveLargeInput = undefined;
        if (uploadTimeoutError !== undefined) throw uploadTimeoutError;
        if (aborted) throw abortReason;
      }
      if (required > retained.byteLength) {
        // Commit pages as data arrives for large uploads; never trust declaredLength as an admission limit.
        const ceiling = required <= hint ? hint : maxBytes;
        const capacity = Math.min(ceiling, Math.max(retained.byteLength * 2, required));
        if (retained.buffer.resizable && required <= retained.buffer.maxByteLength) {
          retained.buffer.resize(Math.min(capacity, retained.buffer.maxByteLength));
        } else {
          let grown: Uint8Array<ArrayBuffer> | undefined;
          if (reserve > capacity) {
            try {
              grown = new Uint8Array(new ArrayBuffer(capacity, { maxByteLength: reserve }));
            } catch (error) {
              if (!(error instanceof RangeError)) throw error;
            }
          }
          reserve = 0;
          grown ??= new Uint8Array(capacity);
          grown.set(retained.subarray(0, retainedBytes));
          retained = grown;
        }
      }
      retained.set(value, retainedBytes);
      retainedBytes = required;
    }
  } catch (error) {
    const failure = uploadTimeoutError ?? (aborted ? abortReason : error);
    cancel(failure);
    throw failure;
  } finally {
    if (totalTimer !== undefined) clearTimeout(totalTimer);
    clearIdleTimer();
    signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // A pending cancellation can retain the lock briefly; never await it.
    }
  }
}

async function inflateDeflateBody(compressed: Uint8Array<ArrayBuffer>, opts: { maxOutputLength: number }): Promise<Uint8Array> {
  // HTTP "deflate" appears both zlib-wrapped and raw in the wild (Bun.deflateSync emits raw,
  // which the previous Bun.inflateSync accepted). Try zlib-wrapped first, fall back to raw —
  // but never swallow the size-cap abort.
  try {
    return await decompressDeflate(compressed, opts);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ERR_BUFFER_TOO_LARGE") throw err;
    return decompressRawDeflate(compressed, opts);
  }
}

/**
 * Bounded async decompression concurrency semaphore. Allows parallel zstd/gzip/br uploads across
 * Bun's threadpool without unbounded concurrent decoded buffers, and skips jobs aborted while queued.
 */
export const MAX_CONCURRENT_DECODES = 6;
let activeDecodeJobs = 0;
const pendingDecodeQueue = new Set<() => void>();

function acquireDecodeSlot(signal?: AbortSignal, measure = false): Promise<void> {
  if (activeDecodeJobs < MAX_CONCURRENT_DECODES) {
    activeDecodeJobs += 1;
    if (measure) recordBodyPhase("codec_wait", 0);
    return Promise.resolve();
  }
  const queuedAt = measure ? performance.now() : 0;
  return new Promise<void>((resolve, reject) => {
    const admit = () => {
      if (measure) recordBodyPhase("codec_wait", performance.now() - queuedAt);
      signal?.removeEventListener("abort", cancel);
      resolve();
    };
    const cancel = () => {
      if (pendingDecodeQueue.delete(admit)) reject(signal?.reason);
    };
    pendingDecodeQueue.add(admit);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

function releaseDecodeSlot(): void {
  const next = pendingDecodeQueue.values().next();
  if (next.done) activeDecodeJobs--;
  else {
    pendingDecodeQueue.delete(next.value);
    next.value();
  }
}

function runDecodeJob(
  raw: Uint8Array,
  signal: AbortSignal | undefined,
  decode: (input: Uint8Array) => Promise<Uint8Array>,
  takeCancelledLease?: () => InboundBodyLease | undefined,
  measure = false,
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const run = (async (): Promise<Uint8Array> => {
    await acquireDecodeSlot(signal, measure);
    try {
      signal?.throwIfAborted();
      return await decode(raw);
    } finally {
      releaseDecodeSlot();
    }
  })();
  if (!signal) return run;
  return new Promise<Uint8Array>((resolve, reject) => {
    const onAbort = () => {
      // The caller can leave immediately, but native inflation cannot be interrupted.
      const lease = takeCancelledLease?.();
      if (lease) void run.then(lease.release, lease.release);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    run.finally(() => signal.removeEventListener("abort", onAbort)).then(resolve, reject);
  });
}

/**
 * `signal` ends the wait for a compressed body: a caller that aborts while queued or decoding gets
 * the signal's reason immediately, and an aborted request's body is never decoded.
 */
export async function decodeRequestBody(
  raw: Uint8Array,
  contentEncoding: string | null,
  maxBytes: number = MAX_DECOMPRESSED_BODY_BYTES,
  signal?: AbortSignal,
  takeCancelledLease?: () => InboundBodyLease | undefined,
  measure = false,
): Promise<Uint8Array> {
  const encoding = (contentEncoding ?? "").trim().toLowerCase();
  if (encoding === "" || encoding === "identity") return assertBodySizeWithinLimit(raw, maxBytes);
  return runDecodeJob(raw, signal, input => decodeCompressedBody(input, encoding, maxBytes), takeCancelledLease, measure);
}

async function decodeCompressedBody(raw: Uint8Array, encoding: string, maxBytes: number): Promise<Uint8Array> {
  const compressed = raw as Uint8Array<ArrayBuffer>;
  // `maxOutputLength` makes zlib abort DURING inflation (ERR_BUFFER_TOO_LARGE), so a
  // decompression bomb never allocates beyond the cap — checking after the fact would
  // already have paid the full allocation (review finding, PR #96).
  const opts = { maxOutputLength: maxBytes };
  let decoded: Uint8Array;
  try {
    if (encoding === "zstd") decoded = await decompressZstd(compressed, opts);
    else if (encoding === "gzip" || encoding === "x-gzip") decoded = await decompressGzip(compressed, opts);
    else if (encoding === "deflate") decoded = await inflateDeflateBody(compressed, opts);
    else if (encoding === "br") decoded = await decompressBrotli(compressed, opts);
    // Multi-codings ("zstd, gzip") and unknown tokens are rejected rather than guessed.
    else throw new UnsupportedContentEncodingError(encoding);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ERR_BUFFER_TOO_LARGE") {
      // Inflation stopped at the cap; the full decoded size was never measured.
      throw new DecompressedBodyTooLargeError(maxBytes + 1, maxBytes, "decoded_lower_bound");
    }
    throw err;
  }
  return assertBodySizeWithinLimit(decoded, maxBytes);
}

// An unfinished upload must not occupy space needed to inflate a completed request.
const identityUploads = createInboundBodyBudget(DEFAULT_CONCURRENT_INBOUND_BODY_BYTES, MAX_ACTIVE_TURNS);
const parseInputs = createInboundBodyBudget(DEFAULT_CONCURRENT_INBOUND_BODY_BYTES, MAX_ACTIVE_TURNS);

export function requestPreparationMetrics() {
  const identity = identityUploads.snapshot();
  const parse = parseInputs.snapshot();
  const { queuedBytes, waitingWireBytes } = parseInputs.queueBytes();
  return {
    identity_reserved_bytes: identity.reservedBytes,
    identity_queued_requests: identity.queuedRequests,
    identity_queued_bytes: identityUploads.queueBytes().queuedBytes,
    parse_reserved_bytes: parse.reservedBytes,
    parse_queued_requests: parse.queuedRequests,
    parse_queued_bytes: queuedBytes,
    parse_waiting_wire_bytes: waitingWireBytes,
    codec_active: activeDecodeJobs,
    codec_queued: pendingDecodeQueue.size,
  };
}

export function requestPreparationBytes(): number {
  const preparation = requestPreparationMetrics();
  return preparation.identity_reserved_bytes + preparation.parse_reserved_bytes;
}

export interface BoundedStrictMessagesBody {
  wire: Uint8Array;
  decoded: Uint8Array;
  rawBytes: number;
  decodedBytes: number;
  scan: StrictMessagesBodyScan;
  /** Parse the already-decoded bytes into a full AST (used only when /hybrid selects the bridge lane). */
  parseFullBody: (sizes?: TurnStringSizes) => Promise<unknown>;
  /** Release temporary decoded-body budget observations once strict metadata/shape extraction finishes. */
  releaseDecodedObservation: () => void;
}

interface PreparedRequestBodyBytes {
  raw: Uint8Array;
  decoded: Uint8Array;
  rawBytes: number;
  decodedBytes: number;
  admissionMs: number;
  measureBodyPhases: boolean;
  readSignal: AbortSignal;
  releaseRaw: (() => void) | undefined;
  releaseDecoded: (() => void) | undefined;
  releaseLeases: () => void;
}

async function prepareBoundedRequestBodyBytes(
  req: Request,
  maxBytes: number,
  budget: TranslatorBudget | undefined,
  options: { signal?: AbortSignal; retainWire: boolean; offThread: boolean },
): Promise<PreparedRequestBodyBytes> {
  const encoding = req.headers.get("content-encoding");
  const declaredLength = declaredBodyLength(req);
  // Reject an honest oversized declaration before reading. Missing, malformed,
  // and dishonest declarations remain bounded by the streaming reader below.
  if (declaredLength !== null && declaredLength > maxBytes) {
    const error = new DecompressedBodyTooLargeError(declaredLength, maxBytes, "declared_wire");
    cancelStreamWithoutWaiting(req.body, error);
    throw error;
  }
  const readSignal = options.signal ?? req.signal;
  const measureBodyPhases = takeAdmittedHttpBody(req);
  const coding = encoding?.trim().toLowerCase();
  const compressed = !!coding && coding !== "identity";
  const workerEligible = options.offThread && maxBytes >= OFF_THREAD_PARSE_MIN_BYTES;
  let uploadLease: InboundBodyLease | undefined;
  let parseLease: InboundBodyLease | undefined;
  let admissionMs = 0;
  const reserveUpload = async (signal: AbortSignal) => {
    const start = performance.now();
    const lease = await identityUploads.acquire(Math.min(maxBytes, identityUploads.capacity()), signal);
    admissionMs = performance.now() - start;
    if (!lease) throw new RequestBodyUploadTimeoutError("total", admissionMs, 0, "identity-admission");
    uploadLease = lease;
    if (measureBodyPhases) recordBodyPhase("identity_wait", lease.grantedAt - start);
    readSignal.throwIfAborted();
  };
  let releaseRaw: (() => void) | undefined;
  let releaseDecoded: (() => void) | undefined;
  try {
    let raw: Uint8Array | undefined;
    const releaseReservation = budget && declaredLength !== null && declaredLength > 0
      ? budget.observeAcceptedRequestCopy(declaredLength) : undefined;
    try {
      const receiveStarted = measureBodyPhases ? performance.now() : 0;
      raw = await readRequestBodyBytesCapped(req.body, maxBytes, declaredLength, readSignal,
        workerEligible && !compressed ? reserveUpload : undefined);
      if (measureBodyPhases) recordBodyPhase("wire_receive", performance.now() - receiveStarted - admissionMs);
    } finally {
      releaseReservation?.();
    }
    assertBodySizeWithinLimit(raw, maxBytes, "observed_wire_lower_bound");
    const rawBytes = raw.byteLength;
    releaseRaw = budget?.observeAcceptedRequestCopy(rawBytes);
    if (workerEligible && (compressed || uploadLease)) {
      const start = performance.now();
      const inputBytes = compressed ? maxBytes : rawBytes;
      const lease = await parseInputs.acquire(Math.min(inputBytes, parseInputs.capacity()), readSignal, INBOUND_BODY_QUEUE_TIMEOUT_MS, rawBytes);
      const resumed = performance.now();
      admissionMs += resumed - start;
      if (!lease) throw new RequestBodyUploadTimeoutError("total", admissionMs, rawBytes, "parse-admission");
      parseLease = lease;
      if (measureBodyPhases) {
        recordBodyPhase("parse_wait", lease.grantedAt - start);
        recordBodyPhase("parse_resume", resumed - lease.grantedAt);
      }
      uploadLease?.release();
      uploadLease = undefined;
      readSignal.throwIfAborted();
    }
    const decodeStarted = measureBodyPhases ? performance.now() : 0;
    const decoded = await decodeRequestBody(raw, encoding, maxBytes, readSignal, () => {
      const lease = parseLease;
      parseLease = undefined;
      return lease;
    }, measureBodyPhases);
    parseLease?.shrink(decoded.byteLength);
    // The wire read honors the signal only while reading; a request cancelled during the decode
    // must not go on to be parsed and admitted.
    if (readSignal?.aborted) throw readSignal.reason;
    if (measureBodyPhases && decoded !== raw) recordBodyPhase("content_decode", performance.now() - decodeStarted);
    const decodedBytes = decoded.byteLength;
    releaseDecoded = decoded === raw ? undefined : budget?.observeAcceptedRequestCopy(decodedBytes);
    if (decoded !== raw && !options.retainWire) {
      releaseRaw?.(); releaseRaw = undefined;
    }
    const releaseLeases = () => {
      uploadLease?.release();
      uploadLease = undefined;
      parseLease?.release();
      parseLease = undefined;
    };
    return { raw, decoded, rawBytes, decodedBytes, admissionMs, measureBodyPhases, readSignal, releaseRaw, releaseDecoded, releaseLeases };
  } catch (error) {
    uploadLease?.release();
    parseLease?.release();
    releaseDecoded?.();
    releaseRaw?.();
    throw classifyBodyReadError(error);
  }
}

async function parsePreparedJsonBody(
  prepared: PreparedRequestBodyBytes,
  req: Request,
  budget: TranslatorBudget | undefined,
  options?: {
    emptyBodyFallback?: unknown;
    retainWire?: (bytes: Uint8Array) => void;
    rejectDuplicateTopLevelKeys?: boolean;
    sizes?: TurnStringSizes;
    onRead?: (wireBytes: number) => void;
    offThread?: boolean;
    skipDuplicateKeyCheck?: boolean;
    skipOnRead?: boolean;
  },
): Promise<unknown> {
  const { rawBytes, decodedBytes, admissionMs, measureBodyPhases, readSignal } = prepared;
  let raw: Uint8Array | undefined = prepared.raw;
  let decoded: Uint8Array | undefined = prepared.decoded;
  let releaseRaw = prepared.releaseRaw;
  let releaseDecoded = prepared.releaseDecoded;
  let releaseText: (() => void) | undefined;
  let text: string | undefined;
  try {
    let parsed: unknown;
    let parsedBytes: number;
    const jsonStarted = measureBodyPhases ? performance.now() - admissionMs : 0;
    const rejectDuplicates = !options?.skipDuplicateKeyCheck && options?.rejectDuplicateTopLevelKeys === true;
    const offloaded = options?.offThread && decoded.byteLength >= OFF_THREAD_PARSE_MIN_BYTES
      ? await parseJsonBodyOffThread(decoded, {
        allowEmpty: !!options && "emptyBodyFallback" in options,
        rejectDuplicateTopLevelKeys: rejectDuplicates,
        collectSizes: options.sizes !== undefined,
      }, readSignal)
      : undefined;
    if (offloaded) {
      // The worker held the text; account for it here until the decoded copy is dropped, as inline does.
      releaseText = budget?.observeAcceptedRequestCopy(offloaded.textBytes);
      releaseDecoded?.(); releaseDecoded = undefined;
      decoded = undefined;
      if (!options?.retainWire && raw !== undefined) {
        releaseRaw?.(); releaseRaw = undefined;
        raw = undefined;
      }
      if (offloaded.empty) {
        if (measureBodyPhases) recordBodyPhase("json_prepare", performance.now() - jsonStarted);
        updateInboundBodyReservation(req, Math.max(rawBytes, decodedBytes));
        if (!options?.skipOnRead) options?.onRead?.(rawBytes);
        return options?.emptyBodyFallback;
      }
      parsed = offloaded.value;
      parsedBytes = offloaded.parsedBytes;
      options?.sizes?.adopt(offloaded.sizes);
      releaseText?.(); releaseText = undefined;
    } else {
      text = new TextDecoder().decode(decoded);
      // Count UTF-8 without allocating another request-sized byte array for diagnostics.
      releaseText = budget?.observeAcceptedRequestCopy(Buffer.byteLength(text, "utf8"));
      // Each copy is dropped as soon as the next exists, so a body is never held three times over.
      releaseDecoded?.(); releaseDecoded = undefined;
      decoded = undefined;
      if (!options?.retainWire && raw !== undefined) {
        releaseRaw?.(); releaseRaw = undefined;
        raw = undefined;
      }
      if (options && "emptyBodyFallback" in options && text.trim() === "") {
        if (measureBodyPhases) recordBodyPhase("json_prepare", performance.now() - jsonStarted);
        updateInboundBodyReservation(req, Math.max(rawBytes, decodedBytes));
        if (!options?.skipOnRead) options.onRead?.(rawBytes);
        return options.emptyBodyFallback;
      }
      parsed = JSON.parse(text);
      if (rejectDuplicates) assertNoDuplicateTopLevelKey(text);
      releaseText?.(); releaseText = undefined;
      text = undefined;
      // Keep the serialized-size contract: normalization can expand numeric literals. The
      // measurement walks iteratively, so a deeply nested valid body cannot overflow the stack.
      parsedBytes = serializedJsonByteLength(parsed, options?.sizes);
    }
    if (measureBodyPhases) recordBodyPhase("json_prepare", performance.now() - jsonStarted);
    budget?.observeAcceptedRequestCopy(parsedBytes);
    updateInboundBodyReservation(req, Math.max(rawBytes, decodedBytes, parsedBytes));
    if (options?.retainWire && raw !== undefined) options.retainWire(raw);
    if (!options?.skipOnRead) options?.onRead?.(rawBytes);
    return parsed;
  } catch (error) {
    throw classifyBodyReadError(error);
  } finally {
    prepared.releaseLeases();
    releaseText?.();
    releaseDecoded?.();
    releaseRaw?.();
  }
}

/**
 * Read, bound, decompress, and single-pass validate a strict/hybrid Messages JSON body without
 * materializing a full JS AST. Callers that select a non-strict bridge lane call `parseFullBody()`.
 */
export async function readBoundedStrictMessagesBody(
  req: Request,
  maxBytes: number,
  budget?: TranslatorBudget,
  options?: {
    signal?: AbortSignal;
    rejectDuplicateTopLevelKeys?: boolean;
    onRead?: (wireBytes: number) => void;
  },
): Promise<BoundedStrictMessagesBody> {
  const prepared = await prepareBoundedRequestBodyBytes(req, maxBytes, budget, {
    signal: options?.signal,
    retainWire: true,
    offThread: true,
  });
  let releaseCompact: (() => void) | undefined;
  let released = false;
  let parsedOnce = false;
  const releaseDecodedObservation = () => {
    if (released) return;
    released = true;
    prepared.releaseLeases();
    releaseCompact?.();
    releaseCompact = undefined;
    prepared.releaseDecoded?.();
    prepared.releaseDecoded = undefined;
    prepared.releaseRaw?.();
    prepared.releaseRaw = undefined;
  };
  try {
    const jsonStarted = prepared.measureBodyPhases ? performance.now() - prepared.admissionMs : 0;
    const scan = scanStrictMessagesJsonBytes(prepared.decoded, {
      rejectDuplicateTopLevelKeys: options?.rejectDuplicateTopLevelKeys === true,
    });
    if (prepared.measureBodyPhases) recordBodyPhase("json_prepare", performance.now() - jsonStarted);
    releaseCompact = budget?.observeAcceptedRequestCopy(scan.compactBytes);
    updateInboundBodyReservation(req, Math.max(prepared.rawBytes, prepared.decodedBytes, scan.compactBytes));
    options?.onRead?.(prepared.rawBytes);
    return {
      wire: prepared.raw,
      decoded: prepared.decoded,
      rawBytes: prepared.rawBytes,
      decodedBytes: prepared.decodedBytes,
      scan,
      releaseDecodedObservation,
      parseFullBody: async (sizes?: TurnStringSizes) => {
        if (released || parsedOnce) throw new Error("Strict Messages body already parsed or released");
        parsedOnce = true;
        released = true;
        releaseCompact?.();
        releaseCompact = undefined;
        return parsePreparedJsonBody(prepared, req, budget, {
          sizes,
          offThread: true,
          skipDuplicateKeyCheck: true,
          skipOnRead: true,
        });
      },
    };
  } catch (error) {
    releaseDecodedObservation();
    throw classifyBodyReadError(error);
  }
}

/**
 * Parse a bounded JSON request body, transparently decoding compressed payloads.
 *
 * `options.signal`, when provided, replaces `req.signal` rather than composing with
 * it. Callers that need both (for example request disconnect plus a deadline) must
 * merge them into one AbortSignal before calling.
 */
export async function readBoundedJsonRequestBody(
  req: Request,
  maxBytes: number,
  budget?: TranslatorBudget,
  options?: {
    emptyBodyFallback?: unknown; signal?: AbortSignal; retainWire?: (bytes: Uint8Array) => void;
    /** Refuse a repeated top-level key, for callers that route on the parsed value but forward the raw bytes. */
    rejectDuplicateTopLevelKeys?: boolean;
    /** The Messages turn's string-size table: the parsed-body measurement records its large strings into it. */
    sizes?: TurnStringSizes;
    /** Called with the wire byte length once the whole body is read and parsed, for the request log. */
    onRead?: (wireBytes: number) => void;
    /**
     * Parse a body of `OFF_THREAD_PARSE_MIN_BYTES` or more on the parse worker so the serving
     * thread is not held for the decode, parse and sizing walk. Smaller bodies, and any body the
     * worker cannot take, parse inline with identical results and errors.
     */
    offThread?: boolean;
  },
): Promise<unknown> {
  const prepared = await prepareBoundedRequestBodyBytes(req, maxBytes, budget, {
    signal: options?.signal,
    retainWire: options?.retainWire !== undefined,
    offThread: options?.offThread === true,
  });
  return parsePreparedJsonBody(prepared, req, budget, options);
}

/**
 * Parse a JSON data-plane body using the shared admission cap.
 *
 * `maxBytes` is the resolved per-deployment limit from `resolveInboundBodyLimitBytes()`;
 * omitting it keeps the 256 MiB default for callers with no config in scope.
 */
export function readJsonRequestBody(
  req: Request,
  budget?: TranslatorBudget,
  maxBytes: number = MAX_DECOMPRESSED_BODY_BYTES,
  onRead?: (wireBytes: number) => void,
): Promise<unknown> {
  return readBoundedJsonRequestBody(req, maxBytes, budget, { onRead, offThread: true });
}
