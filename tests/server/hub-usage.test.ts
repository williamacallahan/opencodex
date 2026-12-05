import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig, saveConfig } from "../../src/config";
import { hardenSecretPath } from "../../src/lib/windows-secret-acl";
import { resetUsageColdRebuildForTests, settleUsageColdRebuildForTests } from "../../src/usage/cold-rebuild-slot";
import { startServer } from "../../src/server";
import { handleHubUsage } from "../../src/server/hub-usage";
import { parseHubUsage } from "../../src/remote/hub-usage";
import * as aggregates from "../../src/server/management/usage-aggregate-cache";
import { ensureQuotaPoolIdentity } from "../../src/quota-pool/identity";
import { setProviderQuotaReportCache } from "../../src/providers/quota/report-cache";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { settledUsageResponse } from "../helpers/usage-cold-read";

/** A client read that retries once a pending whole-ledger rebuild has finished. */
const usageFetch = (input: URL, init?: RequestInit) => settledUsageResponse(() => fetch(input, init));
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";

const KEYS = ["usage-client-A", "usage-client-B"];
const envKeys = ["OPENCODEX_HOME", "OPENCODEX_API_AUTH_TOKEN", "OPENCODEX_ADMIN_AUTH_TOKEN"] as const;
let saved: Record<string, string | undefined>;
let home: string;
let codex: IsolatedCodexHome;
let server: ReturnType<typeof startServer> | undefined;

function config() {
  return { ...getDefaultConfig(), port: 0, hostname: "127.0.0.1", runtimeRole: "hub" as const,
    providers: {}, apiKeys: KEYS.map((key, i) => ({ id: `client-${i}`, name: `Client ${i}`, key, createdAt: "2026-01-01" })) };
}

beforeEach(() => {
  saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  home = mkdtempSync(join(tmpdir(), "ocx-hub-usage-"));
  codex = installIsolatedCodexHome();
  process.env.OPENCODEX_HOME = home;
  process.env.OPENCODEX_API_AUTH_TOKEN = "usage-environment-key";
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = `ocx_admin_${"a".repeat(43)}`;
  aggregates.resetUsageAggregateCacheForTests();
  saveConfig(config());
  const rows = ["client-0", "client-1"].map((apiKeyId, i) => ({
    timestamp: Date.now(), requestId: `request-${i}`, provider: "fixture", model: `model-${i}`,
    surface: "codex", apiKeyId, admissionKind: "configured", accountLogLabel: "oabcdef",
    status: 200, durationMs: 1, usageStatus: "reported", usage: { inputTokens: 2, outputTokens: 1 }, totalTokens: 3,
  }));
  const ledger = join(home, "usage.jsonl");
  writeFileSync(ledger, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  // This fixture tests key scoping on a fixed ledger, not inherited ACL changes during startup.
  hardenSecretPath(ledger, { required: true });
});

afterEach(async () => {
  await settleUsageColdRebuildForTests();
  resetUsageColdRebuildForTests();
  await server?.stop(true); server = undefined;
  aggregates.resetUsageAggregateCacheForTests();
  setProviderQuotaReportCache(null);
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
  codex.restore(); removeTreeWithRetry(home);
});

test("loopback hub reads only the explicitly authenticated key and strips account attribution", async () => {
  const unscoped = await aggregates.getUsageAggregate();
  expect(unscoped.accumulator.summarize("all", Date.now(), "codex").accounts.map(row => row.accountLogLabel)).toContain("oabcdef");
  server = startServer(0);
  for (let i = 0; i < KEYS.length; i++) {
    const response = await usageFetch(new URL("/v1/usage?range=all", server.url), { headers: { "x-opencodex-api-key": KEYS[i]! } });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ source: "hub", scope: "client", summary: { requests: 1, totalTokens: 3 } });
    expect(body.models.map((row: { model: string }) => row.model)).toEqual([`model-${i}`]);
    expect(body.apps).toMatchObject([{ client: "unclassified", requests: 1, totalTokens: 3 }]);
    const old = { ...body }; delete old.apps;
    expect(parseHubUsage(old)).not.toBeNull();
    const nested = { ...body, apps: [{ ...body.apps[0], privateField: "private-marker" }] };
    expect(JSON.stringify(parseHubUsage(nested))).not.toContain("private-marker");
    // Harness labels newer than the linked-client roster leave the hub as `unknown`, merged into one row.
    expect(parseHubUsage({ ...body, apps: ["pi", "amp", "antigravity_cli"].map(client => ({ ...body.apps[0], client })) })?.apps)
      .toMatchObject([{ client: "unknown", requests: 3, totalTokens: 9 }]);
    // A label this reader does not know reads as `unknown`, merged with any `unknown` row, rather than refusing the report.
    expect(parseHubUsage({ ...body, apps: [{ ...body.apps[0], client: "future-client" }, { ...body.apps[0], client: "unknown" }] })?.apps)
      .toMatchObject([{ client: "unknown", requests: 2, totalTokens: 6 }]);
    expect(parseHubUsage({ ...body, apps: Array.from({ length: 10 }, () => body.apps[0]) })).toBeNull();
    expect(parseHubUsage({ ...body, apps: [body.apps[0], body.apps[0]] })).toBeNull();
    expect(JSON.stringify(body)).not.toContain("oabcdef");
    expect(body).not.toHaveProperty("accounts");
    expect(body.filter).not.toHaveProperty("apiKeyId");
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
});

