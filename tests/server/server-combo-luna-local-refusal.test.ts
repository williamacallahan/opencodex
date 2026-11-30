import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OcxConfig } from "../../src/types";
import { handleResponses } from "../../src/server/responses";
import { startServer } from "../../src/server";
import { saveConfig } from "../../src/config";
import { readUsageEntries } from "../../src/usage/log";
import { CODEX_RESPONSES_HTTP_URL } from "../../src/server/responses/codex-ws-request";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearAccountNeedsReauth, markAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import { clearComboSelectionState, clearComboTargetCooldowns, isComboTargetInCooldown } from "../../src/combos";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { resetSharedPoolBackpressureForTests } from "../../src/routing/probe-lease";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { DataPlaneAdmission } from "../../src/server/auth-cors";

// A turn the hub refuses before anything leaves it must not cool the provider's combo targets: the next
// turn's account selection costs milliseconds, while a cooled target answers 503 for the whole cooldown.

const SEATS = ["luna-refusal-a", "luna-refusal-b", "luna-refusal-c"];
const SEAT_PATTERN = /luna-refusal|fixture-workspace|@example\.test/;
const clientFetch = globalThis.fetch;
const local: DataPlaneAdmission = { kind: "loopback", source: "loopback" };
const NATIVE_TARGET = { provider: "openai", model: "gpt-6-luna" };
const KEYED_TARGETS = [{ provider: "keyed", model: "gpt-6-luna" }, { provider: "keyed", model: "gpt-6-sol" }];
let home = "";
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let release: (() => void) | undefined;
let now = 0;
let calls: string[] = [];
let keyed: () => Response;

interface Seen { status: number; errorType: string | null; text: string; servedBy: string | null }

function tagged(tag: string): Response {
  const created = { type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress", model: "gpt-6-luna", output: [] } };
  const delta = { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: tag };
  const done = { type: "response.completed", response: { ...created.response, status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    output: [{ id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: tag, annotations: [] }] }] } };
  return new Response([created, delta, done].map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

/** Three stored seats with included Luna usage left; `reauth` marks each as holding a revoked credential. */
function poolConfig(targets: NonNullable<OcxConfig["combos"]>[string]["targets"], reauth: boolean): OcxConfig {
  const cfg: OcxConfig = {
    port: 0, defaultProvider: "openai", codexMainAccountHardLock: false, accountPoolStrategy: "quota", autoSwitchThreshold: 0,
    activeCodexAccountId: SEATS[0], creditCodexAccountIds: [],
    codexAccounts: SEATS.map(id => ({ id, email: `${id}@example.test`, isMain: false, plan: "pro" as const })),
    providers: {
      openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "pool", upstreamWebsocket: false },
      relay: { adapter: "openai-responses", authMode: "key", apiKey: "relay-key", baseUrl: "https://relay.example.test/backend-api/codex" },
      "openai-apikey": { adapter: "openai-responses", authMode: "key", apiKey: "disabled-key", baseUrl: "https://apikey.example.test/v1", disabled: true },
      keyed: { adapter: "openai-responses", authMode: "key", apiKey: "keyed-key", baseUrl: "https://keyed.example.test/v1" },
    },
    combos: { luna: { strategy: "failover", targets } },
  };
  for (const id of SEATS) {
    clearAccountNeedsReauth(id);
    saveCodexAccountCredential(id, { accessToken: `fixture-access-${id}`, refreshToken: `fixture-refresh-${id}`,
      chatgptAccountId: `fixture-workspace-${id}`, expiresAt: now + 86_400_000 });
    updateAccountQuota(id, 40, now + 86_400_000);
    if (reauth) markAccountNeedsReauth(id);
  }
  return cfg;
}
const relayless = () => poolConfig([NATIVE_TARGET, { provider: "openai-apikey", model: "gpt-6-luna" }], true);
const heal = () => { for (const id of SEATS) clearAccountNeedsReauth(id); };

