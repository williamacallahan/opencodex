import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatherRoutedModels } from "../../src/codex/catalog";
import { isSubagentModelUnavailable, selectAvailableSubagentModel } from "../../src/codex/subagent-model-fallback";
import { comboExclusionReasons, comboTargetProviderUnconfigured, pickComboTarget } from "../../src/combos/resolve";
import { routeConcreteModel, routeModel } from "../../src/router";
import { assemblePolicyCandidateEvidence } from "../../src/routing/compatibility/assemble";
import type { NormalizedRoutingProfile } from "../../src/routing/profile";
import { handleManagementAPI } from "../../src/server/management-api";
import { clearComboTargetCooldowns, coolComboTarget } from "../../src/combos/failover";
import { coolingLunaOwnerTarget, onlyReplayIncompatibleTargetsRemain, planLunaReserveLegs } from "../../src/server/responses/combo-luna-legs";
import { createComboProtocolLanes } from "../../src/server/responses/core-combo-native";
import { applyMainHardLockFallbackOverride } from "../../src/server/responses/main-hard-lock-routing";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig, OcxParsedRequest } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { captureConsole } from "../helpers/captured-console";
import { ManagementRequest as Request } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string | undefined;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-provider-auto-rollover-"));
  process.env.OPENCODEX_HOME = home;
  clearComboTargetCooldowns();
});

afterEach(() => {
  clearComboTargetCooldowns();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (home) {
    removeTreeWithRetry(home);
    home = undefined;
  }
});

function baseConfig(): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "primary",
    visionSidecar: { enabled: false },
    providers: {
      primary: {
        adapter: "openai-responses",
        baseUrl: "http://127.0.0.1:19001/v1",
        allowPrivateNetwork: true,
        apiKey: "primary-key",
        liveModels: false,
        models: ["gpt-6.1-terra"],
        modelContextWindows: { "gpt-6.1-terra": 128_000 },
        modelInputModalities: { "gpt-6.1-terra": ["text"] },
      },
      "openai-apikey": {
        adapter: "openai-responses",
        baseUrl: "http://127.0.0.1:19002/v1",
        allowPrivateNetwork: true,
        apiKey: "apikey-secret",
        liveModels: false,
        defaultModel: "gpt-6.1-terra",
        models: ["gpt-6.1-terra"],
        modelContextWindows: { "gpt-6.1-terra": 128_000 },
        modelInputModalities: { "gpt-6.1-terra": ["text"] },
      },
    },
    combos: {
      "gpt-6.1-terra": {
        strategy: "failover",
        stickyLimit: 1,
        targets: [
          { provider: "primary", model: "gpt-6.1-terra", weight: 1 },
          { provider: "openai-apikey", model: "gpt-6.1-terra", weight: 1 },
        ],
      },
    },
  };
}

