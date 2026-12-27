import type { OutboundPrefixResult } from "../usage/outbound-prefix";
import { createHash } from "node:crypto";
import { poolSeatReleaseAt } from "../lib/pool-seat-release";
import { poolMoveCauseForRelease } from "../codex/routing/thread-affinity";
import { isClaudeRequestShapeMarker } from "./claude-request-shape";
import { estimatePromptCacheContinuity, nativePromptCacheOutcome } from "./prompt-cache-observer";
import type { PoolMoveCause } from "./prompt-cache-reuse";
import {
  observePromptCacheBreakStreak, PROMPT_CACHE_BREAK_MIN_LOST_TOKENS, PROMPT_CACHE_BREAK_MIN_STREAK, recordPromptCacheBreak,
} from "./prompt-cache-breaks";
import type { RequestLogContext } from "./request-log";
import { ACCOUNT_LOG_LABEL_RE, KEY_ACCOUNT_LOG_LABEL_RE } from "../codex/account-label";
import { baseProviderLabel, poolAccountProviderLabel } from "../providers/label";
import { isCodexLbProvider } from "../providers/quota/codex-lb-url";
import { getProviderRegistryEntry } from "../providers/registry";
import { classifyCacheTelemetryProvenance, type CacheTelemetryProvenance, type UsageStatus } from "../usage/log";
import type { OcxProviderConfig, OcxUsage } from "../types";

/**
 * One `prompt_cache.outcome` line per finished request, with the field names and meanings of the
 * LLM gateway's event of the same name, so this hub's cache hit rate is recorded and alerted on by
 * the same queries. Field semantics: `prompt_tokens` is the whole prompt including cache reads and
 * writes, `cached_tokens` the reads, `cache_eligible` marks the turns that could have hit.
 */

// Copied from llm-gateway backend/app/common/prompt_cache_eligibility.py. First match wins; a
// dated snapshot continues the prefix with "-".
const DEFAULT_MIN_CACHEABLE_PROMPT_TOKENS = 1024;
const ANTHROPIC_MINIMUMS: ReadonlyArray<readonly [string, number]> = [
  ["claude-mythos-preview", 2048], ["claude-sonnet-5-5", 512], ["claude-haiku-5-5", 512], ["claude-opus-5-5", 512],
  ["claude-opus-4-8", 1024], ["claude-opus-4-7", 2048], ["claude-opus-4-6", 4096], ["claude-opus-4-5", 4096],
  ["claude-opus-4-1", 1024], ["claude-haiku-4-5", 4096], ["claude-haiku-3-5", 2048], ["claude-3-5-haiku", 2048],
  ["claude-sonnet-4", 1024], ["claude-mythos-5", 512], ["claude-fable-5", 512], ["claude-sonnet-5", 1024],
  ["claude-opus-5", 512], ["claude-opus-4", 1024],
];

export function minimumCacheablePromptTokens(model: string): number {
  const id = model.trim().toLowerCase().split("/").at(-1)!.split(":")[0]!.replaceAll(".", "-");
  if (id.startsWith("gemini-")) return id.startsWith("gemini-2-") ? 2048 : 4096;
  for (const [prefix, minimum] of ANTHROPIC_MINIMUMS) {
    if (id === prefix || id.startsWith(`${prefix}-`)) return minimum;
  }
  return DEFAULT_MIN_CACHEABLE_PROMPT_TOKENS;
}

/** Pool dispatch logs `anthropic-<seat>` / `openai-main`; the existing label owner maps them to the family. */
export function providerFamily(provider: string): string {
  return baseProviderLabel(provider);
}

/**
 * A log label belongs to a configured provider when the label is the configured name, the same
 * family, or an account label the pool appended to it. Hand-written account namespaces
 * (`openai-work`) and collision-suffixed ones (`openai-main-2`) are not stripped by the label
 * owner, so the configured name is what ties them back to the provider that sent.
 */
