import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { codexRetryVerdict } from "../helpers/codex-sse-retry-rule";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { configDiagnosticsFromRaw, validateConfigCandidate } from "../../src/config/diagnostics";
import { metricsExportEnabled } from "../../src/config/feature-flags";
import { getDefaultConfig } from "../../src/config/proxy-env";
import * as audioUpstream from "../../src/server/audio-upstream";
import * as requestLog from "../../src/server/request-log";
import * as comboPreflight from "../../src/server/responses/combo-stream-preflight";
import { abortAndReleaseAllTurns, getActiveTurnCount, MAX_ACTIVE_SESSION_LANES, tryAdmitTurn } from "../../src/server/lifecycle";
import { setRelayPlatformForTests } from "../../src/server/responses/passthrough-delivery";
import { handleManagementAPI } from "../../src/server/management-api";
import { requireManagementAuth, type ManagementAuthState } from "../../src/server/management-auth";
import {
  addFinalRequestLog,
  observeRequestLogsForTests,
  type RequestLogContext,
  type RequestLogEntry,
} from "../../src/server/request-log";
import {
  BODY_PHASES, BODY_PHASE_BUCKETS_SECONDS, EVENT_LOOP_DELAY_BUCKETS_SECONDS, MEMORY_SEGMENTS,
  POOL_ACCOUNT_STATES, POOL_METRIC_NAMES, RESPONSE_SPILL_OUTCOMES, RESPONSE_STATE_LOCATIONS,
  STORAGE_WRITE_DURATION_BUCKETS_SECONDS, STORAGE_WRITE_STORES,
} from "../../src/lib/runtime-telemetry-store";
import {
  createRequestMetricsOwner,
  REQUEST_DURATION_BUCKETS_SECONDS,
  REQUEST_METRICS_PROTOCOLS,
  REQUEST_METRICS_RECOVERY_CLASSES,
  REQUEST_METRICS_FAILURE_CAUSES,
  REQUEST_METRICS_RESULTS,
  REQUEST_TTFT_BUCKETS_SECONDS,
} from "../../src/server/request-metrics";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { flushUsageLedgerAppends, readUsageEntries, type AttemptRecoveryKind } from "../../src/usage/log";
import { ManagementRequest } from "../helpers/management-auth";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";
import { PROMPT_CACHE_OUTCOME_LINE, UPSTREAM_FAILURE_LINE, UPSTREAM_RETRY_LINE, guardOperatorLogs } from "../helpers/operator-log-guard";

const ADMIN_TOKEN = "ocx_admin_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DATA_TOKEN = "ocx_data_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const METRICS_UPSTREAM = "metrics-upstream.example";
const OBSERVATION_TIMEOUT = Symbol("observation-timeout");

function authState(): ManagementAuthState {
  return {
    available: true,
    token: ADMIN_TOKEN,
    source: "environment",
    sessions: new Map(),
    pairingGrants: new Map(),
  };
}

function config(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    ...getDefaultConfig(),
    apiKeys: [{ id: "data-key", key: DATA_TOKEN, name: "data key", createdAt: "2026-09-19T00:00:00.000Z" }],
    ...overrides,
  };
}

async function metricsRoute(snapshot?: () => string): Promise<Response> {
  const req = new ManagementRequest("http://localhost/api/metrics");
  const url = new URL(req.url);
  const response = await handleManagementAPI(req, url, config(), snapshot ? {
    requestMetrics: { snapshot },
  } : {});
  if (!response) throw new Error("metrics route was not handled");
  return response;
}

async function authenticatedMetricsRoute(req: Request, snapshot: () => string): Promise<Response> {
  const denied = requireManagementAuth(req, authState(), config());
  if (denied) return denied;
  const response = await handleManagementAPI(req, new URL(req.url), config(), {
    requestMetrics: { snapshot },
  });
  if (!response) throw new Error("metrics route was not handled");
  return response;
}

function sampleValue(text: string, prefix: string): number {
  const line = text.split("\n").find(candidate => candidate.startsWith(prefix));
  if (!line) throw new Error(`missing metric sample: ${prefix}`);
  return Number(line.slice(line.lastIndexOf(" ") + 1));
}

function awaitBounded<T>(promise: Promise<T>, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(message)), 5_000);
    void promise.then(value => {
      clearTimeout(timeout);
      resolve(value);
    }, error => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

function awaitObservation<T>(promise: Promise<T>): Promise<T | typeof OBSERVATION_TIMEOUT> {
  return new Promise(resolve => {
    const timeout = setTimeout(() => resolve(OBSERVATION_TIMEOUT), 5_000);
    void promise.then(value => {
      clearTimeout(timeout);
      resolve(value);
    });
  });
}

async function describeUpgradeRefusal(wsUrl: URL): Promise<string> {
  const httpUrl = new URL(wsUrl);
  httpUrl.protocol = "http:";
  try {
    const response = await fetch(httpUrl, {
      headers: {
        connection: "upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.from("0123456789abcdef").toString("base64"),
      },
      signal: AbortSignal.timeout(1_000),
    });
    return `HTTP ${response.status}: ${(await response.text()).slice(0, 512)}`;
  } catch (error) {
    return `HTTP refusal unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function nextFinalRequestLog(
  predicate: (entry: RequestLogEntry) => boolean,
): { promise: Promise<RequestLogEntry>; dispose: () => void } {
  let unsubscribe = () => {};
  const dispose = (): void => { unsubscribe(); };
  const promise = new Promise<RequestLogEntry>(resolve => {
    unsubscribe = observeRequestLogsForTests(entry => {
      if (!predicate(entry)) return;
      dispose();
      resolve(entry);
    });
  });
  return { promise, dispose };
}

function attempt(sendCount: number, recoveryKinds: AttemptRecoveryKind[]) {
  return {
    ordinal: 1,
    provider: "private-provider-canary",
    model: "private-model-canary",
    adapter: "openai-responses",
    status: 200,
    durationMs: 10,
    sendCount,
    recoveryKinds,
    usageStatus: "unreported" as const,
  };
}

function runtimeConfig(
  adapter: "openai-chat" | "openai-responses",
  metricsEnabled = true,
): OcxConfig {
  return {
    port: 0,
    codexAutoStart: false,
    websockets: true,
    metricsExport: { enabled: metricsEnabled },
    defaultProvider: "fixture",
    providers: {
      fixture: {
        adapter,
        baseUrl: `https://${METRICS_UPSTREAM}/v1`,
        apiKey: "sk-metrics-fixture",
        transientRetryOn5xx: { enabled: true, attempts: 2 },
      },
    },
  } as OcxConfig;
}

function liveMetricsConfig(): OcxConfig {
  const config = runtimeConfig("openai-responses");
  config.apiKeys = [{ id: "metrics-audio", name: "metrics audio", key: DATA_TOKEN, createdAt: "2026-09-19T00:00:00Z" }];
  config.providers["openai-apikey"] = {
    adapter: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-metrics-fixture",
    authMode: "key",
  };
  return config;
}

function upgradeRequestHeaders(): Record<string, string> {
  return {
    connection: "upgrade",
    upgrade: "websocket",
    "sec-websocket-version": "13",
    "sec-websocket-key": Buffer.from("0123456789abcdef").toString("base64"),
  };
}

function startLiveMetricsUpstream(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: 0,
    fetch(req, server) {
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket"
        && server.upgrade(req, { data: {} })) return undefined;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: { message() {} },
  });
}

function stallAudioAcquisition(started: { resolve(): void }) {
  return spyOn(audioUpstream, "resolveAudioUpstream").mockImplementation(async (_headers, _config, _log, options) => {
    started.resolve();
    await new Promise<void>(resolve => {
      if (options.signal?.aborted) resolve();
      else options.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    return new Response("acquisition interrupted", { status: 503 });
  });
}

function completedResponseJson(text = "ok"): string {
  return JSON.stringify({
    type: "response.completed",
    response: {
      id: "resp_metrics",
      object: "response",
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
      usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
    },
  });
}

function responseSse(options: { terminal?: "completed" | "failed" | "incomplete"; output?: string } = {}): string {
  const id = "resp_metrics_sse";
  const events = [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id, status: "in_progress", output: [] } })}`,
  ];
  if (options.output !== undefined) {
    events.push(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: options.output })}`);
  }
  if (options.terminal) {
    events.push(`event: response.${options.terminal}\ndata: ${JSON.stringify({
      type: `response.${options.terminal}`,
      response: { id, status: options.terminal, output: [], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } },
    })}`);
  }
  return `${events.join("\n\n")}\n\n${options.terminal ? "data: [DONE]\n\n" : ""}`;
}

function installUpstream(
  originalFetch: typeof fetch,
  responder: (send: number, request: Request) => Response | Promise<Response>,
): () => number {
  let sends = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === METRICS_UPSTREAM) {
      sends += 1;
      return responder(sends, request);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  return () => sends;
}

async function scrapeServer(server: ReturnType<typeof startServer>): Promise<string> {
  const response = await fetch(new URL("/api/metrics", server.url), {
    headers: { "x-opencodex-api-key": ADMIN_TOKEN },
  });
  expect(response.status).toBe(200);
  return response.text();
}

async function sendResponsesRequest(
  server: ReturnType<typeof startServer>,
  stream = false,
  signal?: AbortSignal,
  model = "fixture/metrics-model",
): Promise<Response> {
  return fetch(new URL("/v1/responses", server.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, input: "hello", stream }),
    signal,
  });
}

async function sendChatRequest(server: ReturnType<typeof startServer>): Promise<Response> {
  return fetch(new URL("/v1/chat/completions", server.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fixture/metrics-model", messages: [{ role: "user", content: "hello" }] }),
  });
}

async function runWebSocketTurn(server: ReturnType<typeof startServer>): Promise<void> {
  const url = new URL("/v1/responses", server.url);
  url.protocol = "ws:";
  const socket = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("metrics websocket timeout")), 5_000);
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({
        type: "response.create",
        model: "fixture/metrics-model",
        input: "hello",
      }));
    }, { once: true });
    socket.addEventListener("message", event => {
      const text = typeof event.data === "string" ? event.data : "";
      if (!text.includes("response.completed")) return;
      clearTimeout(timer);
      socket.close();
      resolve();
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("metrics websocket failed"));
    }, { once: true });
  });
}

// The metrics fixtures finish requests on purpose, so each one logs its outcome and, when it fails, an upstream failure.
guardOperatorLogs({ info: [PROMPT_CACHE_OUTCOME_LINE], warn: [UPSTREAM_FAILURE_LINE, UPSTREAM_RETRY_LINE], error: [] });

