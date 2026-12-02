/**
 * A chat refused twice on its account is proposed a move to a sibling; the move is applied only when the
 * sibling answers the chat with a 2xx while the chat is still bound to the refused account. Each case reads
 * the account that serves the chat's NEXT request. The two cases that dispatch through handleResponses
 * cover the resend path; the rest call the refusal and 2xx entry points directly because a request with no
 * resend left (`canRetry: false`) is not reachable through handleResponses.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../../src/config";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../../helpers/remove-tree";
import { clearAnthropicAccountPoolState, forgetAnthropicFailoverQuorum, bindAnthropicSessionAffinity, resetAnthropicSessionAffinityConfirmed, resolveAnthropicAccountForSession } from "../../../src/oauth/anthropic-routing";
import { flushAnthropicSessionAffinity } from "../../../src/oauth/anthropic-session-affinity-store";
import { bindAnthropicRefusalCredential, bindAnthropicRefusalCredentialForSend, rotateAnthropicAccountOnResponse } from "../../../src/oauth/anthropic-account-refusal";
import { anthropicRatePolicyFor } from "../../../src/oauth/anthropic-rate-limit-policy";
import { captureAnthropicPhysicalSendOwnership } from "../../../src/oauth/anthropic-send-ownership";
import { clearGenericFailoverHealth } from "../../../src/oauth/generic-account-failover";
import { credentialGeneration, getAccountCredential, getAccountSet, saveCredential, setAccountPaused, setActiveAccount } from "../../../src/oauth/store";
import { clearAccountQuotaCache, resetProviderQuotaReconcileStateForTests } from "../../../src/providers/quota";
import { clearResponseStateForTests } from "../../../src/responses/state";
import { handleResponses } from "../../../src/server/responses";
import { handleClaudeMessages } from "../../../src/server/claude-messages";
import { handleStrictNativeMessages } from "../../../src/server/messages-native";
import { oauthSessionKeyFromParts } from "../../../src/oauth/session-affinity-key";
import { createTranslatorBudget } from "../../../src/lib/translator-budget";
import type { RequestLogContext } from "../../../src/server/request-log";
import { clearUpstreamHostHealth } from "../../../src/codex/upstream-host-health";
import type { OcxConfig, OcxProviderConfig } from "../../../src/types";

const originalHome = process.env.OPENCODEX_HOME;
const originalFetch = globalThis.fetch;
const SESSION = "session-moves-chat";
let home: string;
let releaseSpendHome: (() => void) | undefined;
/** The index of the account (0 = first seeded) each physical send used, in order. */
let sent: number[];

beforeEach(() => {
  globalThis.fetch = (async () => { throw new Error("Unexpected global fetch in session-moves test"); }) as typeof fetch;
  home = mkdtempSync(join(tmpdir(), "ocx-anthropic-session-moves-"));
  process.env.OPENCODEX_HOME = home;
  sent = [];
  clearAnthropicAccountPoolState();
  clearUpstreamHostHealth();
  forgetAnthropicFailoverQuorum();
  clearGenericFailoverHealth();
  clearAccountQuotaCache();
  resetProviderQuotaReconcileStateForTests();
  clearResponseStateForTests();
  releaseSpendHome = acquireOwnedSpendHome();
});

afterEach(async () => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  try {
    await flushAnthropicSessionAffinity();
    clearAccountQuotaCache();
    clearAnthropicAccountPoolState();
    forgetAnthropicFailoverQuorum();
    clearGenericFailoverHealth();
    resetProviderQuotaReconcileStateForTests();
    clearResponseStateForTests();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = originalHome;
    removeTreeWithRetry(home);
  }
});

async function seed(count: number, source?: "oauth"): Promise<string[]> {
  for (let index = 0; index < count; index++) {
    await saveCredential("anthropic", {
      access: `moves-access-${index}`, refresh: `moves-refresh-${index}`,
      expires: Date.now() + 3_600_000, accountId: `moves-account-${index}`, ...(source ? { source } : {}),
    });
  }
  const ids = getAccountSet("anthropic")!.accounts.map(account => account.id);
  await setActiveAccount("anthropic", ids[0]!);
  return ids;
}

/** A headerless 429: a refusal of this request only, never a quota verdict on the account. */
function refused(): Response {
  return Response.json({ error: { type: "rate_limit_error", message: "synthetic request refusal" } }, { status: 429 });
}

function answer(): Response {
  return Response.json({
    id: "msg_synthetic", type: "message", role: "assistant", model: "claude-sonnet-4-5",
    content: [{ type: "text", text: "The answer is complete." }], stop_reason: "end_turn",
    usage: { input_tokens: 8, output_tokens: 6 },
  }, { headers: { "anthropic-ratelimit-unified-5h-utilization": "0.23", "anthropic-ratelimit-unified-7d-utilization": "0.47" } });
}

