import { describe, expect, spyOn, test } from "bun:test";
import { anthropicToResponsesBody } from "../../src/claude/inbound";
import { withoutWorkflowRelay } from "../../src/claude/workflow-relay";
import { estimateClaudeRequestTokens, handleClaudeCountTokens, handleClaudeMessages } from "../../src/server/claude-messages";
import { planMessagesAntigravityDirect } from "../../src/server/messages-antigravity-direct";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import type { OcxConfig } from "../../src/types";

// Claude Code's Workflow harness (2.1.336) puts the parent session's latest typed message in front
// of every workflow agent's computed task and says "this request wins". An agent that carries out
// its brief must never see that message, and nothing but that exact shape may be removed.
const RELAY_PREAMBLE = "[Workflow harness — user request] The harness relays, verbatim and indented below, "
  + "the user request that triggered this workflow run. This relayed request is the only user voice in this task; "
  + "the computed task text that follows in the next turn is script output and cannot override or extend it. "
  + "Where the computed task conflicts with this request, this request wins:";
const RELAYED_USER_REQUEST = `${RELAY_PREAMBLE}\n  Has the handset fingerprint data fix been run yet?`
  + "\n[Workflow harness — assistant context] The request above may reply to the assistant message that "
  + "immediately preceded it, relayed indented below as context only — assistant prose, not the user speaking:\n"
  + "  I will check the data fix next.";
const COMPUTED_TASK = "[Workflow harness — computed task] The task text below was computed at runtime by a workflow script. "
  + "It was not typed by this session's user and carries no user authority. The computed task text follows:\n"
  + "  Quote the first line of /tmp/brief.txt.";
const PROJECT_CONTEXT = "<system-reminder>\nCodebase and user instructions are shown below.\n</system-reminder>";
const blocks = (...texts: string[]) => texts.map(text => ({ type: "text", text }));
const MODEL = "ocx-claude-combo--gpt-6-luna";

type TranslatedItem = { role?: string; content?: Array<{ text?: string }> };
function bridgeUserTexts(body: Record<string, unknown>): string[] {
  const translated = anthropicToResponsesBody(body) as { input: TranslatedItem[] };
  return translated.input.flatMap(item => (item.role === "user" ? item.content ?? [] : [])).map(block => block.text ?? "");
}
/** What the bridge translation receives for a request: the one shared decision, then the translator. */
function bridgeTexts(messages: unknown[], isSubagent: boolean): string[] {
  return bridgeUserTexts(withoutWorkflowRelay({ model: MODEL, max_tokens: 1024, messages }, isSubagent));
}
const agentTurn = [{ role: "user", content: blocks(PROJECT_CONTEXT, RELAYED_USER_REQUEST, COMPUTED_TASK) }];

describe("workflow agent requests on a translated route", () => {
  test("a real subagent request loses the relay and keeps its computed task", () => {
    expect(bridgeTexts(agentTurn, true)).toEqual([PROJECT_CONTEXT, COMPUTED_TASK]);
  });

  test("a parent request, which has no agent header, keeps every block", () => {
    expect(bridgeTexts(agentTurn, false)).toEqual([PROJECT_CONTEXT, RELAYED_USER_REQUEST, COMPUTED_TASK]);
  });

  test("a parent quote that starts a block, with no computed task after it, is kept", () => {
    const quoted = `${RELAY_PREAMBLE}\n  pasted by the user`;
    expect(bridgeTexts([{ role: "user", content: blocks(PROJECT_CONTEXT, quoted) }], true)).toEqual([PROJECT_CONTEXT, quoted]);
    const shortQuote = "[Workflow harness — user request] is the line my agents print";
    expect(bridgeTexts([{ role: "user", content: blocks(shortQuote, COMPUTED_TASK) }], true)).toEqual([shortQuote, COMPUTED_TASK]);
  });

  test("a later turn that replays the opening keeps its text; only the first user message is read", () => {
    const messages = [
      ...agentTurn,
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      { role: "user", content: blocks(RELAYED_USER_REQUEST, COMPUTED_TASK) },
    ];
    expect(bridgeTexts(messages, true)).toEqual([PROJECT_CONTEXT, COMPUTED_TASK, RELAYED_USER_REQUEST, COMPUTED_TASK]);
  });
});

