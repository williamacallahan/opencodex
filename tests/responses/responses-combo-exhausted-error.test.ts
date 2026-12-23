import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { clearComboSelectionState, clearComboTargetCooldowns, coolComboTarget, snapshotComboQuotaCooldowns } from "../../src/combos";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { clearCachedProviderQuotas, setCachedProviderQuotaForTests } from "../../src/providers/quota-routing-cache";
import type { ProviderQuota } from "../../src/providers/quota-types";
import { handleComboResponses, handleResponses } from "../../src/server/responses/core";
import { comboExecutionBudgetPolicy, executeComboResponses } from "../../src/server/responses/core-combo";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { jsonUtf8Bytes } from "../../src/lib/json-byte-size";
import { createProtocolEnvelope } from "../../src/protocols/envelope";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { addFinalRequestLog, getRequestLogEntries, inspectResponseLogJson } from "../../src/server/request-log";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import type { RequestLogContext } from "../../src/server/request-log";
import { comboUnavailableResponse } from "../../src/server/responses/core-errors";
import { markProxyError } from "../../src/lib/client-error-body";
import { normalizeMessagesProxyRefusal } from "../../src/lib/messages-error-body";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTurnDispatchReceipt } from "../../src/lib/provider-admission-wait";
import * as upstreamRetry from "../../src/lib/upstream-retry";

/**
 * A spent primary followed by a fallback that refuses its own credential or plan must surface
 * the primary's quota answer. Production returned "OpenAI account pool has no usable account
 * credential" while every Claude account was out of quota.
 */
const originalFetch = globalThis.fetch;
let releaseSpendHome: (() => void) | undefined;

const reset = (): void => {
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearKeyCooldowns();
};
beforeEach(() => {
  reset();
  releaseSpendHome = acquireOwnedSpendHome();
});
afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  globalThis.fetch = originalFetch;
  reset();
});

const provider = (name: string) => ({
  adapter: "openai-chat",
  baseUrl: `https://${name}.example/v1`,
  authMode: "key",
  apiKey: `sk-${name}`,
  models: [`model-${name}`],
});
const config = {
  defaultProvider: "primary",
  providers: { primary: provider("primary"), fallback: provider("fallback") },
  combos: {
    fan: {
      strategy: "failover",
      targets: [
        { provider: "primary", model: "model-primary" },
        { provider: "fallback", model: "model-fallback" },
      ],
    },
  },
} as unknown as OcxConfig;

const request = (): Request => new Request("http://localhost/v1/responses", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "combo/fan", stream: false, input: "hello" }),
});

// Inspect each child's error as the native response logging path does, so the fixture carries
// distinct diagnostics even for adapters whose early HTTP refusal has no terminal callback.
async function loggedCombo(cfg: OcxConfig, logCtx: RequestLogContext, sendBudget?: ReturnType<typeof createRequestExecutionBudget>): Promise<Response> {
  const req = request();
  return executeComboResponses(req, await req.clone().json(), "fan", cfg, logCtx, {
    dispatchReceipt: createTurnDispatchReceipt(), translatorBudget: createTranslatorBudget(), sendBudget,
  }, {
    handleComboResponses,
    handleResponses: async (...args) => {
      const response = await handleResponses(...args);
      inspectResponseLogJson(args[2], await response.clone().text());
      return response;
    },
  });
}

function upstream(fallbackStatus: number, fallbackMessage: string, primaryStatus = 429): string[] {
  const hosts: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).host;
    hosts.push(host);
    return host.startsWith("primary")
      ? Response.json({ error: { message: "weekly usage limit reached", type: "rate_limit_error" } }, { status: primaryStatus })
      : Response.json({ error: { message: fallbackMessage, type: "invalid_request_error" } }, { status: fallbackStatus });
  }) as typeof fetch;
  return hosts;
}

