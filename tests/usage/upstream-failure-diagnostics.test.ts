import { afterEach, expect, test } from "bun:test";
import { beforeEach, describe } from "bun:test";
import { mkdtempSync, statSync, utimesSync, writeFileSync, type Stats } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { handleResponses } from "../../src/server/responses";
import { handleClaudeMessages, handleClaudeCountTokens } from "../../src/server/claude-messages";
import { startServer } from "../../src/server";
import { resetContextRelayActivationForTests } from "../../src/codex/context-compat";
import { saveConfig } from "../../src/config";
import { providerFetch } from "../../src/server/responses/fetch-helpers";
import { registerUpstreamRewriter } from "../../src/plugins/upstream-hooks";
import { codexWsUpstreamFetch, streamingInit } from "../helpers/ws-upstream-fixtures";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { OutboundCredentialRegistry, credentialComponents, setOutboundCredentialRegistryForTests } from "../../src/lib/outbound-credential-registry";
import { diagnosticValueAllowed } from "../../src/server/request-log-terminal-status";
import { INCOMPLETE_RETRY_MS, configuredCredentials } from "../../src/server/configured-credentials";
import { setProviderKeychainEntryFactoryForTests } from "../../src/providers/api-key-resolve";
import { classifyCodexUpstreamOutcome } from "../../src/codex/routing/cooldown-math";
import { httpStatusFromTerminalError } from "../../src/lib/errors";
import { beginInferenceAttempt } from "../../src/server/inference/attempt";
import { addFinalRequestLog, beginRequestAttempt, clearUpstreamRequestState, httpStatusForRequestLogTerminal, inspectResponseLogJson, noteAttemptSend, notePendingUpstreamResponseHeaders, noteProviderAttemptSend, noteUpstreamRequestId, transferUpstreamResponseContext, type RequestLogContext, type RequestLogEntry } from "../../src/server/request-log";
import { captureConsoleEachTest, unexpectedLines } from "../helpers/captured-console";

// Per-request telemetry plus the 5xx failures these diagnostics cases provoke.
const logs = captureConsoleEachTest(["info", "warn", "error"]);
const ALLOWED_LOGS = [
  /^\[opencodex\] level=info event=prompt_cache\.outcome /,
  /^\[opencodex\] level=warn upstream failure /,
];
afterEach(() => {
  expect(unexpectedLines([...logs.lines("info"), ...logs.lines("warn"), ...logs.lines("error")], ALLOWED_LOGS)).toEqual([]);
});

function context(): RequestLogContext {
  return { model: "fixture-model", provider: "openai" };
}

function captureWarnings<T>(run: () => T): { result: T; warnings: string[] } {
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = ((line: string) => { warnings.push(String(line)); }) as typeof console.warn;
  try { return { result: run(), warnings }; } finally { console.warn = warn; }
}

function attemptRow(ordinal: number, provider: string, model: string, status: number) {
  return {
    ordinal, provider, model, adapter: "openai-responses", status, durationMs: 10,
    sendCount: 1, recoveryKinds: [] as never[], usageStatus: "unreported" as const,
  };
}

function finalWarnings(log: RequestLogContext, status: number, terminalStatus?: "failed" | "incomplete"): string[] {
  // A private config home gives the credential check a fresh, complete source whatever ran before.
  const home = mkdtempSync(join(tmpdir(), "ocx-final-warn-"));
  const previousHome = process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = home;
  // An earlier test in the same process may have sent "fixture-model" as a header value.
  const restoreRegistry = setOutboundCredentialRegistryForTests(new OutboundCredentialRegistry());
  try {
    return captureWarnings(() => addFinalRequestLog(
      "req-final-1", Date.now(), log, status,
      terminalStatus ? { terminalStatus, closeReason: "terminal" } : undefined, () => {},
    )).warnings;
  } finally {
    restoreRegistry();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(home);
  }
}

test("upstream failures record the error code and request id without the body", () => {
  const log = context();
  const { warnings } = captureWarnings(() => {
    noteUpstreamRequestId(log, new Headers({ "x-request-id": "req_abc123" }));
    inspectResponseLogJson(log, JSON.stringify({
      error: { type: "server_error", code: "server_error", message: "secret upstream body" },
    }));
    noteUpstreamRequestId(log, new Headers({ "openai-request-id": "not a token" }));
  });
  expect(log.upstreamRequestId).toBe("req_abc123");
  expect(log.upstreamErrorCode).toBe("server_error");
  expect(log.upstreamErrorType).toBe("server_error");
  // Capturing diagnostics prints nothing; the final request log owns the one warning.
  expect(warnings).toEqual([]);
  const lines = finalWarnings(log, 502, "failed");
  expect(lines).toEqual([
    "[opencodex] level=warn upstream failure request=req-final-1 caller=unknown route=unknown attempt=0 provider=openai model=fixture-model status=502 type=server_error code=server_error cause=upstream-fault final=502 upstream_request_id=req_abc123 terminal=true",
  ]);
  expect(lines.join("\n")).not.toContain("not a token");
  expect(lines.join("\n")).not.toContain("secret upstream body");
});

test("a rate limit (429) logs one line, with provider and model", () => {
  const log = context();
  inspectResponseLogJson(log, JSON.stringify({ type: "error", error: { type: "rate_limit_error", code: "rate_limit_exceeded" } }));
  const lines = finalWarnings(log, 429, "failed");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("provider=openai model=fixture-model status=429 type=rate_limit_error code=rate_limit_exceeded cause=rate-limit final=429");
});

test("a failure whose upstream code is outside the known set still names the hub's cause", () => {
  // Production 2026-11-12: a codex-lb 429 line said only type=unknown code=unknown. An upstream
  // code outside every known set still prints nothing, but the hub's own closed cause does.
  // The final attribution stamps the active attempt, which is the last one the request made.
  const last = attemptRow(3, "prov-c", "model-c", 502);
  const log: RequestLogContext = {
    ...context(),
    attempts: [
      { ...attemptRow(1, "prov-a", "model-a", 429), failureCause: "rate-limit" as const },
      { ...attemptRow(2, "prov-b", "model-b", 503), failureCause: "not-a-cause" as never },
      last,
    ],
    activeAttempt: last,
  };
  inspectResponseLogJson(log, JSON.stringify({ error: { code: "opaque_upstream_code", message: "secret upstream body" } }));
  const lines = finalWarnings(log, 502, "failed");
  expect(lines).toHaveLength(3);
  expect(lines[0]).toContain("attempt=1 provider=prov-a model=model-a status=429 type=unknown code=unknown cause=rate-limit final=502");
  // A value outside REQUEST_FAILURE_CAUSES is never printed.
  expect(lines[1]).toContain("attempt=2 provider=prov-b model=model-b status=503 type=unknown code=unknown cause=unknown final=502");
  // The last attempt carries the cause the final attribution stamped on it.
  expect(lines[2]).toContain("attempt=3 provider=prov-c model=model-c status=502 type=unknown code=unknown cause=upstream-fault final=502");
  expect(lines.join("\n")).not.toMatch(/opaque_upstream_code|secret upstream body/);
});

test("a spent-quota 429 prints its quota code, so it reads differently from a brief throttle", () => {
  const log = context();
  inspectResponseLogJson(log, JSON.stringify({ error: { code: "usage_limit_reached", message: "secret upstream body" } }));
  const lines = finalWarnings(log, 429, "failed");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("status=429 type=unknown code=usage_limit_reached cause=rate-limit final=429");
  expect(lines[0]).not.toContain("secret upstream body");
});

test("a held quota refusal prints account_quota_retry, and the same 429 without that row code still prints unknown", () => {
  // The hold discards the upstream response, so no diagnostics are captured and only the row's own code names it.
  const held = finalWarnings({ ...context(), errorCode: "account_quota_retry" }, 429);
  expect(held).toHaveLength(1);
  expect(held[0]).toContain("status=429 type=unknown code=account_quota_retry cause=");
  const passedThrough = finalWarnings(context(), 429);
  expect(passedThrough).toHaveLength(1);
  expect(passedThrough[0]).toContain("status=429 type=unknown code=unknown cause=");
});

test("a usage-limit refusal from the pool logs its type and code instead of unknown", () => {
  const log = context();
  inspectResponseLogJson(log, JSON.stringify({ error: { type: "usage_limit_reached", code: "usage_limit_reached",
    message: "Rate limit exceeded. Try again in 300s" } }));
  const lines = finalWarnings(log, 429);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("status=429 type=usage_limit_reached code=usage_limit_reached cause=rate-limit final=429");
});

// infra#1230: codex-lb answers 200 and then streams its spent-pool refusal as a type with no code.
// The turn keeps the synthetic 502, which the status table alone reads as an upstream fault.
test.each([
  ["a failed terminal", { type: "response.failed", response: { error: { type: "usage_limit_reached", message: "The usage limit has been reached" } } }],
  ["a bare error frame", { type: "error", error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }],
])("a streamed quota refusal in %s is a rate limit, not an upstream fault", (_label, frame) => {
  const log = context();
  inspectResponseLogJson(log, JSON.stringify(frame));
  const lines = finalWarnings(log, 502, "failed");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("status=502 type=usage_limit_reached code=unknown cause=rate-limit final=502");
});

test("a genuine terminal replaces the quota hint a provisional bare error set", () => {
  const log = context();
  inspectResponseLogJson(log, JSON.stringify({ type: "error", error: { type: "usage_limit_reached" } }));
  inspectResponseLogJson(log, JSON.stringify({ type: "response.failed", response: { status: "failed",
    error: { type: "server_error", code: "server_is_overloaded", message: "genuine terminal" } } }));
  const lines = finalWarnings(log, httpStatusForRequestLogTerminal("failed", log), "failed");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("status=503");
  expect(lines[0]).toContain("cause=upstream-declined");
});

test("each failed attempt prints one line and a successful attempt prints none", () => {
  const log: RequestLogContext = {
    ...context(),
    attempts: [attemptRow(1, "prov-a", "model-a", 429), attemptRow(2, "prov-b", "model-b", 503), attemptRow(3, "prov-c", "model-c", 200)],
  };
  const lines = finalWarnings(log, 200);
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain("attempt=1 provider=prov-a model=model-a status=429");
  expect(lines[1]).toContain("attempt=2 provider=prov-b model=model-b status=503");
  expect(lines[1]).toContain("final=200");
  expect(lines[0]).not.toContain("terminal=true");
  expect(lines[1]).not.toContain("terminal=true");
});

test("multi-attempt failure marks only the final attempt terminal=true", () => {
  const log: RequestLogContext = {
    ...context(),
    attempts: [attemptRow(1, "prov-a", "model-a", 503), attemptRow(2, "prov-b", "model-b", 503), attemptRow(3, "prov-c", "model-c", 503)],
  };
  const lines = finalWarnings(log, 503, "failed");
  expect(lines).toHaveLength(3);
  expect(lines[0]).not.toContain("terminal=true");
  expect(lines[1]).not.toContain("terminal=true");
  expect(lines[2]).toContain("attempt=3");
  expect(lines[2]).toContain("terminal=true");
});

test("a client abort (499) is not an upstream failure", () => {
  const solo = finalWarnings(context(), 499);
  expect(solo).toEqual([]);
  const withAttempt: RequestLogContext = { ...context(), attempts: [attemptRow(1, "prov-a", "model-a", 499)] };
  expect(finalWarnings(withAttempt, 499)).toEqual([]);
  // A cancellation after failover still reports the attempt that failed before it.
  const afterFailover: RequestLogContext = {
    ...context(),
    attempts: [attemptRow(1, "prov-a", "model-a", 503), attemptRow(2, "prov-b", "model-b", 499)],
  };
  const lines = finalWarnings(afterFailover, 499);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("attempt=1 provider=prov-a model=model-a status=503");
  expect(lines[0]).toContain("final=499");
});

test("a credential-shaped or unsafe attribution value prints as unknown", () => {
  const credential = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
  const log: RequestLogContext = { model: credential, provider: "has space\nnewline" };
  const lines = finalWarnings(log, 503);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("provider=unknown model=unknown status=503");
  expect(lines[0]).not.toContain(credential);
});

for (const shape of ["error", "last_error", "response"] as const) {
  test.each([
    ["rate_limit_error", "rate_limit_exceeded", 429],
    ["rate_limit_error", "rate_limit_error", 429],
    ["server_error", "server_is_overloaded", 503],
    ["overloaded_error", "overloaded_error", 503],
    ["rate_limit_error", undefined, 429],
    ["overloaded_error", undefined, 503],
    // An unrecognized bare error records no status; combo preflight reads explicit event fields.
    ["server_error", "server_error", undefined],
    ["rate_limit_error", "unknown_code", undefined],
    ["server_error", undefined, undefined],
  ] as const)(`bare ${shape} class %s / %s maps status and retains original diagnostics`, (type, code, status) => {
    const log = context();
    const error = { type, code, message: "bounded diagnostic fixture" };
    inspectResponseLogJson(log, JSON.stringify({ type: "error",
      [shape]: shape === "response" ? { error } : error }));
    expect(log.terminalHttpStatus).toBe(status);
    expect(log.upstreamErrorType).toBe(type);
    expect(log.upstreamErrorCode).toBe(code);
    // A genuine terminal replaces provisional status while retaining the original diagnostics.
    inspectResponseLogJson(log, JSON.stringify({ type: "response.failed",
      response: { error: { type: "upstream_error", code: "upstream_server_error", message: "later terminal" } } }));
    expect(log.terminalHttpStatus).toBe(502);
    expect(log.upstreamErrorType).toBe(type);
    expect(log.upstreamErrorCode).toBe(code ?? "upstream_server_error");
  });
}

