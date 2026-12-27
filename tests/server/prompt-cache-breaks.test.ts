import { beforeEach, describe, expect, test } from "bun:test";
import {
  observePromptCacheBreakStreak,
  promptCacheBreakSnapshot,
  recordPromptCacheBreak,
  resetPromptCacheBreaks,
} from "../../src/server/prompt-cache-breaks";
import { stopNativePromptCacheObservations } from "../../src/server/prompt-cache-observer";
import { promptCacheOutcomeLine, type PromptCacheOutcomeInput } from "../../src/server/prompt-cache-outcome";
import type { ClaudeRequestShape } from "../../src/server/claude-request-shape";

const shape = (tools: string): ClaudeRequestShape => ({ agentId: "absent", parentAgentId: "absent", system: "5".repeat(16), tools, messageCount: 12, firstMessage: "f".repeat(16) });
const turn = (prompt: number, cached: number): PromptCacheOutcomeInput => ({
  provider: "openai-seat", requestedModel: "example-model", servedModel: "example-model", usageStatus: "reported",
  wireParsed: true, nativeCacheWire: true, succeeded: true, locallyAnswered: false, comboParent: false,
  conversationId: "conversation-a", usage: { inputTokens: prompt, outputTokens: 40, cachedInputTokens: cached },
});
const context = (tools: string) => ({ model: "example-model", provider: "openai-seat", accountLogLabel: "pabc123", claudeRequestShape: shape(tools) });

describe("recent prompt cache breaks", () => {
  beforeEach(() => stopNativePromptCacheObservations());
  test("records a conversation's third consecutive changed tool list with a hashed conversation and provider total", () => {
    promptCacheOutcomeLine(turn(108_997, 58_112), context("a".repeat(16)));
    promptCacheOutcomeLine(turn(136_167, 0), context("b".repeat(16)));
    // One miss that the next turn could recover from is the provider evicting an idle prefix: not listed.
    expect(promptCacheBreakSnapshot(Date.now()).providers).toEqual([]);
    promptCacheOutcomeLine(turn(137_000, 0), context("c".repeat(16)));
    promptCacheOutcomeLine(turn(138_000, 0), context("d".repeat(16)));
    const snapshot = promptCacheBreakSnapshot(Date.now());
    expect(snapshot.providers).toEqual([{ provider: "openai-seat", turns: 1, lostTokens: 136_960, causes: { tools_changed: 1 } }]);
    expect(snapshot.breaks[0]).toMatchObject({ providerId: "openai-seat", model: "example-model", expectedTokens: 136_960, lostTokens: 136_960, cause: "tools_changed" });
    expect(snapshot.breaks[0]!.conversation).toMatch(/^[0-9a-f]{16}$/);
    expect(promptCacheBreakSnapshot(Date.now() + 900_001).breaks).toEqual([]);
  });
  test("does not record a loss below the threshold", () => {
    promptCacheOutcomeLine(turn(90_000, 0), context("a".repeat(16)));
    promptCacheOutcomeLine(turn(91_000, 0), context("b".repeat(16)));
    expect(promptCacheBreakSnapshot(Date.now()).breaks).toEqual([]);
  });
  test("retains only the newest 200 entries", () => {
    const now = Date.now();
    for (let i = 0; i < 210; i++) recordPromptCacheBreak({ at: now + i, provider: "openai", providerId: "openai-seat", model: "model", conversation: "0123456789abcdef", expectedTokens: 100_000, lostTokens: 100_000 });
    const snapshot = promptCacheBreakSnapshot(now + 210);
    expect(snapshot.providers).toEqual([{ provider: "openai", turns: 200, lostTokens: 20_000_000, causes: { ledger: 200 } }]);
    expect(snapshot.breaks).toHaveLength(50);
    expect(snapshot.breaks[0]!.at).toBe(now + 209);
  });
  test("tracks consecutive break streaks, preserves unknown turns, and clears on reset", () => {
    expect(observePromptCacheBreakStreak("conv-1", "unknown")).toBeUndefined();
    expect(observePromptCacheBreakStreak("conv-1", "break")).toBe(1);
    expect(observePromptCacheBreakStreak("conv-1", "unknown")).toBe(1);
    expect(observePromptCacheBreakStreak("conv-1", "break")).toBe(2);
    expect(observePromptCacheBreakStreak("conv-1", "break")).toBe(3);
    expect(observePromptCacheBreakStreak("conv-1", "reset")).toBe(0);
    expect(observePromptCacheBreakStreak("conv-1", "unknown")).toBeUndefined();
    expect(observePromptCacheBreakStreak("conv-1", "break")).toBe(1);
    resetPromptCacheBreaks();
    expect(observePromptCacheBreakStreak("conv-1", "unknown")).toBeUndefined();
  });
});
