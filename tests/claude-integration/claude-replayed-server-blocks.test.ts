import { describe, expect, test } from "bun:test";
import { ADVISOR_SERVER_TOOL_NAME, advisorReplayBlock, isAdvisorCallInput, isAdvisorResultContent } from "../../src/adapters/anthropic/advisor-tool";
import { isRec, type Rec } from "../../src/claude/inbound-records";
import { replayedAnthropicServerBlocks } from "../../src/claude/inbound-content-options";

/**
 * Verbatim copy of the pre-short-circuit implementation: the patched function must agree with it
 * on every conversation, including the errors it throws.
 */
function originalReplayableServerRun(run: readonly Rec[]): boolean {
  const pending = new Map<string, Rec>();
  const completed = new Set<string>();
  for (const block of run) {
    if (block.type === "server_tool_use") {
      const { id, name, input } = block;
      if (typeof id !== "string" || !id.startsWith("srvtoolu_") || pending.has(id) || completed.has(id)
        || (name !== "web_search" && name !== "web_fetch" && name !== ADVISOR_SERVER_TOOL_NAME) || !isRec(input)) return false;
      if (name === ADVISOR_SERVER_TOOL_NAME) {
        if (!isAdvisorCallInput(input)) return false;
      } else {
        const prototype = Object.getPrototypeOf(input);
        const required = input[name === "web_search" ? "query" : "url"];
        if ((prototype !== Object.prototype && prototype !== null)
          || typeof required !== "string" || required.trim().length === 0) return false;
      }
      pending.set(id, block);
    } else {
      const id = block.tool_use_id;
      if (typeof id !== "string") return false;
      const call = pending.get(id);
      if (!call || block.type !== `${call.name}_tool_result`) return false;
      if (call.name === ADVISOR_SERVER_TOOL_NAME ? !isAdvisorResultContent(block.content)
        : Array.isArray(block.content) && !block.content.every(h => isRec(h) && typeof h.encrypted_content === "string")) return false;
      pending.delete(id);
      completed.add(id);
    }
  }
  return completed.size > 0 && pending.size === 0;
}

function originalReplayedAnthropicServerBlocks(raw: unknown): Map<string, Rec[]> | undefined {
  if (!isRec(raw) || !Array.isArray(raw.messages)) return undefined;
  const out = new Map<string, Rec[]>();
  const seen = new Map<string, number>();
  const count = (anchor: string) => seen.set(anchor, (seen.get(anchor) ?? 0) + 1);
  for (const message of raw.messages) {
    if (!isRec(message) || message.role !== "assistant") continue;
    if (typeof message.content === "string") count(`text:${message.content}`);
    if (!Array.isArray(message.content)) continue;
    let run: Rec[] = [];
    for (const block of message.content.filter(isRec)) {
      if (block.type === "server_tool_use" || block.type === "web_search_tool_result" || block.type === "web_fetch_tool_result"
        || block.type === "advisor_tool_result") {
        run.push(advisorReplayBlock(block) ?? { ...block, cache_control: undefined });
        continue;
      }
      const anchor = block.type === "tool_use" ? `call:${String(block.id)}`
        : block.type === "text" ? `text:${String(block.text)}`
        : block.type === "thinking" ? `thinking:${String(block.signature)}`
        : block.type === "redacted_thinking" ? `redacted:${String(block.data)}` : undefined;
      if (anchor) count(anchor);
      if (anchor && originalReplayableServerRun(run)) out.set(anchor, run);
      run = [];
    }
  }
  for (const anchor of out.keys()) if ((seen.get(anchor) ?? 0) > 1) out.delete(anchor);
  return out.size > 0 ? out : undefined;
}