test.each(["rate_limit_exceeded", "rate_limit_error", "server_is_overloaded", "overloaded_error", "server_error"])(
  "flat bare error %s maps by code without recording its event discriminator as a class", code => {
    const log = context();
    inspectResponseLogJson(log, JSON.stringify({ type: "error", code, message: "diagnostic fixture" }));
    expect(log.terminalHttpStatus).toBe(code.startsWith("rate_limit") ? 429 : code === "server_error" ? undefined : 503);
    expect(log.upstreamErrorCode).toBe(code);
    expect(log.upstreamErrorType).toBeUndefined();
  },
);

test("bare policy refusals retain precedence over a rate-limit type", () => {
  const log = context();
  inspectResponseLogJson(log, JSON.stringify({ type: "error",
    error: { type: "rate_limit_error", code: "cyber_policy", message: "blocked by upstream policy" } }));
  expect(log.terminalHttpStatus).toBe(400);
  expect(log.upstreamErrorCode).toBe("cyber_policy");
});

test.each(["", "bad type", "secret\nvalue", "x".repeat(129), { unsafe: "type" }])(
  "upstream error types obey the diagnostic token bounds: %p", type => {
    const log = context();
    inspectResponseLogJson(log, JSON.stringify({ type: "error", error: { type, message: "diagnostic fixture" } }));
    expect(log.upstreamErrorType).toBeUndefined();
  },
);

test("upstream error type records only a known class and keeps the first one", () => {
  const log = context();
  inspectResponseLogJson(log, JSON.stringify({ error: { type: "x".repeat(128) } }));
  expect(log.upstreamErrorType).toBeUndefined();
  inspectResponseLogJson(log, JSON.stringify({ error: { type: "server_error" } }));
  inspectResponseLogJson(log, JSON.stringify({ error: { type: "rate_limit_error" } }));
  expect(log.upstreamErrorType).toBe("server_error");
});

test("an opaque configured credential echoed as the error type is never recorded", () => {
  const fixture = "private-provider-key-" + "G".repeat(32);
  const log = context();
  let row: RequestLogEntry | undefined;
  inspectResponseLogJson(log, JSON.stringify({ error: { type: fixture, message: "fixture" } }));
  addFinalRequestLog("probe", Date.now(), log, 503, undefined, entry => { row = entry; });
  expect(log.upstreamErrorType).toBeUndefined();
  expect(JSON.stringify(row)).not.toContain(fixture);
});

test("an unrecognized bare top-level code is never recorded as a diagnostic", () => {
  const fixture = "private-provider-key-" + "H".repeat(32);
  const log = context();
  let row: RequestLogEntry | undefined;
  inspectResponseLogJson(log, JSON.stringify({ type: "error", code: fixture, message: "fixture" }));
  addFinalRequestLog("probe", Date.now(), log, 502, undefined, entry => { row = entry; });
  expect(log.upstreamErrorCode).toBeUndefined();
  expect(JSON.stringify(row)).not.toContain(fixture);
});


test("final request rows expose original upstream error type, code, request id and mapped status", () => {
  const log = context();
  noteUpstreamRequestId(log, new Headers({ "openai-request-id": "req_diagnostic_fixture" }));
  inspectResponseLogJson(log, JSON.stringify({ type: "error",
    error: { type: "overloaded_error", code: "overloaded_error", message: "capacity unavailable" } }));
  const rows: RequestLogEntry[] = [];
  addFinalRequestLog("diagnostic-fixture", Date.now(), log, httpStatusForRequestLogTerminal("failed", log),
    { terminalStatus: "failed", closeReason: "terminal" }, entry => rows.push(entry));
  expect(rows).toHaveLength(1);
  expect(rows[0]!.status).toBe(503);
  // The deployment line keeps the sanitized upstream diagnostics on the row beside the closed condition.
  expect(rows[0]!.upstreamErrorType).toBe("overloaded_error");
  expect(rows[0]!.upstreamErrorCode).toBe("overloaded_error");
  expect(rows[0]!.upstreamRequestId).toBe("req_diagnostic_fixture");
  expect(rows[0]!.upstreamCondition).toBe("upstream_unavailable");
  expect(logs.lines("warn").filter(line => /level=warn upstream failure .*status=503 type=overloaded_error code=overloaded_error cause=upstream-declined .*upstream_request_id=req_diagnostic_fixture/.test(line))).toHaveLength(1);
});

test("server warnings retain recognized upstream codes without provider text", () => {
  const log = context();
  inspectResponseLogJson(log, JSON.stringify({ type: "response.failed", response: {
    error: { type: "server_error", code: "bridge_previous_response_not_found", message: "private fixture detail" },
  } }));
  addFinalRequestLog("bridge-fixture", Date.now(), log, 502, { terminalStatus: "failed", closeReason: "terminal" }, () => {});
  const warnings = logs.lines("warn").filter(line => line.includes("request=bridge-fixture "));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(" first_upstream_code=bridge_previous_response_not_found ");
  expect(warnings[0]).not.toContain("private fixture detail");
});

// #6740: the Codex WebSocket wraps a backend failure as {type:"error", status|status_code, error}.
// The native client maps that status; the canonical log path used to drop it and write 502.
const wrappedError = (fields: Record<string, unknown>, error: Record<string, unknown> = {
  type: "server_error", code: "server_error", message: "An error occurred while processing your request.",
}) => JSON.stringify({ type: "error", ...fields, error });

test.each([
  [{ status: 503 }, 503],
  [{ status_code: 503 }, 503],
  [{ status: 500 }, 500],
  [{ status_code: 504 }, 504],
])("a bare error keeps the server status its WebSocket wrapper states (%o)", (fields, status) => {
  const log = context();
  inspectResponseLogJson(log, wrappedError(fields));
  expect(log.terminalHttpStatus).toBe(status);
  // Provisional, like every bare-error status: a genuine terminal still replaces it.
  inspectResponseLogJson(log, JSON.stringify({ type: "response.failed",
    response: { error: { type: "upstream_error", code: "upstream_server_error", message: "later terminal" } } }));
  expect(log.terminalHttpStatus).toBe(502);
});

test.each([
  ["a client status", { status: 429 }],
  ["a not-found status", { status_code: 404 }],
  ["a numeric string", { status: "503" }],
  ["a fractional number", { status: 503.5 }],
  ["both aliases", { status: 503, status_code: 503 }],
  ["an alias outside the wrapper contract", { http_status: 503 }],
  ["no wrapper status", {}],
] as const)("a bare error with %s records no wrapper status", (_label, fields) => {
  const log = context();
  inspectResponseLogJson(log, wrappedError(fields));
  expect(log.terminalHttpStatus).toBeUndefined();
});

test("a nested error status is not the wrapper status", () => {
  const log = context();
  inspectResponseLogJson(log, wrappedError({}, { type: "server_error", code: "server_error", status: 503, message: "nested" }));
  expect(log.terminalHttpStatus).toBeUndefined();
});

test("a recognized class outranks the wrapper status", () => {
  const log = context();
  inspectResponseLogJson(log, wrappedError({ status: 500 }, { type: "server_error", code: "server_is_overloaded", message: "busy" }));
  expect(log.terminalHttpStatus).toBe(503);
});

test("a wrapped 503 reaches the final row as an upstream overload instead of a generic 502", () => {
  const log = context();
  inspectResponseLogJson(log, wrappedError({ status: 503 }));
  const rows: RequestLogEntry[] = [];
  addFinalRequestLog("wrapped-fixture", Date.now(), log, httpStatusForRequestLogTerminal("failed", log),
    { terminalStatus: "failed", closeReason: "terminal" }, entry => rows.push(entry));
  expect(rows[0]!.status).toBe(503);
  expect(rows[0]!.errorCode).toBe("server_is_overloaded");
  expect(rows[0]!.failureCause).toBe("upstream-declined");
  expect(rows[0]!.upstreamErrorCode).toBe("server_error");
  // Same transient class as the 502 it replaces: account health and rotation do not move.
  expect(classifyCodexUpstreamOutcome(503)).toBe(classifyCodexUpstreamOutcome(502));
});

test("an explicit unknown code outranks a recognized class in a lower-priority envelope", () => {
  const log = context();
  inspectResponseLogJson(log, JSON.stringify({ type: "error",
    error: { type: "server_error", code: "unknown_code", message: "transport diagnostic" },
    response: { error: { type: "rate_limit_error", code: "rate_limit_exceeded" } } }));
  expect(log.terminalHttpStatus).toBeUndefined();
  expect(log.upstreamErrorType).toBe("server_error");
  expect(log.upstreamErrorCode).toBe("unknown_code");
});


test.each([
  ["rate_limit_error", "rate_limit_exceeded", 429, "server_error", "server_is_overloaded", 503, "transient"],
  ["server_error", "server_is_overloaded", 503, "invalid_request_error", "invalid_prompt", 400, "caller"],
] as const)("bare %s / %s is provisional until genuine %s", (bareType, bareCode, bareStatus, terminalType, terminalCode, terminalStatus, healthClass) => {
  const log = context();
  inspectResponseLogJson(log, JSON.stringify({ type: "error", error: { type: bareType, code: bareCode } }));
  expect(log.terminalHttpStatus).toBe(bareStatus);
  const error = { type: terminalType, code: terminalCode };
  inspectResponseLogJson(log, JSON.stringify({ type: "response.failed", response: { error } }));
  expect(log.terminalHttpStatus).toBe(terminalStatus);
  expect(log.terminalHttpStatus).toBe(httpStatusFromTerminalError(error));
  const classifierInput = httpStatusForRequestLogTerminal("failed", log);
  expect(classifierInput).toBe(terminalStatus);
  expect(classifyCodexUpstreamOutcome(classifierInput)).toBe(healthClass);
  expect(classifyCodexUpstreamOutcome(log.terminalHttpStatus!)).not.toBe("quota");
});

test.each(["response.completed", "response.incomplete"])("%s clears provisional quota evidence before pool classification", type => {
  const log = context();
  inspectResponseLogJson(log, JSON.stringify({ type: "error", error: { code: "rate_limit_exceeded" } }));
  expect(log.terminalHttpStatus).toBe(429);
  inspectResponseLogJson(log, JSON.stringify({ type, response: { incomplete_details: { reason: "max_output_tokens" } } }));
  expect(log.terminalHttpStatus).not.toBe(429);
  expect(httpStatusForRequestLogTerminal(type === "response.completed" ? "completed" : "incomplete", log)).toBe(200);
  // Late bare errors cannot reinstate quota evidence after a genuine terminal.
  inspectResponseLogJson(log, JSON.stringify({ type: "error", error: { code: "rate_limit_exceeded" } }));
  expect(log.terminalHttpStatus).not.toBe(429);
});

test("a bare rate limit with no genuine terminal remains quota input", () => {
  const log = context();
  inspectResponseLogJson(log, JSON.stringify({ type: "error", error: { code: "rate_limit_exceeded" } }));
  expect(httpStatusForRequestLogTerminal("failed", log)).toBe(429);
  expect(classifyCodexUpstreamOutcome(log.terminalHttpStatus!)).toBe("quota");
});

test("genuine success clears the provisional policy error code", () => {
  const log = context();
  inspectResponseLogJson(log, JSON.stringify({ type: "error", error: { code: "cyber_policy" } }));
  expect(log.terminalErrorCode).toBe("cyber_policy");
  inspectResponseLogJson(log, JSON.stringify({ type: "response.completed", response: { status: "completed" } }));
  expect(log.terminalHttpStatus).toBeUndefined();
  expect(log.terminalErrorCode).toBeUndefined();
});

for (const field of ["error", "last_error", "response"] as const) {
  test(`credential-shaped ${field} type and code never reach the final log row or warning`, () => {
    const fixture = "sk-" + "A".repeat(48);
    const envelope = { type: fixture, code: fixture, message: "fixture" };
    const payload = field === "response" ? { response: { error: envelope } } : { [field]: envelope };
    const log = context();
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = ((line: string) => { warnings.push(String(line)); }) as typeof console.warn;
    let row: RequestLogEntry | undefined;
    try {
      noteUpstreamRequestId(log, new Headers({ "x-request-id": fixture }));
      inspectResponseLogJson(log, JSON.stringify(payload));
      addFinalRequestLog("probe", Date.now(), log, 502, undefined, entry => { row = entry; });
    } finally {
      console.warn = warn;
    }
    expect(log.upstreamErrorType).toBeUndefined();
    expect(log.upstreamErrorCode).toBeUndefined();
    expect(log.upstreamRequestId).toBeUndefined();
    expect(JSON.stringify(row)).not.toContain(fixture);
    expect(warnings.join("\n")).not.toContain(fixture);
  });
}

