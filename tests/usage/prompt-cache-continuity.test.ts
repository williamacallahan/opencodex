import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAIN_CODEX_ACCOUNT_ID } from "../../src/codex/account-id";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountNeedsReauth } from "../../src/codex/auth-api";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearAccountQuota } from "../../src/codex/quota";
import {
  clearCodexUpstreamHealth,
  recordCodexUpstreamOutcome,
  resolveCodexAccountForThreadDetailed,
} from "../../src/codex/routing";
import { bindThreadAffinity, clearThreadAccountMap, clearThreadAccountMapForAccount, noteThreadTransientDetour } from "../../src/codex/routing/thread-affinity";
import { clearPoolSeatReleases, recordPoolSeatRelease } from "../../src/lib/pool-seat-release";
import { promptCacheBreakSnapshot, resetPromptCacheBreaks } from "../../src/server/prompt-cache-breaks";
import { PromptCacheContinuity } from "../../src/server/prompt-cache-continuity";
import { setContinuityPersistencePathForTests, stopNativePromptCacheObservations } from "../../src/server/prompt-cache-observer";
import { promptCacheOutcomeLine, type PromptCacheOutcomeInput } from "../../src/server/prompt-cache-outcome";
import { noteAffinityMove, noteCodexSelectionAffinity, noteProviderAttemptSend, type RequestLogContext } from "../../src/server/request-log";
import type { ClaudeRequestShape } from "../../src/server/claude-request-shape";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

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
    const broken = promptCacheOutcomeLine(turn({ prompt: 136_167, cached: 0, startMinute: 1,
      outboundPrefix: { items: 20, verdict: "changed", inbound: "match" },
    }), context(shape("b".repeat(16))));
    expect(outcome(broken)).toBe("reuse/token_continuity");
    // 108,997 rounded down to the provider's 128-token cache step.
    expect(field(broken, "expected_cached_tokens")).toBe("108928");
    expect(field(broken, "lost_cached_tokens")).toBe("108928");
    expect(field(broken, "break_cause")).toBe("tools_changed");
    expect(field(broken, "key_hash")).toMatch(/^[0-9a-f]{16}$/);
    expect(field(broken, "outbound_prefix")).toBe("changed");
    expect(field(broken, "inbound_prefix")).toBe("match");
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
    const agy = { provider: "google-antigravity", requestedModel: "streamGenerateContent", servedModel: "gemini-4-hydrogen" };
    const agyLog = { ...context(), model: "streamGenerateContent", provider: "google-antigravity", cacheHistoryModel: "gemini-4-hydrogen" };
    expect(afterIdle("agy-4", 4, agy, agyLog)).toBe("reuse/token_continuity");
    expect(afterIdle("agy-6", 6, agy, agyLog)).toBe("expired/ttl_elapsed");
    const kimi = { provider: "kimi-code", requestedModel: "k3.1-pro", servedModel: "k3.1-pro" };
    const kimiLog = { ...context(), model: "k3.1-pro", provider: "kimi-code" };
    expect(afterIdle("kimi-4", 4, kimi, kimiLog)).toBe("reuse/token_continuity");
    expect(afterIdle("kimi-6", 6, kimi, kimiLog)).toBe("expired/ttl_elapsed");

    // Cross-provider switches use the predecessor's cache horizon, not the arriving provider's.
    const otherProvider = { provider: "google" };
    const otherLog = { ...context(), provider: "google" };
    promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, conversationId: "openai-to-other", tookMinutes: 0 }), context());
    expect(outcome(promptCacheOutcomeLine(
      turn({ prompt: 201_000, cached: 0, conversationId: "openai-to-other", startMinute: 10, ...otherProvider }),
      otherLog,
    ))).toBe("moved/cache_domain_changed");
    promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, conversationId: "other-to-openai", tookMinutes: 0, ...otherProvider }), otherLog);
    expect(outcome(promptCacheOutcomeLine(
      turn({ prompt: 201_000, cached: 0, conversationId: "other-to-openai", startMinute: 10 }),
      context(),
    ))).toBe("expired/ttl_elapsed");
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
    expect(outcome(moved)).toBe("moved/pool_usage_limit");
    expect(field(moved, "account_move_cause")).toBe("pool_usage_limit");
    expect(field(moved, "account_move_class")).toBe("pool");

    // A conversation that moved without any release on record keeps the account change as its cause.
    promptCacheOutcomeLine(served("anthropic-pf7a8b9", 0, "manual"), anthropic("anthropic-pf7a8b9"));
    const manual = promptCacheOutcomeLine(served("anthropic-pd4e5f6", 1, "manual"), anthropic("anthropic-pd4e5f6"));
    expect(outcome(manual)).toBe("moved/credential_changed");
    expect(field(manual, "account_move_cause")).toBe("credential_changed");

    // A held turn on the same account names no cause.
    promptCacheOutcomeLine(served("anthropic-pa1b2c3", 0, "held"), anthropic("anthropic-pa1b2c3"));
    const held = promptCacheOutcomeLine(served("anthropic-pa1b2c3", 1, "held"), anthropic("anthropic-pa1b2c3"));
    expect(held).not.toContain("account_move_cause=");
  });

  test("a read-only placement with no binding is the pool's move, while a dropped binding stays a credential event", () => {
    const anthropic = (provider: string, extra: Partial<RequestLogContext> = {}) => ({
      model: "claude-sonnet-5-5", provider, claudeRequestShape: shape("a".repeat(16)), ...extra,
    });
    const served = (provider: string, startMinute: number, conversationId: string) => turn({
      provider, requestedModel: "claude-sonnet-5-5", servedModel: "claude-sonnet-5-5",
      prompt: 60_000, cached: 0, startMinute, conversationId,
    });
    // A session that never held a binding: each read-only turn is placed fresh by the pool.
    promptCacheOutcomeLine(served("anthropic-pa1b2c3", 0, "never-bound"),
      anthropic("anthropic-pa1b2c3", { affinityReadOnly: true, affinityAbsent: true }));
    const placed = promptCacheOutcomeLine(served("anthropic-pd4e5f6", 1, "never-bound"),
      anthropic("anthropic-pd4e5f6", { affinity: "new_bind", affinityReason: "healthy", affinityReadOnly: true, affinityAbsent: true }));
    expect(field(placed, "account_move_cause")).toBe("pool_placement");
    expect(field(placed, "account_move_class")).toBe("pool");

    // The same placement on a session whose binding was dropped (a replaced login, a paused seat,
    // or an operator switch) keeps the account change as its cause.
    promptCacheOutcomeLine(served("anthropic-pa1b2c3", 0, "dropped"), anthropic("anthropic-pa1b2c3"));
    const dropped = promptCacheOutcomeLine(served("anthropic-pd4e5f6", 1, "dropped"),
      anthropic("anthropic-pd4e5f6", { affinity: "new_bind", affinityReason: "healthy", affinityReadOnly: true }));
    expect(field(dropped, "account_move_cause")).toBe("credential_changed");
    expect(field(dropped, "account_move_class")).toBe("credential");

    // A transcript that follows the session's moved binding made no credential event of its own.
    promptCacheOutcomeLine(served("anthropic-pa1b2c3", 0, "followed"), anthropic("anthropic-pa1b2c3"));
    const followed = promptCacheOutcomeLine(served("anthropic-pd4e5f6", 1, "followed"),
      anthropic("anthropic-pd4e5f6", { affinity: "reused", affinityReason: "healthy" }));
    expect(field(followed, "account_move_cause")).toBe("pool_binding_moved");
    expect(field(followed, "account_move_class")).toBe("pool");

    // A rebound reports its release reason even when the moved seat label was lost (a mass clear
    // on a cooled account, the 2026-12-03 openai burst).
    promptCacheOutcomeLine(served("anthropic-pa1b2c3", 0, "rebound"), anthropic("anthropic-pa1b2c3"));
    const rebounded = promptCacheOutcomeLine(served("anthropic-pd4e5f6", 1, "rebound"),
      anthropic("anthropic-pd4e5f6", { affinity: "rebound", affinityReason: "cooldown" }));
    expect(field(rebounded, "account_move_cause")).toBe("pool_usage_limit");
    expect(field(rebounded, "account_move_class")).toBe("pool");

    // A credential release reason stays a credential event.
    promptCacheOutcomeLine(served("anthropic-pa1b2c3", 0, "paused"), anthropic("anthropic-pa1b2c3"));
    const paused = promptCacheOutcomeLine(served("anthropic-pd4e5f6", 1, "paused"),
      anthropic("anthropic-pd4e5f6", { affinity: "rebound", affinityReason: "paused" }));
    expect(field(paused, "account_move_cause")).toBe("credential_changed");
    expect(field(paused, "account_move_class")).toBe("credential");
  });

  test("a conversation the pool rotates across API keys is a pool move, while an operator's key change stays a credential event", () => {
    const keyA = `k${"a".repeat(32)}`;
    const keyB = `k${"b".repeat(32)}`;
    const kimi = (accountLogLabel: string, extra: Partial<RequestLogContext> = {}) => ({
      model: "kimi-code/k3.1-pro", provider: "kimi-code", accountLogLabel, cacheHistoryModel: "k3.1-pro", ...extra,
    }) as RequestLogContext;
    const served = (startMinute: number, conversationId: string) => turn({
      provider: "kimi-code", requestedModel: "kimi-code/k3.1-pro", servedModel: "k3.1-pro",
      prompt: 60_000, cached: 0, startMinute, conversationId,
    });
    // Round-robin key selection hands each request the next key; the conversation did not choose it.
    promptCacheOutcomeLine(served(0, "rotated"), kimi(keyA, { apiKeyDistributed: true }));
    const rotated = promptCacheOutcomeLine(served(1, "rotated"), kimi(keyB, { apiKeyDistributed: true }));
    expect(field(rotated, "account_move_cause")).toBe("pool_key_rotation");
    expect(field(rotated, "account_move_class")).toBe("pool");

    // Control: the same key change with no rotation behind it (the saved active key was replaced) still pages.
    promptCacheOutcomeLine(served(0, "replaced"), kimi(keyA));
    const replaced = promptCacheOutcomeLine(served(1, "replaced"), kimi(keyB));
    expect(field(replaced, "account_move_cause")).toBe("credential_changed");
    expect(field(replaced, "account_move_class")).toBe("credential");
  });

  test("a pool move names its cause only when it matches the observed seats", () => {
    const seat = (accountLogLabel: string, poolMove?: RequestLogContext["poolMove"]) => ({
      model: "claude-sonnet-5-5", provider: "anthropic", accountLogLabel, claudeRequestShape: shape("a".repeat(16)), ...(poolMove ? { poolMove } : {}),
    }) as RequestLogContext;
    const served = (startMinute: number, conversationId: string) => turn({
      provider: "anthropic", requestedModel: "claude-sonnet-5-5", servedModel: "claude-sonnet-5-5",
      prompt: 60_000, cached: 0, startMinute, conversationId,
    });
    promptCacheOutcomeLine(served(0, "pool"), seat("pa1b2c3"));
    const moved = promptCacheOutcomeLine(served(1, "pool"), seat("pd4e5f6", { from: "pa1b2c3", to: "pd4e5f6", cause: "pool_transient_detour" }));
    expect(field(moved, "account_move_cause")).toBe("pool_transient_detour");

    // Evidence about another seat is not this move's cause.
    promptCacheOutcomeLine(served(0, "other"), seat("pa1b2c3"));
    const other = promptCacheOutcomeLine(served(1, "other"), seat("pd4e5f6", { from: "pf7a8b9", to: "pd4e5f6", cause: "pool_usage_limit" }));
    expect(field(other, "account_move_cause")).toBe("credential_changed");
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

  test("tracks consecutive break streaks on outcomes, preserves on unknown, and resets on non-break turns", () => {
    resetPromptCacheBreaks();
    const fill = promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, startMinute: 0 }), context(shape("tool-1")));
    expect(field(fill, "break_streak")).toBe("0");

    // Three consecutive breaks with transient overlapped unknown on the same key omit break_streak and keep count.
    const break1 = promptCacheOutcomeLine(turn({ prompt: 201_000, cached: 0, startMinute: 1, tookMinutes: 0.2 }), context(shape("tool-2")));
    expect(field(break1, "break_streak")).toBe("1");
    const unjudged = promptCacheOutcomeLine(turn({ prompt: 201_500, cached: 0, startMinute: 1.05, tookMinutes: 0.02 }), context(shape("tool-4")));
    expect(field(unjudged, "reuse_expectation")).toBe("unknown");
    expect(unjudged).not.toContain("break_streak=");
    const break2 = promptCacheOutcomeLine(turn({ prompt: 202_000, cached: 0, startMinute: 3 }), context(shape("tool-3")));
    expect(field(break2, "break_streak")).toBe("2");
    // The dashboard notice waits for the streak the page uses: two misses list nothing.
    expect(promptCacheBreakSnapshot(T0 + 5 * MINUTE).providers).toEqual([]);
    const break3 = promptCacheOutcomeLine(turn({ prompt: 203_000, cached: 0, startMinute: 4 }), context(shape("tool-4")));
    expect(field(break3, "break_streak")).toBe("3");
    expect(promptCacheBreakSnapshot(T0 + 5 * MINUTE).breaks.length).toBe(1);

    // A held turn resets the streak back to zero.
    const held = promptCacheOutcomeLine(turn({ prompt: 204_000, cached: 202_752, startMinute: 5 }), context(shape("tool-4")));
    expect(field(held, "break_streak")).toBe("0");
  });

  test("a route with no request shape reports loss only after a turn held its cache", () => {
    resetPromptCacheBreaks();
    // The Antigravity pass-through records no Claude Messages shape. It names the served model, so
    // its turns are judged; two served models there read no cache for a day, and scoring their whole
    // prompt as lost on every turn paged opencodex-prompt-cache-break (infra#1581).
    const servedModel = "gemini-4-hydrogen-sonar";
    const agy = (accountLogLabel = "o6c7b2f") => ({ model: "streamGenerateContent", provider: "google-antigravity", accountLogLabel, cacheHistoryModel: servedModel });
    const agyTurn = (prompt: number, cached: number, startMinute: number, conversationId = "agy-sonar") => turn({
      provider: "google-antigravity", requestedModel: "streamGenerateContent", servedModel,
      prompt, cached, conversationId, startMinute,
    });

    const first = promptCacheOutcomeLine(agyTurn(200_000, 0, 0), agy());
    expect(outcome(first)).toBe("fill/no_observed_predecessor");
    const cold = promptCacheOutcomeLine(agyTurn(201_000, 0, 1), agy());
    expect(outcome(cold)).toBe("unknown/no_observed_cache_read");
    for (const absent of ["expected_cached_tokens=", "lost_cached_tokens=", "break_cause=", "break_streak="]) {
      expect(cold).not.toContain(absent);
    }

    // A held turn shows the route caches this history. After it, a turn that reads nothing is
    // reported as loss again, so a provider drop stays visible.
    const held = promptCacheOutcomeLine(agyTurn(202_000, 200_000, 2), agy());
    expect(outcome(held)).toBe("reuse/token_continuity");
    expect(field(held, "lost_cached_tokens")).toBe("0");
    const loss = promptCacheOutcomeLine(agyTurn(203_000, 0, 3), agy());
    expect(outcome(loss)).toBe("reuse/token_continuity");
    // 202,000 rounds down to the 128-token cache step.
    expect(field(loss, "lost_cached_tokens")).toBe("201984");
    expect(field(loss, "break_cause")).toBe("opening_unknown");
    expect(field(loss, "break_streak")).toBe("1");

    // A rewritten prompt cannot inherit evidence that its predecessor held a different prefix.
    promptCacheOutcomeLine(agyTurn(200_000, 0, 0, "agy-rewritten"), agy());
    promptCacheOutcomeLine(agyTurn(201_000, 200_000, 1, "agy-rewritten"), agy());
    expect(outcome(promptCacheOutcomeLine(agyTurn(40_000, 0, 2, "agy-rewritten"), agy()))).toBe("fill/prefix_changed");
    const afterRewrite = promptCacheOutcomeLine(agyTurn(41_000, 0, 3, "agy-rewritten"), agy());
    expect(outcome(afterRewrite)).toBe("unknown/no_observed_cache_read");
    expect(afterRewrite).not.toContain("lost_cached_tokens=");

    // A partial read (1,024 of 200,000) does not show the route caches the whole prompt, so the
    // cold turns after it are not whole-prompt losses and start no streak.
    promptCacheOutcomeLine(agyTurn(200_000, 0, 0, "agy-partial"), agy());
    const partial = promptCacheOutcomeLine(agyTurn(201_000, 1_024, 1, "agy-partial"), agy());
    expect(outcome(partial)).toBe("unknown/no_observed_cache_read");
    expect(partial).not.toContain("lost_cached_tokens=");
    const afterPartial = promptCacheOutcomeLine(agyTurn(202_000, 0, 2, "agy-partial"), agy());
    expect(outcome(afterPartial)).toBe("unknown/no_observed_cache_read");
    expect(afterPartial).not.toContain("break_streak=");

    // A partial read on the new seat matches the old seat's much smaller prompt. It is a real read
    // but is not evidence to report the new seat's entire prompt as lost on the next turn.
    promptCacheOutcomeLine(agyTurn(200_000, 0, 0, "agy-move"), agy("o111111"));
    promptCacheOutcomeLine(agyTurn(201_000, 200_000, 1, "agy-move"), agy("o111111"));
    const moved = promptCacheOutcomeLine(agyTurn(800_000, 200_000, 2, "agy-move"), agy("o222222"));
    expect(outcome(moved)).toBe("moved/credential_changed");
    expect(field(moved, "cached_tokens")).toBe("200000");
    const coldOnNewSeat = promptCacheOutcomeLine(agyTurn(801_000, 0, 3, "agy-move"), agy("o222222"));
    expect(outcome(coldOnNewSeat)).toBe("unknown/no_observed_cache_read");
    expect(coldOnNewSeat).not.toContain("lost_cached_tokens=");
  });

  test("an Antigravity cold read after >5 idle minutes expires instead of reaching break_streak=3", () => {
    resetPromptCacheBreaks();
    const agy = { model: "streamGenerateContent", provider: "google-antigravity", accountLogLabel: "o317038", cacheHistoryModel: "gemini-4-hydrogen" };
    const agyTurn = (prompt: number, cached: number, startMinute: number) => turn({
      provider: "google-antigravity", requestedModel: "streamGenerateContent", servedModel: "gemini-4-hydrogen",
      prompt, cached, conversationId: "agy-idle-expire", startMinute, tookMinutes: 0,
    });

    expect(outcome(promptCacheOutcomeLine(agyTurn(200_000, 0, 0), agy))).toBe("fill/no_observed_predecessor");
    expect(outcome(promptCacheOutcomeLine(agyTurn(201_000, 200_000, 1), agy))).toBe("reuse/token_continuity");
    const miss1 = promptCacheOutcomeLine(agyTurn(202_000, 0, 2), agy);
    expect(field(miss1, "break_streak")).toBe("1");
    const miss2 = promptCacheOutcomeLine(agyTurn(203_000, 0, 3), agy);
    expect(field(miss2, "break_streak")).toBe("2");
    const expired = promptCacheOutcomeLine(agyTurn(204_000, 0, 13), agy);
    expect(outcome(expired)).toBe("expired/ttl_elapsed");
    expect(field(expired, "break_streak")).toBe("0");
    expect(expired).not.toContain("lost_cached_tokens=");
    expect(promptCacheBreakSnapshot(T0 + 14 * MINUTE).breaks).toEqual([]);
  });

  test("break_streak tracks the conversation thread across served models while keeping subagent transcripts isolated", () => {
    resetPromptCacheBreaks();
    const agyCtx = (servedModel: string, opts?: { withShape?: boolean; agentId?: string }) => ({
      model: "streamGenerateContent",
      provider: "google-antigravity",
      accountLogLabel: "o7f1365",
      cacheHistoryModel: servedModel,
      ...(opts?.withShape
        ? {
          claudeRequestShape: {
            ...shape("a".repeat(16)),
            ...(opts.agentId ? { agentId: opts.agentId } : {}),
          },
          observeCacheBeforeJudge: true as const,
        }
        : {}),
    });
    const agyTurn = (servedModel: string, prompt: number, cached: number, startMinute: number, conversationId = "agy-multi-model") => turn({
      provider: "google-antigravity", requestedModel: "streamGenerateContent", servedModel,
      prompt, cached, conversationId, startMinute, tookMinutes: 0,
    });

    // Warm hydrogen, then hit one miss (streak=1).
    expect(outcome(promptCacheOutcomeLine(agyTurn("gemini-4-hydrogen", 200_000, 0, 0), agyCtx("gemini-4-hydrogen", { withShape: true })))).toBe("fill/no_observed_predecessor");
    expect(outcome(promptCacheOutcomeLine(agyTurn("gemini-4-hydrogen", 250_000, 200_000, 1), agyCtx("gemini-4-hydrogen", { withShape: true })))).toBe("reuse/token_continuity");
    const missBeforeSwitch = promptCacheOutcomeLine(agyTurn("gemini-4-hydrogen", 257_000, 39_000, 2), agyCtx("gemini-4-hydrogen", { withShape: true }));
    expect(field(missBeforeSwitch, "break_streak")).toBe("1");

    // Healthy turns on another served model reset the thread's streak to 0.
    const neonFill = promptCacheOutcomeLine(agyTurn("gemini-4-neon", 268_000, 0, 3), agyCtx("gemini-4-neon", { withShape: true }));
    expect(outcome(neonFill)).toBe("fill/no_observed_predecessor");
    expect(field(neonFill, "break_streak")).toBe("0");
    const neonHeld = promptCacheOutcomeLine(agyTurn("gemini-4-neon", 280_000, 268_000, 4), agyCtx("gemini-4-neon", { withShape: true }));
    expect(outcome(neonHeld)).toBe("reuse/token_continuity");
    expect(field(neonHeld, "break_streak")).toBe("0");

    // Returning to hydrogen inside the 5-minute horizon starts fresh at streak 1 and 2, not 2 and 3.
    const missAfterReturn1 = promptCacheOutcomeLine(agyTurn("gemini-4-hydrogen", 405_000, 0, 6.5), agyCtx("gemini-4-hydrogen", { withShape: true }));
    expect(field(missAfterReturn1, "break_streak")).toBe("1");
    const missAfterReturn2 = promptCacheOutcomeLine(agyTurn("gemini-4-hydrogen", 421_000, 257_000, 6.7), agyCtx("gemini-4-hydrogen", { withShape: true }));
    expect(field(missAfterReturn2, "break_streak")).toBe("2");
    expect(promptCacheBreakSnapshot(T0 + 7 * MINUTE).breaks).toEqual([]);

    // A healthy subagent turn sharing the same conversation id does not reset the parent thread's streak.
    const childCtx = agyCtx("gemini-4-neon", { withShape: true, agentId: "9".repeat(16) });
    expect(field(promptCacheOutcomeLine(agyTurn("gemini-4-neon", 60_000, 0, 6.75), childCtx), "break_streak")).toBe("0");
    expect(field(promptCacheOutcomeLine(agyTurn("gemini-4-neon", 65_000, 60_000, 6.8), childCtx), "break_streak")).toBe("0");

    // A third consecutive parent miss still reaches streak 3 and records the dashboard break.
    const missAfterReturn3 = promptCacheOutcomeLine(agyTurn("gemini-4-hydrogen", 430_000, 42_000, 6.9), agyCtx("gemini-4-hydrogen", { withShape: true }));
    expect(field(missAfterReturn3, "break_streak")).toBe("3");
    expect(promptCacheBreakSnapshot(T0 + 7 * MINUTE).breaks).toHaveLength(1);

    // A non-break parent turn without an extracted shape (`agentId` absent) shares the parent thread key and resets the streak.
    const unshapedFill = promptCacheOutcomeLine(agyTurn("gemini-4-helium", 432_000, 0, 7.1), agyCtx("gemini-4-helium"));
    expect(outcome(unshapedFill)).toBe("fill/no_observed_predecessor");
    expect(field(unshapedFill, "break_streak")).toBe("0");
    const missAfterUnshapedReset = promptCacheOutcomeLine(agyTurn("gemini-4-hydrogen", 435_000, 42_000, 7.2), agyCtx("gemini-4-hydrogen", { withShape: true }));
    expect(field(missAfterUnshapedReset, "break_streak")).toBe("1");
  });
});

