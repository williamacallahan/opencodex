import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeForwardedClientHeaderName } from "../../src/lib/provider-client-headers";
import { saveConfig } from "../../src/config";
import { buildOpenAIChatPassthroughRequest, createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import {
  openRouterRoutingConfigError,
  openRouterProviderPayload,
} from "../../src/providers/openrouter-routing";
import { fastPolicyForModel } from "../../src/providers/service-tier";
import { clearKeyCooldowns, rotateProviderTransportOn429 } from "../../src/providers/key-failover";
import { routeModel } from "../../src/router";
import { providerManagementConfigError, safeConfigDTO } from "../../src/server/auth-cors";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

function provider(baseUrl: string, overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return { adapter: "openai-chat", baseUrl, apiKey: "test-key", ...overrides };
}

function parsed(modelId: string, stream = false): OcxParsedRequest {
  return {
    modelId,
    stream,
    context: { messages: [{ role: "user", content: "hello" }], tools: [] },
    options: {},
  };
}

function body(baseUrl: string, modelId: string, overrides: Partial<OcxProviderConfig> = {}, stream = false): Record<string, unknown> {
  const request = createOpenAIChatAdapter(provider(baseUrl, overrides)).buildRequest(parsed(modelId, stream));
  return JSON.parse(request.body as string) as Record<string, unknown>;
}

function passthroughBody(
  providerConfig: OcxProviderConfig,
  modelId: string,
  rawBody: Record<string, unknown> = {},
): Record<string, unknown> {
  const request = buildOpenAIChatPassthroughRequest(providerConfig, {
    messages: [{ role: "user", content: "hello" }],
    ...rawBody,
  }, modelId, false, fastPolicyForModel(providerConfig, modelId, undefined, "chat"));
  return JSON.parse(request.body as string) as Record<string, unknown>;
}

describe("OpenRouter configurable provider routing", () => {
  const deepSeekLock = { openRouterRouting: { only: ["deepseek"], allowFallbacks: false } };

  test("maps the default preference to OpenRouter's wire format", () => {
    expect(body("https://openrouter.ai/api/v1", "deepseek/deepseek-v4-pro", deepSeekLock).provider).toEqual({
      only: ["deepseek"], allow_fallbacks: false,
    });
  });

  test("an exact model preference replaces the provider-wide default", () => {
    const requestBody = body("https://openrouter.ai/api/v1", "anthropic/claude-sonnet-5", {
      openRouterRouting: { order: ["deepseek"], allowFallbacks: false },
      modelOpenRouterRouting: {
        "anthropic/claude-sonnet-5": { only: ["anthropic"], allowFallbacks: true },
      },
    });
    expect(requestBody.provider).toEqual({ only: ["anthropic"], allow_fallbacks: true });
  });

  test("model lookup ignores inherited object keys", () => {
    const requestBody = body("https://openrouter.ai/api/v1", "toString", {
      openRouterRouting: { only: ["anthropic"] },
      modelOpenRouterRouting: {},
    });
    expect(requestBody.provider).toEqual({ only: ["anthropic"] });
  });

  test("Codex-visible routed slugs resolve before exact model preferences are applied", () => {
    const nativeModelId = "anthropic/claude-sonnet-5";
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "openrouter",
      providers: {
        openrouter: provider("https://openrouter.ai/api/v1", {
          models: [nativeModelId],
          modelOpenRouterRouting: {
            [nativeModelId]: { only: ["anthropic"], allowFallbacks: false },
          },
        }),
      },
    };
    const route = routeModel(config, "openrouter/anthropic-claude-sonnet-5");
    expect(route.modelId).toBe(nativeModelId);
    const request = createOpenAIChatAdapter(route.provider).buildRequest(parsed(route.modelId));
    expect(JSON.parse(request.body as string).provider).toEqual({
      only: ["anthropic"], allow_fallbacks: false,
    });
  });

  test("preserves order, only, and the snake-case wire fallback flag", () => {
    expect(openRouterProviderPayload({
      order: ["anthropic", "amazon-bedrock"],
      only: ["anthropic", "amazon-bedrock", "google-vertex"],
      allowFallbacks: false,
    })).toEqual({
      order: ["anthropic", "amazon-bedrock"],
      only: ["anthropic", "amazon-bedrock", "google-vertex"],
      allow_fallbacks: false,
    });
  });

  test("accepts the canonical OpenRouter URL with a trailing slash", () => {
    expect(body("https://openrouter.ai/api/v1/", "deepseek/deepseek-chat", deepSeekLock).provider).toEqual({
      only: ["deepseek"],
      allow_fallbacks: false,
    });
  });

  test("preserves routing on streaming requests", () => {
    const requestBody = body("https://openrouter.ai/api/v1", "deepseek/deepseek-chat", deepSeekLock, true);
    expect(requestBody.provider).toEqual({ only: ["deepseek"], allow_fallbacks: false });
    expect(requestBody.stream_options).toEqual({ include_usage: true });
  });

  test("preserves exact model routing on native Chat passthrough requests", () => {
    const requestBody = passthroughBody(provider("https://openrouter.ai/api/v1", {
      openRouterRouting: { order: ["deepseek"], allowFallbacks: true },
      modelOpenRouterRouting: {
        "anthropic/claude-sonnet-5": { only: ["anthropic"], allowFallbacks: false },
      },
    }), "anthropic/claude-sonnet-5", {
      provider: { only: ["caller-controlled"] },
    });

    expect(requestBody.provider).toEqual({
      only: ["anthropic"], allow_fallbacks: false,
    });
  });

  test("preserves provider-wide routing on native Chat passthrough requests", () => {
    expect(passthroughBody(
      provider("https://openrouter.ai/api/v1", deepSeekLock),
      "deepseek/deepseek-chat",
    ).provider).toEqual({ only: ["deepseek"], allow_fallbacks: false });
  });

  test("resolves routed aliases before applying native Chat model preferences", () => {
    const nativeModelId = "anthropic/claude-sonnet-5";
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "openrouter",
      providers: {
        openrouter: provider("https://openrouter.ai/api/v1", {
          models: [nativeModelId],
          openRouterRouting: { only: ["deepseek"] },
          modelOpenRouterRouting: {
            [nativeModelId]: { only: ["anthropic"], allowFallbacks: false },
          },
        }),
      },
    };
    const route = routeModel(config, "openrouter/anthropic-claude-sonnet-5");
    expect(route.modelId).toBe(nativeModelId);
    expect(passthroughBody(route.provider, route.modelId).provider).toEqual({
      only: ["anthropic"], allow_fallbacks: false,
    });
  });

  test("does not forward a caller provider object to non-OpenRouter passthroughs", () => {
    expect(passthroughBody(
      provider("https://api.deepseek.com/v1"),
      "deepseek-chat",
      { provider: { only: ["caller-controlled"] } },
    ).provider).toBeUndefined();
  });

  test("preserves provider routing after native Chat key rotation", () => {
    const previousHome = process.env.OPENCODEX_HOME;
    const home = mkdtempSync(join(tmpdir(), "ocx-openrouter-routing-"));
    process.env.OPENCODEX_HOME = home;
    clearKeyCooldowns("openrouter");
    const openrouter = provider("https://openrouter.ai/api/v1", {
      authMode: "key",
      apiKey: "key-one",
      apiKeyPool: [{ id: "one", key: "key-one" }, { id: "two", key: "key-two" }],
      openRouterRouting: { only: ["anthropic"], allowFallbacks: false },
    });
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "openrouter",
      providers: { openrouter },
    };
    try {
      saveConfig(config);
      const rotated = rotateProviderTransportOn429(config, "openrouter", openrouter, {
        attemptedKey: "key-one",
        now: 1_000_000,
      });
      expect(rotated?.apiKey).toBe("key-two");
      expect(passthroughBody(rotated!, "anthropic/claude-sonnet-5").provider).toEqual({
        only: ["anthropic"], allow_fallbacks: false,
      });
    } finally {
      clearKeyCooldowns("openrouter");
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      removeTreeWithRetry(home);
    }
  });

  test.each([
    ["https://openrouter.ai/api/v1", "anthropic/claude-sonnet-5", {}],
    ["https://api.deepseek.com/v1", "deepseek-chat", deepSeekLock],
    ["https://other-aggregator.test/v1", "deepseek/deepseek-chat", deepSeekLock],
    ["https://openrouter.ai.example/api/v1", "deepseek/deepseek-chat", deepSeekLock],
    ["https://openrouter.ai/api/v1/proxy", "deepseek/deepseek-chat", deepSeekLock],
    ["http://openrouter.ai/api/v1", "deepseek/deepseek-chat", deepSeekLock],
    ["https://openrouter.ai:8443/api/v1", "deepseek/deepseek-chat", deepSeekLock],
    ["https://openrouter.ai/api/v1?route=custom", "deepseek/deepseek-chat", deepSeekLock],
  ] as const)("does not inject provider routing for %s / %s", (baseUrl, modelId, overrides) => {
    expect(body(baseUrl, modelId, overrides).provider).toBeUndefined();
  });
});

