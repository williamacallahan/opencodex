import { clientFacingModelLabel } from "../../src/lib/error-destination";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// The schema this exercises is reached through `src/config`, the entry the
// runtime evaluates first. Importing `config/schema/*` directly enters that
// module cycle from the wrong end and throws a TDZ ReferenceError.
import { loadConfig, saveConfig } from "../../src/config";
import {
  admissionModelDeniedBody,
  AdmissionModelDeniedError,
  admissionModelDeniedResponse,
  admissionModelScopeOf,
  assertRouteAllowedByScope,
  intersectAdmissionModelScopes,
  MODEL_NOT_ALLOWED_FOR_KEY,
  resolveAdmissionModelScope,
  routeAllowedByScope,
  scopeNamesProvider,
} from "../../src/server/admission-model-scope";
import { buildCatalogEntriesFromObservedState } from "../../src/codex/catalog/build-entries";
import { DOCUMENTED_NATIVE_OPENAI_ADDITIONS } from "../../src/codex/catalog/metadata";
import { COMBO_NAMESPACE } from "../../src/combos/identifiers";
import { claudeCodeAlias } from "../../src/claude/alias";
import { desktop3pAlias, displayModelId } from "../../src/claude/desktop-3p";
import { installIsolatedCodexHome } from "../helpers/isolated-codex-home";
import { SUBAGENT_MODELS_VERSION } from "../../src/config/subagent-models";
import { clearModelCache } from "../../src/codex/model-cache";
import { ACCOUNT_GATED_NATIVE_OPENAI_MODELS, NATIVE_OPENAI_MODELS } from "../../src/codex/catalog/native-models";
import { OPENAI_CODEX_PROVIDER_ID } from "../../src/providers/openai-tiers";
import { routeModel } from "../../src/router";
import { startServer } from "../../src/server";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";
import type { OcxConfig } from "../../src/types";
import { removeTreeAfterBackgroundWork, removeTreeWithRetry } from "../helpers/remove-tree";

const KEY = "ocx_data_" + "a".repeat(40);
const OTHER_KEY = "ocx_data_" + "b".repeat(40);

const previousHome = process.env.OPENCODEX_HOME;
const homes: string[] = [];

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  for (const home of homes.splice(0)) removeTreeWithRetry(home);
});

/** Load a hand-written config.json the way a startup would, and report the keys that survived. */
function loadKeysFrom(apiKeys: unknown[]): string[] {
  const home = mkdtempSync(join(tmpdir(), "ocx-key-scope-"));
  homes.push(home);
  process.env.OPENCODEX_HOME = home;
  writeFileSync(join(home, "config.json"), JSON.stringify({
    port: 10100,
    defaultProvider: "allowed",
    providers: { allowed: { adapter: "openai-chat", baseUrl: "https://allowed.test/v1", models: ["small"] } },
    apiKeys,
  }));
  return (loadConfig().apiKeys ?? []).map(entry => entry.name);
}

function configWithKey(scope: { allowedProviders?: string[]; allowedModels?: string[] }): Pick<OcxConfig, "apiKeys"> {
  return {
    apiKeys: [
      { id: "scoped", name: "mail", key: KEY, createdAt: "2026-01-01T00:00:00.000Z", ...scope },
      { id: "open", name: "coding", key: OTHER_KEY, createdAt: "2026-01-01T00:00:00.000Z" },
    ],
  };
}

type ScopedListKeys = { beta: string; alphaLarge: string; open: string };

const ADMIN_TOKEN = "admin-secret-for-key-scope";
const AT = "2026-01-01T00:00:00.000Z";
const ALPHA_BETA_PROVIDERS: OcxConfig["providers"] = {
  "alpha-host": { adapter: "openai-chat", baseUrl: "https://alpha-host.test/v1", liveModels: false, models: ["small", "large"], modelContextWindows: { small: 20000, large: 90000 } },
  "beta-host": { adapter: "openai-chat", baseUrl: "https://beta-host.test/v1", liveModels: false, models: ["small"], modelContextWindows: { small: 30000 } },
};

/**
 * Serve a hub on a non-loopback bind, where keyed admission is real: a loopback bind never reads
 * the presented key and admits every caller as unscoped (resolveApiAdmission). Same setup as
 * tests/server/api-key-attribution.test.ts, including its token environment. `dataToken` sets the
 * environment data token instead of configured keys.
 */
