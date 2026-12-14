/**
 * Resilience, OAuth pool rotation, LRU session affinity, 429/401/403 plan-refusal cooldowns,
 * monthly 402 parks, bounded upload limits, credential scrubbing, and metrics on /muse.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { saveConfig } from "../../src/config";
import * as destinationPolicy from "../../src/lib/destination-policy";
import { bindNativeHarnessConfig, MUSE_PROVIDER_ID } from "../../src/lib/native-harness";
import { getAccountSet, saveCredential, setAccountPaused } from "../../src/oauth/store";
import { clearKeyCooldowns } from "../../src/providers/api-key-cooldowns";
import { clearAccountQuotaCache, setCachedProviderAccountQuotaForTests } from "../../src/providers/quota";
import {
  chooseMuseAccount,
  flushMuseAccountCooldownWritesForTests,
  isMuseBudgetExhausted402,
  nextMonthUtcTimestamp,
  parkMuseAccountUntilNextMonthUtc,
  recordMuse429Cooldown,
  recordMuseAuthFailureCooldown,
  rememberMuseAffinity,
  resetMusePassthroughKeyStateForTests,
} from "../../src/server/muse-passthrough-keys";
import {
  setMuseMaxConcurrentUploadsForTests,
  setMuseUploadDeadlineMsForTests,
} from "../../src/server/muse-passthrough";
import { clearRequestLogsForTests, getRequestLogEntries } from "../../src/server/request-log";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { captureConsoleEachTest, unexpectedLines } from "../helpers/captured-console";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { managementFetch } from "../helpers/management-auth";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const consoleLogs = captureConsoleEachTest(["log", "info", "warn", "error"]);
afterEach(() => {
  expect(consoleLogs.lines("log")).toEqual([]);
  expect(unexpectedLines(consoleLogs.lines("info"), [
    /^\[opencodex\] level=info event=prompt_cache\.outcome /,
    /^\[openai-provider-migration\] Preserved rollback snapshot at /,
  ])).toEqual([]);
  expect(unexpectedLines(consoleLogs.lines("warn"), [
    /^\[muse-passthrough\] upstream failure \{/,
    /^\[local-control\] socket path is too long; ocx link status will use the TCP listener$/,
    /^\[opencodex\] level=warn upstream failure request=\S+ caller=\S+ route=\/muse /,
  ])).toEqual([]);
  expect(consoleLogs.lines("error")).toEqual([]);
});

const hubKey = `ocx_data_${"q".repeat(40)}`;
const museUa = "muse-build/1.4.28 (non-interactive; macos-aarch64; build abc)";
const planRefusalBody = JSON.stringify({
  error: {
    type: "permission_error",
    code: "subscription_required",
    message: "This API key is billed to a Muse Code subscription. Muse Code subscriptions cover requests from the Muse Code client only. Use it in Muse Code, or use a pay-as-you-go API key for other clients.",
  },
});

describe("muse pass-through OAuth account pool resilience", () => {
  let home: string;
  let savedHome: string | undefined;
  let savedCodexHome: string | undefined;
  let savedFetch: typeof fetch;
  let release: (() => void) | undefined;
  let proxy: ReturnType<typeof import("../../src/server").startServer> | undefined;
  let upstream: ReturnType<typeof Bun.serve> | undefined;

  beforeEach(() => {
    savedHome = process.env.OPENCODEX_HOME;
    savedCodexHome = process.env.CODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-muse-resilience-"));
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = join(home, "codex");
    mkdirSync(process.env.CODEX_HOME, { recursive: true });
    release = acquireOwnedSpendHome();
    clearAccountQuotaCache();
    resetMusePassthroughKeyStateForTests();
    clearRequestLogsForTests();
    savedFetch = globalThis.fetch;
  });

  afterEach(async () => {
    try {
      await proxy?.stop(true);
      proxy = undefined;
      await upstream?.stop(true);
      upstream = undefined;
      await drainAndRemoveFixtureRoots({ roots: [], restoreEnvironment() {} });
    } finally {
      setMuseUploadDeadlineMsForTests(undefined);
      setMuseMaxConcurrentUploadsForTests(undefined);
      globalThis.fetch = savedFetch;
      bindNativeHarnessConfig(null);
      clearAccountQuotaCache();
      resetMusePassthroughKeyStateForTests();
      clearRequestLogsForTests();
      release?.();
      release = undefined;
      if (savedHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = savedHome;
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
      removeTreeWithRetry(home);
    }
  });

  async function enrollAccounts(count: number): Promise<Array<{ id: string; token: string }>> {
    const out: Array<{ id: string; token: string }> = [];
    for (let i = 1; i <= count; i++) {
      const token = `LLM|${String(i).repeat(8)}|syntheticAccountSecret${i}`;
      await saveCredential(MUSE_PROVIDER_ID, {
        access: token,
        refresh: token,
        expires: Number.MAX_SAFE_INTEGER,
        email: `acct${i}@example.test`,
        source: "manual",
      });
    }
    const set = getAccountSet(MUSE_PROVIDER_ID)!;
    for (const account of set.accounts) {
      out.push({ id: account.id, token: account.credential.access });
    }
    return out;
  }

  function makeConfig(baseUrl: string, extras: Partial<OcxConfig> = {}): OcxConfig {
    return {
      port: 0,
      hostname: "0.0.0.0",
      defaultProvider: MUSE_PROVIDER_ID,
      nativeHarnessOnly: true,
      apiKeys: [{ id: "muse", name: "muse", key: hubKey, createdAt: "2026-01-01T00:00:00.000Z" }],
      providers: {
        [MUSE_PROVIDER_ID]: {
          adapter: "openai-responses",
          authMode: "oauth",
          baseUrl,
          allowPrivateNetwork: true,
        },
      },
      clientIntegrations: { codex: false },
      webSearchSidecar: { enabled: false },
      ...extras,
    } as unknown as OcxConfig;
  }

  test("session affinity preserves pinned account in LRU order and ranks unpinned sessions by passive headroom", async () => {
    const accounts = await enrollAccounts(2);
    const providerCfg: OcxProviderConfig = { adapter: "openai-responses", authMode: "oauth", baseUrl: "https://api.meta.ai/v1" };
    const acct1 = accounts[0]!;
    const acct2 = accounts[1]!;

    const now = 1_700_000_000_000;
    rememberMuseAffinity("x-tbh-root-session-id:sess-A", acct2.id, now);
    const pinnedPick = chooseMuseAccount(providerCfg, "x-tbh-root-session-id:sess-A", undefined, now + 100);
    expect(pinnedPick.kind).toBe("account");
    if (pinnedPick.kind === "account") expect(pinnedPick.account.id).toBe(acct2.id);

    // Passive quota evidence routes unpinned sessions to the account with more remaining headroom.
    setCachedProviderAccountQuotaForTests(MUSE_PROVIDER_ID, acct1.id, { fiveHourPercent: 85, updatedAt: Date.now() });
    setCachedProviderAccountQuotaForTests(MUSE_PROVIDER_ID, acct2.id, { fiveHourPercent: 10, updatedAt: Date.now() });
    const unpinnedPick = chooseMuseAccount(providerCfg, null, undefined, Date.now());
    expect(unpinnedPick.kind).toBe("account");
    if (unpinnedPick.kind === "account") expect(unpinnedPick.account.id).toBe(acct2.id);

    // Pausing all accounts returns clean pool-unavailable refusal.
    await setAccountPaused(MUSE_PROVIDER_ID, acct1.id, true);
    await setAccountPaused(MUSE_PROVIDER_ID, acct2.id, true);
    expect(chooseMuseAccount(providerCfg, null, undefined, Date.now()).kind).toBe("pool-unavailable");
  });

  test("429 cooldowns, re-login auth cooldown retirement, and monthly 402 parks survive restarts and clear via clearKeyCooldowns", async () => {
    const accounts = await enrollAccounts(2);
    const providerCfg: OcxProviderConfig = { adapter: "openai-responses", authMode: "oauth", baseUrl: "https://api.meta.ai/v1" };
    const [acct1, acct2] = accounts;

    // 429 cooldown with Retry-After moves traffic to sibling, and returns 429 pool-exhausted when all cooled.
    const t0 = 1_700_000_000_000;
    recordMuse429Cooldown(acct1!.id, new Headers({ "retry-after": "30" }), t0);
    recordMuse429Cooldown(acct2!.id, new Headers({ "retry-after": "15" }), t0);
    const exhausted = chooseMuseAccount(providerCfg, null, undefined, t0 + 1_000);
    expect(exhausted).toEqual({ kind: "pool-exhausted", retryAfterSeconds: 14 });

    // Re-logging in with a fresh credential immediately retires an auth-failure cooldown for that account.
    clearKeyCooldowns(MUSE_PROVIDER_ID);
    recordMuseAuthFailureCooldown(acct1!.id, acct1!.token, t0);
    expect(chooseMuseAccount(providerCfg, null, new Set([acct2!.id]), t0 + 1_000).kind).toBe("pool-exhausted");
    await saveCredential(MUSE_PROVIDER_ID, {
      access: `LLM|${"1".repeat(8)}|freshReloggedToken`,
      refresh: `LLM|${"1".repeat(8)}|freshReloggedToken`,
      expires: Number.MAX_SAFE_INTEGER,
      email: "acct1@example.test",
      source: "manual",
    });
    const afterRelogin = chooseMuseAccount(providerCfg, null, new Set([acct2!.id]), t0 + 1_000);
    expect(afterRelogin.kind).toBe("account");

    // Monthly 402 parking persists to disk and restores across a process reset.
    expect(isMuseBudgetExhausted402(402, new TextEncoder().encode(JSON.stringify({ error: { code: "subscription_quota_exhausted" } })))).toBe(true);
    expect(isMuseBudgetExhausted402(402, new TextEncoder().encode(JSON.stringify({ error: { code: "other" } })))).toBe(false);
    const parkedUntil = parkMuseAccountUntilNextMonthUtc(acct1!.id, t0);
    expect(parkedUntil).toBe(nextMonthUtcTimestamp(t0));
    await flushMuseAccountCooldownWritesForTests();
    const parkPath = join(home, "muse-account-cooldowns.json");
    expect(existsSync(parkPath)).toBe(true);
    expect(JSON.parse(readFileSync(parkPath, "utf8")).parks[acct1!.id]).toBe(parkedUntil);

    resetMusePassthroughKeyStateForTests();
    const afterRestart = chooseMuseAccount(providerCfg, null, new Set([acct2!.id]), t0 + 1_000);
    expect(afterRestart.kind).toBe("pool-exhausted");

    clearKeyCooldowns(MUSE_PROVIDER_ID);
    await flushMuseAccountCooldownWritesForTests();
    expect(chooseMuseAccount(providerCfg, null, new Set([acct2!.id]), t0 + 1_000).kind).toBe("account");
  });

  test("retries pre-output on 429 and 403 plan-refusal, preserves non-plan 403, scrubs leaked secrets, and emits pool metrics", async () => {
    const accounts = await enrollAccounts(2);
    const seenTokens: string[] = [];
    let mode: "plan-refusal-then-ok" | "non-plan-403" | "leak-429" = "plan-refusal-then-ok";

    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const auth = req.headers.get("authorization") ?? "";
        seenTokens.push(auth);
        if (mode === "plan-refusal-then-ok" && seenTokens.length === 1) {
          return new Response(planRefusalBody, { status: 403, headers: { "content-type": "application/json" } });
        }
        if (mode === "non-plan-403") {
          return new Response(JSON.stringify({ error: { type: "permission_error", code: "content_policy", message: "blocked prompt" } }), {
            status: 403,
            headers: { "content-type": "application/json" },
          });
        }
        if (mode === "leak-429") {
          const gzipped = gzipSync(JSON.stringify({ error: `rate limited for Bearer ${accounts[0]!.token}` }));
          return new Response(gzipped, {
            status: 429,
            headers: { "content-type": "application/json", "content-encoding": "gzip", "retry-after": "20" },
          });
        }
        return Response.json({
          id: "resp_ok",
          usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
        });
      },
    });

    const savedAdminToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    const adminToken = `ocx_admin_${"m".repeat(43)}`;
    process.env.OPENCODEX_ADMIN_AUTH_TOKEN = adminToken;
    try {
      const config = makeConfig(upstream.url.origin, { metricsExport: { enabled: true } });
      saveConfig(config);
      const { startServer } = await import("../../src/server");
      proxy = startServer(0);

      // 1. 403 plan-refusal cools first account and retries cleanly onto second sibling.
      const resp = await fetch(`http://127.0.0.1:${proxy.port}/muse/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${hubKey}`,
          "content-type": "application/json",
          "user-agent": museUa,
          "x-tbh-root-session-id": "failover-sess",
        },
        body: JSON.stringify({ model: "muse-spark-1.3", input: "hi" }),
      });
      expect(resp.status).toBe(200);
      await resp.text();
      expect(seenTokens).toHaveLength(2);
      expect(seenTokens[0]).not.toBe(seenTokens[1]);

      // 2. Non-plan 403 (e.g., content moderation) does NOT fail over to sibling account.
      clearKeyCooldowns(MUSE_PROVIDER_ID);
      seenTokens.length = 0;
      mode = "non-plan-403";
      const mod403 = await fetch(`http://127.0.0.1:${proxy.port}/muse/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${hubKey}`,
          "content-type": "application/json",
          "user-agent": museUa,
        },
        body: JSON.stringify({ model: "muse-spark-1.3", input: "hi" }),
      });
      expect(mod403.status).toBe(403);
      expect(seenTokens).toHaveLength(1);
      expect(await mod403.text()).toContain("blocked prompt");

      // 3. Compressed 429 leaking upstream bearer scrubs the credential before returning to client and counts pool cooldowns in /api/metrics.
      mode = "leak-429";
      const err429 = await fetch(`http://127.0.0.1:${proxy.port}/muse/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${hubKey}`,
          "content-type": "application/json",
          "user-agent": museUa,
        },
        body: JSON.stringify({ model: "muse-spark-1.3", input: "hi" }),
      });
      expect(err429.status).toBe(429);
      const errBody = await err429.text();
      for (const acct of accounts) expect(errBody).not.toContain(acct.token);

      const metricsResp = await fetch(new URL("/api/metrics", proxy.url), {
        headers: { "x-opencodex-api-key": adminToken },
      });
      expect(metricsResp.status).toBe(200);
      const metricsText = await metricsResp.text();
      expect(metricsText).toContain('opencodex_logical_requests_total{protocol="muse",result="completed"} 1');
      expect(metricsText).toContain('opencodex_pool_accounts{pool="muse",state="cooling"}');

      const logs = getRequestLogEntries().filter(entry => entry.provider === MUSE_PROVIDER_ID);
      expect(logs.some(entry => entry.status === 200)).toBe(true);
      expect(logs.some(entry => entry.status === 429)).toBe(true);
    } finally {
      if (savedAdminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
      else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = savedAdminToken;
    }
  });

  test("enforces upload deadline, concurrent upload limit, and pre-header upstream transport recovery", async () => {
    await enrollAccounts(2);

    // Pre-header dead upstream socket recovers onto healthy second attempt or returns clean 503.
    const deadSocket = createNetServer();
    await new Promise<void>(resolve => deadSocket.listen(0, "127.0.0.1", resolve));
    const deadPort = (deadSocket.address() as { port: number }).port;
    await new Promise<void>(resolve => deadSocket.close(() => resolve()));

    const config = makeConfig(`http://127.0.0.1:${deadPort}`);
    saveConfig(config);
    const { startServer } = await import("../../src/server");
    proxy = startServer(0);

    const unreachable = await fetch(`http://127.0.0.1:${proxy.port}/muse/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${hubKey}`, "content-type": "application/json", "user-agent": museUa },
      body: JSON.stringify({ model: "muse-spark-1.3", input: "hi" }),
    });
    expect(unreachable.status).toBe(503);

    // Stalled upload hits bounded upload deadline cleanly (HTTP 408).
    setMuseUploadDeadlineMsForTests(80);
    const upload408 = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1",
        port: proxy!.port,
        path: "/muse/v1/responses",
        method: "POST",
        headers: {
          authorization: `Bearer ${hubKey}`,
          "content-type": "application/json",
          "user-agent": museUa,
          "transfer-encoding": "chunked",
        },
      }, res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.write('{"model":"muse-spark-1.3",');
    });
    expect(upload408.status).toBe(408);

    // Concurrent upload capacity guard refuses excess concurrent uploads cleanly (HTTP 503).
    setMuseUploadDeadlineMsForTests(undefined);
    setMuseMaxConcurrentUploadsForTests(1);
    let releaseFirstUpload!: () => void;
    const firstUpload = new Promise<{ status: number }>((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1",
        port: proxy!.port,
        path: "/muse/v1/responses",
        method: "POST",
        headers: {
          authorization: `Bearer ${hubKey}`,
          "content-type": "application/json",
          "user-agent": museUa,
          "transfer-encoding": "chunked",
        },
      }, res => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
      });
      req.on("error", reject);
      req.write('{"model":"muse-spark-1.3"');
      releaseFirstUpload = () => req.end('}');
    });

    await new Promise(resolve => setTimeout(resolve, 40));
    const concurrentSecond = await fetch(`http://127.0.0.1:${proxy.port}/muse/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${hubKey}`, "content-type": "application/json", "user-agent": museUa },
      body: JSON.stringify({ model: "muse-spark-1.3", input: "hi" }),
    });
    expect(concurrentSecond.status).toBe(503);
    releaseFirstUpload();
    await firstUpload;
  });

  test("returns 502 without sibling retry when egress policy blocks DNS refresh", async () => {
    await enrollAccounts(2);
    const deadSocket = createNetServer();
    await new Promise<void>(resolve => deadSocket.listen(0, "127.0.0.1", resolve));
    const deadPort = (deadSocket.address() as { port: number }).port;
    await new Promise<void>(resolve => deadSocket.close(() => resolve()));

    saveConfig(makeConfig(`http://localhost:${deadPort}`));
    proxy = (await import("../../src/server")).startServer(0);
    let resolveCalls = 0;
    const dnsSpy = spyOn(destinationPolicy, "resolvePublicAddresses").mockImplementation((async () => {
      resolveCalls += 1;
      if (resolveCalls === 1) {
        return { url: new URL(`http://localhost:${deadPort}/v1/responses`), addresses: [{ address: "127.0.0.1", family: 4 }] };
      }
      throw new Error("blocked by test egress policy");
    }) as typeof destinationPolicy.resolvePublicAddresses);
    try {
      const egressBlocked = await fetch(`http://127.0.0.1:${proxy.port}/muse/v1/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${hubKey}`, "content-type": "application/json", "user-agent": museUa },
        body: JSON.stringify({ model: "muse-spark-1.3", input: "hi" }),
      });
      expect(egressBlocked.status).toBe(502);
      expect(await egressBlocked.text()).toContain("Meta Muse upstream destination blocked by policy");
      expect(resolveCalls).toBe(2);
    } finally {
      dnsSpy.mockRestore();
    }
  });
});