describe("request metrics aggregation", () => {
  test("a 200 stream whose terminal failed counts as a failed logical request", () => {
    const metrics = createRequestMetricsOwner(123);
    const logCtx: RequestLogContext = { model: "m", provider: "p", inboundProtocol: "messages", requestMetricsRecorder: metrics };
    addFinalRequestLog("req-stream-error", Date.now() - 10, logCtx, 200, { terminalStatus: "failed", closeReason: "terminal" }, () => {});
    const output = metrics.snapshot();
    expect(sampleValue(output, 'opencodex_logical_requests_total{protocol="messages",result="failed"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_logical_requests_total{protocol="messages",result="completed"}')).toBe(0);
  });

  test("one finalized logical request counts once while attempts preserve physical sends and distinct recovery kinds", () => {
    const metrics = createRequestMetricsOwner(123);
    const logCtx: RequestLogContext = {
      model: "private-model-canary",
      provider: "private-provider-canary",
      inboundProtocol: "responses",
      requestMetricsRecorder: metrics,
      attempts: [
        attempt(2, ["connection-reset", "connection-reset"]),
        { ...attempt(1, ["key-429", "rate-limit-429"]), ordinal: 2 },
      ],
    };

    addFinalRequestLog("private-request-canary", Date.now() - 1_000, logCtx, 200, {
      terminalStatus: "completed",
      closeReason: "terminal",
    }, () => {});

    const output = metrics.snapshot();
    expect(sampleValue(output, 'opencodex_logical_requests_total{protocol="responses",result="completed"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_physical_sends_total{protocol="responses"}')).toBe(3);
    expect(sampleValue(output, 'opencodex_recoveries_total{protocol="responses",recovery="connection"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_recoveries_total{protocol="responses",recovery="rate_limit"}')).toBe(2);
  });

  test("the four refusals an operator responds to differently get four different classes", () => {
    const metrics = createRequestMetricsOwner(123);
    addFinalRequestLog("refusal-classes", Date.now() - 1_000, {
      model: "m", provider: "p", inboundProtocol: "responses", requestMetricsRecorder: metrics,
      attempts: [
        attempt(1, ["opaque-blob-rejection"]),
        { ...attempt(1, ["rate-limit-429"]), ordinal: 2 },
        { ...attempt(1, ["reasoning-effort-downgrade"]), ordinal: 3 },
        { ...attempt(1, ["image-413"]), ordinal: 4 },
        { ...attempt(1, ["anthropic-fast-downgrade"]), ordinal: 5 },
      ],
    } as RequestLogContext, 400, undefined, () => {});

    const output = metrics.snapshot();
    // A rejected opaque blob is a ciphertext refusal, not a payload problem: the payload was fine
    // and the stale encrypted state was not. Counting it as payload alongside an oversize image
    // told an operator to look at the wrong thing.
    expect(sampleValue(output, 'opencodex_recoveries_total{protocol="responses",recovery="ciphertext"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_recoveries_total{protocol="responses",recovery="payload"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_recoveries_total{protocol="responses",recovery="rate_limit"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_recoveries_total{protocol="responses",recovery="effort_downgrade"}')).toBe(1);
    // Also a rejected parameter, but the remedy is an Anthropic fast-mode entitlement, not an
    // effort change, so it must not inflate effort_downgrade.
    expect(sampleValue(output, 'opencodex_recoveries_total{protocol="responses",recovery="fast_downgrade"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_recoveries_total{protocol="responses",recovery="quota"}')).toBe(0);
    expect(sampleValue(output, 'opencodex_recoveries_total{protocol="responses",recovery="policy"}')).toBe(0);
    expect(sampleValue(output, 'opencodex_recoveries_total{protocol="responses",recovery="other"}')).toBe(0);
  });

  test("a failed terminal carried over HTTP 200 is never counted as completed", () => {
    const metrics = createRequestMetricsOwner(123);
    metrics.recordFinalRequest({
      protocol: "responses",
      status: 200,
      durationMs: 250,
      firstOutputMs: 0,
      terminalStatus: "failed",
      closeReason: "terminal",
    });
    const output = metrics.snapshot();
    expect(sampleValue(output, 'opencodex_logical_requests_total{protocol="responses",result="failed"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_logical_requests_total{protocol="responses",result="completed"}')).toBe(0);
    expect(sampleValue(output, 'opencodex_ttft_seconds_count{protocol="responses",result="failed"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_ttft_missing_total{protocol="responses",result="failed"}')).toBe(0);
  });

  test("terminal precedence keeps failed and incomplete 101 facts out of completed", () => {
    const metrics = createRequestMetricsOwner(123);
    metrics.recordFinalRequest({ status: 101, durationMs: 1, terminalStatus: "failed" });
    metrics.recordFinalRequest({ status: 101, durationMs: 1, terminalStatus: "incomplete" });
    const output = metrics.snapshot();
    expect(sampleValue(output, 'opencodex_logical_requests_total{protocol="unknown",result="failed"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_logical_requests_total{protocol="unknown",result="incomplete"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_logical_requests_total{protocol="unknown",result="completed"}')).toBe(0);
  });

  test("incomplete, aborted, and missing TTFT denominators remain distinct", () => {
    const metrics = createRequestMetricsOwner(123);
    metrics.recordFinalRequest({ protocol: "chat", status: 502, durationMs: 100, terminalStatus: "incomplete" });
    metrics.recordFinalRequest({ protocol: "chat", status: 499, durationMs: 200, closeReason: "client_cancel" });
    const output = metrics.snapshot();
    expect(sampleValue(output, 'opencodex_logical_requests_total{protocol="chat",result="incomplete"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_logical_requests_total{protocol="chat",result="aborted"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_request_duration_seconds_count{protocol="chat",result="incomplete"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_request_duration_seconds_count{protocol="chat",result="aborted"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_ttft_missing_total{protocol="chat",result="incomplete"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_ttft_missing_total{protocol="chat",result="aborted"}')).toBe(1);
  });

  test("series and labels stay bounded and privacy canaries never reach exposition", () => {
    const metrics = createRequestMetricsOwner(123);
    const canaries = [
      "private-request-canary",
      "private-logical-canary",
      "private-key-canary",
      "private-account-canary",
      "private-model-canary",
      "private-provider-canary",
      "private-error-canary",
      "private-prompt-canary",
      "private-tool-body-canary",
    ];
    const logCtx = {
      model: canaries[4],
      provider: canaries[5],
      logicalRequestId: canaries[1],
      apiKeyId: canaries[2],
      accountLogLabel: canaries[3],
      upstreamError: canaries[6],
      inboundProtocol: "messages",
      requestMetricsRecorder: metrics,
      prompt: canaries[7],
      toolBody: canaries[8],
    } as unknown as RequestLogContext;
    addFinalRequestLog(canaries[0]!, Date.now() - 1, logCtx, 400, undefined, () => {});
    const beforeFanOut = metrics.snapshot().split("\n").filter(line => line && !line.startsWith("#")).length;
    for (let index = 0; index < 64; index += 1) {
      addFinalRequestLog(`request-${index}`, Date.now() - 1, {
        model: `model-${index}`,
        provider: `provider-${index}`,
        apiKeyId: `key-${index}`,
        accountLogLabel: `account-${index}`,
        requestMetricsRecorder: metrics,
      }, 400, undefined, () => {});
    }
    const output = metrics.snapshot();
    for (const canary of canaries) expect(output).not.toContain(canary);
    const samples = output.split("\n").filter(line => line && !line.startsWith("#"));
    // The property, stated directly: 64 requests carrying 64 distinct models, providers, keys and
    // account labels add no series at all. A dynamic label map would show up here as growth.
    expect(samples).toHaveLength(beforeFanOut);
    // And the absolute size, derived from the closed vocabularies rather than restated as a
    // literal. The literal was correct and went stale the moment a bounded label value was added,
    // which is the failure mode this repository keeps hitting in merges.
    const perHistogram = (bounds: readonly number[]): number => bounds.length + 1 + 2;
    const cells = REQUEST_METRICS_PROTOCOLS.length * REQUEST_METRICS_RESULTS.length;
    const runtimeScalars = 9 + 2 * 3 + 1 + 2; // existing gauges, two byte queues, waiting wire bytes and codec slots
    expect(samples).toHaveLength(
      cells
      + REQUEST_METRICS_PROTOCOLS.length
      + REQUEST_METRICS_PROTOCOLS.length * REQUEST_METRICS_RECOVERY_CLASSES.length
      + REQUEST_METRICS_PROTOCOLS.length * REQUEST_METRICS_FAILURE_CAUSES.length
      + cells * perHistogram(REQUEST_DURATION_BUCKETS_SECONDS)
      + cells * perHistogram(REQUEST_TTFT_BUCKETS_SECONDS)
      + cells
      + runtimeScalars
      + MEMORY_SEGMENTS.length
      + perHistogram(EVENT_LOOP_DELAY_BUCKETS_SECONDS)
      + BODY_PHASES.length * perHistogram(BODY_PHASE_BUCKETS_SECONDS)
      + RESPONSE_STATE_LOCATIONS.length * 2
      + RESPONSE_SPILL_OUTCOMES.length
      + STORAGE_WRITE_STORES.length * perHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS)
      + perHistogram(STORAGE_WRITE_DURATION_BUCKETS_SECONDS) // the quota store commit-time series
      + STORAGE_WRITE_STORES.length
      + POOL_METRIC_NAMES.length * POOL_ACCOUNT_STATES.length
      + 1,
    );
  });

  test("text exposition has deterministic HELP/TYPE groups and cumulative +Inf buckets", () => {
    const metrics = createRequestMetricsOwner(123);
    metrics.recordFinalRequest({ protocol: "responses", status: 200, durationMs: 125, firstOutputMs: 75 });
    const output = metrics.snapshot();
    expect(output.endsWith("\n")).toBe(true);
    expect(output.indexOf("# HELP opencodex_request_duration_seconds"))
      .toBeLessThan(output.indexOf("opencodex_request_duration_seconds_bucket"));
    expect(output.indexOf("# TYPE opencodex_request_duration_seconds histogram"))
      .toBeLessThan(output.indexOf("opencodex_request_duration_seconds_bucket"));
    const helpLines = output.split("\n").filter(line => line.startsWith("# HELP "));
    const typeLines = output.split("\n").filter(line => line.startsWith("# TYPE "));
    // Every metric name the exporter emits, read from the exposition rather than counted by
    // hand: the literal was correct until a metric was added, which is the same staleness the
    // sample arithmetic above avoids.
    const metricNames = new Set(helpLines.map(line => line.split(" ")[2]));
    expect(helpLines).toHaveLength(metricNames.size);
    expect(typeLines).toHaveLength(metricNames.size);
    expect(new Set(typeLines.map(line => line.split(" ")[2]))).toEqual(metricNames);
    // Each name appears exactly once in each group, which is what deterministic grouping means.
    expect(helpLines.length).toBeGreaterThan(REQUEST_METRICS_PROTOCOLS.length);
    expect(sampleValue(output, 'opencodex_request_duration_seconds_bucket{protocol="responses",result="completed",le="+Inf"}'))
      .toBe(sampleValue(output, 'opencodex_request_duration_seconds_count{protocol="responses",result="completed"}'));
    expect(metrics.snapshot()).toBe(output);
  });

  test("a fresh owner documents process restart by resetting counters and changing start time", () => {
    const first = createRequestMetricsOwner(100);
    first.recordFinalRequest({ status: 200, durationMs: 1 });
    const second = createRequestMetricsOwner(200);
    expect(sampleValue(first.snapshot(), "opencodex_metrics_process_start_time_seconds")).toBe(100);
    expect(sampleValue(second.snapshot(), "opencodex_metrics_process_start_time_seconds")).toBe(200);
    expect(sampleValue(second.snapshot(), 'opencodex_logical_requests_total{protocol="unknown",result="completed"}')).toBe(0);
  });
});

