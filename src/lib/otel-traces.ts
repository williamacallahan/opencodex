/**
 * Opt-in, strictly non-blocking OpenTelemetry OTLP/HTTP JSON trace exporter and W3C Trace Context
 * helper.
 *
 * Disabled unless `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT` resolves to
 * a valid HTTP(S) URL. Has zero external dependencies, never blocks request handling, caps memory
 * with a bounded queue, and drops spans silently on overflow, timeout, network error, or non-2xx
 * collector responses.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  boundedSettle,
  registerOptionalAsyncFlushHook,
  registerOptionalShutdownHook,
} from "./optional-shutdown-hooks";

const DEFAULT_SERVICE_NAME = "opencodex";
const DEFAULT_MAX_QUEUE_SIZE = 512;
const DEFAULT_MAX_BATCH_SIZE = 64;
const DEFAULT_FLUSH_INTERVAL_MS = 2_000;
const DEFAULT_EXPORT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_IN_FLIGHT = 2;
const MAX_TRACESTATE_LENGTH = 512;
const SCOPE_NAME = "opencodex.http";

const VALID_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const BLOCKED_EXPORTER_HEADERS = new Set(["content-type", "content-length", "host"]);
const INVALID_HEADER_VALUE_RE = /[\x00-\x1f\x7f]|[^\x00-\xff]/;
const TRACEPARENT_V00_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const TRACEPARENT_FUTURE_RE = /^(?!00|ff)([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:$|-.+)/;
const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);
const MAX_TRACESTATE_MEMBERS = 32;
const TRACESTATE_SIMPLE_KEY_RE = /^[a-z][a-z0-9_\-*/]{0,255}$/;
const TRACESTATE_MULTI_TENANT_KEY_RE = /^[a-z0-9][a-z0-9_\-*/]{0,240}@[a-z][a-z0-9_\-*/]{0,13}$/;
const TRACESTATE_VALUE_RE = /^(?:[\x20-\x2b\x2d-\x3c\x3e-\x7e]{0,255})[\x21-\x2b\x2d-\x3c\x3e-\x7e]$/;
const STANDARD_HTTP_METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "TRACE",
  "CONNECT",
]);
const PROPAGATION_HOST_RE = /^\.?[a-z0-9.-]+$|^\[?[0-9a-f:]+\]?$/;

const CLOCK_ORIGIN_NS = BigInt(Date.now()) * 1_000_000n;
const CLOCK_ORIGIN_PERF_MS = performance.now();

export type OtlpEnv = Readonly<Record<string, string | undefined>>;

export interface OtlpTracesConfig {
  readonly endpoint: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly serviceName: string;
  readonly serviceVersion?: string;
  readonly propagationHosts: readonly string[];
}

export interface ParsedTraceparent {
  readonly traceId: string;
  readonly parentSpanId: string;
  readonly traceFlags: number;
}

export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly traceFlags: number;
  readonly tracestate?: string;
  readonly sampled: boolean;
  readonly propagationHosts?: readonly string[];
}

export type OtlpAttributeValue =
  | { readonly stringValue: string }
  | { readonly intValue: string };

export interface OtlpAttribute {
  readonly key: string;
  readonly value: OtlpAttributeValue;
}

export interface OtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly traceState?: string;
  readonly flags: number;
  readonly name: string;
  readonly kind: number;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: readonly OtlpAttribute[];
  readonly status: { readonly code: 0 | 1 | 2 };
}

export interface OtlpTraceExporterStats {
  readonly queued: number;
  readonly inFlight: number;
  readonly exportedSpans: number;
  readonly droppedSpans: number;
  readonly exportErrors: number;
}

export interface OtlpTraceExporter {
  readonly config: OtlpTracesConfig;
  readonly exportTimeoutMs: number;
  enqueue(span: OtlpSpan): boolean;
  flush(): Promise<void>;
  stop(): void;
  stats(): OtlpTraceExporterStats;
}

