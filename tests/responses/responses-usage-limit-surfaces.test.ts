import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { createClaudeCliAdapter } from "../../src/adapters/claude-cli/adapter";
import { checkClaudeUsageAdmission, parseClaudeReset, setClaudeUsagePreflightForTests } from "../../src/adapters/claude-cli/usage-admission";
import { getAdapterDefinition } from "../../src/adapters/registry";
import type { ProviderAdapter } from "../../src/adapters/base";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { comboTargetCooldownExpiry } from "../../src/combos/failover";
import { runWithImageBridge } from "../../src/images/loop";
import type { ImageBridgePlan } from "../../src/images/types";
import { ACCOUNT_USAGE_LIMIT_MESSAGE } from "../../src/lib/messages-error-body";
import { formatReturnDate } from "../../src/lib/usage-limit";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleResponses } from "../../src/server/responses";
import type { AdapterEvent, OcxConfig, OcxParsedRequest } from "../../src/types";
import { COMBO_TARGET_FAILURE_LINE, guardOperatorLogs } from "../helpers/operator-log-guard";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

/**
 * The producers and lanes that used to flatten a spent allowance on its way to the client: adapter
 * events, sidecar loops, the native Messages and Chat lanes, and the Claude CLI.
 */
const originalFetch = globalThis.fetch;
let releaseSpendHome: (() => void) | undefined;
const reset = (): void => { clearComboSelectionState(); clearComboTargetCooldowns(); clearKeyCooldowns(); };
beforeEach(() => { reset(); releaseSpendHome = acquireOwnedSpendHome(); });
afterEach(() => { releaseSpendHome?.(); releaseSpendHome = undefined; globalThis.fetch = originalFetch; reset(); });

const RESET = Math.floor(Date.now() / 1000 + 3 * 86_400) * 1000;
const spentError = { type: "usage_limit_reached", code: "usage_limit_reached", message: "The usage limit has been reached", resets_at: RESET / 1000 };
const named = (model: string, provider: string) => `Usage limit reached for ${model} on ${provider}. Next available ${formatReturnDate(RESET)}.`;

const provider = (name: string, adapter: string, extra: Record<string, unknown> = {}) => ({
  adapter, baseUrl: `https://${name}.example/v1`, authMode: "key", apiKey: `sk-${name}`, models: ["m"], ...extra,
});
const twoKeys = { apiKeyPool: [{ id: "k0", key: "sk-a", addedAt: 0 }, { id: "k1", key: "sk-a-1", addedAt: 0 }] };
const hub = (providers: Record<string, unknown>, extra: Record<string, unknown> = {}): OcxConfig =>
  ({ defaultProvider: Object.keys(providers)[0], providers, ...extra }) as unknown as OcxConfig;
const combo = { combos: { c: { strategy: "failover", targets: [{ provider: "a", model: "m" }, { provider: "b", model: "m" }] } } };
const nativeMessages = { protocols: { rollout: { managedMessagesNative: true, nativeMessagesCombos: true } } };

const data = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const event = (type: string, value: Record<string, unknown>): string => `event: ${type}\n${data({ type, ...value })}`;
const sse = (...frames: string[]): Response => new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } });
const chatStream = (error: Record<string, unknown> = spentError) => (): Response =>
  sse(data({ choices: [{ index: 0, delta: { role: "assistant", content: "partial" } }] }), data({ error }));
const messagesStream = (error: Record<string, unknown> = spentError, output = true) => (): Response => sse(
  event("message_start", { message: { id: "msg", type: "message", role: "assistant", content: [], model: "m", usage: { input_tokens: 1, output_tokens: 1 } } }),
  ...(output ? [event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "partial" } })] : []),
  event("error", { error }));

function upstream(answer: (host: string) => Response): void {
  globalThis.fetch = (async (input: string | URL | Request) =>
    answer(new URL(input instanceof Request ? input.url : String(input)).host.replace(".example", ""))) as typeof fetch;
}