const outcome = (replay: (raw: unknown) => unknown, raw: unknown): unknown => {
  try {
    const result = replay(raw);
    return { returned: result instanceof Map ? [...result.entries()] : result };
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
};

const search = (id: string): Rec => ({ type: "server_tool_use", id, name: "web_search", input: { query: "q" } });
const searchResult = (id: string): Rec => ({ type: "web_search_tool_result", tool_use_id: id, content: [{ type: "web_search_result", encrypted_content: "enc" }] });
const assistant = (content: unknown): Rec => ({ role: "assistant", content });
const user = (content: unknown): Rec => ({ role: "user", content });
const turn = (...messages: unknown[]): Rec => ({ model: "m", messages });

const completedExchange = (anchor: Rec, id = "srvtoolu_1"): Rec => assistant([search(id), searchResult(id), anchor]);

const cases: Array<[label: string, raw: unknown]> = [
  ["not a record", "text"],
  ["messages is not an array", { messages: "x" }],
  ["no messages", turn()],
  ["no assistant message", turn(user("hi"), user([{ type: "text", text: "hi" }]))],
  ["assistant text only", turn(user("hi"), assistant([{ type: "text", text: "hello" }]))],
  ["assistant string content", turn(user("hi"), assistant("hello"))],
  ["non-record messages", turn(null, 1, "m", [], assistant([{ type: "text", text: "hello" }]))],
  ["non-array, non-string assistant content", turn(assistant({ type: "text", text: "x" }), assistant(null))],
  ["non-record blocks", turn(assistant([null, 1, "text", [], { type: "text", text: "kept" }]))],
  ["completed exchange anchored on text", turn(completedExchange({ type: "text", text: "answer" }))],
  ["completed exchange anchored on tool_use", turn(completedExchange({ type: "tool_use", id: "toolu_1", name: "Read", input: {} }))],
  ["completed exchange anchored on thinking", turn(completedExchange({ type: "thinking", thinking: "t", signature: "sig" }))],
  ["completed exchange anchored on redacted_thinking", turn(completedExchange({ type: "redacted_thinking", data: "blob" }))],
  ["server_tool_use without a result", turn(assistant([search("srvtoolu_1"), { type: "text", text: "answer" }]))],
  ["server_tool_use without a following anchor", turn(assistant([search("srvtoolu_1"), searchResult("srvtoolu_1")]))],
  ["result without a call", turn(assistant([searchResult("srvtoolu_1"), { type: "text", text: "answer" }]))],
  ["non-Anthropic id", turn(completedExchange({ type: "text", text: "answer" }, "call_1"))],
  ["duplicate anchors across messages", turn(
    completedExchange({ type: "text", text: "same" }),
    assistant([{ type: "text", text: "same" }]),
  )],
  ["duplicate anchor with string content", turn(completedExchange({ type: "text", text: "same" }), assistant("same"))],
  ["two completed exchanges, distinct anchors", turn(
    completedExchange({ type: "text", text: "one" }),
    completedExchange({ type: "text", text: "two" }, "srvtoolu_2"),
  )],
  ["tool_use whose id is an object", turn(assistant([{ type: "tool_use", id: { nested: 1 }, name: "Read", input: {} }]))],
  ["tool_use whose id is an array", turn(assistant([{ type: "tool_use", id: [1, 2], name: "Read", input: {} }]))],
  ["tool_use whose id has no string conversion (throws in the original)", turn(assistant([{ type: "tool_use", id: Object.create(null), name: "Read", input: {} }]))],
  ["tool_use whose id is null", turn(assistant([{ type: "tool_use", id: null, name: "Read", input: {} }]))],
  ["text whose text is parsed JSON with a non-callable toString, no server call", JSON.parse('{"messages":[{"role":"assistant","content":[{"type":"text","text":{"toString":0}}]}]}')],
  ["mcp_tool_use before a completed search exchange and its text anchor", turn(assistant([
    { type: "mcp_tool_use", id: "mcptoolu_1", name: "x", server_name: "s", input: {} },
    { type: "mcp_tool_result", tool_use_id: "mcptoolu_1", content: [] },
    { type: "text", text: "between" },
    search("srvtoolu_1"), searchResult("srvtoolu_1"), { type: "text", text: "answer" },
  ]))],
  ["mcp_tool_use alone", turn(assistant([{ type: "mcp_tool_use", id: "mcptoolu_1", name: "x", server_name: "s", input: {} }, { type: "text", text: "answer" }]))],
  ["text whose text is an object", turn(assistant([{ type: "text", text: { nested: 1 } }]))],
  ["thinking whose signature is an object", turn(assistant([{ type: "thinking", thinking: "t", signature: { nested: 1 } }]))],
  ["redacted_thinking whose data is an object", turn(assistant([{ type: "redacted_thinking", data: { nested: 1 } }]))],
  ["object-valued anchor beside a completed exchange", turn(completedExchange({ type: "text", text: { nested: 1 } }))],
  ["object-valued anchor on a user message only", turn(user([{ type: "text", text: { nested: 1 } }]))],
  ["advisor exchange", turn(assistant([
    { type: "server_tool_use", id: "srvtoolu_a", name: "advisor", input: {} },
    { type: "advisor_tool_result", tool_use_id: "srvtoolu_a", content: { type: "advisor_result", text: "ok" } },
    { type: "text", text: "after" },
  ]))],
  ["web_fetch result without a call", turn(assistant([{ type: "web_fetch_tool_result", tool_use_id: "srvtoolu_f", content: [] }, { type: "text", text: "after" }]))],
];

describe("replayedAnthropicServerBlocks agrees with the original implementation", () => {
  for (const [label, raw] of cases) {
    test(label, () => {
      expect(outcome(replayedAnthropicServerBlocks, raw)).toEqual(outcome(originalReplayedAnthropicServerBlocks, raw));
    });
  }

  test("the throwing case really throws, so thrown errors are compared", () => {
    const raw = turn(assistant([{ type: "tool_use", id: Object.create(null), name: "Read", input: {} }]));
    expect(outcome(originalReplayedAnthropicServerBlocks, raw)).toHaveProperty("threw");
  });

  test("a search exchange after an mcp_tool_use still replays, and a non-callable toString throws as before", () => {
    const mcp = cases.find(([label]) => label.startsWith("mcp_tool_use before"))![1];
    const replayed = replayedAnthropicServerBlocks(mcp);
    expect([...(replayed?.keys() ?? [])]).toEqual(["text:answer"]);
    const parsed = cases.find(([label]) => label.startsWith("text whose text is parsed JSON"))![1];
    expect(outcome(originalReplayedAnthropicServerBlocks, parsed)).toHaveProperty("threw");
    expect(() => replayedAnthropicServerBlocks(parsed)).toThrow(TypeError);
  });

  test("a completed exchange is still returned, so the oracle cases are not all empty", () => {
    const result = replayedAnthropicServerBlocks(turn(completedExchange({ type: "text", text: "answer" })));
    expect([...(result?.keys() ?? [])]).toEqual(["text:answer"]);
  });

  test("a body with no server_tool_use anywhere replays nothing, however large its assistant text is", () => {
    const messages = Array.from({ length: 50 }, (_, index) => assistant([
      { type: "thinking", thinking: "t", signature: `sig-${index}-${"s".repeat(2000)}` },
      { type: "text", text: `answer-${index}-${"t".repeat(2000)}` },
    ]));
    expect(replayedAnthropicServerBlocks(turn(...messages))).toBeUndefined();
  });
});