// ---- #6911: sent-credential registry (private instances; no global state) ----
const noConfigured = { complete: true, matches: () => false };
describe("outbound credential registry", () => {
  test("credential-named headers match at any length; other headers only at 8+ chars; correlation and attribution ids are skipped unless configured", () => {
    const reg = new OutboundCredentialRegistry();
    reg.remember({
      "X-Gateway-Credential": "gw-short", "content-api-key": "cak-1", "x-gateway-request-id": "gw-req-opaque-1",
      "x-request-id": "req_client_123", "x-correlation-id": "corr_client_123", "x-codex-turn-metadata": "tokens",
      "x-user-id": "infra:probe-1002", "x-lgw-cache-key": "claude-oc:conv-1",
      "x-lgw-client-host": "laptop-1", "x-lgw-client-address": "127.0.0.1",
    });
    for (const value of ["gw-short", "cak-1", "gw-req-opaque-1"]) expect(reg.matches(value)).toBe(true);
    for (const value of ["req_client_123", "corr_client_123", "tokens", "infra:probe-1002", "claude-oc:conv-1", "laptop-1", "127.0.0.1"]) {
      expect(reg.matches(value)).toBe(false);
    }

    const configured = new OutboundCredentialRegistry();
    configured.remember(
      {
        "x-user-id": "cfg-user-secret", "x-lgw-cache-key": "cfg-cache-secret", "x-correlation-id": "cfg-corr-secret",
        "x-lgw-client-host": "cfg-host-secret", "x-lgw-client-address": "cfg-addr-secret",
      },
      {
        "X-User-ID": "cfg-user-secret", "X-LGW-Cache-Key": "cfg-cache-secret", "X-Correlation-ID": "cfg-corr-secret",
        "X-LGW-Client-Host": "cfg-host-secret", "X-LGW-Client-Address": "cfg-addr-secret",
      },
    );
    for (const value of ["cfg-user-secret", "cfg-cache-secret", "cfg-corr-secret", "cfg-host-secret", "cfg-addr-secret"]) {
      expect(configured.matches(value)).toBe(true);
    }
  });
  test("compound values register every part a server could authenticate with", () => {
    expect(credentialComponents("Token opaque-part-1")).toEqual(["Token opaque-part-1", "opaque-part-1"]);
    expect(credentialComponents('Digest username="u1", response="r-value"')).toContain("r-value");
    // RFC 9110 auth-param allows whitespace around "=" and quoted strings with quoted-pairs.
    expect(credentialComponents('Digest username = "u1", response = "r sp\\"q-0123456789"')).toContain('r sp"q-0123456789');
    expect(credentialComponents("Basic dXNlcjpwYXNzd29yZA==")).not.toContain("=");
    expect(credentialComponents("  ")).toEqual([]);
    expect(credentialComponents('a="unclosed b=after-0123')).toContain("after-0123");
    expect(credentialComponents('a="x\\\\" b="after-quoted"')).toContain("after-quoted");
  });
  test("parameter extraction stays linear on megabyte header values", () => {
    const mib = 1 << 20;
    const started = performance.now();
    for (const value of ["t".repeat(mib), `a="${"t".repeat(mib)}`, 'a="'.repeat(mib / 3), "k=".repeat(mib / 2)]) credentialComponents(value);
    // A quadratic scan of these inputs takes minutes; linear extraction finishes well inside this bound.
    expect(performance.now() - started).toBeLessThan(5_000);
    const reg = new OutboundCredentialRegistry();
    reg.remember({ "x-gateway-credential": "Token opaque-part-1" });
    expect(reg.matches("opaque-part-1")).toBe(true);
    expect(reg.matches("Token")).toBe(false);
  });
  test("authorization registers the full value and the token; standard Basic also registers its parts", () => {
    const reg = new OutboundCredentialRegistry();
    reg.remember(new Headers({ Authorization: "Bearer opaque-token-1", "proxy-authorization": "Basic " + btoa("user1:pass-value") }));
    for (const value of ["opaque-token-1", "Bearer opaque-token-1", "user1", "pass-value"]) expect(reg.matches(value)).toBe(true);
    const raw = new OutboundCredentialRegistry();
    raw.remember({ authorization: "Basic key-key" });
    expect(raw.matches("key-key")).toBe(true);
    expect(raw.matches("key")).toBe(false);
  });
  test("cookie values are registered individually and empty values are ignored", () => {
    const reg = new OutboundCredentialRegistry();
    reg.remember({ cookie: "a=cookie-one; b=cookie-two", "x-empty": "" });
    expect(reg.matches("cookie-one")).toBe(true);
    expect(reg.matches("cookie-two")).toBe(true);
    expect(reg.matches("")).toBe(false);
  });
  test("exact match at any length, substring only for credentials of 8 chars or more", () => {
    const reg = new OutboundCredentialRegistry();
    reg.remember({ "x-api-key": "k", "x-secret-b": "sevenc7", "x-secret-c": "abcDEF78" });
    expect(reg.matches("k")).toBe(true);
    expect(reg.matches("sevenc7")).toBe(true);
    expect(reg.matches("xxsevenc7xx")).toBe(false);
    expect(reg.matches("failed_abcDEF78_retry")).toBe(true);
    const cls = new OutboundCredentialRegistry();
    cls.remember({ "x-api-key": "server_error" });
    expect(diagnosticValueAllowed("server_error", cls, noConfigured)).toBe(false);
  });
  test("strict entry and byte bounds evict in LRU order and mark coverage incomplete", () => {
    const reg = new OutboundCredentialRegistry({ maxEntries: 2 });
    reg.remember({ "x-secret-1": "value-one" });
    reg.remember({ "x-secret-2": "value-two" });
    reg.remember({ "x-secret-1": "value-one" });
    expect(reg.complete()).toBe(true);
    reg.remember({ "x-secret-3": "value-three" });
    expect(reg.complete()).toBe(false);
    expect(reg.matches("value-two")).toBe(false);
    expect(reg.matches("value-one")).toBe(true);
    const bytes = new OutboundCredentialRegistry({ maxBytes: 10 });
    bytes.remember({ "x-secret-1": "123456" });
    bytes.remember({ "x-secret-2": "abcdef" });
    expect(bytes.complete()).toBe(false);
    const big = new OutboundCredentialRegistry({ maxValueBytes: 4 });
    big.remember({ "x-secret-1": "12345" });
    expect(big.complete()).toBe(false);
    expect(big.matches("12345")).toBe(false);
  });
  test("high-cardinality metadata churn never disables diagnostics", () => {
    const reg = new OutboundCredentialRegistry({ maxEntries: 4 });
    reg.remember({ authorization: "Bearer churn-bearer-1" });
    for (let turn = 0; turn < 50; turn++) reg.remember({ "x-codex-turn-state": `turn-state-${turn}-opaque`, session_id: `session-${turn}-opaque` });
    expect(reg.complete()).toBe(true);
    expect(reg.matches("churn-bearer-1")).toBe(true);
    expect(diagnosticValueAllowed("req_safe_after_churn", reg, noConfigured)).toBe(true);
  });
  test("configured coverage gaps fail closed for every field", () => {
    const reg = new OutboundCredentialRegistry();
    expect(diagnosticValueAllowed("server_error", reg, { complete: false, matches: () => false })).toBe(false);
    expect(diagnosticValueAllowed("server_error", reg, { complete: true, matches: value => value === "server_error" })).toBe(false);
    expect(diagnosticValueAllowed("server_error", reg, noConfigured)).toBe(true);
  });
  test("Request headers without init are read case-insensitively", () => {
    const reg = new OutboundCredentialRegistry();
    reg.remember(new Request("https://upstream.invalid/x", { headers: { "X-Api-Key": "request-key-value" } }).headers);
    expect(reg.matches("request-key-value")).toBe(true);
  });
});

describe("diagnostic wiring against a swapped registry", () => {
  test("a value captured before eviction is dropped from later warnings and the row, the type included; status remains", () => {
    const reg = new OutboundCredentialRegistry({ maxEntries: 1 });
    const restore = setOutboundCredentialRegistryForTests(reg);
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = ((line: string) => { warnings.push(String(line)); }) as typeof console.warn;
    let row: RequestLogEntry | undefined;
    try {
      const log = context();
      inspectResponseLogJson(log, JSON.stringify({ type: "error", error: { type: "overloaded_error", code: "opaque_code_value", message: "x" } }));
      expect(log.upstreamErrorCode).toBe("opaque_code_value");
      const statusBefore = httpStatusForRequestLogTerminal("failed", log);
      reg.remember({ "x-secret-1": "first-value" });
      reg.remember({ "x-secret-2": "second-value" });
      expect(reg.complete()).toBe(false);
      warnings.length = 0;
      noteUpstreamRequestId(log, new Headers({ "x-request-id": "req_later" }));
      addFinalRequestLog("wiring", Date.now(), log, httpStatusForRequestLogTerminal("failed", log), undefined, entry => { row = entry; });
      // The failure line still prints, but an evicted-registry snapshot cannot vouch for any value.
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("provider=unknown model=unknown");
      expect(warnings[0]).toContain("type=unknown code=unknown");
      expect(warnings[0]).not.toMatch(/overloaded_error|opaque_code_value|req_later/);
      expect(log.upstreamRequestId).toBeUndefined();
      expect(row!.upstreamErrorCode).toBeUndefined();
      // A closed vocabulary does not prove an evicted credential was not also a class name.
      expect(row!.upstreamErrorType).toBeUndefined();
      expect(row!.status).toBe(statusBefore);
    } finally {
      console.warn = warn;
      restore();
    }
  });
  test("an incomplete registry fails closed for new code, request id and type", () => {
    const reg = new OutboundCredentialRegistry({ maxValueBytes: 1 });
    reg.remember({ "x-secret-1": "too-long" });
    const restore = setOutboundCredentialRegistryForTests(reg);
    const warn = console.warn;
    console.warn = (() => {}) as typeof console.warn;
    try {
      const log = context();
      noteUpstreamRequestId(log, new Headers({ "x-request-id": "req_safe" }));
      inspectResponseLogJson(log, JSON.stringify({ error: { type: "server_error", code: "server_error" } }));
      expect(log.upstreamRequestId).toBeUndefined();
      expect(log.upstreamErrorCode).toBeUndefined();
      expect(log.upstreamErrorType).toBeUndefined();
    } finally {
      console.warn = warn;
      restore();
    }
  });
});