test("absent, environment, admin and unknown credentials cannot obtain usage on loopback", async () => {
  server = startServer(0);
  for (const key of ["", "usage-environment-key", process.env.OPENCODEX_ADMIN_AUTH_TOKEN!, "bad-key"]) {
    const response = await usageFetch(new URL("/v1/usage", server.url), { headers: { "x-opencodex-api-key": key } });
    expect(response.status).toBe(401);
    await response.body?.cancel();
  }
});

test("a linked client's client=unknown includes the newer clients its report shows as unknown", async () => {
  const row = (requestId: string, client: string) => JSON.stringify({ timestamp: Date.now(), requestId, provider: "fixture", model: "m",
    client, apiKeyId: "client-0", admissionKind: "configured", status: 200, durationMs: 1, usageStatus: "reported",
    usage: { inputTokens: 2, outputTokens: 1 }, totalTokens: 3 });
  writeFileSync(join(home, "usage.jsonl"), ["unknown", "pi", "amp", "antigravity_cli", "claude_code"].map(client => row(`r-${client}`, client)).join("\n") + "\n");
  server = startServer(0);
  const read = async (client: string) => {
    const response = await usageFetch(new URL(`/v1/usage?range=all&surface=all&client=${client}`, server!.url), { headers: { "x-opencodex-api-key": KEYS[0]! } });
    expect(response.status).toBe(200);
    return await response.json() as { summary: { requests: number }; apps?: Array<{ client: string; requests: number }> };
  };
  const unknown = await read("unknown");
  expect(unknown.summary.requests).toBe(4);
  expect(unknown.apps).toMatchObject([{ client: "unknown", requests: 4 }]);
  expect((await read("claude_code")).summary.requests).toBe(1);
  // The hub's own dashboard keeps the labels apart: its unknown filter is only true unknowns.
  const own = await aggregates.getFilteredUsageAggregate({ sourceFilter: { client: "unknown", device: { kind: "all" } } });
  expect(own.accumulator.summarize("all", Date.now(), "all").summary.requests).toBe(1);
});

test("client-filtered hub usage retains the authenticated key and safe echo", async () => {
  server = startServer(0);
  const response = await usageFetch(new URL("/v1/usage?range=all&surface=all&client=codex", server.url), {
    headers: { "x-opencodex-api-key": KEYS[0]! },
  });
  const body = await response.json();
  expect(response.status, body.error?.code).toBe(200);
  expect(body).toMatchObject({ summary: { requests: 1 }, legacyUnclassifiedRequests: 1,
    sourceFilter: { client: "codex", scope: "authenticated-key" } });
  expect(JSON.stringify(body.sourceFilter)).not.toContain("client-0");
  for (const query of ["client=codex&device=all", "client=codex&apiKeyId=client-1", "client=codex&surface=claude", "client=codex&client=all"]) {
    const rejected = await usageFetch(new URL(`/v1/usage?${query}`, server.url), { headers: { "x-opencodex-api-key": KEYS[0]! } });
    expect(rejected.status).toBe(400);
  }
});

test("caller-selected identity, unknown or duplicate options and invalid bounds are rejected", async () => {
  server = startServer(0);
  for (const query of ["apiKeyId=client-1", "other=1", "range=all&range=today", "range=bad", "surface=bad", "since=10", "since=20&until=10"]) {
    const response = await usageFetch(new URL(`/v1/usage?${query}`, server.url), { headers: { "x-opencodex-api-key": KEYS[0]! } });
    expect(response.status).toBe(400);
    await response.body?.cancel();
  }
});

test("custom bounds and provider/model filters preserve the authenticated scope", async () => {
  server = startServer(0);
  const until = Date.now() + 1000;
  const query = `range=all&surface=codex&provider=fixture&model=model-1&since=0&until=${until}`;
  const response = await usageFetch(new URL(`/v1/usage?${query}`, server.url), { headers: { "x-opencodex-api-key": KEYS[0]! } });
  const body = await response.json();
  expect(response.status).toBe(200);
  expect(body).toMatchObject({ customWindow: true, since: 0, until, summary: { requests: 0 }, filter: { matched: false } });
});

