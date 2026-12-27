import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { RetainedStoreSnapshot } from "../lib/app-owned-memory";
import type { ClaudeRequestShape } from "./claude-request-shape";
import type { ReuseClassification } from "./prompt-cache-reuse";

/**
 * A reuse estimate for turns the prefix ledger leaves `unknown`: every route that is not a
 * first-party Anthropic send (the ChatGPT pool, codex-lb, Kimi), and Anthropic turns whose prefix
 * the ledger could not anchor. It compares a turn's cache reads with what the conversation's
 * previous turn left cached at the provider.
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
 * A turn that reads at least this share of what was cached held its cache. Healthy turns read 97%
 * to 100% (12,900 of 13,700 measured); the gap is the previous turn's last partial step and tail
 * blocks the client rewrites, not a lost prefix.
 */
const HELD_SHARE = 0.9;
/** A prompt under this share of the previous one is a compaction: a new prefix, not a loss. */
const REWRITTEN_SHARE = 0.5;
/**
 * The ChatGPT backend, reached directly or through codex-lb, reports its cache writes in two
 * classes, `ttl_30m_tokens` and `ttl_12h_tokens`, and 53 of 57 measured turns still read 97% after
 * 5 to 30 idle minutes. Google / Antigravity keeps the 5-minute continuity horizon below because
 * its empirical hit rate drops steeply after 5 idle minutes (51% at 5-10m, 25% at 10-15m, 8% at
 * 15-30m on `gemini-4-hydrogen`), even though `AGY_CACHE_LIFETIME_MS` keeps sessions pinned to the
 * same account for 30 minutes to catch tail hits.
 */
const CHATGPT_PROVIDERS: ReadonlySet<string> = new Set(["openai", "codex-lb"]);
const CHATGPT_REUSE_HORIZON_MS = 30 * 60_000;
/** The shortest lifetime elsewhere: a 5-minute Anthropic breakpoint. A later miss is not counted. */
const DEFAULT_REUSE_HORIZON_MS = 5 * 60_000;
/** Histories remembered, oldest evicted first: about 3 MB, the ledger's own record limit. */
const MAX_HISTORIES = 16_384;
/** Maximum age of a persisted continuity turn recovered after a hub restart. */
const CONTINUITY_PERSIST_MAX_AGE_MS = 2 * 60 * 60_000;
const CONTINUITY_KEY_MAX_BYTES = 512;
const CONTINUITY_PERSIST_MAX_ENTRIES = 4_096;
/** Leave safe headroom under prompt-cache-observer's 8 MiB file read ceiling. */
const CONTINUITY_PERSIST_MAX_BYTES = 6 * 1024 * 1024;

export type CacheBreakCause =
  /** The client's tool list changed: tools open the cached prefix, so the whole prompt is re-read. */
  | "tools_changed"
  | "system_changed"
  | "first_message_changed"
  /** The prompt got smaller with the same opening: the client dropped or trimmed earlier content. */
  | "prompt_shrunk"
  /**
   * Same tools, system and first message, and no smaller. A later message may still have changed;
   * otherwise the hub's translation or the provider lost the cache.
   */
  | "opening_unchanged"
  /** The request did not arrive as Claude Messages, so no shape was recorded to compare. */
  | "opening_unknown";

export interface ContinuityTurn {
  /** Opaque conversation key; the outcome line's `key_hash`. */
  conversation: string;
  /** Provider family, the outcome line's `provider_name`. */
  provider: string;
  /** The Anthropic account-pool instance that served this turn; unset for every other provider, whatever its name. */
  anthropicInstance?: AnthropicInstanceId;
  /** Verified upstream serving account for cache scoping; undefined when only a relay credential or provider name is known. */
  account: string | undefined;
  /** Agent or subagent transcript this turn belongs to when the lane names one outside a Claude request shape. */
  harnessAgentId?: string;
  model: string;
  promptTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  /** When the hub received this turn; the idle gap runs from the previous turn's finish to here. */
  startedAt: number;
  finishedAt: number;
  shape?: ClaudeRequestShape;
  observeCacheBeforeJudge?: boolean;
}