// ---- #6911 regression block: base-compatible (imports only modules that exist before the fix) ----
const secret = (label: string): string => `opaque-${label}-${randomBytes(16).toString("hex")}`;
let regHome: string;
let regRelease: (() => void) | undefined;
const regPreviousHome = process.env.OPENCODEX_HOME;
describe("sent credentials echoed into upstream diagnostics", () => {
  beforeEach(() => {
    regHome = mkdtempSync(join(tmpdir(), "ocx-cred-echo-"));
    process.env.OPENCODEX_HOME = regHome;
    regRelease = acquireOwnedSpendHome();
  });
  afterEach(() => {
    regRelease?.();
    if (regPreviousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = regPreviousHome;
    removeTreeWithRetry(regHome);
  });

  /** Echo the credential that actually arrived in `header` into the requested diagnostic slot. */
  const echoingExecutor = (slot: string, header: (headers: Headers) => string | null) => (async (_url, init) => {
    const sent = header(new Headers(init?.headers)) ?? "";
    const envelope = { type: "server_error", code: sent, message: "fixture" };
    const body = slot === "last_error" ? { last_error: envelope } : slot === "response" ? { response: { error: envelope } } : { error: envelope };
    const responseHeaders: Record<string, string> = slot === "openai-request-id" ? { "openai-request-id": sent } : { "x-request-id": sent };
    return Response.json(body, { status: 503, headers: responseHeaders });
  }) as typeof fetch;
  const bearer = (headers: Headers) => headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null;
  const run = async (provider: Record<string, unknown>, extraProviders: Record<string, unknown> = {}) => {
    const config = { port: 0, defaultProvider: "echo", providers: { echo: { adapter: "openai-responses", authMode: "key",
      baseUrl: "https://upstream.invalid/v1", models: ["fixture-model"], defaultModel: "fixture-model", ...provider }, ...extraProviders } } as unknown as OcxConfig;
    await saveConfig(config);
    const log: RequestLogContext = { model: "", provider: "" };
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = ((line: string) => { warnings.push(String(line)); }) as typeof console.warn;
    let row: RequestLogEntry | undefined;
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "echo/fixture-model", input: "hello", stream: false }) }), config, log);
      await response.text().catch(() => "");
      addFinalRequestLog("echo", Date.now(), log, 503, undefined, entry => { row = entry; });
    } finally {
      console.warn = warn;
    }
    return { log, row: JSON.stringify(row ?? {}), warnings: warnings.join("\n") };
  };
  const expectMasked = (value: string, result: { log: RequestLogContext; row: string; warnings: string }) => {
    expect(`${result.log.upstreamErrorCode ?? ""} ${result.log.upstreamRequestId ?? ""}`).not.toContain(value);
    expect(result.row).not.toContain(value);
    expect(result.warnings).not.toContain(value);
  };
  const recording = (name: string, received: string[], transform: (value: string) => string = value => value) =>
    (headers: Headers) => {
      const value = headers.get(name);
      if (value) received.push(value);
      return value === null ? null : transform(value);
    };

  for (const name of ["Content-Api-Key", "X-Gateway-Request-Id"]) {
    test(`a configured credential in a ${name} header is masked whatever its name`, async () => {
      const value = secret("named");
      const received: string[] = [];
      const result = await run({ apiKey: secret("unused"), headers: { [name]: value }, fetch: echoingExecutor("error", recording(name, received)) });
      expect(received).toContain(value);
      expectMasked(value, result);
    });
  }

  test("the bare token of a compound configured credential echoed back is masked", async () => {
    const token = secret("compound");
    const received: string[] = [];
    const result = await run({ apiKey: secret("unused"), headers: { "X-Gateway-Credential": `Token ${token}` },
      fetch: echoingExecutor("error", recording("x-gateway-credential", received, value => value.replace(/^Token\s+/, ""))) });
    expect(received).toContain(`Token ${token}`);
    expectMasked(token, result);
  });

  for (const framing of ["compact", "spaced"]) {
    test(`a ${framing} quoted digest parameter echoed back is masked`, async () => {
      const response = randomBytes(16).toString("hex");
      const header = framing === "spaced" ? `Digest username = "u1", response = "${response}"` : `Digest username="u1", response="${response}"`;
      const received: string[] = [];
      const result = await run({ apiKey: secret("unused"), headers: { "X-Gateway-Credential": header },
        fetch: echoingExecutor("error", recording("x-gateway-credential", received, value => /response\s*=\s*"([^"]*)"/.exec(value)?.[1] ?? "")) });
      expect(received).toContain(header);
      expectMasked(response, result);
    });
  }

  test("a configured credential echoed before this process ever sent it is masked", async () => {
    const otherKey = secret("never-sent");
    const sent: string[] = [];
    const result = await run({ apiKey: secret("active"), fetch: echoingExecutor("error", headers => {
      sent.push(bearer(headers) ?? "");
      return otherKey;
    }) }, { other: { adapter: "openai-responses", authMode: "key", baseUrl: "https://other.invalid/v1", apiKey: otherKey,
      apiKeyPool: [{ id: "o", key: otherKey }], models: ["fixture-model"], defaultModel: "fixture-model" } });
    expect(sent.length).toBeGreaterThan(0);
    expect(sent).not.toContain(otherKey);
    expectMasked(otherKey, result);
  });

  test("an OAuth token from the credential store is masked before it is ever sent", async () => {
    const { saveCredential } = await import("../../src/oauth/store");
    const access = secret("oauth-unsent");
    const refresh = secret("oauth-refresh");
    await saveCredential("github-copilot", { access, refresh, expires: Date.now() + 3_600_000, accountId: "u", source: "oauth" });
    for (const value of [access, refresh]) {
      const log = context();
      inspectResponseLogJson(log, JSON.stringify({ error: { type: "server_error", code: value } }));
      noteUpstreamRequestId(log, new Headers({ "x-request-id": value }));
      expect(`${log.upstreamErrorCode ?? ""} ${log.upstreamRequestId ?? ""}`).not.toContain(value);
    }
  });

  test("a short credential inside a decorated diagnostic is masked", async () => {
    const short = "abcDEF789";
    const result = await run({ apiKey: short, fetch: echoingExecutor("error", headers => `failed_${bearer(headers)}_retry`) });
    expectMasked(short, result);
  });

  test("a per-turn header carried in a reused WebSocket frame instead of the upgrade is registered", async () => {
    const { setCodexWsReuseAcrossTurns } = await import("../../src/config/codex-ws-reuse-setting");
    const turnSecret = secret("ws-frame");
    const unregister = registerUpstreamRewriter("ws-frame-fixture", target => {
      if (target.transport === "websocket") target.url = "ws://127.0.0.1:1/backend-api/codex/responses";
    });
    setCodexWsReuseAcrossTurns(true);
    try {
      const init = streamingInit();
      (init.headers as Record<string, string>)["x-codex-turn-state"] = turnSecret;
      const response = await codexWsUpstreamFetch("https://chatgpt.com/backend-api/codex/responses", init,
        (async () => new Response("fallback", { status: 500 })) as typeof fetch);
      await response.text().catch(() => "");
      const log = context();
      inspectResponseLogJson(log, JSON.stringify({ error: { type: "server_error", code: turnSecret } }));
      noteUpstreamRequestId(log, new Headers({ "x-request-id": turnSecret }));
      expect(`${log.upstreamErrorCode ?? ""} ${log.upstreamRequestId ?? ""}`).not.toContain(turnSecret);
    } finally {
      setCodexWsReuseAcrossTurns(false);
      unregister();
    }
  });

  for (const slot of ["error", "last_error", "response", "openai-request-id"]) {
    test(`a key-auth credential echoed in ${slot} never reaches the context, row or warning`, async () => {
      const key = secret("key");
      const { log, row, warnings } = await run({ apiKey: key, fetch: echoingExecutor(slot, bearer) });
      expect(`${log.upstreamErrorCode ?? ""} ${log.upstreamRequestId ?? ""}`).not.toContain(key);
      expect(row).not.toContain(key);
      expect(warnings).not.toContain(key);
    });
  }

  test("an apiKeyPool member echoed back is masked", async () => {
    const a = secret("pool-a");
    const b = secret("pool-b");
    const { log, row } = await run({ apiKey: a, apiKeyPool: [{ id: "a", key: a }, { id: "b", key: b }], fetch: echoingExecutor("error", bearer) });
    for (const key of [a, b]) {
      expect(`${log.upstreamErrorCode ?? ""} ${log.upstreamRequestId ?? ""}`).not.toContain(key);
      expect(row).not.toContain(key);
    }
  });

  test("an operator-configured arbitrary header echoed back is masked", async () => {
    const gateway = secret("gateway");
    const { log, row } = await run({ apiKey: secret("unused"), headers: { "x-gateway-credential": gateway },
      fetch: echoingExecutor("error", headers => headers.get("x-gateway-credential")) });
    expect(`${log.upstreamErrorCode ?? ""} ${log.upstreamRequestId ?? ""}`).not.toContain(gateway);
    expect(row).not.toContain(gateway);
  });

  test("a plugin-added HTTP credential echoed back is masked", async () => {
    const pluginSecret = secret("plugin-http");
    const unregister = registerUpstreamRewriter("cred-fixture", target => { target.headers.set("x-plugin-credential", pluginSecret); });
    try {
      const { log, row } = await run({ apiKey: secret("unused"), fetch: echoingExecutor("error", headers => headers.get("x-plugin-credential")) });
      expect(`${log.upstreamErrorCode ?? ""} ${log.upstreamRequestId ?? ""}`).not.toContain(pluginSecret);
      expect(row).not.toContain(pluginSecret);
    } finally {
      unregister();
    }
  });

  test("a value captured before its credential is sent is dropped from later warnings and the row", async () => {
    const late = secret("late");
    const log = context();
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = ((line: string) => { warnings.push(String(line)); }) as typeof console.warn;
    let row: RequestLogEntry | undefined;
    try {
      inspectResponseLogJson(log, JSON.stringify({ error: { type: "server_error", code: late } }));
      const send = providerFetch({ adapter: "openai-responses", authMode: "key", apiKey: late, baseUrl: "https://upstream.invalid/v1",
        fetch: (async () => new Response("{}", { status: 200 })) as typeof fetch } as never);
      await (await send("https://upstream.invalid/v1/responses", { method: "POST", headers: { authorization: `Bearer ${late}` }, body: "{}" })).text();
      warnings.length = 0;
      noteUpstreamRequestId(log, new Headers({ "x-request-id": "req_after_send" }));
      addFinalRequestLog("late", Date.now(), log, 502, undefined, entry => { row = entry; });
    } finally {
      console.warn = warn;
    }
    expect(warnings.join("\n")).not.toContain(late);
    expect(JSON.stringify(row ?? {})).not.toContain(late);
  });

  test("a plugin-rewritten WebSocket dial credential is registered before the session and fallback", async () => {
    const wsSecret = secret("plugin-ws");
    const bearerSecret = secret("ws-bearer");
    const unregister = registerUpstreamRewriter("ws-cred-fixture", target => {
      if (target.transport !== "websocket") return;
      target.headers.set("x-plugin-ws-credential", wsSecret);
      target.url = "ws://127.0.0.1:1/backend-api/codex/responses";
    });
    try {
      const init = streamingInit();
      (init.headers as Record<string, string>).authorization = `Bearer ${bearerSecret}`;
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await codexWsUpstreamFetch("https://chatgpt.com/backend-api/codex/responses", init,
          (async () => new Response("fallback", { status: 500 })) as typeof fetch);
        await response.text().catch(() => "");
      }
      for (const value of [wsSecret, bearerSecret]) {
        const log = context();
        inspectResponseLogJson(log, JSON.stringify({ error: { type: "server_error", code: value } }));
        noteUpstreamRequestId(log, new Headers({ "x-request-id": value }));
        expect(`${log.upstreamErrorCode ?? ""} ${log.upstreamRequestId ?? ""}`).not.toContain(value);
      }
    } finally {
      unregister();
    }
  });

test("OAuth bearers of a reselected account (custom executor, 429 rotation) are both masked", async () => {
    const { saveCredential, getAccountSet, setActiveAccount } = await import("../../src/oauth/store");
    const tokens = { a: secret("oauth-a"), b: secret("oauth-b") };
    for (const account of ["a", "b"] as const) await saveCredential("github-copilot", {
      access: tokens[account], refresh: `refresh-${account}`, expires: Date.now() + 3_600_000,
      accountId: account, apiBaseUrl: `https://${account}.copilot.invalid`, source: "oauth",
    });
    const rows = getAccountSet("github-copilot")!.accounts;
    await setActiveAccount("github-copilot", rows.find(row => row.credential.accountId === "a")!.id);
    const seen: string[] = [];
    const executor = (async (url, init) => {
      const path = new URL(String(url)).pathname;
      const token = bearer(new Headers(init?.headers)) ?? "";
      if (path === "/models") return Response.json({ data: [{ id: "gpt-4o", model_picker_enabled: true, supported_endpoints: ["/chat/completions"] }] });
      seen.push(token);
      return Response.json({ error: { type: "server_error", code: token, message: "fixture" } },
        { status: seen.length === 1 ? 429 : 503, headers: { "x-request-id": token, "retry-after": "1" } });
    }) as typeof fetch;
    const config = { port: 0, defaultProvider: "github-copilot", providers: { "github-copilot": {
      adapter: "openai-chat", authMode: "oauth", baseUrl: "https://api.githubcopilot.com", models: ["gpt-4o"],
      defaultModel: "gpt-4o", selectedModels: ["gpt-4o"], fetch: executor,
    } }, oauthAccountFailover: { enabled: true } } as unknown as OcxConfig;
    await saveConfig(config);
    const log: RequestLogContext = { model: "", provider: "" };
    const warn = console.warn;
    console.warn = (() => {}) as typeof console.warn;
    let row: RequestLogEntry | undefined;
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "github-copilot/gpt-4o", input: "hello", stream: false }) }), config, log);
      await response.text().catch(() => "");
      addFinalRequestLog("oauth", Date.now(), log, 503, undefined, entry => { row = entry; });
    } finally {
      console.warn = warn;
    }
    expect(seen).toContain(tokens.a);
    expect(seen).toContain(tokens.b);
    for (const token of Object.values(tokens)) {
      expect(`${log.upstreamErrorCode ?? ""} ${log.upstreamRequestId ?? ""}`).not.toContain(token);
      expect(JSON.stringify(row ?? {})).not.toContain(token);
      // The chat path does not record raw upstream codes itself, so prove registration directly:
      // both bearers this request actually sent, before and after reselection, are refused later.
      const later = context();
      inspectResponseLogJson(later, JSON.stringify({ error: { type: "server_error", code: token } }));
      noteUpstreamRequestId(later, new Headers({ "x-request-id": token }));
      expect(`${later.upstreamErrorCode ?? ""} ${later.upstreamRequestId ?? ""}`).not.toContain(token);
    }
  });

  test("safe diagnostics are still recorded after credentials were refused", async () => {
    const key = secret("before-safe");
    await run({ apiKey: key, fetch: echoingExecutor("error", bearer) });
    const log = context();
    noteUpstreamRequestId(log, new Headers({ "x-request-id": "req_safe" }));
    inspectResponseLogJson(log, JSON.stringify({ error: { type: "server_error", code: "server_error" } }));
    expect(log.upstreamRequestId).toBe("req_safe");
    expect(log.upstreamErrorCode).toBe("server_error");
  });
});