const log = (): RequestLogContext => ({ model: "", provider: "" }) as RequestLogContext;
const post = (path: string, body: unknown, headers: Record<string, string> = {}): Request => new Request(`http://localhost${path}`, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});
const messages = (cfg: OcxConfig, model: string, stream = false, extra: Record<string, unknown> = {}): Promise<Response> =>
  handleClaudeMessages(post("/v1/messages", { model, max_tokens: 64, stream, messages: [{ role: "user", content: "hi" }], ...extra },
    { "user-agent": "claude-cli/2.1.354 (external, cli)", "anthropic-version": "2023-06-01" }), cfg, log());
const chat = (cfg: OcxConfig, model: string, stream = false): Promise<Response> =>
  handleChatCompletions(post("/v1/chat/completions", { model, stream, messages: [{ role: "user", content: "hi" }] }), cfg, log());
const responses = (cfg: OcxConfig, model: string, stream = false, extra: Record<string, unknown> = {}): Promise<Response> =>
  handleResponses(post("/v1/responses", { model, stream, input: "hi", ...extra }), cfg, log());

type ErrorBody = { type?: string; code?: string | null; message: string; resets_at?: number };
const errorOf = async (response: Response): Promise<ErrorBody> => (await response.json() as { error: ErrorBody }).error;
/** The error a stream ended on: an error frame, a choice error, or a failed response. */
function streamError(text: string): ErrorBody {
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: {")) continue;
    const frame = JSON.parse(line.slice(6)) as { error?: ErrorBody; response?: { error?: ErrorBody }; choices?: { error?: ErrorBody }[] };
    const error = frame.error ?? frame.response?.error ?? frame.choices?.find(choice => choice.error)?.error;
    if (error) return error;
  }
  throw new Error(`no error frame in ${text.slice(0, 600)}`);
}
const failedError = async (response: Response): Promise<ErrorBody> => streamError(await response.text());

describe("a dated limit stated through an adapter event", () => {
  test.each([["openai-chat", chatStream()], ["anthropic", messagesStream()]] as const)("%s keeps its date", async (adapter, answer) => {
    upstream(answer);
    const cfg = hub({ a: provider("a", adapter) });
    expect(await failedError(await responses(cfg, "a/m", true))).toMatchObject({ code: "usage_limit_reached", resets_at: RESET / 1000 });
    const collected = await messages(cfg, "a/m");
    expect(collected.status).toBe(402);
    expect((await errorOf(collected)).message).toBe(named("m", "a"));
    expect((await failedError(await chat(cfg, "a/m", true))).message).toBe(named("m", "a"));
  });

  test("a rate limit gains no date", async () => {
    upstream(chatStream({ type: "rate_limit_error", code: "rate_limit_exceeded", message: "Rate limit reached", resets_at: RESET / 1000 }));
    const error = await failedError(await responses(hub({ a: provider("a", "openai-chat") }), "a/m", true));
    expect(error.resets_at).toBeUndefined();
    expect(error.code).not.toBe("usage_limit_reached");
  });
});

