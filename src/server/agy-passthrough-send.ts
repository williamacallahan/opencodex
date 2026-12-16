/**
 * The one physical send of the `/agy` lane, with exactly the headers it is given.
 *
 * `fetch` adds a wildcard `Accept` to a request that has none (an empty value is the only alternative),
 * and agy sends no `Accept`. The Node HTTP client sends the given header list plus `Host` and its own
 * connection framing, no redirect following and no decompression, so Google receives agy's headers
 * and bytes as agy wrote them.
 */
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP, type Socket } from "node:net";
import { DestinationDnsResolutionError, invalidatePositiveDnsCache, resolvePublicAddresses } from "../lib/destination-policy";
import { pinnedDialOptions, type PinnedAddress } from "../lib/pinned-dial";
import { redactSecretString, sanitizeLogMetadataString } from "../lib/redact";
import { sseFieldValue } from "../lib/sse-decoder";

export const MAX_PASSTHROUGH_SSE_LINE_BYTES = 64 * 1024;

/** Passively inspect bounded JSON or SSE payloads without changing relayed bytes. */
export function createPassthroughPayloadObserver(
  contentType: string | null,
  contentEncoding: string | null,
  maxJsonBytes: number,
  onPayload: (payload: unknown) => void,
  shouldParse?: (payload: string) => boolean,
  onOversizedSseLine?: () => void,
): { observe(chunk: Uint8Array): void; finish(): void } {
  const ct = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  const unencoded = !contentEncoding || contentEncoding.trim().toLowerCase() === "identity";
  let decoder = unencoded && ct === "text/event-stream" ? new TextDecoder() : null;
  let chunks: Uint8Array[] | null = unencoded && ct === "application/json" ? [] : null;
  let bytes = 0;
  let line = "";
  let lineBytes = 0;
  let dropping = false;
  const inspect = (text: string) => {
    try { onPayload(JSON.parse(text)); } catch { /* Invalid payloads are not usage. */ }
  };
  const flush = () => {
    if (!dropping) {
      const payload = sseFieldValue(line.trimEnd(), "data");
      if (payload && (!shouldParse || shouldParse(payload))) inspect(payload);
    }
    line = "";
    lineBytes = 0;
    dropping = false;
  };
  const dropLine = () => {
    if (dropping) return;
    dropping = true;
    line = "";
    // Reset UTF-8 decoder state so a split multibyte sequence in the dropped line cannot corrupt the next line.
    decoder = new TextDecoder();
    onOversizedSseLine?.();
  };
  const acceptBytes = (chunk: Uint8Array) => {
    let start = 0;
    while (start < chunk.byteLength) {
      const lf = chunk.indexOf(10, start);
      if (lf === -1) {
        const len = chunk.byteLength - start;
        if (!dropping && lineBytes + len <= MAX_PASSTHROUGH_SSE_LINE_BYTES) {
          line += decoder!.decode(start === 0 ? chunk : chunk.subarray(start), { stream: true });
          lineBytes += len;
        } else {
          dropLine();
        }
        break;
      }
      const len = lf - start;
      if (!dropping && lineBytes + len <= MAX_PASSTHROUGH_SSE_LINE_BYTES) {
        line += decoder!.decode(chunk.subarray(start, lf));
      } else {
        dropLine();
      }
      flush();
      start = lf + 1;
    }
  };
  return {
    observe(chunk) {
      if (decoder) acceptBytes(chunk);
      if (!chunks) return;
      bytes += chunk.byteLength;
      if (bytes > maxJsonBytes) chunks = null;
      else chunks.push(chunk);
    },
    finish() {
      if (decoder) {
        if (!dropping) line += decoder.decode();
        flush();
      }
      if (chunks && bytes > 0) inspect(new TextDecoder().decode(Buffer.concat(chunks)));
      chunks = null;
    },
  };
}

const AGENT_OPTIONS = {
  keepAlive: true,
  keepAliveMsecs: 10_000,
  maxSockets: 512,
  maxFreeSockets: 64,
  scheduling: "lifo" as const,
};
export const DEFAULT_AGY_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_AGY_HEADER_TIMEOUT_MS = 200_000;
export const DEFAULT_AGY_RPC_HEADER_TIMEOUT_MS = 30_000;
const DEFAULT_AGY_IDLE_SOCKET_TIMEOUT_MS = 10_000;
const DEFAULT_AGY_REUSED_WRITE_TIMEOUT_MS = 15_000;
let idleSocketTimeoutMs = DEFAULT_AGY_IDLE_SOCKET_TIMEOUT_MS;

