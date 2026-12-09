/**
 * Anthropic server-side refusal fallback on the Responses route: the operator's fallback policy
 * decides the opt-in, and a substituted model is recorded as the one that served the turn.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleResponses } from "../../src/server/responses/core";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { resetWorkflowBudgetsForTest } from "../../src/lib/workflow-budget";
import { bindWorkflowBudgetConfig } from "../../src/lib/workflow-budget-config";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import * as proxyEnv from "../../src/lib/proxy-env";

const originalFetch = globalThis.fetch;
const originalHome = process.env.OPENCODEX_HOME;
let testDir = "";
let releaseSpendHome: (() => void) | undefined;
const inactiveFetch = (() => { throw new Error("No active in-memory refusal-fallback fixture"); }) as typeof fetch;
let fixtureFetch = inactiveFetch;
let configuredFetch: ReturnType<typeof spyOn> | undefined;

function config(fallback?: OcxConfig["fallback"]): OcxConfig {
  return {
    defaultProvider: "anthropic-apikey",
    ...(fallback ? { fallback } : {}),
    providers: {
      "anthropic-apikey": {
        adapter: "anthropic",
        baseUrl: "https://api.anthropic.com",
        authMode: "key",
        apiKey: "test-token",
        models: ["claude-opus-5-5"],
        fetch: (input: RequestInfo | URL, init?: RequestInit) => fixtureFetch(input, init),
      },
    },
  } as OcxConfig;
}

function request(): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "anthropic-apikey/claude-opus-5-5", stream: false, store: false, input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
    ] }),
  });
}

interface Send { body: Record<string, unknown>; headers: Headers }

/** Anthropic answers from its fallback model after a decline before any output. */
function fakeUpstream(): Send[] {
  const sends: Send[] = [];
  fixtureFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sends.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown>, headers: new Headers(init?.headers) });
    return Response.json({
      id: "msg-ok", type: "message", role: "assistant", model: "claude-opus-4-8",
      content: [
        { type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" }, trigger: { type: "refusal", category: "cyber" } },
        { type: "text", text: "ok" },
      ],
      stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
    });
  }) as typeof fetch;
  globalThis.fetch = fixtureFetch;
  return sends;
}

beforeEach(() => {
  resetWorkflowBudgetsForTest();
  clearKeyCooldowns();
  testDir = mkdtempSync(join(tmpdir(), "ocx-anthropic-refusal-fallback-"));
  process.env.OPENCODEX_HOME = testDir;
  releaseSpendHome = acquireOwnedSpendHome();
  fixtureFetch = inactiveFetch;
  configuredFetch = spyOn(proxyEnv, "configuredOutboundFetch").mockImplementation((input, init) => fixtureFetch(input, init));
});

afterEach(() => {
  try {
    releaseSpendHome?.();
  } finally {
    releaseSpendHome = undefined;
    fixtureFetch = inactiveFetch;
    configuredFetch?.mockRestore(); configuredFetch = undefined;
    globalThis.fetch = originalFetch;
    if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = originalHome;
    rmSync(testDir, { recursive: true, force: true });
    resetWorkflowBudgetsForTest();
    bindWorkflowBudgetConfig(null);
    clearKeyCooldowns();
  }
});

describe("Anthropic refusal fallback on the Responses route", () => {
  test("opts in by default and records the fallback model as the one that served the turn", async () => {
    const sends = fakeUpstream();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const response = await handleResponses(request(), config(), logCtx);
    const body = await response.json() as { output: { type: string; content?: { text?: string }[] }[] };

    expect(response.status).toBe(200);
    expect(sends).toHaveLength(1);
    expect(sends[0]?.body.fallbacks).toBe("default");
    expect(sends[0]?.headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    expect(body.output.flatMap(item => item.content ?? []).map(part => part.text)).toContain("ok");
    expect(logCtx.servedModel).toBe("claude-opus-4-8");
  });

  test.each([
    ["globally", { model: false }],
    ["for the route the client named", { routes: { "anthropic-apikey/claude-opus-5-5": { model: false } } }],
    ["for the provider", { providers: { "anthropic-apikey": { model: false } } }],
  ] as const)("does not opt in when the operator refuses model hops %s", async (_label, fallback) => {
    const sends = fakeUpstream();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const response = await handleResponses(request(), config(fallback as OcxConfig["fallback"]), logCtx);
    await response.text();

    expect(sends).toHaveLength(1);
    expect(sends[0]?.body.fallbacks).toBeUndefined();
    expect(sends[0]?.headers.get("anthropic-beta") ?? "").not.toContain("server-side-fallback-2026-07-01");
  });

  test.each([
    ["a combo attempt, whose selector tries the next target itself", { comboAttempt: true }],
    ["a routing-profile candidate", { policyFallbackCandidate: true }],
  ] as const)("%s is not opted in", async (_label, options) => {
    const sends = fakeUpstream();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    await (await handleResponses(request(), config(), logCtx, options)).text();
    expect(sends[0]?.body.fallbacks).toBeUndefined();
  });

  test("a Claude client, which runs its own refusal fallback, is not opted in", async () => {
    const sends = fakeUpstream();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    await (await handleResponses(request(), config(), logCtx, { inboundWire: "anthropic" })).text();
    expect(sends[0]?.body.fallbacks).toBeUndefined();
  });

  test("a provider-only refusal of provider hops leaves the model hop allowed", async () => {
    const sends = fakeUpstream();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    await (await handleResponses(request(), config({ provider: false }), logCtx)).text();
    expect(sends[0]?.body.fallbacks).toBe("default");
  });
});