describe("the native Messages lane", () => {
  guardOperatorLogs({ warn: [COMBO_TARGET_FAILURE_LINE] });
  const cfg = () => hub({ a: provider("a", "anthropic") }, nativeMessages);

  test("a collected in-stream limit is answered like one refused before the stream", async () => {
    upstream(messagesStream());
    const response = await messages(cfg(), "a/m");
    expect(response.status).toBe(402);
    expect((await errorOf(response)).message).toBe(named("m", "a"));
  });

  test("a streamed in-stream limit names model, provider and date", async () => {
    upstream(messagesStream());
    expect(await failedError(await messages(cfg(), "a/m", true)))
      .toMatchObject({ type: "rate_limit_error", code: "usage_limit_reached", message: named("m", "a") });
  });

  test("a streamed rate limit keeps its own wording", async () => {
    upstream(messagesStream({ type: "rate_limit_error", message: "Number of requests has exceeded your per-minute rate limit" }));
    const error = await failedError(await messages(cfg(), "a/m", true));
    expect(error.code).toBeUndefined();
    expect(error.message).not.toMatch(/usage limit/i);
  });

  test("one spent key of several states no provider-level code", async () => {
    upstream(messagesStream());
    const error = await failedError(await messages(hub({ a: provider("a", "anthropic", twoKeys) }, nativeMessages), "a/m", true));
    expect(error.message).toBe(ACCOUNT_USAGE_LIMIT_MESSAGE);
    expect(error.code).toBeUndefined();
  });

  test("a combo refused before output keeps the date", async () => {
    upstream(messagesStream(spentError, false));
    const response = await messages(hub({ a: provider("a", "anthropic"), b: provider("b", "anthropic") }, { ...nativeMessages, ...combo }), "combo/c", true);
    expect(response.status).toBe(402);
    const { message } = await errorOf(response);
    expect(message).toContain(`a ${formatReturnDate(RESET)}`);
    expect(message).toContain(`b ${formatReturnDate(RESET)}`);
  });

  test("a combo that fails after output still names the limit", async () => {
    const cfg = hub({ a: provider("a", "anthropic"), b: provider("b", "anthropic") }, { ...nativeMessages, ...combo });
    upstream(messagesStream());
    expect((await failedError(await messages(cfg, "combo/c", true))).message).toStartWith(named("m", "a"));
    reset();
    const collected = await messages(cfg, "combo/c");
    // The other target is ready, and only a retry can reach it.
    expect(collected.status).toBe(529);
    expect(collected.headers.get("x-should-retry")).toBeNull();
    expect((await errorOf(collected)).message).toStartWith(named("m", "a"));
  });
});

describe("the native Chat lane", () => {
  const cfg = () => hub({ a: provider("a", "openai-chat") });

  test.each([false, true])("a 200 JSON error body keeps its date (stream %p)", async stream => {
    upstream(() => Response.json({ error: spentError }));
    const response = await chat(cfg(), "a/m", stream);
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(await errorOf(response)).toMatchObject({ code: "usage_limit_reached", resets_at: RESET / 1000, message: named("m", "a") });
  });

  test("a 200 JSON error body of one spent key stays retryable", async () => {
    upstream(() => Response.json({ error: spentError }));
    const response = await chat(hub({ a: provider("a", "openai-chat", twoKeys) }), "a/m");
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBeNull();
    expect(await errorOf(response)).toMatchObject({ code: "rate_limit_exceeded", message: ACCOUNT_USAGE_LIMIT_MESSAGE });
  });

  test("a choice-level error chunk keeps its date", async () => {
    upstream(() => sse(data({ choices: [{ index: 0, delta: { content: "partial" }, error: spentError, finish_reason: "error" }] }), "data: [DONE]\n\n"));
    expect(await failedError(await chat(cfg(), "a/m", true)))
      .toMatchObject({ code: "usage_limit_reached", resets_at: RESET / 1000, message: named("m", "a") });
  });

  test("a streamed error frame carries resets_at", async () => {
    upstream(chatStream());
    expect(await failedError(await chat(cfg(), "a/m", true))).toMatchObject({ resets_at: RESET / 1000 });
  });

  test("one spent key of several is a rate_limit_exceeded stream error", async () => {
    upstream(chatStream());
    const pooled = hub({ a: provider("a", "openai-chat", twoKeys) });
    const error = await failedError(await chat(pooled, "a/m", true));
    expect(error).toMatchObject({ type: "rate_limit_error", code: "rate_limit_exceeded", message: ACCOUNT_USAGE_LIMIT_MESSAGE });
    expect(error.resets_at).toBeUndefined();
    const collected = await chat(pooled, "a/m");
    expect(collected.status).toBe(429);
    expect((await errorOf(collected)).code).toBe("rate_limit_exceeded");
  });

  test.each([false, true])("one spent key states no usage code on Messages (direct encoders %p)", async directEncoders => {
    upstream(chatStream());
    const pooled = hub({ a: provider("a", "openai-chat", twoKeys) }, { protocols: { rollout: { directEncoders } } });
    const error = await failedError(await messages(pooled, "a/m", true));
    expect(error.message).toBe(ACCOUNT_USAGE_LIMIT_MESSAGE);
    expect(error.code).toBeUndefined();
  });
});

