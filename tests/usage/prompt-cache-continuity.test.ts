import { beforeEach, describe, expect, test } from "bun:test";
import { stopNativePromptCacheObservations } from "../../src/server/prompt-cache-observer";
import { promptCacheOutcomeLine, type PromptCacheOutcomeInput } from "../../src/server/prompt-cache-outcome";
import type { ClaudeRequestShape } from "../../src/server/claude-request-shape";

/**
 * Turns on routes the prefix ledger does not hash (the ChatGPT pool, codex-lb) used to log
 * `reuse_expectation=unknown` with no expected or lost tokens, so no alert could see a conversation
 * re-read its whole prompt. These cases read the emitted line, the contract the alerts parse.
 */
const turn = (overrides: Partial<PromptCacheOutcomeInput> & { prompt: number; cached: number }): PromptCacheOutcomeInput => {
  const { prompt, cached, ...rest } = overrides;
  return {
    provider: "openai-p427146", requestedModel: "gpt-6.2-sol", servedModel: "gpt-6.2-sol", usageStatus: "reported",
    wireParsed: true, nativeCacheWire: true, succeeded: true, locallyAnswered: false, comboParent: false,
    conversationId: "conversation-a", usage: { inputTokens: prompt, outputTokens: 40, cachedInputTokens: cached },
    ...rest,
  };
};
const shape = (tools: string, firstMessage = "f".repeat(16)): ClaudeRequestShape => ({
  agentId: "absent", parentAgentId: "absent", system: "5".repeat(16), tools, messageCount: 12, firstMessage,
});
const context = (requestShape?: ClaudeRequestShape, accountLogLabel = "p427146") => ({
  model: "gpt-6.2-sol", provider: "openai-p427146", accountLogLabel, ...(requestShape ? { claudeRequestShape: requestShape } : {}),
});
const field = (line: string, name: string) => new RegExp(` ${name}=(\\S+)`).exec(line)?.[1];

