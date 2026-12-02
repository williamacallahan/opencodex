/**
 * A repeat of a headerless 429 steers new placements away from the refusing account instead of pausing it:
 * sessions already bound to it keep being served by it, and only a stated delay excludes it for everyone.
 * Each case reads the account (the Bearer) that serves the NEXT request through handleResponses.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../../helpers/remove-tree";
import { bindAnthropicSessionAffinity, clearAnthropicAccountPoolState, commitAnthropicSelectionRouting, forgetAnthropicFailoverQuorum, pickAlternateAnthropicAccount, resetAnthropicRoutingForManualSelection, resolveAnthropicAccountForSession } from "../../../src/oauth/anthropic-routing";
import { flushAnthropicSessionAffinity } from "../../../src/oauth/anthropic-session-affinity-store";
import { bindAnthropicRefusalCredential, rotateAnthropicAccountOnResponse } from "../../../src/oauth/anthropic-account-refusal";
import { anthropicRatePauseUntil, pauseAnthropicRateAdmission } from "../../../src/oauth/anthropic-rate-limit-policy";
import { clearGenericFailoverHealth } from "../../../src/oauth/generic-account-failover";
import { captureOAuthAccountSelection, credentialGeneration, getAccountCredential, getAccountSet, saveCredential, setActiveAccount } from "../../../src/oauth/store";
import { clearAccountQuotaCache, resetProviderQuotaReconcileStateForTests } from "../../../src/providers/quota";
import { clearResponseStateForTests } from "../../../src/responses/state";
import { handleResponses } from "../../../src/server/responses";
import type { OcxConfig, OcxProviderConfig } from "../../../src/types";

const originalHome = process.env.OPENCODEX_HOME;
const originalFetch = globalThis.fetch;
const MODEL = "claude-sonnet-4-5";
let home: string;
let releaseSpendHome: (() => void) | undefined;
/** The index of the account (0 = first seeded) each physical send used, in order. */
let sent: number[];
/** Whether account 0 answers (true) or refuses without headers (false). */
let firstAccountAnswers: boolean;

beforeEach(() => {
  globalThis.fetch = (async () => { throw new Error("Unexpected global fetch in steering test"); }) as typeof fetch;
  home = mkdtempSync(join(tmpdir(), "ocx-anthropic-steering-"));
  process.env.OPENCODEX_HOME = home;
  sent = [];
  firstAccountAnswers = true;
  clearAnthropicAccountPoolState();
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

async function seed(count: number): Promise<string[]> {
  for (let index = 0; index < count; index++) {
    await saveCredential("anthropic", {
      access: `steer-access-${index}`, refresh: `steer-refresh-${index}`,
      expires: Date.now() + 3_600_000, accountId: `steer-account-${index}`,
    });
  }
  const ids = getAccountSet("anthropic")!.accounts.map(account => account.id);
  await setActiveAccount("anthropic", ids[0]!);
  return ids;
}

/** A 429 with no rate-limit headers: a refusal of this request only, never a quota verdict on the account. */
function headerless(): Response {
  return Response.json({ error: { type: "rate_limit_error", message: "synthetic request refusal" } }, { status: 429 });
}

function answer(): Response {
  return Response.json({
    id: "msg_synthetic", type: "message", role: "assistant", model: MODEL,
    content: [{ type: "text", text: "The answer is complete." }], stop_reason: "end_turn",
    usage: { input_tokens: 8, output_tokens: 6 },
  }, { headers: { "anthropic-ratelimit-unified-5h-utilization": "0.23", "anthropic-ratelimit-unified-7d-utilization": "0.47" } });
}

/** Account 0 answers or refuses by `firstAccountAnswers`; every other account answers. */
function poolConfig(pool: NonNullable<OcxConfig["anthropicAccountPool"]> = { enabled: true }): OcxConfig {
  const transport = (async (_input, init) => {
    const account = Number(/access-(\d+)$/.exec(new Headers(init?.headers).get("authorization") ?? "")?.[1]);
    sent.push(account);
    return account === 0 && !firstAccountAnswers ? headerless() : answer();
  }) as typeof fetch;
  const provider: OcxProviderConfig & { fetch: typeof fetch } = {
    adapter: "anthropic", baseUrl: "https://anthropic-steering.test", authMode: "oauth", models: [MODEL], fetch: transport,
  };
  return { port: 0, defaultProvider: "anthropic", anthropicAccountPool: pool, providers: { anthropic: provider } };
}

function post(config: OcxConfig, session: string): Promise<Response> {
  return handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json", session_id: session },
    body: JSON.stringify({ model: `anthropic/${MODEL}`, input: "Answer briefly", stream: false }),
  }), config, { model: "", provider: "" });
}

