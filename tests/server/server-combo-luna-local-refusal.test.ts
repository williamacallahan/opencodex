import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OcxConfig } from "../../src/types";
import { handleResponses } from "../../src/server/responses";
import { startServer } from "../../src/server";
import { saveConfig } from "../../src/config";
import { flushUsageLedgerAppends, readUsageEntries } from "../../src/usage/log";
import { CODEX_RESPONSES_HTTP_URL } from "../../src/server/responses/codex-ws-request";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { warnUpstreamFailures } from "../../src/server/request-log-terminal-status";
import type { RequestLogContext } from "../../src/server/request-log";
import { clearAccountQuota, setAccountQuotaFromParsed, updateAccountQuota } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearAccountNeedsReauth, markAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import { clearComboSelectionState, clearComboTargetCooldowns, coolComboTarget, isComboTargetInCooldown } from "../../src/combos";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { resetSharedPoolBackpressureForTests } from "../../src/routing/probe-lease";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { DataPlaneAdmission } from "../../src/server/auth-cors";
import { writeFileSync } from "node:fs";
import { routeConcreteModel } from "../../src/router";
import { resolveResponsesCodexAuth } from "../../src/server/responses/core-auth";
import { CodexPoolAuthenticationError, codexAuthContextRefusal, releaseCodexAuthContextProbeLease, resolveCodexAuthContext } from "../../src/codex/auth-context";
import { listOpenAiForwardSidecarCandidates, resolveFirstUsableOpenAiSidecar } from "../../src/providers/openai-sidecar";
import { codexAccountRefusal } from "../../src/codex/account-usability";
import { reconcileMainCodexAccountRuntimeState } from "../../src/codex/account-lifecycle";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";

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
let tokenEndpoint: (refreshToken: string) => Response;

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
/** An expired stored access token makes the resolver POST the refresh grant before any inference send. */
const expireSeats = () => { for (const id of SEATS) saveCodexAccountCredential(id, { accessToken: `fixture-access-${id}`, refreshToken: `fixture-refresh-${id}`,
  chatgptAccountId: `fixture-workspace-${id}`, expiresAt: now - 1_000 }); };
const heal = () => { for (const id of SEATS) clearAccountNeedsReauth(id); };