function lunaRequest(turn: string): Request {
  return new Request("http://localhost/v1/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "combo/luna", input: "ping", stream: true, prompt_cache_key: `luna-refusal-${turn}` }) });
}
async function send(cfg: OcxConfig, turn: string): Promise<Seen> {
  const response = await handleResponses(lunaRequest(turn), cfg, { model: "", provider: "" }, { admission: local });
  const text = await response.text();
  let errorType: string | null = null;
  try { errorType = (JSON.parse(text) as { error?: { type?: string } }).error?.type ?? null; } catch { /* a stream body has no error envelope */ }
  return { status: response.status, errorType, text, servedBy: text.includes("from-native") ? "native" : text.includes("from-relay") ? "relay" : null };
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME; previousCodexHome = process.env.CODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-luna-refusal-"));
  process.env.OPENCODEX_HOME = home; process.env.CODEX_HOME = home;
  now = Date.now(); spyOn(Date, "now").mockImplementation(() => now);
  const acl = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  setIcaclsRunnerForTests(() => acl); setAsyncIcaclsRunnerForTests(async () => acl);
  release = acquireOwnedSpendHome();
  clearAccountQuota(); clearCodexUpstreamHealth(); clearThreadAccountMap(); clearPoolRotationState(); resetQuotaQueryBackoffForTests();
  clearComboSelectionState(); clearComboRecallForTests(); clearComboTargetCooldowns();
  calls = [];
  keyed = () => tagged("from-keyed");
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const body = await request.clone().json() as { model: string };
    if (request.url === CODEX_RESPONSES_HTTP_URL) { calls.push(`native:${body.model}`); return tagged("from-native"); }
    if (request.url === "https://relay.example.test/backend-api/codex/v1/responses") { calls.push(`relay:${body.model}`); return tagged("from-relay"); }
    if (request.url === "https://keyed.example.test/v1/responses") { calls.push(`keyed:${body.model}`); return keyed(); }
    throw new Error(`unexpected upstream ${request.url}`);
  }, { preconnect() {} }));
});
afterEach(async () => {
  mock.restore(); resetSharedPoolBackpressureForTests(); release?.(); release = undefined;
  clearAccountQuota(); clearCodexUpstreamHealth(); clearThreadAccountMap(); clearPoolRotationState(); resetQuotaQueryBackoffForTests();
  clearComboSelectionState(); clearComboRecallForTests(); clearComboTargetCooldowns();
  await flushConfigDirHardeningForTests(); setIcaclsRunnerForTests(null); setAsyncIcaclsRunnerForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
  removeTreeWithRetry(home);
});

describe("a Luna combo turn the hub refuses before sending", () => {
  test("answers 401 without cooling the native target, so the next turn runs as soon as the pool is healthy", async () => {
    const cfg = relayless();
    const refused = await send(cfg, "t1");
    expect(refused.status).toBe(401);
    expect(refused.errorType).toBe("authentication_error");
    expect(calls).toEqual([]);
    expect(isComboTargetInCooldown("luna", NATIVE_TARGET)).toBe(false);
    heal();
    const next = await send(cfg, "t2");
    expect(next.status).toBe(200);
    expect(calls).toEqual(["native:gpt-6-luna"]);
  });

  test("names the refusal on both failure log lines and the usage row, without seat labels or a client-visible code", async () => {
    const cfg = relayless();
    saveConfig(cfg);
    release?.();
    release = undefined;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const server = startServer(0);
    try {
      const response = await clientFetch(new URL("/v1/responses", server.url), { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "combo/luna", input: "ping", stream: true }) });
      const body = await response.text();
      expect(response.status).toBe(401);
      expect(body).not.toContain("needs-reauthentication");
      expect([...response.headers].flat().join(" ")).not.toContain("needs-reauthentication");
      const lines = (): string[] => warn.mock.calls.map(call => String(call[0]));
      for (let i = 0; i < 200 && !lines().some(line => line.includes("level=warn upstream failure")); i++) await Bun.sleep(5);
      const hop = lines().find(line => line.startsWith("[combo]") && line.includes("failed with 401"));
      const request = lines().find(line => line.includes("level=warn upstream failure"));
      expect(hop).toMatch(/failed with 401 after \d+ms: auth_failed local=needs-reauthentication$/);
      expect(request).toContain(" local=needs-reauthentication ");
      for (const line of [hop, request]) expect(line).not.toMatch(SEAT_PATTERN);
      const requestId = response.headers.get("x-opencodex-request-id");
      expect(readUsageEntries().filter(entry => entry.requestId === requestId)).toMatchObject([{ localTerminalReason: "needs-reauthentication" }]);
    } finally { await server.stop(true); }
  });

  test("an upstream 401 after a real send still cools every target of that provider", async () => {
    const cfg = poolConfig(KEYED_TARGETS, false);
    keyed = () => Response.json({ error: { code: "invalid_api_key", type: "authentication_error", message: "bad key" } }, { status: 401 });
    const rejected = await send(cfg, "t1");
    expect(rejected.status).toBe(401);
    const sent = calls.length;
    expect(sent).toBeGreaterThan(0);
    expect(isComboTargetInCooldown("luna", KEYED_TARGETS[1]!)).toBe(true);
    const blocked = await send(cfg, "t2");
    expect(blocked.status).toBe(503);
    expect(calls).toHaveLength(sent);
  });

  test("with a relay target present the refused native leg still yields to the relay", async () => {
    const cfg = poolConfig([NATIVE_TARGET, { provider: "relay", model: "gpt-6-luna" }], true);
    const served = await send(cfg, "t1");
    expect(served.status).toBe(200);
    expect(served.servedBy).toBe("relay");
    expect(calls).toEqual(["relay:gpt-6-luna"]);
  });
});