describe("Codex pool routing account_move_cause attribution", () => {
  let home = "";
  let prevHome: string | undefined;
  const poolConfig: OcxConfig = {
    port: 0,
    defaultProvider: "openai",
    upstreamFailoverThreshold: 1,
    codexAccounts: [
      { id: "acct-a", email: "a@example.com", logLabel: "pa11111", isMain: false },
      { id: "acct-b", email: "b@example.com", logLabel: "pb22222", isMain: false },
    ],
    providers: { openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "pool", baseUrl: "https://chatgpt.com/backend-api/codex" } },
  };

  const saveCred = (id: string) => saveCodexAccountCredential(id, {
    accessToken: `access-${id}`, refreshToken: `refresh-${id}`, expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: `org-${id}`,
  });

  beforeEach(() => {
    stopNativePromptCacheObservations();
    clearPoolSeatReleases();
    resetPromptCacheBreaks();
    prevHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-cache-move-cause-"));
    process.env.OPENCODEX_HOME = home;
    clearThreadAccountMap();
    clearCodexUpstreamHealth();
    clearPoolRotationState();
    clearAccountQuota();
    clearAccountNeedsReauth("acct-a");
    clearAccountNeedsReauth("acct-b");
    saveCred("acct-a");
    saveCred("acct-b");
  });

  afterEach(() => {
    clearThreadAccountMap();
    clearCodexUpstreamHealth();
    clearPoolRotationState();
    clearAccountQuota();
    clearAccountNeedsReauth("acct-a");
    clearAccountNeedsReauth("acct-b");
    if (prevHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = prevHome;
    removeTreeWithRetry(home);
  });

  test.each(["observed", "pre-cleared", "no replacement yet"])("a cold main rebind preserves only observed eligibility evidence (%s)", path => {
    const config: OcxConfig = { ...poolConfig, codexPool: { poolOnly: true } };
    bindThreadAffinity("main-rebind", MAIN_CODEX_ACCOUNT_ID, T0);
    const previous = promptCacheOutcomeLine(turn({ provider: "openai", prompt: 60_000, cached: 59_000 }), {
      ...context(shape("tools"), "main"), provider: "openai",
    });
    if (path === "pre-cleared") clearThreadAccountMapForAccount(MAIN_CODEX_ACCOUNT_ID);
    if (path === "no replacement yet") {
      const none = resolveCodexAccountForThreadDetailed("main-rebind", { ...config, codexAccounts: [] }, T0 + 1);
      expect(none).toMatchObject({ status: "none", affinity: { move: "cleared", reason: "unusable" } });
    }

    const next = resolveCodexAccountForThreadDetailed("main-rebind", config, T0 + MINUTE);
    if (next.status !== "selected") throw new Error(`Expected a pooled continuation, got ${next.status}`);
    expect(next.accountId).toBe("acct-a");
    const movedCtx: RequestLogContext = { ...context(shape("tools"), "pa11111"), provider: "openai-pa11111" };
    noteCodexSelectionAffinity(movedCtx, { accountId: next.accountId, affinityDecision: next.affinity }, config);
    const moved = promptCacheOutcomeLine(turn({ provider: "openai-pa11111", startMinute: 1, prompt: 61_000, cached: 0 }), movedCtx);
    expect(field(previous, "account")).toBe("main");
    expect(field(moved, "account")).toBe("pa11111");
    expect(field(moved, "key_hash")).toBe(field(previous, "key_hash"));
    expect(field(moved, "account_move_class")).toBe("credential");
    expect(field(moved, "account_move_cause")).toBe("unknown");
    expect(outcome(moved)).toBe("moved/unknown");
    expect(field(moved, "affinity_unusable_reason")).toBe(path === "pre-cleared" ? undefined : "pool_only");
  });

  test("Codex 429 release logs pool_usage_limit while 401 reauth keeps credential_changed", () => {
    const first = resolveCodexAccountForThreadDetailed("thread-q", poolConfig, T0);
    expect(first).toMatchObject({ status: "selected", accountId: "acct-a" });
    promptCacheOutcomeLine(turn({
      provider: "openai-pa11111", startMinute: 0, prompt: 60_000, cached: 0, conversationId: "conv-q",
    }), { ...context(shape("a"), "pa11111") });

    recordCodexUpstreamOutcome(poolConfig, "acct-a", 429, { threadId: "thread-q", now: T0 + 10_000 });
    const quotaMoved = promptCacheOutcomeLine(turn({
      provider: "openai-pb22222", startMinute: 1, prompt: 61_000, cached: 0, conversationId: "conv-q",
    }), { ...context(shape("a"), "pb22222") });
    expect(field(quotaMoved, "account_move_cause")).toBe("pool_usage_limit");

    // 401 reauth must never be misclassified as pool_usage_limit.
    promptCacheOutcomeLine(turn({
      provider: "openai-pb22222", startMinute: 2, prompt: 60_000, cached: 0, conversationId: "conv-r",
    }), { ...context(shape("a"), "pb22222") });
    recordCodexUpstreamOutcome(poolConfig, "acct-b", 401, { threadId: "thread-r", now: T0 + 130_000 });
    const reauthMoved = promptCacheOutcomeLine(turn({
      provider: "openai-pa11111", startMinute: 3, prompt: 61_000, cached: 0, conversationId: "conv-r",
    }), { ...context(shape("a"), "pa11111") });
    expect(field(reauthMoved, "account_move_cause")).toBe("credential_changed");
  });

  test("401 reauth, pause, and deletion forward explicit affinity release causes", () => {
    bindThreadAffinity("thread-reauth-detail", "acct-a", T0);
    recordCodexUpstreamOutcome(poolConfig, "acct-a", 401, { threadId: "thread-reauth-detail", now: T0 + 1_000 });
    const afterReauth = resolveCodexAccountForThreadDetailed("thread-reauth-detail", poolConfig, T0 + 2_000);
    expect(afterReauth).toMatchObject({
      status: "selected",
      accountId: "acct-b",
      affinity: { move: "rebound", reason: "unusable", unusableReason: "needs_reauth" },
    });

    bindThreadAffinity("thread-paused-detail", "acct-b", T0 + 3_000);
    clearThreadAccountMapForAccount("acct-b", "paused");
    const afterPause = resolveCodexAccountForThreadDetailed("thread-paused-detail", { ...poolConfig, pausedCodexAccountIds: ["acct-b"] }, T0 + 4_000);
    expect(afterPause).toMatchObject({
      status: "none",
      affinity: { move: "cleared", reason: "paused" },
    });

    bindThreadAffinity("thread-deleted-detail", "acct-b", T0 + 5_000);
    clearThreadAccountMapForAccount("acct-b", "unusable", "deleted");
    const afterDelete = resolveCodexAccountForThreadDetailed("thread-deleted-detail", { ...poolConfig, codexAccounts: poolConfig.codexAccounts?.filter(a => a.id !== "acct-b") }, T0 + 6_000);
    expect(afterDelete).toMatchObject({
      status: "none",
      affinity: { move: "cleared", reason: "unusable", unusableReason: "deleted" },
    });
  });

  test("transient hold detour, return home, transient_hold_expired, and single-502 retry report pool_transient_detour", () => {
    // 1) Transient hold outbound detour -> return home.
    const bind = resolveCodexAccountForThreadDetailed("thread-t", poolConfig, T0);
    expect(bind.status).toBe("selected");
    const homeId = bind.status === "selected" ? bind.accountId : "";
    const altId = homeId === "acct-a" ? "acct-b" : "acct-a";
    const labelOf = (id: string) => id === "acct-a" ? "pa11111" : "pb22222";
    const providerOf = (id: string) => `openai-${labelOf(id)}`;
    promptCacheOutcomeLine(turn({
      provider: providerOf(homeId), startMinute: 0, prompt: 80_000, cached: 0, conversationId: "conv-t",
    }), { ...context(shape("a"), labelOf(homeId)) });

    recordCodexUpstreamOutcome(poolConfig, homeId, 502, { threadId: "thread-t", now: T0 + 1_000 });
    const detour = resolveCodexAccountForThreadDetailed("thread-t", poolConfig, T0 + 2_000);
    expect(detour).toMatchObject({ status: "selected", accountId: altId, affinity: { move: "detour", reason: "transient" } });
    const detourCtx: RequestLogContext = { ...context(shape("a"), labelOf(altId)) };
    if (detour.status === "selected") noteCodexSelectionAffinity(detourCtx, { kind: "pool", accountId: detour.accountId, affinityDecision: detour.affinity } as never, poolConfig);
    const detourLine = promptCacheOutcomeLine(turn({
      provider: providerOf(altId), startMinute: 1, prompt: 81_000, cached: 0, conversationId: "conv-t",
    }), detourCtx);
    expect(field(detourLine, "account_move_cause")).toBe("pool_transient_detour");

    // Home account recovers within hold window and thread returns home with provenance.
    recordCodexUpstreamOutcome(poolConfig, homeId, 200, { threadId: "thread-t", now: T0 + 10_000 });
    const backHome = resolveCodexAccountForThreadDetailed("thread-t", poolConfig, T0 + 15_000);
    expect(backHome).toMatchObject({ status: "selected", accountId: homeId, affinity: { move: "reused", reason: "healthy", returnedFromDetourAccountId: altId } });
    const backCtx: RequestLogContext = { ...context(shape("a"), labelOf(homeId)) };
    if (backHome.status === "selected") noteCodexSelectionAffinity(backCtx, { kind: "pool", accountId: backHome.accountId, affinityDecision: backHome.affinity } as never, poolConfig);
    const backLine = promptCacheOutcomeLine(turn({
      provider: providerOf(homeId), startMinute: 2, prompt: 82_000, cached: 80_000, conversationId: "conv-t",
    }), backCtx);
    expect(field(backLine, "account_move_cause")).toBe("pool_transient_detour");

    // 2) Single-502 same-request retry + return home without holding.
    clearThreadAccountMap();
    clearCodexUpstreamHealth();
    const bind2 = resolveCodexAccountForThreadDetailed("thread-s", poolConfig, T0);
    expect(bind2.status).toBe("selected");
    const home2 = bind2.status === "selected" ? bind2.accountId : "";
    const alt2 = home2 === "acct-a" ? "acct-b" : "acct-a";
    promptCacheOutcomeLine(turn({
      provider: providerOf(home2), startMinute: 0, prompt: 80_000, cached: 0, conversationId: "conv-s",
    }), { ...context(shape("a"), labelOf(home2)) });
    const retryCtx: RequestLogContext = { ...context(shape("a"), labelOf(alt2)) };
    noteAffinityMove(retryCtx, "detour", "transient");
    noteThreadTransientDetour("thread-s", home2, alt2);
    const retryLine = promptCacheOutcomeLine(turn({
      provider: providerOf(alt2), startMinute: 1, prompt: 81_000, cached: 0, conversationId: "conv-s",
    }), retryCtx);
    expect(field(retryLine, "account_move_cause")).toBe("pool_transient_detour");

    const singleReturn = resolveCodexAccountForThreadDetailed("thread-s", poolConfig, T0 + 5_000);
    expect(singleReturn).toMatchObject({ status: "selected", accountId: home2, affinity: { move: "reused", reason: "healthy", returnedFromDetourAccountId: alt2 } });
    const singleReturnCtx: RequestLogContext = { ...context(shape("a"), labelOf(home2)) };
    if (singleReturn.status === "selected") noteCodexSelectionAffinity(singleReturnCtx, { kind: "pool", accountId: singleReturn.accountId, affinityDecision: singleReturn.affinity } as never, poolConfig);
    const singleReturnLine = promptCacheOutcomeLine(turn({
      provider: providerOf(home2), startMinute: 2, prompt: 82_000, cached: 80_000, conversationId: "conv-s",
    }), singleReturnCtx);
    expect(field(singleReturnLine, "account_move_cause")).toBe("pool_transient_detour");

    // 3) transient_hold_expired promotion also reports pool_transient_detour.
    const expiredCtx: RequestLogContext = { ...context(shape("a"), labelOf(alt2)), affinity: "rebound", affinityReason: "transient_hold_expired" };
    const expiredLine = promptCacheOutcomeLine(turn({
      provider: providerOf(alt2), startMinute: 3, prompt: 83_000, cached: 0, conversationId: "conv-s",
    }), expiredCtx);
    expect(field(expiredLine, "account_move_cause")).toBe("pool_transient_detour");

    // 4) Unrelated account switch still reports credential_changed.
    const unrelatedLine = promptCacheOutcomeLine(turn({
      provider: providerOf(home2), startMinute: 4, prompt: 84_000, cached: 0, conversationId: "conv-s",
    }), { ...context(shape("a"), labelOf(home2)), affinity: "rebound", affinityReason: "quota_headroom" });
    expect(field(unrelatedLine, "account_move_cause")).toBe("credential_changed");
  });

  test("preserves detour return provenance across failed return attempts and records non-probe Reserve 429 releases", () => {
    const bind = resolveCodexAccountForThreadDetailed("thread-retry-home", poolConfig, T0);
    expect(bind.status).toBe("selected");
    const homeId = bind.status === "selected" ? bind.accountId : "";
    const altId = homeId === "acct-a" ? "acct-b" : "acct-a";
    noteThreadTransientDetour("thread-retry-home", homeId, altId);

    // First selection back home aborts locally before outcome: provenance must survive for the next attempt.
    const abortedReturn = resolveCodexAccountForThreadDetailed("thread-retry-home", poolConfig, T0 + 2_000);
    expect(abortedReturn).toMatchObject({ status: "selected", accountId: homeId, affinity: { returnedFromDetourAccountId: altId } });
    const retriedReturn = resolveCodexAccountForThreadDetailed("thread-retry-home", poolConfig, T0 + 3_000);
    expect(retriedReturn).toMatchObject({ status: "selected", accountId: homeId, affinity: { returnedFromDetourAccountId: altId } });

    // Once home records a successful completion, return provenance is consumed.
    recordCodexUpstreamOutcome(poolConfig, homeId, 200, { threadId: "thread-retry-home", now: T0 + 4_000 });
    const steadyHome = resolveCodexAccountForThreadDetailed("thread-retry-home", poolConfig, T0 + 5_000);
    expect(steadyHome).toMatchObject({ status: "selected", accountId: homeId });
    if (steadyHome.status === "selected") expect(steadyHome.affinity?.returnedFromDetourAccountId).toBeUndefined();

    // Reserve non-probe 429 (ownsLease false) still records quota seat release for cross-thread moves.
    const resBind = resolveCodexAccountForThreadDetailed("thread-res-a", poolConfig, T0, "reserve", { poolCapacity: "reserve" });
    expect(resBind.status).toBe("selected");
    const firstRes = resBind.status === "selected" ? resBind.accountId : "";
    const otherRes = firstRes === "acct-a" ? "acct-b" : "acct-a";
    const firstLabel = firstRes === "acct-a" ? "pa11111" : "pb22222";
    const otherLabel = otherRes === "acct-a" ? "pa11111" : "pb22222";
    promptCacheOutcomeLine(turn({
      provider: `openai-${firstLabel}`, startMinute: 0, prompt: 70_000, cached: 0, conversationId: "conv-res",
    }), { ...context(shape("a"), firstLabel) });

    recordCodexUpstreamOutcome(poolConfig, firstRes, 429, {
      threadId: "thread-res-other",
      now: T0 + 20_000,
      poolReserve: true,
    });
    const resMoved = promptCacheOutcomeLine(turn({
      provider: `openai-${otherLabel}`, startMinute: 1, prompt: 71_000, cached: 0, conversationId: "conv-res",
    }), { ...context(shape("a"), otherLabel) });
    expect(field(resMoved, "account_move_cause")).toBe("pool_usage_limit");
  });

  test("Anthropic poolMove without accountLogLabel attributes pool_usage_limit across provider tags", () => {
    const anthropicTurn = (provider: string, startMinute: number) => turn({
      provider, requestedModel: "claude-sonnet-4-5", servedModel: "claude-sonnet-4-5",
      prompt: 80_000, cached: 0, startMinute, conversationId: "anthropic-pool-move",
    });
    promptCacheOutcomeLine(anthropicTurn("anthropic-pa11111", 0), {
      model: "claude-sonnet-4-5", provider: "anthropic-pa11111", anthropicInstance: "anthropic",
      claudeRequestShape: shape("tools-a"),
    });
    const moved = promptCacheOutcomeLine(anthropicTurn("anthropic-pb22222", 1), {
      model: "claude-sonnet-4-5", provider: "anthropic-pb22222", anthropicInstance: "anthropic",
      claudeRequestShape: shape("tools-a"),
      poolMove: { from: "anthropic-pa11111", to: "anthropic-pb22222", cause: "pool_usage_limit" },
    });
    expect(field(moved, "account_move_cause")).toBe("pool_usage_limit");

    // A prior sibling release on the old seat (e.g. model-family 7d_oi or idle rebalance) must NOT override
    // an explicit 529 transient detour or an unusable 403/401 refusal.
    promptCacheOutcomeLine(anthropicTurn("anthropic-pa11111", 2), {
      model: "claude-sonnet-4-5", provider: "anthropic-pa11111", anthropicInstance: "anthropic",
      claudeRequestShape: shape("tools-b"),
    });
    recordPoolSeatRelease("anthropic-pa11111", T0 + 2 * MINUTE + 10_000);
    const explicitDetour = promptCacheOutcomeLine(anthropicTurn("anthropic-pb22222", 3), {
      model: "claude-sonnet-4-5", provider: "anthropic-pb22222", anthropicInstance: "anthropic",
      claudeRequestShape: shape("tools-b"),
      affinity: "detour",
      affinityReason: "transient",
      poolMove: { from: "anthropic-pa11111", to: "anthropic-pb22222", cause: "pool_transient_detour" },
    });
    expect(field(explicitDetour, "account_move_cause")).toBe("pool_transient_detour");

    promptCacheOutcomeLine(anthropicTurn("anthropic-pa11111", 4), {
      model: "claude-sonnet-4-5", provider: "anthropic-pa11111", anthropicInstance: "anthropic",
      claudeRequestShape: shape("tools-c"),
    });
    recordPoolSeatRelease("anthropic-pa11111", T0 + 4 * MINUTE + 10_000);
    const explicitUnusable = promptCacheOutcomeLine(anthropicTurn("anthropic-pb22222", 5), {
      model: "claude-sonnet-4-5", provider: "anthropic-pb22222", anthropicInstance: "anthropic",
      claudeRequestShape: shape("tools-c"),
      affinity: "rebound",
      affinityReason: "unusable",
    });
    expect(field(explicitUnusable, "account_move_cause")).toBe("credential_changed");

    // A bystander seat release on the detour account (>= moveSince) must NOT override /agy or Codex transient detour return-home.
    promptCacheOutcomeLine(turn({
      provider: "google-antigravity", requestedModel: "streamGenerateContent", servedModel: "gemini-3.8-flash",
      prompt: 80_000, cached: 0, startMinute: 6, conversationId: "agy-bystander-return",
    }), {
      model: "streamGenerateContent", provider: "google-antigravity", accountLogLabel: "o222222",
      cacheHistoryModel: "gemini-3.8-flash", claudeRequestShape: shape("tools-d"),
    });
    recordPoolSeatRelease("o222222", T0 + 6 * MINUTE + 10_000);
    const agyDetourReturn = promptCacheOutcomeLine(turn({
      provider: "google-antigravity", requestedModel: "streamGenerateContent", servedModel: "gemini-3.8-flash",
      prompt: 80_000, cached: 0, startMinute: 7, conversationId: "agy-bystander-return",
    }), {
      model: "streamGenerateContent", provider: "google-antigravity", accountLogLabel: "o111111",
      cacheHistoryModel: "gemini-3.8-flash", claudeRequestShape: shape("tools-d"),
      affinity: "reused", affinityReason: "healthy", returnedFromTransientDetourAccount: "o222222",
    });
    expect(field(agyDetourReturn, "account_move_cause")).toBe("pool_transient_detour");

    promptCacheOutcomeLine(turn({
      provider: "openai-pa11111", requestedModel: "gpt-5.4", servedModel: "gpt-5.4",
      prompt: 80_000, cached: 0, startMinute: 8, conversationId: "codex-bystander-return",
    }), {
      model: "gpt-5.4", provider: "openai-pa11111", cacheHistoryModel: "gpt-5.4", claudeRequestShape: shape("tools-e"),
    });
    recordPoolSeatRelease("openai-pa11111", T0 + 8 * MINUTE + 10_000);
    const codexDetourReturn = promptCacheOutcomeLine(turn({
      provider: "openai-pb22222", requestedModel: "gpt-5.4", servedModel: "gpt-5.4",
      prompt: 80_000, cached: 0, startMinute: 9, conversationId: "codex-bystander-return",
    }), {
      model: "gpt-5.4", provider: "openai-pb22222", cacheHistoryModel: "gpt-5.4", claudeRequestShape: shape("tools-e"),
      affinity: "rebound", affinityReason: "transient_hold_expired",
    });
    expect(field(codexDetourReturn, "account_move_cause")).toBe("pool_transient_detour");
  });

  test("observeCacheBeforeJudge preserves no_observed_cache_read before held cache and reports real break_cause afterward", () => {
    resetPromptCacheBreaks();
    const agyTurn = (prompt: number, cached: number, startMinute: number) => turn({
      provider: "google-antigravity", requestedModel: "streamGenerateContent", servedModel: "gemini-4-hydrogen",
      prompt, cached, conversationId: "agy-shaped", startMinute,
    });
    const ctx = (tools: string) => ({
      model: "streamGenerateContent", provider: "google-antigravity", accountLogLabel: "o123456",
      cacheHistoryModel: "gemini-4-hydrogen", claudeRequestShape: shape(tools), observeCacheBeforeJudge: true as const,
    });

    expect(outcome(promptCacheOutcomeLine(agyTurn(200_000, 0, 0), ctx("tools-1")))).toBe("fill/no_observed_predecessor");
    const coldBeforeHold = promptCacheOutcomeLine(agyTurn(201_000, 0, 1), ctx("tools-1"));
    expect(outcome(coldBeforeHold)).toBe("unknown/no_observed_cache_read");
    expect(coldBeforeHold).not.toContain("lost_cached_tokens=");

    expect(outcome(promptCacheOutcomeLine(agyTurn(202_000, 200_000, 2), ctx("tools-1")))).toBe("reuse/token_continuity");
    const missAfterHold = promptCacheOutcomeLine(agyTurn(203_000, 0, 3), ctx("tools-2"));
    expect(outcome(missAfterHold)).toBe("reuse/token_continuity");
    expect(field(missAfterHold, "break_cause")).toBe("tools_changed");
  });

  test("emits evicted_cached_tokens on account move and ttl expiry without populating lost_cached_tokens", () => {
    promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 180_000, conversationId: "evict-move" }), context());
    const moved = promptCacheOutcomeLine(
      turn({ prompt: 205_000, cached: 0, conversationId: "evict-move", provider: "openai-pdef456", startMinute: 1 }),
      context(undefined, "pdef456"),
    );
    expect(outcome(moved)).toBe("moved/credential_changed");
    expect(moved).not.toContain("lost_cached_tokens=");
    expect(field(moved, "evicted_cached_tokens")).toBe("199936");

    promptCacheOutcomeLine(turn({ prompt: 150_000, cached: 140_000, conversationId: "evict-ttl" }), context());
    const expired = promptCacheOutcomeLine(
      turn({ prompt: 151_000, cached: 14_272, conversationId: "evict-ttl", startMinute: 35 }),
      context(),
    );
    expect(outcome(expired)).toBe("expired/ttl_elapsed");
    expect(expired).not.toContain("lost_cached_tokens=");
    // 150_000 rounded to 128-token step = 149888; minus 14272 partial read = 135616 evicted.
    expect(field(expired, "evicted_cached_tokens")).toBe("135616");
  });

  test("continuity snapshot persists across observer restarts and drops stale entries past 2 hours", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-continuity-persist-"));
    const file = join(dir, "prompt-cache-continuity.json");
    const realNow = Date.now;
    Date.now = () => T0 + 10 * MINUTE;
    try {
      setContinuityPersistencePathForTests(file);
      stopNativePromptCacheObservations();

      promptCacheOutcomeLine(turn({ prompt: 180_000, cached: 170_000, conversationId: "persist-conv", tookMinutes: 0 }), context());
      // Simulated restart: flushes snapshot on close and clears in-memory observer.
      stopNativePromptCacheObservations();

      const nextTurn = promptCacheOutcomeLine(
        turn({ prompt: 182_000, cached: 180_000, conversationId: "persist-conv", startMinute: 2, tookMinutes: 0 }),
        context(),
      );
      expect(outcome(nextTurn)).toBe("reuse/token_continuity");
      expect(field(nextTurn, "expected_cached_tokens")).toBe("179968");

      // Pool seat releases persist beside continuity snapshots so post-restart moves stay attributed.
      promptCacheOutcomeLine(
        turn({ provider: "anthropic-paa9866", requestedModel: "claude-opus-5-5", servedModel: "claude-opus-5-5", prompt: 60_000, cached: 0, conversationId: "persist-release", startMinute: 0, tookMinutes: 0 }),
        { model: "claude-opus-5-5", provider: "anthropic-paa9866", claudeRequestShape: shape("rel") },
      );
      recordPoolSeatRelease("anthropic-paa9866", T0 + 1 * MINUTE);
      stopNativePromptCacheObservations();
      clearPoolSeatReleases();
      const postRestartMoved = promptCacheOutcomeLine(
        turn({ provider: "anthropic-p3293af", requestedModel: "claude-opus-5-5", servedModel: "claude-opus-5-5", prompt: 62_000, cached: 0, conversationId: "persist-release", startMinute: 10, tookMinutes: 0 }),
        { model: "claude-opus-5-5", provider: "anthropic-p3293af", claudeRequestShape: shape("rel") },
      );
      expect(outcome(postRestartMoved)).toBe("expired/ttl_elapsed");
      expect(field(postRestartMoved, "account_move_cause")).toBe("pool_usage_limit");
      expect(field(postRestartMoved, "account_move_class")).toBe("pool");

      const continuity = new PromptCacheContinuity();
      const snapshot = [
        {
          key: "stale\0gpt\0",
          previous: { provider: "openai", account: "p1", promptTokens: 50_000, warmTokens: 50_000, hasHeldCache: true, startedAt: T0, finishedAt: T0 },
        },
        {
          key: "fresh\0gpt\0",
          previous: { provider: "openai", account: "p1", promptTokens: 50_000, warmTokens: 50_000, hasHeldCache: true, startedAt: T0 + 120 * MINUTE, finishedAt: T0 + 120 * MINUTE },
        },
      ];
      expect(continuity.importSnapshot(snapshot, T0 + 121 * MINUTE)).toBe(1);

      const bounded = new PromptCacheContinuity();
      for (let i = 0; i < 12; i += 1) {
        bounded.observe({
          provider: "openai", account: "p1", model: "gpt-6", conversation: `conv-${i}`,
          startedAt: T0 + i, finishedAt: T0 + i, promptTokens: 100, cachedTokens: 0, cacheWriteTokens: 0,
        });
      }
      const capped = bounded.exportSnapshot(T0 + 20, 100, 700);
      expect(capped.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(JSON.stringify(capped))).toBeLessThanOrEqual(700);
      expect(capped.at(-1)?.key).toContain("conv-11");
    } finally {
      setContinuityPersistencePathForTests(undefined);
      stopNativePromptCacheObservations();
      Date.now = realNow;
      removeTreeWithRetry(dir);
    }
  });

  test("relay credentials never prove same serving account while verified accounts keep move and alert attribution (infra#2759)", () => {
    resetPromptCacheBreaks();
    // (a) Different verified serving accounts are never treated as the same account.
    const continuity = new PromptCacheContinuity();
    expect(continuity.observe({
      provider: "codex-lb", account: "acct-a", model: "gpt-6.3-astra", conversation: "conv-diff",
      startedAt: T0, finishedAt: T0 + 100, promptTokens: 200_000, cachedTokens: 0, cacheWriteTokens: 0,
      shape: shape("tools-1"),
    })).toEqual({ reuse_expectation: "fill", reuse_reason: "no_observed_predecessor" });
    expect(continuity.observe({
      provider: "codex-lb", account: "acct-b", model: "gpt-6.3-astra", conversation: "conv-diff",
      startedAt: T0 + MINUTE, finishedAt: T0 + MINUTE + 100, promptTokens: 201_000, cachedTokens: 0, cacheWriteTokens: 0,
      shape: shape("tools-1"),
    })).toMatchObject({
      reuse_expectation: "moved",
      reuse_reason: "credential_changed",
      account_move_from: "acct-a",
      evicted_cached_tokens: 199_936,
    });

    // (b) Absent serving-account evidence (stable relay key or absent label on pooling relay) reports unknown
    // and preserves token counts and cache eligibility without incrementing break_streak.
    const relayKey = `k${"c".repeat(32)}`;
    const relayCtx = (accountLogLabel?: string): RequestLogContext => ({
      model: "ocx-claude-combo--gpt-6.3-astra",
      provider: "codex-lb",
      upstreamSeatPoolProvider: "codex-lb",
      claudeRequestShape: shape("tools-relay"),
      ...(accountLogLabel !== undefined ? { accountLogLabel } : {}),
    });
    const relayTurn = (prompt: number, cached: number, startMinute: number, conversationId: string) => turn({
      provider: "codex-lb",
      requestedModel: "ocx-claude-combo--gpt-6.3-astra",
      servedModel: "gpt-6.3-astra",
      prompt,
      cached,
      startMinute,
      conversationId,
      usage: { inputTokens: prompt, outputTokens: 40, cachedInputTokens: cached, cacheCreationInputTokens: 256 },
    });
    const relayFirst = promptCacheOutcomeLine(relayTurn(200_000, 0, 0, "relay-key"), relayCtx(relayKey));
    expect(outcome(relayFirst)).toBe("fill/no_observed_predecessor");
    const relaySecond = promptCacheOutcomeLine(relayTurn(201_000, 128, 1, "relay-key"), relayCtx(relayKey));
    expect(outcome(relaySecond)).toBe("unknown/serving_account_unknown");
    expect(field(relaySecond, "telemetry")).toBe("reported");
    expect(field(relaySecond, "cache_eligible")).toBe("true");
    expect(field(relaySecond, "prompt_tokens")).toBe("201000");
    expect(field(relaySecond, "cached_tokens")).toBe("128");
    expect(field(relaySecond, "cache_write_tokens")).toBe("256");
    expect(relaySecond).not.toContain("lost_cached_tokens=");
    expect(relaySecond).not.toContain("account_move_from=");
    expect(relaySecond).not.toContain("break_streak=1");

    // Provider fallback without accountLogLabel is also marked unknown rather than reusing "codex-lb".
    promptCacheOutcomeLine(relayTurn(200_000, 0, 0, "relay-no-label"), relayCtx(undefined));
    const relayNoLabel = promptCacheOutcomeLine(relayTurn(201_000, 0, 1, "relay-no-label"), relayCtx(undefined));
    expect(outcome(relayNoLabel)).toBe("unknown/serving_account_unknown");
    expect(relayNoLabel).not.toContain("lost_cached_tokens=");

    // Snapshot round-trip keeps entries with unknown account.
    const unknownSnap = new PromptCacheContinuity();
    unknownSnap.observe({
      provider: "codex-lb", account: undefined, model: "gpt-6.3-astra", conversation: "conv-snap",
      startedAt: T0, finishedAt: T0, promptTokens: 100_000, cachedTokens: 0, cacheWriteTokens: 0,
    });
    const restored = new PromptCacheContinuity();
    expect(restored.importSnapshot(unknownSnap.exportSnapshot(T0 + MINUTE), T0 + MINUTE)).toBe(1);
    expect(restored.observe({
      provider: "codex-lb", account: undefined, model: "gpt-6.3-astra", conversation: "conv-snap",
      startedAt: T0 + 2 * MINUTE, finishedAt: T0 + 2 * MINUTE, promptTokens: 101_000, cachedTokens: 0, cacheWriteTokens: 0,
    })).toEqual({ reuse_expectation: "unknown", reuse_reason: "serving_account_unknown" });

    // (b2) Custom relay configured via modelCapabilities.upstreamSeatPool marks upstreamSeatPoolProvider even
    // when noteProviderAttemptSend omits resolved.model (falling back to logCtx.model), and clears it on a non-relay send.
    const capRelay: OcxProviderConfig = {
      adapter: "openai-responses",
      baseUrl: "https://relay.example.test/v1",
      modelCapabilities: { "gpt-6.3-astra": { upstreamSeatPool: true } },
    };
    const plainProvider: OcxProviderConfig = {
      adapter: "openai-responses",
      baseUrl: "https://plain.example.test/v1",
    };
    const sendCtx: RequestLogContext = { model: "myrelay/gpt-6.3-astra", provider: "myrelay" };
    noteProviderAttemptSend(sendCtx, "myrelay", capRelay, 128);
    expect(sendCtx.upstreamSeatPoolProvider).toBe("myrelay");
    expect(sendCtx.sentProvider).toBe("myrelay");
    noteProviderAttemptSend(sendCtx, "plain", plainProvider, 128);
    expect(sendCtx.upstreamSeatPoolProvider).toBeUndefined();
    expect(sendCtx.sentProvider).toBe("plain");

    // (c) Actual cache misses on a verified same account still reach existing alerts with unchanged token counts.
    promptCacheOutcomeLine(turn({ prompt: 200_000, cached: 0, startMinute: 0, conversationId: "verified-same" }), context(shape("s-1"), "pabc123"));
    const m1 = promptCacheOutcomeLine(turn({ prompt: 201_000, cached: 0, startMinute: 1, conversationId: "verified-same" }), context(shape("s-2"), "pabc123"));
    const m2 = promptCacheOutcomeLine(turn({ prompt: 202_000, cached: 0, startMinute: 2, conversationId: "verified-same" }), context(shape("s-3"), "pabc123"));
    const m3 = promptCacheOutcomeLine(turn({ prompt: 203_000, cached: 0, startMinute: 3, conversationId: "verified-same" }), context(shape("s-4"), "pabc123"));
    expect(outcome(m1)).toBe("reuse/token_continuity");
    expect(field(m1, "expected_cached_tokens")).toBe("199936");
    expect(field(m1, "lost_cached_tokens")).toBe("199936");
    expect(field(m2, "break_streak")).toBe("2");
    expect(field(m3, "break_streak")).toBe("3");
    expect(promptCacheBreakSnapshot(T0 + 4 * MINUTE).breaks).toHaveLength(1);
    expect(promptCacheBreakSnapshot(T0 + 4 * MINUTE).breaks[0]?.lostTokens).toBe(201_984);
  });
});