describe("OpenRouter provider-routing validation", () => {
  test("accepts valid defaults and exact model overrides", () => {
    expect(openRouterRoutingConfigError(provider("https://openrouter.ai/api/v1", {
      openRouterRouting: { order: ["deepseek"], allowFallbacks: false },
      modelOpenRouterRouting: {
        "anthropic/claude-sonnet-5": { only: ["anthropic"] },
      },
    }))).toBeNull();
  });

  for (const [label, overrides, message] of [
    ["an empty preference", { openRouterRouting: {} }, "must define order, only, or allowFallbacks"],
    ["an empty allowlist", { openRouterRouting: { only: [] } }, "must contain 1-64 provider slugs"],
    ["duplicate slugs", { openRouterRouting: { only: ["deepseek", "deepseek"] } }, "must not contain duplicate"],
    ["untrimmed slugs", { openRouterRouting: { order: [" deepseek"] } }, "nonblank trimmed provider slugs"],
    ["a nonboolean fallback flag", { openRouterRouting: { allowFallbacks: "no" } }, "allowFallbacks must be a boolean"],
    ["unknown fields", { openRouterRouting: { only: ["deepseek"], typo: true } }, "unknown field"],
    ["blank model ids", { modelOpenRouterRouting: { " ": { only: ["deepseek"] } } }, "keys must be nonblank trimmed model ids"],
  ] as const) {
    test(`rejects ${label}`, () => {
      const error = openRouterRoutingConfigError(provider(
        "https://openrouter.ai/api/v1",
        overrides as Partial<OcxProviderConfig>,
      ));
      expect(error).toContain(message);
    });
  }

  test("rejects routing preferences on noncanonical destinations", () => {
    expect(openRouterRoutingConfigError(provider("https://proxy.example/v1", {
      openRouterRouting: { only: ["deepseek"] },
    }))).toContain("canonical https://openrouter.ai/api/v1");
  });

  test("rejects routing preferences on an adapter that cannot emit the provider object", () => {
    expect(openRouterRoutingConfigError(provider("https://openrouter.ai/api/v1", {
      adapter: "anthropic",
      openRouterRouting: { only: ["anthropic"] },
    }))).toContain("require the openai-chat adapter");
  });

  test("management validation and safe config DTO preserve validated preferences", () => {
    const openrouter = provider("https://openrouter.ai/api/v1", {
      openRouterRouting: { order: ["deepseek"], allowFallbacks: false },
    });
    openrouter.defaultMaxOutputTokens = 32_000;
    openrouter.modelMaxOutputTokens = { "anthropic/claude-sonnet-5": 64_000 };
    expect(providerManagementConfigError("openrouter", openrouter)).toBeNull();
    expect(providerManagementConfigError("openrouter", {
      ...openrouter,
      defaultMaxOutputTokens: 0,
    })).toContain("defaultMaxOutputTokens");
    expect(providerManagementConfigError("openrouter", {
      ...openrouter,
      modelMaxOutputTokens: { "anthropic/claude-sonnet-5": 0 },
    })).toContain("modelMaxOutputTokens");
    expect(providerManagementConfigError("custom", {
      ...openrouter,
      baseUrl: "https://example.test/v1",
    })).toContain("canonical https://openrouter.ai/api/v1");
    const dto = safeConfigDTO({
      port: 10100,
      defaultProvider: "openrouter",
      providers: { openrouter },
    }) as { providers: Record<string, { openRouterRouting?: unknown; defaultMaxOutputTokens?: unknown; modelMaxOutputTokens?: unknown }> };
    expect(dto.providers.openrouter.openRouterRouting).toEqual({
      order: ["deepseek"], allowFallbacks: false,
    });
    expect(dto.providers.openrouter.defaultMaxOutputTokens).toBe(32_000);
    expect(dto.providers.openrouter.modelMaxOutputTokens).toEqual({ "anthropic/claude-sonnet-5": 64_000 });
  });

  test("validates and serializes extended routing controls, require_parameters automation, session_id, reasoning object, and cache_control breakpoints", () => {
    expect(normalizeForwardedClientHeaderName("x-session-id")).toBe("x-session-id");

    const extended = provider("https://openrouter.ai/api/v1", {
      openRouterRouting: {
        order: ["alibaba", "anthropic"],
        requireParameters: true,
        sort: "latency",
        preferredMinThroughput: 80,
        preferredMaxLatency: 1.5,
        zdr: true,
      },
    });
    expect(openRouterRoutingConfigError(extended)).toBeNull();
    expect(openRouterProviderPayload(extended.openRouterRouting!)).toEqual({
      order: ["alibaba", "anthropic"],
      require_parameters: true,
      sort: "latency",
      preferred_min_throughput: 80,
      preferred_max_latency: 1.5,
      zdr: true,
    });
    expect(openRouterRoutingConfigError(provider("https://openrouter.ai/api/v1", {
      openRouterRouting: { sort: "cost" as unknown as "price" },
    }))).toContain("sort");
    expect(openRouterRoutingConfigError(provider("https://openrouter.ai/api/v1", {
      openRouterRouting: { preferredMinThroughput: -1 },
    }))).toContain("preferredMinThroughput");

    // Auto require_parameters when tools + parallel_tool_calls: false are sent unless explicitly opted out.
    const tool = [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }];
    const autoRequire = passthroughBody(provider("https://openrouter.ai/api/v1"), "anthropic/claude-sonnet-5", {
      tools: tool,
      parallel_tool_calls: false,
      reasoning: { effort: "high", exclude: true },
      session_id: "conv-session-123",
    });
    expect(autoRequire.provider).toEqual({ require_parameters: true });
    expect(autoRequire.reasoning).toEqual({ effort: "high", exclude: true });
    expect(autoRequire.session_id).toBe("conv-session-123");

    const optOutRequire = passthroughBody(provider("https://openrouter.ai/api/v1", {
      openRouterRouting: { order: ["deepseek"], requireParameters: false },
    }), "deepseek/deepseek-v3.2", { tools: tool, parallel_tool_calls: false });
    expect(optOutRequire.provider).toEqual({ order: ["deepseek"], require_parameters: false });

    // Injects explicit cache_control breakpoints for anthropic/* and non-snapshot Alibaba models.
    for (const modelId of ["anthropic/claude-sonnet-5", "deepseek/deepseek-v3.2", "qwen/qwen3-max"]) {
      const injected = passthroughBody(provider("https://openrouter.ai/api/v1"), modelId, {
        messages: [
          { role: "system", content: "System rules" },
          { role: "user", content: "User turn" },
        ],
      });
      const msgs = injected.messages as Array<{ role: string; content: Array<{ type: string; cache_control?: unknown }> }>;
      expect(msgs[0].content[0].cache_control).toEqual({ type: "ephemeral" });
      expect(msgs[1].content[0].cache_control).toEqual({ type: "ephemeral" });
    }

    // Skips snapshot slugs and strips message cache_control on google/* targets.
    const snapshot = passthroughBody(provider("https://openrouter.ai/api/v1"), "qwen/qwen3-max-02-23", {
      messages: [{ role: "user", content: "Hello" }],
    });
    expect((snapshot.messages as Array<{ content: unknown }>)[0].content).toBe("Hello");

    const googleCleared = passthroughBody(provider("https://openrouter.ai/api/v1"), "google/gemini-3.8-pro", {
      messages: [{ role: "user", content: [{ type: "text", text: "Hello", cache_control: { type: "ephemeral" } }] }],
    });
    expect((googleCleared.messages as Array<{ content: Array<Record<string, unknown>> }>)[0].content[0]).not.toHaveProperty("cache_control");
  });
});