describe("metrics management boundary", () => {
  test("admin authentication admits the route while absent and data-plane credentials do not", async () => {
    const admin = new ManagementRequest("http://localhost/api/metrics", {
      headers: { "x-opencodex-api-key": ADMIN_TOKEN },
    });
    const data = new ManagementRequest("http://localhost/api/metrics", {
      headers: { "x-opencodex-api-key": DATA_TOKEN },
    });
    const absent = new ManagementRequest("http://localhost/api/metrics");
    const metrics = createRequestMetricsOwner(123);
    const snapshot = () => metrics.snapshot();
    const response = await authenticatedMetricsRoute(admin, snapshot);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain;version=0.0.4");
    expect(await response.text()).not.toContain(DATA_TOKEN);
    expect((await authenticatedMetricsRoute(data, snapshot)).status).toBe(401);
    expect((await authenticatedMetricsRoute(absent, snapshot)).status).toBe(401);
  });

  test("disabled mode wires no snapshot route and returns the locked 404", async () => {
    expect(metricsExportEnabled(config())).toBe(false);
    const response = await metricsRoute();
    expect(response.status).toBe(404);
    expect((await response.json() as { error: { code: string } }).error.code).toBe("not_found");
  });

  test("the metrics modules contain no timer, listener, network, or module-global owner", () => {
    const source = [
      readFileSync(repoPath("src/server/request-metrics.ts"), "utf8"),
      readFileSync(repoPath("src/server/management/metrics-routes.ts"), "utf8"),
    ].join("\n");
    for (const forbidden of ["setInterval(", "setTimeout(", "Bun.serve(", ".listen(", "fetch("]) {
      expect(source).not.toContain(forbidden);
    }
    expect(source).not.toMatch(/(?:let|const)\s+activeRequestMetrics/);
    const composition = readFileSync(repoPath("src/server/index/serve-options.ts"), "utf8");
    expect(composition).toContain("metricsExportEnabled(config)");
    expect(composition).toContain("createRequestMetricsOwner(Date.now() / 1000, createRuntimeMetricsCollector(() => config))");
    expect(composition).toContain("requestMetrics ? { requestMetricsRecorder: requestMetrics } : {}");
    expect(composition).toContain("createWebsocketHandler(ctx, requestMetrics)");
    expect(readFileSync(repoPath("src/server/index/websocket-handler.ts"), "utf8"))
      .toContain("requestMetricsRecorder ? { requestMetricsRecorder } : {}");
  });
});