function answeredBy(logLabel: string, configuredProvider: string): boolean {
  return logLabel === configuredProvider || logLabel.startsWith(`${configuredProvider}-`)
    || providerFamily(logLabel) === providerFamily(configuredProvider);
}

/**
 * Whether this provider's cache counter is first-party: the registry marks the first-party hosts,
 * and the adapter must still be the one that registry entry serves. Adapter name alone is not
 * enough, because third-party hosts (z.ai, Xiaomi, Cloudflare AI Gateway, AgentRouter) also run
 * the `anthropic` and `openai-responses` adapters and send a default `cached_tokens: 0`.
 *
 * The registry is read by the configured provider name the send recorded, not by the
 * account-qualified log label, which a namespace can make unrecognizable.
 */
export function providerReportsNativeCache(
  provider: string,
  adapter: string | undefined,
  /** Configured provider that declared `reportsNativeCache` on the physical send that answered, if any. */
  declaredProvider?: string,
  /** Configured provider name of the physical send that answered, when the log label may be account-qualified. */
  sentProvider?: string,
): boolean {
  // An operator-declared host (codex-lb) sends a real counter, so its 0 is a measured miss. The
  // declaration binds to the provider that answered; a failover to another provider cannot inherit it.
  if (declaredProvider !== undefined && answeredBy(provider, declaredProvider)) return true;
  const configured = sentProvider !== undefined && answeredBy(provider, sentProvider) ? sentProvider : provider;
  const entry = getProviderRegistryEntry(providerFamily(configured));
  return entry?.reportsNativeCache === true && entry.adapter === adapter;
}

const TELEMETRY: Record<CacheTelemetryProvenance, "reported" | "missing" | "unavailable"> = {
  observed: "reported", unknown: "missing", synthesized: "unavailable",
};

export interface PromptCacheOutcomeInput {
  provider: string;
  requestedModel: string;
  servedModel: string;
  usage: OcxUsage | undefined;
  usageStatus: UsageStatus;
  wireParsed: boolean;
  /** The serving adapter's wire carries the cache fields natively (Anthropic Messages, OpenAI Responses). */
  nativeCacheWire: boolean;
  succeeded: boolean;
  locallyAnswered: boolean;
  /** A combo request no leg answered: its line stands for every leg and is not judged. */
  comboParent: boolean;
  outboundPrefix?: OutboundPrefixResult;
  /** The answering leg's account, for a combo request whose log context names no single account. */
  accountLogLabel?: string;
  conversationId?: string;
  /** When the hub received the request and finished it, so a long generation is not counted as idle time. */
  startedAt?: number;
  finishedAt?: number;
}

/** The whole prompt: inputTokens already includes cache detail; a raw additive report is completed here. */
function promptTokens(usage: OcxUsage | undefined): number {
  if (!usage) return 0;
  const reads = usage.cacheReadInputTokens ?? usage.cachedInputTokens ?? 0;
  const writes = usage.cacheCreationInputTokens ?? 0;
  return reads + writes > usage.inputTokens ? usage.inputTokens + reads + writes : usage.inputTokens;
}

function logfmtValue(value: string | number | boolean): string {
  const text = String(value);
  return /^[A-Za-z0-9_.:\-/@]+$/.test(text) ? text : JSON.stringify(text);
}

/**
 * `unknown` verdicts that stay the ledger's: each is counted by name (the observer-unavailable and
 * credential-change recordings), so an estimate must not rename them.
 */
const LEDGER_OWNED_UNKNOWN: ReadonlySet<string> = new Set(["worker_failed", "credential_changed", "cache_domain_changed"]);

export function notePromptCacheSendProvider(
  logCtx: RequestLogContext,
  providerName: string,
  provider: OcxProviderConfig,
  modelCandidates?: readonly (string | undefined)[],
): void {
  logCtx.sentProvider = providerName;
  if (provider.reportsNativeCache === true) logCtx.nativeCacheProvider = providerName;
  else delete logCtx.nativeCacheProvider;
  const isCapabilityPool = provider.modelCapabilities !== undefined && (modelCandidates ?? []).some(candidate => {
    if (!candidate) return false;
    const bare = candidate.startsWith(`${providerName}/`) ? candidate.slice(providerName.length + 1) : candidate;
    return provider.modelCapabilities?.[candidate]?.upstreamSeatPool === true
      || provider.modelCapabilities?.[bare]?.upstreamSeatPool === true;
  });
  if (isCodexLbProvider(provider) || isCapabilityPool) logCtx.upstreamSeatPoolProvider = providerName;
  else delete logCtx.upstreamSeatPoolProvider;
}

