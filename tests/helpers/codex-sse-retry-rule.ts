/**
 * What the Codex client does with a Responses SSE body, mirrored from the rules it applies. This is a test
 * helper, not a copy of Codex: it reproduces only the retry decision, from the Codex checkout at revision
 * 66f6da6036 (codex-rs):
 *
 * - `codex-api/src/sse/responses.rs:414-418`: `response.failed` becomes `parse_failed_response`, remembered and
 *   delivered at end of stream (`responses.rs:571-579`); a body that ends with no terminal is
 *   `ApiError::Stream("stream closed before response.completed")`.
 * - `codex-api/src/sse/responses_error.rs:41-98`: only the codes listed in FATAL_FAILED_CODES map to a
 *   non-retrying error; every other code, and any `retryable` field, ends in `ApiError::Retryable`.
 * - `codex-api/src/sse/responses.rs:419-452`, `:655-663`: `response.incomplete` with a reason other than
 *   `interrupted` or `content_filter` is `ApiError::ResponseIncomplete`, delivered at once.
 * - `protocol/src/error.rs:419-436`: `ResponseIncomplete` and the fatal failed errors have no retry delay;
 *   `Stream`, `ContentFilter` and `Retryable` do (`:437-456`).
 */
export type CodexRetryVerdict = "completed" | "final" | "retried";

const FATAL_FAILED_CODES = new Set([
  "context_length_exceeded", "insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded", "usage_not_included", "cyber_policy", "bio_policy", "misalignment_policy_violation",
  "invalid_prompt",
]);

export function codexRetryVerdict(sse: string): CodexRetryVerdict {
  let remembered: CodexRetryVerdict | undefined;
  for (const block of sse.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).join("\n");
    if (!data || data === "[DONE]") continue;
    let event: { type?: string; response?: { error?: { code?: string }; incomplete_details?: { reason?: string } } };
    try { event = JSON.parse(data); } catch { continue; }
    if (event.type === "response.completed") return "completed";
    if (event.type === "response.failed") {
      const code = event.response?.error?.code;
      remembered = code !== undefined && FATAL_FAILED_CODES.has(code) ? "final" : "retried";
    }
    if (event.type === "response.incomplete") {
      const reason = event.response?.incomplete_details?.reason ?? "unknown";
      if (reason === "content_filter") return "retried";
      if (reason === "interrupted") return "completed";
      return "final";
    }
  }
  return remembered ?? "retried";
}