describe("metrics through live HTTP and WebSocket server flows", () => {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  const previousOpenCodexHome = process.env.OPENCODEX_HOME;
  const previousAdminToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  let openCodexHome = "";
  let isolatedCodexHome: IsolatedCodexHome | null = null;
  const liveServers = new Set<ReturnType<typeof startServer>>();

  const startMetricsServer = (
    deps?: Parameters<typeof startServer>[1],
  ): ReturnType<typeof startServer> => {
    const server = startServer(0, deps);
    liveServers.add(server);
    return server;
  };

  const startMetricsServerWithExpectedError = (
    expected: Error,
    observed: unknown[],
    unexpected: unknown[],
  ): ReturnType<typeof startServer> => {
    const nativeServe = Bun.serve.bind(Bun);
    const serveSpy = spyOn(Bun, "serve").mockImplementation(options => nativeServe({
      ...options,
      error(error) {
        if (error === expected) observed.push(error);
        else unexpected.push(error);
        return new Response("expected metrics fixture server error", { status: 500 });
      },
    } as Parameters<typeof Bun.serve>[0]));
    try {
      return startMetricsServer();
    } finally {
      // startServer is synchronous; restore before any request or awaited cleanup.
      serveSpy.mockRestore();
    }
  };

  const startMetricsServerWithLiveRequestControl = (
    control: "abort" | "upgrade-throw" | "upgrade-false",
    deps?: Parameters<typeof startServer>[1],
  ): ReturnType<typeof startServer> => {
    const nativeServe = Bun.serve.bind(Bun);
    const serveSpy = spyOn(Bun, "serve").mockImplementation(options => {
      const fetchHandler = options.fetch;
      if (typeof fetchHandler !== "function") return nativeServe(options);
      return nativeServe({
        ...options,
        fetch(req, requestServer) {
          if (new URL(req.url).pathname !== "/v1/realtime") {
            return Reflect.apply(fetchHandler, requestServer, [req, requestServer]);
          }
          let routedRequest = req;
          if (control === "abort") {
            const abort = new AbortController();
            abort.abort(new Error("metrics pre-upgrade cancellation"));
            routedRequest = new Request(req, { signal: abort.signal });
          }
          const routedServer = control === "abort" ? requestServer : new Proxy(requestServer, {
            get(target, property) {
              if (property === "upgrade") return () => {
                if (control === "upgrade-throw") throw new Error("metrics upgrade fixture failure");
                return false;
              };
              const value = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
          return Reflect.apply(fetchHandler, routedServer, [routedRequest, routedServer]);
        },
      } as Parameters<typeof Bun.serve>[0]);
    });
    try {
      return startMetricsServer(deps);
    } finally {
      serveSpy.mockRestore();
    }
  };

  const stopMetricsServer = async (server: ReturnType<typeof startServer>): Promise<void> => {
    try {
      await server.stop(true);
    } finally {
      liveServers.delete(server);
    }
  };

  beforeEach(() => {
    openCodexHome = mkdtempSync(join(tmpdir(), "ocx-metrics-export-"));
    process.env.OPENCODEX_HOME = openCodexHome;
    process.env.OPENCODEX_ADMIN_AUTH_TOKEN = ADMIN_TOKEN;
    isolatedCodexHome = installIsolatedCodexHome("ocx-metrics-export-codex-");
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
  });

  afterEach(async () => {
    // The server owns the spend-ledger lease until every listener and active body settles.
    // Release it before changing/removing OPENCODEX_HOME so the next fixture acquires honestly.
    const stops = await Promise.allSettled([...liveServers].map(stopMetricsServer));
    try {
      globalThis.fetch = originalFetch;
      globalThis.WebSocket = originalWebSocket;
      if (previousOpenCodexHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousOpenCodexHome;
      if (previousAdminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
      else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previousAdminToken;
      isolatedCodexHome?.restore();
      isolatedCodexHome = null;
      if (openCodexHome) removeTreeWithRetry(openCodexHome);
      openCodexHome = "";
    } finally {
      const failure = stops.find(result => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    }
  });

  test("HTTP retry flow records one logical request and both physical sends", async () => {
    const sends = installUpstream(originalFetch, send => send === 1
      ? Response.json({ error: { message: "retry" } }, { status: 500 })
      : Response.json({
        id: "chat_metrics",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      }));
    saveConfig(runtimeConfig("openai-chat"));
    const server = startMetricsServer();
    try {
      const phaseCount = "opencodex_body_wire_receive_seconds_count";
      const before = sampleValue(await scrapeServer(server), phaseCount);
      const response = await sendChatRequest(server);
      expect(response.status).toBe(200);
      await response.text();
      const metrics = await scrapeServer(server);
      expect(sampleValue(metrics, phaseCount)).toBe(before + 1);
      expect(sends()).toBe(2);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="chat",result="completed"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_physical_sends_total{protocol="chat"}')).toBe(2);
      expect(sampleValue(metrics, 'opencodex_recoveries_total{protocol="chat",recovery="transient"}')).toBe(1);
    } finally {
      await stopMetricsServer(server);
    }
  });

  test.each(["eager-relay", "legacy-tee"] as const)("%s native HTTP drain finalizes once with the caller still connected", async streamMode => {
    const encoder = new TextEncoder();
    let sends = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) {
        if (req.method !== "POST" || !new URL(req.url).pathname.endsWith("/responses")) return new Response(null, { status: 404 });
        sends += 1;
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode([
              `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_http_drain", status: "in_progress" } })}\n\n`,
              `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "before shutdown" })}\n\n`,
            ].join("")));
            // The real HTTP connection remains open without a terminal or EOF.
          },
        }), { headers: { "content-type": "text/event-stream" } });
      },
    });
    const config = runtimeConfig("openai-responses");
    config.streamMode = streamMode;
    config.providers.fixture = {
      adapter: "openai-responses", baseUrl: new URL("/v1", upstream.url).href,
      apiKey: "sk-metrics-fixture", allowPrivateNetwork: true, liveModels: false,
      models: ["metrics-model"], defaultModel: "metrics-model",
    };
    // Select only the documented relay-platform seam, not the process's platform.
    setRelayPlatformForTests("darwin");
    saveConfig(config);
    let server: ReturnType<typeof startServer> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const rows: RequestLogEntry[] = [];
    const disposeRows = observeRequestLogsForTests(entry => { if (entry.model === "metrics-model") rows.push(entry); });
    const finalized = nextFinalRequestLog(entry => entry.model === "metrics-model");
    try {
      server = startMetricsServer();
      const before = getActiveTurnCount();
      const response = await awaitBounded(sendResponsesRequest(server, true), "native HTTP stream did not open");
      expect(response.status).toBe(200);
      reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let wire = "";
      while (!wire.includes("before shutdown")) {
        const chunk = await awaitBounded(reader.read(), "native HTTP prelude did not arrive");
        expect(chunk.done).toBe(false);
        if (chunk.done) throw new Error("native HTTP stream ended before drain");
        wire += decoder.decode(chunk.value, { stream: true });
      }
      expect(getActiveTurnCount()).toBe(before + 1);
      // The caller stays connected. Production drain owns this abort, not reader.cancel().
      abortAndReleaseAllTurns();
      const row = await awaitBounded(finalized.promise, "native HTTP shutdown did not finalize its request");
      for (;;) {
        const chunk = await awaitBounded(reader.read(), "native HTTP drain did not close the body");
        if (chunk.done) break;
        wire += decoder.decode(chunk.value, { stream: true });
      }
      expect(row.status).toBe(503);
      expect(row.errorCode).toBe("server_shutdown");
      expect(row.failureCause).toBe("server-restart");
      expect(row.closeReason).not.toBe("client_cancel");
      expect(row.spend?.sends).toBe(1);
      expect(row.spend?.settled).toBe(1);
      expect(row.spend?.unresolved).toBe(0);
      expect(rows).toHaveLength(1);
      await flushUsageLedgerAppends();
      expect(readUsageEntries().filter(entry => entry.requestId === row.requestId)).toHaveLength(1);
      expect(getActiveTurnCount()).toBe(before);
      expect(sends).toBe(1);
      // A delta already reached the caller in both modes, so the cut ends in the refusal Codex never retries:
      // not a retryable server_shutdown, and not a bare EOF (which Codex resends).
      expect(wire).toContain('"code":"upstream_reset_replay_refused"');
      expect(wire).not.toContain('"code":"server_shutdown"');
      expect(wire).not.toContain('"code":"upstream_reset"');
      expect(codexRetryVerdict(wire)).toBe("final");
      const metrics = await scrapeServer(server);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="failed"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="aborted"}')).toBe(0);
    } finally {
      await reader?.cancel().catch(() => {});
      finalized.dispose();
      disposeRows();
      if (server) await stopMetricsServer(server);
      await upstream.stop(true);
      setRelayPlatformForTests(undefined);
    }
  });

  test("WebSocket response.create finalizes into the shared metrics owner", async () => {
    const sends = installUpstream(originalFetch, () => new Response(responseSse({
      terminal: "completed",
      output: "socket output",
    }), { headers: { "content-type": "text/event-stream" } }));
    saveConfig(runtimeConfig("openai-responses"));
    const server = startMetricsServer();
    try {
      const phaseCount = "opencodex_body_wire_receive_seconds_count";
      const before = sampleValue(await scrapeServer(server), phaseCount);
      await runWebSocketTurn(server);
      const metrics = await scrapeServer(server);
      expect(sampleValue(metrics, phaseCount)).toBe(before);
      expect(sends()).toBe(1);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="completed"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_physical_sends_total{protocol="responses"}')).toBe(1);
    } finally {
      await stopMetricsServer(server);
    }
  });

  test("translated HTTP silent shutdown records lifecycle failure rather than incomplete", async () => {
    let sends = 0;
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 404 });
      sends += 1;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
          id: "chat_shutdown", object: "chat.completion.chunk", model: "metrics-model",
          choices: [{ index: 0, delta: { content: "translated before shutdown" }, finish_reason: null }],
        })}\n\n`));
      } }), { headers: { "content-type": "text/event-stream" } });
    } });
    const config = runtimeConfig("openai-chat");
    config.providers.fixture = { adapter: "openai-chat", baseUrl: new URL("/v1", upstream.url).href,
      apiKey: "sk-metrics-fixture", allowPrivateNetwork: true, liveModels: false,
      models: ["metrics-model"], defaultModel: "metrics-model" };
    saveConfig(config);
    const rows: RequestLogEntry[] = [];
    const disposeRows = observeRequestLogsForTests(entry => { if (entry.model === "metrics-model") rows.push(entry); });
    const finalized = nextFinalRequestLog(entry => entry.model === "metrics-model");
    let server: ReturnType<typeof startServer> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      server = startMetricsServer();
      const response = await awaitBounded(sendResponsesRequest(server, true), "translated HTTP did not open");
      reader = response.body!.getReader();
      let wire = "";
      const decoder = new TextDecoder();
      while (!wire.includes("translated before shutdown")) {
        const chunk = await awaitBounded(reader.read(), "translated output did not arrive");
        if (chunk.done) throw new Error("translated stream ended before shutdown");
        wire += decoder.decode(chunk.value);
      }
      abortAndReleaseAllTurns();
      const row = await awaitBounded(finalized.promise, "translated shutdown was not finalized");
      expect(row.status).toBe(503);
      expect(row.errorCode).toBe("server_shutdown");
      expect(row.terminalStatus).toBeUndefined();
      expect(row.terminalSource).toBe("synthetic");
      expect(row.failureCause).toBe("server-restart");
      expect(row.spend).toMatchObject({ sends: 1, settled: 1, unresolved: 0 });
      expect(rows).toHaveLength(1);
      await flushUsageLedgerAppends();
      expect(readUsageEntries().filter(entry => entry.requestId === row.requestId)).toHaveLength(1);
      expect(sends).toBe(1);
      expect(getActiveTurnCount()).toBe(0);
    } finally {
      await reader?.cancel().catch(() => {});
      finalized.dispose(); disposeRows();
      if (server) await stopMetricsServer(server);
      await upstream.stop(true);
    }
  });

  test.each(["silent", "completed", "quota"] as const)("Responses WebSocket shutdown provenance preserves %s outcome", async outcome => {
    let sends = 0;
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 404 });
      sends += 1;
      const events: object[] = [
        { type: "response.created", response: { id: "resp_ws_shutdown", status: "in_progress" } },
        { type: "response.output_text.delta", delta: "WebSocket before shutdown" },
      ];
      if (outcome !== "silent") events.push({ type: outcome === "quota" ? "response.failed" : "response.completed",
        response: { id: "resp_ws_shutdown", status: outcome === "quota" ? "failed" : "completed", output: [],
          usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
          ...(outcome === "quota" ? { error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "fixture quota refusal" } } : {}),
        } });
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")));
      } }), { headers: { "content-type": "text/event-stream" } });
    } });
    const config = runtimeConfig("openai-responses");
    config.streamMode = "eager-relay";
    config.providers.fixture = { adapter: "openai-responses", baseUrl: new URL("/v1", upstream.url).href,
      apiKey: "sk-metrics-fixture", allowPrivateNetwork: true, liveModels: false,
      models: ["metrics-model"], defaultModel: "metrics-model" };
    setRelayPlatformForTests("darwin");
    saveConfig(config);
    const rows: RequestLogEntry[] = [];
    const disposeRows = observeRequestLogsForTests(entry => { if (entry.model === "metrics-model") rows.push(entry); });
    const finalized = nextFinalRequestLog(entry => entry.model === "metrics-model");
    const inspectPayload = requestLog.inspectResponseLogSsePayload;
    let raced = false;
    // Keep the actual observer and real transport. Trigger drain only after the origin
    // terminal was parsed, immediately before the WS pump invokes its terminal callback.
    const inspection = spyOn(requestLog, "inspectResponseLogSsePayload").mockImplementation((logCtx, payload) => {
      inspectPayload(logCtx, payload);
      if (outcome !== "silent" && payload !== null && /"type":"response\.(completed|failed)"/.test(payload) && !raced) {
        raced = true;
        abortAndReleaseAllTurns();
      }
    });
    let server: ReturnType<typeof startServer> | undefined;
    let socket: WebSocket | undefined;
    const wire: string[] = [];
    try {
      server = startMetricsServer();
      const url = new URL("/v1/responses", server.url); url.protocol = "ws:";
      const receivedOutput = Promise.withResolvers<void>();
      socket = new WebSocket(url);
      socket.addEventListener("open", () => socket!.send(JSON.stringify({
        type: "response.create", model: "fixture/metrics-model", input: "hello",
      })), { once: true });
      socket.addEventListener("message", event => {
        const payload = String(event.data); wire.push(payload);
        if (payload.includes("WebSocket before shutdown")) receivedOutput.resolve();
      });
      await awaitBounded(receivedOutput.promise, "WebSocket output did not arrive");
      if (outcome === "silent") abortAndReleaseAllTurns();
      const row = await awaitBounded(finalized.promise, "WebSocket shutdown was not finalized");
      expect(row.status).toBe(outcome === "silent" ? 503 : outcome === "quota" ? 429 : 200);
      expect(row.terminalSource).toBe(outcome === "silent" ? "synthetic" : "upstream");
      expect(row.terminalStatus).toBe(outcome === "silent" ? undefined : outcome === "quota" ? "failed" : "completed");
      if (outcome === "silent") expect(row.errorCode).toBe("server_shutdown");
      else {
        expect(raced).toBe(true);
        expect(row.errorCode).not.toBe("server_shutdown");
        expect(row.usage).toMatchObject({ inputTokens: 3, outputTokens: 2 });
        if (outcome === "quota") {
          expect(row.upstreamErrorCode).toBe("rate_limit_exceeded");
          expect(row.failureCause).toBe("rate-limit");
        }
      }
      expect(row.spend).toMatchObject({ sends: 1, settled: 1, unresolved: 0 });
      expect(rows).toHaveLength(1);
      expect(sends).toBe(1);
      expect(wire.some(payload => payload.includes("upstream_reset"))).toBe(false);
      expect(getActiveTurnCount()).toBe(0);
      await flushUsageLedgerAppends();
      expect(readUsageEntries().filter(entry => entry.requestId === row.requestId)).toHaveLength(1);
    } finally {
      socket?.close(); inspection.mockRestore();
      finalized.dispose(); disposeRows();
      if (server) await stopMetricsServer(server);
      await upstream.stop(true);
      setRelayPlatformForTests(undefined);
    }
  });

  test.each(["completed", "quota"] as const)("Responses WebSocket upstream inspection retains %s terminal lost to drain", async outcome => {
    let sends = 0;
    const terminalType = outcome === "quota" ? "response.failed" : "response.completed";
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 404 });
      sends += 1;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
          type: terminalType,
          response: { id: "resp_upstream_drain_race", status: outcome === "quota" ? "failed" : "completed", output: [],
            usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
            ...(outcome === "quota" ? { error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "fixture quota refusal" } } : {}),
          },
        })}\n\n`));
      } }), { headers: { "content-type": "text/event-stream" } });
    } });
    const config = runtimeConfig("openai-responses");
    config.streamMode = "eager-relay";
    config.providers.fixture = { adapter: "openai-responses", baseUrl: new URL("/v1", upstream.url).href,
      apiKey: "sk-metrics-fixture", allowPrivateNetwork: true, liveModels: false,
      models: ["metrics-model"], defaultModel: "metrics-model" };
    setRelayPlatformForTests("darwin");
    saveConfig(config);
    const rows: RequestLogEntry[] = [];
    const disposeRows = observeRequestLogsForTests(entry => { if (entry.model === "metrics-model") rows.push(entry); });
    const finalized = nextFinalRequestLog(entry => entry.model === "metrics-model");
    const inspectParsed = requestLog.inspectResponseLogSsePayloadParsed;
    let upstreamObserved = false;
    // This is the eager producer's raw inspection boundary, not the later WS
    // payload observer. Drain cuts delivery after inspection of the settled read.
    const inspection = spyOn(requestLog, "inspectResponseLogSsePayloadParsed").mockImplementation((logCtx, payload, parsed) => {
      inspectParsed(logCtx, payload, parsed);
      if (!upstreamObserved && parsed && typeof parsed === "object"
        && "type" in parsed && parsed.type === terminalType) {
        upstreamObserved = true;
        abortAndReleaseAllTurns();
      }
    });
    let server: ReturnType<typeof startServer> | undefined;
    let socket: WebSocket | undefined;
    const wire: string[] = [];
    const fallbackReceived = Promise.withResolvers<void>();
    try {
      server = startMetricsServer();
      const url = new URL("/v1/responses", server.url); url.protocol = "ws:";
      socket = new WebSocket(url);
      socket.addEventListener("open", () => socket!.send(JSON.stringify({
        type: "response.create", model: "fixture/metrics-model", input: "hello",
      })), { once: true });
      socket.addEventListener("message", event => {
        const payload = String(event.data); wire.push(payload);
        // The cut ended the body before the settled terminal reached the caller: the answer is the no-retry refusal, not a 502.
        if (payload.includes("upstream_reset_replay_refused")) fallbackReceived.resolve();
      });
      const row = await awaitBounded(finalized.promise, "upstream-observed WS terminal was not finalized");
      await awaitBounded(fallbackReceived.promise, "WS EOF fallback did not arrive");
      expect(upstreamObserved).toBe(true);
      expect(wire.some(payload => payload.includes(terminalType))).toBe(false);
      // The caller got the restart refusal (the WebSocket 429 frame), so the request ended with the restart; the
      // attempt kept the provider's result and usage.
      expect(row.status).toBe(503);
      expect(row.errorCode).toBe("server_shutdown");
      expect(row.failureCause).toBe("server-restart");
      expect(row.attempts![0]!.status).toBe(outcome === "quota" ? 429 : 200);
      expect(row.attempts![0]!.usage).toMatchObject({ inputTokens: 3, outputTokens: 2 });
      expect(row.usage).toMatchObject({ inputTokens: 3, outputTokens: 2 });
      expect(row.spend).toMatchObject({ sends: 1, settled: 1, unresolved: 0 });
      expect(rows).toHaveLength(1);
      await flushUsageLedgerAppends();
      expect(readUsageEntries().filter(entry => entry.requestId === row.requestId)).toHaveLength(1);
      expect(sends).toBe(1);
      expect(getActiveTurnCount()).toBe(0);
    } finally {
      socket?.close(); inspection.mockRestore();
      finalized.dispose(); disposeRows();
      if (server) await stopMetricsServer(server);
      await upstream.stop(true);
      setRelayPlatformForTests(undefined);
    }
  });

  // The provider's terminal and the restart race in one settled read: inspection records the terminal for accounting,
  // then the abort check drops the chunk before it reaches the caller, who must still end on a terminal Codex will not
  // retry, not a bare EOF (which it resends). `route` is where the cut lands: straight through the eager relay, after a
  // combo committed the child (a delta came first), or while the combo preflight still reads the first chunk.
  type TerminalCutRoute = "direct" | "combo-committed" | "combo-preflight" | "combo-snapshot" | "combo-json" | "combo-adapter-eof";
  /** A non-terminal event whose nested status says "completed": not a provider terminal. */
  const SNAPSHOT_FRAME = `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_snapshot", status: "completed" } })}\n\n`;
  async function runTerminalCutRace(outcome: "completed" | "quota", route: TerminalCutRoute): Promise<void> {
    let sends = 0;
    const terminalType = outcome === "quota" ? "response.failed" : "response.completed";
    const terminalFrame = () => new TextEncoder().encode(`data: ${JSON.stringify({
      type: terminalType,
      response: { id: "resp_cut_race", status: outcome === "quota" ? "failed" : "completed", output: [],
        usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
        ...(outcome === "quota" ? { error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "fixture quota refusal" } } : {}),
      },
    })}\n\n`);
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 404 });
      sends += 1;
      // A whole-body JSON response: the inspector validates it in one piece, before any stream exists.
      if (route === "combo-json") return Response.json({ id: "resp_json_cut", object: "response", status: "completed", output: [], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } });
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        // Negative control: only a snapshot whose nested status says "completed", and no terminal ever follows.
        if (route === "combo-snapshot") { controller.enqueue(new TextEncoder().encode(SNAPSHOT_FRAME)); return; }
        // Negative control: only response.created, then a clean close; the tee relay writes the adapter_eof tail itself.
        if (route === "combo-adapter-eof") {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "response.created", response: { id: "resp_eof", status: "in_progress" } })}\n\n`));
          controller.close();
          return;
        }
        if (route !== "combo-committed") { controller.enqueue(terminalFrame()); return; }
        // A delta first, so the combo commits the child; the terminal follows once the caller is streaming.
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "x" })}\n\n`));
        setTimeout(() => { try { controller.enqueue(terminalFrame()); } catch { /* the cut closed the body */ } }, 250);
      } }), { headers: { "content-type": "text/event-stream" } });
    } });
    const config = runtimeConfig("openai-responses");
    config.streamMode = route === "combo-adapter-eof" ? "legacy-tee" : "eager-relay";
    if (route !== "direct") config.combos = { race: { strategy: "failover", targets: [{ provider: "fixture", model: "metrics-model" }] } };
    config.providers.fixture = { adapter: "openai-responses", baseUrl: new URL("/v1", upstream.url).href,
      apiKey: "sk-metrics-fixture", allowPrivateNetwork: true, liveModels: false,
      models: ["metrics-model"], defaultModel: "metrics-model" };
    setRelayPlatformForTests("darwin");
    saveConfig(config);
    const mine = (entry: RequestLogEntry) => route === "direct" ? entry.model === "metrics-model" : entry.provider === "combo";
    const rows: RequestLogEntry[] = [];
    const disposeRows = observeRequestLogsForTests(entry => { if (mine(entry)) rows.push(entry); });
    const finalized = nextFinalRequestLog(mine);
    const inspectParsed = requestLog.inspectResponseLogSsePayloadParsed;
    let upstreamObserved = false;
    // The eager producer's raw inspection boundary: the cut lands right after the settled read is inspected.
    const inspection = spyOn(requestLog, "inspectResponseLogSsePayloadParsed").mockImplementation((logCtx, payload, parsed) => {
      inspectParsed(logCtx, payload, parsed);
      if (!upstreamObserved && parsed && typeof parsed === "object" && "type" in parsed && parsed.type === (route === "combo-snapshot" ? "response.created" : terminalType)) {
        upstreamObserved = true;
        abortAndReleaseAllTurns();
      }
    });
    // The cut latches on the real preflight handing back its failed result, before the combo handles it.
    const preflight = comboPreflight.preflightComboStreamResponse;
    const preflightSpy = route !== "combo-adapter-eof" ? undefined : spyOn(comboPreflight, "preflightComboStreamResponse").mockImplementation(async (...args) => {
      const result = await preflight(...args);
      if (result.kind === "failed" && result.providerTerminal === false && !upstreamObserved) { upstreamObserved = true; abortAndReleaseAllTurns(); }
      return result;
    });
    // The JSON inspector's boundary: the cut lands right after the whole body was parsed and recorded.
    const inspectJson = requestLog.inspectResponseLogJson;
    const jsonInspection = route !== "combo-json" ? undefined : spyOn(requestLog, "inspectResponseLogJson").mockImplementation((...args) => {
      inspectJson(...args);
      if (!upstreamObserved) { upstreamObserved = true; abortAndReleaseAllTurns(); }
    });
    let server: ReturnType<typeof startServer> | undefined;
    try {
      server = startMetricsServer();
      const response = await awaitBounded(sendResponsesRequest(server, route !== "combo-json", undefined, route === "direct" ? undefined : "combo/race"), "request did not answer");
      const wire = await awaitBounded(response.text(), "body did not end");
      const row = await awaitBounded(finalized.promise, "race was not finalized");
      expect(upstreamObserved).toBe(true);
      // The provider's terminal never reached the caller; the refusal did, in the shape Codex never retries.
      expect(wire).not.toContain(terminalType);
      expect(wire).toContain('"code":"upstream_reset_replay_refused"');
      if (route === "combo-json") {
        // The cut landed after the whole body was parsed and before the combo committed the child: the caller got the
        // combo's refusal; the attempt keeps the provider's 200 and usage, and the request is the restart.
        expect(response.status).toBe(429);
        expect(row.status).toBe(503);
        expect(row.errorCode).toBe("server_shutdown");
        expect(row.attempts).toHaveLength(1);
        expect(row.attempts![0]!.status).toBe(200);
        expect(row.attempts![0]!.usage).toMatchObject({ inputTokens: 3, outputTokens: 2 });
        return;
      }
      if (route === "combo-snapshot" || route === "combo-adapter-eof") {
        // No provider terminal was ever validated (a snapshot, or the proxy's own adapter_eof tail), so the attempt is the cut's 499 whatever the snapshot's nested status said.
        expect(response.status).toBe(429);
        expect(response.headers.get("x-should-retry")).toBe("false");
        expect(sends).toBe(1);
        expect(rows).toHaveLength(1);
        expect(row.status).toBe(503);
        expect(row.errorCode).toBe("server_shutdown");
        expect(row.attempts).toHaveLength(1);
        expect(row.attempts![0]!.status).toBe(499);
        return;
      }
      if (route === "combo-preflight") {
        // Still inside the combo's first read, so its own HTTP refusal answers instead of a stream.
        expect(response.status).toBe(429);
        expect(response.headers.get("x-should-retry")).toBe("false");
      } else {
        expect(response.status).toBe(200);
        expect(codexRetryVerdict(wire)).toBe("final");
      }
      // One row, two outcomes: the request ended with the restart refusal the caller got; the attempt kept the
      // provider's own result and usage, not a 499.
      expect(rows).toHaveLength(1);
      expect(row.status).toBe(503);
      expect(row.errorCode).toBe("server_shutdown");
      expect(row.failureCause).toBe("server-restart");
      expect(row.attempts).toHaveLength(1);
      expect(row.attempts![0]!.status).toBe(outcome === "quota" ? 429 : 200);
      expect(row.attempts![0]!.usage).toMatchObject({ inputTokens: 3, outputTokens: 2 });
      expect(row.usage).toMatchObject({ inputTokens: 3, outputTokens: 2 });
      // The logical request counter agrees with what the caller saw: failed, not completed.
      const metrics = await scrapeServer(server);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="failed"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="completed"}')).toBe(0);
      expect(sends).toBe(1);
      expect(getActiveTurnCount()).toBe(0);
    } finally {
      inspection.mockRestore(); jsonInspection?.mockRestore(); preflightSpy?.mockRestore();
      finalized.dispose(); disposeRows();
      if (server) await stopMetricsServer(server);
      await upstream.stop(true);
      setRelayPlatformForTests(undefined);
    }
  }
  test.each(["completed", "quota"] as const)("eager HTTP keeps the %s terminal for accounting and answers the caller with the no-retry refusal when a cut wins the race", outcome => runTerminalCutRace(outcome, "direct"));
  test.each(["completed", "quota"] as const)("after combo selection, the request ends in the restart while the attempt keeps the %s terminal when a cut wins the race", outcome => runTerminalCutRace(outcome, "combo-committed"));
  test("a cut after a whole-body JSON response was parsed keeps the provider's 200 and usage on the attempt", () => runTerminalCutRace("completed", "combo-json"));
  test("a cut right after preflight failed on the tee relay's own adapter_eof tail logs the attempt as 499", () => runTerminalCutRace("completed", "combo-adapter-eof"));
  test("a cut during combo preflight after a non-terminal snapshot saying completed logs the attempt as 499", () => runTerminalCutRace("completed", "combo-snapshot"));
  test.each(["completed", "quota"] as const)("a cut during combo preflight with the %s terminal in the first chunk ends the request in the restart and keeps the terminal on the attempt", outcome => runTerminalCutRace(outcome, "combo-preflight"));

  // The provider's terminal JSON arrives with no closing blank line and the read rejects as the cut lands. The relay's
  // end-of-read flush parses that buffered frame, but the cut keeps its bytes from being enqueued: a parsed terminal
  // is not a delivered one, so the caller must still end on the refusal Codex will not retry, not a bare EOF.
  test("eager HTTP answers an undelimited terminal that a cut kept from the caller with the no-retry refusal", async () => {
    let sends = 0;
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 404 });
      sends += 1;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
          type: "response.completed",
          response: { id: "resp_undelimited", status: "completed", output: [], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } },
        })}`));
      } }), { headers: { "content-type": "text/event-stream" } });
    } });
    const config = runtimeConfig("openai-responses");
    config.streamMode = "eager-relay";
    config.providers.fixture = { adapter: "openai-responses", baseUrl: new URL("/v1", upstream.url).href,
      apiKey: "sk-metrics-fixture", allowPrivateNetwork: true, liveModels: false,
      models: ["metrics-model"], defaultModel: "metrics-model" };
    setRelayPlatformForTests("darwin");
    saveConfig(config);
    const finalized = nextFinalRequestLog(entry => entry.model === "metrics-model");
    let server: ReturnType<typeof startServer> | undefined;
    try {
      server = startMetricsServer();
      const before = getActiveTurnCount();
      // Nothing is enqueued before the cut (the frame has no delimiter), so the response head is not sent yet either.
      const pending = sendResponsesRequest(server, true);
      const deadline = Date.now() + 5_000;
      while (sends === 0 && Date.now() < deadline) await Bun.sleep(10);
      // The chunk is read and buffered (no delimiter, so nothing is delivered); the next read is pending.
      while (getActiveTurnCount() <= before && Date.now() < deadline) await Bun.sleep(10);
      await Bun.sleep(150);
      abortAndReleaseAllTurns();
      const wire = await awaitBounded((async () => (await pending).text())(), "eager HTTP body did not end");
      await awaitBounded(finalized.promise, "eager HTTP undelimited cut was not finalized");
      expect(sends).toBe(1);
      expect(wire).not.toContain("response.completed");
      expect(wire).toContain('"code":"upstream_reset_replay_refused"');
      expect(codexRetryVerdict(wire)).toBe("final");
    } finally {
      finalized.dispose();
      if (server) await stopMetricsServer(server);
      await upstream.stop(true);
      setRelayPlatformForTests(undefined);
    }
  });

  // A provider error event follows a delta, and the cut lands before any terminal: the saved error must not decide.
  test("eager HTTP answers a saved provider error event that a cut interrupted with the no-retry refusal", async () => {
    let sends = 0;
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 404 });
      sends += 1;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "x" })}\n\n`
          + `data: ${JSON.stringify({ type: "error", error: { code: "rate_limit_exceeded", message: "Rate limit reached" } })}\n\n`));
      } }), { headers: { "content-type": "text/event-stream" } });
    } });
    const config = runtimeConfig("openai-responses");
    config.streamMode = "eager-relay";
    config.providers.fixture = { adapter: "openai-responses", baseUrl: new URL("/v1", upstream.url).href,
      apiKey: "sk-metrics-fixture", allowPrivateNetwork: true, liveModels: false,
      models: ["metrics-model"], defaultModel: "metrics-model" };
    setRelayPlatformForTests("darwin");
    saveConfig(config);
    const finalized = nextFinalRequestLog(entry => entry.model === "metrics-model");
    let server: ReturnType<typeof startServer> | undefined;
    try {
      server = startMetricsServer();
      const before = getActiveTurnCount();
      const pending = sendResponsesRequest(server, true);
      const deadline = Date.now() + 5_000;
      while (sends === 0 && Date.now() < deadline) await Bun.sleep(10);
      // The chunk is read and buffered (no delimiter, so nothing is delivered); the next read is pending.
      while (getActiveTurnCount() <= before && Date.now() < deadline) await Bun.sleep(10);
      await Bun.sleep(150);
      abortAndReleaseAllTurns();
      const wire = await awaitBounded((async () => (await pending).text())(), "eager HTTP body did not end");
      await awaitBounded(finalized.promise, "eager HTTP undelimited cut was not finalized");
      expect(sends).toBe(1);
      expect(wire).not.toContain("response.failed");
      expect(wire).toContain('"code":"upstream_reset_replay_refused"');
      expect(codexRetryVerdict(wire)).toBe("final");
    } finally {
      finalized.dispose();
      if (server) await stopMetricsServer(server);
      await upstream.stop(true);
      setRelayPlatformForTests(undefined);
    }
  });

  test("successful live sideband upgrade records HTTP 101 as completed", async () => {
    const upstream = startLiveMetricsUpstream();
    try {
      saveConfig(liveMetricsConfig());
      const upstreamUrl = new URL("/upstream", upstream.url);
      upstreamUrl.protocol = "ws:";
      let factoryCalls = 0;
      let server: ReturnType<typeof startServer> | undefined;
      try {
        server = startMetricsServer({
          liveSidebandWebSocketFactory: () => {
            factoryCalls += 1;
            return new WebSocket(upstreamUrl);
          },
        });
        const finalized = nextFinalRequestLog(entry => entry.status === 101);
        try {
          const url = new URL("/v1/realtime?model=fixture%2Fmetrics-model", server.url);
          url.protocol = "ws:";
          let socket: WebSocket | undefined;
          try {
            const activeSocket = socket = new WebSocket(url);
            await awaitBounded(new Promise<void>((resolve, reject) => {
              activeSocket.addEventListener("open", () => resolve(), { once: true });
              activeSocket.addEventListener("error", () => {
                void describeUpgradeRefusal(url).then(detail => reject(new Error(`live sideband upgrade failed; ${detail}`)));
              }, { once: true });
            }), "live sideband client did not open");
            const observedRow = await awaitObservation(finalized.promise);
            expect(observedRow).not.toBe(OBSERVATION_TIMEOUT);
            if (observedRow === OBSERVATION_TIMEOUT) throw new Error("101 upgrade finalization was not observed");
            expect(observedRow.status).toBe(101);
            expect(factoryCalls).toBe(1);
            const metrics = await scrapeServer(server);
            expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="completed"}')).toBe(1);
            expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="failed"}')).toBe(0);
          } finally {
            socket?.close();
          }
        } finally {
          finalized.dispose();
        }
      } finally {
        if (server) await stopMetricsServer(server);
      }
    } finally {
      await upstream.stop(true);
    }
  });

  test("pre-upgrade cancellation finalizes exactly one aborted live request", async () => {
    saveConfig(liveMetricsConfig());
    const server = startMetricsServerWithLiveRequestControl("abort", {
      liveSidebandWebSocketFactory: () => { throw new Error("cancelled request reached upstream dial"); },
    });
    const finalized = nextFinalRequestLog(entry => entry.status === 499);
    const rows: RequestLogEntry[] = [];
    const disposeRows = observeRequestLogsForTests(entry => { if (entry.model === "gpt-live") rows.push(entry); });
    try {
      const response = await fetch(new URL("/v1/realtime?model=fixture%2Fmetrics-model", server.url), {
        headers: upgradeRequestHeaders(),
      });
      expect(response.status).toBe(499);
      await response.text();
      const observedRow = await awaitObservation(finalized.promise);
      expect(observedRow).not.toBe(OBSERVATION_TIMEOUT);
      if (observedRow === OBSERVATION_TIMEOUT) throw new Error("499 upgrade cancellation was not finalized");
      expect(observedRow.status).toBe(499);
      expect(observedRow.closeReason).toBe("client_cancel");
      expect(rows.map(entry => entry.status)).toEqual([499]);
      const metrics = await scrapeServer(server);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="aborted"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="failed"}')).toBe(0);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="incomplete"}')).toBe(0);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="completed"}')).toBe(0);
    } finally {
      disposeRows();
      finalized.dispose();
      await stopMetricsServer(server);
    }
  });

  test("client cancellation during acquisition finalizes exactly one aborted live request", async () => {
    saveConfig(liveMetricsConfig());
    const acquisitionStarted = Promise.withResolvers<void>();
    const resolver = stallAudioAcquisition(acquisitionStarted);
    try {
      const server = startMetricsServer({
        liveSidebandWebSocketFactory: () => { throw new Error("cancelled acquisition reached upstream dial"); },
      });
      try {
        const finalized = nextFinalRequestLog(entry => entry.status === 499);
        const rows: RequestLogEntry[] = [];
        const disposeRows = observeRequestLogsForTests(entry => { if (entry.model === "gpt-live") rows.push(entry); });
        try {
          const clientAbort = new AbortController();
          try {
            const clientOutcome = fetch(new URL("/v1/realtime?model=fixture%2Fmetrics-model", server.url), {
              headers: { ...upgradeRequestHeaders(), "x-opencodex-api-key": DATA_TOKEN },
              signal: clientAbort.signal,
            }).catch(error => error);
            await awaitBounded(acquisitionStarted.promise, "audio acquisition did not start");
            clientAbort.abort(new Error("metrics acquisition client cancellation"));
            const observedRow = await awaitObservation(finalized.promise);
            expect(observedRow).not.toBe(OBSERVATION_TIMEOUT);
            if (observedRow === OBSERVATION_TIMEOUT) throw new Error("acquisition cancellation was not finalized");
            expect(observedRow.status).toBe(499);
            expect(observedRow.closeReason).toBe("client_cancel");
            expect(rows.map(entry => entry.status)).toEqual([499]);
            await awaitBounded(clientOutcome, "cancelled acquisition client did not settle");
            const metrics = await scrapeServer(server);
            expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="aborted"}')).toBe(1);
            expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="failed"}')).toBe(0);
            expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="incomplete"}')).toBe(0);
            expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="completed"}')).toBe(0);
          } finally {
            clientAbort.abort();
          }
        } finally {
          disposeRows();
          finalized.dispose();
        }
      } finally {
        await stopMetricsServer(server);
      }
    } finally {
      resolver.mockRestore();
    }
  });

  test("acquisition deadline finalizes exactly one failed 504 live request", async () => {
    saveConfig(liveMetricsConfig());
    const acquisitionStarted = Promise.withResolvers<void>();
    const resolver = stallAudioAcquisition(acquisitionStarted);
    try {
      const server = startMetricsServer({
        liveSidebandWebSocketFactory: () => { throw new Error("expired acquisition reached upstream dial"); },
      });
      try {
        const schedule = globalThis.setTimeout;
        let expire: (() => void) | undefined;
        const deadlineCaptured = Promise.withResolvers<void>();
        const timers = spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
          if (delay === 120_000 && !expire) {
            expire = () => callback(...args);
            deadlineCaptured.resolve();
          }
          return schedule(callback, delay, ...args);
        }) as typeof setTimeout);
        try {
          const finalized = nextFinalRequestLog(entry => entry.status === 504);
          const rows: RequestLogEntry[] = [];
          const disposeRows = observeRequestLogsForTests(entry => { if (entry.model === "gpt-live") rows.push(entry); });
          try {
            const pending = fetch(new URL("/v1/realtime?model=fixture%2Fmetrics-model", server.url), {
              headers: { ...upgradeRequestHeaders(), "x-opencodex-api-key": DATA_TOKEN },
            }).then(response => ({ response }), error => ({ error }));
            await awaitBounded(Promise.all([acquisitionStarted.promise, deadlineCaptured.promise]), "acquisition deadline was not armed");
            expire!();
            const outcome = await awaitBounded(pending, "expired acquisition did not return");
            if (!("response" in outcome)) throw outcome.error;
            const { response } = outcome;
            expect(response.status).toBe(504);
            await response.text();
            const observedRow = await awaitObservation(finalized.promise);
            expect(observedRow).not.toBe(OBSERVATION_TIMEOUT);
            if (observedRow === OBSERVATION_TIMEOUT) throw new Error("acquisition deadline was not finalized");
            expect(observedRow.status).toBe(504);
            expect(rows.map(entry => entry.status)).toEqual([504]);
            const metrics = await scrapeServer(server);
            expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="failed"}')).toBe(1);
            expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="aborted"}')).toBe(0);
            expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="incomplete"}')).toBe(0);
            expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="completed"}')).toBe(0);
          } finally {
            disposeRows();
            finalized.dispose();
          }
        } finally {
          timers.mockRestore();
        }
      } finally {
        await stopMetricsServer(server);
      }
    } finally {
      resolver.mockRestore();
    }
  });

  test("active-turn capacity refusal finalizes exactly one failed 503 live request", async () => {
    saveConfig(liveMetricsConfig());
    const server = startMetricsServer({
      liveSidebandWebSocketFactory: () => { throw new Error("capacity refusal reached upstream dial"); },
    });
    const leases: Array<{ release(): void }> = [];
    const finalized = nextFinalRequestLog(entry => entry.status === 503);
    const rows: RequestLogEntry[] = [];
    const disposeRows = observeRequestLogsForTests(entry => { if (entry.model === "gpt-live") rows.push(entry); });
    try {
      for (let index = 0; index < MAX_ACTIVE_SESSION_LANES; index += 1) {
        const lease = tryAdmitTurn(`metrics-capacity-${index}`);
        if (!lease) throw new Error(`failed to reserve capacity lane ${index}`);
        leases.push(lease);
      }
      const response = await fetch(new URL("/v1/realtime?model=fixture%2Fmetrics-model", server.url), {
        headers: { ...upgradeRequestHeaders(), "session-id": "metrics-capacity-overflow" },
      });
      expect(response.status).toBe(503);
      await response.text();
      const observedRow = await awaitObservation(finalized.promise);
      expect(observedRow).not.toBe(OBSERVATION_TIMEOUT);
      if (observedRow === OBSERVATION_TIMEOUT) throw new Error("capacity refusal was not finalized");
      expect(observedRow.status).toBe(503);
      expect(observedRow.errorCode).toBe("server_busy");
      expect(rows.map(entry => entry.status)).toEqual([503]);
      const metrics = await scrapeServer(server);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="failed"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_request_failures_total{protocol="live",cause="local-refusal"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_request_failures_total{protocol="live",cause="upstream-declined"}')).toBe(0);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="aborted"}')).toBe(0);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="incomplete"}')).toBe(0);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="completed"}')).toBe(0);
    } finally {
      for (const lease of leases.reverse()) lease.release();
      disposeRows();
      finalized.dispose();
      await stopMetricsServer(server);
    }
  });

  test("acquisition resolver exception finalizes one 500 row before rethrow", async () => {
    saveConfig(liveMetricsConfig());
    const fixtureError = new Error("metrics acquisition resolver failure");
    const resolver = spyOn(audioUpstream, "resolveAudioUpstream").mockImplementation(async () => { throw fixtureError; });
    try {
      const observedErrors: unknown[] = [];
      const unexpectedErrors: unknown[] = [];
      const server = startMetricsServerWithExpectedError(fixtureError, observedErrors, unexpectedErrors);
      try {
        const finalized = nextFinalRequestLog(entry => entry.status === 500);
        const rows: RequestLogEntry[] = [];
        const disposeRows = observeRequestLogsForTests(entry => { if (entry.model === "gpt-live") rows.push(entry); });
        try {
          const response = await fetch(new URL("/v1/realtime?model=fixture%2Fmetrics-model", server.url), {
            headers: { ...upgradeRequestHeaders(), "x-opencodex-api-key": DATA_TOKEN },
          });
          expect(response.status).toBe(500);
          await response.text();
          const observedRow = await awaitObservation(finalized.promise);
          expect(observedRow).not.toBe(OBSERVATION_TIMEOUT);
          if (observedRow === OBSERVATION_TIMEOUT) throw new Error("resolver exception was not finalized");
          expect(observedRow.status).toBe(500);
          expect(rows.map(entry => entry.status)).toEqual([500]);
          expect(observedErrors).toEqual([fixtureError]);
          expect(unexpectedErrors).toEqual([]);
          const metrics = await scrapeServer(server);
          expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="failed"}')).toBe(1);
          expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="aborted"}')).toBe(0);
          expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="incomplete"}')).toBe(0);
          expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="completed"}')).toBe(0);
        } finally {
          disposeRows();
          finalized.dispose();
        }
      } finally {
        await stopMetricsServer(server);
      }
    } finally {
      resolver.mockRestore();
    }
  });

  test.each([
    ["upgrade-throw", 502],
    ["upgrade-false", 426],
  ] as const)("%s finalizes exactly one failed live request", async (control, expectedStatus) => {
    const upstream = startLiveMetricsUpstream();
    try {
      saveConfig(liveMetricsConfig());
      const upstreamUrl = new URL("/upstream", upstream.url);
      upstreamUrl.protocol = "ws:";
      let factoryCalls = 0;
      const server = startMetricsServerWithLiveRequestControl(control, {
        liveSidebandWebSocketFactory: () => {
          factoryCalls += 1;
          return new WebSocket(upstreamUrl);
        },
      });
      const finalized = nextFinalRequestLog(entry => entry.status === expectedStatus);
      const rows: RequestLogEntry[] = [];
      const disposeRows = observeRequestLogsForTests(entry => { if (entry.model === "gpt-live") rows.push(entry); });
      try {
        const response = await fetch(new URL("/v1/realtime?model=fixture%2Fmetrics-model", server.url), {
          headers: upgradeRequestHeaders(),
        });
        expect(response.status).toBe(expectedStatus);
        await response.text();
        const observedRow = await awaitObservation(finalized.promise);
        expect(observedRow).not.toBe(OBSERVATION_TIMEOUT);
        if (observedRow === OBSERVATION_TIMEOUT) throw new Error(`${expectedStatus} upgrade refusal was not finalized`);
        expect(observedRow.status).toBe(expectedStatus);
        expect(rows.map(entry => entry.status)).toEqual([expectedStatus]);
        expect(factoryCalls).toBe(1);
        const metrics = await scrapeServer(server);
        expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="failed"}')).toBe(1);
        expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="completed"}')).toBe(0);
        expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="aborted"}')).toBe(0);
        expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="live",result="incomplete"}')).toBe(0);
      } finally {
        disposeRows();
        finalized.dispose();
        await stopMetricsServer(server);
      }
    } finally {
      await upstream.stop(true);
    }
  });

  test("buffered HTTP 200 response.failed is classified as failed", async () => {
    installUpstream(originalFetch, () => Response.json({
      type: "response.failed",
      response: {
        id: "resp_failed_metrics",
        status: "failed",
        error: { type: "server_error", code: "upstream_error", message: "bounded failure" },
        output: [],
      },
    }));
    saveConfig(runtimeConfig("openai-responses"));
    const server = startMetricsServer();
    try {
      const response = await sendResponsesRequest(server);
      expect(response.status).toBe(200);
      await response.text();
      const metrics = await scrapeServer(server);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="failed"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="completed"}')).toBe(0);
    } finally {
      await stopMetricsServer(server);
    }
  });

  test("buffered HTTP 200 response.incomplete is classified as incomplete", async () => {
    installUpstream(originalFetch, () => Response.json({
      type: "response.incomplete",
      response: {
        id: "resp_incomplete_metrics",
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [],
      },
    }));
    saveConfig(runtimeConfig("openai-responses"));
    const server = startMetricsServer();
    try {
      const response = await sendResponsesRequest(server);
      expect(response.status).toBe(200);
      await response.text();
      const metrics = await scrapeServer(server);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="incomplete"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="completed"}')).toBe(0);
    } finally {
      await stopMetricsServer(server);
    }
  });

  test("buffered read errors stay failed even after terminal-looking partial bytes", async () => {
    const bytes = new TextEncoder().encode(completedResponseJson("partial"));
    const fixtureError = new Error("fixture read failure");
    const observedErrors: unknown[] = [];
    const unexpectedErrors: unknown[] = [];
    installUpstream(originalFetch, () => {
      let delivered = false;
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!delivered) {
            delivered = true;
            controller.enqueue(bytes);
            return;
          }
          controller.error(fixtureError);
        },
      }), { headers: { "content-type": "application/json" } });
    });
    saveConfig(runtimeConfig("openai-responses"));
    const server = startMetricsServerWithExpectedError(fixtureError, observedErrors, unexpectedErrors);
    const finalized = nextFinalRequestLog(entry => entry.status === 502 && entry.inboundProtocol === "responses");
    try {
      const response = await sendResponsesRequest(server);
      expect(response.status).toBe(500);
      await response.text();
      expect(observedErrors).toEqual([fixtureError]);
      expect(unexpectedErrors).toEqual([]);
      const observedRow = await awaitObservation(finalized.promise);
      expect(observedRow).not.toBe(OBSERVATION_TIMEOUT);
      if (observedRow === OBSERVATION_TIMEOUT) throw new Error("read-error finalization was not observed");
      const row = observedRow;
      expect(row).toMatchObject({ status: 502, closeReason: "non_stream" });
      expect(row.firstOutputMs).toBeUndefined();
      const metrics = await scrapeServer(server);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="failed"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="completed"}')).toBe(0);
      expect(sampleValue(metrics, 'opencodex_physical_sends_total{protocol="responses"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_ttft_missing_total{protocol="responses",result="failed"}')).toBe(1);
    } finally {
      finalized.dispose();
      await stopMetricsServer(server);
    }
  });

  test("a client abort during buffered JSON read is counted as aborted before rethrow", async () => {
    let signalReadStarted: (() => void) | undefined;
    let signalAbortObserved: (() => void) | undefined;
    const readStarted = new Promise<void>(resolve => { signalReadStarted = resolve; });
    const abortObserved = new Promise<void>(resolve => { signalAbortObserved = resolve; });
    installUpstream(originalFetch, (_send, request) => {
      const signal = request.signal;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const abort = () => {
            signalAbortObserved?.();
            try { controller.error(signal.reason); } catch { /* stream already settled */ }
          };
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        },
        pull() {
          signalReadStarted?.();
          return new Promise<void>(() => {});
        },
      }), { headers: { "content-type": "application/json" } });
    });
    saveConfig(runtimeConfig("openai-responses"));
    const server = startMetricsServer();
    const clientAbort = new AbortController();
    const finalized = nextFinalRequestLog(entry => entry.status === 499 && entry.closeReason === "client_cancel");
    try {
      const request = sendResponsesRequest(server, false, clientAbort.signal);
      const requestOutcome = request.catch(error => error);
      await awaitBounded(readStarted, "upstream buffer read did not start");
      clientAbort.abort(new DOMException("client cancelled metrics request", "AbortError"));
      await awaitBounded(abortObserved, "outgoing upstream signal did not observe client abort");
      const outcome = await awaitBounded(requestOutcome, "client abort request did not settle");
      expect(outcome).toBeInstanceOf(Error);
      const observedRow = await awaitObservation(finalized.promise);
      expect(observedRow).not.toBe(OBSERVATION_TIMEOUT);
      if (observedRow === OBSERVATION_TIMEOUT) throw new Error("buffered-abort finalization was not observed");
      const row = observedRow;
      expect(row).toMatchObject({ status: 499, closeReason: "client_cancel" });
      expect(row.firstOutputMs).toBeUndefined();
      const metrics = await scrapeServer(server);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="aborted"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="failed"}')).toBe(0);
      expect(sampleValue(metrics, 'opencodex_physical_sends_total{protocol="responses"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_ttft_missing_total{protocol="responses",result="aborted"}')).toBe(1);
    } finally {
      finalized.dispose();
      await stopMetricsServer(server);
    }
  });

  test("terminal-free SSE EOF and downstream cancellation remain incomplete and aborted", async () => {
    const encoder = new TextEncoder();
    installUpstream(originalFetch, (send, request) => {
      if (send === 1) {
        return new Response(responseSse(), { headers: { "content-type": "text/event-stream" } });
      }
      const signal = request.signal;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const abort = () => {
            try { controller.error(signal.reason); } catch { /* stream already settled */ }
          };
          if (signal.aborted) {
            abort();
            return;
          }
          signal.addEventListener("abort", abort, { once: true });
          controller.enqueue(encoder.encode(responseSse()));
        },
      }), { headers: { "content-type": "text/event-stream" } });
    });
    saveConfig(runtimeConfig("openai-responses"));
    const server = startMetricsServer();
    try {
      const incomplete = await sendResponsesRequest(server, true);
      await incomplete.text();
      const finalized = nextFinalRequestLog(entry => entry.status === 499 && entry.closeReason === "client_cancel");
      const clientAbort = new AbortController();
      const cancelled = await sendResponsesRequest(server, true, clientAbort.signal);
      const reader = cancelled.body?.getReader();
      try {
        expect(reader).toBeDefined();
        expect((await reader!.read()).done).toBe(false);
        clientAbort.abort(new DOMException("client cancelled streaming metrics request", "AbortError"));
        const observedRow = await awaitObservation(finalized.promise);
        expect(observedRow).not.toBe(OBSERVATION_TIMEOUT);
        if (observedRow === OBSERVATION_TIMEOUT) throw new Error("stream-cancel finalization was not observed");
        const row = observedRow;
        expect(row).toMatchObject({ status: 499, closeReason: "client_cancel" });
        expect(row.firstOutputMs).toBeUndefined();
        const metrics = await scrapeServer(server);
        expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="incomplete"}')).toBe(1);
        expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="responses",result="aborted"}')).toBe(1);
        expect(sampleValue(metrics, 'opencodex_ttft_missing_total{protocol="responses",result="incomplete"}')).toBe(1);
        expect(sampleValue(metrics, 'opencodex_ttft_missing_total{protocol="responses",result="aborted"}')).toBe(1);
      } finally {
        await reader?.cancel().catch(() => {});
        finalized.dispose();
      }
    } finally {
      await stopMetricsServer(server);
    }
  });

  test("real buffered and streaming flows distinguish missing TTFT from zero", async () => {
    let send = 0;
    installUpstream(originalFetch, () => {
      send += 1;
      return send === 1
        ? new Response(completedResponseJson(), { headers: { "content-type": "application/json" } })
        : new Response(responseSse({ terminal: "completed", output: "instant" }), {
          headers: { "content-type": "text/event-stream" },
        });
    });
    saveConfig(runtimeConfig("openai-responses"));
    const server = startMetricsServer();
    const realNow = Date.now;
    try {
      const buffered = await sendResponsesRequest(server);
      await buffered.text();
      Date.now = () => 1_900_000_000_000;
      const streamed = await sendResponsesRequest(server, true);
      await streamed.text();
      Date.now = realNow;
      const metrics = await scrapeServer(server);
      expect(sampleValue(metrics, 'opencodex_ttft_missing_total{protocol="responses",result="completed"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_ttft_seconds_count{protocol="responses",result="completed"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_ttft_seconds_bucket{protocol="responses",result="completed",le="0.05"}')).toBe(1);
    } finally {
      Date.now = realNow;
      await stopMetricsServer(server);
    }
  });

  test.each([false, true])("translated Messages separate upstream prelude from useful output (reset guard: %s)", async guarded => {
    installUpstream(originalFetch, async () => {
      await Bun.sleep(30);
      const encoder = new TextEncoder();
      return new Response(new ReadableStream<Uint8Array>({ async start(controller) {
        await Bun.sleep(30);
        controller.enqueue(encoder.encode(responseSse()));
        await Bun.sleep(30);
        controller.enqueue(encoder.encode('data: {"type":"response.reasoning_summary_text.delta","delta":"thinking"}\n\n'));
        await Bun.sleep(30);
        const answer = responseSse({ terminal: "completed", output: "visible answer" }).split("\n\n").slice(1).join("\n\n");
        controller.enqueue(encoder.encode(guarded ? answer : answer.replace('"type":"response.output_text.delta",', "")));
        controller.close();
      } }), { headers: { "content-type": "text/event-stream" } });
    });
    const config = runtimeConfig("openai-responses");
    if (guarded) config.providers.fixture.retryOnReset = { enabled: true, replacements: 1 };
    saveConfig(config);
    const server = startMetricsServer();
    const finalized = nextFinalRequestLog(entry => entry.inboundProtocol === "messages");
    try {
      const response = await fetch(new URL("/v1/messages", server.url), {
        method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "fixture/metrics-model", max_tokens: 100, messages: [{ role: "user", content: "hello" }], stream: true }),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('"text":"visible answer"');
      const row = await awaitBounded(finalized.promise, "translated Messages row did not finalize");
      const logs = await fetch(new URL("/api/logs", server.url), { headers: { "x-opencodex-api-key": ADMIN_TOKEN } });
      const { logs: rows } = await logs.json() as { logs: Array<{ requestId: string; translatedMessagesTiming: { wire: string; physicalSendMs: number; upstreamHeadersMs: number; firstUpstreamEventMs: number; firstUpstreamContentMs?: number; firstVisibleOutputMs: number } }> };
      const timing = rows.find(entry => entry.requestId === row.requestId)?.translatedMessagesTiming;
      if (!timing || row.firstOutputMs === undefined) throw new Error("translated Messages timings are absent");
      expect([response.headers.get("x-opencodex-request-id"), timing.wire]).toEqual([row.requestId, "http"]);
      expect(timing.upstreamHeadersMs).toBeGreaterThan(timing.physicalSendMs);
      expect(timing.firstUpstreamEventMs).toBeGreaterThan(timing.upstreamHeadersMs);
      expect(row.firstOutputMs).toBeGreaterThan(timing.firstUpstreamEventMs);
      expect(timing.firstVisibleOutputMs).toBeGreaterThan(row.firstOutputMs);
      expect(timing.firstUpstreamContentMs).toBeGreaterThan(row.firstOutputMs);
    } finally { finalized.dispose(); await stopMetricsServer(server); }
  });

  test("disabled live server exposes no metrics owner and returns authenticated 404", async () => {
    saveConfig(runtimeConfig("openai-responses", false));
    const server = startMetricsServer();
    try {
      const response = await fetch(new URL("/api/metrics", server.url), {
        headers: { "x-opencodex-api-key": ADMIN_TOKEN },
      });
      expect(response.status).toBe(404);
      expect((await response.json() as { error: { code: string } }).error.code).toBe("not_found");
    } finally {
      await stopMetricsServer(server);
    }
  });

  test("strict and hybrid /v1/messages/count_tokens increment messages metrics matching usage.jsonl", async () => {
    installUpstream(originalFetch, () => Response.json({ input_tokens: 42 }));
    saveConfig({
      port: 0,
      codexAutoStart: false,
      metricsExport: { enabled: true },
      defaultProvider: "anth",
      providers: {
        anth: {
          adapter: "anthropic",
          baseUrl: `https://${METRICS_UPSTREAM}/v1`,
          apiKey: "sk-ant-metrics-fixture",
          authMode: "key",
          models: ["claude-sonnet-4-5"],
        },
      },
      protocols: { rollout: { managedMessagesNative: true } },
    } as OcxConfig);
    const server = startMetricsServer();
    try {
      for (const path of ["/strict/v1/messages/count_tokens", "/hybrid/v1/messages/count_tokens"]) {
        const res = await fetch(new URL(path, server.url), {
          method: "POST",
          headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
          body: JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hello" }] }),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ input_tokens: 42 });
      }
      await flushUsageLedgerAppends();
      expect(readUsageEntries().filter(entry => entry.status === 200)).toHaveLength(2);
      const metrics = await scrapeServer(server);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="messages",result="completed"}')).toBe(2);
    } finally {
      await stopMetricsServer(server);
    }
  });

  test("active-turn capacity refusal on /v1/messages/count_tokens records messages failure metric", async () => {
    saveConfig(runtimeConfig("openai-responses"));
    const server = startMetricsServer();
    const leases: Array<{ release(): void }> = [];
    try {
      for (let index = 0; index < MAX_ACTIVE_SESSION_LANES; index += 1) {
        const lease = tryAdmitTurn(`metrics-count-capacity-${index}`);
        if (!lease) throw new Error(`failed to reserve capacity lane ${index}`);
        leases.push(lease);
      }
      const response = await fetch(new URL("/v1/messages/count_tokens", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "session-id": "metrics-count-capacity-overflow" },
        body: JSON.stringify({ model: "fixture/metrics-model", messages: [{ role: "user", content: "hello" }] }),
      });
      expect(response.status).toBe(503);
      await response.text();
      const metrics = await scrapeServer(server);
      expect(sampleValue(metrics, 'opencodex_logical_requests_total{protocol="messages",result="failed"}')).toBe(1);
      expect(sampleValue(metrics, 'opencodex_request_failures_total{protocol="messages",cause="local-refusal"}')).toBe(1);
    } finally {
      for (const lease of leases.reverse()) lease.release();
      await stopMetricsServer(server);
    }
  });
});