async function manage(target: OcxConfig, path: string, method: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { origin: "http://127.0.0.1:10100", host: "127.0.0.1:10100" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const req = new Request(`http://localhost${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await handleManagementAPI(req, new URL(req.url), target, {
    createManagementConvergeCodex: catalogConvergenceFactory(),
    saveConfigPreservingClaudeCode: () => {},
  });
  expect(res).not.toBeNull();
  return res!;
}

describe("provider autoRollover switch", () => {
  test("PATCH /api/providers toggles autoRollover independently of disabled and preserves it across full overwrites", async () => {
    const cfg = baseConfig();
    cfg.providers["openai-apikey"]!.disabled = true;

    const patchOff = await manage(cfg, "/api/providers?name=openai-apikey", "PATCH", { autoRollover: false });
    expect(patchOff.status).toBe(200);
    expect(await patchOff.json()).toMatchObject({ success: true, name: "openai-apikey", disabled: true, autoRollover: false });
    expect(cfg.providers["openai-apikey"]!.autoRollover).toBe(false);

    const listRes = await manage(cfg, "/api/providers", "GET");
    const list = await listRes.json() as Array<{ name: string; disabled: boolean; autoRollover: boolean }>;
    expect(list.find(p => p.name === "openai-apikey")).toMatchObject({ disabled: true, autoRollover: false });
    expect(list.find(p => p.name === "primary")).toMatchObject({ disabled: false, autoRollover: true });

    const dtoRes = await manage(cfg, "/api/config", "GET");
    const dto = await dtoRes.json() as { providers: Record<string, { autoRollover?: boolean }> };
    expect(dto.providers["openai-apikey"]?.autoRollover).toBe(false);

    // Unrelated full provider save omits autoRollover and preserves the live false setting.
    const postRes = await manage(cfg, "/api/providers", "POST", {
      name: "openai-apikey",
      provider: {
        adapter: "openai-responses",
        baseUrl: "http://127.0.0.1:19002/v1",
        allowPrivateNetwork: true,
        apiKey: "apikey-secret",
        liveModels: false,
        disabled: true,
      },
    });
    expect(postRes.status).toBe(200);
    expect(cfg.providers["openai-apikey"]!.autoRollover).toBe(false);

    // Flipping autoRollover back on removes the sparse override while leaving disabled untouched.
    const patchOn = await manage(cfg, "/api/providers?name=openai-apikey", "PATCH", { autoRollover: true });
    expect(patchOn.status).toBe(200);
    expect(await patchOn.json()).toMatchObject({ success: true, name: "openai-apikey", disabled: true, autoRollover: true });
    expect(cfg.providers["openai-apikey"]!.autoRollover).toBeUndefined();
  });

  test("excludes autoRollover=false from combos, hybrid compat, catalog, routing profiles, and subagent fallback while direct requests still resolve", async () => {
    const cfg = baseConfig();
    cfg.providers["openai-apikey"]!.autoRollover = false;

    // Direct selection works while enabled with autoRollover=false.
    const directWarnings = captureConsole(["warn"]);
    let direct: ReturnType<typeof routeConcreteModel>;
    try {
      direct = routeConcreteModel(cfg, "openai-apikey/gpt-6.1-terra");
    } finally {
      directWarnings.restore();
    }
    expect(directWarnings.lines("warn")).toEqual([expect.stringContaining('config.json provider "openai-apikey"')]);
    expect(direct.providerName).toBe("openai-apikey");
    expect(direct.modelId).toBe("gpt-6.1-terra");

    // Combo skips openai-apikey even when primary is disabled or cooling.
    coolComboTarget("gpt-6.1-terra", { provider: "primary", model: "gpt-6.1-terra", weight: 1 }, 60_000, 429, undefined, Date.now());
    expect(pickComboTarget(cfg, "gpt-6.1-terra", { allowCooldownReprobe: false })).toBeNull();
    expect(comboExclusionReasons(cfg, "gpt-6.1-terra")).toContain("provider auto-rollover disabled");
    expect(comboTargetProviderUnconfigured(cfg, { provider: "openai-apikey", model: "gpt-6.1-terra" })).toBe(true);

    // Catalog derives combo metadata from rollover-enabled targets only, omitting combos with none.
    cfg.combos!.onlyApiKey = {
      strategy: "failover",
      stickyLimit: 1,
      targets: [{ provider: "openai-apikey", model: "gpt-6.1-terra", weight: 1 }],
    };
    const catalogWarnings = captureConsole(["warn"]);
    let catalog: Awaited<ReturnType<typeof gatherRoutedModels>>;
    try {
      catalog = await gatherRoutedModels(cfg);
    } finally {
      catalogWarnings.restore();
    }
    expect(catalogWarnings.lines("warn")).toEqual([
      expect.stringContaining("replacing conflicting live OpenAI API metadata for openai-apikey/gpt-6.1-terra"),
      expect.stringContaining('Combo "onlyApiKey" is omitted from the catalog'),
    ]);
    expect(catalog.some(m => m.provider === "combo" && m.id === "gpt-6.1-terra")).toBe(true);
    expect(catalog.some(m => m.provider === "combo" && m.id === "onlyApiKey")).toBe(false);

    // Routing profile excludes autoRollover=false candidates as unavailable.
    const profile: NormalizedRoutingProfile = {
      id: "prof",
      candidates: [
        { provider: "openai-apikey", model: "gpt-6.1-terra" },
        { provider: "primary", model: "gpt-6.1-terra" },
      ],
      require: {},
      optimize: { priority: ["capability", "health", "quota", "cost"] },
      limits: {},
      unknownEvidence: { capability: "allow", health: "allow", quota: "allow", cost: "allow" },
    };
    const evidence = assemblePolicyCandidateEvidence(cfg, profile, Date.now(), {
      routedProviderConfig: (_name, provider) => provider,
    });
    expect(evidence.find(e => e.provider === "openai-apikey")?.routeResolutionFailed).toBe(true);
    expect(evidence.find(e => e.provider === "primary")?.routeResolutionFailed).toBeUndefined();

    // Subagent fallback skips autoRollover=false targets, while explicit primary keeps working.
    const fallbackSel = selectAvailableSubagentModel(
      "missing/gpt-6.1-terra",
      cfg,
      ["openai-apikey/gpt-6.1-terra", "primary/gpt-6.1-terra"],
    );
    expect(fallbackSel.model).toBe("primary/gpt-6.1-terra");
    expect(fallbackSel.skipped).toContain("openai-apikey/gpt-6.1-terra");
    expect(isSubagentModelUnavailable("openai-apikey/gpt-6.1-terra", cfg)).toBe(false);
    const parsedExplicit = { modelId: "openai-apikey/gpt-6.1-terra", context: { messages: [] } } as unknown as OcxParsedRequest;
    expect(selectAvailableSubagentModel(parsedExplicit.modelId, cfg, ["primary/gpt-6.1-terra"]).model).toBe("openai-apikey/gpt-6.1-terra");

    // Turning autoRollover back on restores combo rollover immediately.
    delete cfg.providers["openai-apikey"]!.autoRollover;
    const restoredPick = pickComboTarget(cfg, "gpt-6.1-terra", { allowCooldownReprobe: false });
    expect(restoredPick?.target.provider).toBe("openai-apikey");
  });

  test("skips autoRollover=false for bare-model inference, pattern fallback, and blocked-model cross-provider redirect while keeping explicit requests working", () => {
    const cfg = baseConfig();
    cfg.providers["openai-apikey"]!.autoRollover = false;
    cfg.providers["openai-apikey"]!.models = ["gpt-6.1-terra", "apikey-only-model"];
    cfg.providers["anthropic"] = {
      adapter: "anthropic-messages",
      baseUrl: "http://127.0.0.1:19003/v1",
      allowPrivateNetwork: true,
      apiKey: "anthropic-key",
      liveModels: false,
      autoRollover: false,
      models: ["claude-sonnet-4"],
    };
    cfg.blockedModelRedirects = {
      "primary/redirect-source": "openai-apikey/gpt-6.1-terra",
    };

    // Bare model inference skips openai-apikey and falls through to defaultProvider ("primary").
    const bareRoute = routeModel(cfg, "apikey-only-model");
    expect(bareRoute.providerName).toBe("primary");
    expect(bareRoute.routeReason).toBe("default-provider");
    // Explicit provider-qualified route still hits openai-apikey.
    expect(routeModel(cfg, "openai-apikey/apikey-only-model").providerName).toBe("openai-apikey");

    // Pattern fallback skips autoRollover=false anthropic provider, while explicit anthropic/ works.
    const claudeBare = routeModel(cfg, "claude-sonnet-4");
    expect(claudeBare.providerName).toBe("primary");
    expect(claudeBare.routeReason).toBe("default-provider");
    expect(routeModel(cfg, "anthropic/claude-sonnet-4").providerName).toBe("anthropic");

    // Cross-provider blocked-model redirect skips autoRollover=false target (both qualified and bare keys),
    // without leaking "<provider>/<model>" onto the source provider, while restoring autoRollover allows it.
    const blockedNoRollover = routeModel(cfg, "primary/redirect-source");
    expect(blockedNoRollover.providerName).toBe("primary");
    expect(blockedNoRollover.modelId).toBe("redirect-source");
    cfg.blockedModelRedirects = { "redirect-bare": "openai-apikey/gpt-6.1-terra" };
    const bareRedirectSkipped = routeModel(cfg, "primary/redirect-bare");
    expect(bareRedirectSkipped.providerName).toBe("primary");
    expect(bareRedirectSkipped.modelId).toBe("redirect-bare");
    cfg.blockedModelRedirects = { "primary/redirect-source": "openai-apikey/gpt-6.1-terra" };
    delete cfg.providers["openai-apikey"]!.autoRollover;
    const blockedWithRollover = routeModel(cfg, "primary/redirect-source");
    expect(blockedWithRollover.providerName).toBe("openai-apikey");
    expect(blockedWithRollover.modelId).toBe("gpt-6.1-terra");
  });

  test("enforces autoRollover=false across combo traces, native protocol refusal, Luna leg/owner helpers, hard-lock fallback, defaultProvider direct routing, and negative PATCH validation", async () => {
    const cfg = baseConfig();
    cfg.defaultProvider = "openai-apikey";
    cfg.providers["openai-apikey"]!.autoRollover = false;

    // 1. Decision trace marks autoRollover=false targets ineligible with auto-rollover-disabled.
    const comboRoute = routeModel(cfg, "combo/gpt-6.1-terra");
    expect(comboRoute.providerName).toBe("primary");
    expect(comboRoute.routeDecision?.candidates.find(c => c.provider === "openai-apikey")).toMatchObject({
      eligible: false,
      exclusions: [{ code: "auto-rollover-disabled" }],
    });

    // 2. Explicit defaultProvider keeps serving bare model ids when disabled !== true even with autoRollover=false.
    const explicitDefaultBare = routeModel(cfg, "custom-direct-model");
    expect(explicitDefaultBare.providerName).toBe("openai-apikey");
    expect(explicitDefaultBare.routeReason).toBe("default-provider");

    // 3. createComboProtocolLanes().refusal() ignores autoRollover=false targets in both directions.
    const req = new Request("http://localhost/v1/chat/completions", { method: "POST" });
    const makeLanes = (testCfg: OcxConfig, targets: Array<{ provider: string; model: string }>) =>
      createComboProtocolLanes({
        source: {
          inbound: "chat",
          envelope: {
            inbound: "chat",
            features: () => new Set(["request.prediction"]),
            readBody: () => ({ model: "combo/c" }),
            freshBody: () => ({ model: "combo/c" }),
            releaseBody: () => {},
          },
          dispatchNativeChild: async () => new Response("ok"),
        },
        req,
        config: testCfg,
        logCtx: { model: "combo/c", provider: "combo" } as RequestLogContext,
        admissionScope: undefined,
        comboId: "c",
        targets,
      })!;

    // Direction A: disabled primary + unsupported autoRollover=false target must NOT return false 400.
    const dirACfg = baseConfig();
    dirACfg.protocols = { unrepresentable: "reject" };
    dirACfg.providers.primary!.disabled = true;
    dirACfg.providers["openai-apikey"]!.autoRollover = false;
    expect(makeLanes(dirACfg, [
      { provider: "primary", model: "gpt-6.1-terra" },
      { provider: "openai-apikey", model: "gpt-6.1-terra" },
    ]).refusal()).toBeUndefined();

    // Direction B: unsupported rollover-enabled openai-responses target + native chat autoRollover=false target must NOT suppress 400.
    const dirBCfg = baseConfig();
    dirBCfg.protocols = { unrepresentable: "reject" };
    dirBCfg.providers.chatOff = {
      adapter: "openai-chat",
      baseUrl: "http://127.0.0.1:19004/v1",
      allowPrivateNetwork: true,
      apiKey: "chat-key",
      liveModels: false,
      autoRollover: false,
      models: ["gpt-4.1"],
    };
    expect(makeLanes(dirBCfg, [
      { provider: "primary", model: "gpt-6.1-terra" },
      { provider: "chatOff", model: "gpt-4.1" },
    ]).refusal()?.status).toBe(400);

    // 4. Luna leg/owner/replay helpers ignore autoRollover=false targets.
    cfg.providers.openai = {
      adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward",
      models: ["gpt-6-luna"],
    };
    cfg.providers["codex-lb-off"] = {
      adapter: "openai-responses",
      baseUrl: "https://codex-lb-off.example.test/backend-api/codex",
      apiKey: "lb-off-key",
      autoRollover: false,
      models: ["gpt-6-luna"],
    };
    cfg.providers["codex-lb-on"] = {
      adapter: "openai-responses",
      baseUrl: "https://codex-lb-on.example.test/backend-api/codex",
      apiKey: "lb-on-key",
      models: ["gpt-6-luna"],
    };
    const lunaCombo = {
      strategy: "failover" as const,
      stickyLimit: 1,
      targets: [
        { provider: "openai", model: "gpt-6-luna" },
        { provider: "codex-lb-off", model: "gpt-6-luna" },
        { provider: "codex-lb-on", model: "gpt-6-luna" },
      ],
    };
    cfg.combos!.luna = lunaCombo;
    coolComboTarget("luna", lunaCombo.targets[1]!, 60_000, 429, undefined, Date.now());
    expect(coolingLunaOwnerTarget(cfg, "luna", "codex-lb-off/gpt-6-luna", Date.now())).toBeUndefined();
    expect(onlyReplayIncompatibleTargetsRemain(
      [lunaCombo.targets[1]!],
      cfg,
      [],
      () => true,
      () => false,
    )).toBe(false);
    const scopedLuna = (t: { provider: string; model: string }) =>
      cfg.providers[t.provider]?.autoRollover === false ? undefined : routeConcreteModel(cfg, `${t.provider}/${t.model}`);
    const plan = planLunaReserveLegs(lunaCombo, scopedLuna, () => true, () => true, lunaCombo.targets[0]);
    expect(plan).toBeDefined();
    expect(plan!.relayKey).toBe("codex-lb-on/gpt-6-luna");

    // 5. Hard-lock fallback skips autoRollover=false targets (direct model still works; hard lock returns null).
    cfg.codexMainAccountHardLock = true;
    cfg.codexAccountHardLockFallbackModel = "openai-apikey/gpt-6.1-terra";
    expect(await applyMainHardLockFallbackOverride(
      { model: "gpt-6.1-terra" },
      cfg,
      Date.now(),
      () => () => true,
    )).toBeNull();

    // 6. Negative PATCH validation: non-boolean rejected; mixed invalid baseUrl still rejected.
    const badBool = await manage(cfg, "/api/providers?name=openai-apikey", "PATCH", { autoRollover: "no" });
    expect(badBool.status).toBe(400);
    const badMixed = await manage(cfg, "/api/providers?name=openai-apikey", "PATCH", { autoRollover: false, baseUrl: "not-a-url" });
    expect(badMixed.status).toBe(400);
  });
});