test.each(["revoked", "scope-narrowed"] as const)("a key %s while aggregation is suspended cannot receive the result", async change => {
  const current = config();
  const aggregate = await aggregates.getFilteredUsageAggregate({ apiKeyId: "client-0" });
  let release!: (value: typeof aggregate) => void;
  const blocked = new Promise<typeof aggregate>(resolve => { release = resolve; });
  const scan = spyOn(aggregates, "getFilteredUsageAggregate").mockReturnValue(blocked);
  try {
    const pending = handleHubUsage(new Request("http://127.0.0.1/v1/usage", { headers: { "x-opencodex-api-key": KEYS[0]! } }), current, current);
    expect(scan).toHaveBeenCalledTimes(1);
    if (change === "revoked") current.apiKeys = current.apiKeys.slice(1);
    else Object.assign(current.apiKeys[0]!, { allowedProviders: ["restricted"] });
    release(aggregate);
    expect((await pending).status).toBe(change === "revoked" ? 401 : 403);
  } finally { scan.mockRestore(); }
});

test("padded authenticated IDs cannot be normalized into another key's filter", async () => {
  const current = config();
  current.apiKeys[0]!.id = " client-1 ";
  const response = await settledUsageResponse(() => handleHubUsage(new Request("http://127.0.0.1/v1/usage", { headers: { "x-opencodex-api-key": KEYS[0]! } }), current, current));
  expect(response.status).toBe(403);
});

test("a standalone gateway accepts the same bearer key as inference without a loopback bypass", async () => {
  const current = { ...config(), runtimeRole: "standalone" as const };
  const response = await settledUsageResponse(() => handleHubUsage(new Request("http://127.0.0.1/v1/usage?range=all", {
    headers: { authorization: `Bearer ${KEYS[0]}` },
  }), current, current));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ scope: "client", summary: { requests: 1, totalTokens: 3 } });
  const conflict = await settledUsageResponse(() => handleHubUsage(new Request("http://127.0.0.1/v1/usage", {
    headers: { "x-opencodex-api-key": "invalid", authorization: `Bearer ${KEYS[0]}` },
  }), current, current));
  expect(conflict.status).toBe(401);
});

test("capacity reads expose only explicitly scoped provider windows without account identities or upstream calls", async () => {
  ensureQuotaPoolIdentity();
  const now = Date.now();
  const current = config();
  current.providers = {
    permitted: { adapter: "openai-chat", baseUrl: "https://permitted.example/v1" },
    private: { adapter: "openai-chat", baseUrl: "https://private.example/v1" },
  };
  Object.assign(current.apiKeys[0]!, { allowedProviders: ["permitted"], allowedModels: ["model-a"] });
  setProviderQuotaReportCache({ key: "fixture", ts: now, response: { generatedAt: now, reports: [
    { provider: "permitted", label: "Permitted", source: "fixture", updatedAt: now,
      quota: { weeklyPercent: 37, weeklyResetAt: now + 60_000, updatedAt: now,
        customWindows: [{ label: "ungranted-family", percent: 99, scope: "model", resetAt: now + 60_000 }] } },
    { provider: "private", label: "Private", source: "fixture", updatedAt: now,
      quota: { weeklyPercent: 91, weeklyResetAt: now + 60_000, updatedAt: now } },
  ] } });
  const network = spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("capacity must be passive"); });
  try {
    const response = await settledUsageResponse(() => handleHubUsage(new Request("http://127.0.0.1/v1/usage?include=capacity", {
      headers: { authorization: `Bearer ${KEYS[0]}` },
    }), current, current));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.capacity.providers.map((row: { provider: string }) => row.provider)).toEqual(["permitted"]);
    expect(body.capacity.providers[0].windows[0]).toMatchObject({ usedPercent: 37, kind: "weekly" });
    expect(body.capacity.providers[0].windows).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain("private");
    expect(JSON.stringify(body)).not.toContain("accountRef");
    expect(JSON.stringify(body)).not.toContain("homeId");
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

test("a model-only scope cannot reveal unrelated provider capacity", async () => {
  const current = config();
  Object.assign(current.apiKeys[0]!, { allowedModels: ["model-a"] });
  const response = await settledUsageResponse(() => handleHubUsage(new Request("http://127.0.0.1/v1/usage?include=capacity", {
    headers: { authorization: `Bearer ${KEYS[0]}` },
  }), current, current));
  expect(response.status).toBe(200);
  expect((await response.json()).capacity).toEqual({ available: false, reason: "provider_scope_required" });
});

test("a provider-qualified model scope without allowedProviders still cannot read capacity", async () => {
  const current = config();
  Object.assign(current.apiKeys[0]!, { allowedModels: ["alpha-host/large"] });
  const response = await settledUsageResponse(() => handleHubUsage(new Request("http://127.0.0.1/v1/usage?include=capacity", {
    headers: { authorization: `Bearer ${KEYS[0]}` },
  }), current, current));
  expect(response.status).toBe(200);
  expect((await response.json()).capacity).toEqual({ available: false, reason: "provider_scope_required" });
});