/** A pooled config whose upstream answers by account index and by how many sends that account has had. */
function poolConfig(reply: (account: number, call: number) => Response | Promise<Response> = () => answer()): OcxConfig {
  const calls = new Map<number, number>();
  const transport = (async (_input, init) => {
    const account = Number(/access-(\d+)$/.exec(new Headers(init?.headers).get("authorization") ?? "")?.[1]);
    sent.push(account);
    const call = (calls.get(account) ?? 0) + 1;
    calls.set(account, call);
    return reply(account, call);
  }) as typeof fetch;
  const provider: OcxProviderConfig & { fetch: typeof fetch } = {
    adapter: "anthropic", baseUrl: "https://anthropic-moves.test", authMode: "oauth",
    models: ["claude-sonnet-4-5"], fetch: transport,
  };
  return { port: 0, defaultProvider: "anthropic", anthropicAccountPool: { enabled: true }, providers: { anthropic: provider } };
}

function post(config: OcxConfig): Promise<Response> {
  return handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json", session_id: SESSION },
    body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "Answer briefly", stream: false }),
  }), config, { model: "", provider: "" });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500 && !condition(); attempt++) await Bun.sleep(10);
  expect(condition()).toBe(true);
}

function refuse(config: OcxConfig, accountId: string, excludedAccountIds?: Set<string>): Promise<string | null> {
  const cred = getAccountCredential("anthropic", accountId)!;
  const response = refused();
  bindAnthropicRefusalCredential(response, { provider: "anthropic", accountId, accessToken: cred.access, generation: credentialGeneration(cred) });
  return rotateAnthropicAccountOnResponse(response, { config, accountId, canRetry: false, sessionKey: SESSION, excludedAccountIds });
}

/**
 * Two refused requests of the chat on one account, with another chat's success between them so the
 * account's own repeat escalation never pauses it: only the chat's own tally reaches two.
 */
async function refuseTwice(config: OcxConfig, accountId: string, excludedAccountIds?: Set<string>): Promise<void> {
  await refuse(config, accountId, excludedAccountIds);
  anthropicRatePolicyFor("anthropic").noteAnthropicRateSuccess(accountId);
  await refuse(config, accountId, excludedAccountIds);
}

/** `accountId` answers one of the chat's sends with a 2xx, or with `status`. */
function serve(accountId: string, status = 200): void {
  const cred = getAccountCredential("anthropic", accountId)!;
  const owner = captureAnthropicPhysicalSendOwnership(
    { provider: "anthropic", accountId, accessToken: cred.access, generation: credentialGeneration(cred) }, SESSION)!;
  bindAnthropicRefusalCredentialForSend(new Response("{}", { status }), owner);
}

test("a twice-refused chat is sent to the sibling while its binding stays, and moves once the sibling's 2xx arrives", async () => {
  const [a, b] = await seed(2);
  const gate = deferred<Response>();
  const config = poolConfig((account, call) => account === 0 ? refused() : call === 1 ? gate.promise : answer());
  bindAnthropicSessionAffinity(SESSION, a!);
  expect((await post(config)).status).toBe(429);
  anthropicRatePolicyFor("anthropic").noteAnthropicRateSuccess(a!);
  const second = post(config);
  await until(() => sent.includes(1));
  // The sibling has not answered: the next request goes to it as a detour and the binding is still A.
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: b!, detour: true });
  gate.resolve(answer());
  expect((await second).status).toBe(200);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: b!, reason: "affinity" });
  expect((await post(config)).status).toBe(200);
  expect(sent.at(-1)).toBe(1);
});

test("when the sibling refuses the chat too, its next request goes back to the account it is bound to", async () => {
  const [a] = await seed(2);
  const config = poolConfig((account, call) => account === 0 ? (call <= 4 ? refused() : answer()) : call === 1 ? refused() : answer());
  bindAnthropicSessionAffinity(SESSION, a!);
  expect((await post(config)).status).toBe(429);
  anthropicRatePolicyFor("anthropic").noteAnthropicRateSuccess(a!);
  expect((await post(config)).status).toBe(429);
  expect(sent).toEqual([0, 0, 0, 0, 1]);
  expect((await post(config)).status).toBe(200);
  expect(sent.at(-1)).toBe(0);
});

test("with no resend left, the next request goes to the sibling as a detour and the binding moves after its 2xx", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity(SESSION, a!);
  await refuseTwice(config, a!);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: b!, detour: true });
  serve(b!);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: b!, reason: "affinity" });
});

