import { afterEach, describe, expect, test } from "bun:test";
import {
  buildServerSpan,
  createOtlpTraceExporter,
  createOtlpTraceExporterFromEnv,
  currentTraceparent,
  formatTraceparent,
  injectTraceHeaders,
  nowUnixNano,
  parseTraceparent,
  registerOtlpTraceExporterHooks,
  resolveOtlpTracesConfig,
  runWithTraceContext,
  startServerTraceContext,
} from "../../src/lib/otel-traces";
import {
  resetOptionalShutdownHooksForTests,
  runOptionalAsyncFlushHooks,
  runOptionalShutdownHooks,
} from "../../src/lib/optional-shutdown-hooks";
import { configuredOutboundFetch } from "../../src/lib/proxy-env";
import { createServeOptions } from "../../src/server/index/serve-options";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { createReadinessGate } from "../../src/server/readiness";
import { LiveCallBindings } from "../../src/server/live-call-bindings";
import { createManagementSessionControl } from "../../src/server/management-auth";
import type { ManagementAuthState } from "../../src/server/management-auth";
import type { Server } from "bun";
import type { WsData } from "../../src/server/ws-bridge";

const VALID_TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
const VALID_SPAN_ID = "b7ad6b7169203331";
const VALID_TRACEPARENT = `00-${VALID_TRACE_ID}-${VALID_SPAN_ID}-01`;

interface CapturedOtlpRequest {
  readonly path: string;
  readonly contentType: string | null;
  readonly authorization: string | null;
  readonly body: {
    resourceSpans: Array<{
      resource: { attributes: Array<{ key: string; value: { stringValue?: string; intValue?: string } }> };
      scopeSpans: Array<{
        scope: { name: string };
        spans: Array<{
          traceId: string;
          spanId: string;
          parentSpanId?: string;
          traceState?: string;
          flags: number;
          name: string;
          kind: number;
          startTimeUnixNano: string;
          endTimeUnixNano: string;
          attributes: Array<{ key: string; value: { stringValue?: string; intValue?: string } }>;
          status: { code: number };
        }>;
      }>;
    }>;
  };
}

function makeServerAuth(): ManagementAuthState {
  return {
    available: false,
    reason: "disabled in test",
  };
}

function makeMinimalServeOptions() {
  const config = getDefaultConfig();
  const managementAuth = makeServerAuth();
  return createServeOptions({
    server: { port: 10100 } as Server<WsData>,
    boundPort: 10100,
    remoteWorkspaceStopping: false,
    drainingResponse: () => new Response("draining", { status: 503 }),
    ingressForServer: () => "public",
    loopbackRouteAllowed: () => false,
    managementIngressRouteAllowed: () => false,
    linkRouteAllowed: () => false,
    onAuthenticatedCatalog: () => {},
    linkPolicy: () => config,
    packageTreeChangedResponse: () => new Response("changed", { status: 503 }),
    serverBusyResponse: () => new Response("busy", { status: 503 }),
    runAdmittedHttpTurn: async (_req, _policy, work) => work({} as never),
    config,
    inboundBodyLimitBytes: 1024 * 1024,
    listenPort: 10100,
    liveCallBindings: new LiveCallBindings(),
    loadRemoteWorkspaceRuntime: async () => { throw new Error("unused"); },
    localAttestationSecret: "test-secret",
    loopbackPolicy: () => config,
    managementApiDeps: {},
    managementAuth,
    managementSessionControl: createManagementSessionControl(managementAuth),
    packageTreeIntegrity: {
      status: () => ({ ok: true }),
      dispose: () => {},
    } as never,
    readinessGate: createReadinessGate(),
    deps: {},
  });
}

function savedOtlpEnv() {
  return {
    traces: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
    base: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    tracesHeaders: process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS,
    headers: process.env.OTEL_EXPORTER_OTLP_HEADERS,
    serviceName: process.env.OTEL_SERVICE_NAME,
    propagationHosts: process.env.OTEL_EXPORTER_OTLP_PROPAGATION_HOSTS,
  };
}

function restoreOtlpEnv(saved: ReturnType<typeof savedOtlpEnv>) {
  const assign = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  assign("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", saved.traces);
  assign("OTEL_EXPORTER_OTLP_ENDPOINT", saved.base);
  assign("OTEL_EXPORTER_OTLP_TRACES_HEADERS", saved.tracesHeaders);
  assign("OTEL_EXPORTER_OTLP_HEADERS", saved.headers);
  assign("OTEL_SERVICE_NAME", saved.serviceName);
  assign("OTEL_EXPORTER_OTLP_PROPAGATION_HOSTS", saved.propagationHosts);
}