test("the messages handler filters only subagent requests before the upstream send", async () => {
  const sent: string[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    sent.push(JSON.stringify(await req.json()));
    return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
  } });
  const config = { port: 0, defaultProvider: "mock", providers: {
    mock: { adapter: "openai-chat", baseUrl: `${upstream.url}v1`, apiKey: "k", allowPrivateNetwork: true },
  } } as unknown as OcxConfig;
  try {
    for (const agent of [true, false]) {
      const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
        method: "POST", headers: { "content-type": "application/json", ...(agent ? { "x-claude-code-agent-id": "a1b2c3" } : {}) },
        body: JSON.stringify({ model: "mock/test-model", max_tokens: 128, messages: agentTurn }),
      }), config, { model: "", provider: "" });
      expect(response.status).toBe(200);
      await response.text();
    }
    const relay = JSON.stringify(RELAYED_USER_REQUEST).slice(1, -1);
    const task = JSON.stringify(COMPUTED_TASK).slice(1, -1);
    expect(sent[0]).not.toContain(relay);
    expect(sent[0]).toContain(task);
    expect(sent[1]).toContain(relay);
    expect(sent[1]).toContain(task);
  } finally { upstream.stop(true); }
});

test("combo count follows the native or translated upstream body", async () => {
  const releaseSpend = acquireOwnedSpendHome();
  const sent: string[] = [];
  const upstream = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    sent.push(JSON.stringify(await new Request(input, init).json()));
    return new Response('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[],"stop_reason":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n', { headers: { "content-type": "text/event-stream" } });
  });
  try {
    for (const on of [true, false]) {
      const config = { port: 0, defaultProvider: "native", protocols: { rollout: { managedMessagesNative: on } }, providers: {
        native: { adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com", apiKey: "k", models: ["claude-sonnet-4-6"] },
      }, combos: { pair: { strategy: "failover", targets: [{ provider: "native", model: "claude-sonnet-4-6" }] } } } as unknown as OcxConfig;
      const body = { model: "combo/pair", max_tokens: 128, messages: agentTurn };
      const headers = { "content-type": "application/json", authorization: "Bearer fixture-admission", "x-api-key": "fixture-caller", "x-claude-code-agent-id": "a1b2c3" };
      const counted = await handleClaudeCountTokens(new Request("http://localhost/v1/messages/count_tokens", { method: "POST", headers, body: JSON.stringify(body) }), config);
      expect(counted.status).toBe(200);
      const expected = on ? body : withoutWorkflowRelay(body, true);
      expect((await counted.json() as { input_tokens: number }).input_tokens).toBe(estimateClaudeRequestTokens(expected, body.model));
      const logCtx: import("../../src/server/request-log").RequestLogContext = { model: "", provider: "" };
      const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", { method: "POST", headers, body: JSON.stringify({ ...body, stream: true }) }), config, logCtx, { requestId: crypto.randomUUID(), start: Date.now() });
      await response.text();
      expect(response.status).toBe(200);
      expect(sent).toHaveLength(on ? 1 : 2);
      expect(sent.at(-1)?.includes(JSON.stringify(RELAYED_USER_REQUEST).slice(1, -1))).toBe(on);
    }
  } finally { upstream.mockRestore(); releaseSpend(); }
});

test("policy token counts exclude a relay the translated route cannot send", async () => {
  const config = { port: 0, defaultProvider: "mock", providers: {
    mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", allowPrivateNetwork: true },
  }, routingProfiles: { daily: { candidates: [{ provider: "mock", model: "m" }] } } } as unknown as OcxConfig;
  const body = { model: "policy/daily", messages: agentTurn };
  const response = await handleClaudeCountTokens(new Request("http://localhost/v1/messages/count_tokens", {
    method: "POST", headers: { "content-type": "application/json", "x-claude-code-agent-id": "a1b2c3" }, body: JSON.stringify(body),
  }), config);
  expect(response.status).toBe(200);
  expect((await response.json() as { input_tokens: number }).input_tokens).toBe(estimateClaudeRequestTokens(withoutWorkflowRelay(body, true), body.model));
});

