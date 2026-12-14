import { describe, expect, test } from "bun:test";
import { codexRetryVerdict } from "../helpers/codex-sse-retry-rule";

const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const failed = (error: unknown) => frame({ type: "response.failed", response: { error } });
const incomplete = (response: unknown) => frame({ type: "response.incomplete", response });

// One case per branch of the rule the helper mirrors (Codex 66f6da6036, see the helper's header).
describe("codexRetryVerdict mirrors the Codex terminal retry rule", () => {
  test.each([
    ["context_length_exceeded", "final"], ["insufficient_quota", "final"], ["usage_not_included", "final"],
    ["cyber_policy", "final"], ["invalid_prompt", "final"], ["flex_unavailable", "final"],
    ["rate_limit_exceeded", "retried"], ["server_error", "retried"], ["upstream_reset_replay_refused", "retried"],
  ] as const)("a response.failed with code %s is %s", (code, verdict) => {
    expect(codexRetryVerdict(failed({ code, message: "m" }))).toBe(verdict);
  });
  test("a response.failed with a retryable flag is still retried", () => {
    expect(codexRetryVerdict(frame({ type: "response.failed", response: { error: { code: "x" }, retryable: false } }))).toBe("retried");
  });
  test("server_is_overloaded is final without a retry-after header and retried with one", () => {
    expect(codexRetryVerdict(failed({ code: "server_is_overloaded" }))).toBe("final");
    expect(codexRetryVerdict(failed({ code: "server_is_overloaded", headers: { "Retry-After": "5" } }))).toBe("retried");
    // Codex validates the value (http-client/src/retry_after.rs:19), not just its presence.
    expect(codexRetryVerdict(failed({ code: "server_is_overloaded", headers: { "Retry-After": "junk" } }))).toBe("final");
    expect(codexRetryVerdict(failed({ code: "server_is_overloaded", headers: { "Retry-After": "-5" } }))).toBe("final");
    expect(codexRetryVerdict(failed({ code: "server_is_overloaded", headers: { "retry-after": 5 } }))).toBe("retried");
    expect(codexRetryVerdict(failed({ code: "server_is_overloaded", headers: { "Retry-After": "Sun, 06 Nov 1994 08:49:37 GMT" } }))).toBe("retried");
    expect(codexRetryVerdict(failed({ code: "server_is_overloaded", headers: { "Retry-After": null } }))).toBe("final");
  });
  test("an error object that does not decode, or a missing one, is retried", () => {
    expect(codexRetryVerdict(failed({ code: 42 }))).toBe("retried");
    expect(codexRetryVerdict(frame({ type: "response.failed" }))).toBe("retried");
  });
  test("a failed error is remembered and a later completion still wins", () => {
    expect(codexRetryVerdict(failed({ code: "context_length_exceeded" }) + frame({ type: "response.completed", response: { id: "r" } }))).toBe("completed");
  });
  test("an incomplete with an ordinary reason, or none, is final at once", () => {
    expect(codexRetryVerdict(incomplete({ incomplete_details: { reason: "max_output_tokens" } }))).toBe("final");
    expect(codexRetryVerdict(incomplete({}))).toBe("final");
  });
  test("content_filter is remembered, retried at end of stream, and a later final event still ends it", () => {
    expect(codexRetryVerdict(incomplete({ incomplete_details: { reason: "content_filter" } }))).toBe("retried");
    expect(codexRetryVerdict(incomplete({ incomplete_details: { reason: "content_filter" } }) + incomplete({ incomplete_details: { reason: "x" } }))).toBe("final");
  });
  test("an interrupted incomplete is a completion only with a valid completion payload", () => {
    expect(codexRetryVerdict(incomplete({ id: "r", incomplete_details: { reason: "interrupted" } }))).toBe("completed");
    expect(codexRetryVerdict(incomplete({ incomplete_details: { reason: "interrupted" } }))).toBe("retried");
    expect(codexRetryVerdict(incomplete({ id: "r", usage: { input_tokens: "1" }, incomplete_details: { reason: "interrupted" } }))).toBe("retried");
  });
  test("a completion needs a string id and valid usage, and one with no response object is ignored", () => {
    expect(codexRetryVerdict(frame({ type: "response.completed", response: { id: "r", usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } } }))).toBe("completed");
    expect(codexRetryVerdict(frame({ type: "response.completed", response: {} }))).toBe("retried");
    expect(codexRetryVerdict(frame({ type: "response.completed", response: { id: "r", usage: { input_tokens: 1 } } }))).toBe("retried");
    expect(codexRetryVerdict(frame({ type: "response.completed" }))).toBe("retried");
  });
  test("a body that ends with no terminal is retried", () => {
    expect(codexRetryVerdict(frame({ type: "response.output_text.delta", delta: "x" }))).toBe("retried");
  });
});
