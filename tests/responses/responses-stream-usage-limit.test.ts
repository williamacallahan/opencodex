import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { ACCOUNT_USAGE_LIMIT_MESSAGE } from "../../src/lib/messages-error-body";
import { formatReturnDate } from "../../src/lib/usage-limit";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { foldChatCompletion } from "../../src/protocols/encoders/chat";
import type { AdapterEvent } from "../../src/types";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { COMBO_TARGET_FAILURE_LINE, guardOperatorLogs } from "../helpers/operator-log-guard";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

/** A spent allowance can also arrive inside a stream the provider already answered 200. */
const originalFetch = globalThis.fetch;
let releaseSpendHome: (() => void) | undefined;
const reset = (): void => { clearComboSelectionState(); clearComboTargetCooldowns(); clearKeyCooldowns(); };
guardOperatorLogs({ warn: [COMBO_TARGET_FAILURE_LINE] });
beforeEach(() => { reset(); releaseSpendHome = acquireOwnedSpendHome(); });
afterEach(() => { releaseSpendHome?.(); releaseSpendHome = undefined; globalThis.fetch = originalFetch; reset(); });

const provider = (name: string, adapter: string) => ({
  adapter, baseUrl: `https://${name}.example/v1`, authMode: "key", apiKey: `sk-${name}`, models: ["gpt-6.2-sol"],
});
function hub(adapter = "openai-responses"): OcxConfig {
  return {
    defaultProvider: "first",
    providers: { first: provider("first", adapter), "codex-lb": provider("codex-lb", adapter) },
    combos: { sol: { strategy: "failover", targets: [
      { provider: "first", model: "gpt-6.2-sol" }, { provider: "codex-lb", model: "gpt-6.2-sol" },
    ] } },
  } as unknown as OcxConfig;
}

const RESET = Math.floor(Date.now() / 1000 + 3 * 86_400) * 1000;
const event = (type: string, data: Record<string, unknown>): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
/** Output first, then the failure: nothing can fail over once text has left. */
const streamed = (error: Record<string, unknown>): Response => new Response(
  event("response.created", { response: { id: "resp_1", status: "in_progress" } })
  + event("response.output_text.delta", { delta: "partial", item_id: "msg_1", output_index: 0, content_index: 0 })
  + event("response.failed", { response: { id: "resp_1", status: "failed", error } }),
  { headers: { "content-type": "text/event-stream" } });
const spent = (): Response => streamed({
  type: "usage_limit_reached", code: "usage_limit_reached", message: "The usage limit has been reached", resets_at: RESET / 1000,
});
const throttled = (): Response => streamed({ type: "rate_limit_error", code: "rate_limit_exceeded", message: "Rate limit reached" });

function upstream(answers: Record<string, () => Response>): void {
  globalThis.fetch = (async (input: string | URL | Request) =>
    answers[new URL(input instanceof Request ? input.url : String(input)).host.replace(".example", "")]!()) as typeof fetch;
}

const log = (): RequestLogContext => ({ model: "", provider: "" }) as RequestLogContext;
const post = (path: string, body: unknown, headers: Record<string, string> = {}): Request => new Request(`http://localhost${path}`, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});
const messages = (cfg: OcxConfig, model: string, stream: boolean): Promise<Response> => handleClaudeMessages(post("/v1/messages",
  { model, max_tokens: 64, stream, messages: [{ role: "user", content: "hi" }] },
  { "user-agent": "claude-cli/2.1.354 (external, cli)", "anthropic-version": "2023-06-01" }), cfg, log());
const chat = (cfg: OcxConfig, model: string, stream: boolean): Promise<Response> => handleChatCompletions(post("/v1/chat/completions",
  { model, stream, messages: [{ role: "user", content: "hi" }] }), cfg, log());
type ErrorBody = { error: { type: string; code?: string; message: string; resets_at?: number } };
/** The error frame a stream ended on. */
async function streamError(response: Response): Promise<ErrorBody["error"]> {
  expect(response.status).toBe(200);
  const frames = (await response.text()).split("\n").filter(line => line.startsWith("data: {"));
  return frames.map(line => JSON.parse(line.slice(6)) as Partial<ErrorBody>).find(frame => frame.error)!.error!;
}
const named = (name: string) => `Usage limit reached for gpt-6.2-sol on ${name}. Next available ${formatReturnDate(RESET)}.`;