// Exercise the real reject-policy eligibility path and native dispatch seam with a budget for
// one retained copy: eligibility reads the source in place, so only the dispatched child copies.
async function nativeCombo(cfg = config, status = 200) {
  const nativeConfig: OcxConfig = {
    ...cfg,
    protocols: { unrepresentable: "reject", rollout: { nativeChatCombos: true } },
  };
  const chatBody = { model: "combo/fan", stream: false, n: 2, messages: [{ role: "user", content: "hello" }] };
  const budget = createTranslatorBudget({ maxTurnBytes: jsonUtf8Bytes(chatBody) });
  const envelope = createProtocolEnvelope({ inbound: "chat", body: chatBody, translatorBudget: budget });
  const copies: Record<string, unknown>[] = [];
  const dispatched: string[] = [];
  const req = request();
  try {
    const response = await executeComboResponses(req, await req.clone().json(), "fan", nativeConfig,
      { model: "", provider: "" }, {
        dispatchReceipt: createTurnDispatchReceipt(), translatorBudget: budget,
        sendBudget: createRequestExecutionBudget(),
        protocolSource: {
          inbound: "chat",
          envelope: {
            ...envelope,
            freshBody: () => {
              const copy = envelope.freshBody();
              copies.push(copy);
              return copy;
            },
          },
          dispatchNativeChild: async ({ route, finishLog }) => {
            dispatched.push(route.providerName);
            finishLog(status);
            return status === 200
              ? Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] })
              : Response.json({ error: { message: "invalid api key", type: "authentication_error" } }, { status });
          },
        },
      }, { handleResponses, handleComboResponses });
    return { response, dispatched, copies, overflows: budget.snapshot().overflows };
  } finally {
    budget.dispose();
  }
}

