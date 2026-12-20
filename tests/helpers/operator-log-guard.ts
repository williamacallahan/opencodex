import { afterEach, expect } from "bun:test";
import { type CapturedConsole, type ConsoleLevel, captureConsoleEachTest, unexpectedLines } from "./captured-console";

/** The per-request line `request-log.ts` prints for every finished request. */
export const PROMPT_CACHE_OUTCOME_LINE = /^\[opencodex\] level=info event=prompt_cache\.outcome /;
/** The deferred prefix verdict printed for translated turns. */
export const PROMPT_CACHE_PREFIX_LINE = /^\[opencodex\] level=info event=prompt_cache\.prefix /;
/** The warning a failed upstream attempt prints once per attempt. */
export const UPSTREAM_FAILURE_LINE = /^\[opencodex\] level=warn upstream failure request=\S+ /;
/** Anthropic account-pool placement and cooldown notices (`anthropic-routing.ts`). */
export const ANTHROPIC_POOL_LINE = /^\[anthropic(?:2)?-pool\] /;
/** The notice printed when consecutive permanent refusals pause an account. */
export const ACCOUNT_AUTO_PAUSE_LINE = /^\[account-auto-pause\] paused after \d+ consecutive permanent account refusals$/;
/** The warning for a revoked or refused Anthropic OAuth credential. */
export const ACCOUNT_NEEDS_REAUTH_LINE = /^\[opencodex\] level=warn Anthropic request refused; account needs reauth /;

/** The notice `upstream-retry.ts` prints before it resends a transient 5xx. */
export const UPSTREAM_RETRY_LINE = /^\[upstream-retry\] transient \d+ /;
/** The notice printed when the temp-directory path leaves no room for the local-control socket. */
export const LOCAL_CONTROL_SOCKET_PATH_LINE = /^\[local-control\] socket path is too long; /;
/** The per-attempt OAuth refresh notices `oauth/log.ts` prints at info level, including its `level=warn` ones. */
export const OAUTH_EVENT_LINE = /^\[opencodex\] (?:level=warn )?(?:OAuth|Anthropic request refused)/;
/** The Anthropic refresh-intent cleanup warning. */
export const ANTHROPIC_REFRESH_INTENT_CLEANUP_LINE = /^\[opencodex\] Anthropic refresh intent cleanup failed; /;
/** The one-time notice that a stale Grok CLI credential was taken over. */
export const XAI_STALE_CREDENTIAL_LINE = /^\[oauth:xai\] Grok CLI credential was stale; /;
/** A combo target's failure notice from `core-combo-failure.ts`. */
export const COMBO_TARGET_FAILURE_LINE = /^\[combo\] combo \S+: .+ failed with \d+ after \d+ms/;
/** The local refusal when combo selection has no eligible provider to send to. */
export const COMBO_SELECTION_UNAVAILABLE_LINE = /^\[opencodex\] level=warn local refusal request=\S+ caller=\S+ route=\S+ status=503 reason=combo-selection-provider-unavailable$/;
/** The info notice that the OpenAI tier migration kept a rollback snapshot of the config; keeping a backup needs no operator action. */
export const OPENAI_MIGRATION_ROLLBACK_LINE = /^\[openai-provider-migration\] Preserved rollback snapshot at /;
/** The catalog builder's notices about discovery fallbacks, reviewer selectors, and replaced live metadata. */
export const CODEX_CATALOG_NOTICE_LINE = /^\[opencodex\] (?:catalog sync: |Provider model discovery for |auto_review_model |replacing conflicting live OpenAI API metadata )/;
/** The CI timing record `phase-timing.ts` prints on purpose for an instrumented case. */
export const TEST_PHASE_LINE = /^\[test-phase\] /;
/** The error-level record `oauth/store.ts` prints when the account file cannot be parsed. */
export const OAUTH_STORE_UNREADABLE_LINE = /^\[opencodex\] level=error OAuth account store unreadable; /;
/** A Codex pool refresh that failed transiently. */
export const CODEX_POOL_REFRESH_TRANSIENT_LINE = /^\[codex\] pool refresh \S+: transient status=/;
/** The memory-budget warning from `app-owned-memory.ts`. */
export const APP_OWNED_MEMORY_OVER_BUDGET_LINE = /^\[app-owned-memory\] retained state remains over budget /;
/** The key-rotation notice printed when one key of a gateway row is refused. */
export const KEY_FAILOVER_LINE = /^\[key-failover\] /;
/** The startup banner (one warning per line) printed when the unauthenticated loopback listener is enabled. */
export const UNAUTHENTICATED_LOOPBACK_BANNER = /^(?:⚠️  Unauthenticated loopback listener active on |   (?:Any local process can use it|quota and paid provider credentials|remote clients\. Not for shared))/;
/** The startup banner printed when the Claude intercept proxy is enabled. */
export const CLAUDE_INTERCEPT_BANNER = /^🔐 Claude intercept proxy active on /;
/** The warning a late quota-cache write prints when its fixture directory was already removed. */
export const QUOTA_DISK_PERSIST_ENOENT_LINE = /^\[quota-disk\] provider quota snapshot persist failed: ENOENT: no such file or directory, lstat /;
/** The proxy's one-time notice that an `anthropic-beta` value was dropped. */
export const ANTHROPIC_BETA_DROPPED_LINE = /^\[anthropic\] anthropic-beta-dropped=/;

const ALL_LEVELS: readonly ConsoleLevel[] = ["debug", "log", "info", "warn", "error"];

/**
 * Capture the operator logs of every test in the enclosing describe block and fail the test when a
 * line appears that its allow-list does not name. A level absent from `allowed` stays uncaptured;
 * a level with an empty list must stay silent. Register it before the hooks that start the server.
 */
export function guardOperatorLogs(allowed: Partial<Record<ConsoleLevel, readonly RegExp[]>>): Pick<CapturedConsole, "lines"> {
  const levels = ALL_LEVELS.filter(level => allowed[level] !== undefined);
  const logs = captureConsoleEachTest(levels);
  afterEach(() => {
    for (const level of levels) expect(unexpectedLines(logs.lines(level), allowed[level] ?? [])).toEqual([]);
  });
  return logs;
}
