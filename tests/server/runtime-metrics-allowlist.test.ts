import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { bridgeToResponsesSSE } from "../../src/bridge/sse";
import { responsesSseToAnthropicSse } from "../../src/claude/outbound";
import { resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import {
  claimComboTargetProbeIfExpired,
  clearComboTargetCooldowns,
  clearComboTargetProbeLease,
  comboCooldownRetryAfterSeconds,
  coolComboTarget,
  hasActiveComboQuotaCooldown,
  isComboTargetInCooldown,
} from "../../src/combos/failover";
import { atomicWriteFileAsync } from "../../src/config/atomic-write";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { boundedModelIdentity } from "../../src/lib/model-identity";
import { bindNativeHarnessConfig } from "../../src/lib/native-harness";
import { pinnedHttpGet } from "../../src/lib/pinned-http";
import {
  POOL_ACCOUNT_STATES,
  POOL_METRIC_NAMES,
  recordEventLoopTick,
  recordStorageWrite,
  recordUpstreamFailure,
  resetRuntimeTelemetryForTests,
} from "../../src/lib/runtime-telemetry-store";
import { reconcileStateGeneration, resetStateStoreSweeperForTests } from "../../src/lib/state-store-sweeper";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { anthropicAffinityDigest, AnthropicSessionAffinityStore } from "../../src/oauth/anthropic-session-affinity-store";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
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
import { createRequestMetricsOwner } from "../../src/server/request-metrics";
import { createRuntimeMetricsCollector } from "../../src/server/runtime-metrics-collector";
import type { AdapterEvent, OcxConfig } from "../../src/types";

const ALLOY_METRIC_ALLOWLIST = /^(up|opencodex_(logical_requests|physical_sends|recoveries|request_failures|ttft_missing|upstream_failures|body_admission_rejections|event_loop_stalls|response_spill_events|storage_write_failures)_total|opencodex_(request_duration|ttft|event_loop_delay|storage_write_duration)_seconds_(bucket|count|sum)|opencodex_metrics_process_start_time_seconds|opencodex_gate_(available|waiting|oldest_wait_seconds)|opencodex_active_(turns|turns_limit|session_lanes|session_lanes_limit)|opencodex_body_admission_(in_use|limit)_bytes|opencodex_memory_bytes|opencodex_response_state_(entries|bytes)|opencodex_usage_ledger_under_pressure|opencodex_pool_accounts)$/;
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
  clearComboTargetCooldowns();
  resetCodexModelEntitlementCacheForTests();
  resetStateStoreSweeperForTests();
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

    recordEventLoopTick(1_250, true);
    recordStorageWrite("config", 5, false);
    recordStorageWrite("spend_journal", 2, true);
    recordUpstreamFailure("google-antigravity", 502, "upstream-fault");
    recordUpstreamFailure("private-canary-provider", 429, "rate-limit");

    const metrics = createRequestMetricsOwner(123, createRuntimeMetricsCollector(() => getDefaultConfig()));
    metrics.recordFinalRequest({ protocol: "agy_rpc", status: 200, durationMs: 45_000, firstOutputMs: 12_000 });
    metrics.recordFinalRequest({ protocol: "vibe", status: 503, durationMs: 500, failureCause: "local-refusal" });
    metrics.recordFinalRequest({ protocol: "devin", status: 200, durationMs: 120_000, firstOutputMs: 5_000 });

    const output = metrics.snapshot();
    expect(output).not.toContain("private-canary-provider");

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
    expect(sampleValue(output, 'opencodex_upstream_failures_total{provider="other",status_class="429",cause="rate-limit"}')).toBe(1);
    expect(sampleValue(output, "opencodex_event_loop_stalls_total")).toBe(1);
    expect(sampleValue(output, 'opencodex_storage_write_failures_total{store="spend_journal"}')).toBe(1);
    expect(sampleValue(output, 'opencodex_request_duration_seconds_bucket{protocol="devin",result="completed",le="1800"}')).toBe(1);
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
      new Request(`http://localhost/agy/${apiKey}/recheck/recheck-run-1234/v1internal:loadCodeAssist`, {
        method: "POST",
        headers: {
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
      yield { type: "tool_call_end", id: "call_1" };
      yield { type: "done", usage: { inputTokens: 10, outputTokens: 5 } };
    }
    const bridged = bridgeToResponsesSSE(toolOnlyEvents(), "gpt-5.4", undefined, undefined, undefined, undefined, 2_000, {
      onFirstOutput: () => { toolFirstOutput += 1; },
    });
    await new Response(bridged).text();
    expect(toolFirstOutput).toBe(1);
    expect(boundedModelIdentity("claude-opus-4-6[1m]")).toBe("claude-opus-4-6[1m]");
  });

  test("combo quota vs transient cooldown and single-flight probe lease enforce admission boundaries", () => {
    const comboId = "combo/quota-probe-boundary";
    const target = { provider: "p1", model: "m1" };
    const t0 = 1_000_000;

    coolComboTarget(comboId, target, { cooldownMs: 10_000, now: t0, status: 503 });
    expect(hasActiveComboQuotaCooldown(comboId, [target], t0 + 1_000)).toBe(false);

    coolComboTarget(comboId, target, { cooldownMs: 10_000, now: t0, status: 429, code: "insufficient_quota" });
    expect(hasActiveComboQuotaCooldown(comboId, [target], t0 + 1_000)).toBe(true);
    const retryAfter = Number(comboCooldownRetryAfterSeconds(comboId, t0 + 1_000, { jitter: true }));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(12);

    expect(claimComboTargetProbeIfExpired(comboId, target, t0 + 5_000)).toBe(false);
    expect(claimComboTargetProbeIfExpired(comboId, target, t0 + 11_000)).toBe(true);
    expect(claimComboTargetProbeIfExpired(comboId, target, t0 + 11_001)).toBe(false);
    expect(isComboTargetInCooldown(comboId, target, t0 + 11_001)).toBe(true);

    clearComboTargetProbeLease(comboId, target, t0 + 11_002);
    expect(isComboTargetInCooldown(comboId, target, t0 + 11_002)).toBe(false);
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
    reconcileStateGeneration({ config, home, codexHome });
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
    expect(budget.currentBytes).toBe(0);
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
});
