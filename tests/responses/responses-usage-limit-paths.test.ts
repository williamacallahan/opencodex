import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { comboTargetCooldownExpiry } from "../../src/combos/failover";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { handleResponses } from "../../src/server/responses";
import { handleChatCompletions } from "../../src/server/chat-completions";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { COMBO_TARGET_FAILURE_LINE, guardOperatorLogs, UPSTREAM_RETRY_LINE } from "../helpers/operator-log-guard";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

/**
 * Paths that rebuild a refusal (compaction recovery, native Chat combos, verbatim Responses relay,
 * the web-search loop, routing policies) must keep a spent allowance a usage limit, without moving
 * where a request is sent or how long a target cools.
 */
const originalFetch = globalThis.fetch;
let releaseSpendHome: (() => void) | undefined;
const reset = (): void => { clearComboSelectionState(); clearComboTargetCooldowns(); clearKeyCooldowns(); };
guardOperatorLogs({ warn: [COMBO_TARGET_FAILURE_LINE, UPSTREAM_RETRY_LINE] });
beforeEach(() => { reset(); releaseSpendHome = acquireOwnedSpendHome(); });
afterEach(() => { releaseSpendHome?.(); releaseSpendHome = undefined; globalThis.fetch = originalFetch; reset(); });

const DAY = 86_400_000;
const inDays = (days: number): number => Math.floor((Date.now() + days * DAY) / 1000) * 1000;
const provider = (name: string, adapter = "openai-chat") => ({
  adapter, baseUrl: `https://${name}.example/v1`, authMode: "key", apiKey: `sk-${name}`, models: ["m"],
});
function hub(extra: Record<string, unknown> = {}, adapter = "openai-chat"): OcxConfig {
  return { defaultProvider: "a", providers: { a: provider("a", adapter), b: provider("b", adapter) }, ...extra } as unknown as OcxConfig;
}

function upstream(answers: Record<string, () => Response>): string[] {
  const hosts: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).host.replace(".example", "");
    hosts.push(host);
    return answers[host]!();
  }) as typeof fetch;
  return hosts;
}

const refusal = (status: number, error: Record<string, unknown>, headers: Record<string, string> = {}) =>
  (): Response => Response.json({ error }, { status, headers });
const spent = (resetsAt: number) => refusal(429, { type: "usage_limit_reached", code: "usage_limit_reached", resets_at: resetsAt / 1000 });
const worded = { message: "The usage limit has been reached" };

const log = (): RequestLogContext => ({ model: "", provider: "" }) as RequestLogContext;
const post = (path: string, body: unknown, headers: Record<string, string> = {}): Request => new Request(`http://localhost${path}`, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});
const responses = (cfg: OcxConfig, model: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<Response> =>
  handleResponses(post("/v1/responses", { model, stream: false, input: "hi", ...extra }, headers), cfg, log());
type ErrorBody = { error: { type: string; code?: string | null; message: string; resets_at?: number; plan_type?: string } };
const errorOf = async (response: Response): Promise<ErrorBody["error"]> => (await response.json() as ErrorBody).error;
const usageLimit = { type: "usage_limit_reached", code: "usage_limit_reached" };

describe("compaction recovery", () => {
  const config = () => hub({ compactionRecovery: { enabled: true, model: "b/m" } });
  const compact = { input: [{ type: "message", role: "user", content: "Keep marker ALPHA." }, { type: "compaction_trigger" }] };
  const summary = (): Response => Response.json({
    id: "c1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Summary." }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  });

  test("a 5xx that words a usage limit still moves the compaction to the fallback model", async () => {
    const hosts = upstream({ a: refusal(502, worded), b: summary });
    const response = await responses(config(), "a/m", compact);
    expect(hosts.at(-1)).toBe("b");
    expect(response.status).toBe(200);
  });

  test("a spent allowance with recovery enabled keeps its usage limit and reset", async () => {
    const at = inDays(3);
    const hosts = upstream({ a: spent(at), b: summary });
    const response = await responses(config(), "a/m", compact);
    expect(hosts).not.toContain("b");
    expect(response.status).toBe(429);
    expect(await errorOf(response)).toMatchObject({ ...usageLimit, resets_at: at / 1000 });
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(DAY / 1000);
  });
});