describe("a web-search turn", () => {
  guardOperatorLogs({ info: [/^\[web-search-loop\] cancelled — /] });
  const cfg = () => hub({ a: provider("a", "openai-chat") }, { webSearchSidecar: { backend: "exa", exaApiKey: "fixture-only" } });
  const tools = { tools: [{ type: "web_search" }] };
  const search = (): Response => sse(
    data({ choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "web_search", arguments: '{"query":"x"}' } }] } }] }),
    data({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }), "data: [DONE]\n\n");

  test("a later model call refused with a usage limit stays one, with its date", async () => {
    let calls = 0;
    upstream(host => host !== "a" ? Response.json({ results: [] }) : calls++ === 0 ? search() : Response.json({ error: spentError }, { status: 429 }));
    expect(await failedError(await responses(cfg(), "a/m", true, tools)))
      .toMatchObject({ type: "usage_limit_reached", code: "usage_limit_reached", resets_at: RESET / 1000 });
  });

  test("a first model call that streams the limit keeps its code and date", async () => {
    upstream(() => sse(data({ error: spentError })));
    expect(await failedError(await responses(cfg(), "a/m", true, tools)))
      .toMatchObject({ type: "usage_limit_reached", code: "usage_limit_reached", resets_at: RESET / 1000 });
  });
});

describe("an image-bridge turn", () => {
  guardOperatorLogs({ warn: [/^\[images\] prune: could not read .+ENOENT/] });
  const plan = { provider: {} as never, auth: { baseUrl: "https://api.x.ai", token: "test-token" },
    model: "grok-imagine-image-quality", toolNames: new Set(["image_gen"]) } as ImageBridgePlan;
  const parsed = () => ({ modelId: "m", context: { messages: [], tools: [] }, stream: true, options: {} }) as OcxParsedRequest;
  const adapterOf = (status: (call: number) => number, events: (call: number) => AdapterEvent[]): ProviderAdapter => {
    let sends = 0;
    return {
      name: "test",
      buildRequest: async () => ({ url: "https://test/v1/chat", method: "POST", headers: {}, body: "{}" }),
      fetchResponse: async () => {
        const code = status(++sends);
        return code === 200 ? new Response("{}") : Response.json({ error: spentError }, { status: code });
      },
      parseStream: async function* () { yield* events(sends); },
    };
  };
  const bridge = (adapter: ProviderAdapter) => runWithImageBridge({ parsed: parsed(), plan, adapter,
    incomingMeta: { headers: new Headers(), translatorBudget: createTestTranslatorBudget() } });
  const limit: AdapterEvent = { type: "error", message: "The usage limit has been reached", code: "usage_limit_reached", resetsAt: RESET };

  test("a turn-based adapter's limit keeps its code and date", async () => {
    const response = await bridge({ ...adapterOf(() => 200, () => []), runTurn: async (_parsed, _incoming, emit) => emit(limit) });
    expect(await failedError(response)).toMatchObject({ type: "usage_limit_reached", code: "usage_limit_reached", resets_at: RESET / 1000 });
  });

  test("a streamed limit keeps its code and date", async () => {
    const response = await bridge(adapterOf(() => 200, () => [limit]));
    expect(await failedError(response)).toMatchObject({ code: "usage_limit_reached", resets_at: RESET / 1000 });
  });

  test("a later call refused with a usage limit keeps its code and date", async () => {
    // A call without a prompt fails locally, so the turn re-asks without any media request.
    const call: AdapterEvent[] = [{ type: "tool_call_start", id: "call_1", name: "image_gen" },
      { type: "tool_call_delta", arguments: "{}" }, { type: "tool_call_end" }, { type: "done" }];
    const response = await bridge(adapterOf(sends => sends === 1 ? 200 : 429, () => call));
    expect(await failedError(response)).toMatchObject({ code: "usage_limit_reached", resets_at: RESET / 1000 });
  });
});