describe("combo exhaustion reports the primary's quota refusal", () => {
  for (const exit of ["disabled", "cooling", "metered", "send-budget", "fallback-off"] as const) {
    test(`context refusal with no later send: ${exit}`, async () => {
      const cfg: OcxConfig = {
        ...config,
        providers: { ...config.providers, fallback: { ...config.providers.fallback!, disabled: exit === "disabled" } },
        combos: { fan: { strategy: "failover", targets: [
          { provider: "primary", model: "model-primary" },
          { provider: "fallback", model: "model-fallback", metered: exit === "metered" },
        ] } },
        ...(exit === "fallback-off" ? { fallback: { provider: false } } : {}),
      };
      if (exit === "cooling") coolComboTarget("fan", { provider: "fallback", model: "model-fallback" }, { retryAfter: "120", status: 429 });
      const budget = createRequestExecutionBudget();
      const hosts: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        hosts.push(new URL(input instanceof Request ? input.url : String(input)).host);
        if (exit === "send-budget") budget.used = comboExecutionBudgetPolicy(2).maxTotalModelSends;
        return Response.json({ error: { message: "Please reduce the length of the messages or completion." } }, { status: 400 });
      }) as typeof fetch;
      const logCtx = { model: "", provider: "" } as RequestLogContext;
      const response = await loggedCombo(cfg, logCtx, budget);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: {
        code: exit === "fallback-off" ? "fallback_refused" : "context_length_exceeded",
      } });
      expect(hosts).toEqual(["primary.example"]);
      expect(logCtx.upstreamError).toContain("Please reduce the length");
      expect(logCtx.attempts).toMatchObject([{ provider: "primary", status: 400, sendCount: 1 }]);
      expect(logCtx.attempts).toHaveLength(1);
      const warnings = spyOn(console, "warn").mockImplementation(() => {});
      try {
        addFinalRequestLog("req-combo-hop-blocked", Date.now(), logCtx, response.status, undefined, () => {});
        const warning = warnings.mock.calls.flat().find(line => typeof line === "string" && line.includes("upstream failure"));
        const blockedBy = exit === "send-budget" ? "total-exhausted" : exit === "fallback-off" ? "fallback-policy" : "no-selectable-target";
        expect(warning).toContain(`combo_preflight=skipped combo_hop_blocked=${blockedBy}`);
        expect(warning).not.toContain("Please reduce the length");
      } finally {
        warnings.mockRestore();
      }
    });
  }

  test("fallback policy attributes a blocked hop to the retained failure after a scoped spend refusal", async () => {
    const cfg = {
      ...config,
      providers: { ...config.providers, primary: { ...config.providers.primary!, models: ["model-primary", "model-second"] } },
      combos: { fan: { strategy: "failover", targets: [
        { provider: "primary", model: "model-primary" },
        { provider: "primary", model: "model-second" },
        { provider: "fallback", model: "model-fallback" },
      ] } },
      fallback: { provider: false },
    } as unknown as OcxConfig;
    const hosts: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      hosts.push(new URL(input instanceof Request ? input.url : String(input)).host);
      return Response.json({ error: { message: "unavailable" } }, { status: 503 });
    }) as typeof fetch;
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const req = request();
    const response = await executeComboResponses(req, await req.clone().json(), "fan", cfg, logCtx, {
      dispatchReceipt: createTurnDispatchReceipt(), translatorBudget: createTranslatorBudget(), sendBudget: createRequestExecutionBudget(),
    }, {
      handleComboResponses,
      handleResponses: async (...args) => {
        if ((args[3]?.preParsedBody as { model?: string })?.model === "primary/model-second") {
          return markProxyError(Response.json({ error: { code: "workflow_spend_exhausted", message: "spend limit" } }, {
            status: 429, headers: { "x-opencodex-local-refusal": "workflow_spend_exhausted" },
          }));
        }
        return handleResponses(...args);
      },
    });
    expect(response.status).toBe(503);
    expect(hosts).toEqual(["primary.example"]);
    expect(logCtx.attempts).toMatchObject([
      { ordinal: 1, status: 503, sendCount: 1 },
      { ordinal: 2, status: 429, sendCount: 0 },
    ]);
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      addFinalRequestLog("req-scoped-spend-hop", Date.now(), logCtx, response.status, undefined, () => {});
      const lines = warnings.mock.calls.flat().filter(line => typeof line === "string" && line.includes("upstream failure"));
      expect(lines.find(line => line.includes("attempt=1 "))).toContain("combo_preflight=skipped combo_hop_blocked=fallback-policy");
      expect(lines.find(line => line.includes("attempt=2 "))).not.toContain("combo_hop_blocked=fallback-policy");
    } finally { warnings.mockRestore(); }
  });

  test("a later fatal validation refusal overrides a retained context refusal", async () => {
    const hosts: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const host = new URL(input instanceof Request ? input.url : String(input)).host;
      hosts.push(host);
      return Response.json({ error: { message: host.startsWith("primary")
        ? "Please reduce the length of the messages or completion." : "Invalid JSON" } }, { status: 400 });
    }) as typeof fetch;
    const logCtx = { model: "", provider: "" } as RequestLogContext;
    const response = await loggedCombo(config, logCtx);
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).toContain("Invalid JSON");
    expect(text).not.toContain("context_length_exceeded");
    expect(logCtx.upstreamError).toContain("Invalid JSON");
    expect(hosts).toEqual(["primary.example", "fallback.example"]);
  });

  test("context exhaustion retains diagnostics and charges each failed attempt once", async () => {
    const hosts: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const host = new URL(input instanceof Request ? input.url : String(input)).host;
      hosts.push(host);
      return host.startsWith("primary")
        ? Response.json({ error: { message: "Please reduce the length of the messages or completion." } }, { status: 400 })
        : Response.json({ error: { message: "backup unavailable" } }, { status: 404 });
    }) as typeof fetch;
    const logCtx = { model: "", provider: "" } as RequestLogContext;
    const response = await loggedCombo(config, logCtx, createRequestExecutionBudget());
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "context_length_exceeded" } });
    expect(hosts).toEqual(["primary.example", "fallback.example"]);
    expect(logCtx.upstreamError).toContain("Please reduce the length");
    expect(logCtx.attempts).toMatchObject([
      { provider: "primary", status: 400, sendCount: 1 },
      { provider: "fallback", status: 404, sendCount: 1 },
    ]);
    expect(logCtx.attempts).toHaveLength(2);
  });

  for (const cooled of [false, true]) {
    test(`a successful native Chat combo skips unused quota eligibility (cooldown: ${cooled})`, async () => {
      if (cooled) coolComboTarget("fan", { provider: "fallback", model: "model-fallback" }, { retryAfter: "120", status: 429 });
      const { response, dispatched, copies, overflows } = await nativeCombo();
      expect(response.status).toBe(200);
      expect(dispatched).toEqual(["primary"]);
      expect(copies.map(copy => copy.model)).toEqual(["primary/model-primary"]);
      expect(overflows).toBe(0);
    });
  }

  test("a request-ineligible quota snapshot cannot replace the fallback's 401", async () => {
    coolComboTarget("fan", { provider: "primary", model: "model-primary" }, { retryAfter: "120", status: 429 });
    const bridged = { ...config, providers: { ...config.providers, primary: { ...config.providers.primary!, adapter: "openai-responses" } } };
    // n: 2 cannot traverse this primary's Responses bridge under the reject policy.
    const { response, dispatched, overflows } = await nativeCombo(bridged, 401);
    expect(dispatched).toEqual(["fallback"]);
    expect(response.status).toBe(401);
    expect(response.headers.get("retry-after")).toBeNull();
    expect(overflows).toBe(0);
  });

  test("a cooled primary still eligible for the request answers with its cooldown over the fallback's 401", async () => {
    coolComboTarget("fan", { provider: "primary", model: "model-primary" }, { retryAfter: "120", status: 429 });
    const { response, dispatched, overflows } = await nativeCombo(config, 401);
    expect(dispatched).toEqual(["fallback"]);
    expect(response.status).toBe(503);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    // Eligibility for the cooled primary reads the source in place: no copy, so no budget overflow.
    expect(overflows).toBe(0);
  });

  test("quota cooldown snapshots retain usable targets and expiry for 429 and 402", () => {
    for (const status of [429, 402]) {
      coolComboTarget("fan", { provider: "primary", model: "model-primary" }, { retryAfter: "120", status, now: 1_000 });
      expect(snapshotComboQuotaCooldowns(config, "fan", 1_000)).toMatchObject([
        { target: { provider: "primary", model: "model-primary" }, cooldownUntil: 121_000 },
      ]);
      const disabled = { ...config, providers: { ...config.providers, primary: { ...config.providers.primary!, disabled: true } } };
      expect(snapshotComboQuotaCooldowns(disabled, "fan", 1_000)).toEqual([]);
      expect(snapshotComboQuotaCooldowns(config, "fan", 121_000)).toEqual([]);
    }
    coolComboTarget("fan", { provider: "primary", model: "model-primary" }, { retryAfter: "120", now: 1_000 });
    expect(snapshotComboQuotaCooldowns(config, "fan", 1_000)).toEqual([]);
  });

  for (const [primary, status, message] of [
    [429, 401, "OpenAI account pool has no usable account credential"],
    [429, 400, "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account."],
    [429, 403, "forbidden"],
    [402, 401, "invalid api key"],
  ] as const) {
    test(`a primary ${primary} over a fallback ${status}`, async () => {
      const hosts = upstream(status, message, primary);
      const logCtx = { model: "", provider: "" } as RequestLogContext;
      const response = await loggedCombo(config, logCtx);
      expect(hosts).toEqual(["primary.example", "fallback.example"]);
      // The fallback's own refusal cools it too, but no wait repairs that: the usage limit is the answer.
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ error: { code: "usage_limit_reached",
        message: "Usage limit reached for model-primary on primary. The provider did not give a return date." } });
      expect(logCtx.upstreamError).toContain("weekly usage limit reached");
      expect(logCtx.attempts).toMatchObject([
        { provider: "primary", status: primary, sendCount: 1 },
        { provider: "fallback", status, sendCount: 1 },
      ]);
      expect(logCtx.attempts).toHaveLength(2);
    });
  }

  test("a primary already cooled before the request answers with the cooldown, not the fallback", async () => {
    coolComboTarget("fan", { provider: "primary", model: "model-primary" }, { retryAfter: "120", status: 429 });
    coolComboTarget("fan", { provider: "removed", model: "unused" }, { retryAfter: "1", status: 502 });
    const hosts = upstream(401, "OpenAI account pool has no usable account credential");
    const response = await handleResponses(request(), config, { model: "", provider: "" } as RequestLogContext);
    expect(hosts).toEqual(["fallback.example"]);
    expect(response.status).toBe(503);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThanOrEqual(119);
    expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(120);
    const body = await response.text();
    expect(body).toContain("No available targets for combo");
    expect(body).not.toContain("No available targets for combo: fan");
    expect(body).toContain("retry in ~2m");
  });

  test("a target cooled earlier by a 502 does not replace the fallback's 401", async () => {
    coolComboTarget("fan", { provider: "primary", model: "model-primary" }, { retryAfter: "120", status: 502 });
    const hosts = upstream(401, "invalid api key");
    const response = await handleResponses(request(), config, { model: "", provider: "" } as RequestLogContext);
    expect(hosts).toEqual(["fallback.example"]);
    expect(response.status).toBe(401);
    expect(response.headers.get("retry-after")).toBeNull();
    expect(await response.text()).toContain("invalid api key");
  });

  test("a disabled target's quota cooldown does not replace the eligible target's 401", async () => {
    coolComboTarget("fan", { provider: "primary", model: "model-primary" }, { retryAfter: "120", status: 429 });
    const disabled = {
      ...config,
      providers: { ...config.providers, primary: { ...config.providers.primary!, disabled: true } },
    } as OcxConfig;
    const hosts = upstream(401, "invalid api key");
    const response = await handleResponses(request(), disabled, { model: "", provider: "" } as RequestLogContext);
    expect(hosts).toEqual(["fallback.example"]);
    expect(response.status).toBe(401);
    expect(await response.text()).toContain("invalid api key");
  });

  test("a cooldown this request created does not replace the fallback's own refusal", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const host = new URL(input instanceof Request ? input.url : String(input)).host;
      return host.startsWith("primary")
        ? Response.json({ error: { message: "bad gateway", type: "server_error" } }, { status: 502 })
        : Response.json({ error: { message: "invalid api key", type: "authentication_error" } }, { status: 401 });
    }) as typeof fetch;
    const response = await handleResponses(request(), config, { model: "", provider: "" } as RequestLogContext);
    expect(response.status).toBe(401);
    expect(await response.text()).toContain("invalid api key");
  });

  test("a send budget refused before the third target still reports the primary's 429", async () => {
    const budget = createRequestExecutionBudget();
    const three = {
      ...config,
      providers: { ...config.providers, third: provider("third") },
      combos: {
        fan: {
          strategy: "failover",
          targets: [...config.combos!.fan!.targets, { provider: "third", model: "model-third" }],
        },
      },
    } as unknown as OcxConfig;
    const hosts = upstream(401, "OpenAI account pool has no usable account credential");
    const fetchUpstream = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await fetchUpstream(input, init);
      if (hosts.length === 2) budget.used = 1_000;
      return response;
    }) as typeof fetch;
    const logCtx = { model: "", provider: "" } as RequestLogContext;
    const response = await loggedCombo(three, logCtx, budget);
    expect(hosts).toEqual(["primary.example", "fallback.example"]);
    expect(response.status).toBe(429);
    expect(await response.text()).toContain("weekly usage limit reached");
    expect(logCtx.upstreamError).toContain("weekly usage limit reached");
    expect(logCtx.attempts).toMatchObject([
      { provider: "primary", status: 429, sendCount: 1 },
      { provider: "fallback", status: 401, sendCount: 1 },
    ]);
    expect(logCtx.attempts).toHaveLength(2);
  });

  test("the hop warning names the classified condition, never the upstream text", async () => {
    const key = "sk-proj-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6";
    globalThis.fetch = (async () => Response.json(
      { error: { code: "invalid_api_key", message: `Incorrect API key provided: ${key}.\nRotate it.` } },
      { status: 401 },
    )) as unknown as typeof fetch;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await loggedCombo(config, { model: "", provider: "" });
      const line = warn.mock.calls.map(call => String(call[0])).find(text => text.includes("target 1 (primary) failed with"));
      expect(line).toMatch(/failed with 401 after \d+ms: auth_failed$/);
      expect(line).not.toContain(key);
      expect(line).not.toContain("Incorrect API key");
    } finally {
      warn.mockRestore();
    }
  });

  test("the hop warning never prints a parsed upstream code", async () => {
    const credential = "synthetic-multipart-credential";
    globalThis.fetch = (async () => Response.json({ error: {
      code: `name="authorization"\r\n\r\n${credential}`,
      message: "upstream refused",
    } }, { status: 502 })) as unknown as typeof fetch;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await loggedCombo(config, { model: "", provider: "" });
      const line = warn.mock.calls.map(call => String(call[0])).find(text => text.includes("target 1 (primary) failed with"));
      expect(line).toBeDefined();
      expect(line!.includes(credential)).toBe(false);
      expect(line).toMatch(/failed with 502 after \d+ms: upstream_failed$/);
      expect(line).not.toContain("upstream refused");
    } finally { warn.mockRestore(); }
  });

  test("the hop warning classifies from the structured error type", async () => {
    globalThis.fetch = (async () => Response.json(
      { error: { type: "insufficient_quota", message: "generic" } },
      { status: 429 },
    )) as unknown as typeof fetch;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await loggedCombo(config, { model: "", provider: "" });
      const line = warn.mock.calls.map(call => String(call[0])).find(text => text.includes("target 1 (primary) failed with"));
      expect(line).toMatch(/failed with 429 after \d+ms: billing_exhausted$/);
      expect(line).not.toContain("generic");
    } finally { warn.mockRestore(); }
  });

  test("the hop warning never logs an unparsed upstream body", async () => {
    globalThis.fetch = (async () => new Response("upstream said: session=abc123 private detail", { status: 502 })) as unknown as typeof fetch;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await loggedCombo(config, { model: "", provider: "" });
      const line = warn.mock.calls.map(call => String(call[0])).find(text => text.includes("target 1 (primary) failed with"));
      expect(line).toMatch(/failed with 502 after \d+ms: upstream_failed$/);
      expect(line).not.toContain("session=abc123");
    } finally {
      warn.mockRestore();
    }
  });

  test.each([502, 503])("a provider's fallback %i remains an attempted failure", async (status) => {
    const hosts = upstream(status, "provider unavailable");
    const log: RequestLogContext = { model: "", provider: "" };
    const response = await handleResponses(request(), config, log);
    expect(response.status).toBe(status);
    expect(await response.text()).toContain("provider unavailable");
    expect(hosts.at(-1)).toBe("fallback.example");
    expect(log.attempts?.at(-1)).toMatchObject({ provider: "fallback", status });
    expect(log.attempts?.at(-1)?.sendCount).toBeGreaterThan(0);
    expect(log.localTerminalReason).toBeUndefined();
  });
});