describe("otel-traces configuration", () => {
  test("stays disabled when no endpoint is set or endpoint is invalid", () => {
    expect(resolveOtlpTracesConfig({})).toBeNull();
    expect(resolveOtlpTracesConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "   " })).toBeNull();
    expect(resolveOtlpTracesConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "ftp://collector.example:4318" })).toBeNull();
    expect(resolveOtlpTracesConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "not-a-url" })).toBeNull();
    expect(resolveOtlpTracesConfig({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "not-a-url",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
    })).toBeNull();
    expect(createOtlpTraceExporterFromEnv({ env: {} })).toBeNull();
  });

  test("resolves standard endpoints, headers, and default service name", () => {
    expect(resolveOtlpTracesConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318?foo=1#frag",
      OTEL_EXPORTER_OTLP_HEADERS: "X-Tenant=alpha%20team, x-tenant=beta, content-type=text/plain, bad-ctl=a%0Db, bad-del=a%7Fb, bad-uni=%E2%9C%93, =skip",
      OTEL_EXPORTER_OTLP_PROPAGATION_HOSTS: " Localhost, .internal.example.test., *, invalid/host, localhost ",
    }, "2.100.0")).toEqual({
      endpoint: "http://127.0.0.1:4318/v1/traces",
      headers: { "x-tenant": "beta" },
      serviceName: "opencodex",
      serviceVersion: "2.100.0",
      propagationHosts: ["localhost", ".internal.example.test"],
    });

    expect(resolveOtlpTracesConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318/otlp/",
    })?.endpoint).toBe("http://127.0.0.1:4318/otlp/v1/traces");

    expect(resolveOtlpTracesConfig({
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4318/custom",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
      OTEL_EXPORTER_OTLP_HEADERS: "x-base=1",
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: "x-traces=2",
      OTEL_SERVICE_NAME: "custom-proxy",
    })).toEqual({
      endpoint: "http://127.0.0.1:4318/custom",
      headers: { "x-traces": "2" },
      serviceName: "custom-proxy",
      propagationHosts: [],
    });
  });
});