export type ContinuityEstimate = Pick<ReuseClassification, "reuse_expectation" | "reuse_reason" | "expected_cached_tokens">
  & {
    break_cause?: CacheBreakCause;
    /** Cached tokens from the previous turn left un-reused due to pool move, provider domain move, or TTL expiry. */
    evicted_cached_tokens?: number;
    /**
     * The account the previous turn was served by, when this turn's account differs. Reported
     * whatever the verdict says, because an expired cache or a rewritten prompt still moved.
     */
    account_move_from?: string;
    /** When that previous turn started; a release after it is what moved the conversation. */
    account_move_since?: number;
  };

interface PreviousTurn {
  provider: string;
  account?: string;
  promptTokens: number;
  /** What this turn left cached at the provider. */
  warmTokens: number;
  /**
   * Whether a turn of this history, on the same provider and account, read at least HELD_SHARE of
   * what its predecessor left cached. A route that records no Claude Messages shape gives the
   * estimate no opening to compare, so only a held turn shows the provider serves this prompt.
   */
  hasHeldCache: boolean;
  startedAt: number;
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
  return comparable ? "opening_unchanged" : "opening_unknown";
}

function estimateEntryBytes(key: string, previous: PreviousTurn): number {
  return 512 + 2 * (
    key.length
    + previous.provider.length
    + (previous.account?.length ?? 0)
    + (previous.tools?.length ?? 0)
    + (previous.system?.length ?? 0)
    + (previous.firstMessage?.length ?? 0)
  );
}

export class PromptCacheContinuity {
  readonly #previous = new Map<string, PreviousTurn>();
  #bytes = 0;