test("a 429 from the sibling cancels the proposal and the chat stays on its account", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity(SESSION, a!);
  await refuseTwice(config, a!);
  await refuse(config, b!);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: a!, reason: "affinity" });
});

test("a 2xx from the account the chat is bound to voids the proposal", async () => {
  const [a] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity(SESSION, a!);
  await refuseTwice(config, a!);
  serve(a!);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: a!, reason: "affinity" });
});

test("a proposal lapses after a minute without a newer refusal", async () => {
  const [a] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity(SESSION, a!);
  await refuseTwice(config, a!);
  expect(resolveAnthropicAccountForSession(SESSION, config, Date.now() + 61_000)).toMatchObject({ accountId: a!, reason: "affinity" });
});

test("an unbound chat's refusals settle nothing", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  await refuseTwice(config, a!);
  serve(b!);
  expect(resolveAnthropicAccountForSession(SESSION, config).reason).not.toBe("affinity");
});

test("an account pause between the refusal and the sibling's 2xx means the settle binds nothing", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity(SESSION, a!);
  await refuseTwice(config, a!);
  await setAccountPaused("anthropic", a!, true);
  serve(b!);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: b! });
  expect(resolveAnthropicAccountForSession(SESSION, config).reason).not.toBe("affinity");
});

// A chat placed on A again after the reset must not be moved by the old proposal's late 2xx.
test("a session reset between the refusal and the sibling's 2xx means the late settle moves nothing", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity(SESSION, a!);
  await refuseTwice(config, a!);
  await resetAnthropicSessionAffinityConfirmed();
  bindAnthropicSessionAffinity(SESSION, a!);
  serve(b!);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: a!, reason: "affinity" });
});

// The chat's prompt cache is on C, which never refused it.
test("a chat bound to a third account is not moved by refusals it drew passing through", async () => {
  const [a, b, c] = await seed(3);
  const config = poolConfig();
  bindAnthropicSessionAffinity(SESSION, c!);
  await refuseTwice(config, a!, new Set([c!]));
  serve(b!);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: c!, reason: "affinity" });
});

/** One more refused request of the chat on `accountId`, after another chat's success so the account itself is not escalated. */
async function refuseOnceMore(config: OcxConfig, accountId: string): Promise<void> {
  anthropicRatePolicyFor("anthropic").noteAnthropicRateSuccess(accountId);
  await refuse(config, accountId);
}

// Before: the refusals that raised a cancelled or lapsed proposal stayed in the tally, so the chat's first new refusal on A
// proposed again at once, about once a minute for as long as the sibling kept failing.
test("a 429 from the sibling spends the refusals that proposed it: one new refusal on the account proposes nothing", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity(SESSION, a!);
  await refuseTwice(config, a!);
  await refuse(config, b!);
  await refuseOnceMore(config, a!);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: a!, reason: "affinity" });
  await refuseOnceMore(config, a!);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: b!, detour: true });
});

test("a proposal that lapses unanswered spends its refusals: after 61 s one new refusal on the account proposes nothing", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity(SESSION, a!);
  await refuseTwice(config, a!);
  expect(resolveAnthropicAccountForSession(SESSION, config, Date.now() + 61_000)).toMatchObject({ accountId: a!, reason: "affinity" });
  await refuseOnceMore(config, a!);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: a!, reason: "affinity" });
  await refuseOnceMore(config, a!);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: b!, detour: true });
});

test("a sibling that answers 503 releases the proposal at once and spends its refusals", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity(SESSION, a!);
  await refuseTwice(config, a!);
  serve(b!, 503);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: a!, reason: "affinity" });
  await refuseOnceMore(config, a!);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: a!, reason: "affinity" });
  await refuseOnceMore(config, a!);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: b!, detour: true });
});

test("a 5xx from the account the chat is bound to does not release its proposal", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity(SESSION, a!);
  await refuseTwice(config, a!);
  serve(a!, 529);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: b!, detour: true });
});

// Characterization: native Messages already binds each physical response through the same 2xx site.
test("through native Messages, the sibling takes the chat's next request and the binding moves only after its 2xx", async () => {
  const [a, b] = await seed(2, "oauth");
  const gate = deferred<Response>();
  const config = poolConfig((account, call) => account === 1 && call === 1 ? gate.promise : answer());
  config.protocols = { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: true } } as OcxConfig["protocols"];
  config.providers.anthropic!.baseUrl = "https://api.anthropic.com";
  saveConfig(config);
  bindAnthropicSessionAffinity(SESSION, a!);
  await refuseTwice(config, a!);
  const pending = handleClaudeMessages(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture-admission-token", session_id: SESSION },
    body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", max_tokens: 64, stream: false, messages: [{ role: "user", content: "Answer briefly" }] }),
  }), config, { model: "", provider: "" }, { requestId: `moves-native-${crypto.randomUUID()}`, start: Date.now() });
  await until(() => sent.includes(1));
  expect(sent).toEqual([1]);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: b!, detour: true });
  gate.resolve(answer());
  expect((await pending).status).toBe(200);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: b!, reason: "affinity" });
});

