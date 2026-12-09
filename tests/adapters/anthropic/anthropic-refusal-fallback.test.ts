/**
 * Server-side refusal fallback and thinking binding on the translated Opus 5.5 lane
 * (platform.claude.com refusals-and-fallback and preserved-thinking docs).
 */
import { describe, expect, test } from "bun:test";
import { createAnthropicAdapter } from "../../../src/adapters/anthropic";
import { bridgeToResponsesSSE, buildResponseJSON } from "../../../src/bridge";
import { parseRequest } from "../../../src/responses/parser";
import { withTestTranslatorBudget } from "../../helpers/translator-budget";
import { assistantReplayContent } from "../../../src/responses/assistant-replay";
import { decodeReasoningEnvelope, encodeReasoningEnvelope } from "../../../src/responses/reasoning-envelope";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../../src/types";

const provider = { adapter: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "synthetic" } as OcxProviderConfig;
const model = "claude-opus-5-5";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const BINDING_BETA = "thinking-binding-controls-2026-08-01";
const boundary = {
  type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" },
  trigger: { type: "refusal", category: "cyber" },
};
const declined = { type: "thinking", thinking: "Declining model reasoning.", signature: "DeclinedSyntheticSignature123456==" };
const rescued = { type: "thinking", thinking: "Fallback model reasoning.", signature: "RescueSyntheticSignature123456==" };

/** A Responses request the route admitted for refusal fallback (request-prepare.ts decides this). */
function admitted(body: Record<string, unknown>) {
  const parsed = parseRequest(body);
  parsed._serverRefusalFallback = true;
  return parsed;
}

/** Codex splits one reply into several assistant messages by phase; the API merges them into one turn. */
function assistantTurn(body: string): Record<string, unknown>[] {
  return (JSON.parse(body).messages as { role: string; content: Record<string, unknown>[] }[])
    .filter(message => message.role === "assistant").flatMap(message => message.content);
}

function frame(type: string, data: object = {}) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

async function sent(options: { baseUrl?: string; authMode?: "key" | "oauth"; model?: string; admitted?: boolean } = {}) {
  const adapter = createAnthropicAdapter({ ...provider, baseUrl: options.baseUrl ?? provider.baseUrl, authMode: options.authMode ?? "key" });
  const parsed = parseRequest({ model: options.model ?? model, input: "question", reasoning: { effort: "high" } });
  if (options.admitted !== false) parsed._serverRefusalFallback = true;
  const request = await adapter.buildRequest(parsed);
  return { body: JSON.parse(request.body as string) as Record<string, unknown>, beta: new Headers(request.headers).get("anthropic-beta") ?? "" };
}

describe("request opt-in", () => {
  test("first-party Opus 5.5 on an API key opts into refusal fallback and drop_block binding", async () => {
    const { body, beta } = await sent();
    expect(body.fallbacks).toBe("default");
    expect((body.thinking as { block_binding?: unknown }).block_binding).toEqual({ prefix_mismatch_behavior: "drop_block" });
    expect(beta).toContain(FALLBACK_BETA);
    expect(beta).toContain(BINDING_BETA);
  });

  test("a Claude subscription token binds thinking but does not opt into fallback", async () => {
    const { body, beta } = await sent({ authMode: "oauth" });
    expect(body.fallbacks).toBeUndefined();
    expect(beta).not.toContain(FALLBACK_BETA);
    expect((body.thinking as { block_binding?: unknown }).block_binding).toEqual({ prefix_mismatch_behavior: "drop_block" });
    expect(beta).toContain(BINDING_BETA);
  });

  test.each([
    ["an Anthropic-compatible gateway", { baseUrl: "https://compatible.invalid" }],
    ["plain-http api.anthropic.com", { baseUrl: "http://api.anthropic.com" }],
  ] as const)("%s gets neither field nor beta", async (_label, options) => {
    const { body, beta } = await sent(options);
    expect(body.fallbacks).toBeUndefined();
    expect((body.thinking as { block_binding?: unknown } | undefined)?.block_binding).toBeUndefined();
    expect(beta).not.toContain(FALLBACK_BETA);
    expect(beta).not.toContain(BINDING_BETA);
  });

  test.each([
    ["a request the route did not admit (policy refusal, a combo or a Claude client)", { admitted: false }],
    ["Sonnet 5.5", { model: "claude-sonnet-5-5" }],
  ] as const)("%s does not opt into fallback", async (_label, options) => {
    const { body, beta } = await sent(options);
    expect(body.fallbacks).toBeUndefined();
    expect(beta).not.toContain(FALLBACK_BETA);
  });
});