function lunaRequest(turn: string): Request {
  return new Request("http://localhost/v1/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "combo/luna", input: "ping", stream: true, prompt_cache_key: `luna-refusal-${turn}` }) });
}
async function send(cfg: OcxConfig, turn: string, logCtx: RequestLogContext = { model: "", provider: "" }): Promise<Seen> {
  const response = await handleResponses(lunaRequest(turn), cfg, logCtx, { admission: local });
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
  tokenEndpoint = () => Response.json({ error: { code: "refresh_token_expired" } }, { status: 401 });
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const body = await request.clone().json() as { model: string; refresh_token: string };
    if (request.url === CODEX_RESPONSES_HTTP_URL) { calls.push(`native:${body.model}`); return tagged("from-native"); }
    if (request.url === "https://relay.example.test/backend-api/codex/v1/responses") { calls.push(`relay:${body.model}`); return tagged("from-relay"); }
    if (request.url === "https://keyed.example.test/v1/responses") { calls.push(`keyed:${body.model}`); return keyed(); }
    if (request.url === "https://auth.openai.com/oauth/token") return tokenEndpoint(body.refresh_token);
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
      expect(request).toContain(" provider=openai ");
      for (const line of [hop, request]) expect(line).not.toMatch(SEAT_PATTERN);
      const requestId = response.headers.get("x-opencodex-request-id");
      await flushUsageLedgerAppends();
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
  const hopLine = (warn: { mock: { calls: unknown[][] } }): string | undefined =>
    warn.mock.calls.map(call => String(call[0])).find(line => line.startsWith("[combo]") && line.includes("failed with 401"));

  test("a refresh grant the token endpoint rejected is named as such and still cools the provider", async () => {
    const cfg = relayless();
    heal(); expireSeats();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const refused = await send(cfg, "t1");
    expect(refused.status).toBe(401);
    expect(calls).toEqual([]);
    expect(hopLine(warn)).toMatch(/failed with 401 after \d+ms: auth_failed local=refresh-rejected$/);
    expect(isComboTargetInCooldown("luna", NATIVE_TARGET)).toBe(true);
  });

  test("a refresh that failed without an answer from the token endpoint is named as unavailable and cools nothing", async () => {
    const cfg = relayless();
    heal(); expireSeats();
    // The endpoint answers 200 while another writer replaces the stored credential, so the commit loses its generation.
    tokenEndpoint = refreshToken => {
      const id = refreshToken.replace("fixture-refresh-", "");
      saveCodexAccountCredential(id, { accessToken: "fixture-access-rewritten", refreshToken, chatgptAccountId: `fixture-workspace-${id}`, expiresAt: now - 1_000 });
      return Response.json({ access_token: "fixture-access-new", refresh_token: "fixture-refresh-new", expires_in: 3600 });
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const refused = await send(cfg, "t1");
    expect(refused.status).toBe(401);
    expect(calls).toEqual([]);
    expect(hopLine(warn)).toMatch(/failed with 401 after \d+ms: auth_failed local=refresh-unavailable$/);
    expect(isComboTargetInCooldown("luna", NATIVE_TARGET)).toBe(false);
  });

  test("a refused first attempt that hops to the next target keeps its attribution", async () => {
    const cfg = poolConfig([{ provider: "openai", model: "gpt-6-sol" }, { provider: "keyed", model: "gpt-6-sol" }], true);
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const served = await send(cfg, "t1", logCtx);
    expect(served.status).toBe(200);
    expect(calls).toEqual(["keyed:gpt-6-sol"]);
    expect(logCtx.attempts?.[0]).toMatchObject({ status: 401, sendCount: 0, failureCause: "local-refusal" });
  });

  test("a combo exhaustion 503 does not carry the refused fallback's local reason", async () => {
    const cfg = poolConfig([{ provider: "keyed", model: "gpt-6-sol" }, { provider: "openai", model: "gpt-6-sol" }], true);
    coolComboTarget("luna", { provider: "keyed", model: "gpt-6-sol" }, { status: 429, retryAfter: "3600" });
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const unavailable = await send(cfg, "t1", logCtx);
    expect(unavailable.status).toBe(503);
    expect(calls).toEqual([]);
    expect(logCtx.localTerminalReason).toBeUndefined();
    expect(logCtx.terminalSource).toBeUndefined();
    expect(logCtx.attempts?.[0]).toMatchObject({ status: 401, sendCount: 0, failureCause: "local-refusal" });
  });

  test("the request warning for a named refusal prints the configured provider, not the seat label", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    warnUpstreamFailures({ requestId: "req-refused", finalStatus: 401, provider: "combo", model: "combo/luna", diagnostics: {},
      attempts: [{ ordinal: 1, provider: "openai-p1a2b3c", model: "gpt-6-luna", status: 401 }],
      localRefusals: [{ code: "needs-reauthentication", provider: "openai" }] });
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain(" provider=openai ");
    expect(line).toContain(" local=needs-reauthentication ");
    expect(line).not.toMatch(/p[0-9a-f]{6}/);
  });
});