export function promptCacheOutcomeLine(input: PromptCacheOutcomeInput, logCtx?: RequestLogContext): string {
  const { reuse: ledgerReuse, physical } = nativePromptCacheOutcome(logCtx, input);
  if (physical) input = { ...input, ...physical };
  const provenance = classifyCacheTelemetryProvenance(input.usage, { wireParsed: input.wireParsed });
  // An all-zero detail read off a wire is ambiguous only where a bridge could have written zero
  // defaults. A native wire's own cached field of 0 is a measured miss: leaving it out of the
  // denominator would let a total cache collapse silence the hit-rate alert.
  const telemetry = provenance === "synthesized" && input.nativeCacheWire ? "reported" : TELEMETRY[provenance];
  const prompt = promptTokens(input.usage);
  const family = providerFamily(input.provider);
  const cached = input.usage?.cacheReadInputTokens ?? input.usage?.cachedInputTokens;
  const conversation = input.conversationId ?? logCtx?.harnessSessionId;
  const eligible = input.succeeded && !input.locallyAnswered && !input.comboParent
    && input.usageStatus === "reported" && telemetry === "reported"
    && prompt >= minimumCacheablePromptTokens(input.servedModel);
  const accountLabel = input.accountLogLabel ?? logCtx?.accountLogLabel;
  // A pooling relay credential (such as codex-lb's API key) identifies access to the relay, not
  // which upstream account served the turn. Leave account undefined unless verified account
  // evidence is present so continuity never assumes an unchanged relay credential is the same seat.
  const isRelayPool = logCtx?.upstreamSeatPoolProvider !== undefined
    && answeredBy(input.provider, logCtx.upstreamSeatPoolProvider);
  // Active-account (pooling-off) Anthropic OAuth uses the bare instance name (`anthropic` / `anthropic2`);
  // credential rotation on that lane is already caught by the prefix ledger via `oauth:<provider>:<accountId>:<generation>`.
  const singleAnthropicOAuth = logCtx?.anthropicInstance === family && input.provider === family;
  const servingAccount = !isRelayPool
    ? (accountLabel ?? poolAccountProviderLabel(input.provider, family) ?? (singleAnthropicOAuth ? input.provider : undefined))
    : undefined;
  const keyHash = conversation ? createHash("sha256").update(conversation).digest("hex").slice(0, 16) : undefined;
  // An eligible turn printed with no read counter reported writes only; that is a measured zero read.
  const read = cached ?? 0;
  const finishedAt = input.finishedAt ?? Date.now();
  // Every eligible turn is observed, so a turn the ledger judged is still the next turn's predecessor.
  // A counter that is negative or exceeds the prompt is an upstream defect, not a cache reading.
  // Null means the lane could not name its serving model: two models' turns would share one history.
  const historyModel = logCtx?.cacheHistoryModel === undefined ? input.servedModel : logCtx.cacheHistoryModel;
  // A request with no shape cannot name its transcript, so a conversation key shared by parallel
  // transcripts would compare them with each other: such a turn keeps no history and stays unjudged.
  // A lane that names its serving model on the log context (the Antigravity pass-through) keeps one.
  const shape = logCtx?.claudeRequestShape;
  const estimate = eligible && keyHash !== undefined && historyModel !== null
    && (shape !== undefined || logCtx?.cacheHistoryModel !== undefined)
    && Number.isSafeInteger(read) && read >= 0 && read <= prompt
    ? estimatePromptCacheContinuity({
      conversation: keyHash, provider: family,
      // The pool is the instance the request path resolved, not a provider that merely carries its name.
      ...(logCtx?.anthropicInstance === family ? { anthropicInstance: logCtx.anthropicInstance } : {}),
      account: servingAccount, model: historyModel,
      ...(logCtx?.harnessAgentId ? { harnessAgentId: logCtx.harnessAgentId } : {}),
      promptTokens: prompt, cachedTokens: read, cacheWriteTokens: Math.max(0, input.usage?.cacheCreationInputTokens ?? 0),
      startedAt: input.startedAt ?? finishedAt, finishedAt,
      ...(shape ? { shape } : {}),
      ...(logCtx?.observeCacheBeforeJudge ? { observeCacheBeforeJudge: true } : {}),
    })
    : undefined;
  const estimated = estimate !== undefined && ledgerReuse.reuse_expectation === "unknown" && !LEDGER_OWNED_UNKNOWN.has(ledgerReuse.reuse_reason);
  // Why this turn's conversation moved onto another account, when it did. The verdict can read
  // `expired` or `prefix_changed` instead of `credential_changed`, so the move is reported on its
  // own: a release the pool recorded for the previous seat is the pool working as designed, and
  // anything else is the conversation's own account change. The prefix ledger names the move for
  // first-party sends whose request shape is unavailable to the token estimate (the translated
  // Claude lanes) or when the ledger owns the verdict; once the shaped estimate takes ownership,
  // its per-transcript predecessor alone decides whether the account changed.
  const moveFrom = estimated ? estimate.account_move_from : (estimate?.account_move_from ?? ledgerReuse.account_move_from);
  const moveSince = estimated ? estimate.account_move_since : (estimate?.account_move_since ?? ledgerReuse.account_move_since);
  const releasedAt = moveFrom === undefined ? undefined : poolSeatReleaseAt(moveFrom, finishedAt);
  const transientDetourMove = (logCtx?.affinity === "detour" && logCtx.affinityReason === "transient")
    || (logCtx?.affinity === "rebound" && logCtx.affinityReason === "transient_hold_expired")
    || logCtx?.returnedFromTransientDetourAccount === moveFrom;
  // Round-robin key selection hands each request of a provider the next API key, so a conversation
  // changes key without anyone replacing a credential. Only the serving key's own allocation
  // says so; a saved active key that was replaced is allocated by no rotation and stays a credential change.
  const keyRotationMove = servingAccount !== undefined && logCtx?.apiKeyDistributed === true && KEY_ACCOUNT_LOG_LABEL_RE.test(servingAccount);
  // A pool decision counts only when the resolve that made it moved this conversation off the same seat onto the serving one.
  const poolMove = servingAccount !== undefined && logCtx?.poolMove !== undefined && logCtx.poolMove.from === moveFrom && logCtx.poolMove.to === servingAccount
    ? logCtx.poolMove.cause : undefined;
  // A rebound reports the release reason even when the resolve could not carry the moved seat
  // (a mass clear on a cooled account leaves no per-thread label). The reason is the same
  // classifier the routing uses, so a spent, refused, or rate-limited seat still reads as a pool
  // move. `quota_headroom` is also the fallback for an unrelated block, so it stays a credential change.
  const reboundCause = logCtx?.affinity === "rebound" && logCtx?.affinityReason !== undefined
    && logCtx.affinityReason !== "quota_headroom"
    ? poolMoveCauseForRelease(logCtx.affinityReason, false) : undefined;
  const accountMoveCause: PoolMoveCause | "credential_changed" | "unknown" | undefined = moveFrom === undefined ? undefined
    : logCtx?.affinityReason === "unusable"
      ? family === "openai" ? "unknown" : "credential_changed"
      : poolMove
        ?? (keyRotationMove ? "pool_key_rotation"
        : transientDetourMove ? "pool_transient_detour"
          : releasedAt !== undefined && moveSince !== undefined && releasedAt >= moveSince ? "pool_usage_limit"
          : reboundCause
            // A read-only request with no binding at all was placed fresh by the pool. One whose
            // binding was dropped keeps credential_changed, because a replaced login or a paused
            // seat looks the same from here and the alert should still see it.
            ?? (logCtx?.affinityReadOnly === true && logCtx?.affinityAbsent === true
              && logCtx?.affinity === "new_bind" && logCtx?.affinityReason === "healthy"
              ? "pool_placement"
              // The selection reused the session's binding, so this transcript followed a binding the
              // pool moved (a released seat's re-place, or an operator's switch); the follow itself is
              // not a credential event.
              : logCtx?.affinity === "reused" ? "pool_binding_moved"
              : "credential_changed"));
  const reuse = estimated
    ? { ...ledgerReuse, reuse_expectation: estimate.reuse_expectation,
      reuse_reason: estimate.reuse_reason === "credential_changed" && accountMoveCause !== undefined && accountMoveCause !== "credential_changed"
        ? accountMoveCause : estimate.reuse_reason,
      expected_cached_tokens: estimate.expected_cached_tokens,
      lost_cached_tokens: estimate.expected_cached_tokens === undefined ? undefined : Math.max(0, estimate.expected_cached_tokens - read) }
    : ledgerReuse;
  const expectedTokens = reuse.expected_cached_tokens;
  const lostTokens = reuse.lost_cached_tokens;
  const evictedTokens = reuse.reuse_expectation === "moved" || reuse.reuse_expectation === "expired" || reuse.reuse_reason === "credential_changed"
    ? estimate?.evicted_cached_tokens
    : undefined;
  const isBreak = reuse.reuse_expectation === "reuse"
    && lostTokens !== undefined
    && lostTokens >= PROMPT_CACHE_BREAK_MIN_LOST_TOKENS
    && expectedTokens !== undefined;
  // Track consecutive breaks per conversation thread (and subagent transcript), not per served model,
  // so healthy turns on another model lane reset an earlier model's streak.
  const streakAgent = shape?.agentId && !isClaudeRequestShapeMarker(shape.agentId)
    ? shape.agentId
    : (logCtx?.harnessAgentId ?? "");
  const streakKey = eligible && keyHash !== undefined && historyModel !== null
    ? `${family}\0${keyHash}\0${streakAgent}`
    : undefined;
  const streakOutcome = isBreak ? "break" : reuse.reuse_expectation !== "unknown" ? "reset" : "unknown";
  const breakStreak = streakKey !== undefined && streakOutcome !== "unknown"
    ? observePromptCacheBreakStreak(streakKey, streakOutcome)
    : undefined;
  // The dashboard notice lists a conversation at the streak opencodex-prompt-cache-break pages on: a
  // single miss that recovers next turn is the provider evicting an idle prefix (Antigravity misses
  // about 1% of turns that way, 15% after 2 to 5 idle minutes), which nobody can act on.
  if (isBreak && keyHash !== undefined && (breakStreak ?? 0) >= PROMPT_CACHE_BREAK_MIN_STREAK) {
    recordPromptCacheBreak({ at: finishedAt, provider: family, providerId: input.provider, model: input.requestedModel,
      conversation: keyHash, expectedTokens, lostTokens,
      ...(estimated && estimate.break_cause ? { cause: estimate.break_cause } : {}) });
  }
  const fields: Array<[string, string | number | boolean | undefined]> = [
    ["event", "prompt_cache.outcome"],
    ["provider_name", family],
    ["provider_id", input.provider],
    ["namespace", family],
    ["requested_model", input.requestedModel],
    ["served_model", input.servedModel],
    ["telemetry", telemetry],
    ["cache_eligible", eligible],
    ["prompt_tokens", prompt],
    ["cached_tokens", cached ?? 0],
    ["cache_write_tokens", input.usage?.cacheCreationInputTokens ?? 0],
    ["succeeded", input.succeeded],
    ["usage_status", input.usageStatus],
    ["agy_usage_observation", logCtx?.agyUsageObservation],
    ["reuse_schema", 1],
    ["reuse_expectation", reuse.reuse_expectation],
    ["reuse_reason", accountMoveCause === "unknown" && reuse.reuse_reason === "credential_changed"
      ? "unknown" : reuse.reuse_reason],
    ["reuse_scope", reuse.reuse_scope],
    ["reuse_epoch", reuse.reuse_epoch],
    ["reuse_coverage", reuse.reuse_coverage],
    ["reuse_coverage_reason", reuse.reuse_coverage_reason],
    ["expected_cached_tokens", reuse.expected_cached_tokens],
    ["lost_cached_tokens", reuse.lost_cached_tokens],
    ["evicted_cached_tokens", evictedTokens],
    // Why an estimated turn read less than its predecessor left cached; absent when it held.
    ["break_cause", estimated ? estimate.break_cause : undefined],
    ["break_streak", breakStreak],
    // Why the conversation's serving account changed on this turn; absent while it held.
    ["account_move_cause", accountMoveCause],
    // The legacy credential class keeps unexplained moves visible to the alert; it is not proof of a login change.
    ["account_move_class", accountMoveCause === undefined ? undefined
      : accountMoveCause === "credential_changed" || accountMoveCause === "unknown" ? "credential" : "pool"],
    ["affinity_unusable_reason", logCtx?.affinityReason === "unusable" ? logCtx.affinityUnusableReason : undefined],
    // The account that served the turn, for providers whose provider_id does not carry one (the
    // Antigravity pass-through), and the harness session where no conversation id exists: a
    // conversation key served by two accounts lost its prompt cache at the provider.
    // A combo parent's line stands for every leg, so it names no account.
    ["account", !input.comboParent && ACCOUNT_LOG_LABEL_RE.test(accountLabel ?? "") ? accountLabel : undefined],
    ["key_hash", keyHash],
    ["relay_decoded", logCtx?.agyRelayUpload?.relayDecoded],
    ["relay_encoding", logCtx?.agyRelayUpload?.relayEncoding],
    ["content_encoding", logCtx?.agyRelayUpload?.contentEncoding],
    ["wire_bytes", logCtx?.agyRelayUpload?.wireBytes],
    ["decoded_bytes", logCtx?.agyRelayUpload?.decodedBytes],
  ];
  return `[opencodex] level=info ${fields.filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${name}=${logfmtValue(value!)}`).join(" ")}` + prefixFields(input.outboundPrefix);
}

function prefixFields(result?: OutboundPrefixResult): string {
  if (!result) return "";
  return (result.items === undefined ? "" : ` outbound_items=${result.items}`) + ` outbound_prefix=${result.verdict}`
    + (result.inbound === undefined ? "" : ` inbound_prefix=${result.inbound}`)
    + (result.inboundChange === undefined ? "" : ` inbound_change=${result.inboundChange}`)
    + (result.inboundNonMarkerChange === undefined ? "" : ` inbound_non_marker_change=${result.inboundNonMarkerChange}`)
    + (result.outboundChange === undefined ? "" : ` outbound_change=${result.outboundChange}`)
    + (result.predecessorRequestId === undefined ? "" : ` outbound_predecessor_request_id=${logfmtValue(result.predecessorRequestId)}`)
    + (result.codexLbSendId === undefined ? "" : ` codex_lb_send_id=${result.codexLbSendId}`);
}

export function logPromptCacheOutcome(input: PromptCacheOutcomeInput, logCtx: RequestLogContext,
  prefix: OutboundPrefixResult | Promise<OutboundPrefixResult> | undefined, requestId: string): void {
  const line = promptCacheOutcomeLine(input, logCtx);
  const correlation = prefix ? ` request_id=${logfmtValue(requestId)}` : "";
  if (!(prefix instanceof Promise)) { console.info(line + correlation + prefixFields(prefix)); return; }
  console.info(line + correlation);
  // No second outcome or usage sample. Retain only the request correlation until delivery or expiry.
  void prefix.then(result => console.info(`[opencodex] level=info event=prompt_cache.prefix${correlation}${prefixFields(result)}`));
}