  #setEntry(key: string, previous: PreviousTurn): void {
    const existing = this.#previous.get(key);
    if (existing) {
      this.#bytes -= estimateEntryBytes(key, existing);
      this.#previous.delete(key);
    }
    this.#previous.set(key, previous);
    this.#bytes += estimateEntryBytes(key, previous);
  }

  #deleteEntry(key: string): number {
    const existing = this.#previous.get(key);
    if (!existing) return 0;
    const freed = estimateEntryBytes(key, existing);
    this.#previous.delete(key);
    this.#bytes = Math.max(0, this.#bytes - freed);
    return freed;
  }

  /** Sweep up to `limit` expired continuity histories within a bounded front scan. */
  pruneExpired(now = Date.now(), limit = 64): number {
    let removed = 0;
    let scanned = 0;
    const maxScan = limit * 4;
    for (const [key, previous] of this.#previous) {
      if (removed >= limit || scanned >= maxScan) break;
      scanned += 1;
      if (now - previous.finishedAt > CONTINUITY_PERSIST_MAX_AGE_MS) {
        this.#deleteEntry(key);
        removed += 1;
      }
    }
    return removed;
  }

  memorySnapshot(): RetainedStoreSnapshot {
    const oldestAt = this.#previous.values().next().value?.finishedAt ?? null;
    return {
      count: this.#previous.size,
      bytes: this.#bytes,
      evictableBytes: this.#bytes,
      pinnedBytes: 0,
      oldestAt,
    };
  }

  evictOldest(): number {
    const oldestKey = this.#previous.keys().next().value;
    return oldestKey === undefined ? 0 : this.#deleteEntry(oldestKey);
  }

  /**
   * Record this turn as its conversation's newest and estimate what it should have read from cache.
   * Undefined when the turn overlapped the remembered one, which says nothing about either's cache.
   */
  observe(turn: ContinuityTurn): ContinuityEstimate | undefined {
    this.pruneExpired(turn.startedAt);
    // A subagent that shares its parent's conversation key has its own transcript, so its own history.
    // A lane without a Claude request shape names its subagent on the harness attribution instead.
    const key = `${turn.conversation}\0${turn.model}\0${turn.shape?.agentId ?? turn.harnessAgentId ?? ""}`;
    const previous = this.#previous.get(key);
    const sameProvider = previous?.provider === turn.provider;
    const accountKnown = previous?.account !== undefined && turn.account !== undefined;
    const sameSeat = sameProvider && accountKnown && previous.account === turn.account;
    const horizon = previous !== undefined && CHATGPT_PROVIDERS.has(previous.provider) ? CHATGPT_REUSE_HORIZON_MS : DEFAULT_REUSE_HORIZON_MS;
    const overlapped = previous !== undefined && turn.startedAt < previous.finishedAt;
    const expired = previous !== undefined && turn.startedAt - previous.finishedAt > horizon;
    const rewritten = previous !== undefined && turn.promptTokens < previous.promptTokens * REWRITTEN_SHARE;
    // Use the same eligible predecessor and held test for the verdict and for arming future losses.
    const warm = previous && sameSeat && !overlapped && !expired && !rewritten
      ? Math.floor(Math.min(previous.warmTokens, turn.promptTokens) / CACHE_STEP_TOKENS) * CACHE_STEP_TOKENS : 0;
    const held = warm > 0 && turn.cachedTokens >= warm * HELD_SHARE;
    // Turns finish out of order: one that arrived before the remembered turn must not replace it.
    if (!previous || turn.startedAt >= previous.startedAt) {
      // Re-inserting keeps the map in recency order, so the first key is always the oldest.
      this.#setEntry(key, {
        provider: turn.provider,
        ...(turn.account !== undefined ? { account: turn.account } : {}),
        promptTokens: turn.promptTokens,
        // Both Anthropic pools cache only up to the client's breakpoints and report what they wrote,
        // so a turn leaves its reads plus its writes cached. Every other provider caches the whole prompt.
        warmTokens: turn.anthropicInstance !== undefined ? turn.cachedTokens + turn.cacheWriteTokens : turn.promptTokens,
        hasHeldCache: held || (sameSeat && !rewritten && previous?.hasHeldCache === true),
        startedAt: turn.startedAt, finishedAt: turn.finishedAt,
        ...(turn.shape ? { tools: turn.shape.tools, system: turn.shape.system, firstMessage: turn.shape.firstMessage } : {}),
      });
      if (this.#previous.size > MAX_HISTORIES) {
        const oldestKey = this.#previous.keys().next().value;
        if (oldestKey !== undefined) this.#deleteEntry(oldestKey);
      }
    }
    if (overlapped) return undefined;

    if (!previous) return { reuse_expectation: "fill", reuse_reason: "no_observed_predecessor" };
    // The account change is reported beside the verdict, not only as `credential_changed`: an
    // expired cache and a rewritten prompt win the race below, and both still moved the conversation
    // onto another account. The outcome line labels the move the pool itself caused. A change of
    // provider family is not an account move; its own verdict (`cache_domain_changed`) reports it.
    const move = sameProvider && accountKnown && !sameSeat ? { account_move_from: previous.account, account_move_since: previous.startedAt } : {};
    const expectedBeforeEviction = Math.floor(Math.min(previous.warmTokens, turn.promptTokens) / CACHE_STEP_TOKENS) * CACHE_STEP_TOKENS;
    const evictedTokens = expectedBeforeEviction > 0 ? Math.max(0, expectedBeforeEviction - turn.cachedTokens) : 0;
    const evicted = evictedTokens > 0 ? { evicted_cached_tokens: evictedTokens } : {};
    if (expired) return { reuse_expectation: "expired", reuse_reason: "ttl_elapsed", ...move, ...evicted };
    if (!sameProvider) return { reuse_expectation: "moved", reuse_reason: "cache_domain_changed", ...evicted };
    if (!accountKnown) return { reuse_expectation: "unknown", reuse_reason: "serving_account_unknown" };
    if (!sameSeat) return { reuse_expectation: "moved", reuse_reason: "credential_changed", ...move, ...evicted };
    if (rewritten) return { reuse_expectation: "fill", reuse_reason: "prefix_changed" };

    // The previous turn left nothing cached (an explicit-cache turn with no breakpoint).
    if (warm === 0) return { reuse_expectation: "fill", reuse_reason: "no_observed_predecessor" };
    if (held) {
      // A held turn expects what it read, capped at what was cached, so its ordinary shortfall is never loss.
      return { reuse_expectation: "reuse", reuse_reason: "token_continuity", expected_cached_tokens: Math.min(turn.cachedTokens, warm) };
    }
    // Without a Claude Messages shape the estimate cannot hash the opening, so token continuity
    // alone does not show the provider holds this prompt. Report a loss only after a held turn
    // proved the provider serves this history's cache; a served model that never returns a cached
    // read would otherwise report its whole prompt as lost on every turn (infra#1581, 2026-12-01).
    if ((turn.shape === undefined || turn.observeCacheBeforeJudge === true) && !previous.hasHeldCache) {
      return { reuse_expectation: "unknown", reuse_reason: "no_observed_cache_read" };
    }
    return { reuse_expectation: "reuse", reuse_reason: "token_continuity", expected_cached_tokens: warm, break_cause: breakCause(previous, turn) };
  }

  /** Export the newest continuity records within age, entry, and byte budgets for restart persistence. */
  exportSnapshot(
    now = Date.now(),
    maxEntries = CONTINUITY_PERSIST_MAX_ENTRIES,
    maxBytes = CONTINUITY_PERSIST_MAX_BYTES,
  ): Array<{ readonly key: string; readonly previous: PreviousTurn }> {
    const out: Array<{ readonly key: string; readonly previous: PreviousTurn }> = [];
    let jsonBytes = 2; // "[" + "]"
    const entries = Array.from(this.#previous.entries());
    for (let i = entries.length - 1; i >= 0 && out.length < maxEntries; i -= 1) {
      const [key, previous] = entries[i]!;
      if (previous.finishedAt > now || now - previous.finishedAt > CONTINUITY_PERSIST_MAX_AGE_MS) continue;
      const item = { key, previous: { ...previous } };
      const itemBytes = Buffer.byteLength(JSON.stringify(item)) + (out.length > 0 ? 1 : 0);
      if (jsonBytes + itemBytes > maxBytes) break;
      jsonBytes += itemBytes;
      out.push(item);
    }
    return out.reverse();
  }

  /** Restore validated continuity records from disk without overwriting newer in-memory turns. */
  importSnapshot(entries: unknown, now = Date.now()): number {
    if (!Array.isArray(entries)) return 0;
    const valid: Array<{ key: string; prev: PreviousTurn }> = [];
    for (const raw of entries) {
      if (this.#previous.size + valid.length >= MAX_HISTORIES) break;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const item = raw as { key?: unknown; previous?: unknown };
      if (typeof item.key !== "string" || item.key.length === 0 || item.key.length > CONTINUITY_KEY_MAX_BYTES) continue;
      if (this.#previous.has(item.key)) continue;
      const p = item.previous as Partial<PreviousTurn> | undefined;
      if (!p || typeof p !== "object") continue;
      if (typeof p.provider !== "string" || p.provider.length === 0 || p.provider.length > 128) continue;
      if (p.account !== undefined && (typeof p.account !== "string" || p.account.length === 0 || p.account.length > 128)) continue;
      if (typeof p.promptTokens !== "number" || !Number.isSafeInteger(p.promptTokens) || p.promptTokens < 0) continue;
      if (typeof p.warmTokens !== "number" || !Number.isSafeInteger(p.warmTokens) || p.warmTokens < 0) continue;
      if (typeof p.hasHeldCache !== "boolean") continue;
      if (typeof p.startedAt !== "number" || !Number.isFinite(p.startedAt) || p.startedAt > now) continue;
      if (typeof p.finishedAt !== "number" || !Number.isFinite(p.finishedAt) || p.finishedAt > now) continue;
      if (now - p.finishedAt > CONTINUITY_PERSIST_MAX_AGE_MS) continue;
      const prev: PreviousTurn = {
        provider: p.provider,
        ...(p.account !== undefined ? { account: p.account } : {}),
        promptTokens: p.promptTokens,
        warmTokens: p.warmTokens,
        hasHeldCache: p.hasHeldCache,
        startedAt: p.startedAt,
        finishedAt: p.finishedAt,
        ...(typeof p.tools === "string" && p.tools.length <= 128 ? { tools: p.tools } : {}),
        ...(typeof p.system === "string" && p.system.length <= 128 ? { system: p.system } : {}),
        ...(typeof p.firstMessage === "string" && p.firstMessage.length <= 128 ? { firstMessage: p.firstMessage } : {}),
      };
      valid.push({ key: item.key, prev });
    }
    valid.sort((a, b) => a.prev.finishedAt - b.prev.finishedAt);
    let loaded = 0;
    for (const { key, prev } of valid) {
      if (this.#previous.size >= MAX_HISTORIES) break;
      if (this.#previous.has(key)) continue;
      this.#setEntry(key, prev);
      loaded += 1;
    }
    return loaded;
  }
}