export interface CreateOtlpTraceExporterOptions {
  readonly config: OtlpTracesConfig;
  readonly fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
  readonly maxQueueSize?: number;
  readonly maxBatchSize?: number;
  readonly flushIntervalMs?: number;
  readonly exportTimeoutMs?: number;
  readonly maxInFlight?: number;
}

export interface BuildServerSpanInput {
  readonly traceContext: TraceContext;
  readonly method: string;
  readonly route: string;
  readonly status: number;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly errorType?: string;
}

const activeTraceContext = new AsyncLocalStorage<TraceContext>();

function parseHttpUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeHostname(raw: string): string {
  const lower = raw.trim().toLowerCase().replace(/\.+$/, "");
  return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
}

function parsePropagationHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim().toLowerCase().replace(/\.+$/, "");
    if (!trimmed || trimmed === "." || !PROPAGATION_HOST_RE.test(trimmed)) continue;
    const normalized = trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    hosts.push(normalized);
  }
  return hosts;
}

function hostnameMatchesAllowlist(hostname: string, allowlist: readonly string[]): boolean {
  if (allowlist.length === 0) return false;
  const target = normalizeHostname(hostname);
  if (!target) return false;
  for (const entry of allowlist) {
    if (entry.startsWith(".")) {
      if (target.endsWith(entry) && target.length > entry.length) return true;
    } else if (target === entry) {
      return true;
    }
  }
  return false;
}

function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!raw) return headers;
  for (const part of raw.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    if (!key || !VALID_HEADER_NAME.test(key) || BLOCKED_EXPORTER_HEADERS.has(key)) continue;
    const rawValue = part.slice(eq + 1).trim();
    let decoded = rawValue;
    try {
      decoded = decodeURIComponent(rawValue);
    } catch {
      // Keep the raw trimmed value when a header contains an unescaped percent sign.
    }
    if (!decoded || INVALID_HEADER_VALUE_RE.test(decoded)) continue;
    headers[key] = decoded;
  }
  return headers;
}