function destroyIdleSocket(this: Socket): void {
  this.destroy();
}

function attachIdleSocketEviction(agent: HttpAgent | HttpsAgent): void {
  const baseGetName = agent.getName.bind(agent);
  agent.getName = (options?: Parameters<typeof baseGetName>[0]): string => {
    const pinnedPoolKey = (options as { _pinnedPoolKey?: string } | undefined)?._pinnedPoolKey ?? "";
    return `${baseGetName(options)}:${pinnedPoolKey}`;
  };
  agent.on("free", (socket: Socket) => {
    socket.removeListener("timeout", destroyIdleSocket);
    if (socket.destroyed) return;
    socket.once("timeout", destroyIdleSocket);
    socket.setTimeout(idleSocketTimeoutMs);
  });
}

const httpsAgent = new HttpsAgent(AGENT_OPTIONS);
const httpAgent = new HttpAgent(AGENT_OPTIONS);
attachIdleSocketEviction(httpsAgent);
attachIdleSocketEviction(httpAgent);
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "trailer", "te"]);

/** Test-only: shorten or restore the idle keep-alive socket eviction window. */
export function setAgyIdleSocketTimeoutMsForTests(ms: number | undefined): void {
  idleSocketTimeoutMs = ms ?? DEFAULT_AGY_IDLE_SOCKET_TIMEOUT_MS;
}

export class AgyUpstreamSendError extends Error {
  readonly phase: "connect" | "headers" | "aborted";
  readonly code?: string;
  readonly syscall?: string;
  readonly elapsedMs: number;
  readonly host: string;
  readonly reusedSocket?: boolean;

  constructor(
    message: string,
    detail: {
      phase: "connect" | "headers" | "aborted";
      code?: string;
      syscall?: string;
      elapsedMs: number;
      host: string;
      reusedSocket?: boolean;
      cause?: unknown;
    },
  ) {
    super(message, detail.cause !== undefined ? { cause: detail.cause } : undefined);
    this.name = "AgyUpstreamSendError";
    this.phase = detail.phase;
    this.code = detail.code;
    this.syscall = detail.syscall;
    this.elapsedMs = detail.elapsedMs;
    this.host = detail.host;
    this.reusedSocket = detail.reusedSocket;
  }
}

type TransportErrorShape = { code?: unknown; syscall?: unknown; cause?: unknown; errors?: unknown };

function pickTransportErrorField(error: unknown, field: "code" | "syscall"): string | null {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const raw = (current as TransportErrorShape)[field];
    if (typeof raw === "string" && raw.length > 0) return raw;
    if (typeof raw === "number") return String(raw);
    const { cause, errors } = current as TransportErrorShape;
    // An AggregateError (every pinned address failed to connect) holds the per-address errors, each with its own syscall.
    current = cause ?? (Array.isArray(errors) ? errors[0] : undefined);
  }
  return null;
}

function readErrorMessage(error: unknown): string {
  // Node and Bun leave an AggregateError's own message empty; the per-address errors name each refused address.
  if (error instanceof AggregateError && error.message === "") {
    const parts = error.errors.map(readErrorMessage).filter(message => message !== "");
    if (parts.length > 0) return [...new Set(parts)].join("; ");
  }
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return "[unprintable error]";
  }
}

