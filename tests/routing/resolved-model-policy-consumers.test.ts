import { describe, expect, test } from "bun:test";
import { routeModel } from "../../src/router";
import { resolveWireProtocolOverride } from "../../src/server/adapter-resolve";
import { applyOpenAiVirtualModel } from "../../src/providers/openai-virtual-models";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { captureProviderGather } from "../../src/codex/catalog/gather-capture";
import { fetchProviderModelsWithAuth, refreshingModelsAuthResolver } from "../../src/codex/catalog/provider-models";
import { applyProviderConfigHints } from "../../src/codex/catalog/model-hints";
import { catalogRowModelPolicy, freezeCatalogPolicyInput, resolveModelPolicy } from "../../src/providers/resolved-model-policy";
import { mergeReasoningModelCapabilities, reasoningCapabilitiesFromConfig, REASONING_CAPABILITY_FIELDS } from "../../src/providers/reasoning-capabilities";
import type { OcxProviderConfig, OcxConfig, OcxParsedRequest } from "../../src/types";
import type { RequestLogContext } from "../../src/server/request-log";

describe("resolved static policy consumers", () => {
  test("route capture is frozen and late credential replacement cannot change static policy", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "fixture",
      providers: {
        fixture: {
          adapter: "openai-chat",
          baseUrl: "https://fixture.invalid/v1",
          authMode: "key",
          apiKey: "first-private-key",
          modelSupportsVerbosity: { "model-a": false },
          modelAdapters: { "model-a": "openai-responses" },
        },
      },
    };
    const route = routeModel(config, "fixture/model-a");
    const captured = route.staticPolicy;
    route.provider = { ...route.provider, apiKey: "second-private-key" };
    expect(route.staticPolicy).toBe(captured);
    expect(route.staticPolicy.model.supportsVerbosity).toBe(false);
    expect(Object.isFrozen(route.staticPolicy)).toBe(true);
    expect(JSON.stringify(route.staticPolicy)).not.toContain("private-key");
    expect(resolveWireProtocolOverride(
      route.providerName,
      route.modelId,
      route.provider,
      "responses",
      route.staticPolicy,
    ).adapter).toBe(route.staticPolicy.model.adapter);
  });

  test("virtual rewrite atomically replaces selected-model policy with wire-model policy", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.virtualModels !== undefined)!;
    const selectedModelId = Object.keys(entry.virtualModels!)[0]!;
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: entry.id,
      providers: {
        [entry.id]: {
          adapter: entry.adapter,
          baseUrl: entry.baseUrl,
          authMode: entry.authKind,
          apiKey: "private-key",
          models: [selectedModelId],
        },
      },
    };
    const route = routeModel(config, `${entry.id}/${selectedModelId}`);
    const selectedPolicy = route.staticPolicy;
    const parsed = {
      modelId: selectedModelId,
      _rawBody: { model: selectedModelId },
      options: {},
    } as unknown as OcxParsedRequest;
    const logCtx = { model: selectedModelId, provider: entry.id } as unknown as RequestLogContext;
    const resolution = applyOpenAiVirtualModel(parsed, route, logCtx)!;
    expect(route.modelId).toBe(resolution.wireModelId);
    expect(route.staticPolicy.modelId).toBe(resolution.wireModelId);
    expect(route.staticPolicy).not.toBe(selectedPolicy);
    expect(logCtx.model).toBe(resolution.selectedModelId);
    expect(logCtx.resolvedModel).toBe(resolution.wireModelId);
    expect(parsed._openAiVirtualSelectedModelId).toBe(resolution.selectedModelId);
  });

  test("OpenAI API gather capture and catalog rows apply positive context and input caps", async () => {
    const modelId = "gpt-6-astra";
    const cases = [
      { name: "below", configuredContext: 200_000, configuredInput: 150_000, expectedContext: 200_000, expectedInput: 150_000 },
      { name: "above", configuredContext: 1_100_000, configuredInput: 950_000, expectedContext: 1_050_000, expectedInput: 922_000 },
    ] as const;

    for (const limits of cases) {
      const captured = captureProviderGather("openai-apikey", {
        adapter: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        authMode: "key",
        apiKey: "test-key",
        liveModels: false,
        models: [modelId],
        modelContextWindows: { [modelId]: limits.configuredContext },
        modelMaxInputTokens: { [modelId]: limits.configuredInput },
      }, refreshingModelsAuthResolver);
      const { models } = await fetchProviderModelsWithAuth(captured, 0, undefined, refreshingModelsAuthResolver);
      const row = models.find(model => model.id === modelId);

      expect({
        name: limits.name,
        capturedContext: captured.provider.modelContextWindows?.[modelId],
        capturedInput: captured.provider.modelMaxInputTokens?.[modelId],
        emittedContext: row?.contextWindow,
        emittedInput: row?.maxInputTokens,
      }).toEqual({
        name: limits.name,
        capturedContext: limits.expectedContext,
        capturedInput: limits.expectedInput,
        emittedContext: limits.expectedContext,
        emittedInput: limits.expectedInput,
      });
    }
  });

  test("Anthropic family context outranks provider-wide and observed date-model limits", () => {
    const modelId = "claude-sonnet-4-20250514";
    const captured = captureProviderGather("anthropic", {
      adapter: "anthropic",
      baseUrl: "https://api.anthropic.com",
      authMode: "oauth",
      liveModels: false,
      models: [modelId],
      contextWindow: 111_000,
      modelContextWindows: { "claude-sonnet-4": 222_000 },
    }, refreshingModelsAuthResolver);

    const projected = applyProviderConfigHints("anthropic", captured.provider, {
      provider: "anthropic",
      id: modelId,
      contextWindow: 333_000,
    });
    expect(projected.contextWindow).toBe(222_000);
  });
});