describe("zero-attempt combo refusal names why each target was excluded", () => {
  afterEach(() => clearCachedProviderQuotas());

  test.each(["provider-unavailable", "eligible-cooldown", "zero-wait", "metered-only"] as const)("Messages logs a local %s decision with only proven retry advice", async (mode) => {
    const permanent = mode === "provider-unavailable" || mode === "metered-only";
    const logReason = permanent ? "combo-selection-provider-unavailable" : "combo-selection-cooldown";
    const cfg: OcxConfig = {
      ...config,
      claudeCode: { ...config.claudeCode, enabled: true },
      combos: { fan: { strategy: "failover", waitForCooldownMs: mode === "eligible-cooldown" ? 100 : 0, targets: [
        { provider: "primary", model: "model-primary", metered: mode === "metered-only" },
        { provider: "fallback", model: "model-fallback" },
      ] } },
      providers: {
        ...config.providers,
        primary: { ...config.providers.primary!, autoRollover: mode !== "provider-unavailable" },
        fallback: { ...config.providers.fallback!, autoRollover: false },
      },
    };
    coolComboTarget("fan", { provider: "primary", model: "model-primary" }, { retryAfter: "120", status: 429 });
    coolComboTarget("fan", { provider: "fallback", model: "model-fallback" }, { retryAfter: "5", status: 429 });
    const reject = (): never => { throw new Error("selection refusal cannot send"); };
    globalThis.fetch = Object.assign(async () => reject(), { preconnect: reject });
    const req = new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "combo/fan", messages: [{ role: "user", content: "hello" }], max_tokens: 16 }),
    });
    const requestId = crypto.randomUUID();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await handleClaudeMessages(req, cfg, { model: "", provider: "" }, { requestId, start: Date.now() });
      if (permanent) {
        expect(response.status).toBe(503);
        expect(response.headers.get("x-should-retry")).toBe("false");
        expect(response.headers.get("retry-after")).toBeNull();
        expect(await response.text()).not.toContain("retry in");
      } else {
        expect(response.status).toBe(529);
        expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(110);
        expect(await response.json()).toMatchObject({ error: { type: "overloaded_error" } });
      }
      const row = getRequestLogEntries().find(entry => entry.requestId === requestId);
      expect(row).toMatchObject({ status: 503, terminalSource: "synthetic", errorCode: "combo_unavailable",
        localTerminalReason: logReason, failureCause: permanent ? "local-refusal" : "transport-unsent" });
      expect(row?.attempts).toBeUndefined();
      expect(row?.upstreamCondition).toBeUndefined();
      expect(row?.upstreamErrorType).toBeUndefined();
      expect(row?.upstreamErrorCode).toBeUndefined();
      const warnings = warn.mock.calls.map(([line]) => String(line)).filter(line => line.includes(requestId));
      expect(warnings.some(line => line.includes("level=warn local refusal") && line.includes(`reason=${logReason}`))).toBe(true);
      expect(warnings.some(line => line.includes("upstream failure"))).toBe(false);
    } finally { warn.mockRestore(); }
  });

  test("after a wait, Messages reports the next eligible target's cooldown", async () => {
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const primary = { provider: "primary", model: "model-primary" };
    coolComboTarget("fan", primary, { retryAfter: "1", status: 429, now });
    coolComboTarget("fan", { provider: "fallback", model: "model-fallback" }, { retryAfter: "10", status: 429, now });
    const sleep = spyOn(upstreamRetry, "sleepWithAbort").mockImplementation(async ms => {
      now += ms;
      coolComboTarget("fan", primary, { retryAfter: "20", status: 429, now });
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const reject = (): never => { throw new Error("all targets remain cooling"); };
    globalThis.fetch = Object.assign(async () => reject(), { preconnect: reject });
    const cfg: OcxConfig = { ...config, claudeCode: { enabled: true },
      combos: { fan: { ...config.combos!.fan!, waitForCooldownMs: 1_000 } } };
    const requestId = crypto.randomUUID();
    try {
      const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "combo/fan", messages: [{ role: "user", content: "hello" }], max_tokens: 16 }),
      }), cfg, { model: "", provider: "" }, { requestId, start: now });
      expect(response.status).toBe(529);
      expect(response.headers.get("retry-after")).toBe("9");
      expect(await response.text()).toContain("retry in ~9s");
      expect(getRequestLogEntries().find(row => row.requestId === requestId)).toMatchObject({
        localTerminalReason: "combo-selection-cooldown", failureCause: "transport-unsent",
      });
    } finally { warn.mockRestore(); sleep.mockRestore(); clock.mockRestore(); }
  });

  test("a compatible metered target without consent cannot hide a mandatory tool refusal", async () => {
    const reject = (): never => { throw new Error("no target may send this mandatory tool choice"); };
    globalThis.fetch = Object.assign(async () => reject(), { preconnect: reject });
    const cfg: OcxConfig = {
      ...config,
      providers: {
        primary: { ...config.providers.primary!, adapter: "openai-responses", baseUrl: "https://api.meta.ai/v1" },
        fallback: { ...config.providers.fallback!, adapter: "openai-responses" },
      },
      combos: { fan: { strategy: "failover", targets: [
        { provider: "primary", model: "model-primary" },
        { provider: "fallback", model: "model-fallback", metered: true },
      ] } },
    };
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "combo/fan", input: "hello", tool_choice: "required",
        tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }] }),
    }), cfg, { model: "", provider: "" });
    expect(response.status).toBe(503);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.get("retry-after")).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: "combo_unavailable",
      message: "No available targets for combo; targets cannot preserve mandatory tool_choice" } });
  });

  test("Chat does not invite retry when the proxy has no enabled provider", async () => {
    const cfg: OcxConfig = { ...config, providers: {
      primary: { ...config.providers.primary!, autoRollover: false },
      fallback: { ...config.providers.fallback!, autoRollover: false },
    } };
    const response = await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "combo/fan", messages: [{ role: "user", content: "hello" }] }),
    }), cfg, { model: "", provider: "" });
    expect(response.status).toBe(503);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.get("retry-after")).toBeNull();
    expect((await response.json()).error.code).toBe("combo_unavailable");
  });

  test("missing, disabled, quota-spent, cooling and request-ineligible targets each carry a reason", async () => {
    setCachedProviderQuotaForTests("spent", { updatedAt: Date.now(), weeklyPercent: 100 } as ProviderQuota);
    coolComboTarget("all", { provider: "cooling", model: "model-cooling" }, { retryAfter: "42", status: 429 });
    const cfg = {
      defaultProvider: "spent",
      providers: {
        off: { ...provider("off"), disabled: true },
        spent: provider("spent"),
        cooling: provider("cooling"),
        metered: provider("metered"),
      },
      combos: {
        all: {
          strategy: "failover",
          targets: [
            { provider: "gone", model: "model-gone" },
            { provider: "off", model: "model-off" },
            { provider: "spent", model: "model-spent" },
            { provider: "cooling", model: "model-cooling" },
            { provider: "metered", model: "model-metered", metered: true },
          ],
        },
      },
    } as unknown as OcxConfig;
    globalThis.fetch = (async () => { throw new Error("no target may be dispatched"); }) as unknown as typeof fetch;
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "combo/all", stream: false, input: "hello" }),
    }), cfg, { model: "", provider: "" } as RequestLogContext);
    expect(response.status).toBe(503);
    const { error } = await response.json() as { error: { code: string; message: string } };
    expect(error.code).toBe("combo_unavailable");
    expect(error.message).toMatch(/^No available targets for combo \(5 targets; target 1 \(gone\): provider missing; target 2 \(off\): provider disabled; target 3 \(spent\): out of usage, no return date given; target 4 \(cooling\): rate limited \(too many requests\) for \d+[sm]; target 5 \(metered\): ineligible for this request\) \(retry in ~\d+s\)$/);
  });
});