describe("a usage limit delivered inside a stream", () => {
  test.each(["messages", "chat"])("%s names the model, the provider and the date", async surface => {
    upstream({ "codex-lb": spent });
    const send = surface === "messages" ? messages : chat;
    const error = await streamError(await send(hub(), "codex-lb/gpt-6.2-sol", true));
    expect(error).toMatchObject({ code: "usage_limit_reached", message: named("codex-lb") });
  });

  test("a collected Messages turn leaves as one refused before the stream", async () => {
    upstream({ "codex-lb": spent });
    const response = await messages(hub(), "codex-lb/gpt-6.2-sol", false);
    expect(response.status).toBe(402);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(2 * 86_400);
    expect((await response.json() as ErrorBody).error).toMatchObject({ type: "billing_error", message: named("codex-lb") });
  });

  test("a collected Chat turn leaves as one refused before the stream", async () => {
    upstream({ "codex-lb": spent });
    const response = await chat(hub(), "codex-lb/gpt-6.2-sol", false);
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(2 * 86_400);
    expect((await response.json() as ErrorBody).error)
      .toMatchObject({ type: "usage_limit_reached", resets_at: RESET / 1000, message: named("codex-lb") });
  });

  test("a failed JSON envelope is answered the same way on Chat", async () => {
    upstream({ "codex-lb": () => Response.json({ id: "resp_1", object: "response", status: "failed", output: [],
      error: { code: "usage_limit_reached", message: "The usage limit has been reached", resets_at: RESET / 1000 } }) });
    const response = await chat(hub(), "codex-lb/gpt-6.2-sol", false);
    expect(response.status).toBe(429);
    expect((await response.json() as ErrorBody).error).toMatchObject({ code: "usage_limit_reached", message: named("codex-lb") });
  });

  test("a combo names the target that served the turn", async () => {
    upstream({ first: () => Response.json({ error: { message: "slow down", type: "rate_limit_error" } }, { status: 429 }), "codex-lb": spent });
    for (const send of [messages, chat]) {
      reset();
      expect((await streamError(await send(hub(), "combo/sol", true))).message).toStartWith(named("codex-lb"));
    }
  });

  test("one spent key of several is not the provider's limit", async () => {
    const cfg = hub();
    cfg.providers["codex-lb"]!.apiKeyPool = [{ id: "a", key: "sk-codex-lb", addedAt: 0 }, { id: "b", key: "sk-other", addedAt: 0 }];
    upstream({ "codex-lb": spent });
    // Claude Code writes "(not your usage limit)" before every 429, so it gets a 529 to retry on.
    for (const [send, status] of [[messages, 529], [chat, 429]] as const) {
      expect((await streamError(await send(cfg, "codex-lb/gpt-6.2-sol", true))).message).toBe(ACCOUNT_USAGE_LIMIT_MESSAGE);
      const collected = await send(cfg, "codex-lb/gpt-6.2-sol", false);
      expect(collected.status).toBe(status);
      expect(collected.headers.get("x-should-retry")).toBeNull();
      expect((await collected.json() as ErrorBody).error.message).toBe(ACCOUNT_USAGE_LIMIT_MESSAGE);
    }
  });

  test("the direct Chat encoder answers a collected turn the same way", async () => {
    const events = (async function* (): AsyncGenerator<AdapterEvent> {
      yield { type: "error", message: "The usage limit has been reached", code: "usage_limit_reached" } as AdapterEvent;
    })();
    const response = await foldChatCompletion(events, {
      model: "m1", translatorBudget: createTranslatorBudget(),
      usageHolds: () => [{ provider: "p1", model: "m1", kind: "usage_limit", until: RESET }],
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect((await response.json() as ErrorBody).error)
      .toMatchObject({ code: "usage_limit_reached", message: `Usage limit reached for m1 on p1. Next available ${formatReturnDate(RESET)}.` });
  });

  test.each(["messages", "chat"])("%s never calls a streamed rate limit a usage limit", async surface => {
    upstream({ "codex-lb": throttled });
    const send = surface === "messages" ? messages : chat;
    const error = await streamError(await send(hub(), "codex-lb/gpt-6.2-sol", true));
    expect(error.code).not.toBe("usage_limit_reached");
    expect(error.message).not.toMatch(/usage limit/i);
  });

  test("an inline error from a Chat provider keeps its date", async () => {
    upstream({ "codex-lb": () => new Response(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" } }] })}\n\n`
      + `data: ${JSON.stringify({ error: { code: "usage_limit_reached", message: "spent", resets_at: RESET / 1000 } })}\n\n`,
      { headers: { "content-type": "text/event-stream" } }) });
    const error = await streamError(await chat(hub("openai-chat"), "codex-lb/gpt-6.2-sol", true));
    expect(error).toMatchObject({ type: "usage_limit_reached", code: "usage_limit_reached" });
    expect(error.message).toContain(formatReturnDate(RESET));
  });
});

describe("a combo target that runs out partway through an answer", () => {
  // The turn cannot move to another target, and the failed one was never cooled: only the retry can be served.
  const partway = (): Response => new Response([
    { choices: [{ index: 0, delta: { role: "assistant", content: "partial" } }] },
    { error: { type: "usage_limit_reached", code: "usage_limit_reached", message: "The usage limit has been reached", resets_at: RESET / 1000 } },
  ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

  test("the collected turn names the limit and stays retryable while another target is ready", async () => {
    for (const [send, status] of [[messages, 529], [chat, 429]] as const) {
      reset();
      upstream({ first: partway, "codex-lb": () => { throw new Error("not in this turn"); } });
      const cfg = hub();
      for (const provider of Object.values(cfg.providers)) provider.adapter = "openai-chat";
      const response = await send(cfg, "combo/sol", false);
      expect(response.status).toBe(status);
      expect(response.headers.get("x-should-retry")).toBeNull();
      expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(2);
      expect((await response.json() as ErrorBody).error.message).toContain("Usage limit reached for gpt-6.2-sol on first.");
    }
  });
});

test("a 402 from one key of several is left as upstream sent it: nothing rotates on that status", async () => {
  const cfg = hub();
  cfg.providers["codex-lb"]!.apiKeyPool = [{ id: "a", key: "sk-codex-lb", addedAt: 0 }, { id: "b", key: "sk-other", addedAt: 0 }];
  upstream({ "codex-lb": () => Response.json({ error: { message: "Your account's weekly quota exceeded", type: "billing_error" } }, { status: 402 }) });
  for (const send of [messages, chat]) {
    const response = await send(cfg, "codex-lb/gpt-6.2-sol", false);
    expect(response.status).toBe(402);
    expect(response.headers.get("retry-after")).toBeNull();
  }
});