test("catalog policy stays with the captured provider, not its name or a mutable configuration", () => {
  const provider: OcxProviderConfig = {
    adapter: "openai-chat", baseUrl: "https://fixture.invalid/v1", liveModels: false,
    modelContextWindows: { a: 20000, b: 40000 },
  };
  const capture = () => captureProviderGather("fixture", provider, refreshingModelsAuthResolver).provider;
  const window = (source: OcxProviderConfig, id: string) =>
    applyProviderConfigHints("fixture", source, { provider: "fixture", id }).contextWindow;
  const first = capture();
  expect(window(first, "a")).toBe(20000);
  expect(window(first, "b")).toBe(40000);
  expect(window(provider, "a")).toBe(20000);
  provider.modelContextWindows = { a: 80000, c: 120000 };
  const second = capture();
  expect(window(second, "a")).toBe(80000);
  expect(window(second, "b")).toBeUndefined();
  expect(window(second, "c")).toBe(120000);
  expect(window(first, "a")).toBe(20000);
  expect(window(provider, "a")).toBe(80000);
});

/** The per-row call applyProviderConfigHints made before provider-wide policy was prepared once per gather. */
function perRowPolicyBeforeSharedPreparation(name: string, provider: OcxProviderConfig, id: string) {
  return resolveModelPolicy({
    providerName: name, modelId: id, provider, transportMatchedRegistry: false,
    modelCapabilities: provider.modelCapabilities?.[id],
    ...(provider.authMode ? { effectiveAuth: { authMode: provider.authMode } } : {}),
  }).model;
}

const MANY_MODEL_IDS = ["alpha", "beta:thinking", "Gamma", "delta", "omega-mini", "no-reason", "vision-x", "claude-sonnet-4-5-20250929", "unlisted-extra"];
const manyModelProvider = (extra: Partial<OcxProviderConfig> = {}): OcxProviderConfig => ({
  adapter: "openai-chat", baseUrl: "https://fixture.invalid/v1", liveModels: false,
  models: MANY_MODEL_IDS.slice(0, -1), contextWindow: 64000, defaultMaxOutputTokens: 4096,
  modelContextWindows: { alpha: 100000, beta: 32000, gamma: 48000 },
  modelMaxInputTokens: { alpha: 90000, beta: 99999 },
  modelMaxOutputTokens: { delta: 2048 },
  reasoningEfforts: ["low", "medium"],
  modelReasoningEfforts: { alpha: ["high"], "omega-mini": [] },
  modelDefaultReasoningEfforts: { alpha: "high" },
  noReasoningModels: ["no-reason"],
  supportsVerbosity: false,
  modelSupportsVerbosity: { delta: true },
  modelSupportsReasoningSummaries: { beta: true },
  modelAdapters: { delta: "openai-responses" },
  modelCapabilities: {
    "vision-x": { inputModalities: ["text", "image"], supportsReasoning: true },
    alpha: { responsesCustomTools: true },
  },
  ...extra,
});