describe("the Claude CLI", () => {
  guardOperatorLogs({ warn: [COMBO_TARGET_FAILURE_LINE] });
  const definition = getAdapterDefinition("claude-cli")!;
  const create = definition.create;
  let dir: string | undefined;
  afterEach(() => {
    definition.create = create;
    setClaudeUsagePreflightForTests();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });
  const claude = { adapter: "claude-cli", baseUrl: "https://api.anthropic.com", authMode: "key", selectedModels: ["claude-sonnet-5-5"] };
  const model = "claude-cli/claude-sonnet-5-5";

  test("a full window without a reset gives no return date, only a recheck", async () => {
    dir = mkdtempSync(join(tmpdir(), "ocx-usage-surfaces-"));
    const statePath = join(dir, "state.json");
    setClaudeUsagePreflightForTests(id => checkClaudeUsageAdmission(id, { statePath,
      identity: () => ({ key: "k", access: "a" }), probe: async () => ({ updatedAt: Date.now(), weeklyPercent: 100 }) }));
    const response = await responses(hub({ "claude-cli": claude }), model);
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect(response.headers.get("x-should-retry")).toBeNull();
    const error = await errorOf(response);
    expect(error.resets_at).toBeUndefined();
    expect(error.message).toContain("did not give a return date");
  });

  /** A CLI that accepts the turn and ends it with `result` as its error text. */
  function reports(result: string): void {
    const spawn = () => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new Writable({ write(_chunk, _encoding, done) { done(); } }),
        stdout: Readable.from([Buffer.from(`${JSON.stringify({ type: "result", subtype: "success", is_error: true, result })}\n`)]),
        stderr: Readable.from([]), kill: () => true, pid: 999_999, exitCode: null as number | null,
      });
      child.stdout.on("end", () => setTimeout(() => { child.exitCode = 1; child.emit("exit", 1, null); child.emit("close", 1, null); }, 5));
      return child;
    };
    definition.create = config => createClaudeCliAdapter(config, { spawn, which: () => process.execPath, killGraceMs: 10, reapTimeoutMs: 50,
      usageAdmission: async () => ({ state: "available", checkedAt: 0 }), usageRefusal: () => {} } as never);
    setClaudeUsagePreflightForTests(async () => ({ state: "available", checkedAt: 0 }));
  }
  const sentence = "You've hit your limit · resets 3pm (Europe/Paris)";

  test("its spent-subscription sentence is a usage limit dated at the stated clock", async () => {
    reports(sentence);
    const at = parseClaudeReset(sentence)!;
    expect(await failedError(await responses(hub({ "claude-cli": claude }), model, true)))
      .toMatchObject({ code: "usage_limit_reached", resets_at: at / 1000 });
    const collected = await messages(hub({ "claude-cli": claude }), model);
    expect((await errorOf(collected)).message).toContain(formatReturnDate(at));
  });

  test.each(["API Error: rate limit reached", "You've hit your rate limit"])("%s is not a usage limit", async text => {
    reports(text);
    const error = await failedError(await responses(hub({ "claude-cli": claude }), model, true));
    expect(error.code).not.toBe("usage_limit_reached");
  });

  test("a combo names the date while the target cools no longer than before", async () => {
    reports(sentence);
    const before = Date.now();
    const cfg = hub({ "claude-cli": claude }, { combos: { c: { strategy: "failover", targets: [{ provider: "claude-cli", model: "claude-sonnet-5-5" }] } } });
    const error = await errorOf(await responses(cfg, "combo/c"));
    expect(error.message).toContain(formatReturnDate(parseClaudeReset(sentence)!));
    const expiry = comboTargetCooldownExpiry("c", { provider: "claude-cli", model: "claude-sonnet-5-5" });
    expect(expiry! - before).toBeLessThanOrEqual(61_000);
  });
});
