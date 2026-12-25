import { describe, expect, test } from "bun:test";
import { anthropicFailedStatus } from "../../src/claude/outbound";
import { httpStatusFromTerminalError } from "../../src/lib/errors";
import {
  formatReturnDate, isFinalUsageLimit, modelHoldMessage, usageLimitEvidence, usageLimitEvidenceFromBody, type ModelHold,
} from "../../src/lib/usage-limit";

const now = Date.UTC(2026, 11, 23, 21, 2, 16);
const reset = Date.UTC(2026, 11, 26, 21, 58, 55);
const hold = (over: Partial<ModelHold> = {}): ModelHold => ({ provider: "codex-lb", model: "gpt-6.2-sol", kind: "usage_limit", until: reset, ...over });

describe("reading a spent allowance from an upstream error", () => {
  test.each([
    ["epoch seconds", { code: "usage_limit_reached", resets_at: reset / 1000 }, reset],
    ["relative seconds", { type: "usage_limit_reached", resets_in_seconds: 60 }, now + 60_000],
    ["no date", { code: "usage-limit-exceeded" }, null],
    ["a date no calendar holds", { code: "usage_limit_reached", resets_at: reset }, null],
    ["prose alone", { message: "The usage limit has been reached" }, null],
  ] as Array<[string, Record<string, unknown>, number | null]>)("%s", (_name, record, resetsAt) => {
    expect(usageLimitEvidence(429, record, undefined, now)).toEqual({ resetsAt });
  });

  test.each([
    ["a request-rate limit", 429, { type: "rate_limit_error", message: "Rate limit reached for requests" }],
    ["a per-minute quota", 429, { message: "rate limit exceeded, quota exhausted for this minute" }],
    ["a validation error quoting a prompt", 400, { type: "invalid_request_error", message: "input: 'usage limit reached'" }],
  ] as Array<[string, number, Record<string, unknown>]>)("%s is not one", (_name, status, record) => {
    expect(usageLimitEvidence(status, record, "300", now)).toBeUndefined();
  });

  test("a failed Responses event and plain text both speak", () => {
    expect(usageLimitEvidenceFromBody(429, JSON.stringify({ response: { error: { code: "usage_limit_reached", resets_at: reset / 1000 } } }), null, now)).toEqual({ resetsAt: reset });
    expect(usageLimitEvidenceFromBody(502, "The usage limit has been reached", null, now)).toEqual({ resetsAt: null });
    expect(usageLimitEvidenceFromBody(429, "null", null, now)).toBeUndefined();
  });

  test("Retry-After dates a limit without a reset, and a wait of hours is a limit by itself", () => {
    expect(usageLimitEvidence(429, { code: "usage_limit_reached" }, "300", now)).toEqual({ resetsAt: null, recheckAt: now + 300_000 });
    expect(usageLimitEvidence(429, { code: "usage_limit_reached", resets_at: now / 1000 - 1 }, null, now)).toEqual({ resetsAt: null, recheckAt: now + 1000 });
    expect(usageLimitEvidence(429, { code: "usage_limit_reached" }, "7200", now)).toEqual({ resetsAt: now + 7_200_000 });
    expect(usageLimitEvidence(429, { type: "rate_limit_error" }, "318747", now)).toEqual({ resetsAt: now + 318_747_000 });
    expect(usageLimitEvidence(503, { type: "server_error" }, "318747", now)).toBeUndefined();
  });
});

describe("resets stated outside the common fields", () => {
  test("a five-hour window that states its reset without a zone gives no date but stays retryable", () => {
    expect(usageLimitEvidence(429, { code: "1308", message: "Usage limit reached for 5 hour. Your limit will reset at 2026-12-26 21:58:55" }, null, now))
      .toEqual({ resetsAt: null, recheckAt: now + 60_000 });
  });

  const google = (metadata: Record<string, string>) => JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED",
    message: "You have exhausted your capacity on this model.", details: [{ reason: "QUOTA_EXHAUSTED", metadata }] } });

  test("Google dates a spent quota in its error details", () => {
    expect(usageLimitEvidenceFromBody(429, google({ quotaResetDelay: "259200s" }), null, now)).toEqual({ resetsAt: now + 259_200_000 });
    expect(usageLimitEvidenceFromBody(429, google({ quotaResetDelay: "71h59m59.5s" }), null, now)).toEqual({ resetsAt: now + 259_199_500 });
    expect(usageLimitEvidenceFromBody(429, google({ quotaResetTimeStamp: new Date(reset).toISOString() }), null, now)).toEqual({ resetsAt: reset });
  });

  test("the same Google words with a wait of seconds are a rate limit", () => {
    expect(usageLimitEvidenceFromBody(429, google({ quotaResetDelay: "42.5s" }), null, now)).toBeUndefined();
  });

  test("Meta Muse dates a spent subscription in its sentence", () => {
    expect(usageLimitEvidence(429, { message: `Subscription quota exhausted. Your usage window resets at ${new Date(reset).toISOString()}.` }, null, now))
      .toEqual({ resetsAt: reset });
  });
});

describe("the client sentence", () => {
  test("the return minute is never earlier than the reset", () => {
    expect(formatReturnDate(reset, now)).toBe("2026-12-26 21:59 UTC (in 3d 0h)");
    expect(formatReturnDate(now + 90_000, now)).toBe("2026-12-23 21:04 UTC (in 2m)");
  });

  test("untrusted names never reach the text", () => {
    expect(modelHoldMessage([hold({ provider: "bad provider\n", model: "<script>" })], now))
      .toBe("Usage limit reached for the requested model on the provider. Next available 2026-12-26 21:59 UTC (in 3d 0h).");
  });

  test("an automatic retry is refused only when it cannot help", () => {
    expect(isFinalUsageLimit([hold()], now)).toBe(true);
    expect(isFinalUsageLimit([hold({ until: null })], now)).toBe(true);
    expect(isFinalUsageLimit([hold({ until: now + 120_000 })], now)).toBe(false);
    expect(isFinalUsageLimit([hold({ recheckAt: now + 60_000 })], now)).toBe(false);
    expect(isFinalUsageLimit([hold(), hold({ kind: "rate_limit" })], now)).toBe(false);
  });
});

test("a usage limit streamed after HTTP 200 is a refusal, not a server fault", () => {
  expect(anthropicFailedStatus({ type: "usage_limit_reached", code: "usage_limit_reached" }, "spent")).toBe(429);
  expect(httpStatusFromTerminalError({ type: "usage_limit_reached", code: "usage_limit_reached", message: "spent" })).toBe(429);
  expect(httpStatusFromTerminalError({ type: "usage_limit_reached", message: "The usage limit has been reached" })).toBe(429);
  expect(httpStatusFromTerminalError({ code: "usage_limit_exceeded", message: "spent" })).toBe(429);
});
