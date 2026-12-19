import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { bridgeToResponsesSSE } from "../../src/bridge/sse";
import { responsesSseToAnthropicSse } from "../../src/claude/outbound";
import { capturePoolQuotaWriter, saveCodexAccountCredential } from "../../src/codex/account-store";
import {
  clearAccountQuota,
  flushQuotaPersistence,
  getAccountQuotaHistory,
  setAccountQuotaFromParsed,
} from "../../src/codex/quota";
import {
  deleteAccountHealth,
  deleteAllHealthForAccount,
  deleteScopedHealth,
  flushCodexHealthCooldowns,
  reloadCodexHealthCooldownsForTests,
} from "../../src/codex/routing/health-store";
import { resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { atomicWriteFileAsync } from "../../src/config/atomic-write";
import { updateCredentialObservationAsync } from "../../src/local-credentials/generation";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { boundedModelIdentity } from "../../src/lib/model-identity";
import { bindNativeHarnessConfig } from "../../src/lib/native-harness";
import { OutboundCredentialRegistry } from "../../src/lib/outbound-credential-registry";
import { pinnedHttpGet } from "../../src/lib/pinned-http";
import {
  classifyAtomicWriteStore,
  normalizeUpstreamFailureProvider,
  POOL_ACCOUNT_STATES,
  POOL_METRIC_NAMES,
  recordEventLoopTick,
  recordStorageWrite,
  recordUpstreamFailure,
  resetRuntimeTelemetryForTests,
  snapshotRuntimeTelemetryCounters,
} from "../../src/lib/runtime-telemetry-store";
import { captureConfigGeneration, reconcileStateGeneration } from "../../src/lib/state-store-sweeper";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { anthropicAffinityDigest, AnthropicSessionAffinityStore } from "../../src/oauth/anthropic-session-affinity-store";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import { flushAccountQuotaPersistence } from "../../src/providers/account-quota-disk";
import { clearAccountQuotaCache } from "../../src/providers/quota";
import { recordAnthropicAccountQuotaFromHeadersForInstance } from "../../src/providers/quota/account-cache";
import { sweepLegacyVersionedFilterIndexes, usageFilterIndexPath } from "../../src/usage/filter-index";
import {
  claimApiKeyProbeIfExpired,
  clearApiKeyProbeLease,
  getKeyCooldownUntil,
  isKeyInCooldown,
  resetKeyCooldownsForTests,
  setKeyCooldown,
  sweepExpiredApiKeyCooldowns,
} from "../../src/providers/api-key-cooldowns";
import { handleAgyPassthrough } from "../../src/server/agy-passthrough";
import { resetAgyAccountState } from "../../src/server/agy-passthrough-accounts";
import { getWarmModelsPayloadBytes, setWarmModelsPayloadBytes } from "../../src/server/management/shared";
import { tapAnthropicSseForLog } from "../../src/server/messages-shared";
import { recordFirstOutput, type RequestLogContext } from "../../src/server/request-log";
import { createRequestMetricsOwner, REQUEST_METRICS_PROTOCOLS } from "../../src/server/request-metrics";
import { createRuntimeMetricsCollector } from "../../src/server/runtime-metrics-collector";
import type { AdapterEvent, OcxConfig } from "../../src/types";

const ALLOY_METRIC_ALLOWLIST = /^(up|opencodex_(logical_requests|physical_sends|recoveries|request_failures|ttft_missing|upstream_failures|body_admission_rejections|event_loop_stalls|response_spill_events|storage_write_failures)_total|opencodex_(request_duration|ttft|event_loop_delay|storage_write_duration|quota_store_commit|body_wire_receive|body_content_decode|body_json_prepare)_seconds_(bucket|count|sum)|opencodex_metrics_process_start_time_seconds|opencodex_gate_(available|waiting|oldest_wait_seconds)|opencodex_active_(turns|turns_limit|session_lanes|session_lanes_limit)|opencodex_body_admission_(in_use|limit)_bytes|opencodex_body_(identity|parse)_(reserved_bytes|queued_requests|queued_bytes)|opencodex_body_parse_waiting_wire_bytes|opencodex_body_codec_(active|queued)|opencodex_body_(identity_wait|parse_wait|codec_wait|parse_resume)_seconds_(bucket|count|sum)|opencodex_memory_bytes|opencodex_response_state_(entries|bytes)|opencodex_usage_ledger_under_pressure|opencodex_pool_accounts)$/;
const ALLOY_LABEL_ALLOWLIST = new Set([
  "protocol",
  "result",
  "recovery",
  "cause",
  "provider",
  "status_class",
  "pool",
  "outcome",
  "segment",
  "location",
  "store",
  "state",
  "le",
]);

function sampleValue(output: string, series: string): number {
  const line = output.split("\n").find(entry => entry.startsWith(`${series} `));
  if (!line) throw new Error(`missing metric series: ${series}`);
  return Number(line.slice(series.length + 1));
}

const tempDirs: string[] = [];
const previousHome = process.env.OPENCODEX_HOME;
const previousCodexHome = process.env.CODEX_HOME;

afterEach(() => {
  resetRuntimeTelemetryForTests();
  resetCodexModelEntitlementCacheForTests();
  resetAgyAccountState();
  resetKeyCooldownsForTests();
  bindNativeHarnessConfig(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runtime telemetry allowlist and load-hardening boundaries", () => {
  test("every emitted metric name and label key satisfies the Alloy allowlist with bounded pools and long buckets", () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-metrics-allowlist-"));
    tempDirs.push(home);
    process.env.OPENCODEX_HOME = home;

    resetRuntimeTelemetryForTests();
    recordEventLoopTick(1_250, true);
    recordStorageWrite("config", 5, false);
    recordStorageWrite("spend_journal", 2, true);
    recordUpstreamFailure("google-antigravity", 502, "upstream-fault");
    recordUpstreamFailure("meta-muse", 503, "upstream-fault");
    recordUpstreamFailure("private-canary-provider", 429, "rate-limit");

    const metrics = createRequestMetricsOwner(123, createRuntimeMetricsCollector(() => getDefaultConfig()));
    metrics.recordFinalRequest({ protocol: "agy_rpc", status: 200, durationMs: 45_000, firstOutputMs: 12_000 });
    metrics.recordFinalRequest({ protocol: "vibe", status: 503, durationMs: 500, failureCause: "local-refusal" });
    metrics.recordFinalRequest({ protocol: "muse", status: 200, durationMs: 3_000, firstOutputMs: 1_000 });
    metrics.recordFinalRequest({ protocol: "devin", status: 200, durationMs: 120_000, firstOutputMs: 5_000 });

    const output = metrics.snapshot();
    expect(output).not.toContain("private-canary-provider");
    for (const phase of ["wire_receive", "content_decode", "json_prepare", "identity_wait", "parse_wait", "parse_resume", "codec_wait"]) {
      expect(sampleValue(output, `opencodex_body_${phase}_seconds_count`)).toBe(0);
      const lines = output.split("\n").filter(line => line.startsWith(`opencodex_body_${phase}_seconds_`));
      expect(lines.every(line => !line.includes("{") || /^.*_bucket\{le="[^"]+"\} /.test(line))).toBe(true);
    }

    const sampleLines = output.split("\n").filter(line => line.length > 0 && !line.startsWith("#"));
    expect(sampleLines.length).toBeGreaterThan(100);

    for (const line of sampleLines) {
      const match = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([0-9eE.+-]+)$/);
      expect(match).not.toBeNull();
      const [, metricName, rawLabels] = match!;
      expect(ALLOY_METRIC_ALLOWLIST.test(metricName!)).toBe(true);
      if (rawLabels) {
        for (const pair of rawLabels.split(",")) {
          const [key] = pair.split("=");
          expect(ALLOY_LABEL_ALLOWLIST.has(key!)).toBe(true);
        }
      }
    }

    for (const pool of POOL_METRIC_NAMES) {
      for (const state of POOL_ACCOUNT_STATES) {
        expect(sampleValue(output, `opencodex_pool_accounts{pool="${pool}",state="${state}"}`)).toBe(0);
      }
    }

    expect(sampleValue(output, 'opencodex_upstream_failures_total{provider="antigravity",status_class="5xx",cause="upstream-fault"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_upstream_failures_total{provider="meta-muse",status_class="5xx",cause="upstream-fault"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_upstream_failures_total{provider="other",status_class="429",cause="rate-limit"}')).toBe(1);
    expect(sampleValue(output, "opencodex_event_loop_stalls_total")).toBe(1);
    expect(sampleValue(output, 'opencodex_storage_write_failures_total{store="spend_journal"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_request_duration_seconds_bucket{protocol="devin",result="completed",le="1800"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_request_duration_seconds_bucket{protocol="muse",result="completed",le="1800"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_ttft_seconds_bucket{protocol="agy_rpc",result="completed",le="600"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_request_failures_total{protocol="vibe",cause="local-refusal"}')).toBe(1);
  });

  test("AGY recheck-idle preserves HTTP 409 contract without incrementing request failure metrics", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-agy-recheck-idle-"));
    tempDirs.push(home);
    process.env.OPENCODEX_HOME = home;
    await saveCredential("google-antigravity", {
      access: "synthetic-pool-one",
      refresh: "synthetic-refresh-one",
      expires: Date.now() + 3_600_000,
      accountId: "synthetic-one",
      projectId: "synthetic-project-one",
    });

    const apiKey = "ocx_data_recheck_idle_boundary_key_1234567890";
    const config: OcxConfig = {
      ...getDefaultConfig(),
      nativeHarnessOnly: true,
      apiKeys: [{ id: "agy-key", key: apiKey, name: "agy", createdAt: "2026-10-01T00:00:00.000Z" }],
    };
    bindNativeHarnessConfig(config);
    const metrics = createRequestMetricsOwner(123);

    const response = await handleAgyPassthrough(
      new Request(`http://localhost/agy/recheck/recheck-run-1234/v1internal:loadCodeAssist`, {
        method: "POST",
        headers: { "x-opencodex-api-key": apiKey,
          "user-agent": "antigravity/cli/1.0",
          authorization: "Bearer dummy-client-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
      }),
      { config, draining: false, requestMetrics: metrics },
    );

    expect(response.status).toBe(409);
    expect(await response.text()).toContain("no held Antigravity account is due for a recheck");
    const output = metrics.snapshot();
    expect(sampleValue(output, 'opencodex_logical_requests_total{protocol="agy_rpc",result="completed"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_request_failures_total{protocol="agy_rpc",cause="local-refusal"}')).toBe(0);
    expect(sampleValue(output, 'opencodex_request_failures_total{protocol="agy_rpc",cause="upstream-fault"}')).toBe(0);
  });

  test("compressed Anthropic SSE and tool-call-only Responses streams record TTFT and [1m] model identity survives", async () => {
    const sseText = [
      "event: message_start",
      'data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":10,"output_tokens":0}}}',
      "",
      "event: content_block_delta",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}',
      "",
      "event: message_stop",
      'data: {"type":"message_stop"}',
      "",
    ].join("\n");
    const gzipped = gzipSync(Buffer.from(sseText, "utf8"));
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(gzipped));
        controller.close();
      },
    });
    const start = Date.now() - 10;
    const logCtx: RequestLogContext = {
      model: "claude-opus-4-6[1m]",
      provider: "anthropic",
      inboundProtocol: "messages",
    };
    let finalizedStatus = 0;
    let firstOutputCalls = 0;
    const tapped = tapAnthropicSseForLog(
      upstream,
      logCtx,
      status => { finalizedStatus = status; },
      {
        stallMs: 0,
        maxBytes: 0,
        onFirstOutput: () => {
          firstOutputCalls += 1;
          recordFirstOutput(logCtx, start);
        },
        verbatim: { status: 200, inspectSse: true, contentEncoding: "gzip" },
      },
    );
    await new Response(tapped).arrayBuffer();
    expect(finalizedStatus).toBe(200);
    expect(firstOutputCalls).toBe(1);
    expect(typeof logCtx.firstOutputMs).toBe("number");
    expect(logCtx.firstOutputMs!).toBeGreaterThanOrEqual(0);

    let toolFirstOutput = 0;
    async function* toolOnlyEvents(): AsyncIterable<AdapterEvent> {
      yield { type: "tool_call_start", id: "call_1", name: "read_file" };
      yield { type: "tool_call_delta", arguments: "{}" };
      yield { type: "tool_call_end" };
      yield { type: "done", usage: { inputTokens: 10, outputTokens: 5 } };
    }
    const bridged = bridgeToResponsesSSE(toolOnlyEvents(), "gpt-5.4", undefined, undefined, undefined, undefined, 2_000, {
      onFirstOutput: () => { toolFirstOutput += 1; },
    });
    await new Response(bridged).text();
    expect(toolFirstOutput).toBe(1);
    expect(boundedModelIdentity("claude-opus-4-6[1m]")).toBe("claude-opus-4-6[1m]");
  });

  test("warm models cache invalidates immediately on auth.json write, config generation, and entitlement epoch", () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-warm-models-cache-"));
    const codexHome = mkdtempSync(join(tmpdir(), "ocx-warm-codex-home-"));
    tempDirs.push(home, codexHome);
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = codexHome;

    const config = getDefaultConfig();
    const bytes = new TextEncoder().encode('{"object":"list","data":[]}');
    setWarmModelsPayloadBytes(config, "v1-models", bytes, 10_000);
    expect(getWarmModelsPayloadBytes(config, "v1-models", 10_500)).toEqual(bytes);

    writeFileSync(join(home, "auth.json"), JSON.stringify({ accounts: [] }), "utf8");
    expect(getWarmModelsPayloadBytes(config, "v1-models", 10_600)).toBeNull();

    setWarmModelsPayloadBytes(config, "v1-models", bytes, 11_000);
    expect(getWarmModelsPayloadBytes(config, "v1-models", 11_500)).toEqual(bytes);
    reconcileStateGeneration({ generation: 0, providerNames: new Set(Object.keys(config.providers)),
      comboIds: new Set(), comboTargets: new Set(), codexAccountIds: new Set(), oauthAccountKeys: new Set(), configRoots: new Set([home]) });
    expect(getWarmModelsPayloadBytes(config, "v1-models", 11_600)).toBeNull();

    setWarmModelsPayloadBytes(config, "v1-models", bytes, 12_000);
    expect(getWarmModelsPayloadBytes(config, "v1-models", 12_500)).toEqual(bytes);
    resetCodexModelEntitlementCacheForTests();
    expect(getWarmModelsPayloadBytes(config, "v1-models", 12_600)).toBeNull();
  });

  test("responsesSseToAnthropicSse drains >20 burst frames without deadlocking or leaking translatorBudget", async () => {
    const encoder = new TextEncoder();
    const burst = Array.from({ length: 24 }, (_, idx) =>
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: `tok-${idx} ` })}\n\n`,
    ).join("");
    const tail = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 24 } } })}\n\n`;
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(burst));
        controller.enqueue(encoder.encode(tail));
        controller.close();
      },
    });
    const budget = createTranslatorBudget();
    const out = responsesSseToAnthropicSse(upstream, "claude-opus-4-6", { translatorBudget: budget, pingIntervalMs: 0 });
    const text = await Promise.race([
      new Response(out).text(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SSE stream deadlocked")), 2_000)),
    ]);
    expect(text).toContain("tok-23 ");
    expect(text).toContain("event: message_stop");
    expect(budget.snapshot().currentBytes).toBe(0);
  });

  test("pinnedHttpGet scopes keep-alive sockets by pinned IP so same host never reuses another IP", async () => {
    const serverA = http.createServer((_req, res) => { res.end("server-A"); });
    const serverB = http.createServer((_req, res) => { res.end("server-B"); });
    await new Promise<void>(resolve => serverA.listen(0, "127.0.0.1", resolve));
    const port = (serverA.address() as { port: number }).port;
    let boundB = false;
    try {
      await new Promise<void>((resolve, reject) => {
        serverB.once("error", reject);
        serverB.listen(port, "127.0.0.2", () => { boundB = true; resolve(); });
      });
    } catch {
      boundB = false;
    }
    try {
      const a1 = await pinnedHttpGet(`http://pinned-boundary.example:${port}/a`, { address: "127.0.0.1", family: 4 });
      expect(await a1.text()).toBe("server-A");
      if (boundB) {
        const b1 = await pinnedHttpGet(`http://pinned-boundary.example:${port}/b`, { address: "127.0.0.2", family: 4 });
        expect(await b1.text()).toBe("server-B");
      }
    } finally {
      serverA.close();
      if (boundB) serverB.close();
    }
  });

  test("AnthropicSessionAffinityStore preserves concurrent mutations during async flushWrite", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-anth-affinity-race-"));
    tempDirs.push(home);
    process.env.OPENCODEX_HOME = home;

    await saveCredential("anthropic", {
      access: "tok-a", refresh: "ref-a", expires: Date.now() + 3_600_000, accountId: "acct-a",
    });
    await saveCredential("anthropic", {
      access: "tok-b", refresh: "ref-b", expires: Date.now() + 3_600_000, accountId: "acct-b",
    });
    const [acctA, acctB] = getAccountSet("anthropic")!.accounts;
    expect(acctA && acctB).toBeTruthy();

    const writes: string[] = [];
    let releaseFirstWrite: (() => void) | undefined;
    const firstWriteStarted = new Promise<void>(resolve => {
      releaseFirstWrite = resolve;
    });
    let allowFirstWriteFinish!: () => void;
    const gateFirstWrite = new Promise<void>(resolve => { allowFirstWriteFinish = resolve; });

    const store = new AnthropicSessionAffinityStore("anthropic", async (_path, content) => {
      writes.push(content);
      if (writes.length === 1) {
        releaseFirstWrite?.();
        await gateFirstWrite;
      }
    });

    const digest = anthropicAffinityDigest("anthropic", "sess-race-1");
    store.set(digest, { accountId: acctA!.id, lastUsedAt: Date.now() });
    const firstFlush = store.flush();
    await firstWriteStarted;

    // Concurrent mutation while revision 1 write is still in flight.
    store.set(digest, { accountId: acctB!.id, lastUsedAt: Date.now() + 1 });
    allowFirstWriteFinish();
    await firstFlush;
    expect(await store.flushConfirmed()).toBe(true);
    expect(writes.length).toBeGreaterThanOrEqual(2);
    expect(writes[writes.length - 1]).toContain(acctB!.id);
    store.resetMemory();
  });

  test("atomicWriteFileAsync shouldCommit gate prevents stale async write from clobbering newer sync write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-atomic-should-commit-"));
    tempDirs.push(dir);
    const target = join(dir, "state.json");
    let generation = 1;
    const captured = generation;

    await atomicWriteFileAsync(
      target,
      '{"version":"stale"}\n',
      undefined,
      {
        afterTempWrite: () => {
          generation += 1;
          writeFileSync(target, '{"version":"fresh"}\n', "utf8");
        },
      },
      { atomicSyncRename: true, recordOwnership: false, shouldCommit: () => captured === generation },
    );

    expect(readFileSync(target, "utf8")).toBe('{"version":"fresh"}\n');
  });

  test("API key single-flight probe lease is preserved by sweep/getKeyCooldownUntil and cleared by clearApiKeyProbeLease", () => {
    const provider = "probe-lease-provider";
    const keyId = "key-1";
    const t0 = 5_000_000;

    setKeyCooldown(provider, keyId, t0 + 5_000);
    expect(claimApiKeyProbeIfExpired(provider, keyId, t0 + 1_000)).toBe(false);

    expect(claimApiKeyProbeIfExpired(provider, keyId, t0 + 6_000)).toBe(true);
    expect(claimApiKeyProbeIfExpired(provider, keyId, t0 + 6_001)).toBe(false);
    expect(isKeyInCooldown(provider, keyId, t0 + 6_001)).toBe(true);
    expect(getKeyCooldownUntil(provider, keyId, t0 + 6_001)).toBe(t0 + 16_000);
    expect(sweepExpiredApiKeyCooldowns(t0 + 6_001)).toBe(0);
    expect(isKeyInCooldown(provider, keyId, t0 + 6_002)).toBe(true);

    clearApiKeyProbeLease(provider, keyId, t0 + 6_002);
    expect(isKeyInCooldown(provider, keyId, t0 + 6_002)).toBe(false);
    expect(getKeyCooldownUntil(provider, keyId, t0 + 6_002)).toBeNull();
  });

  test("upstream provider normalization, storage classification, protocol allowlist, and routing-hint exclusion match telemetry contract", () => {
    expect(normalizeUpstreamFailureProvider("codex-lb")).toBe("codex-lb");
    expect(normalizeUpstreamFailureProvider("codex-pro")).toBe("codex");
    expect(normalizeUpstreamFailureProvider("llm-gateway")).toBe("llm-gateway");
    expect(normalizeUpstreamFailureProvider("cline-pass")).toBe("cline-pass");
    expect(normalizeUpstreamFailureProvider("clinepass")).toBe("cline-pass");
    expect(normalizeUpstreamFailureProvider("kimi")).toBe("kimi");
    expect(normalizeUpstreamFailureProvider("mistral")).toBe("mistral");
    expect(normalizeUpstreamFailureProvider("mistral-vibe")).toBe("mistral-vibe");
    expect(normalizeUpstreamFailureProvider("meta-muse")).toBe("meta-muse");
    expect(normalizeUpstreamFailureProvider("muse")).toBe("meta-muse");

    expect(classifyAtomicWriteStore("/var/lib/ocx/codex-accounts.json")).toBe("auth");
    expect(classifyAtomicWriteStore("/var/lib/ocx/thought-signature-replay.json")).toBe("response_spill");

    const registry = new OutboundCredentialRegistry();
    registry.remember(new Headers({
      "x-codex-routing-hint": "model=gpt-6.2-sol",
      authorization: "Bearer secret-tok-1234",
    }));
    expect(registry.matches("model=gpt-6.2-sol")).toBe(false);
    expect(registry.matches("secret-tok-1234")).toBe(true);

    for (const protocol of ["ollama", "images", "audio", "live"] as const) {
      expect(REQUEST_METRICS_PROTOCOLS).toContain(protocol);
    }

    const home = mkdtempSync(join(tmpdir(), "ocx-metrics-protocols-"));
    tempDirs.push(home);
    process.env.OPENCODEX_HOME = home;
    const metrics = createRequestMetricsOwner(123, createRuntimeMetricsCollector(() => getDefaultConfig()));
    metrics.recordFinalRequest({ protocol: "ollama", status: 200, durationMs: 250 });
    metrics.recordFinalRequest({ protocol: "images", status: 200, durationMs: 500 });
    metrics.recordFinalRequest({ protocol: "audio", status: 200, durationMs: 125 });
    metrics.recordFinalRequest({ protocol: "live", status: 503, durationMs: 40, failureCause: "local-refusal" });
    const output = metrics.snapshot();
    for (const line of output.split("\n").filter(entry => entry.length > 0 && !entry.startsWith("#"))) {
      const match = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([0-9eE.+-]+)$/);
      expect(match).not.toBeNull();
      const [, metricName, rawLabels] = match!;
      expect(ALLOY_METRIC_ALLOWLIST.test(metricName!)).toBe(true);
      if (rawLabels) {
        for (const pair of rawLabels.split(",")) {
          const [key] = pair.split("=");
          expect(ALLOY_LABEL_ALLOWLIST.has(key!)).toBe(true);
        }
      }
    }
  });

  test("cancelled shouldCommit write skips failure metric and health store skips empty {} flushes", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-storage-skip-"));
    tempDirs.push(home);
    process.env.OPENCODEX_HOME = home;
    resetRuntimeTelemetryForTests();
    await atomicWriteFileAsync(join(home, "codex-quota-cache.json"), '{"version":1}\n', undefined, undefined, {
      atomicSyncRename: true,
      shouldCommit: () => false,
    });
    expect(snapshotRuntimeTelemetryCounters().storageWriteFailures.quota).toBe(0);

    // Exercise saveAsync in src/local-credentials/generation.ts: observer becomes inactive between
    // pre-check and shouldCommit, so saveAsync throws StaleCredentialMetadataError (caught by
    // updateCredentialObservationAsync) without incrementing storageWriteFailures.auth.
    resetRuntimeTelemetryForTests();
    let activeChecks = 0;
    await updateCredentialObservationAsync(home, "test-owner", () => "sig-1", {
      isActive: () => ++activeChecks <= 2,
    });
    expect(snapshotRuntimeTelemetryCounters().storageWriteFailures.auth).toBe(0);
    expect(existsSync(join(home, "local-credentials.json"))).toBe(false);

    reloadCodexHealthCooldownsForTests();
    resetRuntimeTelemetryForTests();
    deleteAccountHealth("acct-absent");
    deleteScopedHealth("acct-absent", "reserve");
    deleteAllHealthForAccount("acct-absent");
    expect(flushCodexHealthCooldowns()).toBe(true);
    expect(existsSync(join(home, "codex-health-cooldowns.json"))).toBe(false);
    expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(0);
  });

  test("Codex/Anthropic quota header cooldowns skip duplicate unchanged writes and filter-index sweep preserves active schema", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-quota-cooldown-"));
    tempDirs.push(home);
    process.env.OPENCODEX_HOME = home;
    clearAccountQuota();
    clearAccountQuotaCache();

    try {
      const resetAt = Math.floor(Date.now() / 1000) + 3_600;
      const credGen = saveCodexAccountCredential("acct-header-cooldown", {
        accessToken: "tok",
        refreshToken: "ref",
        expiresAt: Date.now() + 3_600_000,
        chatgptAccountId: "acct-header-cooldown",
      });
      const writer = capturePoolQuotaWriter("acct-header-cooldown", {
        accessToken: "tok",
        chatgptAccountId: "acct-header-cooldown",
        generation: credGen,
      })!;
      expect(writer).toBeDefined();
      const t0 = Date.now();
      const generation = captureConfigGeneration();
      resetRuntimeTelemetryForTests();
      setAccountQuotaFromParsed("acct-header-cooldown", { weeklyPercent: 12, weeklyResetAt: resetAt }, generation, undefined, null, {
        writer,
        observedAt: t0,
        source: "response-header",
        raw: { weeklyPercent: 12, weeklyResetAt: resetAt },
      }, true, true, null);
      await flushQuotaPersistence();
      const afterFirstWrite = snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count;
      expect(afterFirstWrite).toBe(1);

      setAccountQuotaFromParsed("acct-header-cooldown", { weeklyPercent: 12, weeklyResetAt: resetAt }, generation, undefined, null, {
        writer,
        observedAt: t0 + 1_000,
        source: "response-header",
        raw: { weeklyPercent: 12, weeklyResetAt: resetAt },
      }, true, true, null);
      await flushQuotaPersistence();
      expect(getAccountQuotaHistory("acct-header-cooldown").observations.length).toBe(1);
      expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(afterFirstWrite);

      const headers = new Headers({
        "anthropic-ratelimit-unified-7d_oi-utilization": "0.18",
        "anthropic-ratelimit-unified-7d_oi-status": "allowed",
        "anthropic-ratelimit-unified-7d_oi-reset": String(Math.floor(resetAt / 1000)),
      });
      await saveCredential("anthropic", {
        access: "tok-anth",
        refresh: "ref-anth",
        expires: Date.now() + 3_600_000,
        accountId: "acct-anth-1",
      });
      const anthId = getAccountSet("anthropic")!.accounts[0]!.id;
      const anthGeneration = captureConfigGeneration();
      const beforeFirstAnthropic = snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count;
      recordAnthropicAccountQuotaFromHeadersForInstance("anthropic", anthId, headers, anthGeneration, 200);
      await flushAccountQuotaPersistence();
      const beforeSecondAnthropic = snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count;
      expect(beforeSecondAnthropic).toBe(beforeFirstAnthropic + 1);
      recordAnthropicAccountQuotaFromHeadersForInstance("anthropic", anthId, headers, anthGeneration, 200);
      await flushAccountQuotaPersistence();
      expect(snapshotRuntimeTelemetryCounters().storageWriteDuration.quota.count).toBe(beforeSecondAnthropic);

      const activePath = usageFilterIndexPath(home);
      const indexDir = join(home, "request-history");
      mkdirSync(indexDir, { recursive: true });
      writeFileSync(join(home, "usage-filter-index-v8.sqlite"), "legacy");
      writeFileSync(join(home, "usage-filter-index-v8.sqlite-wal"), "legacy");
      writeFileSync(join(home, "usage-filter-index-v9.sqlite"), "legacy");
      writeFileSync(join(indexDir, "usage-filter-index-v8.sqlite"), "legacy");
      writeFileSync(activePath, "current");
      sweepLegacyVersionedFilterIndexes(home);
      expect(existsSync(join(home, "usage-filter-index-v8.sqlite"))).toBe(false);
      expect(existsSync(join(home, "usage-filter-index-v8.sqlite-wal"))).toBe(false);
      expect(existsSync(join(home, "usage-filter-index-v9.sqlite"))).toBe(false);
      expect(existsSync(join(indexDir, "usage-filter-index-v8.sqlite"))).toBe(false);
      expect(existsSync(activePath)).toBe(true);
    } finally {
      clearAccountQuota();
      clearAccountQuotaCache();
    }
  });
});