// ---- #6911: configured credential source (private home per test; no global registry state) ----
describe("configured credential source", () => {
  let home: string;
  const previousHome = process.env.OPENCODEX_HOME;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ocx-configured-cred-"));
    process.env.OPENCODEX_HOME = home;
  });
  afterEach(() => {
    setProviderKeychainEntryFactoryForTests(null);
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(home);
  });
  const writeConfig = (value: unknown) => writeFileSync(join(home, "config.json"), typeof value === "string" ? value : JSON.stringify(value));
  const keychain = (entries: Map<string, string>) => setProviderKeychainEntryFactoryForTests((_service, account) => ({
    getPassword: () => entries.get(account) ?? null,
    setPassword: () => {},
    deletePassword: () => true,
  }));

  test("a keychain that becomes readable restores coverage after the retry delay, without a warning", () => {
    const entries = new Map<string, string>();
    keychain(entries);
    const key = "kc-" + randomBytes(12).toString("hex");
    writeConfig({ providers: { p: { apiKey: "keychain:p" } } });
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = ((line: string) => { warnings.push(String(line)); }) as typeof console.warn;
    try {
      const start = Date.now();
      expect(configuredCredentials(start).complete).toBe(false);
      entries.set("p", key);
      expect(configuredCredentials(start + 1_000).complete).toBe(false);
      const recovered = configuredCredentials(start + INCOMPLETE_RETRY_MS);
      expect(recovered.complete).toBe(true);
      expect(recovered.matches(key)).toBe(true);
    } finally {
      console.warn = warn;
    }
    expect(warnings).toEqual([]);
  });

  test("a changed environment reference is picked up without a file change", () => {
    const name = "OCX_6911_CONFIGURED_ENV_KEY";
    const previous = process.env[name];
    try {
      process.env[name] = "env-first-" + randomBytes(8).toString("hex");
      writeConfig({ providers: { p: { apiKey: "$" + "{" + name + "}", headers: { "x-env-header": "$" + name } } } });
      expect(configuredCredentials().matches(process.env[name]!)).toBe(true);
      const first = process.env[name]!;
      process.env[name] = "env-second-" + randomBytes(8).toString("hex");
      expect(configuredCredentials().matches(process.env[name]!)).toBe(true);
      expect(configuredCredentials().matches(first)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });

  test("an existing store with an unexpected shape is incomplete; a missing one is not", () => {
    expect(configuredCredentials().complete).toBe(true);
    writeConfig("null");
    expect(configuredCredentials().complete).toBe(false);
    writeConfig({ providers: [null] });
    expect(configuredCredentials().complete).toBe(false);
    writeConfig({ providers: {} });
    expect(configuredCredentials().complete).toBe(true);
    writeFileSync(join(home, "auth.json"), "[]");
    expect(configuredCredentials().complete).toBe(false);
  });

  // #6923: freshness must come from content. Each rewrite below keeps the byte length and has its
  // mtime pinned back to the same whole second, so inode, size and mtime are all unchanged: what a
  // same-tick rewrite on Windows, or a writer that preserves timestamps, leaves behind.
  describe("same-length rewrites with an unchanged mtime", () => {
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    const rewrite = (file: string, text: string): Stats => {
      const path = join(home, file);
      writeFileSync(path, text);
      utimesSync(path, pinned, pinned);
      return statSync(path);
    };
    const sameMetadata = (before: Stats, after: Stats) => {
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    };

    test("a config credential swap is seen and the replaced key is no longer matched", () => {
      const keyA = "cfg-a-" + randomBytes(12).toString("hex");
      const keyB = "cfg-b-" + randomBytes(12).toString("hex");
      const before = rewrite("config.json", JSON.stringify({ providers: { p: { apiKey: keyA } } }));
      expect(configuredCredentials().matches(keyA)).toBe(true);
      sameMetadata(before, rewrite("config.json", JSON.stringify({ providers: { p: { apiKey: keyB } } })));
      const swapped = configuredCredentials();
      expect(swapped.complete).toBe(true);
      expect(swapped.matches(keyB)).toBe(true);
      expect(swapped.matches(keyA)).toBe(false);
    });

    test("a malformed config of the same length fails closed instead of keeping the complete view", () => {
      const valid = JSON.stringify({ providers: { p: { apiKey: "cfg-" + randomBytes(12).toString("hex") } } });
      const malformed = `{"providers":["${"x".repeat(valid.length - 18)}"]}`;
      expect(malformed.length).toBe(valid.length);
      const before = rewrite("config.json", valid);
      expect(configuredCredentials().complete).toBe(true);
      sameMetadata(before, rewrite("config.json", malformed));
      expect(configuredCredentials().complete).toBe(false);
    });

    test("an OAuth store token swap is seen and the replaced token is no longer matched", () => {
      const tokenA = "tok-a-" + randomBytes(12).toString("hex");
      const tokenB = "tok-b-" + randomBytes(12).toString("hex");
      const before = rewrite("auth.json", JSON.stringify({ p: { type: "oauth", access: tokenA } }));
      expect(configuredCredentials().matches(tokenA)).toBe(true);
      sameMetadata(before, rewrite("auth.json", JSON.stringify({ p: { type: "oauth", access: tokenB } })));
      const swapped = configuredCredentials();
      expect(swapped.matches(tokenB)).toBe(true);
      expect(swapped.matches(tokenA)).toBe(false);
    });
  });

  test("only credential fields are collected, not labels such as authMode", () => {
    writeConfig({ providers: { p: { authMode: "oauth", adapter: "openai-responses", apiKey: "configured-key-value" } } });
    const configured = configuredCredentials();
    expect(configured.matches("configured-key-value")).toBe(true);
    for (const label of ["oauth", "openai-responses"]) expect(configured.matches(label)).toBe(false);
  });

  test("the returned view carries no cache metadata or environment values", () => {
    const name = "OCX_6911_VIEW_ENV_KEY";
    const previous = process.env[name];
    try {
      process.env[name] = "env-view-" + randomBytes(8).toString("hex");
      writeConfig({ providers: { p: { apiKey: "$" + name } } });
      const view = configuredCredentials();
      expect(view.matches(process.env[name]!)).toBe(true);
      expect(Object.keys(view).sort()).toEqual(["complete", "matches"]);
      expect(JSON.stringify(view)).not.toContain(process.env[name]!);
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });
});

describe("prompt_cache.outcome line", () => {
  const { promptCacheOutcomeLine, minimumCacheablePromptTokens, providerFamily } =
    require("../../src/server/prompt-cache-outcome") as typeof import("../../src/server/prompt-cache-outcome");
  const base = {
    provider: "codex-lb", requestedModel: "gpt-6.1-sol", servedModel: "gpt-6.1-sol", usageStatus: "reported" as const,
    wireParsed: false, nativeCacheWire: false, succeeded: true, locallyAnswered: false, comboParent: false,
  };
  test("an OpenAI-style hit counts the cached reads as a subset of the prompt", () => {
    const line = promptCacheOutcomeLine({ ...base, conversationId: "conv-1",
      usage: { inputTokens: 5000, outputTokens: 10, cachedInputTokens: 4608 } });
    expect(line).toContain("event=prompt_cache.outcome provider_name=codex-lb provider_id=codex-lb namespace=codex-lb");
    expect(line).toContain("telemetry=reported cache_eligible=true prompt_tokens=5000 cached_tokens=4608 cache_write_tokens=0");
    expect(line).toMatch(/key_hash=[0-9a-f]{16}$/);
    expect(line).not.toContain("conv-1");
  });
  test("a pass-through line names its account by log label and keys on the harness session", () => {
    const session = "d2afdc36-13da-4858-aa92-ac62f023dcb9";
    const line = promptCacheOutcomeLine({ ...base, provider: "google-antigravity", usage: undefined },
      { model: "streamGenerateContent", provider: "google-antigravity", accountLogLabel: "o1a2b3c", harnessSessionId: session });
    expect(line).toContain(" account=o1a2b3c ");
    expect(line).toMatch(/key_hash=[0-9a-f]{16}$/);
    expect(line).not.toContain(session);
    // A combo parent's line stands for every leg, so it names no account.
    expect(promptCacheOutcomeLine({ ...base, usage: undefined, comboParent: true },
      { model: "fixture", provider: "combo", accountLogLabel: "o1a2b3c" })).not.toContain("account=");
    // Only a digest label is printed: a hand-written account namespace never reaches the line.
    expect(promptCacheOutcomeLine({ ...base, usage: undefined },
      { model: "fixture", provider: "codex-lb", accountLogLabel: "work@example.com" })).not.toContain("account=");
  });
  test("an Anthropic-style report adds reads and writes to the uncached input and groups seats into the family", () => {
    const line = promptCacheOutcomeLine({ ...base, provider: "anthropic-pf2cf1b", servedModel: "claude-opus-5-5",
      requestedModel: "claude-opus-5-5",
      usage: { inputTokens: 100, outputTokens: 5, cacheReadInputTokens: 4000, cacheCreationInputTokens: 900 } });
    expect(line).toContain("provider_name=anthropic provider_id=anthropic-pf2cf1b namespace=anthropic");
    expect(line).toContain("cache_eligible=true prompt_tokens=5000 cached_tokens=4000 cache_write_tokens=900");
  });
  test("turns that cannot hit are not eligible, and unreported or synthesized detail is labeled", () => {
    const usage = { inputTokens: 5000, outputTokens: 1, cachedInputTokens: 0 };
    expect(promptCacheOutcomeLine({ ...base, usage: { ...usage, inputTokens: 100 } })).toContain("cache_eligible=false");
    expect(promptCacheOutcomeLine({ ...base, usage, succeeded: false })).toContain("cache_eligible=false");
    expect(promptCacheOutcomeLine({ ...base, usage, locallyAnswered: true })).toContain("cache_eligible=false");
    expect(promptCacheOutcomeLine({ ...base, usage, comboParent: true })).toContain("cache_eligible=false");
    expect(promptCacheOutcomeLine({ ...base, usage, wireParsed: true })).toContain("telemetry=unavailable cache_eligible=false");
    const missing = promptCacheOutcomeLine({ ...base, usage: { inputTokens: 5000, outputTokens: 1 } });
    expect(missing).toContain("telemetry=missing cache_eligible=false");
    expect(missing).toContain("cached_tokens=0");
  });
  test("a native wire's own zero is a measured miss that stays in the denominator", () => {
    const usage = { inputTokens: 5000, outputTokens: 1, cachedInputTokens: 0 };
    const collapse = promptCacheOutcomeLine({ ...base, usage, wireParsed: true, nativeCacheWire: true });
    expect(collapse).toContain("telemetry=reported cache_eligible=true prompt_tokens=5000 cached_tokens=0");
    expect(promptCacheOutcomeLine({ ...base, usage: { inputTokens: 5000, outputTokens: 1 }, wireParsed: true, nativeCacheWire: true }))
      .toContain("telemetry=missing cache_eligible=false");
  });
  test("only first-party hosts report a native cache counter, whatever adapter a third-party host runs", () => {
    const { providerReportsNativeCache } =
      require("../../src/server/prompt-cache-outcome") as typeof import("../../src/server/prompt-cache-outcome");
    expect(providerReportsNativeCache("anthropic", "anthropic")).toBe(true);
    expect(providerReportsNativeCache("anthropic-pf2cf1b", "anthropic")).toBe(true);
    expect(providerReportsNativeCache("openai-main", "openai-responses")).toBe(true);
    expect(providerReportsNativeCache("openai-apikey", "openai-responses")).toBe(true);
    // Third-party hosts on the same adapters default cached_tokens to 0.
    for (const [provider, adapter] of [["xiaomi", "anthropic"], ["cloudflare-ai-gateway", "anthropic"],
      ["zai", "openai-responses"], ["agentrouter", "anthropic"], ["codex-lb", "openai-responses"]] as const) {
      expect(providerReportsNativeCache(provider, adapter)).toBe(false);
    }
    // codex-lb is recognised by its config shape, which the request stamps as the relay provider.
    expect(providerReportsNativeCache("codex-lb", "openai-responses", "codex-lb")).toBe(true);
    expect(providerReportsNativeCache("zai", "openai-responses", "codex-lb")).toBe(false);
    expect(providerReportsNativeCache("anthropic", "openai-chat")).toBe(false);
    expect(providerReportsNativeCache("anthropic", undefined)).toBe(false);
    // The decision keeps a third-party default zero out of the hit-rate denominator.
    const usage = { inputTokens: 5000, outputTokens: 1, cachedInputTokens: 0 };
    const line = (provider: string, adapter: string) => promptCacheOutcomeLine({ ...base, provider, usage,
      wireParsed: true, nativeCacheWire: providerReportsNativeCache(provider, adapter) });
    expect(line("xiaomi", "anthropic")).toContain("telemetry=unavailable cache_eligible=false");
    expect(line("anthropic-pf2cf1b", "anthropic")).toContain("telemetry=reported cache_eligible=true");
  });
  test("a codex-lb cold turn with cached 0 is reported and eligible, a third-party anthropic host's default 0 is not", () => {
    const { providerReportsNativeCache } =
      require("../../src/server/prompt-cache-outcome") as typeof import("../../src/server/prompt-cache-outcome");
    const usage = { inputTokens: 5000, outputTokens: 1, cachedInputTokens: 0 };
    const line = (provider: string, adapter: string, relay?: string) => promptCacheOutcomeLine({ ...base, provider, usage,
      wireParsed: true, nativeCacheWire: providerReportsNativeCache(provider, adapter, relay) });
    expect(line("codex-lb", "openai-responses", "codex-lb"))
      .toContain("telemetry=reported cache_eligible=true prompt_tokens=5000 cached_tokens=0");
    expect(line("xiaomi", "anthropic")).toContain("telemetry=unavailable cache_eligible=false");
  });
  test("provider seats group by the label owner's family", () => {
    expect(providerFamily("anthropic-pf2cf1b")).toBe("anthropic");
    expect(providerFamily("openai-main")).toBe("openai");
    expect(providerFamily("chatgpt")).toBe("openai");
  });
  test("minimums and families follow the gateway's table", () => {
    expect(minimumCacheablePromptTokens("claude-opus-5-5-20260101")).toBe(512);
    expect(minimumCacheablePromptTokens("anthropic/claude-haiku-4.5")).toBe(4096);
    expect(minimumCacheablePromptTokens("gpt-6-luna")).toBe(1024);
    expect(providerFamily("openai-p2e22d0")).toBe("openai");
    expect(providerFamily("llm-gateway")).toBe("llm-gateway");
  });
  test("the final request log prints exactly one line for the request", () => {
    const log = context();
    log.usage = { inputTokens: 2000, outputTokens: 3, cachedInputTokens: 1536 };
    const home = mkdtempSync(join(tmpdir(), "ocx-final-cache-"));
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = home;
    const info = console.info; const lines: string[] = [];
    console.info = ((line: string) => { lines.push(String(line)); }) as typeof console.info;
    try { addFinalRequestLog("req-cache-1", Date.now(), log, 200, undefined, () => {}); }
    finally {
      console.info = info;
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
      removeTreeWithRetry(home);
    }
    const outcome = lines.filter(line => line.includes("event=prompt_cache.outcome"));
    expect(outcome).toHaveLength(1);
    expect(outcome[0]).toContain("provider_name=openai provider_id=openai namespace=openai requested_model=fixture-model served_model=fixture-model");
    expect(outcome[0]).toContain("telemetry=reported cache_eligible=true prompt_tokens=2000 cached_tokens=1536");
  });
  /** One request whose parsed response carries an explicit cached_tokens of 0, finalized by `answeredBy`. */
  function coldTurnLine(sends: Array<{ name: string; provider: Parameters<typeof noteProviderAttemptSend>[2] }>): string {
    const log = context();
    log.usageWireParsed = true;
    log.usage = { inputTokens: 166045, outputTokens: 1, cachedInputTokens: 0 };
    for (const send of sends) {
      log.provider = send.name;
      log.providerAdapter = send.provider.adapter;
      noteProviderAttemptSend(log, send.name, send.provider, 166045);
    }
    const home = mkdtempSync(join(tmpdir(), "ocx-cold-cache-"));
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = home;
    const info = console.info; const lines: string[] = [];
    console.info = ((line: string) => { lines.push(String(line)); }) as typeof console.info;
    try { addFinalRequestLog("req-cold-1", Date.now(), log, 200, undefined, () => {}); }
    finally {
      console.info = info;
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
      removeTreeWithRetry(home);
    }
    const outcome = lines.filter(line => line.includes("event=prompt_cache.outcome"));
    expect(outcome).toHaveLength(1);
    return outcome[0]!;
  }
  const relay = { adapter: "openai-responses", baseUrl: "https://lb.example/backend-api/codex", authMode: "key" as const, reportsNativeCache: true };
  const thirdParty = { adapter: "anthropic", baseUrl: "https://api.xiaomimimo.com/anthropic", authMode: "key" as const };
  test("a declared relay's explicit cached 0 is a measured miss that stays in the denominator", () => {
    expect(coldTurnLine([{ name: "codex-lb", provider: relay }]))
      .toContain("telemetry=reported cache_eligible=true prompt_tokens=166045 cached_tokens=0");
  });
  test("an undeclared third-party host's default cached 0 stays unavailable", () => {
    expect(coldTurnLine([{ name: "xiaomi", provider: thirdParty }]))
      .toContain("telemetry=unavailable cache_eligible=false");
  });
  test("the declaration follows the provider that answered across a fallback binding", () => {
    expect(coldTurnLine([{ name: "xiaomi", provider: thirdParty }, { name: "codex-lb", provider: relay }]))
      .toContain("telemetry=reported cache_eligible=true");
    expect(coldTurnLine([{ name: "codex-lb", provider: relay }, { name: "xiaomi", provider: thirdParty }]))
      .toContain("telemetry=unavailable cache_eligible=false");
  });
});

describe("hub upstream failure correlation metadata", () => {
  let corrHome: string;
  let corrRelease: (() => void) | undefined;
  const corrPreviousHome = process.env.OPENCODEX_HOME;
  let restoreRegistry: (() => void) | undefined;

  beforeEach(() => {
    corrHome = mkdtempSync(join(tmpdir(), "ocx-corr-meta-"));
    process.env.OPENCODEX_HOME = corrHome;
    corrRelease = acquireOwnedSpendHome();
    restoreRegistry = setOutboundCredentialRegistryForTests(new OutboundCredentialRegistry());
  });

  afterEach(() => {
    restoreRegistry?.();
    corrRelease?.();
    if (corrPreviousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = corrPreviousHome;
    removeTreeWithRetry(corrHome);
  });

  test("prefers llm-gateway x-lgw-request-id and falls back across upstream request id headers", () => {
    const gatewayFirst = context();
    noteUpstreamRequestId(gatewayFirst, new Headers({
      "x-lgw-request-id": "lgw-edge-123",
      "openai-request-id": "req_openai_ignored",
      "x-request-id": "req_generic_ignored",
      "request-id": "req_anthropic_ignored",
      "x-lgw-trace-id": "lgw-trace-ignored",
    }));
    expect(gatewayFirst.upstreamRequestId).toBe("lgw-edge-123");

    const fallbackCases: Array<[Record<string, string>, string]> = [
      [{ "x-lgw-request-id": "not valid whitespace", "openai-request-id": "req_openai_2" }, "req_openai_2"],
      [{ "request-id": "req_anthropic_3", "x-lgw-trace-id": "lgw-trace-ignored" }, "req_anthropic_3"],
      [{ "x-lgw-trace-id": "lgw-trace-4" }, "lgw-trace-4"],
    ];
    for (const [headers, expected] of fallbackCases) {
      const log = context();
      noteUpstreamRequestId(log, new Headers(headers));
      expect(log.upstreamRequestId).toBe(expected);
    }
  });

  test("emits caller and route when upstream request id headers are absent without adding upstream_request_id", () => {
    const log: RequestLogContext = {
      ...context(),
      workload: "researchly:session-abc",
      route: "/v1/responses",
    };
    const { warnings } = captureWarnings(() => addFinalRequestLog("ocx-no-hdr-1", Date.now(), log, 502, {
      terminalStatus: "failed",
      closeReason: "terminal",
    }, () => {}));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toBe(
      "[opencodex] level=warn upstream failure request=ocx-no-hdr-1 caller=researchly:session-abc route=/v1/responses attempt=0 provider=openai model=fixture-model status=502 type=unknown code=unknown cause=upstream-fault final=502 terminal=true",
    );
    expect(warnings[0]).not.toContain("upstream_request_id=");
  });

  test("masks unsafe or credential-shaped caller and route labels as unknown", () => {
    const credential = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
    const log: RequestLogContext = {
      ...context(),
      workload: credential,
      route: "bad route\n/v1/responses",
    };
    const { warnings } = captureWarnings(() => addFinalRequestLog("ocx-unsafe-meta", Date.now(), log, 503, undefined, () => {}));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("request=ocx-unsafe-meta caller=unknown route=unknown ");
    expect(warnings[0]).not.toContain(credential);
    expect(warnings[0]).not.toContain("\n");
  });

  test("tracks distinct upstream request ids per attempt across retries, including failed attempt followed by 200", () => {
    const firstAttempt = beginRequestAttempt(1, "gateway-a", "fixture-model", "openai-responses");
    firstAttempt.sendCount = 1;
    const retryFailedLog: RequestLogContext = {
      ...context(),
      provider: "gateway-a",
      accountLogLabel: "acct-a",
      workload: "codex-cli:turn-1",
      route: "/v1/responses",
      activeAttempt: firstAttempt,
      attempts: [firstAttempt],
    };
    const provider = { adapter: "openai-responses", baseUrl: "https://gateway.invalid/v1", authMode: "key" as const };
    notePendingUpstreamResponseHeaders(retryFailedLog, new Headers({ "x-lgw-request-id": "lgw-attempt-1" }));
    retryFailedLog.activeAttempt!.status = 503;

    noteProviderAttemptSend(retryFailedLog, "gateway-b", provider, undefined, "transient-5xx", { model: "fixture-model-2" });
    notePendingUpstreamResponseHeaders(retryFailedLog, new Headers({ "x-request-id": "up-attempt-2" }));
    retryFailedLog.activeAttempt!.status = 502;

    const twoFailWarnings = captureWarnings(() =>
      addFinalRequestLog("ocx-retry-fail", Date.now(), retryFailedLog, 502, { terminalStatus: "failed", closeReason: "terminal" }, () => {}),
    ).warnings.filter(line => line.includes("level=warn upstream failure"));
    expect(twoFailWarnings).toHaveLength(2);
    expect(twoFailWarnings[0]).toContain("caller=codex-cli:turn-1 route=/v1/responses attempt=1");
    expect(twoFailWarnings[0]).toContain("status=503");
    expect(twoFailWarnings[0]).toContain("upstream_request_id=lgw-attempt-1");
    expect(twoFailWarnings[1]).toContain("attempt=2");
    expect(twoFailWarnings[1]).toContain("status=502");
    expect(twoFailWarnings[1]).toContain("upstream_request_id=up-attempt-2");

    const okFirstAttempt = beginRequestAttempt(1, "gateway-a", "fixture-model", "openai-responses");
    okFirstAttempt.sendCount = 1;
    const recoveredLog: RequestLogContext = {
      ...context(),
      provider: "gateway-a",
      accountLogLabel: "acct-a",
      workload: "codex-cli:turn-2",
      route: "/v1/chat/completions",
      activeAttempt: okFirstAttempt,
      attempts: [okFirstAttempt],
    };
    notePendingUpstreamResponseHeaders(recoveredLog, new Headers({ "x-lgw-request-id": "lgw-recovered-attempt-1" }));
    recoveredLog.activeAttempt!.status = 503;

    noteProviderAttemptSend(recoveredLog, "gateway-b", provider, undefined, "transient-5xx", { model: "fixture-model-2" });
    notePendingUpstreamResponseHeaders(recoveredLog, new Headers({ "x-lgw-request-id": "lgw-recovered-attempt-2" }));
    recoveredLog.activeAttempt!.status = 200;

    let recoveredRow: RequestLogEntry | undefined;
    const recoveredWarnings = captureWarnings(() =>
      addFinalRequestLog("ocx-retry-ok", Date.now(), recoveredLog, 200, { terminalStatus: "completed", closeReason: "non_stream" }, entry => { recoveredRow = entry; }),
    ).warnings.filter(line => line.includes("level=warn upstream failure"));
    expect(recoveredWarnings).toHaveLength(1);
    expect(recoveredWarnings[0]).toContain("caller=codex-cli:turn-2 route=/v1/chat/completions attempt=1");
    expect(recoveredWarnings[0]).toContain("status=503");
    expect(recoveredWarnings[0]).toContain("final=200 upstream_request_id=lgw-recovered-attempt-1");
    expect(recoveredRow?.upstreamRequestId).toBeUndefined();
  });

  test("defers header resolution on HTTP 200 and emits upstream_request_id when SSE stream fails mid-stream", () => {
    const okLog: RequestLogContext = { ...context(), route: "/v1/responses", workload: "claude-code:s1" };
    notePendingUpstreamResponseHeaders(okLog, new Headers({ "x-lgw-request-id": "lgw-200-ok" }));
    let okRow: RequestLogEntry | undefined;
    const okWarnings = captureWarnings(() =>
      addFinalRequestLog("ocx-200-ok", Date.now(), okLog, 200, { terminalStatus: "completed", closeReason: "terminal" }, entry => { okRow = entry; }),
    ).warnings;
    expect(okWarnings).toEqual([]);
    expect(okRow?.upstreamRequestId).toBeUndefined();

    const sseFailLog: RequestLogContext = { ...context(), route: "/v1/responses", workload: "claude-code:s2" };
    notePendingUpstreamResponseHeaders(sseFailLog, new Headers({ "x-lgw-request-id": "lgw-sse-fail-9" }));
    let sseFailRow: RequestLogEntry | undefined;
    const sseFailWarnings = captureWarnings(() =>
      addFinalRequestLog("ocx-sse-fail", Date.now(), sseFailLog, 502, { terminalStatus: "failed", closeReason: "terminal" }, entry => { sseFailRow = entry; }),
    ).warnings;
    expect(sseFailWarnings).toHaveLength(1);
    expect(sseFailWarnings[0]).toContain(
      "request=ocx-sse-fail caller=claude-code:s2 route=/v1/responses attempt=0 provider=openai model=fixture-model status=502",
    );
    expect(sseFailWarnings[0]).toContain("final=502 upstream_request_id=lgw-sse-fail-9");
    expect(sseFailRow?.upstreamRequestId).toBe("lgw-sse-fail-9");
  });

  async function runLgwResponsesFailure(input: {
    requestId: string;
    workload: string;
    responseHeaders: Record<string, string>;
    status: number;
    forwardClientHeaders?: string[];
    requestHeaders?: Record<string, string>;
    options?: Parameters<typeof handleResponses>[3];
  }) {
    const upstreamApiKey = "sk-fixture-secret-" + randomBytes(12).toString("hex");
    let seenHeaders: Headers | undefined;
    const config = {
      port: 0,
      defaultProvider: "lgw",
      providers: {
        lgw: {
          adapter: "openai-responses",
          authMode: "key",
          apiKey: upstreamApiKey,
          baseUrl: "https://lgw.invalid/v1",
          models: ["fixture-model"],
          defaultModel: "fixture-model",
          ...(input.forwardClientHeaders ? { forwardClientHeaders: input.forwardClientHeaders } : {}),
          fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
            seenHeaders = new Headers(init?.headers);
            return Response.json(
              { error: { type: "server_error", code: "server_is_overloaded", message: "do-not-leak-upstream-body" } },
              { status: input.status, headers: input.responseHeaders },
            );
          }) as typeof fetch,
        },
      },
    } as unknown as OcxConfig;
    await saveConfig(config);
    const log: RequestLogContext = {
      model: "",
      provider: "",
      inboundProtocol: "responses",
      route: "/v1/responses",
      workload: input.workload,
    };
    let row: RequestLogEntry | undefined;
    const lines: string[] = [];
    const warn = console.warn;
    console.warn = ((line: string) => { lines.push(String(line)); }) as typeof console.warn;
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer client-secret-token",
          ...input.requestHeaders,
        },
        body: JSON.stringify({ model: "lgw/fixture-model", input: "secret-prompt-body", stream: false }),
      }), config, log, input.options);
      await response.text().catch(() => "");
      addFinalRequestLog(input.requestId, Date.now(), log, response.status, undefined, entry => { row = entry; });
    } finally {
      console.warn = warn;
    }
    return {
      upstreamApiKey,
      seenHeaders,
      allWarnings: lines,
      upstreamWarnings: lines.filter(line => line.includes("level=warn upstream failure")),
      row,
    };
  }

  test("end-to-end handleResponses upstream failure emits caller, route, and gateway id without auth secrets or bodies", async () => {
    const withHeader = await runLgwResponsesFailure({
      requestId: "ocx-e2e-1",
      workload: "aventure:enrich-run-42",
      responseHeaders: { "x-lgw-request-id": "lgw-e2e-777", "x-request-id": "up-ignored" },
      status: 503,
    });
    expect(withHeader.upstreamWarnings.length).toBeGreaterThanOrEqual(1);
    for (const line of withHeader.upstreamWarnings) {
      expect(line).toContain("request=ocx-e2e-1 caller=aventure:enrich-run-42 route=/v1/responses");
      expect(line).toContain("status=503");
      expect(line).toContain("cause=upstream-declined");
      expect(line).toContain("final=503 upstream_request_id=lgw-e2e-777");
    }
    expect(withHeader.allWarnings.join("\n")).not.toContain(withHeader.upstreamApiKey);
    expect(withHeader.allWarnings.join("\n")).not.toContain("client-secret-token");
    expect(withHeader.allWarnings.join("\n")).not.toContain("secret-prompt-body");
    expect(withHeader.allWarnings.join("\n")).not.toContain("do-not-leak-upstream-body");
    expect(withHeader.row?.upstreamRequestId).toBe("lgw-e2e-777");

    const withoutHeader = await runLgwResponsesFailure({
      requestId: "ocx-e2e-1",
      workload: "aventure:enrich-run-42",
      responseHeaders: {},
      status: 502,
    });
    expect(withoutHeader.upstreamWarnings.length).toBeGreaterThanOrEqual(1);
    for (const line of withoutHeader.upstreamWarnings) {
      expect(line).toContain("request=ocx-e2e-1 caller=aventure:enrich-run-42 route=/v1/responses");
      expect(line).toContain("status=502");
      expect(line).toContain("final=502");
      expect(line).not.toContain("upstream_request_id=");
    }
    expect(withoutHeader.allWarnings.join("\n")).not.toContain(withoutHeader.upstreamApiKey);
    expect(withoutHeader.allWarnings.join("\n")).not.toContain("do-not-leak-upstream-body");
    expect(withoutHeader.row?.upstreamRequestId).toBeUndefined();
  });

  test("forwarded gateway attribution headers preserve caller workload on upstream failure warnings", async () => {
    const result = await runLgwResponsesFailure({
      requestId: "ocx-probe-1002",
      workload: "laptop-1:probe-1",
      forwardClientHeaders: ["x-user-id", "x-lgw-cache-key"],
      requestHeaders: {
        "x-user-id": "laptop-1:probe-1",
        "x-lgw-cache-key": "laptop-1:probe-1",
      },
      responseHeaders: { "x-lgw-request-id": "lgw-e2e-probe" },
      status: 503,
      options: {
        admission: {
          kind: "loopback",
          source: "loopback",
          attribution: {
            client: "unknown",
            clientHost: "laptop-1",
            clientAddress: "127.0.0.1",
            workload: "laptop-1:probe-1",
            conversationKey: "laptop-1:probe-1",
            workloadSource: "declared",
          },
        },
      },
    });

    expect(result.seenHeaders?.get("x-user-id")).toBe("laptop-1:probe-1");
    expect(result.seenHeaders?.get("x-lgw-cache-key")).toBe("laptop-1:probe-1");
    expect(result.seenHeaders?.get("x-lgw-client-host")).toBe("laptop-1");
    expect(result.seenHeaders?.get("x-lgw-client-address")).toBe("127.0.0.1");
    expect(result.upstreamWarnings.length).toBeGreaterThanOrEqual(1);
    for (const line of result.upstreamWarnings) {
      expect(line).toContain("request=ocx-probe-1002 caller=laptop-1:probe-1 route=/v1/responses");
      expect(line).toContain("upstream_request_id=lgw-e2e-probe");
      expect(line).not.toContain("caller=unknown");
    }
    expect(result.allWarnings.join("\n")).not.toContain(result.upstreamApiKey);
    expect(result.allWarnings.join("\n")).not.toContain("client-secret-token");
    expect(result.allWarnings.join("\n")).not.toContain("secret-prompt-body");
    expect(result.allWarnings.join("\n")).not.toContain("do-not-leak-upstream-body");
  });

  test("pre-header failure or local refusal after an earlier header-bearing send never bleeds stale upstream_request_id", async () => {
    const provider = { adapter: "openai-responses", baseUrl: "https://gateway.invalid/v1", authMode: "key" as const };

    // 1. Unsplit same-attempt resend: attempt 1 headers and logCtx.upstreamRequestId are cleared before send 2.
    const sameAttempt = beginRequestAttempt(1, "gateway", "fixture-model", "openai-responses");
    const unsplitLog: RequestLogContext = {
      ...context(),
      provider: "gateway",
      route: "/v1/responses",
      activeAttempt: sameAttempt,
      attempts: [sameAttempt],
    };
    noteProviderAttemptSend(unsplitLog, "gateway", provider);
    notePendingUpstreamResponseHeaders(unsplitLog, new Headers({ "x-lgw-request-id": "lgw-stale-send-1" }));
    noteUpstreamRequestId(unsplitLog, new Headers({ "x-lgw-request-id": "lgw-stale-send-1" }));
    noteProviderAttemptSend(unsplitLog, "gateway", provider, undefined, "transient-5xx");
    unsplitLog.activeAttempt!.status = 504;
    let unsplitRow: RequestLogEntry | undefined;
    const unsplitWarnings = captureWarnings(() =>
      addFinalRequestLog("ocx-stale-unsplit", Date.now(), unsplitLog, 504, { terminalStatus: "failed", closeReason: "terminal" }, row => { unsplitRow = row; }),
    ).warnings.filter(line => line.includes("level=warn upstream failure"));
    expect(unsplitWarnings).toHaveLength(1);
    expect(unsplitWarnings[0]).not.toContain("lgw-stale-send-1");
    expect(unsplitWarnings[0]).not.toContain("upstream_request_id=");
    expect(unsplitRow?.upstreamRequestId).toBeUndefined();

    // 2. Split attempt where attempt 2 fails pre-header: only attempt 1 keeps lgw-split-1; attempt 2 & row omit it.
    const splitFirst = beginRequestAttempt(1, "gateway-a", "fixture-model", "openai-responses");
    const splitLog: RequestLogContext = {
      ...context(),
      provider: "gateway-a",
      accountLogLabel: "acct-a",
      route: "/v1/responses",
      activeAttempt: splitFirst,
      attempts: [splitFirst],
    };
    noteProviderAttemptSend(splitLog, "gateway-a", provider);
    notePendingUpstreamResponseHeaders(splitLog, new Headers({ "x-lgw-request-id": "lgw-split-1" }));
    noteUpstreamRequestId(splitLog, new Headers({ "x-lgw-request-id": "lgw-split-1" }));
    splitLog.activeAttempt!.status = 503;
    noteProviderAttemptSend(splitLog, "gateway-b", provider, undefined, "transient-5xx", { model: "fixture-model-2" });
    splitLog.activeAttempt!.status = 504;
    let splitRow: RequestLogEntry | undefined;
    const splitWarnings = captureWarnings(() =>
      addFinalRequestLog("ocx-stale-split", Date.now(), splitLog, 504, { terminalStatus: "failed", closeReason: "terminal" }, row => { splitRow = row; }),
    ).warnings.filter(line => line.includes("level=warn upstream failure"));
    expect(splitWarnings).toHaveLength(2);
    expect(splitWarnings[0]).toContain("attempt=1");
    expect(splitWarnings[0]).toContain("upstream_request_id=lgw-split-1");
    expect(splitWarnings[1]).toContain("attempt=2");
    expect(splitWarnings[1]).not.toContain("upstream_request_id=");
    expect(splitRow?.upstreamRequestId).toBeUndefined();

    // 3. beginInferenceAttempt, direct noteAttemptSend, and transferUpstreamResponseContext clear stale context.
    const infLog: RequestLogContext = { ...context(), route: "/agy" };
    const inf1 = beginInferenceAttempt(infLog, { provider: "google-antigravity", model: "gemini", adapter: "google" });
    noteAttemptSend(inf1.attempt, undefined);
    notePendingUpstreamResponseHeaders(infLog, new Headers({ "x-lgw-request-id": "lgw-inf-1" }), inf1.attempt);
    inf1.finish(503);
    const inf2 = beginInferenceAttempt(infLog, { provider: "google-antigravity", model: "gemini", adapter: "google" });
    noteAttemptSend(inf2.attempt, undefined, "transient-5xx");
    inf2.finish(502);
    let infRow: RequestLogEntry | undefined;
    const infWarnings = captureWarnings(() =>
      addFinalRequestLog("ocx-inf-preheader", Date.now(), infLog, 502, { terminalStatus: "failed", closeReason: "terminal" }, row => { infRow = row; }),
    ).warnings.filter(line => line.includes("level=warn upstream failure"));
    expect(infWarnings).toHaveLength(2);
    expect(infWarnings[0]).toContain("upstream_request_id=lgw-inf-1");
    expect(infWarnings[1]).not.toContain("upstream_request_id=");
    expect(infRow?.upstreamRequestId).toBeUndefined();

    const child1: RequestLogContext = { model: "m1", provider: "p1", upstreamRequestId: "lgw-stale-child" };
    notePendingUpstreamResponseHeaders(child1, new Headers({ "x-lgw-request-id": "lgw-child-1" }));
    expect(child1.upstreamRequestId).toBeUndefined();
    noteUpstreamRequestId(child1, new Headers({ "x-lgw-request-id": "lgw-child-1" }));
    const parentLog: RequestLogContext = { model: "combo", provider: "combo" };
    transferUpstreamResponseContext(child1, parentLog);
    expect(parentLog.upstreamRequestId).toBe("lgw-child-1");
    transferUpstreamResponseContext({ model: "m2", provider: "p2" }, parentLog);
    expect(parentLog.upstreamRequestId).toBeUndefined();
    clearUpstreamRequestState(parentLog);

    // 4. E2E combo: target 1 answers 503 + x-lgw-request-id, target 2 rejects pre-header -> attempt 2 omits upstream_request_id.
    let call = 0;
    const comboCfg = {
      port: 0,
      defaultProvider: "combo/pair",
      combos: {
        pair: { targets: [{ provider: "p1", model: "m1" }, { provider: "p2", model: "m2" }] },
      },
      providers: {
        p1: {
          adapter: "openai-responses", authMode: "key", apiKey: "sk-p1-secret", baseUrl: "https://p1.invalid/v1",
          models: ["m1"], defaultModel: "m1",
          fetch: (async () => { call += 1; return Response.json({ error: { type: "server_error", message: "p1 failed" } }, { status: 503, headers: { "x-lgw-request-id": "lgw-combo-p1" } }); }) as typeof fetch,
        },
        p2: {
          adapter: "openai-responses", authMode: "key", apiKey: "sk-p2-secret", baseUrl: "https://p2.invalid/v1",
          models: ["m2"], defaultModel: "m2",
          fetch: (async () => { throw new DOMException("connect timeout", "TimeoutError"); }) as typeof fetch,
        },
      },
    } as unknown as OcxConfig;
    await saveConfig(comboCfg);
    const comboLog: RequestLogContext = { model: "", provider: "", inboundProtocol: "responses", route: "/v1/responses", workload: "codex-cli:combo-1" };
    let comboRow: RequestLogEntry | undefined;
    const comboWarnings: string[] = [];
    const warn = console.warn;
    console.warn = ((line: string) => { comboWarnings.push(String(line)); }) as typeof console.warn;
    try {
      const res = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "combo/pair", input: "hello", stream: false }),
      }), comboCfg, comboLog);
      await res.text().catch(() => "");
      addFinalRequestLog("ocx-combo-stale", Date.now(), comboLog, res.status, undefined, row => { comboRow = row; });
    } finally {
      console.warn = warn;
    }
    expect(call).toBeGreaterThanOrEqual(1);
    const upstreamComboWarnings = comboWarnings.filter(line => line.includes("level=warn upstream failure"));
    const p1Warn = upstreamComboWarnings.filter(line => line.includes("provider=p1"));
    const p2Warn = upstreamComboWarnings.filter(line => line.includes("provider=p2"));
    expect(p1Warn.length).toBeGreaterThanOrEqual(1);
    expect(p1Warn.every(line => line.includes("upstream_request_id=lgw-combo-p1"))).toBe(true);
    expect(p2Warn.length).toBeGreaterThanOrEqual(1);
    expect(p2Warn.every(line => !line.includes("upstream_request_id="))).toBe(true);
    expect(comboRow?.upstreamRequestId).toBeUndefined();
  });

  test("captures upstream_request_id on web-search routed-model calls and caller-forward native Anthropic passthrough without leaking opaque tokens", async () => {
    // 1. Web Search sidecar routed-model (`fetchForRequest` in sidecar-execution.ts).
    const wsCfg = {
      port: 0,
      defaultProvider: "routed",
      search: { backend: "exa", exaApiKey: "exa-secret-key" },
      providers: {
        routed: {
          adapter: "openai-chat", authMode: "key", apiKey: "sk-routed-secret", baseUrl: "https://routed.invalid/v1",
          models: ["routed-model"], defaultModel: "routed-model",
          fetch: (async () => Response.json(
            { error: { type: "server_error", message: "routed search backend failed" } },
            { status: 503, headers: { "x-lgw-request-id": "lgw-ws-503" } },
          )) as typeof fetch,
        },
      },
    } as unknown as OcxConfig;
    await saveConfig(wsCfg);
    const wsLog: RequestLogContext = { model: "", provider: "", inboundProtocol: "responses", route: "/v1/responses", workload: "aventure:ws-1" };
    let wsRow: RequestLogEntry | undefined;
    const wsWarnings: string[] = [];
    const origWarn = console.warn;
    console.warn = ((line: string) => { wsWarnings.push(String(line)); }) as typeof console.warn;
    try {
      const res = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "routed/routed-model", input: "search test", tools: [{ type: "web_search" }], stream: false }),
      }), wsCfg, wsLog);
      await res.text().catch(() => "");
      addFinalRequestLog("ocx-ws-routed", Date.now(), wsLog, res.status, undefined, row => { wsRow = row; });
    } finally {
      console.warn = origWarn;
    }
    const wsFailLines = wsWarnings.filter(line => line.includes("level=warn upstream failure"));
    expect(wsFailLines.length).toBeGreaterThanOrEqual(1);
    expect(wsFailLines[0]).toContain("route=/v1/responses");
    expect(wsFailLines[0]).toContain("upstream_request_id=lgw-ws-503");
    expect(wsRow?.upstreamRequestId).toBe("lgw-ws-503");

    // 2. Caller-forward native Anthropic passthrough: remembers opaque caller tokens and captures x-lgw-request-id.
    let upstreamMode: "safe" | "echo" = "safe";
    const opaqueCallerToken = "opaque-caller-token-" + randomBytes(8).toString("hex");
    const anthUpstream = createServer((_req, res) => {
      res.writeHead(503, {
        "content-type": "application/json",
        "x-lgw-request-id": upstreamMode === "echo" ? opaqueCallerToken : "lgw-anth-native-503",
      });
      res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "upstream overloaded" } }));
    });
    await new Promise<void>(resolve => anthUpstream.listen(0, "127.0.0.1", resolve));
    const anthPort = (anthUpstream.address() as { port: number }).port;
    try {
      const anthCfg = {
        port: 0,
        defaultProvider: "dummy",
        providers: {},
        claudeCode: { anthropicBaseUrl: `http://127.0.0.1:${anthPort}` },
      } as unknown as OcxConfig;
      await saveConfig(anthCfg);

      const runAnth = async (mode: "safe" | "echo") => {
        upstreamMode = mode;
        const lines: string[] = [];
        let row: RequestLogEntry | undefined;
        const w = console.warn;
        console.warn = ((line: string) => { lines.push(String(line)); }) as typeof console.warn;
        try {
          const logCtx: RequestLogContext = { model: "unknown", provider: "unknown", inboundProtocol: "messages", route: "/v1/messages", workload: "claude-code:native-1" };
          const res = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-api-key": ["sk", "ant", "caller", "fixture", "key"].join("-"),
              authorization: `Bearer ${opaqueCallerToken}`,
              "anthropic-version": "2023-06-01",
            },
            body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
          }), anthCfg, logCtx, { requestId: `ocx-anth-${mode}`, start: Date.now() });
          await res.text().catch(() => "");
          addFinalRequestLog(`ocx-anth-${mode}`, Date.now(), logCtx, res.status, undefined, entry => { row = entry; });
        } finally {
          console.warn = w;
        }
        return { warnings: lines.filter(l => l.includes("level=warn upstream failure")), all: lines.join("\n"), row };
      };

      const safeResult = await runAnth("safe");
      expect(safeResult.warnings.length).toBeGreaterThanOrEqual(1);
      expect(safeResult.warnings[0]).toContain("caller=claude-code:native-1 route=/v1/messages");
      expect(safeResult.warnings[0]).toContain("upstream_request_id=lgw-anth-native-503");
      expect(safeResult.all).not.toContain(opaqueCallerToken);
      expect(safeResult.row?.upstreamRequestId).toBe("lgw-anth-native-503");

      const echoResult = await runAnth("echo");
      expect(echoResult.all).not.toContain(opaqueCallerToken);
      expect(echoResult.warnings[0]).not.toContain("upstream_request_id=");
      expect(echoResult.row?.upstreamRequestId).toBeUndefined();
    } finally {
      anthUpstream.closeAllConnections?.();
      await new Promise<void>(resolve => anthUpstream.close(() => resolve()));
    }
  });

  test("HTTP ingress preserves static context-history endpoint and messages count_tokens routes", async () => {
    const prevCodexHome = process.env.CODEX_HOME;
    const codexHome = mkdtempSync(join(tmpdir(), "ocx-ctx-route-"));
    process.env.CODEX_HOME = codexHome;
    writeFileSync(join(codexHome, "config.toml"), "[features]\ncontext_management = true\n");
    resetContextRelayActivationForTests();

    const upstream = createServer((req, res) => {
      res.writeHead(503, {
        "content-type": "application/json",
        "x-lgw-request-id": `lgw-http-${req.url?.includes("count_tokens") ? "count" : "other"}`,
      });
      res.end(JSON.stringify({ error: { type: "server_error", message: "down" } }));
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as { port: number }).port;
    const hubKey = "ocx-route-test-key";
    const cfg = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "lgw",
      apiKeys: [{ id: "k-route", name: "route-test", createdAt: "2026-01-01T00:00:00.000Z", key: hubKey }],
      providers: {
        lgw: {
          adapter: "openai-responses", authMode: "key", apiKey: "sk-route-secret",
          baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, allowPrivateNetwork: true,
          models: ["fixture-model"], defaultModel: "fixture-model",
        },
        anth: {
          adapter: "anthropic", authMode: "key", apiKey: "sk-anth-secret",
          baseUrl: `http://127.0.0.1:${upstreamPort}`, allowPrivateNetwork: true,
          models: ["claude-sonnet-4-6"], defaultModel: "claude-sonnet-4-6",
        },
      },
      claudeCode: {
        anthropicBaseUrl: `http://127.0.0.1:${upstreamPort}`,
        modelMapping: { "claude-sonnet-4-6": "lgw/fixture-model" },
      },
    } as unknown as OcxConfig;
    await saveConfig(cfg);
    const server = startServer(0);
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = ((line: string) => { warnings.push(String(line)); }) as typeof console.warn;
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      // 1. Context history POST emits exact /v1/alpha/history/v2/list_windows route (never /v1/opencodex/artifacts).
      const ctxRes = await fetch(`${baseUrl}/v1/alpha/history/v2/list_windows`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-opencodex-api-key": hubKey },
        body: JSON.stringify({ context: { session_id: "sess-1" } }),
      });
      await ctxRes.text().catch(() => "");
      expect(warnings.some(l => l.includes("level=warn upstream failure") && l.includes("route=/v1/alpha/history/v2/list_windows"))).toBe(true);
      expect(warnings.some(l => l.includes("route=/v1/opencodex/artifacts"))).toBe(false);

      // 2. strict and hybrid count_tokens preserve exact /count_tokens ingress route.
      for (const path of ["/strict/v1/messages/count_tokens", "/hybrid/v1/messages/count_tokens"]) {
        const marker = warnings.length;
        const res = await fetch(`${baseUrl}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-opencodex-api-key": hubKey, "x-api-key": "sk-ant-caller", "anthropic-version": "2023-06-01" },
          body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "count" }] }),
        });
        await res.text().catch(() => "");
        const added = warnings.slice(marker).filter(l => l.includes("level=warn upstream failure"));
        expect(added.length).toBeGreaterThanOrEqual(1);
        expect(added.some(l => l.includes(`route=${path}`))).toBe(true);
      }

      // 3. Direct handleClaudeCountTokens on /v1/messages/count_tokens with strictPassthrough also preserves /v1/messages/count_tokens.
      const strictOnlyCfg = { ...cfg, claudeCode: { ...cfg.claudeCode, strictPassthrough: true, modelMapping: undefined } };
      const countMarker = warnings.length;
      const directRes = await handleClaudeCountTokens(new Request("http://localhost/v1/messages/count_tokens", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "sk-ant-caller", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "count" }] }),
      }), strictOnlyCfg, strictOnlyCfg);
      await directRes.text().catch(() => "");
      const directLines = warnings.slice(countMarker).filter(l => l.includes("level=warn upstream failure"));
      expect(directLines.some(l => l.includes("route=/v1/messages/count_tokens") && l.includes("upstream_request_id=lgw-http-count"))).toBe(true);
    } finally {
      console.warn = origWarn;
      await server.stop(true);
      upstream.closeAllConnections?.();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      resetContextRelayActivationForTests();
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      removeTreeWithRetry(codexHome);
    }
  });
});

test("bare context_length_exceeded logs status=400 and code=context_length_exceeded on warning line", () => {
  const log = context();
  log.terminalSource = "synthetic";
  inspectResponseLogJson(log, JSON.stringify({
    type: "error",
    error: {
      type: "invalid_request_error",
      code: "context_length_exceeded",
      message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
    },
  }));
  const rows: RequestLogEntry[] = [];
  addFinalRequestLog("bare-context-fixture", Date.now(), log, httpStatusForRequestLogTerminal("failed", log),
    { terminalStatus: "failed", closeReason: "terminal" }, entry => rows.push(entry));
  expect(rows).toHaveLength(1);
  expect(rows[0]!.status).toBe(400);
  expect(rows[0]!.upstreamErrorType).toBe("invalid_request_error");
  expect(rows[0]!.upstreamErrorCode).toBe("context_length_exceeded");
  expect(logs.lines("warn").filter(line =>
    /request=bare-context-fixture .*status=400 type=invalid_request_error code=context_length_exceeded .*final=400/.test(line),
  )).toHaveLength(1);
});

test("combo onNativePassthroughTerminal carries bareContextOverflow and clears it on genuine terminal", async () => {
  const prelude = [
    "event: response.created",
    'data: {"type":"response.created","response":{"id":"resp_ctx_1","status":"in_progress"}}',
    "",
    "event: response.in_progress",
    'data: {"type":"response.in_progress","response":{"id":"resp_ctx_1","status":"in_progress"}}',
    "",
    "event: response.output_item.added",
    'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","content":[]}}',
    "",
    "",
  ].join("\n");
  const overflowError = [
    "event: error",
    'data: {"type":"error","error":{"type":"invalid_request_error","code":"context_length_exceeded","message":"Your input exceeds the context window of this model. Please adjust your input and try again."}}',
    "",
    "",
  ].join("\n");
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(prelude);
    setTimeout(() => res.end(overflowError), 50);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const releaseSpendHome = acquireOwnedSpendHome();
  try {
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "a",
      providers: {
        a: { adapter: "openai-responses", baseUrl: `http://127.0.0.1:${address.port}/v1`, allowPrivateNetwork: true, authMode: "key", apiKey: "test-key" },
      },
      combos: {
        "ctx-combo": { strategy: "failover", targets: [{ provider: "a", model: "m1" }] },
      },
    };
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const rows: RequestLogEntry[] = [];
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "combo/ctx-combo", stream: true, input: "hi" }),
    }), config, logCtx, {
      onNativePassthroughTerminal: status => {
        addFinalRequestLog("combo-bare-context", Date.now(), logCtx, httpStatusForRequestLogTerminal(status, logCtx),
          { terminalStatus: status, closeReason: "terminal" }, entry => rows.push(entry));
      },
    });
    await response.text();
    expect(logCtx.bareContextOverflow).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe(400);
    expect(rows[0]!.attempts?.[0]?.status).toBe(400);
    expect(rows[0]!.upstreamErrorCode).toBe("context_length_exceeded");
    expect(logs.lines("warn").filter(line =>
      /request=combo-bare-context .*status=400 type=invalid_request_error code=context_length_exceeded .*final=400/.test(line),
    )).toHaveLength(1);
    // A subsequent genuine response.failed terminal clears bareContextOverflow and records its own status.
    const superseded: RequestLogContext = { ...logCtx, terminalSource: "upstream" };
    inspectResponseLogJson(superseded, JSON.stringify({
      type: "response.failed",
      response: { error: { type: "server_error", code: "server_is_overloaded", message: "Server is overloaded" } },
    }));
    expect(superseded.bareContextOverflow).toBeUndefined();
    const supersededRows: RequestLogEntry[] = [];
    addFinalRequestLog("combo-bare-context-superseded", Date.now(), superseded, httpStatusForRequestLogTerminal("failed", superseded),
      { terminalStatus: "failed", closeReason: "terminal" }, entry => supersededRows.push(entry));
    expect(supersededRows[0]!.status).toBe(503);
  } finally {
    releaseSpendHome();
    server.close();
  }
});
