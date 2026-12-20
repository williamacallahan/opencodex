import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestLogRing } from "../../src/server/request-log-ring";
import {
  clearAnthropicAccountPoolState,
  commitAnthropicSelectionRouting,
  getAnthropicInFlightCount,
  pickAlternateAnthropicAccount,
  resolveAnthropicAccountForSession,
  trackAnthropicInFlight,
} from "../../src/oauth/anthropic-routing";
import {
  getValidAccessTokenForAccount,
  MAX_OAUTH_TOKEN_REFRESH_FLIGHTS_PER_PROVIDER,
  OAuthTokenRefreshBusyError,
  OAUTH_PROVIDERS,
  seedOAuthTokenRefreshFlightsForTests,
} from "../../src/oauth";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import { setCachedProviderAccountQuotaForTests } from "../../src/providers/quota";
import { withCredentialPublicationFence } from "../../src/local-credentials/publication-fence";
import {
  bindTurnTerminationScope,
  hasRecordedTrailingDeliveredFinalAnswer,
  rememberDeliveredFinalAnswer,
} from "../../src/responses/turn-termination";
import type { OcxConfig, OcxParsedRequest } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalEnv = {
  home: process.env.HOME,
  ocx: process.env.OPENCODEX_HOME,
  claude: process.env.CLAUDE_CONFIG_DIR,
  fetch: globalThis.fetch,
  kimiRefresh: OAUTH_PROVIDERS.kimi!.refresh,
};

const tempDirs: string[] = [];

function createTempHome(prefix: string): string {
  const home = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(home);
  process.env.HOME = home;
  process.env.OPENCODEX_HOME = join(home, "ocx");
  process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
  mkdirSync(process.env.OPENCODEX_HOME, { recursive: true });
  mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json"), "{}");
  return home;
}

