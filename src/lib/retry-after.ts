import { parseRetryAfterMs } from "../combos";
import { classifyError, parseRetryAfterFromMessage } from "./errors";
import { formatClientRetryAfter } from "./client-retry-after";
import { usageLimitEvidenceFromBody } from "./usage-limit";

export { formatClientRetryAfter, MAX_CLIENT_RETRY_AFTER_SECONDS } from "./client-retry-after";

/** Small default when a retryable 429 has no upstream Retry-After (#507). */
export const DEFAULT_RETRYABLE_429_RETRY_AFTER_SEC = "2";

/**
 * Validate a raw upstream Retry-After for client exposure.
 * Instant-retry `"0"` is kept even though cooldown parsers reject it.
 */
export function validateClientRetryAfterHeader(
  value: string | null | undefined,
  now: number,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  // Instant-retry "0" is a valid client directive but rejected by cooldown parsers
  // (parseRetryAfterMs requires seconds > 0). Preserve it for client headers.
  if (trimmed === "0") return trimmed;
  return parseRetryAfterMs(trimmed, now) !== undefined ? trimmed : undefined;
}

/**
 * Pick a Retry-After value that clients (especially Codex) can back off on.
 *
 * Order: validated upstream header → delay embedded in the error message →
 * small default for retryable rate-limit 429s. Quota-exhausted 429s get no
 * default — hammering a spent quota is not a backoff problem.
 *
 * Pass `includeDefault: false` when the value feeds cooldown/failover metadata:
 * the synthetic client fallback must not shorten combo cooldowns from 60s to 2s.
 */
export function resolveClientRetryAfter(opts: {
  status: number;
  message?: string;
  upstreamRetryAfter?: string | null;
  now?: number;
  includeDefault?: boolean;
  /** Responses-side client advice: an overloaded 503 with no upstream advice gets the short default. */
  overloadedDefault?: boolean;
  /** A native combo child's Retry-After sets its target cooldown, so a spent allowance keeps the default there. */
  usageLimitDefault?: boolean;
}): string | undefined {
  const now = opts.now ?? Date.now();
  const fromHeader = validateClientRetryAfterHeader(opts.upstreamRetryAfter, now);
  if (fromHeader) return fromHeader;

  const message = opts.message ?? "";
  const fromMessage = parseRetryAfterFromMessage(message);
  if (fromMessage !== undefined) return String(fromMessage);

  if (opts.includeDefault === false) return undefined;
  // An overloaded 503 with no advice gets the same short default the Messages side applies, so a
  // Codex client retries it instead of ending the turn.
  if (opts.overloadedDefault && opts.status === 503 && classifyError(503, "upstream_error", message).code === "server_is_overloaded") {
    return DEFAULT_RETRYABLE_429_RETRY_AFTER_SEC;
  }
  if (opts.status !== 429) return undefined;
  // A spent usage allowance is not a backoff problem either: two seconds would only repeat the refusal.
  if (!opts.usageLimitDefault && usageLimitEvidenceFromBody(429, message)) return undefined;
  const classified = classifyError(429, "rate_limit_error", message || "Too Many Requests");
  if (classified.type === "insufficient_quota" || classified.code === "insufficient_quota") {
    return undefined;
  }
  return DEFAULT_RETRYABLE_429_RETRY_AFTER_SEC;
}