describe("W3C traceparent parsing and propagation", () => {
  test("extracts valid incoming traceparent and rejects invalid forms", () => {
    expect(parseTraceparent(` ${VALID_TRACEPARENT}\t`)).toEqual({
      traceId: VALID_TRACE_ID,
      parentSpanId: VALID_SPAN_ID,
      traceFlags: 1,
    });
    expect(parseTraceparent(`01-${VALID_TRACE_ID}-${VALID_SPAN_ID}-00-extra`)).toEqual({
      traceId: VALID_TRACE_ID,
      parentSpanId: VALID_SPAN_ID,
      traceFlags: 0,
    });
    expect(parseTraceparent(`01-${VALID_TRACE_ID}-${VALID_SPAN_ID}-00-`)).toBeNull();
    expect(parseTraceparent(`00-${"0".repeat(32)}-${VALID_SPAN_ID}-01`)).toBeNull();
    expect(parseTraceparent(`00-${VALID_TRACE_ID}-${"0".repeat(16)}-01`)).toBeNull();
    expect(parseTraceparent(`ff-${VALID_TRACE_ID}-${VALID_SPAN_ID}-01`)).toBeNull();
    expect(parseTraceparent(`00-${VALID_TRACE_ID.toUpperCase()}-${VALID_SPAN_ID}-01`)).toBeNull();
    expect(parseTraceparent(`${VALID_TRACEPARENT}-extra`)).toBeNull();
    expect(parseTraceparent(null)).toBeNull();
  });

  test("gates outbound traceparent on allowlist, drops tracestate outbound, and validates tracestate grammar", () => {
    const context = startServerTraceContext(
      VALID_TRACEPARENT,
      "vendor=val, tenant@sys=abc",
      ["gateway.internal.test", ".mesh.example.test"],
    );
    expect(context.traceId).toBe(VALID_TRACE_ID);
    expect(context.parentSpanId).toBe(VALID_SPAN_ID);
    expect(context.spanId).not.toBe(VALID_SPAN_ID);
    expect(context.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(context.sampled).toBe(true);
    expect(context.tracestate).toBe("vendor=val,tenant@sys=abc");

    expect(startServerTraceContext(VALID_TRACEPARENT, "BADKEY=val").tracestate).toBeUndefined();
    expect(startServerTraceContext(VALID_TRACEPARENT, "vendor=val, vendor=dup").tracestate).toBeUndefined();
    expect(startServerTraceContext(VALID_TRACEPARENT, "vendor=").tracestate).toBeUndefined();
    expect(startServerTraceContext(VALID_TRACEPARENT, "vendor=a\tb").tracestate).toBeUndefined();
    expect(startServerTraceContext(VALID_TRACEPARENT, "vendor=trailing ").tracestate).toBe("vendor=trailing");
    expect(startServerTraceContext(VALID_TRACEPARENT, "vendor=a=b").tracestate).toBeUndefined();

    const unsampled = startServerTraceContext(`00-${VALID_TRACE_ID}-${VALID_SPAN_ID}-00`, "vendor=val");
    expect(unsampled.sampled).toBe(false);
    expect(unsampled.traceFlags).toBe(0);

    expect(injectTraceHeaders("http://gateway.internal.test/v1/responses", { headers: { accept: "application/json" } }))
      .toEqual({ headers: { accept: "application/json" } });

    runWithTraceContext(context, () => {
      const expected = formatTraceparent(context);
      expect(currentTraceparent()).toBe(expected);

      // External SaaS host not in allowlist receives neither traceparent nor tracestate.
      const external = injectTraceHeaders("https://api.external.test/v1/responses", { headers: { accept: "application/json" } });
      const externalHeaders = new Headers(external?.headers);
      expect(externalHeaders.get("traceparent")).toBeNull();
      expect(externalHeaders.get("tracestate")).toBeNull();

      // Suffix collision must not match `.mesh.example.test`.
      const suffixSpoof = injectTraceHeaders("https://notmesh.example.test/v1/responses", { headers: { accept: "application/json" } });
      expect(new Headers(suffixSpoof?.headers).get("traceparent")).toBeNull();

      // Allowlisted exact host and subdomain receive traceparent only (never tracestate).
      const injected = injectTraceHeaders("http://gateway.internal.test/v1/responses", { headers: { accept: "application/json" } });
      const injectedHeaders = new Headers(injected?.headers);
      expect(injectedHeaders.get("traceparent")).toBe(expected);
      expect(injectedHeaders.get("tracestate")).toBeNull();

      const subdomain = injectTraceHeaders("http://node.mesh.example.test/v1/responses", { headers: { accept: "application/json" } });
      expect(new Headers(subdomain?.headers).get("traceparent")).toBe(expected);

      const preserved = injectTraceHeaders("http://gateway.internal.test/v1/responses", {
        headers: { traceparent: VALID_TRACEPARENT },
      });
      expect(new Headers(preserved?.headers).get("traceparent")).toBe(VALID_TRACEPARENT);
    });

    // Default empty allowlist propagates nowhere.
    const defaultContext = startServerTraceContext(VALID_TRACEPARENT, "vendor=val");
    runWithTraceContext(defaultContext, () => {
      const blocked = injectTraceHeaders("http://127.0.0.1:4318/v1/responses", { headers: { accept: "application/json" } });
      expect(new Headers(blocked?.headers).get("traceparent")).toBeNull();
      expect(new Headers(blocked?.headers).get("tracestate")).toBeNull();
    });
  });
});

describe("OTLP trace exporter behavior", () => {
  afterEach(() => {
    resetOptionalShutdownHooksForTests();
  });

  test("emits valid OTLP/HTTP JSON payload and respects flush/shutdown hooks", async () => {
    const received: CapturedOtlpRequest[] = [];
    const exporter = createOtlpTraceExporter({
      config: {
        endpoint: "http://127.0.0.1:4318/v1/traces",
        headers: { authorization: "secret-header" },
        serviceName: "opencodex",
        serviceVersion: "2.100.0",
        propagationHosts: [],
      },
      flushIntervalMs: 0,
      fetchImpl: async (url, init) => {
        const headers = new Headers(init.headers);
        received.push({
          path: new URL(url).pathname,
          contentType: headers.get("content-type"),
          authorization: headers.get("authorization"),
          body: JSON.parse(String(init.body)) as CapturedOtlpRequest["body"],
        });
        return new Response(null, { status: 200 });
      },
    });
    registerOtlpTraceExporterHooks(exporter, "otel-traces-test");

    const traceContext = startServerTraceContext(VALID_TRACEPARENT);
    const startNs = nowUnixNano();
    const span = buildServerSpan({
      traceContext,
      method: "POST",
      route: "/v1/responses",
      status: 200,
      startTimeUnixNano: startNs,
      endTimeUnixNano: (BigInt(startNs) + 5_000_000n).toString(),
    });
    expect(exporter.enqueue(span)).toBe(true);

    await runOptionalAsyncFlushHooks(2_000);
    runOptionalShutdownHooks();

    expect(received).toHaveLength(1);
    const req = received[0]!;
    expect(req.path).toBe("/v1/traces");
    expect(req.contentType).toBe("application/json");
    expect(req.authorization).toBe("secret-header");
    expect(req.body.resourceSpans[0]?.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "opencodex" } },
      { key: "service.version", value: { stringValue: "2.100.0" } },
    ]);
    const emitted = req.body.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
    expect(emitted.traceId).toBe(VALID_TRACE_ID);
    expect(emitted.parentSpanId).toBe(VALID_SPAN_ID);
    expect(emitted.spanId).toBe(traceContext.spanId);
    expect(emitted.kind).toBe(2);
    expect(emitted.name).toBe("POST /v1/responses");
    expect(emitted.status).toEqual({ code: 0 });
    expect(emitted.attributes).toEqual([
      { key: "http.request.method", value: { stringValue: "POST" } },
      { key: "http.route", value: { stringValue: "/v1/responses" } },
      { key: "http.response.status_code", value: { intValue: "200" } },
    ]);
    expect(exporter.stats()).toEqual({
      queued: 0,
      inFlight: 0,
      exportedSpans: 1,
      droppedSpans: 0,
      exportErrors: 0,
    });
    const unknownMethodSpan = buildServerSpan({
      traceContext,
      method: "CUSTOMVERB",
      route: "/v1/responses",
      status: 405,
      startTimeUnixNano: startNs,
      endTimeUnixNano: (BigInt(startNs) + 1_000_000n).toString(),
    });
    expect(unknownMethodSpan.name).toBe("_OTHER /v1/responses");
    expect(unknownMethodSpan.attributes[0]).toEqual({
      key: "http.request.method",
      value: { stringValue: "_OTHER" },
    });

    expect(exporter.enqueue(span)).toBe(false);
  });

  test("exporter self-POST exits AsyncLocalStorage even when routed through configuredOutboundFetch", async () => {
    let seenTraceparent: string | null = "unset";
    let seenTracestate: string | null = "unset";
    const collector = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seenTraceparent = req.headers.get("traceparent");
        seenTracestate = req.headers.get("tracestate");
        return new Response(null, { status: 200 });
      },
    });
    try {
      const exporter = createOtlpTraceExporter({
        config: {
          endpoint: `http://127.0.0.1:${collector.port}/v1/traces`,
          headers: {},
          serviceName: "opencodex",
          propagationHosts: ["127.0.0.1"],
        },
        maxBatchSize: 1,
        flushIntervalMs: 0,
        fetchImpl: (input, init) => configuredOutboundFetch(input, init),
      });
      const context = startServerTraceContext(VALID_TRACEPARENT, "vendor=val", ["127.0.0.1"]);
      runWithTraceContext(context, () => {
        exporter.enqueue(buildServerSpan({
          traceContext: context,
          method: "POST",
          route: "/v1/responses",
          status: 200,
          startTimeUnixNano: nowUnixNano(),
          endTimeUnixNano: nowUnixNano(),
        }));
      });
      await exporter.flush();
      exporter.stop();
      expect(seenTraceparent).toBeNull();
      expect(seenTracestate).toBeNull();
      expect(exporter.stats().exportedSpans).toBe(1);
    } finally {
      await collector.stop(true);
    }
  });

  test("drops silently on queue overflow, HTTP 500, and network error", async () => {
    let mode: "hold" | "error500" | "reject" = "hold";
    let releaseHeld: (() => void) | undefined;
    const exporter = createOtlpTraceExporter({
      config: {
        endpoint: "http://127.0.0.1:4318/v1/traces",
        headers: {},
        serviceName: "opencodex",
        propagationHosts: [],
      },
      maxQueueSize: 2,
      maxBatchSize: 2,
      maxInFlight: 1,
      flushIntervalMs: 0,
      fetchImpl: async () => {
        if (mode === "hold") {
          await new Promise<void>(resolve => { releaseHeld = resolve; });
          return new Response("err", { status: 500 });
        }
        if (mode === "error500") return new Response("boom", { status: 500 });
        throw new Error("collector unreachable");
      },
    });
    const makeSpan = () => buildServerSpan({
      traceContext: startServerTraceContext(VALID_TRACEPARENT),
      method: "POST",
      route: "/v1/responses",
      status: 502,
      startTimeUnixNano: nowUnixNano(),
      endTimeUnixNano: nowUnixNano(),
    });

    // First two fill the batch and launch the single in-flight export.
    expect(exporter.enqueue(makeSpan())).toBe(true);
    expect(exporter.enqueue(makeSpan())).toBe(true);
    // Next two fill the bounded queue while export is in flight.
    expect(exporter.enqueue(makeSpan())).toBe(true);
    expect(exporter.enqueue(makeSpan())).toBe(true);
    // Overflow drops silently.
    expect(exporter.enqueue(makeSpan())).toBe(false);
    expect(exporter.stats().droppedSpans).toBe(1);

    mode = "error500";
    releaseHeld?.();
    await exporter.flush();
    expect(exporter.stats()).toEqual({
      queued: 0,
      inFlight: 0,
      exportedSpans: 0,
      droppedSpans: 5,
      exportErrors: 2,
    });

    mode = "reject";
    expect(exporter.enqueue(makeSpan())).toBe(true);
    await exporter.flush();
    expect(exporter.stats().exportErrors).toBe(3);
    expect(exporter.stats().droppedSpans).toBe(6);
    exporter.stop();
  });
});