/** One refused request of another session, which counts as one strike on the account. */
async function refuse(config: OcxConfig, accountId: string, response: Response = headerless()): Promise<void> {
  const cred = getAccountCredential("anthropic", accountId)!;
  bindAnthropicRefusalCredential(response, { provider: "anthropic", accountId, accessToken: cred.access, generation: credentialGeneration(cred) });
  await rotateAnthropicAccountOnResponse(response, { config, accountId, canRetry: false });
}

/** A headerless repeat: the account's second strike, with no success between. */
async function repeat(config: OcxConfig, accountId: string): Promise<void> {
  await refuse(config, accountId);
  await refuse(config, accountId);
}

test("a bystander bound to the account is served by it during a headerless repeat while a new session goes to the sibling", async () => {
  const [a] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity("bystander", a!);
  await repeat(config, a!);
  expect((await post(config, "bystander")).status).toBe(200);
  expect(sent.at(-1)).toBe(0);
  expect((await post(config, "fresh")).status).toBe(200);
  expect(sent.at(-1)).toBe(1);
});

test("the session that supplies the account's second strike is served by the sibling, stays bound, and the account is not paused", async () => {
  const [a] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity("second-strike", a!);
  await refuse(config, a!);
  firstAccountAnswers = false;
  expect((await post(config, "second-strike")).status).toBe(200);
  expect(sent).toEqual([0, 1]);
  expect(anthropicRatePauseUntil(a!)).toBeUndefined();
  firstAccountAnswers = true;
  expect((await post(config, "second-strike")).status).toBe(200);
  expect(sent.at(-1)).toBe(0);
});

test("a repeat's resend goes to the sibling, not back to the account, even after a bystander's success reset its strikes", async () => {
  const [a] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity("refused", a!);
  bindAnthropicSessionAffinity("bystander", a!);
  await repeat(config, a!);
  expect((await post(config, "bystander")).status).toBe(200);
  expect(sent).toEqual([0]);
  // The bystander's 2xx reset the account's strikes, so this refusal counts as its first.
  firstAccountAnswers = false;
  expect((await post(config, "refused")).status).toBe(200);
  expect(sent).toEqual([0, 0, 1]);
});

test("a pending manual pick is not spent on a steered account and is honored once the steer ends", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  let currentNow = Date.now();
  const nowSpy = spyOn(Date, "now").mockImplementation(() => currentNow);
  try {
    resetAnthropicRoutingForManualSelection(a!);
    await repeat(config, a!);
    expect(resolveAnthropicAccountForSession("new-session", config, currentNow)).toMatchObject({ accountId: b! });
    expect(resolveAnthropicAccountForSession("new-session", config, currentNow).reason).not.toBe("manual");
    expect((await post(config, "new-session")).status).toBe(200);
    expect(sent).toEqual([1]);
    // Two minutes is past the longest steer step; real dispatch honors the preserved manual pick.
    currentNow += 130_000;
    expect(resolveAnthropicAccountForSession("after-steer", config, currentNow)).toMatchObject({ accountId: a!, reason: "manual" });
    expect((await post(config, "after-steer")).status).toBe(200);
    expect(sent).toEqual([1, 0]);
  } finally {
    nowSpy.mockRestore();
  }
});