/** Extract `code`, `syscall`, and a single-line redacted summary through the shared redactor SSOT. */
export function describeUpstreamTransportError(error: unknown): {
  code: string | null;
  syscall: string | null;
  message: string;
} {
  const scrubbedUrl = readErrorMessage(error).replace(/(\bhttps?:\/\/[^\s?#"'<>]+)[?#]\S*/gi, "$1");
  const redacted = redactSecretString(scrubbedUrl)
    .replace(/\b(Basic)(?:[^\S\r\n]+|%20|:)[^\s"',;]+/gi, "$1 [REDACTED]")
    .replace(/\b(Bearer)(?:%20|:)[^\s"',;]+/gi, "$1 [REDACTED]")
    .replace(/\s+/g, " ");
  return {
    code: pickTransportErrorField(error, "code"),
    syscall: pickTransportErrorField(error, "syscall"),
    message: sanitizeLogMetadataString(redacted, 200) ?? "",
  };
}

export interface SettledPassthroughBodyOptions {
  readonly source: ReadableStream<Uint8Array>;
  readonly settle: (status: number | "complete") => void;
  readonly abort: () => void;
  readonly abortStatus: () => 499 | 503 | undefined;
  readonly onError?: (error: unknown) => void;
  readonly onChunk?: (chunk: Uint8Array) => void;
}

/** Stream an upstream body with WHATWG pull/cancel serialization and guaranteed single settlement. */
export function createSettledPassthroughBody(options: SettledPassthroughBodyOptions): ReadableStream<Uint8Array> {
  const { source, settle, abort, abortStatus, onError } = options;
  const reader = source.getReader();
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (cancelled) return;
        if (done) {
          // A reply Google finished is genuine even when a shutdown or cancel raced its last read.
          settle("complete");
          controller.close();
          return;
        }
        controller.enqueue(value);
        options.onChunk?.(value);
      } catch (error) {
        if (cancelled) return;
        const status = abortStatus();
        settle(status ?? 502);
        if (status === undefined) {
          try {
            onError?.(error);
          } catch {
            // Diagnostics must never prevent upstream stream teardown.
          }
        }
        controller.error(error);
      }
    },
    cancel(reason) {
      cancelled = true;
      settle(abortStatus() ?? 499);
      abort();
      // A tee waits for both branches to close. A detached observer must not hold the client open.
      void reader.cancel(reason).catch(() => {});
    },
  });
}

export interface UpstreamFailureLogContext {
  readonly requestId?: string;
  readonly prefix: string;
  readonly targetKey: "method" | "rpcPath" | "path";
  readonly target: string;
  readonly account: string | undefined;
  readonly defaultPhase: "unknown" | "body";
  readonly startedAt: number;
  readonly cancelled: boolean;
  readonly draining: boolean;
  readonly reusedSocket?: boolean;
}

/** Emit one single-line redacted warning for genuine upstream/hub transport failures. */
export function logPassthroughUpstreamFailure(ctx: UpstreamFailureLogContext, error: unknown): void {
  if (ctx.cancelled && !ctx.draining) return;
  const upstreamErr = error instanceof AgyUpstreamSendError ? error : undefined;
  const detail = describeUpstreamTransportError(error);
  const common = {
    request: ctx.requestId,
    account: ctx.account ?? null,
    phase: upstreamErr?.phase ?? (ctx.cancelled ? "aborted" : ctx.defaultPhase),
    code: upstreamErr?.code ?? detail.code,
    syscall: upstreamErr?.syscall ?? detail.syscall,
    message: detail.message,
    elapsedMs: upstreamErr?.elapsedMs ?? Math.max(0, Date.now() - ctx.startedAt),
    reusedSocket: upstreamErr?.reusedSocket ?? ctx.reusedSocket ?? null,
    cancelled: ctx.cancelled,
    draining: ctx.draining,
  };
  const fields = ctx.targetKey === "method"
    ? { method: ctx.target, ...common }
    : ctx.targetKey === "rpcPath"
      ? { rpcPath: ctx.target, ...common }
      : { path: ctx.target, ...common };
  console.warn(`${ctx.prefix} upstream failure ${JSON.stringify(fields)}`);
}

export interface ExactResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly body: ReadableStream<Uint8Array>;
  readonly reusedSocket?: boolean;
}

function responseHeaders(message: IncomingMessage): Headers {
  const headers = new Headers();
  const raw = message.rawHeaders;
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const name = raw[index]!.toLowerCase();
    if (!HOP_BY_HOP.has(name)) headers.append(name, raw[index + 1]!);
  }
  return headers;
}

/** The response bytes as a web stream with backpressure; cancelling it closes the upstream socket. */
function webBody(message: IncomingMessage): ReadableStream<Uint8Array> {
  let settled = false;
  let onData: ((chunk: Buffer) => void) | undefined;
  let onEnd: (() => void) | undefined;
  let onError: ((error: Error) => void) | undefined;
  let onClose: (() => void) | undefined;
  const cleanup = () => {
    if (onData) message.off("data", onData);
    if (onEnd) message.off("end", onEnd);
    if (onError) message.off("error", onError);
    if (onClose) message.off("close", onClose);
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      onData = (chunk: Buffer) => {
        if (settled) return;
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          if ((controller.desiredSize ?? 1) <= 0) message.pause();
        } catch {
          settled = true;
          cleanup();
          message.destroy();
        }
      };
      onEnd = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try { controller.close(); } catch { /* already closed */ }
      };
      onError = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        try { controller.error(error); } catch { /* already closed */ }
      };
      onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (!message.complete) {
          try { controller.error(new Error("Upstream response closed before it completed")); } catch { /* already closed */ }
        } else {
          try { controller.close(); } catch { /* already closed */ }
        }
      };
      message.on("data", onData);
      message.on("end", onEnd);
      message.on("error", onError);
      message.on("close", onClose);
    },
    pull() {
      if (!settled) message.resume();
    },
    cancel() {
      if (settled) return;
      settled = true;
      cleanup();
      message.destroy();
    },
  });
}

