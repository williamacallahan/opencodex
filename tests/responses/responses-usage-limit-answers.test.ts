import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearComboSelectionState, clearComboTargetCooldowns, coolComboTarget } from "../../src/combos";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { setKeyCooldown } from "../../src/providers/api-key-cooldowns";
import { providerUsageHolds } from "../../src/server/responses/provider-usage-limit";
import { handleResponses } from "../../src/server/responses/core";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { formatReturnDate } from "../../src/lib/usage-limit";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { COMBO_TARGET_FAILURE_LINE, guardOperatorLogs } from "../helpers/operator-log-guard";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

/**
 * On 2026-12-23 codex-lb answered 429 `usage_limit_reached` with a reset three days away. The hub
 * relayed it as "The provider rate limit was reached; retry later", and answered every later request
 * "No available targets for combo; review target availability, quota and cooldowns (retry in ~5m)".
 */
const originalFetch = globalThis.fetch;
let releaseSpendHome: (() => void) | undefined;
const reset = (): void => { clearComboSelectionState(); clearComboTargetCooldowns(); clearKeyCooldowns(); };
guardOperatorLogs({ warn: [COMBO_TARGET_FAILURE_LINE] });
beforeEach(() => { reset(); releaseSpendHome = acquireOwnedSpendHome(); });
afterEach(() => { releaseSpendHome?.(); releaseSpendHome = undefined; globalThis.fetch = originalFetch; reset(); });

const provider = (name: string, adapter: string) => ({
  adapter, baseUrl: `https://${name}.example/v1`, authMode: "key", apiKey: `sk-${name}`, models: ["gpt-6.2-sol"],
});
function hub(adapter: string): OcxConfig {
  return {
    defaultProvider: "first",
    providers: { first: provider("first", adapter), "codex-lb": provider("codex-lb", adapter) },
    combos: { sol: { strategy: "failover", targets: [
      { provider: "first", model: "gpt-6.2-sol" }, { provider: "codex-lb", model: "gpt-6.2-sol" },
    ] } },
  } as unknown as OcxConfig;
}

const DAY = 86_400_000;
const inDays = (days: number): number => Math.floor((Date.now() + days * DAY) / 1000) * 1000;
/** codex-lb's recorded refusal, with its short recheck advice beside the real reset. */
const spent = (resetsAt: number): Response => Response.json({ error: {
  message: "Usage limit reached on all 10 eligible accounts. The earliest reset is 2026-12-26T21:58:55Z (in 72h 57m).",
  type: "usage_limit_reached", code: "usage_limit_reached", resets_at: resetsAt / 1000,
} }, { status: 429, headers: { "retry-after": "300", "x-should-retry": "false" } });
const tooManyRequests = (): Response => Response.json(
  { error: { message: "Rate limit reached for requests", type: "rate_limit_error", code: "rate_limit_exceeded" } },
  { status: 429, headers: { "retry-after": "20" } });

function upstream(answers: Record<string, () => Response>): string[] {
  const hosts: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).host.replace(".example", "");
    hosts.push(host);
    return answers[host]!();
  }) as typeof fetch;
  return hosts;
}

const log = (): RequestLogContext => ({ model: "", provider: "" }) as RequestLogContext;
const post = (path: string, body: unknown, headers: Record<string, string> = {}): Request => new Request(`http://localhost${path}`, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});
const CLAUDE_CODE = { "user-agent": "claude-cli/2.1.354 (external, cli)", "anthropic-version": "2023-06-01" };
const messages = (cfg: OcxConfig, model: string, headers: Record<string, string> = CLAUDE_CODE, stream = false): Promise<Response> =>
  handleClaudeMessages(post("/v1/messages", { model, max_tokens: 64, stream, messages: [{ role: "user", content: "hi" }] }, headers), cfg, log());
const responses = (cfg: OcxConfig, model: string): Promise<Response> =>
  handleResponses(post("/v1/responses", { model, stream: false, input: "hi" }), cfg, log());
const chat = (cfg: OcxConfig, model: string): Promise<Response> =>
  handleChatCompletions(post("/v1/chat/completions", { model, stream: false, messages: [{ role: "user", content: "hi" }] }), cfg, log());
type ErrorBody = { error: { type: string; code?: string; message: string; resets_at?: number } };
const errorOf = async (response: Response): Promise<ErrorBody["error"]> => (await response.json() as ErrorBody).error;

