import { rotateAnthropicAccountOn429 } from "../helpers/anthropic-shared-quota";
/**
 * Anthropic OAuth on the managed native Messages lane (PF-10) against an in-process transport.
 * With `managedMessagesNative` and `managedMessagesNativeOAuth` on, an Anthropic OAuth
 * route sends the caller's Messages body with the access token of the account the existing OAuth
 * selection commits at dispatch — never the caller's credential — and maps the OAuth tool-name
 * prefix back in the answer. Pooled accounts keep the native wire with shared recovery. Every credential here is
 * synthetic, and any real network call fails the case.
 */
import { afterEach, beforeEach, describe, expect, test, spyOn, mock } from "bun:test";
import { mkdirSync, mkdtempSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { join } from "node:path";
import { deriveAnthropicAccountDeviceId } from "../../src/adapters/anthropic/account-metadata";
import { configureSharedSpendLedger, DEFAULT_SPEND_RESERVATION_POLICY, spendPolicyFromConfig } from "../../src/lib/spend-reservation-ledger";
import { saveConfig } from "../../src/config";
import { ANTHROPIC_OAUTH_BETA, CLAUDE_CODE_SYSTEM_INSTRUCTION } from "../../src/oauth/anthropic";
import { clearAnthropicAccountPoolState, resetAnthropicRoutingForManualSelection, forgetAnthropicFailoverQuorum, formatAnthropicProviderForLog, getAnthropicAccountHealthSnapshot,} from "../../src/oauth/anthropic-routing";
import { captureOAuthAccountSelection, getAccountCredential, getAccountSet, markAccountNeedsReauth, replaceProviderAccountSet, saveAccountCredential, saveCredential, setAccountPaused, setActiveAccount } from "../../src/oauth/store";
import { clearUpstreamHostHealth, getUpstreamHostHealth, upstreamHostHealthKey } from "../../src/codex/upstream-host-health";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { markProxyError } from "../../src/lib/client-error-body";
import { normalizeMessagesProxyRefusal } from "../../src/lib/messages-error-body";
import { OAuthLoginRequiredError, publicOAuthErrorPresentation } from "../../src/oauth";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import * as familyQuota from "../../src/oauth/anthropic-model-quota";
import { anthropicRoutingFor, anthropicSessionAffinitySizeForTests, bindAnthropicSessionAffinity, resetAnthropicSessionAffinityConfirmed } from "../../src/oauth/anthropic-routing";
import { NativeOAuthSelectionChangedError, nativeOAuthBindingIsCurrent, resolveNativeOAuthBinding } from "../../src/server/messages-native-oauth";
import { handleNativeMessages } from "../../src/server/messages-native";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { routeModel } from "../../src/router";
import { getRequestLogEntries } from "../../src/server/request-log";
import { providerRequestPacingStatus, resetProviderRequestPacingForTest, waitForProviderRequestSlot } from "../../src/providers/request-pacing";
import { flushAccountQuotaPersistence } from "../../src/providers/account-quota-disk";
import { setCachedProviderAccountQuotaForTests } from "../../src/providers/quota";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { saveMessagesListenerConfig } from "../helpers/messages-listener-config";
import { ACCOUNT_AUTO_PAUSE_LINE, ACCOUNT_NEEDS_REAUTH_LINE, ANTHROPIC_BETA_DROPPED_LINE, ANTHROPIC_POOL_LINE, PROMPT_CACHE_OUTCOME_LINE, QUOTA_DISK_PERSIST_ENOENT_LINE, UPSTREAM_FAILURE_LINE, guardOperatorLogs } from "../helpers/operator-log-guard";

const ALLOWED_BETA = "interleaved-thinking-2025-05-14";
const UNKNOWN_BETA = "fixture-unlisted-beta-2099-01-01";
const SIGNATURE = "fixture-signature-CCCCCCCCCCCCCCCCCCCC";

interface Sent {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

let sent: Sent[] = [];
let home = "";
let previousHome: string | undefined;
let originalFetch: typeof globalThis.fetch;
let unexpectedFetches = 0;
let releaseSpendHome: (() => void) | undefined;

// Every line the suite provokes is a known operator log; an unlisted warning fails its test.
const logs = guardOperatorLogs({
  info: [PROMPT_CACHE_OUTCOME_LINE],
  warn: [UPSTREAM_FAILURE_LINE, ACCOUNT_NEEDS_REAUTH_LINE, ANTHROPIC_POOL_LINE, ACCOUNT_AUTO_PAUSE_LINE, ANTHROPIC_BETA_DROPPED_LINE, QUOTA_DISK_PERSIST_ENOENT_LINE],
});

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-messages-native-oauth-"));
  process.env.OPENCODEX_HOME = home;
  sent = [];
  originalFetch = globalThis.fetch;
  unexpectedFetches = 0;
  globalThis.fetch = (async () => {
    unexpectedFetches += 1;
    throw new Error("unexpected global fetch in the native OAuth Messages test");
  }) as unknown as typeof fetch;
  clearAnthropicAccountPoolState();
  clearUpstreamHostHealth();
  forgetAnthropicFailoverQuorum();
  releaseSpendHome = acquireOwnedSpendHome();
});

afterEach(async () => {
  // The case's debounced provider quota snapshot is written into this home while it still exists; left to its timer it can fire after the removal below.
  await flushAccountQuotaPersistence();
  clearUpstreamHostHealth();
  resetProviderRequestPacingForTest();
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  try {
    expect(unexpectedFetches).toBe(0);
  } finally {
    clearAnthropicAccountPoolState();
    forgetAnthropicFailoverQuorum();
    globalThis.fetch = originalFetch;
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (home) removeTreeWithRetry(home);
  }
});

function credential(index: number) {
  return {
    access: `synthetic-anthropic-access-${index}`,
    refresh: `synthetic-anthropic-refresh-${index}`,
    expires: Date.now() + 3_600_000,
    accountId: `synthetic-account-${index}`,
    source: "oauth" as const,
  };
}

async function seed(count: number): Promise<string[]> {
  for (let index = 0; index < count; index++) await saveCredential("anthropic", credential(index));
  const ids = getAccountSet("anthropic")!.accounts.map(account => account.id);
  await setActiveAccount("anthropic", ids[0]!);
  forgetAnthropicFailoverQuorum();
  return ids;
}

const MESSAGE = {
  id: "msg_fixture",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-5",
  content: [{ type: "tool_use", id: "toolu_fixture", name: "custom_lookup", input: {} }],
  stop_reason: "tool_use",
  stop_sequence: null,
  usage: { input_tokens: 9, output_tokens: 4 },
};

function sse(): string {
  return [
    { type: "message_start", message: { ...MESSAGE, content: [], stop_reason: null } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_fixture", name: "custom_lookup", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ].map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join("");
}

function fixtureConfig(options: { oauthSwitch?: boolean } = {}): OcxConfig {
  const transport = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push({ url: String(input), headers: new Headers(init?.headers), body });
    if (body.stream === true) return new Response(sse(), { headers: { "content-type": "text/event-stream" } });
    return Response.json(MESSAGE);
  }) as typeof fetch;
  const provider: OcxProviderConfig & { fetch: typeof fetch } = {
    adapter: "anthropic",
    baseUrl: "https://api.anthropic.com",
    authMode: "oauth",
    models: ["claude-sonnet-4-5"],
    fetch: transport,
  };
  const config = {
    port: 0,
    defaultProvider: "anthropic",
    anthropicAccountPool: { enabled: false },
    providers: { anthropic: provider },
    protocols: { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: options.oauthSwitch ?? true } },
  } as OcxConfig;
  saveConfig(config);
  return config;
}

const BODY = {
  model: "anthropic/claude-sonnet-4-5",
  max_tokens: 64,
  system: "fixture system",
  tools: [{ name: "lookup", description: "fixture", input_schema: { type: "object", properties: {} } }],
  messages: [
    { role: "user", content: "fixture question" },
    { role: "assistant", content: [
      { type: "thinking", thinking: "fixture reasoning", signature: SIGNATURE },
      { type: "tool_use", id: "toolu_prev", name: "lookup", input: {} },
    ] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_prev", content: "fixture result" }] },
  ],
};

// Neither value is an `sk-ant-` credential, so the caller-forward passthrough is not taken; both
// must still be kept away from the provider.
const CALLER_HEADERS = {
  authorization: "Bearer fixture-admission-token",
  "x-api-key": "fixture-caller-key",
  "anthropic-beta": `${ALLOWED_BETA},${UNKNOWN_BETA}`,
};

async function send(config: OcxConfig, body: Record<string, unknown>, identityHeaders: Record<string, string> = {}, signal?: AbortSignal) {
  const requestId = `pf10-oauth-${crypto.randomUUID()}`;
  const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", ...CALLER_HEADERS, ...identityHeaders },
    body: JSON.stringify(body),
    signal,
  }), config, { model: "", provider: "" }, { requestId, start: Date.now() });
  const text = await response.text();
  const rows = getRequestLogEntries().filter(entry => entry.requestId === requestId);
  expect(rows).toHaveLength(1);
  return { response, text, row: rows[0]! };
}

