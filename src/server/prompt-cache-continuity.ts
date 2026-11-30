import type { ClaudeRequestShape } from "./claude-request-shape";
import type { ReuseClassification } from "./prompt-cache-reuse";

/**
 * A reuse estimate for turns the prefix ledger leaves `unknown`: every route that is not a
 * first-party Anthropic send (the ChatGPT pool, codex-lb, Kimi), and Anthropic turns whose prefix
 * the ledger could not anchor. It compares a turn's cache reads with the whole prompt of the
 * conversation's previous turn, which the provider had just cached.
 *
 * Until this existed those turns carried no expected or lost tokens, so the lost-reuse and
 * hit-rate alerts never evaluated an OpenAI request. On 2026-11-30 the two OpenAI routes logged
 * 16,540 turns as `unknown` in 12 hours while 62 of them re-read 22 million tokens that the turn
 * before had cached, and 463 Anthropic `prefix_changed` turns re-read 70 million.
 *
 * It is an estimate from token counts, not a prefix hash: it cannot see which bytes changed, only
 * that the provider read far less than the previous turn left cached. `break_cause` narrows that
 * with the request-shape hashes where the request arrived as Claude Messages.
 */

/** Cached-read counts on the OpenAI routes are multiples of this (every one of 13,700 turns measured). */
const CACHE_STEP_TOKENS = 128;
/**
 * A turn that reads at least this share of the previous prompt held its cache. Healthy turns read
 * 97% to 100% (12,900 of 13,700 measured); the gap is the previous turn's last partial step and
 * tail blocks the client rewrites, not a lost prefix.
 */
const HELD_SHARE = 0.9;
/** A prompt under this share of the previous one is a compaction: a new prefix, not a loss. */
const REWRITTEN_SHARE = 0.5;
/**
 * Reuse is expected only this soon after the previous turn: the shortest cache lifetime of the
 * providers covered (a 5-minute Anthropic breakpoint). OpenAI turns still read 97% after 5 to 30
 * idle minutes in 53 of 57 measured, so this under-counts loss there and never invents it.
 */
const REUSE_HORIZON_MS = 5 * 60_000;
/** Conversations remembered, oldest evicted first: about 3 MB, the ledger's own record limit. */
const MAX_CONVERSATIONS = 16_384;

export type CacheBreakCause =
  /** The client's tool list changed: tools open the cached prefix, so the whole prompt is re-read. */
  | "tools_changed"
  | "system_changed"
  | "first_message_changed"
  /** The prompt got smaller with the same opening: the client dropped or trimmed earlier content. */
  | "prompt_shrunk"
  /** Same tools, system and first message, and no smaller: the hub's translation or the provider lost it. */
  | "request_unchanged"
  /** The request did not arrive as Claude Messages, so no shape was recorded to compare. */
  | "request_unknown";

export interface ContinuityTurn {
  /** Opaque conversation key; the outcome line's `key_hash`. */
  conversation: string;
  /** What the provider scopes its cache to as far as the hub can see: the serving account, else the provider. */
  account: string;
  model: string;
  promptTokens: number;
  cachedTokens: number;
  /** When the hub received this turn; the idle gap runs from the previous turn's finish to here. */
  startedAt: number;
  finishedAt: number;
  shape?: ClaudeRequestShape;
}

export type ContinuityEstimate = Pick<ReuseClassification, "reuse_expectation" | "reuse_reason" | "expected_cached_tokens">
  & { break_cause?: CacheBreakCause };

interface PreviousTurn {
  account: string;
  promptTokens: number;
  finishedAt: number;
  tools?: string;
  system?: string;
  firstMessage?: string;
}

function breakCause(previous: PreviousTurn, turn: ContinuityTurn): CacheBreakCause {
  const shape = turn.shape;
  const comparable = shape !== undefined && previous.tools !== undefined;
  if (comparable) {
    if (previous.tools !== shape.tools) return "tools_changed";
    if (previous.system !== shape.system) return "system_changed";
    if (previous.firstMessage !== shape.firstMessage) return "first_message_changed";
  }
  if (turn.promptTokens < previous.promptTokens) return "prompt_shrunk";
  return comparable ? "request_unchanged" : "request_unknown";
}

export class PromptCacheContinuity {
  readonly #previous = new Map<string, PreviousTurn>();

  /** Record this turn as its conversation's newest and estimate what it should have read from cache. */
  observe(turn: ContinuityTurn): ContinuityEstimate {
    // A subagent that shares its parent's conversation key has its own transcript, so its own history.
    const key = `${turn.conversation}\0${turn.model}\0${turn.shape?.agentId ?? ""}`;
    const previous = this.#previous.get(key);
    // Re-inserting keeps the map in recency order, so the first key is always the oldest.
    this.#previous.delete(key);
    this.#previous.set(key, {
      account: turn.account, promptTokens: turn.promptTokens, finishedAt: turn.finishedAt,
      ...(turn.shape ? { tools: turn.shape.tools, system: turn.shape.system, firstMessage: turn.shape.firstMessage } : {}),
    });
    if (this.#previous.size > MAX_CONVERSATIONS) this.#previous.delete(this.#previous.keys().next().value!);

    if (!previous) return { reuse_expectation: "fill", reuse_reason: "no_observed_predecessor" };
    if (turn.startedAt - previous.finishedAt > REUSE_HORIZON_MS) return { reuse_expectation: "expired", reuse_reason: "ttl_elapsed" };
    if (previous.account !== turn.account) return { reuse_expectation: "moved", reuse_reason: "credential_changed" };
    if (turn.promptTokens < previous.promptTokens * REWRITTEN_SHARE) return { reuse_expectation: "fill", reuse_reason: "prefix_changed" };

    const warm = Math.floor(Math.min(previous.promptTokens, turn.promptTokens) / CACHE_STEP_TOKENS) * CACHE_STEP_TOKENS;
    if (turn.cachedTokens >= warm * HELD_SHARE) {
      // Expecting exactly what a held turn read keeps its ordinary shortfall out of the loss total.
      return { reuse_expectation: "reuse", reuse_reason: "token_continuity", expected_cached_tokens: Math.min(turn.cachedTokens, warm) };
    }
    return { reuse_expectation: "reuse", reuse_reason: "token_continuity", expected_cached_tokens: warm, break_cause: breakCause(previous, turn) };
  }
}