describe("catalog policy prepared once per captured provider", () => {
  for (const [label, extra] of [["default", {}], ["fast off and key auth", { fastEnabled: false, authMode: "key" as const, apiKey: "fixture-key" }]] as const) {
    test(`every row of a many-model provider matches the per-row computation (${label})`, () => {
      const captured = captureProviderGather("fixture", manyModelProvider(extra), refreshingModelsAuthResolver).provider;
      const rowsInOrder = (ids: readonly string[]) => ids.map(id => catalogRowModelPolicy("fixture", captured, id));
      const expected = MANY_MODEL_IDS.map(id => perRowPolicyBeforeSharedPreparation("fixture", captured, id));
      expect(rowsInOrder(MANY_MODEL_IDS)).toEqual(expected);
      // A second pass and a reversed order cannot leak one row's model-specific result into another.
      expect(rowsInOrder(MANY_MODEL_IDS)).toEqual(expected);
      expect(rowsInOrder([...MANY_MODEL_IDS].reverse())).toEqual([...expected].reverse());
      // The rows genuinely differ, so equality above is not satisfied by one shared answer.
      expect(new Set(expected.map(model => JSON.stringify(model))).size).toBeGreaterThan(5);
    });
  }

  test("rows for a hinted model, a capability row and a default match hand-written expectations", () => {
    // Expectations come from the configuration below, not from either resolver, so a regression
    // shared by the old and the prepared computation still fails here.
    const captured = captureProviderGather("fixture", {
      adapter: "openai-chat", baseUrl: "https://fixture.invalid/v1", liveModels: false,
      contextWindow: 64000, modelContextWindows: { alpha: 100000 }, modelMaxInputTokens: { alpha: 90000 },
      reasoningEfforts: ["low", "medium"], modelReasoningEfforts: { alpha: ["high"] },
      modelCapabilities: { "vision-x": { inputModalities: ["text", "image"] } },
    }, refreshingModelsAuthResolver).provider;
    for (let pass = 0; pass < 2; pass++) {
      expect(catalogRowModelPolicy("fixture", captured, "alpha")).toMatchObject({
        adapter: "openai-chat", contextWindow: 100000, maxInputTokens: 90000, reasoningEfforts: ["high"], supportsReasoningEffort: true,
      });
      expect(catalogRowModelPolicy("fixture", captured, "vision-x")).toMatchObject({
        contextWindow: 64000, inputModalities: ["text", "image"], reasoningEfforts: ["low", "medium"],
      });
      const fallback = catalogRowModelPolicy("fixture", captured, "unconfigured");
      expect(fallback).toMatchObject({ contextWindow: 64000, reasoningEfforts: ["low", "medium"] });
      expect(fallback.maxInputTokens).toBeUndefined();
      expect(fallback.inputModalities).toBeUndefined();
    }
  });

  test("per-model capability declarations resolve to what merging every declaration gives", () => {
    const captured = captureProviderGather("fixture", manyModelProvider({
      reasoningEfforts: ["low"],
      modelCapabilities: {
        Alpha: { supportsReasoning: true, supportsThinkingToggle: false },
        ALPHA: { supportsThinkingToggle: true, defaultThinkingEnabled: true },
        beta: { supportsReasoning: false },
        delta: { supportsReasoning: true, supportsReasoningEffort: false },
        "vision-x": { inputModalities: ["text", "image"], supportsReasoning: true },
      },
    }), refreshingModelsAuthResolver).provider;
    // The prepared provider map folds case-equal declarations first; the row then overlays its
    // exact declaration on it. This is the whole-map computation the catalog projection replaced.
    const folded = mergeReasoningModelCapabilities(undefined, captured.modelCapabilities);
    const fullMerge = (id: string) => {
      const exact = captured.modelCapabilities?.[id];
      return reasoningCapabilitiesFromConfig({
        ...captured,
        modelCapabilities: exact ? mergeReasoningModelCapabilities(folded, { [id]: exact }) : folded,
      }, id);
    };
    for (const id of ["Alpha", "alpha", "ALPHA", "BETA", "beta", "delta", "vision-x", "gamma-undeclared"]) {
      const row = catalogRowModelPolicy("fixture", captured, id);
      const projected = Object.fromEntries(REASONING_CAPABILITY_FIELDS.flatMap(field => row[field] === undefined ? [] : [[field, row[field]]]));
      expect({ id, ...projected }).toEqual({ id, ...fullMerge(id) });
    }
    // The declarations decide something here, so equality is not satisfied by empty results.
    expect(catalogRowModelPolicy("fixture", captured, "Alpha")).toMatchObject({ supportsReasoning: true, supportsThinkingToggle: true, defaultThinkingEnabled: true });
    expect(catalogRowModelPolicy("fixture", captured, "BETA").supportsReasoning).toBe(false);
    expect(catalogRowModelPolicy("fixture", captured, "gamma-undeclared").supportsReasoning).toBe(true);
  });

  test("a provider with 2,000 capability declarations resolves each sampled row as the full merge does", () => {
    const declarations = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [
      `model-${String(index).padStart(4, "0")}`,
      index % 3 === 0 ? { supportsReasoning: false } : index % 3 === 1 ? { supportsReasoning: true, supportsThinkingToggle: true } : { defaultThinkingEnabled: true },
    ]));
    const captured = captureProviderGather("fixture", manyModelProvider({ reasoningEfforts: ["low"], modelCapabilities: declarations }), refreshingModelsAuthResolver).provider;
    const folded = mergeReasoningModelCapabilities(undefined, captured.modelCapabilities);
    const fullMerge = (id: string) => {
      const exact = captured.modelCapabilities?.[id];
      return reasoningCapabilitiesFromConfig({
        ...captured,
        modelCapabilities: exact ? mergeReasoningModelCapabilities(folded, { [id]: exact }) : folded,
      }, id);
    };
    for (const id of ["model-0000", "model-0001", "model-0002", "model-1999", "MODEL-0500", "Model-1001", "model-9999"]) {
      const row = catalogRowModelPolicy("fixture", captured, id);
      const projected = Object.fromEntries(REASONING_CAPABILITY_FIELDS.flatMap(field => row[field] === undefined ? [] : [[field, row[field]]]));
      expect({ id, ...projected }).toEqual({ id, ...fullMerge(id) });
    }
    expect(catalogRowModelPolicy("fixture", captured, "model-0000").supportsReasoning).toBe(false);
    expect(catalogRowModelPolicy("fixture", captured, "MODEL-1999").supportsThinkingToggle).toBe(true);
  });

  test("two gathers that differ in one provider-wide field never share policy", () => {
    const gather = (extra: Partial<OcxProviderConfig>) =>
      captureProviderGather("fixture", manyModelProvider(extra), refreshingModelsAuthResolver).provider;
    const first = gather({});
    expect(catalogRowModelPolicy("fixture", first, "unlisted-extra").contextWindow).toBe(64000);
    expect(catalogRowModelPolicy("fixture", first, "unlisted-extra").reasoningEfforts).toEqual(["low", "medium"]);
    const second = gather({ contextWindow: 55000, reasoningEfforts: ["low"], supportsVerbosity: true });
    expect(catalogRowModelPolicy("fixture", second, "unlisted-extra")).toMatchObject({ contextWindow: 55000, reasoningEfforts: ["low"], supportsVerbosity: true });
    expect(catalogRowModelPolicy("fixture", first, "unlisted-extra")).toMatchObject({ contextWindow: 64000, reasoningEfforts: ["low", "medium"], supportsVerbosity: false });
  });

  test("an uncaptured mutable provider answers from its current contents", () => {
    const provider = manyModelProvider();
    expect(catalogRowModelPolicy("fixture", provider, "alpha").contextWindow).toBe(100000);
    provider.modelContextWindows!.alpha = 70000;
    expect(catalogRowModelPolicy("fixture", provider, "alpha").contextWindow).toBe(70000);
    provider.contextWindow = 11000;
    expect(catalogRowModelPolicy("fixture", provider, "unlisted-extra").contextWindow).toBe(11000);
  });

  test("freezing reaches the children of an already-frozen parent, so a kept policy cannot go stale", () => {
    const provider = Object.freeze(manyModelProvider());
    expect(Object.isFrozen(provider.modelContextWindows)).toBe(false);
    expect(freezeCatalogPolicyInput("fixture", provider)).toBe(provider);
    expect(Object.isFrozen(provider.modelContextWindows)).toBe(true);
    expect(Object.isFrozen(provider.modelCapabilities!["vision-x"]!.inputModalities)).toBe(true);
    expect(() => { provider.modelContextWindows!.alpha = 70000; }).toThrow(TypeError);
    for (const id of MANY_MODEL_IDS) {
      expect(catalogRowModelPolicy("fixture", provider, id)).toEqual(perRowPolicyBeforeSharedPreparation("fixture", provider, id));
    }
  });

  test("the rows applyProviderConfigHints publishes are the same for a captured and an uncaptured copy", () => {
    const captured = captureProviderGather("fixture", manyModelProvider(), refreshingModelsAuthResolver).provider;
    const uncaptured: OcxProviderConfig = JSON.parse(JSON.stringify(captured));
    for (const id of MANY_MODEL_IDS) {
      const model = { provider: "fixture", id };
      expect(applyProviderConfigHints("fixture", captured, model)).toEqual(applyProviderConfigHints("fixture", uncaptured, model));
    }
  });
});