describe("prompt-cache reuse estimate for turns the prefix ledger cannot judge", () => {
  beforeEach(() => stopNativePromptCacheObservations());

  test("a conversation's first turn is a fill, and its next turn that reads the previous prompt held its cache", () => {
    const first = promptCacheOutcomeLine(turn({ prompt: 491_303, cached: 0 }), context());
    expect(field(first, "reuse_expectation")).toBe("fill");
    expect(field(first, "reuse_reason")).toBe("no_observed_predecessor");
    expect(first).not.toContain("expected_cached_tokens=");

    const second = promptCacheOutcomeLine(turn({ prompt: 491_977, cached: 487_936 }), context());
    expect(field(second, "reuse_expectation")).toBe("reuse");
    expect(field(second, "reuse_reason")).toBe("token_continuity");
    // The ordinary shortfall under the previous prompt is not counted as loss.
    expect(field(second, "expected_cached_tokens")).toBe("487936");
    expect(field(second, "lost_cached_tokens")).toBe("0");
    expect(second).not.toContain("break_cause=");
  });

  test("a turn that reads almost nothing of the previous prompt reports the lost tokens and that the tool list changed", () => {
    promptCacheOutcomeLine(turn({ prompt: 108_997, cached: 58_112 }), context(shape("a".repeat(16))));
    const broken = promptCacheOutcomeLine(turn({ prompt: 136_167, cached: 0 }), context(shape("b".repeat(16))));
    expect(field(broken, "reuse_expectation")).toBe("reuse");
    // 108,997 rounded down to the provider's 128-token cache step.
    expect(field(broken, "expected_cached_tokens")).toBe("108928");
    expect(field(broken, "lost_cached_tokens")).toBe("108928");
    expect(field(broken, "break_cause")).toBe("tools_changed");
    expect(broken).toMatch(/key_hash=[0-9a-f]{16}$/);
  });

  test("the cause names what the request changed, or that it changed nothing", () => {
    const tools = "a".repeat(16);
    const lose = (id: string, before: ClaudeRequestShape | undefined, after: ClaudeRequestShape | undefined, prompt = 300_000) => {
      promptCacheOutcomeLine(turn({ prompt: 300_000, cached: 290_000, conversationId: id }), context(before));
      return field(promptCacheOutcomeLine(turn({ prompt, cached: 14_080, conversationId: id }), context(after)), "break_cause");
    };
    expect(lose("first-message", shape(tools, "1".repeat(16)), shape(tools, "2".repeat(16)))).toBe("first_message_changed");
    expect(lose("system", shape(tools), { ...shape(tools), system: "6".repeat(16) })).toBe("system_changed");
    expect(lose("trimmed", shape(tools), shape(tools), 290_000)).toBe("prompt_shrunk");
    expect(lose("same", shape(tools), shape(tools), 301_000)).toBe("request_unchanged");
    // A Responses or Chat request records no shape to compare.
    expect(lose("no-shape", undefined, undefined, 301_000)).toBe("request_unknown");
  });

  test("an idle gap, another account, and a compaction are not counted as lost reuse", () => {
    const outcome = (line: string) => `${field(line, "reuse_expectation")}/${field(line, "reuse_reason")}`;

    promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, conversationId: "idle" }), context());
    const idle = promptCacheOutcomeLine(turn({ prompt: 201_000, cached: 0, conversationId: "idle", startedAt: Date.now() + 6 * 60_000 }), context());
    expect(outcome(idle)).toBe("expired/ttl_elapsed");

    promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, conversationId: "moved" }), context());
    const moved = promptCacheOutcomeLine(turn({ prompt: 201_000, cached: 0, conversationId: "moved", provider: "openai-pc11288" }), context(undefined, "pc11288"));
    expect(outcome(moved)).toBe("moved/credential_changed");

    promptCacheOutcomeLine(turn({ prompt: 700_000, cached: 690_000, conversationId: "compacted" }), context());
    const compacted = promptCacheOutcomeLine(turn({ prompt: 40_000, cached: 17_152, conversationId: "compacted" }), context());
    expect(outcome(compacted)).toBe("fill/prefix_changed");

    for (const line of [idle, moved, compacted]) expect(line).not.toContain("lost_cached_tokens=");
  });

  test("a long generation is not idle time: the gap runs from the previous finish to this request's arrival", () => {
    promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, conversationId: "slow" }), context());
    // Arrived a minute after the previous turn finished; its own reply then took far longer than the horizon.
    const slow = promptCacheOutcomeLine(turn({ prompt: 201_000, cached: 0, conversationId: "slow", startedAt: Date.now() + 60_000 }), context());
    expect(field(slow, "reuse_expectation")).toBe("reuse");
    expect(field(slow, "lost_cached_tokens")).toBe("199936");
  });

  test("a subagent sharing its parent's conversation key is judged against its own previous turn", () => {
    const parent = shape("a".repeat(16));
    const child = { ...shape("c".repeat(16)), agentId: "9".repeat(16) };
    promptCacheOutcomeLine(turn({ prompt: 60_000, cached: 0 }), context(parent));
    promptCacheOutcomeLine(turn({ prompt: 20_000, cached: 0 }), context(child));
    promptCacheOutcomeLine(turn({ prompt: 61_000, cached: 59_904 }), context(parent));
    // Grew by a large tool result: it read all of its own 20,000-token turn, not the parent's 61,000.
    const grown = promptCacheOutcomeLine(turn({ prompt: 35_000, cached: 19_968 }), context(child));
    expect(field(grown, "reuse_expectation")).toBe("reuse");
    expect(field(grown, "lost_cached_tokens")).toBe("0");
  });

  test("a turn without a conversation, or one that could not hit the cache, keeps the unjudged verdict", () => {
    const keyless = promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, conversationId: undefined }));
    expect(field(keyless, "reuse_expectation")).toBe("unknown");
    const failed = promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, succeeded: false }), context());
    expect(field(failed, "reuse_expectation")).toBe("unknown");
    // A failed turn is not a predecessor either: the next one is still the conversation's first.
    const next = promptCacheOutcomeLine(turn({ prompt: 200_500, cached: 0 }), context());
    expect(field(next, "reuse_reason")).toBe("no_observed_predecessor");
  });
});
