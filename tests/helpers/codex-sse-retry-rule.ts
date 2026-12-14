/**
 * Whether the Codex client resends a Responses SSE body, mirrored from the rules it applies. This is a test helper,
 * not a copy of Codex: it reproduces only the terminal retry decision, from the Codex checkout at revision
 * 66f6da6036 (codex-rs). Scope: the terminal events (`response.completed`, `response.incomplete`,
 * `response.failed`) and end of stream. Content events are ignored, and request-level HTTP errors are out of scope.
 *
 * - `codex-api/src/sse/responses.rs:414-418`: `response.failed` becomes `parse_failed_response`. The error is
 *   remembered and the stream read on (`:645-663`), except `FlexUnavailable` and `ResponseIncomplete`, which end
 *   the stream at once. A remembered error is delivered at end of stream (`:571-579`); a body that ends with no
 *   remembered error is `ApiError::Stream("stream closed before response.completed")`.
 * - `codex-api/src/sse/responses_error.rs:25-98`: an error object that does not decode (non-string `type`,
 *   `code` or `message`) is `Stream`, or `Retryable` with a retry-after header. The fatal codes below, and
 *   `flex_unavailable` (`codex-api/src/error.rs:65-68`), are not retried; every other code ends in
 *   `ApiError::Retryable`, and the `retryable` field is never read. `server_is_overloaded` is retried only when
 *   the error carries a retry-after header (`protocol/src/error.rs:442-444`, `server_retry_delay`).
 * - `codex-api/src/sse/responses.rs:419-452`: `response.incomplete` with reason `content_filter` is
 *   `ContentFilter` (remembered, retried); reason `interrupted` is read as a completion; any other reason, or none
 *   (`unknown`), is `ResponseIncomplete`, delivered at once.
 * - `codex-api/src/sse/responses.rs:109-146`, `:453-480`: a completion (or `interrupted` incomplete) needs a
 *   `response` object with a string `id`; a present `usage` needs integer `input_tokens`, `output_tokens` and
 *   `total_tokens`. Otherwise it is `Stream("failed to parse ResponseCompleted")`, remembered and retried. A
 *   completion with no `response` object is ignored.
 * - `protocol/src/error.rs:410-456`: `ResponseIncomplete` and the fatal errors have no retry delay; `Stream`,
 *   `ContentFilter`, `Retryable` and `RateLimitExceeded` always have one.
 */
export type CodexRetryVerdict = "completed" | "final" | "retried";

const FATAL_FAILED_CODES = new Set([
  "context_length_exceeded", "insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded", "usage_not_included", "cyber_policy", "bio_policy", "misalignment_policy_violation",
  "invalid_prompt", "flex_unavailable",
]);

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => value !== null && typeof value === "object" && !Array.isArray(value);
const isInt = (value: unknown): boolean => typeof value === "number" && Number.isInteger(value);
const optionalString = (value: unknown): boolean => value === undefined || value === null || typeof value === "string";

function failedVerdict(response: unknown): CodexRetryVerdict {
  const error = isRec(response) ? response.error : undefined;
  const hasRetryAfter = isRec(error) && isRec(error.headers)
    && Object.keys(error.headers).some(name => name.toLowerCase() === "retry-after");
  if (!isRec(error) || !optionalString(error.type) || !optionalString(error.code) || !optionalString(error.message)) return "retried";
  if (error.code === "server_is_overloaded") return hasRetryAfter ? "retried" : "final";
  return typeof error.code === "string" && FATAL_FAILED_CODES.has(error.code) ? "final" : "retried";
}

function completionVerdict(response: unknown): CodexRetryVerdict | undefined {
  if (!isRec(response)) return undefined;
  if (typeof response.id !== "string") return "retried";
  const usage = response.usage;
  if (usage !== undefined && usage !== null
    && !(isRec(usage) && isInt(usage.input_tokens) && isInt(usage.output_tokens) && isInt(usage.total_tokens))) return "retried";
  return "completed";
}

export function codexRetryVerdict(sse: string): CodexRetryVerdict {
  let remembered: CodexRetryVerdict | undefined;
  for (const block of sse.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).join("\n");
    if (!data || data === "[DONE]") continue;
    let event: Rec;
    try {
      const parsed: unknown = JSON.parse(data);
      if (!isRec(parsed)) continue;
      event = parsed;
    } catch { continue; }
    if (event.type === "response.failed") {
      const verdict = failedVerdict(event.response);
      if (isRec(event.response) && isRec(event.response.error) && event.response.error.code === "flex_unavailable") return "final";
      remembered = verdict;
    } else if (event.type === "response.incomplete") {
      const details = isRec(event.response) && isRec(event.response.incomplete_details) ? event.response.incomplete_details : {};
      const reason = typeof details.reason === "string" ? details.reason : "unknown";
      if (reason === "content_filter") { remembered = "retried"; continue; }
      if (reason !== "interrupted") return "final";
      const verdict = completionVerdict(event.response);
      if (verdict === "completed") return "completed";
      if (verdict) remembered = verdict;
    } else if (event.type === "response.completed") {
      const verdict = completionVerdict(event.response);
      if (verdict === "completed") return "completed";
      if (verdict) remembered = verdict;
    }
  }
  return remembered ?? "retried";
}