describe("metricsExport config admission", () => {
  test("absence and false stay disabled while true enables the process-lifetime owner", () => {
    expect(metricsExportEnabled(config())).toBe(false);
    expect(metricsExportEnabled(config({ metricsExport: { enabled: false } }))).toBe(false);
    expect(metricsExportEnabled(config({ metricsExport: { enabled: true } }))).toBe(true);
  });

  test("live writes reject malformed and unknown fields before the degrading schema", () => {
    const base = getDefaultConfig();
    expect(validateConfigCandidate({ ...base, metricsExport: { enabled: "yes" } })).toMatchObject({
      ok: false,
      error: "schema_invalid: metricsExport.enabled: must be a boolean",
    });
    expect(validateConfigCandidate({ ...base, metricsExport: { enabled: true, label: "private" } })).toMatchObject({
      ok: false,
      error: "schema_invalid: metricsExport: contains an unsupported field",
    });
  });

  test("malformed persisted values degrade only metrics export to disabled", () => {
    const base = getDefaultConfig();
    for (const metricsExport of [{ enabled: "yes" }, { enabled: true, label: "private" }]) {
      const diagnostics = configDiagnosticsFromRaw(JSON.stringify({ ...base, metricsExport }));
      expect(diagnostics.config.metricsExport).toBeUndefined();
      expect(diagnostics.config.providers).toEqual(base.providers);
    }
  });
});