describe.each(["openai-responses", "openai-chat"])("a usage limit through a %s provider", adapter => {
  test("Claude Code is told the limit, both providers and both return dates, now and on the next request", async () => {
    const [early, late] = [inDays(1.5), inDays(3)];
    const hosts = upstream({ first: () => spent(late), "codex-lb": () => spent(early) });
    const cfg = hub(adapter);
    for (const attempt of ["dispatched", "still cooling"]) {
      const response = await messages(cfg, "combo/sol");
      const error = await errorOf(response);
      // Claude Code prefixes every 429 with "(not your usage limit)", so this one is a 402.
      expect({ attempt, status: response.status, type: error.type }).toEqual({ attempt, status: 402, type: "billing_error" });
      expect(error.message).toBe("Usage limit reached for gpt-6.2-sol on every available provider. Next available: "
        + `codex-lb ${formatReturnDate(early)}; first ${formatReturnDate(late)}.`);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(Math.abs(Number(response.headers.get("retry-after")) - (early - Date.now()) / 1000)).toBeLessThan(5);
    }
    expect(hosts).toEqual(["first", "codex-lb"]);
  });

  test("Codex and Chat clients get usage_limit_reached with the reset, and other Messages clients a 429", async () => {
    const at = inDays(3);
    upstream({ first: () => spent(at), "codex-lb": () => spent(at) });
    const cfg = hub(adapter);
    for (const send of [responses, responses, chat]) {
      const response = await send(cfg, "combo/sol");
      const error = await errorOf(response);
      expect(response.status).toBe(429);
      expect(error).toMatchObject({ type: "usage_limit_reached", code: "usage_limit_reached", resets_at: at / 1000 });
      expect(error.message).toContain(formatReturnDate(at));
      expect(response.headers.get("x-should-retry")).toBe("false");
    }
    const other = await messages(cfg, "combo/sol", { "user-agent": "anthropic-sdk-python/1.0" });
    expect(other.status).toBe(429);
    expect(await errorOf(other)).toMatchObject({ type: "rate_limit_error", code: "usage_limit_reached" });
  });

  test("a model sent straight to one provider names that provider and its date", async () => {
    const at = inDays(3);
    upstream({ "codex-lb": () => spent(at) });
    const response = await messages(hub(adapter), "codex-lb/gpt-6.2-sol");
    expect(response.status).toBe(402);
    expect((await errorOf(response)).message).toBe(`Usage limit reached for gpt-6.2-sol on codex-lb. Next available ${formatReturnDate(at)}.`);
  });

  test("a real rate limit stays a retryable 429 and never says usage limit", async () => {
    upstream({ first: tooManyRequests, "codex-lb": tooManyRequests });
    const response = await messages(hub(adapter), "combo/sol");
    const error = await errorOf(response);
    expect(response.status).toBe(429);
    expect(error.type).toBe("rate_limit_error");
    expect(error.message).toBe("The provider rate limit was reached; retry later.");
    expect(response.headers.get("retry-after")).toBe("20");
    expect(response.headers.get("x-should-retry")).toBeNull();
  });

  test("one spent provider and one short cooldown is a retryable outage that explains both", async () => {
    const at = inDays(3);
    upstream({ first: tooManyRequests, "codex-lb": () => spent(at) });
    const cfg = hub(adapter);
    for (let request = 0; request < 2; request++) {
      const response = await messages(cfg, "combo/sol");
      const error = await errorOf(response);
      expect(response.status).toBe(529);
      expect(error.message).toMatch(/^No available targets for combo: first is rate limited \(too many requests\) for \d+s; codex-lb is out of usage until /);
      expect(error.message).toContain(formatReturnDate(at));
      expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(20);
      expect(response.headers.get("x-should-retry")).toBeNull();
    }
  });
});

test("a reset that has already passed is not offered as the next return date", async () => {
  const cfg = hub("openai-chat");
  const now = Date.now();
  for (const name of ["first", "codex-lb"]) {
    coolComboTarget("sol", { provider: name, model: "gpt-6.2-sol" }, { now: now - 60_000, status: 429, cooldownMs: 300_000, usageLimit: { resetsAt: now - 1_000 } });
  }
  const response = await messages(cfg, "combo/sol");
  expect(response.status).toBe(529);
  expect((await errorOf(response)).message).not.toMatch(/usage/i);
});

test("a spent provider that names no date says so instead of inventing one", async () => {
  upstream({ "codex-lb": () => Response.json({ error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }, { status: 429 }) });
  const response = await messages(hub("openai-chat"), "codex-lb/gpt-6.2-sol");
  expect(response.status).toBe(402);
  expect((await errorOf(response)).message).toBe("Usage limit reached for gpt-6.2-sol on codex-lb. The provider did not give a return date.");
  expect(response.headers.get("retry-after")).toBeNull();
});

describe("one spent credential is not a spent provider", () => {
  const keyPool = (): OcxConfig => {
    const cfg = hub("openai-responses");
    const row = cfg.providers["codex-lb"]!;
    row.apiKeyPool = ["k1", "k2", "k3"].map(id => ({ id, key: `sk-${id}`, addedAt: 0 })) as typeof row.apiKeyPool;
    row.apiKey = "sk-k1";
    return cfg;
  };

  test("a key pool with an untried or briefly held key keeps the client retrying, and all keys spent is dated by the first", () => {
    const at = inDays(3);
    const cfg = keyPool();
    // What a rotation records: a minutes-long cooldown, with what the refusal said about the allowance.
    const spend = (key: string, resetsAt: number) => setKeyCooldown("codex-lb", key, Date.now() + 600_000, { resetsAt });
    const holds = () => providerUsageHolds(cfg, "codex-lb", "gpt-6.2-sol", { resetsAt: at });
    spend("k1", at);
    spend("k2", at);
    expect(holds()).toEqual([]);
    setKeyCooldown("codex-lb", "k3", Date.now() + 20_000);
    expect(holds()).toEqual([]);
    const early = inDays(2);
    spend("k3", early);
    expect(holds()).toEqual([{ provider: "codex-lb", model: "gpt-6.2-sol", kind: "usage_limit", until: early }]);
  });
});