describe("the Messages listener names the earliest combo recovery too", () => {
  const messagesRequest = () => new Request("http://localhost/v1/messages", { method: "POST" });

  test("an HTTP-date cooldown gives the body the same wait as the header", async () => {
    const at = new Date(Math.ceil(Date.now() / 1000) * 1000 + 90_000).toUTCString();
    const response = comboUnavailableResponse("No available targets for combo", { retryAfter: at });
    const seconds = Number(response.headers.get("retry-after"));
    expect(Number.isInteger(seconds) && seconds > 0).toBe(true);
    const { error } = await response.json() as { error: { message: string } };
    expect(error.message).toBe(`No available targets for combo (retry in ~${seconds < 60 ? `${seconds}s` : `${Math.ceil(seconds / 60)}m`})`);
  });

  test("the fixed Messages sentence carries the clamped retry advice before its period", async () => {
    const response = comboUnavailableResponse("No available targets for combo (1 target; target 1 (a): cooldown)", {
      retryAfter: "120",
      presentation: "combo",
    });
    const normalized = await normalizeMessagesProxyRefusal(messagesRequest(), response);
    expect(normalized.status).toBe(503);
    expect(normalized.headers.get("retry-after")).toBe("120");
    const { error } = await normalized.json() as { error: { code: string; message: string } };
    expect(error.code).toBe("combo_unavailable");
    expect(error.message).toBe("No available targets for combo; review target availability, quota and cooldowns before retrying (retry in ~2m).");
  });

  test("without usable retry advice the fixed Messages sentence is unchanged", async () => {
    const response = comboUnavailableResponse("No available targets for combo (1 target; target 1 (a): provider missing)", {
      presentation: "combo",
    });
    const normalized = await normalizeMessagesProxyRefusal(messagesRequest(), response);
    const { error } = await normalized.json() as { error: { message: string } };
    expect(error.message).toBe("No available targets for combo; review target availability, quota and cooldowns before retrying.");
  });
});