test("a native Chat combo child keeps its short cooldown while the client is told the usage limit", async () => {
  upstream({ a: refusal(429, { ...worded, type: "rate_limit_error" }), b: refusal(429, { ...worded, type: "rate_limit_error" }) });
  const cfg = hub({
    protocols: { rollout: { nativeChatCombos: true } },
    combos: { pair: { strategy: "failover", targets: [{ provider: "a", model: "m" }, { provider: "b", model: "m" }] } },
  });
  const started = Date.now();
  const response = await handleChatCompletions(
    post("/v1/chat/completions", { model: "combo/pair", stream: false, messages: [{ role: "user", content: "hi" }] }), cfg, log());
  for (const name of ["a", "b"]) {
    expect(comboTargetCooldownExpiry("pair", { provider: name, model: "m" })! - started).toBeLessThan(10_000);
  }
  expect(response.status).toBe(429);
  expect(await errorOf(response)).toMatchObject(usageLimit);
  expect(response.headers.get("x-should-retry")).toBe("false");
});

describe("a Responses relay", () => {
  const relay = () => hub({}, "openai-responses");

  test.each([
    ["a Retry-After no request-rate window asks for", refusal(429, { message: "Too many requests", type: "rate_limit_error" }, { "retry-after": "200000" })],
    ["a spent token plan", refusal(429, { message: "Your token-plan 1-week quota has been exhausted" })],
    ["a 502 that words the limit", refusal(502, worded)],
  ])("%s is answered as a usage limit", async (_label, answer) => {
    upstream({ a: answer });
    const response = await responses(relay(), "a/m");
    expect(response.status).toBe(429);
    const error = await errorOf(response);
    expect(error).toMatchObject(usageLimit);
    expect(error.message).toStartWith("Usage limit reached for m on a.");
    expect(response.headers.get("x-should-retry")).toBe("false");
  });

  test("keeps the relayed quota headers and plan, and drops the short recheck advice", async () => {
    const at = inDays(3);
    upstream({ a: refusal(429, { ...usageLimit, message: "spent", resets_at: at / 1000, plan_type: "pro" },
      { "retry-after": "300", "x-codex-primary-used-percent": "100" }) });
    const response = await responses(relay(), "a/m");
    expect(await errorOf(response)).toMatchObject({ ...usageLimit, resets_at: at / 1000, plan_type: "pro" });
    expect(response.headers.get("x-codex-primary-used-percent")).toBe("100");
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(DAY / 1000);
  });

  test("relays a real rate limit as it arrived", async () => {
    const error = { message: "Rate limit reached for requests", type: "rate_limit_error", code: "rate_limit_exceeded" };
    upstream({ a: refusal(429, error, { "retry-after": "20" }) });
    const response = await responses(relay(), "a/m");
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("20");
    expect(await errorOf(response)).toEqual(error);
  });
});

test("a web-search turn keeps the usage limit and date its first model call was refused with", async () => {
  const at = inDays(3);
  const hosts = upstream({ a: spent(at) });
  const cfg = hub({ webSearchSidecar: { backend: "exa", exaApiKey: "fixture-only" } });
  const response = await responses(cfg, "a/m", { tools: [{ type: "web_search" }] });
  expect(hosts).toEqual(["a"]);
  expect(response.status).toBe(429);
  expect(await errorOf(response)).toMatchObject({ ...usageLimit, resets_at: at / 1000 });
});

describe("a routing policy whose candidates all refuse", () => {
  const policy = () => hub({ routingProfiles: { pr: { candidates: [{ provider: "a", model: "m" }, { provider: "b", model: "m" }] } } });

  test("stays retryable while one candidate is only rate limited", async () => {
    const at = inDays(3);
    const hosts = upstream({ a: refusal(429, { message: "Too many requests", type: "rate_limit_error" }, { "retry-after": "20" }), b: spent(at) });
    const response = await responses(policy(), "policy/pr");
    expect(hosts).toContain("b");
    // Both candidates were tried, so callers keep the 429 their own fallback starts on, as with a combo.
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBeNull();
    expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(20);
    const error = await errorOf(response);
    expect(error.code).toBe("rate_limit_exceeded");
    expect(error.message).toContain("a is rate limited");
    expect(error.message).toContain("b is out of usage until ");
  });

  test("gives the first return date when every candidate is spent", async () => {
    const [early, late] = [inDays(1), inDays(3)];
    upstream({ a: spent(early), b: spent(late) });
    const response = await responses(policy(), "policy/pr");
    expect(response.status).toBe(429);
    expect(await errorOf(response)).toMatchObject({ ...usageLimit, resets_at: early / 1000 });
  });
});