afterEach(() => {
  clearAnthropicAccountPoolState();
  OAUTH_PROVIDERS.kimi!.refresh = originalEnv.kimiRefresh;
  globalThis.fetch = originalEnv.fetch;
  for (const [key, value] of [
    ["HOME", originalEnv.home],
    ["OPENCODEX_HOME", originalEnv.ocx],
    ["CLAUDE_CONFIG_DIR", originalEnv.claude],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  while (tempDirs.length > 0) removeTreeWithRetry(tempDirs.pop()!);
});

describe("Wave 4 Anthropic in-flight fairness", () => {
  test("breaks ties within the 5% usage band by in-flight count and respects >5% usage gap", async () => {
    createTempHome("wave4-anth-fair-");
    const config: OcxConfig = {
      defaultProvider: "anthropic",
      providers: {
        anthropic: {
          adapter: "anthropic",
          authMode: "oauth",
          baseUrl: "https://api.anthropic.com",
          models: ["claude-sonnet-4-6"],
        },
      },
      anthropicAccountPool: {
        enabled: true,
        strategy: "quota",
        quotaWindow: "five-hour",
      },
    };
    await saveCredential("anthropic", {
      access: "token-a",
      refresh: "refresh-a",
      expires: Date.now() + 3_600_000,
      accountId: "acct-a",
    });
    await saveCredential("anthropic", {
      access: "token-b",
      refresh: "refresh-b",
      expires: Date.now() + 3_600_000,
      accountId: "acct-b",
    });
    clearAnthropicAccountPoolState();
    const consumeManual = () => {
      const current = getAccountSet("anthropic")!;
      const rev = current.selectionRevision;
      const active = current.activeAccountId;
      resolveAnthropicAccountForSession("sess-init", config, Date.now());
      commitAnthropicSelectionRouting(active, { accountId: active, revision: rev }, { accountId: active, revision: rev }, {
        config, reason: "manual", intent: "place", sessionKey: "sess-init",
      });
    };
    consumeManual();
    const set = getAccountSet("anthropic")!;
    const [firstId, secondId] = set.accounts.map(a => a.id) as [string, string];
    setCachedProviderAccountQuotaForTests("anthropic", firstId, {
      fiveHourPercent: 20,
      weeklyPercent: 20,
      updatedAt: Date.now(),
    });
    setCachedProviderAccountQuotaForTests("anthropic", secondId, {
      fiveHourPercent: 23,
      weeklyPercent: 23,
      updatedAt: Date.now(),
    });

    const pickOpts = { estimatedPromptBytes: 500_000 };
    // Zero in-flight preserves deterministic lowest-usage selection.
    expect(resolveAnthropicAccountForSession(null, config, Date.now(), null, undefined, pickOpts).accountId).toBe(firstId);

    // Within 5% band, active in-flight load steers the next pick to the sibling.
    const releaseFirst = trackAnthropicInFlight(firstId);
    expect(getAnthropicInFlightCount(firstId)).toBe(1);
    expect(resolveAnthropicAccountForSession(null, config, Date.now(), null, undefined, pickOpts).accountId).toBe(secondId);

    // Idempotent release returns count to 0 cleanly.
    releaseFirst();
    releaseFirst();
    expect(getAnthropicInFlightCount(firstId)).toBe(0);
    expect(resolveAnthropicAccountForSession(null, config, Date.now(), null, undefined, pickOpts).accountId).toBe(firstId);

    // Outside the 5% usage band, the lower-usage seat still wins even when busy.
    setCachedProviderAccountQuotaForTests("anthropic", secondId, {
      fiveHourPercent: 30,
      weeklyPercent: 30,
      updatedAt: Date.now(),
    });
    const releaseBusy = trackAnthropicInFlight(firstId);
    try {
      expect(resolveAnthropicAccountForSession(null, config, Date.now(), null, undefined, pickOpts).accountId).toBe(firstId);
      // Alternate explicitly excludes firstId so secondId is still returned when needed.
      expect(pickAlternateAnthropicAccount(config, firstId, Date.now(), null)).toBe(secondId);
    } finally {
      releaseBusy();
    }

    // 3-account transitivity: anchor is strictly minimum score and band never chains past anchor + 5.
    await saveCredential("anthropic", {
      access: "token-c",
      refresh: "refresh-c",
      expires: Date.now() + 3_600_000,
      accountId: "acct-c",
    });
    clearAnthropicAccountPoolState();
    consumeManual();
    const thirdId = getAccountSet("anthropic")!.accounts.map(a => a.id).find(id => id !== firstId && id !== secondId)!;
    setCachedProviderAccountQuotaForTests("anthropic", firstId, { fiveHourPercent: 20, weeklyPercent: 20, updatedAt: Date.now() });
    setCachedProviderAccountQuotaForTests("anthropic", secondId, { fiveHourPercent: 24, weeklyPercent: 24, updatedAt: Date.now() });
    setCachedProviderAccountQuotaForTests("anthropic", thirdId, { fiveHourPercent: 28, weeklyPercent: 28, updatedAt: Date.now() });
    const r1 = trackAnthropicInFlight(firstId);
    try {
      expect(resolveAnthropicAccountForSession(null, config, Date.now(), null, undefined, pickOpts).accountId).toBe(secondId);
      const r2 = trackAnthropicInFlight(secondId);
      try {
        // Third account (28%) is > anchor (20%) + 5%, so it must NOT be selected via chaining through secondId (24%).
        expect(resolveAnthropicAccountForSession(null, config, Date.now(), null, undefined, pickOpts).accountId).toBe(firstId);
      } finally {
        r2();
      }
    } finally {
      r1();
    }
  });
});

describe("Wave 4 per-provider OAuth refresh flight cap", () => {
  test("one stalled provider caps at MAX_OAUTH_TOKEN_REFRESH_FLIGHTS_PER_PROVIDER without starving another provider", async () => {
    createTempHome("wave4-oauth-part-");
    await saveCredential("kimi", {
      access: "old-kimi",
      refresh: "rt-kimi",
      expires: 1,
      accountId: "kimi-owner",
    });
    const kimiAccountId = getAccountSet("kimi")!.activeAccountId;
    await saveCredential("anthropic", {
      access: "old-anth",
      refresh: "rt-anth",
      expires: 1,
      accountId: "anth-owner",
    });
    const anthAccountId = getAccountSet("anthropic")!.activeAccountId;

    const kimiFlights = seedOAuthTokenRefreshFlightsForTests(
      Array.from({ length: MAX_OAUTH_TOKEN_REFRESH_FLIGHTS_PER_PROVIDER }, (_, i) => ({
        key: `kimi\u0000synthetic-${i}`,
      })),
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      if (String(input) === "https://api.anthropic.com/api/oauth/profile") {
        return Response.json({ account: { uuid: "synthetic-anth-uuid" } });
      }
      return Response.json({ access_token: "fresh-anth", refresh_token: "rt-anth-next", expires_in: 3600 });
    }) as typeof fetch;
    OAUTH_PROVIDERS.kimi!.refresh = async () => ({
      access: "fresh-kimi",
      refresh: "rt-kimi-next",
      expires: Date.now() + 3_600_000,
    });
    try {
      await expect(getValidAccessTokenForAccount("kimi", kimiAccountId)).rejects.toBeInstanceOf(
        OAuthTokenRefreshBusyError,
      );
      await expect(getValidAccessTokenForAccount("anthropic", anthAccountId)).resolves.toBe("fresh-anth");
    } finally {
      globalThis.fetch = originalFetch;
      for (const promise of kimiFlights.promises) promise.catch(() => {});
      kimiFlights.cleanup();
    }
  });
});

describe("Wave 4 RequestLogRing", () => {
  test("maintains FIFO order, O(1) compaction, lazy array caching, filterInPlace, and clear", () => {
    const ring = new RequestLogRing<{ id: number }, { end?: number }>();
    expect(ring.length).toBe(0);
    expect(ring.oldest()).toBeUndefined();

    for (let i = 0; i < 1200; i += 1) {
      ring.push({ id: i }, { end: i + 1 });
      if (ring.length > 200) {
        const dropped = ring.shift();
        expect(dropped?.id).toBe(i - 200);
      }
    }
    expect(ring.length).toBe(200);
    expect(ring.oldest()?.id).toBe(1000);
    const snap1 = ring.toArray();
    const snap2 = ring.toArray();
    expect(snap1).toBe(snap2);
    expect(snap1[0]?.id).toBe(1000);
    expect(snap1[199]?.id).toBe(1199);

    ring.filterInPlace((_entry, pos) => (pos.end ?? 0) > 1100);
    const afterFilter = ring.toArray();
    expect(afterFilter).not.toBe(snap1);
    expect(afterFilter).toHaveLength(100);
    expect(afterFilter[0]?.id).toBe(1100);
    expect(afterFilter[99]?.id).toBe(1199);

    ring.clear();
    expect(ring.length).toBe(0);
    expect(ring.oldest()).toBeUndefined();
    expect(ring.toArray()).toEqual([]);
  });
});

describe("Wave 4 publication-fence init cache & turn-termination early break", () => {
  test("publication-fence succeeds across repeated acquires and re-initializes mode and table after deletion", () => {
    const home = createTempHome("wave4-fence-");
    const ocxHome = process.env.OPENCODEX_HOME!;
    const fencePath = join(ocxHome, "local-credential-publication.sqlite");
    expect(withCredentialPublicationFence(ocxHome, () => "first")).toBe("first");
    expect(withCredentialPublicationFence(ocxHome, () => "second")).toBe("second");
    unlinkSync(fencePath);
    expect(withCredentialPublicationFence(ocxHome, () => "recreated")).toBe("recreated");
    if (process.platform !== "win32") {
      expect(statSync(fencePath).mode & 0o777).toBe(0o600);
    }
    const db = new Database(fencePath, { readonly: true });
    try {
      const row = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='fence'").get();
      expect(row).toEqual({ name: "fence" });
    } finally {
      db.close();
    }
    expect(home.length).toBeGreaterThan(0);
  });

  test("turn-termination prunes expired head entries and retains unexpired entries", () => {
    const baseTime = 1_700_000_000_000;
    const clock = spyOn(Date, "now");
    try {
      const makeParsed = (scope: string): OcxParsedRequest => {
        const req = { model: "m", messages: [], tools: [] } as unknown as OcxParsedRequest;
        bindTurnTerminationScope(req, scope);
        return req;
      };
      const oldScope = "a".repeat(32);
      const freshScope = "b".repeat(32);
      const oldReq = makeParsed(oldScope);
      const freshReq = makeParsed(freshScope);
      const response = (text: string) => ({
        output: [{ type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text }] }],
      });
      clock.mockReturnValue(baseTime);
      rememberDeliveredFinalAnswer(oldReq, response("old answer"));
      clock.mockReturnValue(baseTime + 30 * 60 * 1_000);
      rememberDeliveredFinalAnswer(freshReq, response("fresh answer"));

      clock.mockReturnValue(baseTime + 61 * 60 * 1_000);
      expect(
        hasRecordedTrailingDeliveredFinalAnswer(oldReq, [{ role: "assistant", content: [{ type: "text", text: "old answer" }] }]),
      ).toBe(false);
      expect(
        hasRecordedTrailingDeliveredFinalAnswer(freshReq, [{ role: "assistant", content: [{ type: "text", text: "fresh answer" }] }]),
      ).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });
});