test("a fallback route widens past a steered declared account", async () => {
  const [a] = await seed(2);
  const config = poolConfig({ enabled: true, routes: [{ name: "declared", match: "claude-sonnet-*", accounts: [a!], fallback: true }] });
  await repeat(config, a!);
  expect((await post(config, "fresh")).status).toBe(200);
  expect(sent.at(-1)).toBe(1);
});

test("a strict route does not widen: a new session is placed on its steered declared account", async () => {
  const [a] = await seed(2);
  const config = poolConfig({ enabled: true, routes: [{ name: "declared", match: "claude-sonnet-*", accounts: [a!] }] });
  await repeat(config, a!);
  expect((await post(config, "fresh")).status).toBe(200);
  expect(sent.at(-1)).toBe(0);
});

test("when every account is steered a new session is still placed and no alternate is offered", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  await repeat(config, a!);
  await repeat(config, b!);
  expect((await post(config, "fresh")).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(pickAlternateAnthropicAccount(config, a!, Date.now(), null, MODEL)).toBeNull();
});

test("an overlapping 429 with a stated delay pauses the steered account for everyone", async () => {
  const [a] = await seed(2);
  const config = poolConfig();
  bindAnthropicSessionAffinity("bystander", a!);
  await repeat(config, a!);
  await refuse(config, a!, Response.json({ error: { type: "rate_limit_error", message: "synthetic" } }, { status: 429, headers: { "retry-after": "60" } }));
  expect((anthropicRatePauseUntil(a!) ?? 0) - Date.now()).toBeGreaterThan(50_000);
  expect((await post(config, "bystander")).status).toBe(200);
  expect(sent.at(-1)).toBe(1);
});

test("a steer ends with the credential generation it was recorded against", async () => {
  const [a] = await seed(2);
  const config = poolConfig();
  await repeat(config, a!);
  expect((await post(config, "before-login")).status).toBe(200);
  expect(sent.at(-1)).toBe(1);
  await saveCredential("anthropic", {
    access: "rotated-access-0", refresh: "rotated-refresh-0", expires: Date.now() + 3_600_000, accountId: "steer-account-0",
  });
  await setActiveAccount("anthropic", a!);
  expect((await post(config, "after-login")).status).toBe(200);
  expect(sent.at(-1)).toBe(0);
});

test("serving a bound session while a manual pick is steered preserves the manual pick until the steer ends", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  let currentNow = Date.now();
  const nowSpy = spyOn(Date, "now").mockImplementation(() => currentNow);
  try {
    bindAnthropicSessionAffinity("bound-b", b!);
    resetAnthropicRoutingForManualSelection(a!);
    await repeat(config, a!);
    expect((await post(config, "bound-b")).status).toBe(200);
    expect(sent).toEqual([1]);
    currentNow += 130_000;
    expect(resolveAnthropicAccountForSession("after-serve", config, currentNow)).toMatchObject({ accountId: a!, reason: "manual" });
    expect((await post(config, "after-serve")).status).toBe(200);
    expect(sent).toEqual([1, 0]);
  } finally {
    nowSpy.mockRestore();
  }
});

test("an aborted placement of another account preserves an existing manual pick", async () => {
  const [a, b] = await seed(2);
  const config = poolConfig();
  resetAnthropicRoutingForManualSelection(a!);
  const expected = captureOAuthAccountSelection("anthropic")!;
  await setActiveAccount("anthropic", b!);
  const committed = captureOAuthAccountSelection("anthropic")!;
  expect(
    commitAnthropicSelectionRouting(b!, expected, committed, {
      config,
      intent: "place",
      reason: "round-robin",
      sessionKey: "aborted-session",
      routeDecision: { position: 1, accounts: [a!], fallback: false },
    }),
  ).toBe(false);
  expect(resolveAnthropicAccountForSession("after-abort", config)).toMatchObject({ accountId: a!, reason: "manual" });
  expect((await post(config, "after-abort")).status).toBe(200);
  expect(sent).toEqual([0]);
});