export function resolveOtlpTracesConfig(
  env: OtlpEnv = process.env,
  serviceVersion?: string,
): OtlpTracesConfig | null {
  const tracesEndpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  let endpoint: string | null = null;
  if (tracesEndpoint) {
    endpoint = parseHttpUrl(tracesEndpoint)?.href ?? null;
    if (!endpoint) return null;
  } else {
    const baseEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
    if (!baseEndpoint) return null;
    const parsed = parseHttpUrl(baseEndpoint);
    if (!parsed) return null;
    const basePath = parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`;
    parsed.pathname = `${basePath}v1/traces`;
    parsed.search = "";
    parsed.hash = "";
    endpoint = parsed.href;
  }
  const headers = parseOtlpHeaders(
    env.OTEL_EXPORTER_OTLP_TRACES_HEADERS?.trim() || env.OTEL_EXPORTER_OTLP_HEADERS?.trim(),
  );
  const serviceName = env.OTEL_SERVICE_NAME?.trim() || DEFAULT_SERVICE_NAME;
  const propagationHosts = parsePropagationHosts(env.OTEL_EXPORTER_OTLP_PROPAGATION_HOSTS);
  const version = serviceVersion?.trim();
  return version
    ? { endpoint, headers, serviceName, serviceVersion: version, propagationHosts }
    : { endpoint, headers, serviceName, propagationHosts };
}

function randomNonZeroHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  for (;;) {
    crypto.getRandomValues(bytes);
    let nonZero = false;
    let hex = "";
    for (const byte of bytes) {
      if (byte !== 0) nonZero = true;
      hex += byte.toString(16).padStart(2, "0");
    }
    if (nonZero) return hex;
  }
}

export function parseTraceparent(headerValue: string | null | undefined): ParsedTraceparent | null {
  if (!headerValue) return null;
  const trimmed = headerValue.replace(/^[ \t]+|[ \t]+$/g, "");
  const match = TRACEPARENT_V00_RE.exec(trimmed) ?? TRACEPARENT_FUTURE_RE.exec(trimmed);
  if (!match) return null;
  const isV00 = trimmed.startsWith("00-");
  const traceId = isV00 ? match[1]! : match[2]!;
  const parentSpanId = isV00 ? match[2]! : match[3]!;
  const flagsHex = isV00 ? match[3]! : match[4]!;
  if (traceId === ZERO_TRACE_ID || parentSpanId === ZERO_SPAN_ID) return null;
  return {
    traceId,
    parentSpanId,
    traceFlags: Number.parseInt(flagsHex, 16),
  };
}

export function formatTraceparent(context: Pick<TraceContext, "traceId" | "spanId" | "traceFlags">): string {
  return `00-${context.traceId}-${context.spanId}-${(context.traceFlags & 0xff).toString(16).padStart(2, "0")}`;
}

function isValidTracestateKey(key: string): boolean {
  return TRACESTATE_SIMPLE_KEY_RE.test(key) || TRACESTATE_MULTI_TENANT_KEY_RE.test(key);
}

function sanitizeTracestate(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TRACESTATE_LENGTH) return undefined;
  const members: string[] = [];
  const seenKeys = new Set<string>();
  for (const rawMember of trimmed.split(",")) {
    const member = rawMember.replace(/^[ \t]+|[ \t]+$/g, "");
    if (!member) continue;
    const eq = member.indexOf("=");
    if (eq <= 0 || member.indexOf("=", eq + 1) !== -1) return undefined;
    const key = member.slice(0, eq);
    const value = member.slice(eq + 1);
    if (!isValidTracestateKey(key) || !TRACESTATE_VALUE_RE.test(value) || seenKeys.has(key)) {
      return undefined;
    }
    seenKeys.add(key);
    members.push(`${key}=${value}`);
    if (members.length > MAX_TRACESTATE_MEMBERS) return undefined;
  }
  return members.length > 0 ? members.join(",") : undefined;
}

export function startServerTraceContext(
  traceparentHeader: string | null | undefined,
  tracestateHeader?: string | null,
  propagationHosts?: readonly string[],
): TraceContext {
  const parent = parseTraceparent(traceparentHeader);
  const traceId = parent?.traceId ?? randomNonZeroHex(16);
  const traceFlags = parent?.traceFlags ?? 0x01;
  const spanId = randomNonZeroHex(8);
  const tracestate = parent ? sanitizeTracestate(tracestateHeader) : undefined;
  return {
    traceId,
    spanId,
    ...(parent ? { parentSpanId: parent.parentSpanId } : {}),
    traceFlags,
    ...(tracestate ? { tracestate } : {}),
    ...(propagationHosts && propagationHosts.length > 0 ? { propagationHosts } : {}),
    sampled: (traceFlags & 0x01) !== 0,
  };
}

export function runWithTraceContext<T>(context: TraceContext, run: () => T): T {
  return activeTraceContext.run(context, run);
}

export function currentTraceContext(): TraceContext | undefined {
  return activeTraceContext.getStore();
}

export function currentTraceparent(): string | undefined {
  const context = activeTraceContext.getStore();
  return context ? formatTraceparent(context) : undefined;
}

function hasHeaderCaseInsensitive(headers: HeadersInit | undefined, name: string): boolean {
  if (!headers) return false;
  if (headers instanceof Headers) return headers.has(name);
  if (Array.isArray(headers)) {
    return headers.some(([key]) => key.toLowerCase() === name);
  }
  return Object.keys(headers).some(key => key.toLowerCase() === name);
}

/**
 * Propagate the active W3C `traceparent` header onto an outbound fetch init only when the target
 * URL's hostname matches the explicit propagation allowlist and no `traceparent` header is already
 * present. Never forwards `tracestate` to outbound destinations and leaves inputs untouched when
 * tracing or the host allowlist is inactive.
 */
export function injectTraceHeaders(
  input: RequestInfo | URL,
  init?: RequestInit,
  allowedHosts?: readonly string[],
): RequestInit | undefined {
  const context = activeTraceContext.getStore();
  if (!context) return init;
  const hosts = allowedHosts ?? context.propagationHosts;
  if (!hosts || hosts.length === 0) return init;
  const targetUrl = parseHttpUrl(input instanceof Request ? input.url : String(input));
  if (!targetUrl || !hostnameMatchesAllowlist(targetUrl.hostname, hosts)) return init;
  const existingHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  if (hasHeaderCaseInsensitive(existingHeaders, "traceparent")) return init;
  const headers = new Headers(existingHeaders);
  headers.set("traceparent", formatTraceparent(context));
  return { ...init, headers };
}

export function nowUnixNano(): string {
  const deltaNs = BigInt(Math.max(0, Math.round((performance.now() - CLOCK_ORIGIN_PERF_MS) * 1_000_000)));
  return (CLOCK_ORIGIN_NS + deltaNs).toString();
}

export function unixNanoFromStart(startTimeUnixNano: string, startPerfMs: number): string {
  const deltaNs = BigInt(Math.max(0, Math.round((performance.now() - startPerfMs) * 1_000_000)));
  return (BigInt(startTimeUnixNano) + deltaNs).toString();
}

function normalizeHttpMethod(raw: string): string {
  const upper = raw.toUpperCase();
  return STANDARD_HTTP_METHODS.has(upper) ? upper : "_OTHER";
}

export function buildServerSpan(input: BuildServerSpanInput): OtlpSpan {
  const method = normalizeHttpMethod(input.method);
  const attributes: OtlpAttribute[] = [
    { key: "http.request.method", value: { stringValue: method } },
    { key: "http.route", value: { stringValue: input.route } },
    { key: "http.response.status_code", value: { intValue: String(input.status) } },
  ];
  const isError = input.status >= 500 || input.errorType !== undefined;
  if (isError) {
    attributes.push({ key: "error.type", value: { stringValue: input.errorType ?? String(input.status) } });
  }
  const { traceContext } = input;
  return {
    traceId: traceContext.traceId,
    spanId: traceContext.spanId,
    ...(traceContext.parentSpanId ? { parentSpanId: traceContext.parentSpanId } : {}),
    ...(traceContext.tracestate ? { traceState: traceContext.tracestate } : {}),
    flags: traceContext.traceFlags,
    name: `${method} ${input.route}`,
    kind: 2,
    startTimeUnixNano: input.startTimeUnixNano,
    endTimeUnixNano: input.endTimeUnixNano,
    attributes,
    status: { code: isError ? 2 : 0 },
  };
}

function buildExportPayload(config: OtlpTracesConfig, spans: readonly OtlpSpan[]) {
  const resourceAttributes: OtlpAttribute[] = [
    { key: "service.name", value: { stringValue: config.serviceName } },
  ];
  if (config.serviceVersion) {
    resourceAttributes.push({ key: "service.version", value: { stringValue: config.serviceVersion } });
  }
  return {
    resourceSpans: [
      {
        resource: { attributes: resourceAttributes },
        scopeSpans: [
          {
            scope: { name: SCOPE_NAME },
            spans,
          },
        ],
      },
    ],
  };
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.trunc(value) : fallback;
}

export function createOtlpTraceExporter(options: CreateOtlpTraceExporterOptions): OtlpTraceExporter {
  const { config } = options;
  const fetchImpl = options.fetchImpl ?? ((input: string, init: RequestInit) => globalThis.fetch(input, init));
  const maxQueueSize = positiveInt(options.maxQueueSize, DEFAULT_MAX_QUEUE_SIZE);
  const maxBatchSize = Math.min(maxQueueSize, positiveInt(options.maxBatchSize, DEFAULT_MAX_BATCH_SIZE));
  const flushIntervalMs = options.flushIntervalMs === 0
    ? 0
    : Math.max(50, positiveInt(options.flushIntervalMs, DEFAULT_FLUSH_INTERVAL_MS));
  const exportTimeoutMs = Math.max(50, positiveInt(options.exportTimeoutMs, DEFAULT_EXPORT_TIMEOUT_MS));
  const maxInFlight = positiveInt(options.maxInFlight, DEFAULT_MAX_IN_FLIGHT);
  const requestHeaders: Record<string, string> = {
    ...config.headers,
    "content-type": "application/json",
  };

  const queue: OtlpSpan[] = [];
  const inFlight = new Set<Promise<void>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let exportedSpans = 0;
  let droppedSpans = 0;
  let exportErrors = 0;

  const stopTimerIfIdle = (): void => {
    if (timer !== undefined && queue.length === 0 && inFlight.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const dispatchBatch = (): Promise<void> | undefined => {
    if (queue.length === 0 || inFlight.size >= maxInFlight) return undefined;
    const batch = queue.splice(0, maxBatchSize);
    const body = JSON.stringify(buildExportPayload(config, batch));
    const flight = activeTraceContext.exit(() => Promise.resolve()
      .then(async () => {
        const response = await activeTraceContext.exit(() => fetchImpl(config.endpoint, {
          method: "POST",
          headers: requestHeaders,
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(exportTimeoutMs),
        }));
        await response.body?.cancel().catch(() => {});
        if (!response.ok) {
          exportErrors += 1;
          droppedSpans += batch.length;
          return;
        }
        exportedSpans += batch.length;
      })
      .catch(() => {
        exportErrors += 1;
        droppedSpans += batch.length;
      })
      .finally(() => {
        inFlight.delete(flight);
        if (!closed && queue.length >= maxBatchSize) {
          dispatchBatch();
        }
        stopTimerIfIdle();
      }));
    inFlight.add(flight);
    return flight;
  };

  const ensureTimer = (): void => {
    if (closed || flushIntervalMs === 0 || timer !== undefined) return;
    timer = setInterval(() => {
      dispatchBatch();
      stopTimerIfIdle();
    }, flushIntervalMs);
    timer.unref?.();
  };

  return {
    config,
    exportTimeoutMs,
    enqueue(span: OtlpSpan): boolean {
      if (closed || queue.length >= maxQueueSize) {
        droppedSpans += 1;
        return false;
      }
      queue.push(span);
      if (queue.length >= maxBatchSize) {
        dispatchBatch();
      }
      ensureTimer();
      return true;
    },
    async flush(): Promise<void> {
      while (!closed && queue.length > 0) {
        const started = dispatchBatch();
        if (!started) {
          if (inFlight.size === 0) break;
          await Promise.race(inFlight);
        }
      }
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
      stopTimerIfIdle();
    },
    stop(): void {
      closed = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      if (queue.length > 0) {
        droppedSpans += queue.length;
        queue.length = 0;
      }
    },
    stats(): OtlpTraceExporterStats {
      return {
        queued: queue.length,
        inFlight: inFlight.size,
        exportedSpans,
        droppedSpans,
        exportErrors,
      };
    },
  };
}

export function createOtlpTraceExporterFromEnv(
  options: { readonly env?: OtlpEnv; readonly serviceVersion?: string } = {},
): OtlpTraceExporter | null {
  const config = resolveOtlpTracesConfig(options.env, options.serviceVersion);
  return config ? createOtlpTraceExporter({ config }) : null;
}

export function registerOtlpTraceExporterHooks(
  exporter: OtlpTraceExporter,
  key = "otel-traces",
): () => void {
  const detachFlush = registerOptionalAsyncFlushHook(
    key,
    () => boundedSettle(exporter.flush(), exporter.exportTimeoutMs),
  );
  const detachShutdown = registerOptionalShutdownHook(key, () => exporter.stop());
  return () => {
    detachFlush();
    detachShutdown();
    exporter.stop();
  };
}

const KNOWN_PROXIED_TRACE_ROUTES = new Set([
  "/v1/responses",
  "/v1/responses/compact",
  "/v1/messages",
  "/v1/messages/count_tokens",
  "/strict/v1/messages",
  "/strict/v1/messages/count_tokens",
  "/hybrid/v1/messages",
  "/hybrid/v1/messages/count_tokens",
  "/hybrid/v1/models",
  "/v1/chat/completions",
  "/v1/models",
  "/v1/catalog",
  "/v1/hub-state",
  "/v1/usage",
  "/v1/images/generations",
  "/v1/images/edits",
  "/v1/audio/transcriptions",
  "/v1/audio/transcriptions/stream",
  "/v1/alpha/search",
  "/v1/live",
  "/v1/realtime",
  "/v1/realtime/calls",
  "/muse-code/search",
  "/muse-code/browser_open",
  "/muse-code/models",
]);

export interface ProxiedTraceRouteMatchers {
  readonly isOllamaNativePath: (pathname: string) => boolean;
  readonly contextEndpoint: (pathname: string) => string | undefined;
}

export function normalizeProxiedTraceRoute(
  pathname: string,
  matchers: ProxiedTraceRouteMatchers,
): string | null {
  if (KNOWN_PROXIED_TRACE_ROUTES.has(pathname) || matchers.isOllamaNativePath(pathname)) return pathname;
  const ctxRoute = matchers.contextEndpoint(pathname);
  if (ctxRoute !== undefined) return `/v1/${ctxRoute}`;
  const passthrough = /^\/(agy|devin|vibe|muse|muse-code)\//.exec(pathname);
  if (passthrough) return `/${passthrough[1]}/<redacted>`;
  if (pathname.startsWith("/v1/opencodex/artifacts/")) return "/v1/opencodex/artifacts/<redacted>";
  const live = /^\/v1\/(live|realtime\/calls)\/[^/]+\/?$/.exec(pathname);
  if (live) return `/v1/${live[1]}/<redacted>`;
  if (pathname.startsWith("/strict/v1/")) return "/strict/v1/<unmatched>";
  if (pathname.startsWith("/hybrid/v1/")) return "/hybrid/v1/<unmatched>";
  if (pathname.startsWith("/v1/")) return "/v1/<unmatched>";
  return null;
}

export async function traceProxiedRequest<TResponse extends { readonly status: number } | undefined>(
  exporter: OtlpTraceExporter | null,
  req: Request,
  pathname: string,
  matchers: ProxiedTraceRouteMatchers,
  run: () => Promise<TResponse>,
): Promise<TResponse> {
  const traceRoute = exporter ? normalizeProxiedTraceRoute(pathname, matchers) : null;
  if (!exporter || traceRoute === null) return run();
  const traceContext = startServerTraceContext(
    req.headers.get("traceparent"),
    req.headers.get("tracestate"),
    exporter.config.propagationHosts,
  );
  const startTimeUnixNano = nowUnixNano();
  const startPerf = performance.now();
  const method = normalizeHttpMethod(req.method);
  return runWithTraceContext(traceContext, async () => {
    try {
      const response = await run();
      if (traceContext.sampled) {
        exporter.enqueue(buildServerSpan({
          traceContext,
          method,
          route: traceRoute,
          status: response ? response.status : 101,
          startTimeUnixNano,
          endTimeUnixNano: unixNanoFromStart(startTimeUnixNano, startPerf),
        }));
      }
      return response;
    } catch (error) {
      if (traceContext.sampled) {
        const errorType = error instanceof Error && error.name ? error.name : "Error";
        exporter.enqueue(buildServerSpan({
          traceContext,
          method,
          route: traceRoute,
          status: 500,
          errorType,
          startTimeUnixNano,
          endTimeUnixNano: unixNanoFromStart(startTimeUnixNano, startPerf),
        }));
      }
      throw error;
    }
  });
}
