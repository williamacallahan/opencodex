import { beforeEach, describe, expect, test } from "bun:test";
import { clearPoolSeatReleases, recordPoolSeatRelease } from "../../src/lib/pool-seat-release";
import { stopNativePromptCacheObservations } from "../../src/server/prompt-cache-observer";
import { promptCacheOutcomeLine, type PromptCacheOutcomeInput } from "../../src/server/prompt-cache-outcome";
import type { ClaudeRequestShape } from "../../src/server/claude-request-shape";

/**
 * Turns on routes the prefix ledger does not hash (the ChatGPT pool, codex-lb) used to log
 * `reuse_expectation=unknown` with no expected or lost tokens, so no alert could see a conversation
 * re-read its whole prompt. These cases read the emitted line, the contract the alerts parse.
 */
const MINUTE = 60_000;
const T0 = 1_800_000_000_000;
/** One turn that arrived `startMinute` after T0 and took `tookMinutes` to answer. */
const turn = (overrides: Partial<PromptCacheOutcomeInput> & { prompt: number; cached: number; startMinute?: number; tookMinutes?: number }): PromptCacheOutcomeInput => {
  const { prompt, cached, startMinute = 0, tookMinutes = 0.1, ...rest } = overrides;
  const startedAt = T0 + startMinute * MINUTE;
  return {
    provider: "openai-pabc123", requestedModel: "gpt-6.2-sol", servedModel: "gpt-6.2-sol", usageStatus: "reported",
    wireParsed: true, nativeCacheWire: true, succeeded: true, locallyAnswered: false, comboParent: false,
    conversationId: "conversation-a", usage: { inputTokens: prompt, outputTokens: 40, cachedInputTokens: cached },
    startedAt, finishedAt: startedAt + tookMinutes * MINUTE,
    ...rest,
  };
};
const shape = (tools: string, firstMessage = "f".repeat(16)): ClaudeRequestShape => ({
  agentId: "absent", parentAgentId: "absent", system: "5".repeat(16), tools, messageCount: 12, firstMessage,
});
/** A Claude Messages request always records a shape; every judged turn below gets one. */
const context = (requestShape: ClaudeRequestShape = shape("a".repeat(16)), accountLogLabel = "pabc123") => ({
  model: "gpt-6.2-sol", provider: "openai-pabc123", accountLogLabel, claudeRequestShape: requestShape,
});
/** A Responses or Chat client records no shape, so its turns are never judged for reuse. */
const shapeLess = { model: "gpt-6.2-sol", provider: "openai-pabc123", accountLogLabel: "pabc123" };
const field = (line: string, name: string) => new RegExp(` ${name}=(\\S+)`).exec(line)?.[1];
const outcome = (line: string) => `${field(line, "reuse_expectation")}/${field(line, "reuse_reason")}`;