async function withListServer(
  config: Pick<OcxConfig, "providers" | "apiKeys"> & Partial<OcxConfig>,
  run: (server: ReturnType<typeof startServer>) => Promise<void>,
  dataToken?: string,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "ocx-key-scope-list-"));
  process.env.OPENCODEX_HOME = home;
  const previousDataToken = process.env.OPENCODEX_API_AUTH_TOKEN;
  const previousAdminToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  if (dataToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
  else process.env.OPENCODEX_API_AUTH_TOKEN = dataToken;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = ADMIN_TOKEN;
  saveConfig({ port: 0, hostname: "0.0.0.0", defaultProvider: Object.keys(config.providers)[0], ...config });
  const server = startServer(0);
  try {
    await run(server);
  } finally {
    await server.stop(true);
    await removeTreeAfterBackgroundWork(home);
    if (previousDataToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
    else process.env.OPENCODEX_API_AUTH_TOKEN = previousDataToken;
    if (previousAdminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previousAdminToken;
  }
}

/** One provider-scoped key, one model-scoped key and one unscoped key over two routed providers. */
async function withScopedListServer(run: (server: ReturnType<typeof startServer>, keys: ScopedListKeys) => Promise<void>): Promise<void> {
  const keys: ScopedListKeys = {
    beta: "ocx_data_" + "c".repeat(40),
    alphaLarge: "ocx_data_" + "d".repeat(40),
    open: OTHER_KEY,
  };
  await withListServer({
    providers: ALPHA_BETA_PROVIDERS,
    apiKeys: [
      { id: "beta", name: "beta", key: keys.beta, createdAt: AT, allowedProviders: ["beta-host"] },
      { id: "alpha-large", name: "alpha-large", key: keys.alphaLarge, createdAt: AT, allowedModels: ["alpha-host/large"] },
      { id: "open", name: "open", key: keys.open, createdAt: AT },
    ],
  }, server => run(server, keys));
}

type ListFormat = "openai" | "anthropic" | "desktopConfig" | "codex";
const LIST_REQUESTS: Record<ListFormat, { path: string; headers: Record<string, string> }> = {
  openai: { path: "/v1/models", headers: {} },
  anthropic: { path: "/v1/models", headers: { "anthropic-version": "2023-06-01" } },
  desktopConfig: { path: "/v1/models?format=desktop-config", headers: {} },
  codex: { path: "/v1/models?client_version=0.99.0", headers: {} },
};

async function listBody(server: ReturnType<typeof startServer>, format: ListFormat, key: string): Promise<unknown> {
  const { path, headers } = LIST_REQUESTS[format];
  const response = await fetch(new URL(path, server.url), { headers: { authorization: `Bearer ${key}`, ...headers } });
  expect(response.status).toBe(200);
  return await response.json();
}

describe("per-key model and provider scope", () => {
  test("a key with neither list is unrestricted", () => {
    expect(admissionModelScopeOf({})).toBeUndefined();
    expect(admissionModelScopeOf({ allowedProviders: [], allowedModels: [] })).toBeUndefined();
    expect(routeAllowedByScope(undefined, { providerName: "xai", modelId: "grok-4.6" })).toBe(true);
  });

  test("only a configured key carries a scope", () => {
    const config = configWithKey({ allowedProviders: ["zai-discount"] });
    expect(resolveAdmissionModelScope(config, { kind: "configured", keyId: "scoped", source: "bearer" }))
      .toEqual({ providers: ["zai-discount"], models: [] });
    // The environment token and loopback have no stored record to attach a
    // scope to, so narrowing them would be inventing a policy nobody wrote.
    expect(resolveAdmissionModelScope(config, { kind: "environment", source: "bearer" })).toBeUndefined();
    expect(resolveAdmissionModelScope(config, { kind: "loopback", source: "loopback" })).toBeUndefined();
    expect(resolveAdmissionModelScope(config, undefined)).toBeUndefined();
    expect(resolveAdmissionModelScope(config, { kind: "configured", keyId: "open", source: "bearer" })).toBeUndefined();
  });

  test("the two lists are independent conditions and both must hold", () => {
    const scope = admissionModelScopeOf({ allowedProviders: ["zai-discount"], allowedModels: ["glm-5.3-flash"] })!;
    expect(routeAllowedByScope(scope, { providerName: "zai-discount", modelId: "glm-5.3-flash" })).toBe(true);
    // The allowed model on a forbidden provider is exactly what a combo child or
    // a policy fallback reaches while the requested selector never changes.
    expect(routeAllowedByScope(scope, { providerName: "openrouter", modelId: "glm-5.3-flash" })).toBe(false);
    // The allowed provider carrying a forbidden model is the mirror case.
    expect(routeAllowedByScope(scope, { providerName: "zai-discount", modelId: "grok-4.6" })).toBe(false);
  });

  test("a model entry matches bare or fully qualified, and folds case and spacing", () => {
    const scope = admissionModelScopeOf({ allowedModels: ["  ZAI-Discount/GLM-5.3-Flash  "] })!;
    expect(routeAllowedByScope(scope, { providerName: "zai-discount", modelId: "glm-5.3-flash" })).toBe(true);
    // Pinned to that provider: the same model elsewhere is a different destination.
    expect(routeAllowedByScope(scope, { providerName: "openrouter", modelId: "glm-5.3-flash" })).toBe(false);
    const bare = admissionModelScopeOf({ allowedModels: ["glm-5.3-flash"] })!;
    expect(routeAllowedByScope(bare, { providerName: "openrouter", modelId: "glm-5.3-flash" })).toBe(true);
  });

  test("an alias is judged by what it resolves to, not by the name the client sent", () => {
    // The defect this guards: a bare alias names neither the provider nor the
    // model, so a scope checked against the caller's string has nothing to
    // match on and would authorize a destination it never saw.
    const config = {
      port: 10100,
      defaultProvider: "allowed",
      providers: {
        allowed: { adapter: "openai-chat", baseUrl: "https://allowed.test/v1", models: ["small"] },
        forbidden: {
          adapter: "openai-chat", baseUrl: "https://forbidden.test/v1",
          models: ["expensive"], modelAliases: { expensive: "cheap" },
        },
      },
    } as unknown as OcxConfig;
    const scope = admissionModelScopeOf({ allowedProviders: ["allowed"] })!;

    const routed = routeModel(config, "cheap");
    expect(routed).toMatchObject({ providerName: "forbidden", modelId: "expensive" });
    expect(routeAllowedByScope(scope, routed)).toBe(false);
    expect(() => assertRouteAllowedByScope(scope, clientFacingModelLabel("cheap"), routed)).toThrow(AdmissionModelDeniedError);

    const permitted = routeModel(config, "allowed/small");
    expect(() => assertRouteAllowedByScope(scope, clientFacingModelLabel("allowed/small"), permitted)).not.toThrow();
  });

  test("a refusal is 403 and names the caller's own selector", () => {
    const error = new AdmissionModelDeniedError(clientFacingModelLabel("gldf-flash"), { providerName: "xai", modelId: "grok-4.6" });
    const body = admissionModelDeniedBody(error);
    expect(body.error.type).toBe(MODEL_NOT_ALLOWED_FOR_KEY);
    // The client learns which of its own requests was refused. A key that may
    // not reach xai has no business learning that its alias points there.
    expect(body.error.model).toBe("gldf-flash");
    expect(JSON.stringify(body)).not.toContain("grok-4.6");
    const response = admissionModelDeniedResponse(error);
    // 403, not 404: the key authenticated and simply may not go there, and a
    // 404 would tell the client its credential is wrong and invite a retry.
    expect(response.status).toBe(403);
  });

  test("a malformed scope drops the key instead of widening it", () => {
    const scoped = { key: KEY, id: "scoped", name: "mail", createdAt: "2026-01-01T00:00:00.000Z", allowedProviders: ["zai-discount"] };
    const open = { key: OTHER_KEY, id: "open", name: "coding", createdAt: "2026-01-01T00:00:00.000Z" };
    expect(loadKeysFrom([scoped, open])).toEqual(["mail", "coding"]);

    // Every other field on this record degrades to a default. These two must
    // not: degrading a damaged permission field reads as "allowed everything",
    // which is the one direction it can never fail. The damaged key is dropped
    // and its still-valid neighbour survives, so one bad record does not take
    // the whole array with it.
    for (const damaged of [
      { ...scoped, allowedProviders: "zai-discount" },
      { ...scoped, allowedProviders: [""] },
      { ...scoped, allowedModels: [123] },
      { ...scoped, allowedModels: ["x".repeat(257)] },
    ]) {
      expect(loadKeysFrom([damaged, open])).toEqual(["coding"]);
    }

    // A degrading neighbour still degrades, so the fail-closed choice is scoped
    // to the permission fields rather than hardening the whole record.
    expect(loadKeysFrom([{ ...scoped, name: 7 }, open])).toHaveLength(2);
  });

  test("GET /v1/models answers each key's own scope with each row's own limits, on a cold and a warm catalog", async () => {
    await withScopedListServer(async (server, keys) => {
      const routedRows = async (key: string) => {
        const response = await fetch(new URL("/v1/models", server.url), { headers: { authorization: `Bearer ${key}` } });
        expect(response.status).toBe(200);
        const body = await response.json() as { data: Array<{ id: string; context_window?: number }> };
        return body.data.filter(row => /^(alpha|beta)-host\//.test(row.id)).map(row => `${row.id}:${row.context_window}`).sort();
      };
      // The second pass of each key is answered with the prepared policy and shared parse warm.
      for (let pass = 0; pass < 2; pass++) {
        expect(await routedRows(keys.open)).toEqual(["alpha-host/large:90000", "alpha-host/small:20000", "beta-host/small:30000"]);
        expect(await routedRows(keys.beta)).toEqual(["beta-host/small:30000"]);
        expect(await routedRows(keys.alphaLarge)).toEqual(["alpha-host/large:90000"]);
      }
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("the Anthropic, Desktop-config and Codex lists name only the models the key may use", async () => {
    await withScopedListServer(async (server, keys) => {
      const alias = (route: string) => desktop3pAlias(route.slice(0, route.indexOf("/")), route.slice(route.indexOf("/") + 1));
      const idsOf = async (format: ListFormat, key: string): Promise<string[]> => {
        const body = await listBody(server, format, key) as { data?: Array<{ id: string }>; models?: Array<{ name?: string; slug?: string }> };
        return (body.data ?? body.models ?? []).map(row => ("id" in row ? row.id : row.name ?? row.slug)!);
      };
      const expectedFor = (format: ListFormat, routes: string[]) => routes.map(route => (format === "codex" || format === "openai" ? route : alias(route)));
      for (const format of ["anthropic", "desktopConfig", "codex"] as const) {
        expect((await idsOf(format, keys.beta)).sort()).toEqual(expectedFor(format, ["beta-host/small"]).sort());
        expect((await idsOf(format, keys.alphaLarge)).sort()).toEqual(expectedFor(format, ["alpha-host/large"]).sort());
        // The unscoped key also keeps the native rows no scope admits.
        expect(await idsOf(format, keys.open)).toEqual(expect.arrayContaining(expectedFor(format, ["alpha-host/small", "alpha-host/large", "beta-host/small"])));
      }
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("an unscoped key's list is byte-identical to the list this fixture produced before scoping existed", async () => {
    // SHA-256 of each response body, captured by running this fixture (the two routed providers, an
    // environment data token, no keys) under this test runner against an archive of the commit before any list was scoped.
    const beforeScoping: Record<ListFormat, string> = {
      openai: "685ffc133d94d20d1e1eba9154d2d277c95ac68a58b6d3e3c778e661e217193d",
      anthropic: "523bf6117335252354e6c02c4fcc8ee15b935848490c358804c9bb81a6fddc33",
      desktopConfig: "94e38313801c7e916e1ce9e14c08073d88f864213e53f7edcb37318ed778fa1a",
      codex: "c8652346b00f0d9136ea702fb5ce85f23fec6a09ba0c373d02ecd8e96fcf5096",
    };
    await withScopedListServer(async (server, keys) => {
      for (const format of Object.keys(LIST_REQUESTS) as ListFormat[]) {
        const { path, headers } = LIST_REQUESTS[format];
        const response = await fetch(new URL(path, server.url), { headers: { authorization: `Bearer ${keys.open}`, ...headers } });
        const hasher = new Bun.CryptoHasher("sha256");
        hasher.update(await response.text());
        expect({ format, status: response.status, sha256: hasher.digest("hex") }).toEqual({ format, status: 200, sha256: beforeScoping[format] });
      }
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("a scoped Desktop list promotes a surviving row to the family default", async () => {
    await withScopedListServer(async (server, keys) => {
      const alias = desktop3pAlias("beta-host", "small");
      const body = await listBody(server, "desktopConfig", keys.beta) as { models: Array<{ name: string; isFamilyDefault?: boolean }> };
      expect(body.models.map(({ name, isFamilyDefault }) => ({ name, isFamilyDefault }))).toEqual([{ name: alias, isFamilyDefault: true }]);
    });
  }, { timeout: SERVER_BUDGET_MS });

  for (const format of ["openai", "anthropic", "desktopConfig", "codex"] as const) {
    test(`a key revoked while its ${format} list is being built still gets only its own scope`, async () => {
      clearModelCache();
      let releaseUpstream = () => {};
      const upstreamHeld = new Promise<void>(resolve => { releaseUpstream = resolve; });
      let upstreamAsked = () => {};
      const asked = new Promise<void>(resolve => { upstreamAsked = resolve; });
      const upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async () => {
        upstreamAsked();
        await upstreamHeld;
        return Response.json({ data: [{ id: "slow-one" }] });
      } });
      const narrowKey = "ocx_data_" + "e".repeat(40);
      try {
        await withListServer({
          providers: {
            ...ALPHA_BETA_PROVIDERS,
            "slow-host": { adapter: "openai-chat", baseUrl: new URL("/v1", upstream.url).href, apiKey: "fixture", allowPrivateNetwork: true, liveModels: true, models: ["slow-one"] },
          },
          apiKeys: [{ id: "narrow", name: "narrow", key: narrowKey, createdAt: AT, allowedProviders: ["beta-host"] }],
        }, async server => {
          const pending = listBody(server, format, narrowKey);
          await asked;
          const revoked = await fetch(new URL("/api/keys", server.url), {
            method: "DELETE",
            headers: { "content-type": "application/json", "x-opencodex-api-key": ADMIN_TOKEN },
            body: JSON.stringify({ id: "narrow" }),
          });
          expect(revoked.status).toBe(200);
          releaseUpstream();
          const body = JSON.stringify(await pending);
          expect(body).not.toContain("alpha-host");
          expect(body).not.toContain("slow-host");
          expect(body).not.toContain("slow-one");
        });
      } finally {
        releaseUpstream();
        await upstream.stop(true);
      }
    }, { timeout: SERVER_BUDGET_MS });
  }

  test("a provider named native is judged as itself in the Desktop config, never as native OpenAI", async () => {
    const nativeNamedKey = "ocx_data_" + "f".repeat(40);
    const openAiKey = "ocx_data_" + "9".repeat(40);
    await withListServer({
      providers: {
        ...ALPHA_BETA_PROVIDERS,
        native: { adapter: "openai-chat", baseUrl: "https://native-host.test/v1", liveModels: false, models: ["only"] },
      },
      apiKeys: [
        { id: "named", name: "named", key: nativeNamedKey, createdAt: AT, allowedProviders: ["native"] },
        { id: "openai", name: "openai", key: openAiKey, createdAt: AT, allowedProviders: [OPENAI_CODEX_PROVIDER_ID] },
      ],
    }, async server => {
      const names = async (key: string) => ((await listBody(server, "desktopConfig", key)) as { models: Array<{ name: string }> }).models.map(row => row.name);
      expect(await names(nativeNamedKey)).toEqual([desktop3pAlias("native", "only")]);
      expect(await names(openAiKey)).not.toContain(desktop3pAlias("native", "only"));
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("the hidden reviewer row follows the key's reach to the native OpenAI destination", async () => {
    const nativeSlug = NATIVE_OPENAI_MODELS.find(slug => !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug))!;
    const plainKey = "ocx_data_" + "1".repeat(40);
    const reviewerKey = "ocx_data_" + "2".repeat(40);
    const unscopedKey = "ocx_data_" + "3".repeat(40);
    await withListServer({
      providers: {
        ...ALPHA_BETA_PROVIDERS,
        [OPENAI_CODEX_PROVIDER_ID]: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", liveModels: false },
      },
      apiKeys: [
        { id: "plain", name: "plain", key: plainKey, createdAt: AT, allowedModels: [nativeSlug] },
        { id: "reviewer", name: "reviewer", key: reviewerKey, createdAt: AT, allowedModels: [nativeSlug, "codex-auto-review"] },
        { id: "unscoped", name: "unscoped", key: unscopedKey, createdAt: AT },
      ],
    }, async server => {
      const slugs = async (key: string) => ((await listBody(server, "codex", key)) as { models: Array<{ slug: string }> }).models.map(row => row.slug).sort();
      expect(await slugs(plainKey)).toEqual([nativeSlug]);
      expect(await slugs(reviewerKey)).toEqual([nativeSlug, "codex-auto-review"].sort());
      expect(await slugs(unscopedKey)).toContain("codex-auto-review");
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("a combo is listed for a scoped key exactly when one of its targets is in scope, without naming the others", async () => {
    const betaKey = "ocx_data_" + "4".repeat(40);
    const gammaKey = "ocx_data_" + "5".repeat(40);
    await withListServer({
      providers: { ...ALPHA_BETA_PROVIDERS, "gamma-host": { adapter: "openai-chat", baseUrl: "https://gamma-host.test/v1", liveModels: false, models: ["small"] } },
      combos: { duo: { strategy: "failover", targets: [{ provider: "alpha-host", model: "large" }, { provider: "beta-host", model: "small" }] } },
      apiKeys: [
        { id: "beta", name: "beta", key: betaKey, createdAt: AT, allowedProviders: ["beta-host"] },
        { id: "gamma", name: "gamma", key: gammaKey, createdAt: AT, allowedProviders: ["gamma-host"] },
      ],
    }, async server => {
      const alias = (route: string) => desktop3pAlias(route.slice(0, route.indexOf("/")), route.slice(route.indexOf("/") + 1));
      const idsOf = async (format: ListFormat, key: string): Promise<string[]> => {
        const body = await listBody(server, format, key) as { data?: Array<{ id: string }>; models?: Array<{ name?: string; slug?: string }> };
        return (body.data ?? body.models ?? []).map(row => ("id" in row ? row.id : row.name ?? row.slug)!).sort();
      };
      const expectedFor = (format: ListFormat, routes: string[]) => routes.map(route => (format === "openai" || format === "codex" ? route : alias(route))).sort();
      for (const format of ["openai", "anthropic", "desktopConfig", "codex"] as const) {
        expect(await idsOf(format, betaKey)).toEqual(expectedFor(format, ["beta-host/small", "combo/duo"]));
        expect(JSON.stringify(await listBody(server, format, betaKey))).not.toContain("alpha-host");
        expect(await idsOf(format, gammaKey)).toEqual(expectedFor(format, ["gamma-host/small"]));
      }
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("a combo alias keeps owning its selector in the Codex list when the combo is out of scope", async () => {
    const alphaKey = "ocx_data_" + "6".repeat(40);
    await withListServer({
      providers: ALPHA_BETA_PROVIDERS,
      combos: { duo: { strategy: "failover", alias: "alpha-host/large", targets: [{ provider: "beta-host", model: "small" }] } },
      apiKeys: [{ id: "alpha", name: "alpha", key: alphaKey, createdAt: AT, allowedProviders: ["alpha-host"] }],
    }, async server => {
      const openai = ((await listBody(server, "openai", alphaKey)) as { data: Array<{ id: string }> }).data.map(row => row.id);
      const codex = ((await listBody(server, "codex", alphaKey)) as { models: Array<{ slug: string }> }).models.map(row => row.slug);
      expect(openai).not.toContain("alpha-host/large");
      expect(codex).not.toContain("alpha-host/large");
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("a real model named like another row's Fast variant keeps that id out of a key that cannot use it", async () => {
    const fooKey = "ocx_data_" + "7".repeat(40);
    await withListServer({
      providers: { "fast-host": { adapter: "openai-responses", baseUrl: "https://fast-host.test/v1", liveModels: false, supportsServiceTier: true, models: ["foo", "foo--fast"] } },
      fastRows: true,
      apiKeys: [{ id: "foo", name: "foo", key: fooKey, createdAt: AT, allowedModels: ["fast-host/foo"] }],
    }, async server => {
      const response = await fetch(new URL("/v1/models?ids=cli", server.url), { headers: { authorization: `Bearer ${fooKey}`, "anthropic-version": "2023-06-01" } });
      const ids = ((await response.json()) as { data: Array<{ id: string }> }).data.map(row => row.id);
      expect(ids).toContain(claudeCodeAlias("fast-host", "foo"));
      expect(ids).not.toContain(claudeCodeAlias("fast-host", "foo--fast"));
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("a physical provider named combo is listed for a key allowed it, in every format", async () => {
    const comboKey = "ocx_data_" + "8".repeat(40);
    await withListServer({
      providers: { combo: { adapter: "openai-chat", baseUrl: "https://combo-host.test/v1", liveModels: false, models: ["m"] } },
      apiKeys: [{ id: "physical", name: "physical", key: comboKey, createdAt: AT, allowedProviders: ["combo"] }],
    }, async server => {
      const idsOf = async (format: ListFormat): Promise<string[]> => {
        const body = await listBody(server, format, comboKey) as { data?: Array<{ id: string }>; models?: Array<{ name?: string; slug?: string }> };
        return (body.data ?? body.models ?? []).map(row => ("id" in row ? row.id : row.name ?? row.slug)!);
      };
      expect(await idsOf("openai")).toEqual(["combo/m"]);
      expect(await idsOf("anthropic")).toEqual([desktop3pAlias("combo", "m")]);
      expect(await idsOf("desktopConfig")).toEqual([desktop3pAlias("combo", "m")]);
      expect(await idsOf("codex")).toEqual(["combo/m"]);
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("a redirect from an in-scope model to an out-of-scope one leaves the in-scope row listed", async () => {
    const largeKey = "ocx_data_" + "b".repeat(40);
    await withListServer({
      providers: ALPHA_BETA_PROVIDERS,
      blockedModelRedirects: { large: "small" },
      apiKeys: [{ id: "large", name: "large", key: largeKey, createdAt: AT, allowedModels: ["alpha-host/large"] }],
    }, async server => {
      const body = await listBody(server, "openai", largeKey) as { data: Array<{ id: string }> };
      expect(body.data.map(row => row.id)).toEqual(["alpha-host/large"]);
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("operator Desktop visibility is not overridden for a key that overlaps none of it", async () => {
    const betaKey = "ocx_data_" + "d".repeat(40);
    await withListServer({
      providers: ALPHA_BETA_PROVIDERS,
      claudeCode: { desktopModelVisibility: { mode: "include", routes: ["alpha-host/large"] } },
      apiKeys: [{ id: "beta", name: "beta", key: betaKey, createdAt: AT, allowedProviders: ["beta-host"] }],
    }, async server => {
      expect(((await listBody(server, "desktopConfig", betaKey)) as { models: unknown[] }).models).toEqual([]);
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("a Desktop profile row shared by native OpenAI and a provider named native goes to the key that owns the rendered row", async () => {
    const openAiKey = "ocx_data_" + "e".repeat(40);
    const nativeKey = "ocx_data_" + "f".repeat(40);
    const slug = NATIVE_OPENAI_MODELS.find(candidate => !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(candidate))!;
    await withListServer({
      providers: {
        [OPENAI_CODEX_PROVIDER_ID]: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", liveModels: false },
        native: { adapter: "openai-chat", baseUrl: "https://native-host.test/v1", liveModels: false, models: [slug], modelContextWindows: { [slug]: 1_100_000 } },
      },
      claudeCode: { desktopProfile: { version: 1, assignments: {}, defaults: { opus: null, fable: null, sonnet: null, haiku: null } } },
      apiKeys: [
        { id: "openai", name: "openai", key: openAiKey, createdAt: AT, allowedProviders: [OPENAI_CODEX_PROVIDER_ID] },
        { id: "named", name: "named", key: nativeKey, createdAt: AT, allowedProviders: ["native"] },
      ],
    }, async server => {
      const rowsFor = async (key: string) => ((await listBody(server, "desktopConfig", key)) as { models: Array<{ labelOverride: string; supports1m?: boolean }> })
        .models.filter(row => row.labelOverride === `${displayModelId(slug)} (native)`);
      // The profile renders one row for the shared route, built from the provider named native (1.1M window).
      expect((await rowsFor(nativeKey)).map(row => row.supports1m === true)).toEqual([true]);
      expect(await rowsFor(openAiKey)).toEqual([]);
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("a withheld native-alias combo does not hand its id to the bare native row in the Codex list", async () => {
    const openAiKey = "ocx_data_" + "g".repeat(40);
    // Documented additions are backfilled into every Codex list, so the bare row exists whatever Codex snapshot is installed.
    const slug = "gpt-5.6-sol";
    const sibling = "gpt-5.6-terra";
    expect(DOCUMENTED_NATIVE_OPENAI_ADDITIONS).toContain(slug);
    expect(DOCUMENTED_NATIVE_OPENAI_ADDITIONS).toContain(sibling);
    await withListServer({
      providers: {
        [OPENAI_CODEX_PROVIDER_ID]: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", liveModels: false },
        ...ALPHA_BETA_PROVIDERS,
      },
      combos: { shadow: { strategy: "failover", alias: slug, nativeAlias: true, displayName: "Shadow", targets: [{ provider: "alpha-host", model: "large" }] } },
      apiKeys: [
        { id: "openai", name: "openai", key: openAiKey, createdAt: AT, allowedProviders: [OPENAI_CODEX_PROVIDER_ID] },
        { id: "open", name: "open", key: OTHER_KEY, createdAt: AT },
      ],
    }, async server => {
      const slugs = async (key: string) => ((await listBody(server, "codex", key)) as { models: Array<{ slug: string }> }).models.map(row => row.slug);
      // A request for the alias routes to the combo and is refused for this key, so no row may carry the id.
      expect(await slugs(openAiKey)).not.toContain(slug);
      // The same key still sees another native slug, so the absence above is not an empty list.
      expect(await slugs(openAiKey)).toContain(sibling);
      expect(((await listBody(server, "openai", openAiKey)) as { data: Array<{ id: string }> }).data.map(row => row.id)).not.toContain(slug);
      expect(await slugs(OTHER_KEY)).toContain(slug);
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("GET /v1/catalog lists a scoped key only the persisted rows its scope reaches", async () => {
    const betaKey = "ocx_data_" + "h".repeat(40);
    const codexHome = installIsolatedCodexHome("ocx-key-scope-catalog-");
    try {
      const row = (slug: string) => ({ slug, display_name: slug, visibility: "list" });
      writeFileSync(join(codexHome.path, "opencodex-catalog.json"), JSON.stringify({
        models: [row("alpha-host/large"), row("beta-host/small"), row("combo/duo")],
      }));
      await withListServer({
        providers: ALPHA_BETA_PROVIDERS,
        combos: { duo: { strategy: "failover", targets: [{ provider: "alpha-host", model: "large" }] } },
        apiKeys: [
          { id: "beta", name: "beta", key: betaKey, createdAt: AT, allowedProviders: ["beta-host"] },
          { id: "open", name: "open", key: OTHER_KEY, createdAt: AT },
        ],
      }, async server => {
        const slugs = async (key: string) => {
          const response = await fetch(new URL("/v1/catalog", server.url), { headers: { authorization: `Bearer ${key}` } });
          expect(response.status).toBe(200);
          return ((await response.json()) as { models: Array<{ slug: string }> }).models.map(entry => entry.slug).sort();
        };
        expect(await slugs(betaKey)).toEqual(["beta-host/small"]);
        expect(await slugs(OTHER_KEY)).toEqual(["alpha-host/large", "beta-host/small", "combo/duo"]);
      });
    } finally {
      codexHome.restore();
    }
  }, { timeout: SERVER_BUDGET_MS });

  test("GET /v1/hub-state shows a scoped key only the providers and roster models its scope reaches", async () => {
    const betaKey = "ocx_data_" + "i".repeat(40);
    await withListServer({
      providers: ALPHA_BETA_PROVIDERS,
      runtimeRole: "hub",
      subagentModels: ["alpha-host/large", "beta-host/small"],
      subagentModelsVersion: SUBAGENT_MODELS_VERSION,
      apiKeys: [
        { id: "beta", name: "beta", key: betaKey, createdAt: AT, allowedProviders: ["beta-host"] },
        { id: "open", name: "open", key: OTHER_KEY, createdAt: AT },
      ],
    }, async server => {
      const state = async (key: string) => {
        const response = await fetch(new URL("/v1/hub-state", server.url), { headers: { authorization: `Bearer ${key}` } });
        expect(response.status).toBe(200);
        return (await response.json()) as { providers: Array<{ name: string }>; subagentModels: string[]; scoped: boolean };
      };
      const scoped = await state(betaKey);
      expect(scoped.providers.map(provider => provider.name)).toEqual(["beta-host"]);
      expect(scoped.subagentModels).toEqual(["beta-host/small"]);
      expect(scoped.scoped).toBe(true);
      expect(JSON.stringify(scoped)).not.toContain("alpha-host");
      const open = await state(OTHER_KEY);
      expect(open.providers.map(provider => provider.name).sort()).toEqual(["alpha-host", "beta-host"]);
      expect(open.subagentModels).toEqual(["alpha-host/large", "beta-host/small"]);
      expect(open.scoped).toBe(false);
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("GET /v1/hub-state shows a key restricted only by bare model names no provider, and keeps its usable roster models", async () => {
    const bareKey = "ocx_data_" + "j".repeat(40);
    await withListServer({
      providers: ALPHA_BETA_PROVIDERS,
      runtimeRole: "hub",
      subagentModels: ["alpha-host/small", "alpha-host/large"],
      subagentModelsVersion: SUBAGENT_MODELS_VERSION,
      apiKeys: [{ id: "bare", name: "bare", key: bareKey, createdAt: AT, allowedModels: ["small"] }],
    }, async server => {
      const response = await fetch(new URL("/v1/hub-state", server.url), { headers: { authorization: `Bearer ${bareKey}` } });
      expect(response.status).toBe(200);
      const state = (await response.json()) as { providers: unknown[]; oauth: unknown[]; subagentModels: string[]; scoped: boolean };
      expect(state.scoped).toBe(true);
      expect(state.providers).toEqual([]);
      expect(state.oauth).toEqual([]);
      expect(state.subagentModels).toEqual(["alpha-host/small"]);
    });
  }, { timeout: SERVER_BUDGET_MS });

  test("GET /v1/hub-state judges a self-namespaced model id whole", async () => {
    const selfKey = "ocx_data_" + "k".repeat(40);
    await withListServer({
      providers: {
        ...ALPHA_BETA_PROVIDERS,
        orcarouter: { adapter: "openai-chat", baseUrl: "https://orca.test/v1", liveModels: false, models: ["orcarouter/auto", "other"] },
      },
      runtimeRole: "hub",
      subagentModels: ["orcarouter/auto", "orcarouter/other"],
      subagentModelsVersion: SUBAGENT_MODELS_VERSION,
      apiKeys: [{ id: "self", name: "self", key: selfKey, createdAt: AT, allowedModels: ["orcarouter/orcarouter/auto"] }],
    }, async server => {
      const response = await fetch(new URL("/v1/hub-state", server.url), { headers: { authorization: `Bearer ${selfKey}` } });
      expect(response.status).toBe(200);
      const state = (await response.json()) as { subagentModels: string[] };
      // `orcarouter/auto` routes whole (router: known.includes(modelId)), so it is the destination
      // `orcarouter/orcarouter/auto` grants; decoding it to bare `auto` would have hidden it.
      expect(state.subagentModels).toEqual(["orcarouter/auto"]);
    });
  }, { timeout: SERVER_BUDGET_MS });
});

describe("a scope names a provider only by grant or provider-qualified model", () => {
  test("allowedProviders and provider/model entries name a provider; a bare model name does not", () => {
    const providers = admissionModelScopeOf({ allowedProviders: ["Alpha-Host"] });
    expect(scopeNamesProvider(providers, "alpha-host")).toBe(true);
    expect(scopeNamesProvider(providers, "beta-host")).toBe(false);
    const qualified = admissionModelScopeOf({ allowedModels: ["Alpha-Host/large"] });
    expect(scopeNamesProvider(qualified, "alpha-host")).toBe(true);
    expect(scopeNamesProvider(qualified, "beta-host")).toBe(false);
    const bare = admissionModelScopeOf({ allowedModels: ["large"] });
    expect(scopeNamesProvider(bare, "alpha-host")).toBe(false);
    expect(scopeNamesProvider(undefined, "alpha-host")).toBe(true);
  });

  test("a slash that is not a provider prefix counts for the provider that allowedProviders admits", () => {
    const scope = admissionModelScopeOf({ allowedProviders: ["openrouter"], allowedModels: ["anthropic/claude-x"] });
    expect(routeAllowedByScope(scope, { providerName: "openrouter", modelId: "anthropic/claude-x" })).toBe(true);
    expect(scopeNamesProvider(scope, "openrouter")).toBe(true);
    expect(scopeNamesProvider(scope, "anthropic")).toBe(false);
  });

  test("an inherited scope must name the provider in every part", () => {
    const scope = intersectAdmissionModelScopes(
      admissionModelScopeOf({ allowedProviders: ["alpha-host"] }),
      admissionModelScopeOf({ allowedProviders: ["beta-host"] }),
    );
    expect(scopeNamesProvider(scope, "alpha-host")).toBe(false);
    expect(scopeNamesProvider(scope, "beta-host")).toBe(false);
  });
});

describe("catalog rows for a scope-withheld native alias", () => {
  test("the bare native row does not stand in for a combo alias the key may not list", () => {
    const combo = { provider: COMBO_NAMESPACE, id: "shadow", alias: "gpt-5.5", nativeAlias: true };
    const slugsWith = (listed?: (model: { provider: string }) => boolean): string[] => buildCatalogEntriesFromObservedState({
      template: null,
      gptSlugs: ["gpt-5.5", "gpt-5.4"],
      goModels: [combo],
      wsEnabled: false,
      multiAgentMode: "default",
      exactComboSlugs: new Set(),
      accountSelectors: [],
      suppressedBareNativeSlugs: new Set(),
      disabledNativeAccountSlugs: new Set(),
      multiAgentV2Enabled: false,
      listed,
    }).map(row => String(row.slug));
    const withheld = slugsWith(model => model.provider !== COMBO_NAMESPACE);
    expect(withheld).toContain("gpt-5.4");
    expect(withheld).not.toContain("gpt-5.5");
    expect(slugsWith()).toContain("gpt-5.5");
  });
});