const STALE_REUSED_SOCKET_CODES = new Set(["ECONNRESET", "EPIPE", "ERR_SOCKET_CLOSED", "ECONNABORTED"]);

function sendExactlyOnce(
  url: URL,
  headers: Headers,
  body: Uint8Array,
  signal: AbortSignal,
  headerTimeoutMs: number,
  connectTimeoutMs: number,
  method: "POST" | "GET",
  onSend: (() => void) | undefined,
  pinnedAddresses: readonly PinnedAddress[] | undefined,
  forceFreshSocket: boolean,
): Promise<ExactResponse> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let phase: "connect" | "headers" | "aborted" = "connect";
    let settled = false;
    let sendNoted = false;
    let wroteBody = false;
    let detachSocketListener: (() => void) | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let headerTimer: ReturnType<typeof setTimeout> | undefined;
    let writeTimer: ReturnType<typeof setTimeout> | undefined;

    const noteSendOnce = () => {
      if (sendNoted) return;
      sendNoted = true;
      onSend?.();
    };
    const clearConnectTimer = () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
    };
    const clearWriteTimer = () => {
      if (writeTimer !== undefined) {
        clearTimeout(writeTimer);
        writeTimer = undefined;
      }
    };

    const finish = () => {
      clearConnectTimer();
      clearWriteTimer();
      if (headerTimer !== undefined) {
        clearTimeout(headerTimer);
        headerTimer = undefined;
      }
      detachSocketListener?.();
      detachSocketListener = undefined;
    };

    const outgoing: Record<string, string> = Object.fromEntries(headers);
    if (method === "POST" || body.byteLength > 0) {
      outgoing["content-length"] = String(body.byteLength);
    } else {
      delete outgoing["content-length"];
    }
    const secure = url.protocol === "https:";
    const send = secure ? httpsRequest : httpRequest;
    const req = send(url, {
      method,
      headers: outgoing,
      agent: forceFreshSocket ? false : (secure ? httpsAgent : httpAgent),
      signal,
      ...(pinnedAddresses && pinnedAddresses.length > 0 ? pinnedDialOptions(pinnedAddresses) : {}),
    } as Parameters<typeof send>[1], message => {
      if (settled) {
        message.destroy();
        return;
      }
      settled = true;
      finish();
      noteSendOnce();
      resolve({
        status: message.statusCode ?? 502,
        statusText: message.statusMessage ?? "",
        headers: responseHeaders(message),
        body: webBody(message),
        reusedSocket: (req as { reusedSocket?: boolean }).reusedSocket,
      });
    });

    req.once("finish", () => {
      wroteBody = true;
      clearWriteTimer();
    });

    const onSocket = (socket: Socket) => {
      // Clear any idle keep-alive timer before headers wait so slow LLM streams never abort on idle timeout.
      socket.removeListener("timeout", destroyIdleSocket);
      socket.setTimeout(0);
      try { socket.setNoDelay(true); } catch { /* ignore */ }
      if (!socket.connecting && !socket.pending) {
        if (socket.destroyed || socket.readableEnded || !socket.writable || socket.readableLength > 0) {
          const staleErr = new AgyUpstreamSendError("Stale keep-alive socket evicted before write", {
            phase: "connect",
            code: "ERR_SOCKET_CLOSED",
            elapsedMs: Math.max(0, Date.now() - startedAt),
            host: url.host,
            reusedSocket: true,
          });
          socket.destroy(staleErr);
          req.destroy(staleErr);
          return;
        }
        noteSendOnce();
        phase = "headers";
        clearConnectTimer();
        const effectiveWriteTimeoutMs = headerTimeoutMs > 0
          ? Math.min(DEFAULT_AGY_REUSED_WRITE_TIMEOUT_MS, headerTimeoutMs)
          : DEFAULT_AGY_REUSED_WRITE_TIMEOUT_MS;
        if (!wroteBody && effectiveWriteTimeoutMs > 0 && !settled) {
          writeTimer = setTimeout(() => {
            if (settled || wroteBody) return;
            settled = true;
            finish();
            const err = new AgyUpstreamSendError(`Reused socket write stalled after ${effectiveWriteTimeoutMs}ms`, {
              phase: signal.aborted ? "aborted" : "headers",
              code: "ETIMEDOUT",
              elapsedMs: Math.max(0, Date.now() - startedAt),
              host: url.host,
              reusedSocket: true,
            });
            req.destroy(err);
            reject(err);
          }, effectiveWriteTimeoutMs);
        }
        return;
      }
      const connectEvent = secure ? "secureConnect" : "connect";
      const onConnect = () => {
        noteSendOnce();
        phase = "headers";
        clearConnectTimer();
        detachSocketListener = undefined;
      };
      socket.once(connectEvent, onConnect);
      detachSocketListener = () => socket.removeListener(connectEvent, onConnect);
      const effectiveConnectTimeoutMs = headerTimeoutMs > 0
        ? Math.min(connectTimeoutMs, headerTimeoutMs)
        : connectTimeoutMs;
      if (connectTimeoutMs > 0 && effectiveConnectTimeoutMs > 0 && !settled) {
        clearConnectTimer();
        connectTimer = setTimeout(() => {
          if (settled || phase !== "connect") return;
          settled = true;
          finish();
          const err = new AgyUpstreamSendError(`Upstream connect timeout after ${effectiveConnectTimeoutMs}ms`, {
            phase: signal.aborted ? "aborted" : "connect",
            code: "ETIMEDOUT",
            elapsedMs: Math.max(0, Date.now() - startedAt),
            host: url.host,
            reusedSocket: (req as { reusedSocket?: boolean }).reusedSocket,
          });
          req.destroy(err);
          reject(err);
        }, effectiveConnectTimeoutMs);
      }
    };
    req.on("socket", onSocket);

    if (headerTimeoutMs > 0) {
      headerTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        finish();
        const err = new AgyUpstreamSendError(`Upstream response header timeout after ${headerTimeoutMs}ms`, {
          phase: signal.aborted ? "aborted" : phase,
          code: "ETIMEDOUT",
          elapsedMs: Math.max(0, Date.now() - startedAt),
          host: url.host,
          reusedSocket: (req as { reusedSocket?: boolean }).reusedSocket,
        });
        req.destroy(err);
        reject(err);
      }, headerTimeoutMs);
    }

    req.on("error", error => {
      if (settled) return;
      settled = true;
      finish();
      if (error instanceof AgyUpstreamSendError) {
        reject(error);
        return;
      }
      reject(new AgyUpstreamSendError(readErrorMessage(error), {
        phase: signal.aborted ? "aborted" : phase,
        code: pickTransportErrorField(error, "code") ?? undefined,
        syscall: pickTransportErrorField(error, "syscall") ?? undefined,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        host: url.host,
        reusedSocket: (req as { reusedSocket?: boolean }).reusedSocket,
        cause: error,
      }));
    });
    if (body.byteLength > 0) req.end(body);
    else req.end();
  });
}