describe("prompt-cache reuse estimate for turns the prefix ledger cannot judge", () => {
  beforeEach(() => {
    stopNativePromptCacheObservations();
    clearPoolSeatReleases();
  });

  test("a conversation's first turn is a fill, and its next turn that reads the previous prompt held its cache", () => {
    const first = promptCacheOutcomeLine(turn({ prompt: 491_303, cached: 0 }), context());
    expect(outcome(first)).toBe("fill/no_observed_predecessor");
    expect(first).not.toContain("expected_cached_tokens=");

    const second = promptCacheOutcomeLine(turn({ prompt: 491_977, cached: 487_936, startMinute: 1 }), context());
    expect(outcome(second)).toBe("reuse/token_continuity");
    // The ordinary shortfall under the previous prompt is not counted as loss.
    expect(field(second, "expected_cached_tokens")).toBe("487936");
    expect(field(second, "lost_cached_tokens")).toBe("0");
    expect(second).not.toContain("break_cause=");
  });

  test("a turn that reads almost nothing of the previous prompt reports the lost tokens and that the tool list changed", () => {
    promptCacheOutcomeLine(turn({ prompt: 108_997, cached: 58_112 }), context(shape("a".repeat(16))));
    const broken = promptCacheOutcomeLine(turn({ prompt: 136_167, cached: 0, startMinute: 1 }), context(shape("b".repeat(16))));
    expect(outcome(broken)).toBe("reuse/token_continuity");
    // 108,997 rounded down to the provider's 128-token cache step.
    expect(field(broken, "expected_cached_tokens")).toBe("108928");
    expect(field(broken, "lost_cached_tokens")).toBe("108928");
    expect(field(broken, "break_cause")).toBe("tools_changed");
    expect(broken).toMatch(/key_hash=[0-9a-f]{16}$/);
  });

  test("a partial read loses the rest, and the cause names what the request's opening changed", () => {
    const tools = "a".repeat(16);
    const lose = (id: string, before: ClaudeRequestShape, after: ClaudeRequestShape, prompt = 300_000) => {
      promptCacheOutcomeLine(turn({ prompt: 300_000, cached: 290_000, conversationId: id }), context(before));
      return promptCacheOutcomeLine(turn({ prompt, cached: 14_080, conversationId: id, startMinute: 1 }), context(after));
    };
    const firstMessage = lose("first-message", shape(tools, "1".repeat(16)), shape(tools, "2".repeat(16)));
    expect(field(firstMessage, "break_cause")).toBe("first_message_changed");
    // 300,000 rounds down to 299,904; the 14,080 it did read is not lost.
    expect(field(firstMessage, "lost_cached_tokens")).toBe("285824");
    expect(field(lose("system", shape(tools), { ...shape(tools), system: "6".repeat(16) }), "break_cause")).toBe("system_changed");
    expect(field(lose("trimmed", shape(tools), shape(tools), 290_000), "break_cause")).toBe("prompt_shrunk");
    expect(field(lose("same", shape(tools), shape(tools), 301_000), "break_cause")).toBe("opening_unchanged");
    // A Responses or Chat request records no shape to compare, and parallel transcripts in one
    // conversation key would be compared with each other, so its turns keep no history.
    promptCacheOutcomeLine(turn({ prompt: 300_000, cached: 290_000, conversationId: "no-shape" }), shapeLess);
    const noShape = promptCacheOutcomeLine(turn({ prompt: 301_000, cached: 14_080, conversationId: "no-shape", startMinute: 1 }), shapeLess);
    expect(outcome(noShape)).toBe("unknown/unsupported_transport");
    expect(noShape).not.toContain("break_cause=");
  });

  test("another account, another provider, and a compaction are not counted as lost reuse", () => {
    promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, conversationId: "account" }), context());
    const account = promptCacheOutcomeLine(turn({ prompt: 201_000, cached: 0, conversationId: "account", provider: "openai-pdef456", startMinute: 1 }), context(undefined, "pdef456"));
    expect(outcome(account)).toBe("moved/credential_changed");

    promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, conversationId: "provider" }), context());
    const provider = promptCacheOutcomeLine(turn({ prompt: 201_000, cached: 0, conversationId: "provider", provider: "codex-lb", startMinute: 1 }),
      { ...context(), provider: "codex-lb" });
    expect(outcome(provider)).toBe("moved/cache_domain_changed");

    promptCacheOutcomeLine(turn({ prompt: 700_000, cached: 690_000, conversationId: "compacted" }), context());
    const compacted = promptCacheOutcomeLine(turn({ prompt: 40_000, cached: 17_152, conversationId: "compacted", startMinute: 1 }), context());
    expect(outcome(compacted)).toBe("fill/prefix_changed");

    for (const line of [account, provider, compacted]) expect(line).not.toContain("lost_cached_tokens=");
  });

  test("reuse is expected for 30 idle minutes on the ChatGPT backend and 5 elsewhere", () => {
    const afterIdle = (id: string, idleMinutes: number, overrides: Partial<PromptCacheOutcomeInput> = {},
      log: { model: string; provider: string; accountLogLabel?: string; claudeRequestShape?: ClaudeRequestShape } = context()) => {
      promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, conversationId: id, tookMinutes: 0, ...overrides }), log);
      return outcome(promptCacheOutcomeLine(turn({ prompt: 201_000, cached: 0, conversationId: id, startMinute: idleMinutes, ...overrides }), log));
    };
    expect(afterIdle("chatgpt-29", 29)).toBe("reuse/token_continuity");
    expect(afterIdle("chatgpt-31", 31)).toBe("expired/ttl_elapsed");
    const kimi = { provider: "kimi-code", requestedModel: "k3.1-pro", servedModel: "k3.1-pro" };
    const kimiLog = { ...context(), model: "k3.1-pro", provider: "kimi-code" };
    expect(afterIdle("kimi-4", 4, kimi, kimiLog)).toBe("reuse/token_continuity");
    expect(afterIdle("kimi-6", 6, kimi, kimiLog)).toBe("expired/ttl_elapsed");
  });

  test("a long generation is not idle time: the gap runs from the previous finish to this request's arrival", () => {
    promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, conversationId: "slow", tookMinutes: 0 }), context());
    // Arrived 29 minutes after the previous turn finished, then took 10 more to answer.
    const slow = promptCacheOutcomeLine(turn({ prompt: 201_000, cached: 0, conversationId: "slow", startMinute: 29, tookMinutes: 10 }), context());
    expect(outcome(slow)).toBe("reuse/token_continuity");
    expect(field(slow, "lost_cached_tokens")).toBe("199936");
  });

  test("turns that overlap are not judged against each other, and an earlier arrival does not replace a later one", () => {
    // B arrives after A and finishes first; A then finishes with a cold read.
    const b = promptCacheOutcomeLine(turn({ prompt: 60_000, cached: 0, conversationId: "overlap", startMinute: 1, tookMinutes: 1 }), context());
    expect(outcome(b)).toBe("fill/no_observed_predecessor");
    const a = promptCacheOutcomeLine(turn({ prompt: 61_000, cached: 0, conversationId: "overlap", startMinute: 0, tookMinutes: 3 }), context());
    expect(field(a, "reuse_expectation")).toBe("unknown");
    // B is still the conversation's newest turn: the next one is judged against B's 60,000, not A's 61,000.
    const next = promptCacheOutcomeLine(turn({ prompt: 62_000, cached: 0, conversationId: "overlap", startMinute: 4 }), context());
    expect(field(next, "expected_cached_tokens")).toBe("59904");
  });

  // Both Anthropic pool instances cache only up to the client's breakpoints: the second pool once counted
  // the whole previous prompt as cached, a false 12,288-token loss on this turn. The pool is the instance
  // the request path resolved (`logCtx.anthropicInstance`); a provider that merely carries the name is not it.
  const anthropicTurns = (provider: string, anthropicInstance?: "anthropic" | "anthropic2") => {
    const anthropic = (cacheRead: number, cacheWrite: number, uncached: number, startMinute: number) => promptCacheOutcomeLine({
      ...turn({ prompt: 0, cached: 0, startMinute }), provider, requestedModel: "claude-opus-5-5", servedModel: "claude-opus-5-5",
      usage: { inputTokens: uncached, outputTokens: 40, cacheReadInputTokens: cacheRead, cacheCreationInputTokens: cacheWrite },
    }, { ...context(), model: "claude-opus-5-5", provider, ...(anthropicInstance ? { anthropicInstance } : {}) });
    // 16,384-token prompt of which only a 4,096-token prefix was written to cache.
    anthropic(0, 4_096, 12_288, 0);
    return anthropic(4_096, 0, 12_500, 1);
  };
  for (const [provider, instance] of [["anthropic-pabc123", "anthropic"], ["anthropic2", "anthropic2"]] as const) {
    test(`on the ${instance} pool instance (${provider}) a turn is expected to read only what the previous turn read and wrote`, () => {
      const held = anthropicTurns(provider, instance);
      expect(outcome(held)).toBe("reuse/token_continuity");
      expect(field(held, "expected_cached_tokens")).toBe("4096");
      expect(field(held, "lost_cached_tokens")).toBe("0");
    });
  }

  test("a custom provider named anthropic2 that is not the pool instance is judged by the ordinary whole-prompt rule", () => {
    const custom = anthropicTurns("anthropic2");
    expect(outcome(custom)).toBe("reuse/token_continuity");
    expect(field(custom, "expected_cached_tokens")).toBe("12288");
    expect(field(custom, "lost_cached_tokens")).toBe("8192");
  });

  test("a subagent sharing its parent's conversation key is judged against its own previous turn", () => {
    const parent = shape("a".repeat(16));
    const child = { ...shape("c".repeat(16)), agentId: "9".repeat(16) };
    promptCacheOutcomeLine(turn({ prompt: 60_000, cached: 0 }), context(parent));
    promptCacheOutcomeLine(turn({ prompt: 20_000, cached: 0, startMinute: 1 }), context(child));
    promptCacheOutcomeLine(turn({ prompt: 61_000, cached: 59_904, startMinute: 2 }), context(parent));
    // Grew by a large tool result: it read all of its own 20,000-token turn, not the parent's 61,000.
    const grown = promptCacheOutcomeLine(turn({ prompt: 35_000, cached: 19_968, startMinute: 3 }), context(child));
    expect(outcome(grown)).toBe("reuse/token_continuity");
    expect(field(grown, "lost_cached_tokens")).toBe("0");
  });

  test("a shape-less turn keeps no history, so it is never judged and never replaces an identified transcript", () => {
    promptCacheOutcomeLine(turn({ prompt: 60_000, cached: 0, conversationId: "shared" }), context());
    // A Responses client on the same conversation key shares it with parallel transcripts, so its
    // turn is unjudged and must not become the shaped transcript's next predecessor.
    const unshaped = promptCacheOutcomeLine(turn({ prompt: 90_000, cached: 0, conversationId: "shared", startMinute: 1 }), shapeLess);
    expect(outcome(unshaped)).toBe("unknown/unsupported_transport");
    const next = promptCacheOutcomeLine(turn({ prompt: 61_000, cached: 59_904, conversationId: "shared", startMinute: 2 }), context());
    expect(outcome(next)).toBe("reuse/token_continuity");
    expect(field(next, "expected_cached_tokens")).toBe("59904");
    expect(field(next, "lost_cached_tokens")).toBe("0");
  });

  test("a move off a seat the pool released for a usage limit names the release as its cause", () => {
    const anthropic = (provider: string) => ({ model: "claude-sonnet-5-5", provider, claudeRequestShape: shape("a".repeat(16)) });
    const served = (provider: string, startMinute: number, conversationId: string) => turn({
      provider, requestedModel: "claude-sonnet-5-5", servedModel: "claude-sonnet-5-5",
      prompt: 60_000, cached: 0, startMinute, conversationId,
    });
    promptCacheOutcomeLine(served("anthropic-pa1b2c3", 0, "quota"), anthropic("anthropic-pa1b2c3"));
    recordPoolSeatRelease("anthropic-pa1b2c3", T0 + 30_000);
    const moved = promptCacheOutcomeLine(served("anthropic-pd4e5f6", 1, "quota"), anthropic("anthropic-pd4e5f6"));
    expect(outcome(moved)).toBe("moved/credential_changed");
    expect(field(moved, "account_move_cause")).toBe("pool_usage_limit");

    // A conversation that moved without any release on record keeps the account change as its cause.
    promptCacheOutcomeLine(served("anthropic-pf7a8b9", 0, "manual"), anthropic("anthropic-pf7a8b9"));
    const manual = promptCacheOutcomeLine(served("anthropic-pd4e5f6", 1, "manual"), anthropic("anthropic-pd4e5f6"));
    expect(field(manual, "account_move_cause")).toBe("credential_changed");

    // A held turn on the same account names no cause.
    promptCacheOutcomeLine(served("anthropic-pa1b2c3", 0, "held"), anthropic("anthropic-pa1b2c3"));
    const held = promptCacheOutcomeLine(served("anthropic-pa1b2c3", 1, "held"), anthropic("anthropic-pa1b2c3"));
    expect(held).not.toContain("account_move_cause=");
  });

  test("a move whose cache had expired still names its account change", () => {
    const anthropic = (provider: string) => ({ model: "claude-sonnet-5-5", provider, claudeRequestShape: shape("a".repeat(16)) });
    const served = (provider: string, startMinute: number, conversationId: string) => turn({
      provider, requestedModel: "claude-sonnet-5-5", servedModel: "claude-sonnet-5-5",
      prompt: 60_000, cached: 0, startMinute, conversationId,
    });
    // Past the five-minute horizon the verdict is expired/ttl_elapsed, not credential_changed, so the
    // account-moved alert could not see this move before this field existed.
    promptCacheOutcomeLine(served("anthropic-pa1b2c3", 0, "late"), anthropic("anthropic-pa1b2c3"));
    const late = promptCacheOutcomeLine(served("anthropic-pd4e5f6", 10, "late"), anthropic("anthropic-pd4e5f6"));
    expect(outcome(late)).toBe("expired/ttl_elapsed");
    expect(field(late, "account_move_cause")).toBe("credential_changed");

    // The same late move off a released seat is the pool working as designed.
    promptCacheOutcomeLine(served("anthropic-pa1b2c3", 0, "late-quota"), anthropic("anthropic-pa1b2c3"));
    recordPoolSeatRelease("anthropic-pa1b2c3", T0 + 9 * MINUTE);
    const lateQuota = promptCacheOutcomeLine(served("anthropic-pd4e5f6", 10, "late-quota"), anthropic("anthropic-pd4e5f6"));
    expect(field(lateQuota, "account_move_cause")).toBe("pool_usage_limit");
  });

  test("a turn without a conversation, a failed turn, and an impossible counter keep the unjudged verdict", () => {
    const keyless = promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, conversationId: undefined }));
    expect(field(keyless, "reuse_expectation")).toBe("unknown");
    const failed = promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, succeeded: false }), context());
    expect(field(failed, "reuse_expectation")).toBe("unknown");
    // A failed turn is not a predecessor either: the next one is still the conversation's first.
    const next = promptCacheOutcomeLine(turn({ prompt: 200_500, cached: 0, startMinute: 1 }), context());
    expect(field(next, "reuse_reason")).toBe("no_observed_predecessor");
    // A relay reporting a negative read must not turn into more lost tokens than were cached.
    const negative = promptCacheOutcomeLine(turn({ prompt: 200_600, cached: -128, startMinute: 2 }), context());
    expect(field(negative, "reuse_expectation")).toBe("unknown");
  });
});