describe("serve-options OTLP tracing integration", () => {
  const originalEnv = savedOtlpEnv();

  afterEach(() => {
    restoreOtlpEnv(originalEnv);
    resetOptionalShutdownHooksForTests();
  });

  test("extracts traceparent, skips /healthz, strips query strings, and ignores collector 500", async () => {
    const received: CapturedOtlpRequest[] = [];
    const collector = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        received.push({
          path: new URL(req.url).pathname,
          contentType: req.headers.get("content-type"),
          authorization: req.headers.get("authorization"),
          body: await req.json() as CapturedOtlpRequest["body"],
        });
        return new Response("collector down", { status: 500 });
      },
    });
    try {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${collector.port}`;
      delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
      process.env.OTEL_SERVICE_NAME = "opencodex-test";

      const serveOptions = makeMinimalServeOptions();
      const fakeServer = {
        port: 10100,
        requestIP: () => ({ address: "127.0.0.1", family: "IPv4", port: 50000 }),
      } as unknown as Server<WsData>;

      const healthRes = await serveOptions.fetch(
        new Request("http://127.0.0.1:10100/healthz", { headers: { traceparent: VALID_TRACEPARENT } }),
        fakeServer,
      );
      expect(healthRes.status).toBe(200);

      const apiRes = await serveOptions.fetch(
        new Request("http://127.0.0.1:10100/v1/opencodex/artifacts/secret-artifact-id?token=should-not-leak", {
          headers: { traceparent: VALID_TRACEPARENT },
        }),
        fakeServer,
      );
      expect(apiRes.status).toBe(404);

      await runOptionalAsyncFlushHooks(2_000);
      runOptionalShutdownHooks();

      expect(received).toHaveLength(1);
      const req = received[0]!;
      expect(req.path).toBe("/v1/traces");
      const spans = req.body.resourceSpans[0]!.scopeSpans[0]!.spans;
      expect(spans).toHaveLength(1);
      expect(spans[0]!.traceId).toBe(VALID_TRACE_ID);
      expect(spans[0]!.parentSpanId).toBe(VALID_SPAN_ID);
      expect(spans[0]!.name).toBe("GET /v1/opencodex/artifacts/<redacted>");
      expect(JSON.stringify(req.body)).not.toContain("secret-artifact-id");
      expect(JSON.stringify(req.body)).not.toContain("should-not-leak");
      expect(spans[0]!.attributes).toEqual([
        { key: "http.request.method", value: { stringValue: "GET" } },
        { key: "http.route", value: { stringValue: "/v1/opencodex/artifacts/<redacted>" } },
        { key: "http.response.status_code", value: { intValue: "404" } },
      ]);
    } finally {
      await collector.stop(true);
    }
  });
});