test("a target whose short cooldown lapsed while another was tried keeps the answer retryable", async () => {
  const at = inDays(3);
  upstream({
    first: () => Response.json({ error: { message: "Rate limit reached for requests", type: "rate_limit_error" } }, { status: 429, headers: { "retry-after": "0" } }),
    "codex-lb": () => spent(at),
  });
  const slow = globalThis.fetch;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    if (String(args[0] instanceof Request ? args[0].url : args[0]).includes("codex-lb")) await Bun.sleep(20);
    return slow(...args);
  }) as typeof fetch;
  const response = await messages(hub("openai-chat"), "combo/sol");
  expect(response.status).toBe(529);
  expect(response.headers.get("x-should-retry")).toBeNull();
  expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(1);
  expect((await errorOf(response)).message).toContain(`codex-lb is out of usage until ${formatReturnDate(at)}`);
});

test("a provider that says to look again in a minute is not answered as final", async () => {
  upstream({ "codex-lb": () => Response.json({ error: { type: "usage_limit_reached", code: "usage_limit_reached" } }, { status: 429, headers: { "retry-after": "60" } }) });
  for (const send of [responses, chat]) {
    const response = await send(hub("openai-chat"), "codex-lb/gpt-6.2-sol");
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBeNull();
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(55);
    expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(60);
  }
});

describe("a combo whose other target was spent before this request", () => {
  const cooled = (at: number, cfg = hub("openai-chat")): OcxConfig => {
    coolComboTarget("sol", { provider: "first", model: "gpt-6.2-sol" }, { status: 429, cooldownMs: 600_000, usageLimit: { resetsAt: at } });
    return cfg;
  };

  test.each([401, 402, 403, 404])("a last target that answers %i does not hide the date", async status => {
    const at = inDays(3);
    upstream({ first: () => spent(at), "codex-lb": () => Response.json({ error: { message: "refused", type: "invalid_request_error" } }, { status }) });
    const response = await responses(status === 401 || status === 403 ? cooled(at) : hub("openai-chat"), "combo/sol");
    expect(response.status).toBe(429);
    expect(await errorOf(response)).toMatchObject({ code: "usage_limit_reached", resets_at: at / 1000 });
  });

  test("a row the previous version stored has no date to give: its end is only the table's cap", async () => {
    upstream({ "codex-lb": () => spent(inDays(3)) });
    for (const provider of ["first", "codex-lb"]) coolComboTarget("sol", { provider, model: "gpt-6.2-sol" }, { status: 429, retryAfter: "432000" });
    const error = await errorOf(await responses(hub("openai-chat"), "combo/sol"));
    expect(error.code).toBe("usage_limit_reached");
    expect(error.resets_at).toBeUndefined();
    expect(error.message).not.toContain("2026-");
  });
});

test("one spent key of a combo target is not the provider's limit, now or while the target cools", async () => {
  const cfg = hub("openai-chat");
  const row = cfg.providers["codex-lb"]!;
  row.apiKeyPool = ["k1", "k2"].map(id => ({ id, key: `sk-${id}`, addedAt: 0 })) as typeof row.apiKeyPool;
  row.apiKey = "sk-k1";
  cfg.combos!.sol = { strategy: "failover", targets: [{ provider: "codex-lb", model: "gpt-6.2-sol" }] };
  upstream({ "codex-lb": () => Response.json({ error: { message: "Too many requests" } }, { status: 429, headers: { "retry-after": "200000" } }) });
  for (const attempt of ["dispatched", "still cooling"]) {
    const response = await responses(cfg, "combo/sol");
    expect({ attempt, retry: response.headers.get("x-should-retry") }).toEqual({ attempt, retry: null });
    expect((await errorOf(response)).code).not.toBe("usage_limit_reached");
  }
});

test("Claude Code retries on another account without reading \"not your usage limit\" about a spent one", async () => {
  const cfg = hub("openai-chat");
  const row = cfg.providers["codex-lb"]!;
  row.apiKeyPool = ["k1", "k2", "k3", "k4", "k5", "k6"].map(id => ({ id, key: `sk-${id}`, addedAt: 0 })) as typeof row.apiKeyPool;
  row.apiKey = "sk-k1";
  upstream({ "codex-lb": () => spent(inDays(3)) });
  const response = await messages(cfg, "codex-lb/gpt-6.2-sol");
  // Every 429 gets that prefix in a subscription session; a 529 does not.
  expect(response.status).toBe(529);
  expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(2);
  expect((await errorOf(response)).message).toBe("The account serving this session reached its usage limit; retry to continue on another account.");
});