/** Send `method` with `body` to `url` with exactly `headers`; the response body streams back undecoded. */
export async function sendExactly(
  url: URL,
  headers: Headers,
  body: Uint8Array,
  signal: AbortSignal,
  headerTimeoutMs = DEFAULT_AGY_HEADER_TIMEOUT_MS,
  connectTimeoutMs = DEFAULT_AGY_CONNECT_TIMEOUT_MS,
  method: "POST" | "GET" = "POST",
  onSend?: () => void,
  pinnedAddresses?: readonly PinnedAddress[],
): Promise<ExactResponse> {
  let sendNoted = false;
  const onceSend = onSend ? () => {
    if (sendNoted) return;
    sendNoted = true;
    onSend();
  } : undefined;
  try {
    return await sendExactlyOnce(url, headers, body, signal, headerTimeoutMs, connectTimeoutMs, method, onceSend, pinnedAddresses, false);
  } catch (error) {
    if (
      !signal.aborted
      && error instanceof AgyUpstreamSendError
      && error.reusedSocket === true
      && error.code !== undefined
      && STALE_REUSED_SOCKET_CODES.has(error.code)
      && error.elapsedMs < 2_000
    ) {
      return await sendExactlyOnce(url, headers, body, signal, headerTimeoutMs, connectTimeoutMs, method, onceSend, pinnedAddresses, true);
    }
    throw error;
  }
}