// The only stored seat is a copy of the native main login. Luna Reserve spends neither included quota nor
// credits, so that copy is eligible for Reserve although it is excluded from every ordinary turn.
describe("a Luna Reserve turn on a stored copy of the main login", () => {
  const COPY = "luna-refusal-a";
  let copyConfig: OcxConfig;
  const copyJwt = (workspace: string) => fakeChatGptJwt({ exp: Math.floor((now + 86_400_000) / 1000), chatgpt_account_id: workspace,
    "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } });
  const resolve = (intent: "reserve-only" | "ordinary-only") => resolveResponsesCodexAuth(new Request("http://localhost/v1/responses"), copyConfig,
    routeConcreteModel(copyConfig, "openai/gpt-6-luna"), { admission: local, poolCapacityIntent: intent });

  beforeEach(() => {
    copyConfig = { port: 0, defaultProvider: "openai", codexMainAccountHardLock: true, accountPoolStrategy: "quota", autoSwitchThreshold: 0,
      activeCodexAccountId: COPY, creditCodexAccountIds: [],
      codexAccounts: [{ id: COPY, email: `${COPY}@example.test`, isMain: false, plan: "pro" as const }],
      providers: { openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "pool", upstreamWebsocket: false } } };
    clearAccountNeedsReauth(COPY);
    writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: copyJwt("fixture-workspace-main"), account_id: "fixture-workspace-main" } }));
    saveCodexAccountCredential(COPY, { accessToken: copyJwt("fixture-workspace-main"), refreshToken: "fixture-refresh-copy",
      chatgptAccountId: "fixture-workspace-main", expiresAt: now + 86_400_000 });
    reconcileMainCodexAccountRuntimeState();
    updateAccountQuota(COPY, 100, now + 86_400_000);
  });

  // Old code: selection offers the copy for Reserve, then the final check judged it without Reserve and answered a local 401.
  test("is served from that seat on Reserve instead of being refused at the final check", async () => {
    const result = await resolve("reserve-only");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.authCtx).toMatchObject({ kind: "pool", accountId: COPY, poolReserve: true });
    releaseCodexAuthContextProbeLease(result.authCtx);
    expect(calls).toEqual([]);
  });

  // Passes on old code too: the Reserve exemption must not reach an ordinary turn.
  test("an ordinary turn still excludes the copy, and only Reserve waives that exclusion", async () => {
    expect(codexAccountRefusal(copyConfig, COPY)).toBe("main-duplicate-excluded");
    expect(codexAccountRefusal(copyConfig, COPY, { poolCapacity: "reserve" })).toBeUndefined();
    const result = await resolve("ordinary-only");
    expect(result).toMatchObject({ ok: true, authCtx: { kind: "main-pool", accountId: "__main__" } });
    expect(calls).toEqual([]);
  });

  // The search and vision sidecar sends the ordinary model, so a seat only Reserve makes eligible is not its to use.
  // Without the ordinary-only intent on that call, the copy's fresh Reserve grant got it selected and accepted.
  test("an account-qualified sidecar call is refused the copy even with a fresh Reserve grant", async () => {
    setAccountQuotaFromParsed(COPY, { customWindows: [{ label: "Luna Reserve", percent: 25, resetAt: now + 604_800_000, observedAt: now }] });
    await expect(resolveFirstUsableOpenAiSidecar(listOpenAiForwardSidecarCandidates(copyConfig), new Headers(), copyConfig,
      { exactAccount: { accountId: COPY, modelId: "gpt-6-luna" }, admission: local })).rejects.toBeInstanceOf(CodexPoolAuthenticationError);
    expect(calls).toEqual([]);
  });

  // Old code returned the whole refusal as an unmarked 401, so neither the code nor the log token existed.
  test("a selected seat refused at the final check reports the closed code of the real reason", async () => {
    const ctx = await resolveCodexAuthContext(new Headers(), copyConfig, "pool", { modelId: "gpt-6-luna", poolCapacityIntent: "reserve-only" });
    try {
      expect(codexAuthContextRefusal(ctx, copyConfig)).toBeUndefined();
      saveCodexAccountCredential(COPY, { accessToken: copyJwt("fixture-workspace-main"), refreshToken: "fixture-refresh-rotated",
        chatgptAccountId: "fixture-workspace-main", expiresAt: now + 86_400_000 });
      expect(codexAuthContextRefusal(ctx, copyConfig)).toBe("selected-account-credential-changed");
      markAccountNeedsReauth(COPY);
      expect(codexAuthContextRefusal(ctx, copyConfig)).toBe("needs-reauthentication");
    } finally { releaseCodexAuthContextProbeLease(ctx); }
  });
});