describe("managed native Messages over Anthropic OAuth", () => {
  for (const stream of [false, true]) for (const effort of ["xhigh", "low"]) {
    test(`logs requested effort over OAuth: ${effort}, stream=${stream}`, async () => {
      await seed(1);
      const body = { ...BODY, output_config: { effort }, thinking: { type: "adaptive" }, stream };
      const { response, row } = await send(fixtureConfig(), body);
      expect(response.status).toBe(200);
      expect(row.protocolTrace?.mode).toBe("native");
      expect(row.requestedEffort).toBe(effort);
      expect(row.attempts).toHaveLength(1);
      expect(row.attempts![0]!.requestedEffort).toBe(effort);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body.output_config).toEqual(body.output_config);
      expect(sent[0]!.body.thinking).toEqual(body.thinking);
    });
  }

  for (const native of [true, false]) for (const enabled of [true, false]) {
    for (const state of ["needs-reauth", "unusable", "cooled", "paused-cooled", "healthy"] as const) {
      test(`Messages native=${native}, pool=${enabled}: pacing ${state} preserves fresh admission`, async () => {
        const ids = await seed(2);
        await markAccountNeedsReauth("anthropic", ids[1]!, true);
        forgetAnthropicFailoverQuorum();
        const cfg = fixtureConfig({ oauthSwitch: native });
        cfg.anthropicAccountPool = { enabled };
        cfg.providers.anthropic!.requestPacing = { enabled: true, maxConcurrentRequests: 1 };
        const slot = await waitForProviderRequestSlot("anthropic", cfg.providers.anthropic!, "claude-sonnet-4-5");
        const pending = send(cfg, { ...BODY, stream: false });
        let setupFailed = false;
        let setupError: unknown;
        let health: ReturnType<typeof getAnthropicAccountHealthSnapshot>[] = [];
        let roster: ReturnType<typeof getAccountSet>;
        try {
          for (let i = 0; i < 100 && providerRequestPacingStatus("anthropic", cfg.providers.anthropic!).queued === 0; i++) {
            await new Promise(resolve => setTimeout(resolve, 5));
          }
          expect(providerRequestPacingStatus("anthropic", cfg.providers.anthropic!).queued).toBe(1);
          const coolingConfig = { ...cfg, anthropicAccountPool: { enabled: true } };
          if (state === "cooled") rotateAnthropicAccountOn429(coolingConfig, ids[0]!, "60");
          else {
            await markAccountNeedsReauth("anthropic", ids[1]!, false);
            await setAccountPaused("anthropic", ids[0]!, true);
            if (state === "needs-reauth") await markAccountNeedsReauth("anthropic", ids[1]!, true);
            if (state === "paused-cooled") rotateAnthropicAccountOn429(coolingConfig, ids[1]!, "60");
            if (state === "unusable") {
              await saveAccountCredential("anthropic", ids[1]!, { ...credential(1), source: "local-cli", expires: 0 });
              await replaceProviderAccountSet("anthropic", { ...getAccountSet("anthropic")!, activeAccountId: ids[0]! });
            }
          }
          health = ids.map(id => getAnthropicAccountHealthSnapshot(id));
          roster = getAccountSet("anthropic");
        } catch (error) { setupFailed = true; setupError = error; }
        finally { slot.release(); if (setupFailed) await pending.catch(() => undefined); }
        if (setupFailed) throw setupError;
        const result = await pending;
        const initial = await send(cfg, { ...BODY, stream: false });
        const expected = state === "healthy" ? 200 : state === "cooled" || state === "paused-cooled" ? 429
          : state === "unusable" && !enabled ? 403 : 401;
        expect(initial.response.status).toBe(expected);
        expect(result.response.status).toBe(initial.response.status);
        if (expected !== 200) {
          expect(JSON.parse(result.text).error.type).toBe(JSON.parse(initial.text).error.type);
          expect(sent).toEqual([]);
          expect(getAccountSet("anthropic")).toEqual(roster!);
        } else {
          expect(sent).toHaveLength(2);
          expect(sent.every(entry => entry.headers.get("authorization") === `Bearer ${credential(1).access}`)).toBe(true);
          expect(result.row.provider).toBe(formatAnthropicProviderForLog("anthropic", ids[1]));
        }
        if (expected === 429) {
          expect(Number(result.response.headers.get("retry-after"))).toBeGreaterThan(50);
          expect(Number(result.response.headers.get("retry-after"))).toBeLessThanOrEqual(60);
        }
        expect(ids.map(id => getAnthropicAccountHealthSnapshot(id))).toEqual(health);
        expect(getUpstreamHostHealth(upstreamHostHealthKey("anthropic", "api.anthropic.com"))).toBeNull();
      });
    }
  }

  test("a singleton paused during native pacing returns 403 without dispatch", async () => {
    const [id] = await seed(1);
    const cfg = fixtureConfig();
    cfg.providers.anthropic!.requestPacing = { enabled: true, maxConcurrentRequests: 1 };
    const slot = await waitForProviderRequestSlot("anthropic", cfg.providers.anthropic!, "claude-sonnet-4-5");
    const pending = send(cfg, { ...BODY, stream: false });
    let setupFailed = false;
    let setupError: unknown;
    try {
      for (let i = 0; i < 100 && providerRequestPacingStatus("anthropic", cfg.providers.anthropic!).queued === 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(providerRequestPacingStatus("anthropic", cfg.providers.anthropic!).queued).toBe(1);
      await setAccountPaused("anthropic", id!, true);
    } catch (error) {
      setupFailed = true;
      setupError = error;
    } finally {
      slot.release();
      // A failed queue assertion must not leave this request running into afterEach. Drain it,
      // but keep the assertion as the useful failure if teardown also rejects.
      if (setupFailed) await pending.catch(() => undefined);
    }
    if (setupFailed) throw setupError;
    const { response, text } = await pending;
    expect(response.status).toBe(403);
    expect(text).toContain("Resume");
    expect(sent).toEqual([]);
  });

  test("an operator-paused singleton returns 403 and never sends", async () => {
    const [id] = await seed(1);
    await setAccountPaused("anthropic", id!, true);
    const { response, text } = await send(fixtureConfig(), { ...BODY, stream: false });
    expect(response.status).toBe(403);
    expect(text).toContain("Resume");
    expect(sent).toEqual([]);
  });

  test("sends with the selected account's token and the OAuth shape, never the caller's credential", async () => {
    await seed(1);
    const { response, text, row } = await send(fixtureConfig(), { ...BODY, stream: true });
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    const wire = sent[0]!;
    expect(wire.url).toBe("https://api.anthropic.com/v1/messages");
    expect(wire.headers.get("authorization")).toBe(`Bearer ${credential(0).access}`);
    expect(wire.headers.get("x-api-key")).toBeNull();
    expect(wire.headers.get("anthropic-beta")).toBe(`${ANTHROPIC_OAUTH_BETA},${ALLOWED_BETA}`);
    expect((wire.body.system as { text: string }[])[0]!.text).toBe(CLAUDE_CODE_SYSTEM_INSTRUCTION);
    expect((wire.body.tools as { name: string }[])[0]!.name).toBe("custom_lookup");
    // First-party Anthropic receives the signature it minted.
    expect(JSON.stringify(wire.body)).toContain(SIGNATURE);

    // The answer names the caller's tool, not the wire name.
    expect(text).toContain("\"name\":\"lookup\"");
    expect(text).not.toContain("custom_lookup");

    expect(row.protocolTrace).toMatchObject({ inbound: "messages", mode: "native", requestPath: ["messages", "messages"] });
    expect(row.protocolTrace?.reasonCodes).toContain("anthropic-beta-dropped");
    expect(row.protocolTrace?.reasonCodes).not.toContain("opaque-state-stripped");
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain("synthetic-anthropic-access-0");
    expect(serialized).not.toContain(UNKNOWN_BETA);
    expect(serialized).not.toContain(SIGNATURE);
  });

  test("genuine client identity survives credential refresh and selected account switch", async () => {
    const ids = await seed(2);
    await markAccountNeedsReauth("anthropic", ids[1]!, true);
    const uuidA = "11111111-1111-4111-8111-111111111111";
    const uuidB = "22222222-2222-4222-8222-222222222222";
    await saveAccountCredential("anthropic", ids[0]!, { ...credential(0), accountId: uuidA });
    const headers = {
      "User-Agent": "claude-cli/2.1.282 (external, cli)", "X-App": "cli",
      "X-Claude-Code-Session-Id": "33333333-3333-4333-8333-333333333333",
      "X-Stainless-Lang": "js", "X-Stainless-Runtime": "node", "X-Stainless-Package-Version": "9.9.9",
    };
    const metadata = { user_id: JSON.stringify({ account_uuid: uuidA, device_id: "fixture-device", session_id: "fixture-session" }) };
    const cfg = fixtureConfig();
    forgetAnthropicFailoverQuorum();
    expect((await send(cfg, { ...BODY, stream: false, metadata }, headers)).response.status).toBe(200);
    const refreshed = "fixture-refreshed-access";
    await saveAccountCredential("anthropic", ids[0]!, { ...credential(0), accountId: uuidA, access: refreshed });
    expect((await send(cfg, { ...BODY, stream: false, metadata }, headers)).response.status).toBe(200);
    await markAccountNeedsReauth("anthropic", ids[0]!, true);
    await saveAccountCredential("anthropic", ids[1]!, { ...credential(1), accountId: uuidB });
    await markAccountNeedsReauth("anthropic", ids[1]!, false);
    await setActiveAccount("anthropic", ids[1]!);
    forgetAnthropicFailoverQuorum();
    expect((await send(cfg, { ...BODY, stream: false, metadata }, headers)).response.status).toBe(200);
    expect(sent.map(entry => entry.headers.get("authorization"))).toEqual([
      `Bearer ${credential(0).access}`, `Bearer ${refreshed}`, `Bearer ${credential(1).access}`,
    ]);
    expect(sent.map(entry => JSON.parse((entry.body.metadata as typeof metadata).user_id).account_uuid)).toEqual([uuidA, uuidA, uuidB]);
    expect(sent.map(entry => JSON.parse((entry.body.metadata as typeof metadata).user_id).device_id)).toEqual([
      deriveAnthropicAccountDeviceId(uuidA),
      deriveAnthropicAccountDeviceId(uuidA),
      deriveAnthropicAccountDeviceId(uuidB),
    ]);
    for (const entry of sent) {
      for (const [name, value] of Object.entries(headers)) expect(entry.headers.get(name)).toBe(value);
      expect(entry.headers.has("x-api-key")).toBe(false);
      expect(entry.headers.get("anthropic-beta")).not.toContain(UNKNOWN_BETA);
      expect(entry.body).not.toHaveProperty("clientIdentity");
    }
    expect(JSON.parse(metadata.user_id).account_uuid).toBe(uuidA);
  });

  test("physical send binds metadata to the UUID in the serving credential, never the local slot", async () => {
    const [id] = await seed(1);
    const uuid = "22222222-2222-4222-8222-222222222222";
    await saveAccountCredential("anthropic", id!, { ...credential(0), accountId: uuid });
    const metadata = { user_id: JSON.stringify({ account_uuid: "11111111-1111-4111-8111-111111111111", device_id: "fixture-device", session_id: "fixture-session" }) };
    const { response } = await send(fixtureConfig(), { ...BODY, stream: false, metadata });
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers.get("authorization")).toBe(`Bearer ${credential(0).access}`);
    const wire = sent[0]!.body.metadata as typeof metadata;
    expect(JSON.parse(wire.user_id)).toEqual({ account_uuid: uuid, device_id: deriveAnthropicAccountDeviceId(uuid), session_id: "fixture-session" });
    expect(wire.user_id).not.toContain(id!);
    expect(JSON.parse(metadata.user_id).account_uuid).not.toBe(uuid);
  });

  test("a JSON answer maps the tool name back too", async () => {
    await seed(1);
    const { response, text } = await send(fixtureConfig(), { ...BODY, stream: false });
    expect(response.status).toBe(200);
    expect(JSON.parse(text).content[0]).toMatchObject({ type: "tool_use", name: "lookup" });
  });

  test("Claude Code auto mode: an observed client keeps its tool names, safeguards and review verdicts", async () => {
    await seed(1);
    const REVIEW = "dangerous-tool-use-2026-09-03";
    const safeguards = [{ type: "dangerous_tool_use", classifier_context: { v: 1, permission_mode: "auto" } }];
    const verdicts = [{ type: "dangerous_tool_use", status: { type: "available", tool_uses: {
      toolu_fixture: { type: "evaluated", outcome: "not_flagged" },
    } } }];
    const frames = [
      { type: "message_start", message: { ...MESSAGE, content: [], stop_reason: null } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_fixture", name: "lookup", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null, safeguard_results: verdicts }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ];
    const cfg = fixtureConfig();
    cfg.providers.anthropic = { ...cfg.providers.anthropic!, fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch } as OcxProviderConfig;
    const identity = {
      "User-Agent": "claude-cli/2.1.322 (external, cli)", "X-App": "cli",
      "X-Claude-Code-Session-Id": "44444444-4444-4444-8444-444444444444",
      "X-Stainless-Lang": "js", "X-Stainless-Runtime": "node",
      "anthropic-beta": `${ALLOWED_BETA},${REVIEW}`,
    };
    const { response, text } = await send(cfg, { ...BODY, stream: true, safeguards }, identity);
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    const wire = sent[0]!;
    expect(wire.headers.get("anthropic-beta")?.split(",")).toEqual(expect.arrayContaining([ALLOWED_BETA, REVIEW]));
    expect(wire.body.safeguards).toEqual(safeguards);
    expect((wire.body.tools as { name: string }[])[0]!.name).toBe("lookup");
    expect(JSON.stringify(wire.body.messages)).not.toContain("custom_lookup");
    // The verdicts reach the client unchanged, keyed by the tool_use id the client knows.
    const delta = text.split("\n").find(line => line.startsWith("data:") && line.includes("message_delta"));
    expect(JSON.parse(delta!.slice(5)).delta.safeguard_results).toEqual(verdicts);
    expect(text).toContain("\"name\":\"lookup\"");

    // Without the observed identity the same request keeps the OAuth prefix and loses the review.
    sent = [];
    const generic = await send(cfg, { ...BODY, stream: true, safeguards }, { "anthropic-beta": `${ALLOWED_BETA},${REVIEW}` });
    expect(generic.response.status).toBe(200);
    expect((sent[0]!.body.tools as { name: string }[])[0]!.name).toBe("custom_lookup");
    expect(sent[0]!.body).not.toHaveProperty("safeguards");
    expect(sent[0]!.headers.get("anthropic-beta")).not.toContain(REVIEW);
  });

  test("the account is the one the selection holds, not merely the first stored", async () => {
    const ids = await seed(2);
    // One usable account remains, so no rotation quorum: the lane serves the selected one.
    await markAccountNeedsReauth("anthropic", ids[0]!, true);
    await setActiveAccount("anthropic", ids[1]!);
    forgetAnthropicFailoverQuorum();
    const { response, row } = await send(fixtureConfig(), { ...BODY, stream: false });
    expect(response.status).toBe(200);
    expect(row.protocolTrace).toMatchObject({ mode: "native" });
    expect(sent.map(entry => entry.headers.get("authorization"))).toEqual([`Bearer ${credential(1).access}`]);
  });

  test("two usable accounts retain the native wire lane", async () => {
    await seed(2);
    const { row } = await send(fixtureConfig(), { ...BODY, stream: false });
    expect(row.protocolTrace).toMatchObject({ inbound: "messages", mode: "native" });
  });

  test("with the OAuth switch off the route stays on the bridge", async () => {
    await seed(1);
    const { row } = await send(fixtureConfig({ oauthSwitch: false }), { ...BODY, stream: false });
    expect(row.protocolTrace).toMatchObject({ inbound: "messages", mode: "legacy-bridge" });
    expect(row.protocolTrace?.reasonCodes).toContain("auth-mode-not-native");
  });

  test("no stored account answers 401 in Anthropic shape, names the pool recovery and the provider in the failure log, and sends nothing", async () => {
    const { response, text } = await send(fixtureConfig(), { ...BODY, stream: false });
    expect(response.status).toBe(401);
    expect(JSON.parse(text)).toMatchObject({ type: "error", error: { type: "authentication_error", message: "The anthropic provider needs sign-in. Run cswap-fleet-tokens hub, then retry." } });
    expect(sent).toHaveLength(0);
    expect(logs.lines("warn").some(line => line.includes("upstream failure") && line.includes(" oauth_login_provider=anthropic"))).toBe(true);
  });

  test("the second Anthropic pool, which fleet tokens never load, keeps the ocx login recovery", async () => {
    const refusal = markProxyError(Response.json({ type: "error", error: { type: "authentication_error", message: "Not logged in to anthropic2." } }, { status: 401 }), publicOAuthErrorPresentation(new OAuthLoginRequiredError("anthropic2")));
    const normalized = await normalizeMessagesProxyRefusal(new Request("http://localhost/v1/messages", { method: "POST" }), refusal);
    expect(await normalized.json()).toMatchObject({ error: { message: "The anthropic2 provider needs sign-in. Run ocx login for that provider, then retry." } });
  });

  test("a provider outside the public OAuth list is not named in the client text", async () => {
    const refusal = markProxyError(Response.json({ type: "error", error: { type: "authentication_error", message: "Not logged in." } }, { status: 401 }), publicOAuthErrorPresentation(new OAuthLoginRequiredError("private-internal-row")));
    const normalized = await normalizeMessagesProxyRefusal(new Request("http://localhost/v1/messages", { method: "POST" }), refusal);
    expect(await normalized.json()).toMatchObject({ error: { message: "The configured provider needs sign-in. Run ocx login for that provider, then retry." } });
  });

  test("a provider that signs in with ocx login keeps that recovery, named for its provider", async () => {
    const refusal = markProxyError(Response.json({ type: "error", error: { type: "authentication_error", message: "Not logged in to xai. Run: ocx login xai" } }, { status: 401 }), publicOAuthErrorPresentation(new OAuthLoginRequiredError("xai")));
    const normalized = await normalizeMessagesProxyRefusal(new Request("http://localhost/v1/messages", { method: "POST" }), refusal);
    expect(normalized.status).toBe(401);
    expect(await normalized.json()).toMatchObject({ error: { type: "authentication_error", message: "The xai provider needs sign-in. Run ocx login for that provider, then retry." } });
  });
});


describe("native OAuth pooled binding", () => {
  test("round-robin binds each session and restores its own account after another session", async () => {
    await seed(2);
    const config = fixtureConfig();
    config.anthropicAccountPool = { enabled: true, strategy: "round-robin" };
    const first = await resolveNativeOAuthBinding(config, { sessionKey: "fixture-session-a", model: "claude-sonnet-4-5" });
    const second = await resolveNativeOAuthBinding(config, { sessionKey: "fixture-session-b", model: "claude-sonnet-4-5" });
    expect(second.snapshot.accountId).not.toBe(first.snapshot.accountId);
    expect(nativeOAuthBindingIsCurrent(first)).toBe(true);
    const resumed = await resolveNativeOAuthBinding(config, { sessionKey: "fixture-session-a", model: "claude-sonnet-4-5" });
    expect(resumed.snapshot.accountId).toBe(first.snapshot.accountId);
    expect(nativeOAuthBindingIsCurrent(resumed)).toBe(true);
  });

  // A recovery serves one request; the session leaves a usable account only through the refusal path's move.
  test("a recovery candidate serves on its own credential and leaves a usable binding in place", async () => {
    const ids = await seed(2);
    const config = fixtureConfig();
    config.anthropicAccountPool = { enabled: true };
    const first = await resolveNativeOAuthBinding(config, { sessionKey: "fixture-session", model: "claude-sonnet-4-5" });
    const alternate = ids.find(id => id !== first.snapshot.accountId)!;
    const recovered = await resolveNativeOAuthBinding(config, { sessionKey: "fixture-session", model: "claude-sonnet-4-5", candidateAccountId: alternate, expectedRecoverySelection: captureOAuthAccountSelection("anthropic") });
    expect(recovered.snapshot.accountId).toBe(alternate);
    expect((await resolveNativeOAuthBinding(config, { sessionKey: "fixture-session", model: "claude-sonnet-4-5" })).snapshot.accountId).toBe(first.snapshot.accountId);
  });
});


describe("native pooled Messages dispatch", () => {
  test("shared quota 429 rebuilds from the source body with the replacement bearer and account UUID", async () => {
    const ids = await seed(2);
    const uuids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    for (const [index, id] of ids.entries()) await saveAccountCredential("anthropic", id, { ...credential(index), accountId: uuids[index] });
    const config = fixtureConfig();
    config.anthropicAccountPool = { enabled: true };
    config.providers.anthropic!.fetch = (async (input, init) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      if (sent.length === 1) return Response.json({ type: "error", error: { type: "rate_limit_error", message: "fixture quota" } }, {
        status: 429, headers: { "anthropic-ratelimit-unified-5h-status": "rejected", "retry-after": "30" },
      });
      return Response.json(MESSAGE);
    }) as typeof fetch;
    const metadata = { user_id: JSON.stringify({ account_uuid: uuids[0], session_id: "fixture-recovery-session" }) };
    const body = { ...BODY, output_config: { effort: "xhigh" }, stream: false, metadata, system: [{ type: "text", text: "fixture cache prefix", cache_control: { type: "ephemeral" } }] };
    const { response, row } = await send(config, body);
    expect(response.status).toBe(200);
    expect(row.protocolTrace?.mode).toBe("native");
    expect(row.requestedEffort).toBe("xhigh");
    expect(row.attempts).toHaveLength(2);
    expect(row.attempts!.map(attempt => attempt.requestedEffort)).toEqual(["xhigh", "xhigh"]);
    expect(sent).toHaveLength(2);
    expect(sent.map(entry => entry.headers.get("authorization"))).toEqual([`Bearer ${credential(0).access}`, `Bearer ${credential(1).access}`]);
    for (const [index, entry] of sent.entries()) {
      expect(entry.body.output_config).toEqual(body.output_config);
      expect(entry.headers.has("x-api-key")).toBe(false);
      expect(JSON.parse((entry.body.metadata as typeof metadata).user_id).account_uuid).toBe(uuids[index]);
      expect(entry.body.messages).toEqual(body.messages.map(message => message.role !== "assistant" ? message : { ...message, content: (message.content as Record<string, unknown>[]).map(block => block.type === "tool_use" ? { ...block, name: "custom_lookup" } : block) }));
      expect((entry.body.system as Record<string, unknown>[])[1]).toEqual({ ...body.system[0], cache_control: { type: "ephemeral", ttl: "1h" } });
    }
    expect(getAnthropicAccountHealthSnapshot(ids[0]!)).not.toBeNull();
    expect(JSON.parse(metadata.user_id).account_uuid).toBe(uuids[0]);
    expect(row.attempts?.[1]?.recoveryKinds).toEqual(["rate-limit-429"]);
  });

  test("account-refusal 403 rebuild is attributed as OAuth account recovery", async () => {
    await seed(2);
    const config = fixtureConfig();
    config.anthropicAccountPool = { enabled: true };
    config.providers.anthropic!.fetch = (async (input, init) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return sent.length === 1
        ? Response.json({ type: "error", error: { type: "permission_error", message: "Your account does not have access to Claude Code" } }, { status: 403 })
        : Response.json(MESSAGE);
    }) as typeof fetch;

    const { response, row } = await send(config, { ...BODY, stream: false });

    expect(response.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(row.attempts?.[1]?.recoveryKinds).toEqual(["oauth-account-403"]);
  });

  // Anthropic's 403 when the account's organization refuses subscription OAuth (recorded 2026-12-05).
  const orgRefusal = () => Response.json({ type: "error", error: { type: "permission_error",
    code: "oauth_not_allowed_for_organization", message: "OAuth authentication is currently not allowed for this organization." } }, { status: 403 });

  test("an organization OAuth refusal cools the account and moves the turn to another", async () => {
    const ids = await seed(2);
    const config = fixtureConfig();
    config.anthropicAccountPool = { enabled: true };
    config.providers.anthropic!.fetch = (async (input, init) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return sent.length === 1 ? orgRefusal() : Response.json(MESSAGE);
    }) as typeof fetch;

    const { response, row } = await send(config, { ...BODY, stream: false });

    expect(response.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.headers.get("authorization")).not.toBe(sent[0]!.headers.get("authorization"));
    expect(row.attempts?.[1]?.recoveryKinds).toEqual(["oauth-account-403"]);
    expect(getAnthropicAccountHealthSnapshot(ids[0]!)).not.toBeNull();
  });

  test("a terminal organization OAuth refusal records its upstream type and code", async () => {
    await seed(1);
    const config = fixtureConfig();
    config.providers.anthropic!.fetch = (async (input, init) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return orgRefusal();
    }) as typeof fetch;

    const { response, row } = await send(config, { ...BODY, stream: false });

    expect(response.status).toBe(403);
    expect(row).toMatchObject({ upstreamErrorType: "permission_error", upstreamErrorCode: "oauth_not_allowed_for_organization" });
  });

  test("two conversations retain sticky account routing after global selection moves", async () => {
    await seed(2);
    const config = fixtureConfig();
    config.anthropicAccountPool = { enabled: true, strategy: "round-robin" };
    for (const session of ["fixture-a", "fixture-b"]) {
      expect((await send(config, { ...BODY, stream: false }, { session_id: session })).response.status).toBe(200);
    }
    const activeAfterNewSession = captureOAuthAccountSelection("anthropic");
    expect((await send(config, { ...BODY, stream: false }, { session_id: "fixture-a" })).response.status).toBe(200);
    const bearers = sent.map(entry => entry.headers.get("authorization"));
    expect(bearers[0]).not.toBe(bearers[1]);
    expect(bearers[2]).toBe(bearers[0]);
    expect(captureOAuthAccountSelection("anthropic")).toEqual(activeAfterNewSession);
  });

  test("blank session_id retains affinity through the Claude Code session header", async () => {
    await seed(2);
    const config = fixtureConfig();
    config.anthropicAccountPool = { enabled: true, strategy: "round-robin" };
    for (const session of ["fallback-a", "fallback-b", "fallback-a"]) {
      expect((await send(config, { ...BODY, stream: false }, { session_id: " ", "x-claude-code-session-id": session })).response.status).toBe(200);
    }
    const bearers = sent.map(entry => entry.headers.get("authorization"));
    expect(bearers[0]).not.toBe(bearers[1]);
    expect(bearers[2]).toBe(bearers[0]);
  });

  test("strict model routes admit only their declared account", async () => {
    const ids = await seed(2);
    const config = fixtureConfig();
    config.anthropicAccountPool = { enabled: true, routes: [{ name: "fixture-route", match: "claude-sonnet-*", accounts: [ids[1]!] }] };
    const { response, row } = await send(config, { ...BODY, stream: false });
    expect(response.status).toBe(200);
    expect(row.protocolTrace?.mode).toBe("native");
    expect(sent.map(entry => entry.headers.get("authorization"))).toEqual([`Bearer ${credential(1).access}`]);
    await expect(resolveNativeOAuthBinding(config, { model: "claude-sonnet-4-5", candidateAccountId: ids[0], expectedRecoverySelection: captureOAuthAccountSelection("anthropic") })).rejects.toThrow("OAuth account selection changed");
  });

  test("an error inside a stream after assistant output never rotates or replays", async () => {
    await seed(2);
    const config = fixtureConfig();
    config.anthropicAccountPool = { enabled: true };
    config.providers.anthropic!.fetch = (async (input, init) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      const prefix = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { ...MESSAGE, content: [] } })}\n\nevent: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "fixture output" } })}\n\n`;
      return new Response(prefix + 'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"fixture quota"}}\n\n', { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const { response, text } = await send(config, { ...BODY, stream: true });
    expect(response.status).toBe(200);
    expect(text).toContain("fixture output");
    expect(text).toContain("rate_limit_error");
    expect(sent).toHaveLength(1);
  });

  test("a concurrent manual selection wins over a stale recovery candidate", async () => {
    const ids = await seed(3);
    const config = fixtureConfig();
    config.anthropicAccountPool = { enabled: true };
    const pending = resolveNativeOAuthBinding(config, { sessionKey: "fixture-manual-race", candidateAccountId: ids[1], expectedRecoverySelection: captureOAuthAccountSelection("anthropic") });
    await setActiveAccount("anthropic", ids[2]!);
    resetAnthropicRoutingForManualSelection(ids[2]!);
    const binding = await pending;
    expect(binding.snapshot.accountId).toBe(ids[2]!);
    expect(nativeOAuthBindingIsCurrent(binding)).toBe(true);
  });
});


describe("overlapping native pool dispatch", () => {
  test("queued conversations send their own affine bearer and body without global selection churn", async () => {
    await seed(2);
    const config = fixtureConfig();
    config.anthropicAccountPool = { enabled: true, strategy: "round-robin" };
    config.providers.anthropic!.requestPacing = { enabled: true, maxConcurrentRequests: 2 };
    const first = await resolveNativeOAuthBinding(config, { sessionKey: "fixture-overlap-a", model: "claude-sonnet-4-5" });
    const second = await resolveNativeOAuthBinding(config, { sessionKey: "fixture-overlap-b", model: "claude-sonnet-4-5" });
    const slots = await Promise.all([0, 1].map(() => waitForProviderRequestSlot("anthropic", config.providers.anthropic!, "claude-sonnet-4-5")));
    const bodyA = { ...BODY, stream: false, messages: [{ role: "user", content: "fixture conversation a" }] };
    const bodyB = { ...BODY, stream: false, messages: [{ role: "user", content: "fixture conversation b" }] };
    const pending = [send(config, bodyA, { session_id: "fixture-overlap-a" }), send(config, bodyB, { session_id: "fixture-overlap-b" })];
    let revision: string | undefined;
    try {
      for (let i = 0; i < 100 && providerRequestPacingStatus("anthropic", config.providers.anthropic!).queued < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
      expect(providerRequestPacingStatus("anthropic", config.providers.anthropic!).queued).toBe(2);
      revision = captureOAuthAccountSelection("anthropic")?.revision;
    } finally { slots.forEach(slot => slot.release()); }
    const results = await Promise.all(pending);
    expect(results.map(result => result.response.status)).toEqual([200, 200]);
    expect(sent).toHaveLength(2);
    for (const [body, binding] of [[bodyA, first], [bodyB, second]] as const) {
      const entry = sent.find(entry => JSON.stringify(entry.body.messages) === JSON.stringify(body.messages));
      expect(entry).toBeDefined();
      expect(entry!.headers.get("authorization")).toBe(`Bearer ${binding.snapshot.accessToken}`);
    }
    expect(captureOAuthAccountSelection("anthropic")?.revision).toBe(revision);
  });
});


test("a same-account retry does not replace a newer session binding or Active", async () => {
  const [first, newer] = await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  const sessionKey = "fixture-retry-reassigned";
  bindAnthropicSessionAffinity(sessionKey, first!);
  await setActiveAccount("anthropic", newer!);
  const sentBinding = await resolveNativeOAuthBinding(config, { sessionKey });
  expect(sentBinding.snapshot.accountId).toBe(first!);
  bindAnthropicSessionAffinity(sessionKey, newer!);
  const active = captureOAuthAccountSelection("anthropic");
  await expect(resolveNativeOAuthBinding(config, {
    sessionKey, candidateAccountId: first, previousAccountId: sentBinding.snapshot.accountId,
    expectedRecoverySelection: sentBinding.selection, expectedAffinityResetGeneration: sentBinding.affinityResetGeneration,
  })).rejects.toBeInstanceOf(NativeOAuthSelectionChangedError);
  expect(captureOAuthAccountSelection("anthropic")).toEqual(active);
  expect((await resolveNativeOAuthBinding(config, { sessionKey })).snapshot.accountId).toBe(newer!);
});

test("a reset during retry selection preserves the active account", async () => {
  const ids = await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  const binding = await resolveNativeOAuthBinding(config, { sessionKey: "fixture-reset-retry" });
  const pending = resolveNativeOAuthBinding(config, {
    sessionKey: binding.sessionKey, candidateAccountId: ids.find(id => id !== binding.snapshot.accountId),
    expectedRecoverySelection: binding.selection, expectedAffinityResetGeneration: binding.affinityResetGeneration,
  });
  const refusal = pending.then(() => null, (error: unknown) => error);
  expect(await resetAnthropicSessionAffinityConfirmed()).toBe(true);
  expect(await refusal).toBeInstanceOf(NativeOAuthSelectionChangedError);
  expect(captureOAuthAccountSelection("anthropic")).toEqual(binding.selection);
});

test("a reset during replacement lookup returns the original native Messages refusal", async () => {
  const ids = await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  let sends = 0;
  Object.assign(config.providers.anthropic!, { fetch: async () => {
    sends++;
    return Response.json({ type: "error", error: { type: "rate_limit_error", message: "Try again later" } }, {
      status: 429, headers: { "retry-after": "45", "request-id": "fixture-original-refusal" },
    });
  } });
  const routing = anthropicRoutingFor("anthropic");
  const lookup = routing.getAnthropicPoolAccessSnapshot;
  let reset = false;
  const spy = spyOn(routing, "getAnthropicPoolAccessSnapshot").mockImplementation(async id => {
    if (id === ids[1] && sends === 1) reset = await resetAnthropicSessionAffinityConfirmed();
    return lookup(id);
  });
  try {
    const result = await send(config, { ...BODY, stream: false }, { session_id: "fixture-reset-retry" });
    expect(reset).toBe(true);
    expect(result.response.status).toBe(429);
    expect(result.response.headers.get("retry-after")).toBe("45");
    expect(sends).toBe(1);
  } finally { spy.mockRestore(); }
});

test("manual selection before recovery resolution defeats a pre-wait candidate", async () => {
  const ids = await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  const expectedRecoverySelection = captureOAuthAccountSelection("anthropic");
  await setActiveAccount("anthropic", ids[1]!);
  resetAnthropicRoutingForManualSelection(ids[1]!);
  const binding = await resolveNativeOAuthBinding(config, {
    sessionKey: "fixture-before-resolve", candidateAccountId: ids[0], expectedRecoverySelection,
  });
  expect(binding.snapshot.accountId).toBe(ids[1]!);
  expect(nativeOAuthBindingIsCurrent(binding)).toBe(true);
});


test("manual override fences in-flight bindings, keeps a bound session on its account and steers an unbound one", async () => {
  const ids = await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  const bound = await resolveNativeOAuthBinding(config, { sessionKey: "fixture-manual-invalidation" });
  const unbound = await resolveNativeOAuthBinding(config);
  const alternate = ids.find(id => id !== bound.snapshot.accountId)!;
  await setActiveAccount("anthropic", alternate);
  resetAnthropicRoutingForManualSelection(alternate);
  expect(nativeOAuthBindingIsCurrent(bound)).toBe(false);
  expect(nativeOAuthBindingIsCurrent(unbound)).toBe(false);
  expect((await resolveNativeOAuthBinding(config, { sessionKey: "fixture-manual-invalidation" })).snapshot.accountId).toBe(bound.snapshot.accountId);
  expect((await resolveNativeOAuthBinding(config)).snapshot.accountId).toBe(alternate);
});

test("a manual switch while a native throttle waits leaves the session on its account", async () => {
  const ids = await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  config.providers.anthropic!.fetch = (async (input, init) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    if (sent.length === 1) {
      setTimeout(async () => {
        await setActiveAccount("anthropic", ids[1]!);
        resetAnthropicRoutingForManualSelection(ids[1]!);
      }, 20);
      return Response.json({ type: "error", error: { type: "rate_limit_error", message: "fixture throttle" } }, { status: 429, headers: { "retry-after": "0.3" } });
    }
    return Response.json(MESSAGE);
  }) as typeof fetch;
  const { response } = await send(config, { ...BODY, stream: false }, { session_id: "review-manual-race" });
  expect(response.status).toBe(200);
  expect(sent).toHaveLength(2);
  expect(sent[1]!.headers.get("authorization")).toBe(`Bearer ${credential(0).access}`);
});


test("two bound conversations can send together", async () => {
  await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true, strategy: "round-robin" };
  await send(config, { ...BODY, stream: false }, { session_id: "review-concurrent-a" });
  await send(config, { ...BODY, stream: false }, { session_id: "review-concurrent-b" });
  const statuses = await Promise.all(Array.from({ length: 10 }, (_, i) => send(config, { ...BODY, stream: false }, { session_id: i % 2 ? "review-concurrent-b" : "review-concurrent-a" })));
  expect(statuses.map(s => s.response.status)).toEqual(Array(10).fill(200));
});


test("a manual switch before native response headers leaves the session on its account", async () => {
  const ids = await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  config.providers.anthropic!.fetch = (async (input, init) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    if (sent.length === 1) {
      await setActiveAccount("anthropic", ids[1]!);
      resetAnthropicRoutingForManualSelection(ids[1]!);
      return Response.json({ type: "error", error: { type: "rate_limit_error", message: "fixture throttle" } }, { status: 429, headers: { "retry-after": "0.1" } });
    }
    return Response.json(MESSAGE);
  }) as typeof fetch;
  const { response } = await send(config, { ...BODY, stream: false }, { session_id: "review-headers-manual-race" });
  expect(response.status).toBe(200);
  expect(sent).toHaveLength(2);
  expect(sent[1]!.headers.get("authorization")).toBe(`Bearer ${credential(0).access}`);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test("manual ABA followed by renewed same-account affinity revokes the old binding", async () => {
  const ids = await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  const old = await resolveNativeOAuthBinding(config, { sessionKey: "fixture-aba" });
  await setActiveAccount("anthropic", ids[1]!);
  resetAnthropicRoutingForManualSelection(ids[1]!);
  await setActiveAccount("anthropic", old.snapshot.accountId);
  resetAnthropicRoutingForManualSelection(old.snapshot.accountId);
  const fresh = await resolveNativeOAuthBinding(config, { sessionKey: "fixture-aba" });
  expect(nativeOAuthBindingIsCurrent(fresh)).toBe(true);
  expect(nativeOAuthBindingIsCurrent(old)).toBe(false);
});

for (const fallback of [false, true]) test(`route change across binding await re-admits before affinity effects (fallback=${fallback})`, async () => {
  const ids = await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true, routes: [{ name: "fixture-route", match: "claude-sonnet-*", accounts: [ids[0]!] }] };
  const pending = resolveNativeOAuthBinding(config, { model: "claude-sonnet-4-5", sessionKey: "fixture-route-await" });
  config.anthropicAccountPool.routes = [{ name: "fixture-route", match: "claude-sonnet-*", accounts: fallback ? ["fixture-missing"] : [ids[1]!], fallback }];
  const binding = await pending;
  expect(binding.routeDecision).toMatchObject({ accounts: fallback ? ["fixture-missing"] : [ids[1]!], fallback });
  if (!fallback) expect(binding.snapshot.accountId).toBe(ids[1]);
  expect(anthropicSessionAffinitySizeForTests()).toBe(1);
  expect(nativeOAuthBindingIsCurrent(binding)).toBe(true);
  config.anthropicAccountPool.routes = [{ name: "fixture-route", match: "claude-sonnet-*", accounts: ["fixture-missing"] }];
  expect(nativeOAuthBindingIsCurrent(binding)).toBe(false);
});

test("malformed route after an asynchronous admission is a request error", async () => {
  await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  const pending = resolveNativeOAuthBinding(config, { model: "claude-sonnet-4-5" });
  config.anthropicAccountPool.routes = [{ name: "bad", match: "claude-sonnet-*", accounts: [] }];
  await expect(pending).rejects.toThrow("Invalid Anthropic model routes");
  expect(anthropicSessionAffinitySizeForTests()).toBe(0);
});

function mockPrimaryFamilyClaim(implementation: typeof familyQuota.claimAnthropicFamilyRevalidation) {
  const claim = mock(implementation);
  const resolve = familyQuota.anthropicModelQuotaFor;
  const factory = spyOn(familyQuota, "anthropicModelQuotaFor").mockImplementation(instance => {
    const facade = resolve(instance);
    return instance === "anthropic" ? { ...facade, claimAnthropicFamilyRevalidation: claim } : facade;
  });
  return { claim, restoreClaim: () => factory.mockRestore() };
}

test("denied family lease records no physical send and creates no spend journal", async () => {
  await seed(1);
  const { claim: denied, restoreClaim } = mockPrimaryFamilyClaim(() => null);
  try {
    const { response, row } = await send(fixtureConfig(), { ...BODY, stream: false });
    expect(response.status).toBe(429);
    expect(denied).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(0);
    expect(row.attempts?.reduce((sum, attempt) => sum + attempt.sendCount, 0) ?? 0).toBe(0);
    expect(existsSync(join(home, "spend-ledger.jsonl"))).toBe(false);
  } finally { restoreClaim(); }
});

test("family lease is released on physical transport failure", async () => {
  await seed(1);
  let releases = 0;
  const { claim: claimed, restoreClaim } = mockPrimaryFamilyClaim(() => () => { releases++; });
  const config = fixtureConfig();
  config.providers.anthropic!.fetch = (async () => { throw new Error("fixture transport failed"); }) as typeof fetch;
  try {
    const { response } = await send(config, { ...BODY, stream: false });
    expect(response.status).toBe(502);
    expect(claimed).toHaveBeenCalledTimes(1);
    expect(releases).toBe(1);
  } finally { restoreClaim(); }
});

test("refusal cancellation starts before replacement selection without awaiting deferred disposal", async () => {
  const ids = await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  const cancellationFinished = deferred<void>();
  let cancelled = false;
  let selectedAtCancellation: string | undefined;
  config.providers.anthropic!.fetch = (async (input, init) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    if (sent.length > 1) {
      expect(cancelled).toBe(true);
      return Response.json(MESSAGE);
    }
    return new Response(new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
        selectedAtCancellation = captureOAuthAccountSelection("anthropic")?.accountId;
        return cancellationFinished.promise;
      },
    }), { status: 429, headers: { "anthropic-ratelimit-unified-5h-status": "rejected", "retry-after": "30" } });
  }) as typeof fetch;
  try {
    expect((await send(config, { ...BODY, stream: false })).response.status).toBe(200);
    expect(selectedAtCancellation).toBe(ids[0]);
    expect(sent).toHaveLength(2);
  } finally { cancellationFinished.resolve(); }
});

test("late replaced sending credential cannot attribute refusal to its replacement", async () => {
  const ids = await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  config.providers.anthropic!.fetch = (async (input, init) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    await saveAccountCredential("anthropic", ids[0]!, { ...credential(0), access: "fixture-new-generation", accountId: "fixture-new-uuid" });
    return Response.json({ type: "error", error: { type: "permission_error", message: "Your account does not have access to Claude Code" } }, { status: 403 });
  }) as typeof fetch;
  const { response } = await send(config, { ...BODY, stream: false });
  expect(response.status).toBe(403);
  expect(sent).toHaveLength(1);
  expect(getAnthropicAccountHealthSnapshot(ids[0]!)).toBeNull();
  expect(getAnthropicAccountHealthSnapshot(ids[1]!)).toBeNull();
});

test("shared quota exhaustion is bounded and never resends an already-tried alternate", async () => {
  await seed(5);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  config.providers.anthropic!.fetch = (async (input, init) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return Response.json({ type: "error", error: { type: "rate_limit_error", message: "fixture quota" } }, {
      status: 429, headers: { "anthropic-ratelimit-unified-5h-status": "rejected", "retry-after": "30" },
    });
  }) as typeof fetch;
  const { response } = await send(config, { ...BODY, stream: false });
  expect(response.status).toBe(429);
  expect(sent.length).toBeLessThanOrEqual(4);
  expect(new Set(sent.map(entry => entry.headers.get("authorization"))).size).toBe(sent.length);
});

test("a pool whose every account refuses on spent quota answers the usage limit and its reset (#6991 parity)", async () => {
  await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  const resetSeconds = Math.floor(Date.now() / 1000) + 7_200;
  config.providers.anthropic!.fetch = (async (input, init) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return Response.json({ type: "error", error: { type: "rate_limit_error", message: "fixture window spent" } }, {
      status: 429,
      headers: {
        "anthropic-ratelimit-unified-7d-status": "rejected", "anthropic-ratelimit-unified-7d-reset": String(resetSeconds),
        "retry-after": "7200", "request-id": "req_fixture_spent",
      },
    });
  }) as typeof fetch;
  const { response, text, row } = await send(config, { ...BODY, stream: false });
  expect(response.status).toBe(429);
  expect(sent).toHaveLength(2);
  expect(JSON.parse(text).error).toMatchObject({
    type: "rate_limit_error",
    message: "Every account that can serve this model has reached its usage limit. Wait for a reset or choose another model (retry in ~2h).",
  });
  expect(text.length).toBeGreaterThan(0); expect(text).not.toContain(new Date(resetSeconds * 1000).toISOString().replace(".000Z", "Z"));
  expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(7_000);
  // The reset is hours away, so Claude Code is told not to retry.
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect(response.headers.get("request-id")).toBeNull();
  expect(row.protocolTrace?.mode).toBe("native");
});

test("a pool whose every account refuses on a spent Fable window advises the Fable reset, not the 30-minute revalidation", async () => {
  await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  const resetSeconds = Math.floor(Date.now() / 1000) + 3 * 86_400;
  config.providers.anthropic!.fetch = (async (input, init) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return Response.json({ type: "error", error: { type: "rate_limit_error", message: "fixture fable spent" } }, {
      status: 429,
      headers: { "anthropic-ratelimit-unified-7d_oi-status": "rejected", "anthropic-ratelimit-unified-7d_oi-reset": String(resetSeconds) },
    });
  }) as typeof fetch;
  await send(config, { ...BODY, model: "claude-fable-5-2", stream: false });
  const { response, text } = await send(config, { ...BODY, model: "claude-fable-5-2", stream: false });
  expect(response.status).toBe(429);
  expect(JSON.parse(text).error.message).toBe("Every account that can serve Fable has reached its Fable usage limit; other Claude models (such as Opus or Sonnet) still have capacity. Wait for a reset or switch models (retry in ~3d).");
  expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(2 * 86_400);
});

test("a pool usage limit that resets within five minutes stays retryable", async () => {
  await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  const resetSeconds = Math.floor(Date.now() / 1000) + 120;
  config.providers.anthropic!.fetch = (async (input, init) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return Response.json({ type: "error", error: { type: "rate_limit_error", message: "fixture window spent" } }, {
      status: 429,
      headers: {
        "anthropic-ratelimit-unified-7d-status": "rejected", "anthropic-ratelimit-unified-7d-reset": String(resetSeconds),
        "retry-after": "120",
      },
    });
  }) as typeof fetch;
  const { response } = await send(config, { ...BODY, stream: false });
  expect(response.status).toBe(429);
  expect(response.headers.get("x-should-retry")).toBeNull();
});

test("family lease releases when spend admission refuses without a physical send", async () => {
  await seed(1);
  const config = fixtureConfig();
  let releases = 0;
  const { claim: claimed, restoreClaim } = mockPrimaryFamilyClaim(() => () => { releases++; });
  configureSharedSpendLedger(spendPolicyFromConfig({ pool: { maxTokens: 1 } }));
  try {
    const { response, row } = await send(config, { ...BODY, stream: false });
    expect(response.status).toBe(429);
    expect(claimed).toHaveBeenCalledTimes(1);
    expect(releases).toBe(1);
    expect(sent).toHaveLength(0);
    expect(row.attempts?.reduce((sum, attempt) => sum + attempt.sendCount, 0) ?? 0).toBe(0);
  } finally {
    restoreClaim();
    configureSharedSpendLedger(DEFAULT_SPEND_RESERVATION_POLICY);
  }
});

test("family lease releases when cancellation arrives at admission before accounting", async () => {
  await seed(1);
  const config = fixtureConfig();
  const controller = new AbortController();
  let releases = 0;
  const { claim: claimed, restoreClaim } = mockPrimaryFamilyClaim(() => {
    controller.abort(new Error("fixture cancellation"));
    return () => { releases++; };
  });
  try {
    const { response, row } = await send(config, { ...BODY, stream: false }, {}, controller.signal);
    expect(response.status).toBe(499);
    expect(claimed).toHaveBeenCalledTimes(1);
    expect(releases).toBe(1);
    expect(sent).toHaveLength(0);
    expect(row.attempts?.reduce((sum, attempt) => sum + attempt.sendCount, 0) ?? 0).toBe(0);
    expect(existsSync(join(home, "spend-ledger.jsonl"))).toBe(false);
  } finally { restoreClaim(); }
});

test("a late UUID-only replacement cannot receive the sender's refusal attribution", async () => {
  const ids = await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true };
  config.providers.anthropic!.fetch = (async (input, init) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    const previous = getAccountCredential("anthropic", ids[0]!)!;
    await saveAccountCredential("anthropic", ids[0]!, { ...previous, accountId: "fixture-replaced-uuid" });
    return Response.json({ type: "error", error: { type: "permission_error", message: "Your account does not have access to Claude Code" } }, { status: 403 });
  }) as typeof fetch;
  expect((await send(config, { ...BODY, stream: false })).response.status).toBe(403);
  expect(sent).toHaveLength(1);
  expect(getAnthropicAccountHealthSnapshot(ids[0]!)).toBeNull();
  expect(getAnthropicAccountHealthSnapshot(ids[1]!)).toBeNull();
});

test("malformed native model routes answer 400 rather than an authentication refusal", async () => {
  await seed(2);
  const config = fixtureConfig();
  config.anthropicAccountPool = { enabled: true, routes: [{ name: "bad", match: "claude-sonnet-*", accounts: [] }] };
  const { response, text } = await send(config, { ...BODY, stream: false });
  expect(response.status).toBe(400);
  expect(JSON.parse(text).error.type).toBe("invalid_request_error");
  expect(sent).toHaveLength(0);
});

describe("strict Messages OAuth public HTTP transport", () => {
  type Captured = { path: string; search: string; headers: Headers; bytes: Uint8Array };
  let proxy: ReturnType<typeof import("../../src/server").startServer> | undefined;
  let upstream: ReturnType<typeof Bun.serve> | undefined;
  let previousClaude: string | undefined;
  let previousCodex: string | undefined;
  let captured: Captured[];
  let config: OcxConfig;
  const encode = (text: string) => new TextEncoder().encode(text);
  const raw = String.raw`{ "model":"claude-sonnet-4-5", "max_tokens":64, "stream":false,
 "system":"caller-owned system", "metadata":{"user_id":"caller-owned","future":-0},
 "tools":[{"name":"custom.lookup","input_schema":{"type":"object","future":[]}}],
 "messages":[{"role":"assistant","content":[{"type":"thinking","thinking":"opaque","signature":"sig+/==\u0061"},
 {"type":"tool_use","id":"tool/id:1","name":"custom.lookup","input":{"future":1e+02}}]},
 {"role":"user","content":[{"type":"tool_result","tool_use_id":"tool/id:1","content":"done"}]}],
 "future":{"large":9007199254740993,"dup":1,"dup":2} }`;
  const answer = encode('{ "id":"msg_strict_oauth", "type":"message", "role":"assistant", "model":"upstream-model", "content":[{"type":"tool_use","id":"tool/id:2","name":"custom.lookup","input":{"future":-0}}], "stop_reason":"tool_use", "usage":{"input_tokens":9,"output_tokens":4} }');

  beforeEach(() => {
    captured = [];
    previousClaude = process.env.CLAUDE_CONFIG_DIR;
    previousCodex = process.env.CODEX_HOME;
    process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
    process.env.CODEX_HOME = join(home, "codex");
    mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
    mkdirSync(process.env.CODEX_HOME, { recursive: true });
    writeFileSync(join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json"), JSON.stringify({ claudeAiOauth: {
      accessToken: "synthetic-unused-cli-access", refreshToken: "synthetic-unused-cli-refresh", expiresAt: Date.now() + 3_600_000,
    } }));
    // Canonical OAuth destinations are intercepted only at the physical executor, AFTER the
    // production integrity check. Native fetch is called exclusively with these fixture origins.
    globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === proxy?.url.origin || url.origin === upstream?.url.origin) return originalFetch(input, init);
      if (upstream && url.origin === "https://api.anthropic.com"
        && ["/v1/messages", "/v1/messages/count_tokens"].includes(url.pathname)) {
        return originalFetch(new URL(url.pathname + url.search, upstream.url), init);
      }
      unexpectedFetches++;
      throw new Error("strict OAuth fixture blocked unexpected network");
    }, { preconnect(input: Parameters<typeof fetch.preconnect>[0]) {
      const origin = new URL(String(input)).origin;
      if (origin === proxy?.url.origin || origin === upstream?.url.origin || origin === "https://api.anthropic.com") return;
      unexpectedFetches++;
      throw new Error("strict OAuth fixture blocked unexpected preconnect");
    } }) as typeof fetch;
  });

  afterEach(async () => {
    try {
      await proxy?.stop(true); proxy = undefined;
      await upstream?.stop(true); upstream = undefined;
      await drainAndRemoveFixtureRoots({ roots: [], restoreEnvironment() {} });
    } finally {
      clearComboRecallForTests();
      if (previousClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousClaude;
      if (previousCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodex;
    }
  });

  async function launch(reply: (request: Captured) => Response | Promise<Response> = request => new Response(
    request.path.endsWith("count_tokens") ? encode('{ "input_tokens":731, "future":-0 }') : answer,
    { headers: { "content-type": "application/json", "request-id": "req_oauth_strict" } }),
  configure: (config: OcxConfig) => void = () => {}) {
    upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      const url = new URL(req.url);
      const entry = { path: url.pathname, search: url.search, headers: req.headers, bytes: new Uint8Array(await req.arrayBuffer()) };
      captured.push(entry);
      return reply(entry);
    } });
    config = {
      port: 0, hostname: "127.0.0.1", defaultProvider: "anthropic", anthropicAccountPool: { enabled: true },
      providers: { anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth",
        models: ["claude-sonnet-4-5"], liveModels: false } },
      protocols: { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: true } },
      clientIntegrations: { codex: false }, checkForUpdates: false, syncResumeHistory: false,
      claudeCode: { strictPassthrough: true, intercept: { enabled: false } },
    } as OcxConfig;
    configure(config);
    saveMessagesListenerConfig(config);
    proxy = (await import("../../src/server")).startServer(0);
  }

  function post(path = "/v1/messages", body = raw, signal?: AbortSignal, headers: Record<string, string> = {}) {
    return fetch(new URL(path + "?beta=true&future=a%2Fb&future=a+b", proxy!.url), {
      method: "POST", body: encode(body), signal, decompress: false, headers: {
        "content-type": "application/json", "authorization": "Bearer fixture-caller-token", "x-api-key": "fixture-caller-key",
        "anthropic-beta": "future-beta-2099", "anthropic-version": "2099-01-01", ...headers,
      },
    });
  }

  for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
    test(`strict OAuth selection only changes auth for ${path}`, async () => {
      const ids = await seed(2);
      await setAccountPaused("anthropic", ids[0]!, true);
      await launch();
      const session = `strict-session-${crypto.randomUUID()}`;
      const response = await post(path, raw, undefined, { session_id: " ", "x-claude-code-session-id": session });
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(path.endsWith("count_tokens")
        ? encode('{ "input_tokens":731, "future":-0 }') : answer);
      expect(response.headers.get("request-id")).toBe("req_oauth_strict");
      expect(captured).toHaveLength(1);
      expect(captured[0]!.bytes).toEqual(encode(raw));
      expect(captured[0]!.path).toBe(path);
      expect(captured[0]!.search).toBe("?beta=true&future=a%2Fb&future=a+b");
      expect(captured[0]!.headers.get("authorization")).toBe(`Bearer ${credential(1).access}`);
      expect(captured[0]!.headers.has("x-api-key")).toBe(false);
      expect(captured[0]!.headers.get("anthropic-beta")).toBe("future-beta-2099");
      expect(captured[0]!.headers.get("anthropic-version")).toBe("2099-01-01");
      expect(captured[0]!.headers.get("x-claude-code-session-id")).toBe(session);
      if (!path.endsWith("count_tokens")) {
        const key = new Bun.CryptoHasher("sha256").update(session).digest("hex").slice(0, 32);
        expect(getRequestLogEntries().find(row => row.conversationId === key))
          .toMatchObject({ status: 200, provider: formatAnthropicProviderForLog("anthropic", ids[1]) });
      }
    });

    for (const status of [401, 429]) test(`strict OAuth ${status} on ${path} does not refresh or fail over`, async () => {
      await seed(2);
      const bytes = encode('{ "type":"error", "error":{"type":"rate_limit_error","message":"synthetic refusal"}, "future":-0 }');
      await launch(() => new Response(bytes, { status, headers: { "content-type": "application/json", "retry-after": "17" } }));
      const response = await post(path);
      expect(response.status).toBe(status);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      expect(response.headers.get("retry-after")).toBe("17");
      expect(captured).toHaveLength(1);
      expect(captured[0]!.bytes).toEqual(encode(raw));
      // The file-level unexpected-fetch assertion also detects attempted OAuth refresh/usage I/O.
    });

    test(`strict OAuth all paused refuses ${path} without sending`, async () => {
      const ids = await seed(2);
      for (const id of ids) await setAccountPaused("anthropic", id, true);
      await launch();
      const response = await post(path);
      await response.arrayBuffer();
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(captured).toHaveLength(0);
    });
  }

  for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
    for (const kind of ["revoked", "entitlement", "shared-quota", "transient-rate"] as const) {
      // A generation request refused on shared quota (T1) or by an account refusal (T11) is answered with a retryable hold.
      if ((kind === "shared-quota" || kind === "entitlement") && !path.endsWith("count_tokens")) continue;
      test(`strict gzip ${kind} settles the sticky account only for the next request on ${path}`, async () => {
        await seed(2);
        const status = kind === "revoked" ? 401 : kind === "entitlement" ? 403 : 429;
        const payload = { type: "error", error: {
          type: status === 401 ? "authentication_error" : status === 403 ? "permission_error" : "rate_limit_error",
          message: kind === "revoked" ? "OAuth access token has been revoked."
            : kind === "entitlement" ? "Your Claude subscription has expired." : "fixture throttle",
        } };
        const bytes = gzipSync(JSON.stringify(payload));
        await launch(() => captured.length === 2 ? new Response(bytes, { status, headers: {
          "content-type": "application/json", "content-encoding": "gzip", "retry-after": "60",
          ...(kind === "shared-quota" ? { "anthropic-ratelimit-unified-5h-status": "rejected" } : {}),
        } }) : new Response(answer, { headers: { "content-type": "application/json" } }));
        const sticky = { "x-claude-code-session-id": "fixture-strict-sticky", "accept-encoding": "gzip" };
        const warm = await post(path, raw, undefined, sticky);
        expect(warm.status).toBe(200); await warm.arrayBuffer();
        const refused = await post(path, raw, undefined, sticky);
        expect(refused.status).toBe(status);
        expect(refused.headers.get("content-encoding")).toBe("gzip");
        expect(new Uint8Array(await refused.arrayBuffer())).toEqual(new Uint8Array(bytes));
        expect(captured).toHaveLength(2); // No replay of the refused request.
        const firstBearer = captured[0]!.headers.get("authorization");
        expect(captured[1]!.headers.get("authorization")).toBe(firstBearer);
        const next = await post(path, raw, undefined, sticky);
        expect(next.status).toBe(200); await next.arrayBuffer();
        expect(captured).toHaveLength(3);
        expect(captured[2]!.headers.get("authorization")).not.toBe(firstBearer);
        for (const entry of captured) expect(entry.bytes).toEqual(encode(raw));
      });
    }
  }

  for (const [encoding, compress] of [
    ["gzip", gzipSync], ["br", brotliCompressSync], ["deflate", deflateSync], ["zstd", zstdCompressSync],
  ] as const) test(`strict ${encoding} permanent refusal still observes opt-in auto-pause`, async () => {
    const [id] = await seed(1);
    const bytes = compress(encode('{"type":"error","error":{"type":"permission_error","message":"Your Claude subscription has expired."}}'));
    await launch(() => new Response(bytes, { status: 403,
      headers: { "content-type": "application/json", "content-encoding": encoding } }), cfg => {
      cfg.providers.anthropic!.accountAutoPause = { enabled: true, consecutiveFailures: 1 };
    });
    const response = await post("/v1/messages", raw, undefined, { "accept-encoding": encoding });
    expect(response.status).toBe(403);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(bytes));
    expect(captured).toHaveLength(1);
    expect(getAccountSet("anthropic")!.accounts.find(account => account.id === id)?.paused).toBe(true);
  });

  for (const malformed of [false, true]) test(`strict gzip incomplete/over-limit evidence cannot pause or cool an account (malformed=${malformed})`, async () => {
    const [id] = await seed(1);
    const payload = JSON.stringify({ type: "error", error: {
      type: "permission_error", message: "Your Claude subscription has expired.",
    }, padding: "x".repeat(70_000) });
    const bytes = malformed ? encode("not a gzip stream") : gzipSync(payload);
    await launch(() => new Response(bytes, { status: 403,
      headers: { "content-type": "application/json", "content-encoding": "gzip" } }), cfg => {
      cfg.providers.anthropic!.accountAutoPause = { enabled: true, consecutiveFailures: 1 };
    });
    const response = await post();
    expect(response.status).toBe(403);
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(await response.text()).toBe("Upstream diagnostic withheld");
    expect(captured).toHaveLength(1);
    expect(getAccountSet("anthropic")!.accounts.find(account => account.id === id)?.paused).not.toBe(true);
    expect(getAnthropicAccountHealthSnapshot(id!)).toBeNull();
  });

  for (const path of ["/strict/v1/messages", "/strict/v1/messages/count_tokens"]) {
    test(`explicit strict requests accumulate the default auto-pause threshold on ${path}`, async () => {
      const [id] = await seed(1);
      const bytes = gzipSync('{"type":"error","error":{"type":"permission_error","message":"Your Claude subscription has expired."}}');
      await launch(() => new Response(bytes, { status: 403, headers: { "content-encoding": "gzip" } }), cfg => {
        cfg.claudeCode!.strictPassthrough = false;
        cfg.anthropicAccountPool = { enabled: false };
        cfg.providers.anthropic!.accountAutoPause = { enabled: true };
      });
      for (const paused of [false, true]) {
        const response = await post(path);
        expect(response.status).toBe(403);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(bytes));
        expect(getAccountSet("anthropic")!.accounts.find(account => account.id === id)?.paused === true).toBe(paused);
      }
      expect(captured).toHaveLength(2);
    });
  }

  for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
    test(`explicit strict preserves caller headers when ordinary ${path} remains translated`, async () => {
      await seed(1);
      await launch(undefined, cfg => { cfg.claudeCode!.strictPassthrough = false; });
      const response = await post(`/strict${path}`, raw, undefined, { "x-session-id": "fixture-caller-session" });
      expect(response.status).toBe(200); await response.arrayBuffer();
      expect(captured).toHaveLength(1);
      expect(captured[0]!.headers.has("session_id")).toBe(false);
      expect(captured[0]!.headers.get("x-session-id")).toBe("fixture-caller-session");
      expect(captured[0]!.bytes).toEqual(encode(raw));
    });
  }

  describe("a quota-refused generation request while another account can serve", () => {
    const refusalBytes = encode('{"type":"error","error":{"type":"rate_limit_error","message":"synthetic usage limit"}}');
    const quotaHeaders = (): Record<string, string> => ({
      "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": String(Math.floor(Date.now() / 1000) + 7_200),
      "retry-after": "7200",
    });
    const familyHeaders = (): Record<string, string> => ({
      "content-type": "application/json", "anthropic-ratelimit-unified-7d_oi-status": "rejected",
      "anthropic-ratelimit-unified-7d_oi-reset": String(Math.floor(Date.now() / 1000) + 7_200), "retry-after": "7200",
    });
    const served = () => new Response(answer, { headers: { "content-type": "application/json" } });
    const bearerOf = (index: number) => `Bearer ${credential(index).access}`;
    const bearers = () => captured.map(entry => entry.headers.get("authorization"));
    const asSession = (session: string, body = raw, path = "/v1/messages") => post(path, body, undefined, { "x-claude-code-session-id": session });
    const ratelimitHeaderNames = (response: Response) => [...response.headers.keys()].filter(name => name.startsWith("anthropic-ratelimit-"));
    const expectRetryableHold = async (response: Response) => {
      expect(response.status).toBe(429);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("content-encoding")).toBeNull();
      expect(response.headers.get("retry-after")).toBe("1");
      expect(response.headers.get("x-should-retry")).toBeNull();
      expect(ratelimitHeaderNames(response)).toEqual([]);
      const envelope = await response.json() as { type: string; error: { type: string; message: string } };
      expect(Object.keys(envelope).sort()).toEqual(["error", "type"]);
      expect(envelope.type).toBe("error");
      expect(envelope.error.type).toBe("rate_limit_error");
      expect(envelope.error.message.length).toBeGreaterThan(0);
    };
    const forwardedUnchanged = async (response: Response, bytes: Uint8Array, headers: Record<string, string>) => {
      expect(response.status).toBe(429);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      for (const [headerName, value] of Object.entries(headers)) expect(response.headers.get(headerName)).toBe(value);
    };

    // Anthropic's 403 when the account's organization refuses subscription OAuth (recorded 2026-12-05).
    const orgRefusalBytes = encode('{"type":"error","error":{"type":"permission_error","code":"oauth_not_allowed_for_organization","message":"OAuth authentication is currently not allowed for this organization."}}');
    const orgRefused = () => new Response(orgRefusalBytes, { status: 403, headers: { "content-type": "application/json" } });

    test("T11: an organization OAuth refusal is answered with the retryable hold and the retry is served by another account", async () => {
      const [refusedId] = await seed(2);
      let refusing = false;
      await launch(entry => entry.headers.get("authorization") === bearerOf(0) && refusing ? orgRefused() : served());
      const session = "fixture-org-refusal";
      const warm = await asSession(session);
      expect(warm.status).toBe(200); await warm.arrayBuffer();
      refusing = true;
      const refused = await asSession(session);
      await expectRetryableHold(refused);
      const heldLines = logs.lines("warn").filter(line => line.includes("upstream failure") && line.includes("status=429"));
      expect(heldLines).toHaveLength(1);
      expect(heldLines[0]).toContain("code=account_refusal_retry");
      expect(getAnthropicAccountHealthSnapshot(refusedId!)).not.toBeNull();
      const retry = await asSession(session);
      expect(retry.status).toBe(200); await retry.arrayBuffer();
      expect(bearers()).toEqual([bearerOf(0), bearerOf(0), bearerOf(1)]);
    });

    test("T12: an organization OAuth refusal with no account to serve the retry is forwarded unchanged with its type and code logged", async () => {
      const [refusedId] = await seed(1);
      await launch(() => orgRefused());
      const refused = await asSession("fixture-org-refusal-alone");
      expect(refused.status).toBe(403);
      expect(new Uint8Array(await refused.arrayBuffer())).toEqual(orgRefusalBytes);
      const lines = logs.lines("warn").filter(line => line.includes("upstream failure"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("status=403 type=permission_error code=oauth_not_allowed_for_organization");
      expect(getRequestLogEntries().findLast(row => row.status === 403)).toMatchObject({ upstreamErrorType: "permission_error", upstreamErrorCode: "oauth_not_allowed_for_organization" });
      expect(getAccountSet("anthropic")!.accounts.find(account => account.id === refusedId)?.paused).not.toBe(true);
    });

    test("T1: a streamed, gzip-refused turn is answered with a clean retryable hold and the retry is served by another account", async () => {
      await seed(2);
      let refusing = false;
      const gzipRefusal = gzipSync(refusalBytes);
      await launch(entry => entry.headers.get("authorization") === bearerOf(0) && refusing
        ? new Response(gzipRefusal, { status: 429, headers: { ...quotaHeaders(), "content-encoding": "gzip", "request-id": "req_upstream_sentinel",
          "anthropic-ratelimit-unified-reset": "1790913600", "x-test-upstream": "sentinel" } })
        : served());
      const session = "fixture-quota-retry";
      const streamed = raw.replace('"stream":false', '"stream":true');
      const warm = await asSession(session, streamed);
      expect(warm.status).toBe(200); await warm.arrayBuffer();
      refusing = true;
      const refused = await asSession(session, streamed);
      expect(captured).toHaveLength(2);
      expect(refused.headers.get("request-id")).toBeNull();
      expect(refused.headers.get("x-test-upstream")).toBeNull();
      await expectRetryableHold(refused);
      const heldLines = logs.lines("warn").filter(line => line.includes("upstream failure") && line.includes("status=429"));
      expect(heldLines).toHaveLength(1);
      expect(heldLines[0]).toContain("code=account_quota_retry");
      expect(bearers()).toEqual([bearerOf(0), bearerOf(0)]);
      const key = new Bun.CryptoHasher("sha256").update(session).digest("hex").slice(0, 32);
      expect(getRequestLogEntries().find(row => row.conversationId === key && row.status === 429)).toMatchObject({ errorCode: "account_quota_retry" });
      for (const turn of [3, 4]) {
        const retry = await asSession(session, streamed);
        expect(retry.status).toBe(200); await retry.arrayBuffer();
        expect(bearers()[turn - 1]).toBe(bearerOf(1));
      }
      expect(captured[2]!.bytes).toEqual(captured[1]!.bytes);
      expect(captured).toHaveLength(4);
    });

    for (const [name, pool] of [["the only other account is paused", 2], ["a one-account pool", 1]] as const) {
      test(`T2: with no account to serve the retry (${name}) the upstream refusal is forwarded unchanged`, async () => {
        const ids = await seed(pool);
        if (pool === 2) await setAccountPaused("anthropic", ids[1]!, true);
        const headers = quotaHeaders();
        await launch(() => new Response(refusalBytes, { status: 429, headers }));
        const response = await asSession("fixture-quota-exhausted");
        expect(response.status).toBe(429);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(refusalBytes);
        for (const [headerName, value] of Object.entries(headers).filter(([headerName]) => headerName.startsWith("anthropic-ratelimit-"))) {
          expect(response.headers.get(headerName)).toBe(value);
        }
        expect(response.headers.get("retry-after")).toBe("7200");
        expect(captured).toHaveLength(1);
      });
    }

    test("T3: a recognized family-only refusal moves its session on, and a Sonnet session on the same account stays", async () => {
      await seed(2);
      const fable = raw.replace("claude-sonnet-4-5", "claude-fable-5-1");
      await launch(entry => entry.headers.get("authorization") === bearerOf(0) && new TextDecoder().decode(entry.bytes).includes("claude-fable-5-1")
        ? new Response(refusalBytes, { status: 429, headers: familyHeaders() }) : served(),
      cfg => { cfg.providers.anthropic!.models = ["claude-sonnet-4-5", "claude-fable-5-1"]; });
      const sonnetWarm = await asSession("fixture-family-sonnet");
      expect(sonnetWarm.status).toBe(200); await sonnetWarm.arrayBuffer();
      await expectRetryableHold(await asSession("fixture-family-fable", fable));
      const retry = await asSession("fixture-family-fable", fable);
      expect(retry.status).toBe(200); await retry.arrayBuffer();
      const sonnetAgain = await asSession("fixture-family-sonnet");
      expect(sonnetAgain.status).toBe(200); await sonnetAgain.arrayBuffer();
      expect(bearers()).toEqual([bearerOf(0), bearerOf(0), bearerOf(1), bearerOf(0)]);
    });

    test("T4: ten sessions refused together each get the retryable hold and none is retried on the refusing account", async () => {
      await seed(2);
      let refusing = false;
      let arrivals = 0;
      let releaseBurst!: () => void;
      const everyoneArrived = new Promise<void>(resolve => { releaseBurst = resolve; });
      await launch(async entry => {
        if (!refusing || entry.headers.get("authorization") !== bearerOf(0)) return served();
        if (++arrivals === 10) releaseBurst();
        await Promise.race([everyoneArrived, new Promise(resolve => setTimeout(resolve, 5_000))]);
        return new Response(refusalBytes, { status: 429, headers: quotaHeaders() });
      });
      const sessions = Array.from({ length: 10 }, (_, index) => `fixture-burst-${index}`);
      for (const session of sessions) { const warm = await asSession(session); expect(warm.status).toBe(200); await warm.arrayBuffer(); }
      expect(new Set(bearers())).toEqual(new Set([bearerOf(0)]));
      refusing = true;
      const sentBeforeWave = captured.length;
      for (const response of await Promise.all(sessions.map(session => asSession(session)))) await expectRetryableHold(response);
      refusing = false;
      expect(bearers().slice(sentBeforeWave)).toEqual(Array(10).fill(bearerOf(0)));
      const sentBeforeRetries = captured.length;
      for (const response of await Promise.all(sessions.map(session => asSession(session)))) { expect(response.status).toBe(200); await response.arrayBuffer(); }
      expect(bearers().slice(sentBeforeRetries)).toEqual(Array(10).fill(bearerOf(1)));
    });

    test("T6: a family-only refusal for a model with no family hold leaves the sender admissible and is forwarded unchanged", async () => {
      const ids = await seed(2);
      // Without a Retry-After the settlement strikes the sender but sets no admission pause, and only a Fable family is held.
      const { "retry-after": _omitted, ...headers } = familyHeaders();
      await launch(() => new Response(refusalBytes, { status: 429, headers }));
      const response = await asSession("fixture-family-unheld");
      expect(response.status).toBe(429);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(refusalBytes);
      for (const [headerName, value] of Object.entries(headers)) expect(response.headers.get(headerName)).toBe(value);
      expect(captured).toHaveLength(1);
      expect(anthropicRoutingFor("anthropic").getEligibleAnthropicAccounts(Date.now(), "claude-sonnet-4-5")).toContain(ids[0]!);
    });

    test("T7: a refusal the settlement could not record (the sending credential was replaced) is forwarded unchanged", async () => {
      const ids = await seed(2);
      const headers = quotaHeaders();
      await launch(async entry => {
        if (entry.headers.get("authorization") === bearerOf(0)) await saveAccountCredential("anthropic", ids[0]!, { ...credential(0), access: "synthetic-replacement-access" });
        return new Response(refusalBytes, { status: 429, headers });
      });
      const response = await asSession("fixture-unrecorded");
      expect(response.status).toBe(429);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(refusalBytes);
      for (const [headerName, value] of Object.entries(headers)) expect(response.headers.get(headerName)).toBe(value);
      expect(captured).toHaveLength(1);
      expect(getAnthropicAccountHealthSnapshot(ids[0]!)).toBeNull();
    });

    test("T2b: a gzip refusal with no account to serve the retry keeps its compressed bytes", async () => {
      await seed(1);
      const gzipRefusal = gzipSync(refusalBytes);
      await launch(() => new Response(gzipRefusal, { status: 429, headers: { ...quotaHeaders(), "content-encoding": "gzip" } }));
      const response = await asSession("fixture-gzip-exhausted");
      expect(response.status).toBe(429);
      expect(response.headers.get("content-encoding")).toBe("gzip");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(gzipRefusal));
      expect(captured).toHaveLength(1);
    });

    test("T8: a sender hold shorter than the retry is not enough to promise a move, so the refusal is forwarded", async () => {
      await seed(2);
      const headers = { ...quotaHeaders(), "retry-after": "1" };
      await launch(() => new Response(refusalBytes, { status: 429, headers }));
      await forwardedUnchanged(await asSession("fixture-short-hold"), refusalBytes, headers);
      expect(captured).toHaveLength(1);
    });

    test("T9: a sibling with an expired token and no refresh grant does not count as an alternate", async () => {
      const ids = await seed(2);
      await saveAccountCredential("anthropic", ids[1]!, { ...credential(1), refresh: "", expires: Date.now() - 60_000 });
      forgetAnthropicFailoverQuorum();
      const headers = quotaHeaders();
      await launch(() => new Response(refusalBytes, { status: 429, headers }));
      await forwardedUnchanged(await asSession("fixture-expired-sibling"), refusalBytes, headers);
      expect(captured).toHaveLength(1);
      expect(bearers()).toEqual([bearerOf(0)]);
    });

    test("T9b: a sibling whose token expires inside the refresh skew and has no refresh grant does not count as an alternate", async () => {
      const ids = await seed(2);
      await saveAccountCredential("anthropic", ids[1]!, { ...credential(1), refresh: "", expires: Date.now() + 30_000 });
      forgetAnthropicFailoverQuorum();
      const headers = quotaHeaders();
      await launch(() => new Response(refusalBytes, { status: 429, headers }));
      await forwardedUnchanged(await asSession("fixture-skew-sibling"), refusalBytes, headers);
      expect(captured).toHaveLength(1);
    });

    test("T9c: one admissible candidate that cannot authenticate at the retry is enough to forward the refusal", async () => {
      const ids = await seed(3);
      await saveAccountCredential("anthropic", ids[1]!, { ...credential(1), refresh: "", expires: Date.now() + 30_000 });
      forgetAnthropicFailoverQuorum();
      const headers = quotaHeaders();
      await launch(() => new Response(refusalBytes, { status: 429, headers }));
      await forwardedUnchanged(await asSession("fixture-mixed-siblings"), refusalBytes, headers);
      expect(captured).toHaveLength(1);
    });

    test("T6b: a family-header refusal for another model family with a Retry-After sets only an account-wide pause and is forwarded", async () => {
      await seed(2);
      const headers = { ...familyHeaders(), "retry-after": "60" };
      await launch(() => new Response(refusalBytes, { status: 429, headers }));
      await forwardedUnchanged(await asSession("fixture-family-pause"), refusalBytes, headers);
      expect(captured).toHaveLength(1);
    });

    test("T10: a sibling outside the model route's account list does not count as an alternate", async () => {
      const ids = await seed(3);
      const headers = quotaHeaders();
      await launch(() => new Response(refusalBytes, { status: 429, headers }), cfg => {
        cfg.anthropicAccountPool = { enabled: true, routes: [{ name: "fixture-route", match: "claude-sonnet-*", accounts: [ids[0]!] }] };
      });
      await forwardedUnchanged(await asSession("fixture-route-outside"), refusalBytes, headers);
      expect(captured).toHaveLength(1);
    });

    for (const [name, path, headers] of [
      ["count_tokens refused on shared quota", "/v1/messages/count_tokens", quotaHeaders()],
      ["a transient 429 with a short retry-after", "/v1/messages", { "content-type": "application/json", "retry-after": "3" }],
      ["a headerless 429", "/v1/messages", { "content-type": "application/json" }],
    ] as const) test(`T5: ${name} is forwarded unchanged`, async () => {
      await seed(2);
      await launch(() => new Response(refusalBytes, { status: 429, headers }));
      const response = await asSession("fixture-unchanged", raw, path);
      expect(response.status).toBe(429);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(refusalBytes);
      for (const [headerName, value] of Object.entries(headers)) expect(response.headers.get(headerName)).toBe(value);
      expect(captured).toHaveLength(1);
    });
  });

  test("strict encoded invalid UTF-8 cannot authorize an account cooldown", async () => {
    const [id] = await seed(2);
    const bytes = gzipSync(new Uint8Array([
      ...encode('{"type":"error","error":{"type":"permission_error","message":"Your Claude subscription has expired."},"padding":"'),
      0xff, ...encode('"}'),
    ]));
    await launch(() => new Response(bytes, { status: 403, headers: { "content-encoding": "gzip" } }));
    const response = await post();
    expect(response.status).toBe(403);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(bytes));
    expect(captured).toHaveLength(1);
    expect(getAnthropicAccountHealthSnapshot(id!)).toBeNull();
  });

  test("strict compressed refusal cannot mark a replacement credential", async () => {
    const [id] = await seed(1);
    const bytes = gzipSync('{"type":"error","error":{"type":"authentication_error","message":"OAuth access token has been revoked."}}');
    await launch(async () => {
      await saveAccountCredential("anthropic", id!, { ...credential(0), access: "synthetic-replacement-access" });
      return new Response(bytes, { status: 401, headers: { "content-encoding": "gzip" } });
    });
    const response = await post();
    expect(response.status).toBe(401);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(bytes));
    expect(captured).toHaveLength(1);
    expect(getAccountSet("anthropic")!.accounts.find(account => account.id === id)?.needsReauth).not.toBe(true);
    expect(getAnthropicAccountHealthSnapshot(id!)).toBeNull();
  });

  test("strict ingress removes topology/identity headers but preserves application headers", async () => {
    await seed(1); await launch();
    const ingress = { forwarded: 'for=192.0.2.1;host="gateway.invalid"', "x-real-ip": "192.0.2.1",
      "x-forwarded-for": "192.0.2.1", "x-forwarded-host": "gateway.invalid", "x-forwarded-proto": "https",
      "x-forwarded-port": "443", "x-forwarded-server": "fixture-ingress", "tailscale-user-login": "user@example.com",
      "tailscale-user-name": "Fixture", "tailscale-user-profile-pic": "https://example.invalid/avatar",
      "tailscale-headers-info": "fixture" };
    const application = { "x-stainless-runtime": "node", "x-caller-future": "preserve-me", "session_id": "fixture-session" };
    const response = await post("/v1/messages", raw, undefined, { ...ingress, ...application });
    expect(response.status).toBe(200); await response.arrayBuffer();
    expect(captured).toHaveLength(1);
    expect(captured[0]!.bytes).toEqual(encode(raw));
    for (const name of Object.keys(ingress)) expect(captured[0]!.headers.has(name)).toBe(false);
    for (const [name, value] of Object.entries(application)) expect(captured[0]!.headers.get(name)).toBe(value);
  });

  test("strict OAuth revalidates credential generation after a pacing wait", async () => {
    const ids = await seed(1);
    let held: ReadableStreamDefaultController<Uint8Array> | undefined;
    await launch(() => captured.length === 1 ? new Response(new ReadableStream<Uint8Array>({
      start(controller) { held = controller; controller.enqueue(encode(": holding\n\n")); },
    }), { headers: { "content-type": "text/event-stream" } }) : new Response(answer), cfg => {
      cfg.anthropicAccountPool = { enabled: false };
      cfg.providers.anthropic!.requestPacing = { enabled: true, maxConcurrentRequests: 1 };
    });
    const abort = new AbortController();
    const first = await post("/v1/messages", raw.replace('"stream":false', '"stream":true'), abort.signal);
    expect(first.status).toBe(200);
    const reader = first.body!.getReader();
    let pending: Promise<Response> | undefined;
    try {
      expect((await reader.read()).done).toBe(false);
      pending = post("/v1/messages", raw, abort.signal);
      const deadline = Date.now() + 2_000;
      while (providerRequestPacingStatus("anthropic", config.providers.anthropic!).queued === 0 && Date.now() < deadline) await Bun.sleep(5);
      expect(providerRequestPacingStatus("anthropic", config.providers.anthropic!).queued).toBe(1);
      await saveAccountCredential("anthropic", ids[0]!, { ...credential(0), access: "access-token-value-generation-two" });
      held!.close();
      while (!(await reader.read()).done) { /* drain the first response to release its slot */ }
      const second = await pending;
      expect(second.status).toBe(200);
      await second.arrayBuffer();
      expect(captured).toHaveLength(2);
      expect(captured[1]!.headers.get("authorization")).toBe("Bearer access-token-value-generation-two");
      expect(captured[1]!.bytes).toEqual(encode(raw));
    } finally {
      abort.abort();
      await pending?.then(response => response.body?.cancel()).catch(() => {});
      await reader.cancel().catch(() => {});
    }
  }, 10_000);

  for (const kind of ["headerless", "short-transient"] as const) {
    test(`strict OAuth keeps a session on its account after one ${kind} 429 and rotates it after a second`, async () => {
      await seed(2);
      await launch(() => captured.length === 2 || captured.length === 3 ? new Response(JSON.stringify({
        type: "error", error: { type: "rate_limit_error", message: "rate limited" },
      }), {
        status: 429,
        headers: { "content-type": "application/json", ...(kind === "short-transient" ? { "retry-after": "0", "anthropic-ratelimit-unified-status": "allowed" } : {}) },
      }) : new Response(answer, { headers: { "content-type": "application/json" } }));
      const sticky = { "x-claude-code-session-id": `strict-${kind}-429` };
      const warm = await post("/v1/messages", raw, undefined, sticky);
      expect(warm.status).toBe(200); await warm.arrayBuffer();
      const refused = await post("/v1/messages", raw, undefined, sticky);
      expect(refused.status).toBe(429); await refused.arrayBuffer();
      const firstBearer = captured[0]!.headers.get("authorization");
      expect(captured[1]!.headers.get("authorization")).toBe(firstBearer);
      await Bun.sleep(150);
      const repeat = await post("/v1/messages", raw, undefined, sticky);
      expect(repeat.status).toBe(429); await repeat.arrayBuffer();
      expect(captured[2]!.headers.get("authorization")).toBe(firstBearer);
      const next = await post("/v1/messages", raw, undefined, sticky);
      expect(next.status).toBe(200); await next.arrayBuffer();
      expect(captured).toHaveLength(4);
      expect(captured[3]!.headers.get("authorization")).not.toBe(firstBearer);
    });
  }

  for (const path of ["/v1/messages", "/v1/messages/count_tokens"] as const) {
    test(`strict OAuth revalidates a stale family hold on ${path} without 409 self-deadlock and preserves single-flight`, async () => {
      const ids = await seed(2);
      const fableBody = raw.replace('"claude-sonnet-4-5"', '"claude-fable-5-2"');
      const sticky = { "x-claude-code-session-id": `strict-stale-family-${path}` };
      const gate = deferred<void>();
      await launch(async request => {
        if (captured.length === 2) await gate.promise;
        return new Response(request.path.endsWith("count_tokens") ? encode('{ "input_tokens":731, "future":-0 }') : answer, {
          headers: { "content-type": "application/json" },
        });
      }, cfg => {
        cfg.anthropicAccountPool = { enabled: true, strategy: "fill-first" };
        cfg.providers.anthropic!.models = ["claude-sonnet-4-5", "claude-fable-5-2"];
      });
      const warm = await post("/v1/messages", fableBody, undefined, sticky);
      expect(warm.status).toBe(200); await warm.arrayBuffer();
      familyQuota.observeAnthropicFamilyQuota(
        ids[0]!,
        [{ label: "Fable", scope: "model", percent: 77, rejected: true, resetAt: Date.now() + 3_600_000 }],
        Date.now() - familyQuota.ANTHROPIC_PASSIVE_FAMILY_MAX_AGE_MS - 60_000,
      );
      expect(familyQuota.anthropicFamilyRejected(ids[0]!, "claude-fable-5-2")).toBe(false);

      const revalidating = post(path, fableBody, undefined, sticky);
      try {
        const deadline = Date.now() + 2_000;
        while (captured.length < 2 && Date.now() < deadline) await Bun.sleep(5);
        expect(captured).toHaveLength(2);
        expect(captured[1]!.headers.get("authorization")).toBe(`Bearer ${credential(0).access}`);
        expect(familyQuota.anthropicFamilyRejected(ids[0]!, "claude-fable-5-2")).toBe(true);
        expect(familyQuota.claimAnthropicFamilyRevalidation(ids[0]!, "claude-fable-5-2")).toBeNull();
      } finally {
        gate.resolve();
      }
      const res = await revalidating;
      expect(res.status).toBe(200); await res.arrayBuffer();
      expect(familyQuota.anthropicFamilyRejected(ids[0]!, "claude-fable-5-2")).toBe(false);
    });
  }

  test("strict OAuth denied family lease records no upstream send and releases lease on upstream error", async () => {
    await seed(1);
    const { claim: denied, restoreClaim: restoreDenied } = mockPrimaryFamilyClaim(() => null);
    try {
      await launch();
      const response = await post("/v1/messages", raw);
      expect(response.status).toBe(429); await response.arrayBuffer();
      expect(denied).toHaveBeenCalledTimes(1);
      expect(captured).toHaveLength(0);
      expect(existsSync(join(home, "spend-ledger.jsonl"))).toBe(false);
    } finally { restoreDenied(); }

    let releases = 0;
    const { claim: claimed, restoreClaim: restoreClaimed } = mockPrimaryFamilyClaim(() => () => { releases++; });
    try {
      await proxy?.stop(true); proxy = undefined;
      await upstream?.stop(true); upstream = undefined;
      await launch(() => new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "boom" } }), {
        status: 500, headers: { "content-type": "application/json" },
      }));
      const response = await post("/v1/messages", raw);
      expect(response.status).toBe(500); await response.arrayBuffer();
      expect(claimed).toHaveBeenCalledTimes(1);
      expect(releases).toBe(1);
    } finally { restoreClaimed(); }
  });

  test("strict OAuth subagent binds missing family affinity for siblings while parent Fable moves the whole session", async () => {
    const ids = await seed(3);
    const fableBody = raw.replace('"claude-sonnet-4-5"', '"claude-fable-5-2"');
    const sessionHeaders = { "x-claude-code-session-id": "strict-subagent-family-bind" };
    await launch(() => new Response(answer, { headers: { "content-type": "application/json" } }), cfg => {
      cfg.anthropicAccountPool = { enabled: true, strategy: "fill-first", autoSwitchThreshold: 80, quotaWindow: "max-utilization" };
      cfg.providers.anthropic!.models = ["claude-sonnet-4-5", "claude-fable-5-2"];
    });
    // Main agent warms Sonnet on account 0, then account 0 hits a Fable family hold while account 1 is active under threshold.
    const parentSonnet = await post("/v1/messages", raw, undefined, sessionHeaders);
    expect(parentSonnet.status).toBe(200); await parentSonnet.arrayBuffer();
    expect(captured[0]!.headers.get("authorization")).toBe(`Bearer ${credential(0).access}`);

    setCachedProviderAccountQuotaForTests("anthropic", ids[0]!, { fiveHourPercent: 20, weeklyPercent: 70 });
    setCachedProviderAccountQuotaForTests("anthropic", ids[1]!, { fiveHourPercent: 19, weeklyPercent: 78 });
    setCachedProviderAccountQuotaForTests("anthropic", ids[2]!, { fiveHourPercent: 20, weeklyPercent: 23 });
    familyQuota.observeAnthropicFamilyQuota(
      ids[0]!,
      [{ label: "Fable", scope: "model", percent: 100, rejected: true, resetAt: Date.now() + 3_600_000 }],
      Date.now(),
    );

    // Subagent arrives first on Fable -> picks account 1 and pins Fable family affinity for subagents without moving parent Sonnet.
    const sub1 = await post("/v1/messages", fableBody, undefined, { ...sessionHeaders, "x-claude-code-agent-id": "sub-1" });
    expect(sub1.status).toBe(200); await sub1.arrayBuffer();
    const firstFableBearer = captured[1]!.headers.get("authorization");
    expect(firstFableBearer).not.toBe(`Bearer ${credential(0).access}`);
    const boundFableIdx = firstFableBearer === `Bearer ${credential(1).access}` ? 1 : 2;
    const otherIdx = boundFableIdx === 1 ? 2 : 1;

    // Even after the chosen Fable seat crosses 80% threshold while the third seat is lower, sibling subagent reuses
    // it and parent Sonnet stays on seat 0; once the parent hits Fable, the whole session moves once to otherIdx.
    setCachedProviderAccountQuotaForTests("anthropic", ids[boundFableIdx]!, { fiveHourPercent: 88, weeklyPercent: 78 });
    setCachedProviderAccountQuotaForTests("anthropic", ids[otherIdx]!, { fiveHourPercent: 10, weeklyPercent: 10 });
    const sub2 = await post("/v1/messages", fableBody, undefined, { ...sessionHeaders, "x-claude-code-agent-id": "sub-2" });
    expect(sub2.status).toBe(200); await sub2.arrayBuffer();
    expect(captured[2]!.headers.get("authorization")).toBe(firstFableBearer);

    const parentSonnetBeforeFable = await post("/v1/messages", raw, undefined, sessionHeaders);
    expect(parentSonnetBeforeFable.status).toBe(200); await parentSonnetBeforeFable.arrayBuffer();
    expect(captured[3]!.headers.get("authorization")).toBe(`Bearer ${credential(0).access}`);

    const parentFable = await post("/v1/messages", fableBody, undefined, sessionHeaders);
    expect(parentFable.status).toBe(200); await parentFable.arrayBuffer();
    expect(captured[4]!.headers.get("authorization")).toBe(`Bearer ${credential(otherIdx).access}`);

    const parentSonnetAgain = await post("/v1/messages", raw, undefined, sessionHeaders);
    expect(parentSonnetAgain.status).toBe(200); await parentSonnetAgain.arrayBuffer();
    expect(captured[5]!.headers.get("authorization")).toBe(`Bearer ${credential(otherIdx).access}`);
  });

  test("strict OAuth quota strategy reroutes parent session once on Fable exhaustion to highest-headroom seat", async () => {
    const ids = await seed(3);
    const fableBody = raw.replace('"claude-sonnet-4-5"', '"claude-fable-5-2"');
    const sessionHeaders = { "x-claude-code-session-id": "strict-quota-whole-reroute" };
    await launch(() => new Response(answer, { headers: { "content-type": "application/json" } }), cfg => {
      cfg.anthropicAccountPool = { enabled: true, strategy: "quota", autoSwitchThreshold: 80, quotaWindow: "max-utilization" };
      cfg.providers.anthropic!.models = ["claude-sonnet-4-5", "claude-fable-5-2"];
    });
    const warm = await post("/v1/messages", raw, undefined, sessionHeaders);
    expect(warm.status).toBe(200); await warm.arrayBuffer();
    expect(captured[0]!.headers.get("authorization")).toBe(`Bearer ${credential(0).access}`);

    setCachedProviderAccountQuotaForTests("anthropic", ids[0]!, { fiveHourPercent: 20, weeklyPercent: 30 });
    setCachedProviderAccountQuotaForTests("anthropic", ids[1]!, { fiveHourPercent: 25, weeklyPercent: 75 });
    setCachedProviderAccountQuotaForTests("anthropic", ids[2]!, { fiveHourPercent: 10, weeklyPercent: 15 });
    familyQuota.observeAnthropicFamilyQuota(
      ids[0]!,
      [{ label: "Fable", scope: "model", percent: 100, rejected: true, resetAt: Date.now() + 3_600_000 }],
      Date.now(),
    );

    const fableTurn = await post("/v1/messages", fableBody, undefined, sessionHeaders);
    expect(fableTurn.status).toBe(200); await fableTurn.arrayBuffer();
    expect(captured[1]!.headers.get("authorization")).toBe(`Bearer ${credential(2).access}`);

    const sonnetFollow = await post("/v1/messages", raw, undefined, sessionHeaders);
    expect(sonnetFollow.status).toBe(200); await sonnetFollow.arrayBuffer();
    expect(captured[2]!.headers.get("authorization")).toBe(`Bearer ${credential(2).access}`);
  });

  test("strict OAuth rolls back unconfirmed whole-session Fable move when buildActiveRequest refuses pre-send", async () => {
    const ids = await seed(2);
    const sid = "pre-send-refusal-rollback";
    bindAnthropicSessionAffinity(sid, ids[0]!, Date.now());
    setCachedProviderAccountQuotaForTests("anthropic", ids[0]!, {
      fiveHourPercent: 20, weeklyPercent: 30,
      customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
    });
    setCachedProviderAccountQuotaForTests("anthropic", ids[1]!, { fiveHourPercent: 10, weeklyPercent: 10 });
    await launch(() => new Response(answer), cfg => {
      cfg.anthropicAccountPool = { enabled: true, strategy: "quota", autoSwitchThreshold: 80 };
      cfg.providers.anthropic!.models = ["claude-sonnet-4-5", "claude-fable-5-2"];
    });
    const refusal = await handleNativeMessages({
      req: new Request("http://localhost/v1/messages", {
        method: "POST", headers: { "content-type": "application/json", "x-claude-code-session-id": sid },
      }),
      config, logCtx: { model: "claude-fable-5-2", provider: "anthropic" },
      route: routeModel(config, "claude-fable-5-2"),
      body: { model: "claude-fable-5-2", max_tokens: 64, stream: false, messages: [{ role: "user", content: "hi" }] },
      requestedModel: "claude-fable-5-2", translatorBudget: createTranslatorBudget({ maxTurnBytes: 64 }), sessionKey: sid,
    });
    expect(refusal.status).toBe(413);
    expect(await refusal.text()).toContain("translation_buffer_limit");
    expect(captured).toHaveLength(0);
    expect(anthropicRoutingFor("anthropic").resolveAnthropicAccountForSession(sid, config, Date.now(), null, "claude-sonnet-4-5"))
      .toMatchObject({ accountId: ids[0]!, reason: "affinity" });
  });
});