test("a pre-proposal 2xx from the original account does not void an active move proposal", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity(SESSION, a!);
  const credA = getAccountCredential("anthropic", a!)!;
  const earlierOwner = {
    ...captureAnthropicPhysicalSendOwnership({ provider: "anthropic", accountId: a!, accessToken: credA.access, generation: credentialGeneration(credA) }, SESSION)!,
    startedAt: Date.now() - 5_000,
  };
  await refuseTwice(config, a!);
  bindAnthropicRefusalCredentialForSend(new Response("{}", { status: 200 }), earlierOwner);
  expect(resolveAnthropicAccountForSession(SESSION, config)).toMatchObject({ accountId: b!, detour: true });
});

test("strict count_tokens and Claude subagent requests read parent affinity without mutating it, and strict /v1/messages populates claudeRequestShape", async () => {
  const [a, b] = await seed(2, "oauth");
  const config: OcxConfig = {
    port: 0,
    defaultProvider: "anthropic",
    anthropicAccountPool: { enabled: true },
    claudeCode: { strictPassthrough: true },
    protocols: { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: true } } as OcxConfig["protocols"],
    providers: { anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth", models: ["claude-sonnet-4-5"] } },
  };
  saveConfig(config);
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const account = Number(/access-(\d+)$/.exec(new Headers(init?.headers).get("authorization") ?? "")?.[1]);
    sent.push(account);
    return answer();
  }) as typeof fetch;
  const longSession = "s".repeat(160);
  const hashedSession = oauthSessionKeyFromParts({ sessionIdHeader: longSession })!;
  expect(hashedSession.length).toBe(64);

  // count_tokens before any parent bind must not bind the session.
  const countBody = JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "count me" }] });
  const countBudget = createTranslatorBudget();
  try {
    const countLog: RequestLogContext = { model: "", provider: "" };
    const countRes = await handleStrictNativeMessages({
      req: new Request("http://localhost/v1/messages/count_tokens", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "claude-cli/2.1.0", "x-claude-code-session-id": longSession },
        body: countBody,
      }),
      config, logCtx: countLog, translatorBudget: countBudget,
    });
    expect(countRes.status).toBe(200);
    expect(countLog.claudeRequestShape).toBeUndefined();
  } finally { countBudget.dispose(); }
  expect(resolveAnthropicAccountForSession(hashedSession, config).reason).not.toBe("affinity");

  // Bind parent explicitly to b, then verify a subagent uses b without mutating affinity, and strict /v1/messages records claudeRequestShape.
  bindAnthropicSessionAffinity(hashedSession, b!);
  const subBody = JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 32, stream: false, messages: [{ role: "user", content: "subagent turn" }] });
  const subBudget = createTranslatorBudget();
  try {
    const subLog: RequestLogContext = { model: "", provider: "" };
    const subRes = await handleStrictNativeMessages({
      req: new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "claude-cli/2.1.0", "x-claude-code-session-id": longSession, "x-claude-code-agent-id": "agent-sub-1" },
        body: subBody,
      }),
      config, logCtx: subLog, translatorBudget: subBudget,
    });
    expect(subRes.status).toBe(200);
    expect(sent.at(-1)).toBe(1);
    expect(subLog.claudeRequestShape).toBeDefined();
    expect(resolveAnthropicAccountForSession(hashedSession, config)).toMatchObject({ accountId: b!, reason: "affinity" });
  } finally { subBudget.dispose(); }
  expect(a).not.toBe(b);
});

test("a lapsed proposal cleared by a non-target 2xx spends its refusals before proposedTarget runs", async () => {
  const [a] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity(SESSION, a!);
  const start = Date.now();
  const spy = spyOn(Date, "now").mockImplementation(() => start);
  let settledAt = start;
  try {
    await refuseTwice(config, a!);
    settledAt = start + 61_000;
    spy.mockImplementation(() => settledAt);
    // Bound account `a` answers an in-flight request after the 60 s proposal TTL without calling resolve first.
    serve(a!);
    expect(resolveAnthropicAccountForSession(SESSION, config, settledAt)).toMatchObject({ accountId: a!, reason: "affinity" });
    await refuseOnceMore(config, a!);
    expect(resolveAnthropicAccountForSession(SESSION, config, settledAt)).toMatchObject({ accountId: a!, reason: "affinity" });
  } finally {
    spy.mockRestore();
  }
});