export class PassthroughEgressPolicyError extends Error {
  override readonly name = "PassthroughEgressPolicyError";
}

export interface ResolveAndSendOptions {
  readonly context: string;
  readonly allowPrivateNetwork?: boolean;
  readonly cacheTtlMs?: number;
  readonly initialAddresses: readonly PinnedAddress[];
  readonly rotateIndex?: number;
  readonly headerTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly method?: "POST" | "GET";
  readonly onSend?: () => void;
  readonly onAddressesRefreshed?: (addresses: readonly PinnedAddress[]) => void;
  readonly resolve?: typeof resolvePublicAddresses;
  readonly send?: typeof sendExactly;
  readonly invalidate?: typeof invalidatePositiveDnsCache;
}

function unbracketedHostname(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function rotatedAddresses(addresses: readonly PinnedAddress[], rotateIndex = 0): readonly PinnedAddress[] | undefined {
  if (addresses.length === 0) return undefined;
  const offset = ((rotateIndex % addresses.length) + addresses.length) % addresses.length;
  return offset === 0 ? addresses : [...addresses.slice(offset), ...addresses.slice(0, offset)];
}

/**
 * Send via `sendExactly` with a single connect-phase DNS cache invalidation and uncached retry so a
 * stale IPv6-only positive DNS cache entry cannot blackhole passthrough sends for its TTL.
 */
export async function resolveAndSendExactly(
  url: URL,
  headers: Headers,
  body: Uint8Array,
  signal: AbortSignal,
  options: ResolveAndSendOptions,
): Promise<{ response: ExactResponse; addresses: readonly PinnedAddress[] }> {
  const resolve = options.resolve ?? resolvePublicAddresses;
  const send = options.send ?? sendExactly;
  const invalidate = options.invalidate ?? invalidatePositiveDnsCache;
  let sent = false;
  const onceSend = options.onSend ? () => {
    if (sent) return;
    sent = true;
    options.onSend?.();
  } : undefined;
  let addresses = options.initialAddresses;
  try {
    const response = await send(
      url,
      headers,
      body,
      signal,
      options.headerTimeoutMs,
      options.connectTimeoutMs,
      options.method ?? "POST",
      onceSend,
      rotatedAddresses(addresses, options.rotateIndex),
    );
    return { response, addresses };
  } catch (error) {
    if (
      signal.aborted
      || !(error instanceof AgyUpstreamSendError)
      || error.phase !== "connect"
      || error.reusedSocket === true
      || isIP(unbracketedHostname(url.hostname)) !== 0
    ) {
      throw error;
    }
    invalidate(url.hostname);
    let refreshed: { addresses: PinnedAddress[] };
    try {
      refreshed = await resolve(url.toString(), {
        context: options.context,
        allowPrivateNetwork: options.allowPrivateNetwork,
        cacheTtlMs: options.cacheTtlMs,
        bypassCache: true,
      });
    } catch (dnsError) {
      if (dnsError instanceof DestinationDnsResolutionError || (dnsError instanceof Error && dnsError.name === "DestinationDnsResolutionError")) {
        throw error;
      }
      throw new PassthroughEgressPolicyError(
        dnsError instanceof Error ? dnsError.message : "upstream destination blocked by network policy",
        { cause: dnsError },
      );
    }
    if (!Array.isArray(refreshed.addresses) || refreshed.addresses.length === 0) {
      throw error;
    }
    addresses = refreshed.addresses;
    options.onAddressesRefreshed?.(addresses);
    const response = await send(
      url,
      headers,
      body,
      signal,
      options.headerTimeoutMs,
      options.connectTimeoutMs,
      options.method ?? "POST",
      onceSend,
      rotatedAddresses(addresses, options.rotateIndex),
    );
    return { response, addresses };
  }
}