/** A mid-output decline: Opus 5.5 thinks and writes, then the fallback model takes over. */
function midOutputWire(): string {
  const blocks = [declined, { type: "text", text: "Partial answer. " }, boundary, rescued, { type: "text", text: "Rescued answer." }];
  const frames = blocks.flatMap((block, index) => [
    frame("content_block_start", { index, content_block: block.type === "thinking" ? { type: "thinking", thinking: "" }
      : block.type === "text" ? { type: "text", text: "" } : block }),
    ...(block.type === "thinking" ? [
      frame("content_block_delta", { index, delta: { type: "thinking_delta", thinking: (block as typeof declined).thinking } }),
      frame("content_block_delta", { index, delta: { type: "signature_delta", signature: (block as typeof declined).signature } }),
    ] : block.type === "text" ? [frame("content_block_delta", { index, delta: { type: "text_delta", text: (block as { text: string }).text } })] : []),
    frame("content_block_stop", { index }),
  ]);
  return frame("message_start", { message: { model: "claude-opus-5-5", content: [], usage: { input_tokens: 5, output_tokens: 0 } } })
    + frames.join("") + frame("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } }) + frame("message_stop");
}

async function midOutputEvents() {
  const adapter = withTestTranslatorBudget(createAnthropicAdapter(provider, "none"));
  await adapter.buildRequest(admitted({ model, input: "question", reasoning: { effort: "high" } }));
  const events: AdapterEvent[] = [];
  for await (const event of adapter.parseStream(new Response(midOutputWire()))) events.push(event);
  return { adapter, events };
}

async function responsesOutput(events: AdapterEvent[], bridge: "SSE" | "JSON", hideThinkingSummary = false) {
  if (bridge === "JSON") return buildResponseJSON(events, model, { hideThinkingSummary }).output as Record<string, unknown>[];
  async function* source() { yield* events; }
  const sse = await new Response(bridgeToResponsesSSE(source(), model, undefined, undefined, undefined, undefined, 2000, { hideThinkingSummary })).text();
  const frames = sse.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  return frames.find(f => f.type === "response.completed").response.output as Record<string, unknown>[];
}

describe("a mid-output fallback", () => {
  test("reports the boundary and the serving model, and stops promoting progress updates after it", async () => {
    const { events } = await midOutputEvents();
    expect(events.filter(event => event.type === "anthropic_fallback")).toEqual([{ type: "anthropic_fallback", block: boundary }]);
    const done = events.find(event => event.type === "done");
    expect(done).toMatchObject({ type: "done", servedModel: "claude-opus-4-8" });
    // Opus 5.5 was asked for progress updates, so its block is commentary; the fallback model's is reasoning.
    expect(events.some(event => event.type === "text_delta" && event.anthropicThinkingSignature === declined.signature)).toBe(true);
    expect(events.some(event => event.type === "text_delta" && event.anthropicThinkingSignature === rescued.signature)).toBe(false);
    expect(events).toContainEqual({ type: "thinking_signature", signature: rescued.signature });
  });

  for (const bridge of ["SSE", "JSON"] as const) {
    test(`${bridge}: replay keeps the boundary before the fallback model's thinking and drops the declined model's`, async () => {
      const { adapter, events } = await midOutputEvents();
      const output = await responsesOutput(events, bridge);
      const input = [{ role: "user", content: "question" }, ...output, { role: "user", content: "next" }];

      const replay = await adapter.buildRequest(admitted({ model, input }));
      const content = assistantTurn(replay.body as string);
      expect(content.some(block => block.signature === declined.signature)).toBe(false);
      const at = content.findIndex(block => block.type === "fallback");
      expect(content[at]).toEqual(boundary);
      expect(content[at + 1]).toEqual(rescued);
      expect(content.filter(block => block.type === "text").map(block => block.text).join("")).toContain("Rescued answer.");

      // A destination that does not opt into fallback cannot take the block; with the declined
      // model's thinking gone there is nothing on its far side for the API to check.
      const gateway = createAnthropicAdapter({ ...provider, baseUrl: "https://compatible.invalid" });
      const elsewhere = assistantTurn((await gateway.buildRequest(admitted({ model, input }))).body as string);
      expect(elsewhere.some(block => block.type === "fallback")).toBe(false);
      expect(elsewhere.some(block => block.signature === declined.signature)).toBe(false);
    });
  }
});

test("a sticky-routed turn served by the fallback model reports it and keeps its thinking as reasoning", async () => {
  const adapter = withTestTranslatorBudget(createAnthropicAdapter(provider, "none"));
  await adapter.buildRequest(admitted({ model, input: "question", reasoning: { effort: "high" } }));
  const wire = frame("message_start", { message: { model: "claude-opus-4-8", content: [] } })
    + frame("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } })
    + frame("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: rescued.thinking } })
    + frame("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: rescued.signature } })
    + frame("content_block_stop", { index: 0 })
    + frame("message_delta", { delta: { stop_reason: "end_turn" } }) + frame("message_stop");
  const events: AdapterEvent[] = [];
  for await (const event of adapter.parseStream(new Response(wire))) events.push(event);
  expect(events.some(event => event.type === "text_delta")).toBe(false);
  expect(events.find(event => event.type === "done")).toMatchObject({ servedModel: "claude-opus-4-8" });
});

test("a turn the requested model served reports no substitute", async () => {
  const adapter = withTestTranslatorBudget(createAnthropicAdapter(provider, "none"));
  await adapter.buildRequest(admitted({ model, input: "question", reasoning: { effort: "high" } }));
  const events = await adapter.parseResponse!(new Response(JSON.stringify({
    model: "claude-opus-5-5", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
  })));
  expect(events.find(event => event.type === "done")).not.toHaveProperty("servedModel");
});

test("a named tool choice on Opus 5.5 narrows hosted tools with the client catalog", async () => {
  const adapter = createAnthropicAdapter(provider);
  const parsed = parseRequest({
    model, input: "question",
    tools: [
      { type: "function", name: "lookup", parameters: { type: "object", properties: {} } },
      { type: "function", name: "other", parameters: { type: "object", properties: {} } },
    ],
    tool_choice: { type: "function", name: "lookup" },
  });
  parsed._anthropicServerTools = [{ type: "web_search_20260318", name: "web_search" }];
  const body = JSON.parse((await adapter.buildRequest(parsed)).body as string);
  expect((body.tools as { name: string }[]).map(tool => tool.name)).toEqual(["lookup"]);
  expect(body.tool_choice).toEqual({ type: "auto" });
});

/** The declining model thinks and writes, then the fallback model answers in text only. */
async function textOnlyRescueEvents() {
  const adapter = withTestTranslatorBudget(createAnthropicAdapter(provider, "none"));
  await adapter.buildRequest(admitted({ model, input: "question", reasoning: { effort: "high", summary: "detailed" } }));
  const wire = frame("message_start", { message: { model: "claude-opus-5-5", content: [] } })
    + frame("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } })
    + frame("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: declined.thinking } })
    + frame("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: declined.signature } })
    + frame("content_block_stop", { index: 0 })
    + frame("content_block_start", { index: 1, content_block: { type: "text", text: "" } })
    + frame("content_block_delta", { index: 1, delta: { type: "text_delta", text: "Partial. " } })
    + frame("content_block_stop", { index: 1 })
    + frame("content_block_start", { index: 2, content_block: boundary }) + frame("content_block_stop", { index: 2 })
    + frame("content_block_start", { index: 3, content_block: { type: "text", text: "" } })
    + frame("content_block_delta", { index: 3, delta: { type: "text_delta", text: "Rescued." } })
    + frame("content_block_stop", { index: 3 })
    + frame("message_delta", { delta: { stop_reason: "end_turn" } }) + frame("message_stop");
  const events: AdapterEvent[] = [];
  for await (const event of adapter.parseStream(new Response(wire))) events.push(event);
  return { adapter, events };
}

for (const bridge of ["SSE", "JSON"] as const) {
  for (const hideThinkingSummary of [false, true]) {
    test(`${bridge}${hideThinkingSummary ? " with hidden summaries" : ""}: a boundary with no later thinking still replays in place`, async () => {
      const { adapter, events } = await textOnlyRescueEvents();
      const output = await responsesOutput(events, bridge, hideThinkingSummary);
      const input = [{ role: "user", content: "question" }, ...output, { role: "user", content: "next" }];
      const content = assistantTurn((await adapter.buildRequest(admitted({ model, input }))).body as string);
      expect(content.some(block => block.signature === declined.signature)).toBe(false);
      expect(content.map(block => block.type === "text" ? block.text : block.type)).toEqual(["Partial. ", "fallback", "Rescued."]);
    });
  }
}

test("a continuation rebuilt from the turn's events keeps the boundary (terminal guard, Advisor)", async () => {
  const { adapter, events } = await midOutputEvents();
  const parsed = admitted({ model, input: "question" });
  parsed.context.messages.push({ role: "assistant", content: assistantReplayContent(events), model, timestamp: 0 } as OcxParsedRequest["context"]["messages"][number]);
  parsed.context.messages.push({ role: "user", content: "continue", timestamp: 0 });
  const content = assistantTurn((await adapter.buildRequest(parsed)).body as string);
  expect(content.some(block => block.signature === declined.signature)).toBe(false);
  const at = content.findIndex(block => block.type === "fallback");
  expect(content[at + 1]).toEqual(rescued);
});

test("the declined model's thinking from earlier in the same tool loop is dropped too", async () => {
  const adapter = createAnthropicAdapter(provider);
  const carrier = (envelope: Parameters<typeof encodeReasoningEnvelope>[0]) => ({ type: "reasoning", summary: [], encrypted_content: encodeReasoningEnvelope(envelope) });
  const input = [
    { role: "user", content: "question" },
    carrier({ sig: declined.signature }),
    { type: "function_call", call_id: "toolu_lookup", name: "lookup", arguments: "{}" },
    { type: "function_call_output", call_id: "toolu_lookup", output: "result" },
    carrier({ fbk: boundary }),
    carrier({ sig: rescued.signature }),
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Rescued." }] },
    { role: "user", content: "next" },
  ];
  const body = (await adapter.buildRequest(admitted({ model, input, tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }] }))).body as string;
  const content = assistantTurn(body);
  expect(content.some(block => block.signature === declined.signature)).toBe(false);
  expect(content.map(block => block.type)).toEqual(["tool_use", "fallback", "thinking", "text"]);
});

test("a boundary handed back by the client is rebuilt from its documented fields", () => {
  const envelope = decodeReasoningEnvelope(encodeReasoningEnvelope({
    fbk: { ...boundary, injected: { type: "tool_use" }, to: { model: "claude-opus-4-8", extra: 1 } },
  }));
  expect(envelope?.fbk).toEqual(boundary);
  expect(decodeReasoningEnvelope(encodeReasoningEnvelope({ fbk: { ...boundary, to: { model: "x".repeat(500) } } }))).toBeNull();
});