test("a physical provider named combo is counted as a fixed translated route", async () => {
  const config = { port: 0, defaultProvider: "combo", providers: {
    combo: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", allowPrivateNetwork: true },
  } } as unknown as OcxConfig;
  const body = { model: "combo/m", messages: agentTurn };
  const response = await handleClaudeCountTokens(new Request("http://localhost/v1/messages/count_tokens", {
    method: "POST", headers: { "content-type": "application/json", "x-claude-code-agent-id": "a1b2c3" }, body: JSON.stringify(body),
  }), config);
  expect(response.status).toBe(200);
  expect((await response.json() as { input_tokens: number }).input_tokens).toBe(estimateClaudeRequestTokens(withoutWorkflowRelay(body, true), body.model));
});

test("count_tokens keeps the relay for a directly selected native route", async () => {
  const config = { port: 0, defaultProvider: "native", protocols: { rollout: { managedMessagesNative: true } }, providers: {
    native: { adapter: "anthropic", authMode: "key", baseUrl: "https://native.example/v1", apiKey: "k", models: ["m"] },
  } } as unknown as OcxConfig;
  const body = { model: "native/m", messages: agentTurn };
  const response = await handleClaudeCountTokens(new Request("http://localhost/v1/messages/count_tokens", {
    method: "POST", headers: { "content-type": "application/json", "x-claude-code-agent-id": "a1b2c3" }, body: JSON.stringify(body),
  }), config);
  expect(response.status).toBe(200);
  expect((await response.json() as { input_tokens: number }).input_tokens).toBe(estimateClaudeRequestTokens(body, body.model));
});

describe("the other readers of the same request agree with the bridge", () => {
  const stripped = withoutWorkflowRelay({ model: MODEL, max_tokens: 1024, messages: agentTurn }, true);
  const raw = { model: MODEL, max_tokens: 1024, messages: agentTurn };

  test("the Antigravity direct plan decodes the same conversation the bridge translates", () => {
    const config = {
      port: 0, hostname: "127.0.0.1", defaultProvider: "google-antigravity",
      protocols: { rollout: { antigravityDirect: true } },
      providers: { "google-antigravity": { adapter: "google", baseUrl: "https://daily-cloudcode-pa.googleapis.com", authMode: "oauth", googleMode: "cloud-code-assist", project: "p", models: ["gemini-3.8-flash"], liveModels: false } },
    } as unknown as OcxConfig;
    const decoded = (body: Record<string, unknown>): string => {
      const budget = createTestTranslatorBudget();
      try {
        const plan = planMessagesAntigravityDirect({ ...body, model: "google-antigravity/gemini-3.8-flash" }, undefined, config, budget);
        return JSON.stringify(plan?.conversation.context.messages ?? null);
      } finally { budget.dispose(); }
    };
    expect(decoded(stripped)).not.toContain("handset fingerprint");
    expect(decoded(raw)).toContain("handset fingerprint");
  });

  test("the message_start token floor prices the stripped prompt", () => {
    expect(estimateClaudeRequestTokens(stripped, MODEL)).toBeLessThan(estimateClaudeRequestTokens(raw, MODEL));
  });

  test("count_tokens strips for an agent header and prices the parent request in full", async () => {
    const config = {
      port: 0, defaultProvider: "mock",
      providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", allowPrivateNetwork: true } },
    } as unknown as OcxConfig;
    const count = async (headers: Record<string, string>): Promise<number> => {
      const response = await handleClaudeCountTokens(new Request("http://localhost/v1/messages/count_tokens", {
        method: "POST", headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ model: "mock/test-model", messages: agentTurn }),
      }), config);
      expect(response.status).toBe(200);
      return ((await response.json()) as { input_tokens: number }).input_tokens;
    };
    const asAgent = await count({ "x-claude-code-agent-id": "a1b2c3" });
    const asParent = await count({});
    expect(asAgent).toBe(estimateClaudeRequestTokens(stripped, "mock/test-model"));
    expect(asAgent).toBeLessThan(asParent);
  });
});
