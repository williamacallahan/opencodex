/**
 * Producer side of GOAT's `ocx.quota-pool/1` (`GET /api/quota-pool`): the assembled shape against
 * a local mirror of the contract, absent-not-zero, the window-kind mapping through the existing
 * Codex header parser, the pooled estimate computed from held account rows, and the opaque, stable
 * `accountRef`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OcxConfig } from "../../src/types";
import type { StoredAccountQuota } from "../../src/codex/quota-types";
import { codexQuotaWindows, mergeAntigravityPoolQuotaReports, providerQuotaWindows, readQuotaPool, stalePassiveAntigravityAccountRefs } from "../../src/quota-pool/assemble";
import { DISK_MAX_AGE_MS } from "../../src/providers/account-quota-disk";
import { PASSIVE_OBSERVATION_MAX_AGE_MS } from "../../src/providers/quota-wire";
import { bindNativeHarnessConfig } from "../../src/lib/native-harness";
import { antigravityLoginIdentity } from "../../src/providers/antigravity-quota-identity";
import { ARGON_POOL_MODEL_ID } from "../../src/providers/quota/antigravity";
import { pooledWindows, type PooledAccountInput } from "../../src/quota-pool/pooled";
import { accountHeadroom, pooledFamilyHeadroom } from "../../src/quota-pool/headroom";
import { antigravityDashboardReport, reportHeadroom } from "../../src/quota-pool/report-headroom";
import type { QuotaPool, QuotaPoolAccount } from "../../src/quota-pool/contract";
import { aggregateCodexPoolCapacity, codexCapacityWeight } from "../../src/providers/codex-capacity";
import {
  ensureQuotaPoolIdentity,
  quotaPoolAccountRef,
  quotaPoolIdentityPath,
  readQuotaPoolIdentity,
  resetQuotaPoolIdentityMemoForTests,
  setQuotaPoolIdentityHooksForTests,
} from "../../src/quota-pool/identity";
import { parseUpstreamQuotaHeaders } from "../../src/codex/quota";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import { clearAccountQuotaCache, recordPassiveAccountQuota, setCachedProviderAccountQuotaForTests } from "../../src/providers/quota";
import { claudeSignedInIdentity, recordClaudeSignedInIdentity } from "../../src/providers/claude-cli-usage-state";
import { setProviderQuotaReportCache } from "../../src/providers/quota/report-cache";
import { nullPaths, QuotaPoolSchema } from "../helpers/quota-pool-schema";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { COLD_SPAWN_WARMUP_HOOK_BUDGET_MS, warmModuleGraph } from "../helpers/cold-spawn-warmup";

const NOW = Date.parse("2026-10-21T12:00:00.000Z");
const HOUR = 3_600_000;
const ACCOUNT_EMAIL = "pool-person@example.test";
let home = "";
let priorHome: string | undefined;
let admissionPath = "";
let xaiIds: string[] = [];
const IDENTITY_RACE_SCRIPT = `const { ensureQuotaPoolIdentity } = await import(${JSON.stringify(join(import.meta.dir, "../../src/quota-pool/identity.ts"))});
await Bun.sleep(Math.max(0, Number(process.env.QP_START_AT) - Date.now()));
console.log(ensureQuotaPoolIdentity().homeId);`;
beforeAll(async () => {
  await warmModuleGraph({ graph: "quota-pool/identity-race", source: IDENTITY_RACE_SCRIPT });
}, COLD_SPAWN_WARMUP_HOOK_BUDGET_MS);

function config(): OcxConfig {
  return {
    port: 0, defaultProvider: "quiet",
    providers: {
      xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" },
      "claude-cli": { adapter: "claude-cli", baseUrl: "http://127.0.0.1:9" },
      openrouter: { adapter: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", apiKey: "fixture-openrouter-key" },
      quiet: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:9/v1" },
    },
  } as OcxConfig;
}

beforeEach(async () => {
  priorHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-quota-pool-"));
  process.env.OPENCODEX_HOME = home;
  resetQuotaPoolIdentityMemoForTests();
  for (const slot of ["a", "b"]) {
    await saveCredential("xai", {
      access: `synthetic-access-${slot}`, refresh: `synthetic-refresh-${slot}`, expires: Date.now() + HOUR,
      accountId: `xai-raw-account-${slot}`, email: ACCOUNT_EMAIL,
    } as never);
  }
  xaiIds = getAccountSet("xai")!.accounts.map(row => row.id);
  // Account a: a weekly reading only. Account b: nothing observed yet.
  setCachedProviderAccountQuotaForTests("xai", xaiIds[0]!, { weeklyPercent: 42, weeklyResetAt: NOW + 48 * HOUR, updatedAt: NOW - 60_000 });
  admissionPath = join(home, "claude-usage-admission.json");
  writeFileSync(admissionPath, JSON.stringify({
    identity: "c".repeat(64), checkedAt: NOW - 30_000,
    quota: {
      fiveHourPercent: 100, fiveHourResetAt: NOW + HOUR, weeklyPercent: 61, weeklyResetAt: NOW + 72 * HOUR, updatedAt: NOW - 30_000,
      customWindows: [{ label: "Opus", percent: 100, resetAt: NOW + 72 * HOUR, scope: "model" }],
    },
  }));
  recordClaudeSignedInIdentity("c".repeat(64));
  setProviderQuotaReportCache({ key: "fixture", ts: NOW, response: { generatedAt: NOW, reports: [{
    provider: "openrouter", label: "OpenRouter", source: "fixture", updatedAt: NOW - 120_000,
    quota: { creditsUsd: { used: 7.5, limit: 10, remaining: 2.5, percent: 75 }, updatedAt: NOW - 120_000 },
  }] } });
});

afterEach(() => {
  setQuotaPoolIdentityHooksForTests();
  setProviderQuotaReportCache(null);
  clearAccountQuotaCache("xai");
  recordClaudeSignedInIdentity(null);
  resetQuotaPoolIdentityMemoForTests();
  if (priorHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = priorHome;
  removeTreeWithRetry(home);
});

const read = () => readQuotaPool(config(), { now: () => NOW, claudeUsageStatePath: admissionPath });

describe("ocx.quota-pool/1 producer", () => {
  test("reports the identity as unavailable instead of minting one on the read path", async () => {
    expect(await read()).toEqual({ ok: false, error: "quota_pool_identity_unavailable" });
    expect(() => readFileSync(quotaPoolIdentityPath())).toThrow();
  });

  test("assembles the contract shape from held caches", async () => {
    const identity = ensureQuotaPoolIdentity();
    const result = await read();
    if (!result.ok) throw new Error(result.error);
    const pool = result.pool;
    expect(QuotaPoolSchema.parse(pool)).toEqual(pool);
    expect(nullPaths(pool)).toEqual([]);
    expect(pool.producer).toEqual({ version: expect.any(String), role: "standalone", homeId: identity.homeId });
    expect(identity.homeId).toMatch(/^home_[0-9a-f]{32}$/);

    // Shape snapshot with the opaque references and clocks normalized.
    const shape = JSON.parse(JSON.stringify(pool, (key, value) => key === "accountRef" ? "<ref>" : value));
    expect(shape).toEqual({
      schema: "ocx.quota-pool/1",
      producer: { version: expect.any(String), role: "standalone", homeId: identity.homeId },
      generatedAt: "2026-10-21T12:00:00.000Z",
      providers: [
        {
          provider: "claude-cli",
          accounts: [{
            provider: "claude-cli", accountRef: "<ref>", state: "exhausted",
            windows: [
              { id: "5h", kind: "burst_5h", label: "5-hour", usedPercent: 100, resetsAt: "2026-10-21T13:00:00.000Z",
                source: "measured", observedAt: "2026-10-21T11:59:30.000Z", exhausted: true },
              { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 61, resetsAt: "2026-10-24T12:00:00.000Z",
                source: "measured", observedAt: "2026-10-21T11:59:30.000Z", exhausted: false },
              { id: "family:opus", kind: "custom", label: "Opus", usedPercent: 100, scopeModel: "family:opus",
                resetsAt: "2026-10-24T12:00:00.000Z", source: "measured", observedAt: "2026-10-21T11:59:30.000Z", exhausted: true },
            ],
            // Its spent 5-hour window gates every model, so the Opus scope has nothing left either.
            remainingPercent: 0,
            familyRemainingPercent: { "family:opus": 0 },
          }],
          // The only account is blocked by its 5-hour window: the pool is unavailable until it
          // resets, while the weekly window itself still has room.
          pooled: {
            windows: [
              { id: "5h", kind: "burst_5h", label: "5-hour", usedPercent: 100, resetsAt: "2026-10-21T13:00:00.000Z",
                source: "estimated", observedAt: "2026-10-21T11:59:30.000Z", exhausted: true },
              { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 61, resetsAt: "2026-10-24T12:00:00.000Z",
                source: "estimated", observedAt: "2026-10-21T11:59:30.000Z", exhausted: false },
              { id: "family:opus", kind: "custom", label: "Opus", usedPercent: 100, scopeModel: "family:opus",
                resetsAt: "2026-10-24T12:00:00.000Z", source: "estimated", observedAt: "2026-10-21T11:59:30.000Z", exhausted: true },
              { id: "availability", kind: "custom", label: "Pool availability", resetsAt: "2026-10-21T13:00:00.000Z",
                source: "estimated", observedAt: "2026-10-21T11:59:30.000Z", exhausted: true },
            ],
            nextResetAt: "2026-10-21T13:00:00.000Z",
            familyRemainingPercent: { "family:opus": 0 },
          },
        },
        {
          provider: "openrouter",
          accounts: [],
          pooled: { windows: [{
            id: "credits:usd", kind: "credits", label: "USD credits", unit: "usd", used: 7.5, limit: 10, usedPercent: 75,
            source: "measured", observedAt: "2026-10-21T11:58:00.000Z", exhausted: false,
          }] },
        },
        {
          provider: "xai",
          accounts: [
            { provider: "xai", accountRef: "<ref>", label: expect.stringMatching(/^o[0-9a-f]{6}$/), displayLabel: "p***n@example.test",
              state: "available", remainingPercent: 58,
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 42, resetsAt: "2026-10-23T12:00:00.000Z",
                source: "measured", observedAt: "2026-10-21T11:59:00.000Z", exhausted: false }] },
            // Nothing observed: unknown with no windows, never a 0% bar.
            { provider: "xai", accountRef: "<ref>", label: expect.stringMatching(/^o[0-9a-f]{6}$/), displayLabel: "p***n@example.test",
              state: "unknown", windows: [] },
          ],
          // No provider report is held for xai: the pool comes from the account rows, and the
          // unobserved account is left out instead of averaged in as 0%.
          pooled: {
            windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 42, resetsAt: "2026-10-23T12:00:00.000Z",
              source: "estimated", observedAt: "2026-10-21T11:59:00.000Z", exhausted: false }],
            nextResetAt: "2026-10-23T12:00:00.000Z",
          },
        },
      ],
    });
  });

  test("a held report never stands in for the account rows of a tracked provider", async () => {
    ensureQuotaPoolIdentity();
    // A report claiming a newer, emptier pool than the rows it would have been computed from.
    setProviderQuotaReportCache({ key: "fixture", ts: NOW, response: { generatedAt: NOW, reports: [{
      provider: "xai", label: "xAI", source: "fixture", updatedAt: NOW,
      quota: { weeklyPercent: 3, weeklyResetAt: NOW + 48 * HOUR, updatedAt: NOW },
    }] } });
    const result = await read();
    if (!result.ok) throw new Error(result.error);
    const xai = result.pool.providers.find(provider => provider.provider === "xai")!;
    expect(xai.pooled.windows.map(window => [window.id, window.usedPercent, window.source, window.observedAt]))
      .toEqual([["weekly", 42, "estimated", "2026-10-21T11:59:00.000Z"]]);
  });

  test("a held codex-lb relay report never reaches the export", async () => {
    ensureQuotaPoolIdentity();
    // Display-only: codex-lb keeps serving on purchased credits, so a full window must not read
    // to placement as an exhausted provider.
    setProviderQuotaReportCache({ key: "fixture", ts: NOW, response: { generatedAt: NOW, reports: [{
      provider: "lb", label: "lb", source: "codex-lb:usage", updatedAt: NOW - 60_000,
      quota: { weeklyPercent: 100, weeklyResetAt: NOW + 48 * HOUR, codexCredits: { balance: "12.5" }, updatedAt: NOW - 60_000 },
    }] } });
    const relayed = config();
    relayed.providers.lb = { adapter: "openai-responses", baseUrl: "https://lb.example.test/backend-api/codex", apiKey: "fixture-lb-key" };
    const result = await readQuotaPool(relayed, { now: () => NOW, claudeUsageStatePath: admissionPath });
    if (!result.ok) throw new Error(result.error);
    expect(result.pool.providers.map(provider => provider.provider)).toEqual(["claude-cli", "xai"]);
  });

  test("a per-account provider configured with an API key keeps its key's report as the pool", async () => {
    ensureQuotaPoolIdentity();
    setProviderQuotaReportCache({ key: "fixture", ts: NOW, response: { generatedAt: NOW, reports: [{
      provider: "xai", label: "xAI", source: "fixture", updatedAt: NOW - 120_000,
      quota: { weeklyPercent: 3, weeklyResetAt: NOW + 48 * HOUR, updatedAt: NOW - 120_000 },
    }] } });
    const keyed = config();
    keyed.providers.xai = { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", apiKey: "fixture-xai-key" };
    const result = await readQuotaPool(keyed, { now: () => NOW, claudeUsageStatePath: admissionPath });
    if (!result.ok) throw new Error(result.error);
    const xai = result.pool.providers.find(provider => provider.provider === "xai")!;
    expect(xai.accounts).toHaveLength(2);
    expect(xai.pooled.windows.map(window => [window.id, window.usedPercent, window.source, window.observedAt]))
      .toEqual([["weekly", 3, "measured", "2026-10-21T11:58:00.000Z"]]);
  });

  test.each([["signed out", null], ["another account", "d".repeat(64)]] as const)(
    "the Claude CLI row is absent when the recorded sign-in is %s",
    async (_, signedIn) => {
      ensureQuotaPoolIdentity();
      recordClaudeSignedInIdentity(signedIn);
      const result = await read();
      if (!result.ok) throw new Error(result.error);
      const claude = result.pool.providers.find(provider => provider.provider === "claude-cli")!;
      expect(claude.accounts).toEqual([]);
      expect(claude.pooled.windows).toEqual([]);
    },
  );

  test.each([["signed out", null], ["another account", "d".repeat(64)]] as const)(
    "a sign-in change during the suspended Codex snapshot never pools the old Claude report (%s)",
    async (_, next) => {
      ensureQuotaPoolIdentity();
      const oldIdentity = "c".repeat(64);
      const stale = { provider: "claude-cli", label: "Claude", source: "fixture", updatedAt: NOW, quota: { weeklyPercent: 61, updatedAt: NOW } };
      const { accountReportCurrent } = await import("../../src/providers/quota/report-cache");
      accountReportCurrent.set(stale, () => claudeSignedInIdentity() === oldIdentity);
      setProviderQuotaReportCache({ key: "fixture", ts: NOW, response: { generatedAt: NOW, reports: [stale] } });
      let release!: (value: { accounts: []; mainIdentityGeneration: number }) => void;
      let started!: () => void;
      const waiting = new Promise<void>(resolve => { started = resolve; });
      const cfg = config();
      cfg.providers.openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" } as never;
      const resultPromise = readQuotaPool(cfg, { now: () => NOW, claudeUsageStatePath: admissionPath,
        codexSnapshot: () => { started(); return new Promise(resolve => { release = resolve; }); } });
      await waiting;
      recordClaudeSignedInIdentity(next);
      release({ accounts: [], mainIdentityGeneration: 0 });
      const result = await resultPromise;
      if (!result.ok) throw new Error(result.error);
      const claude = result.pool.providers.find(provider => provider.provider === "claude-cli")!;
      expect(claude.accounts).toEqual([]);
      expect(claude.pooled.windows).toEqual([]);
    },
  );

  test("accountRef is opaque, stable across restarts and distinct per provider and account", async () => {
    ensureQuotaPoolIdentity();
    const first = await read();
    resetQuotaPoolIdentityMemoForTests(); // a restart re-reads the persisted secret
    const second = await read();
    if (!first.ok || !second.ok) throw new Error("identity unavailable");
    const refs = (pool: typeof first.pool) => pool.providers.flatMap(provider => provider.accounts.map(account => account.accountRef));
    expect(refs(second.pool)).toEqual(refs(first.pool));
    const all = refs(first.pool);
    expect(new Set(all).size).toBe(all.length);
    for (const ref of all) expect(ref).toMatch(/^acct_[A-Za-z0-9_-]{22}$/);
    const body = JSON.stringify(first.pool);
    for (const secret of [ACCOUNT_EMAIL, "xai-raw-account-a", "synthetic-access-a", "c".repeat(64), ...xaiIds]) {
      expect(body).not.toContain(secret);
    }
    // Removing the file rotates the install secret, and with it every reference.
    unlinkSync(quotaPoolIdentityPath());
    resetQuotaPoolIdentityMemoForTests();
    ensureQuotaPoolIdentity();
    const rotated = await read();
    if (!rotated.ok) throw new Error(rotated.error);
    expect(refs(rotated.pool).some(ref => all.includes(ref))).toBe(false);
  });
});

describe("quota-pool identity creation", () => {
  test("a symlink or malformed file at the path is refused and left untouched", () => {
    const decoy = join(home, "decoy.txt");
    writeFileSync(decoy, "unrelated");
    symlinkSync(decoy, quotaPoolIdentityPath());
    expect(() => ensureQuotaPoolIdentity()).toThrow();
    expect(readFileSync(decoy, "utf8")).toBe("unrelated");
    expect(lstatSync(quotaPoolIdentityPath()).isSymbolicLink()).toBe(true);
    unlinkSync(quotaPoolIdentityPath());
    writeFileSync(quotaPoolIdentityPath(), "{}");
    expect(() => ensureQuotaPoolIdentity()).toThrow();
    expect(readFileSync(quotaPoolIdentityPath(), "utf8")).toBe("{}");
    expect(readQuotaPoolIdentity()).toBeNull();
  });

  test("a winner published between the absence read and the existence check is adopted, not refused", () => {
    const winner = { homeId: `home_${"a".repeat(32)}`, secret: "b".repeat(64) };
    setQuotaPoolIdentityHooksForTests({
      // Another server links its complete file in exactly inside this process's check window.
      afterAbsentRead: path => writeFileSync(path, `${JSON.stringify({ version: 1, ...winner })}\n`, { mode: 0o600 }),
    });
    expect(ensureQuotaPoolIdentity()).toEqual(winner);
    expect(readFileSync(quotaPoolIdentityPath(), "utf8")).toContain(winner.homeId);
  });

  test("losing the hard-link race (EEXIST) adopts the winner's complete file", () => {
    const winner = { homeId: `home_${"c".repeat(32)}`, secret: "d".repeat(64) };
    setQuotaPoolIdentityHooksForTests({
      // The winner links its complete file first; this process's own link then reports EEXIST.
      link: (_temp, target) => {
        writeFileSync(target, `${JSON.stringify({ version: 1, ...winner })}\n`, { mode: 0o600 });
        throw Object.assign(new Error("file exists"), { code: "EEXIST" });
      },
    });
    expect(ensureQuotaPoolIdentity()).toEqual(winner);
    expect(readQuotaPoolIdentity()).toEqual(winner);
    // The loser's private temp file is cleaned up.
    expect(readdirSync(home).filter(name => name.startsWith("quota-pool-identity.json.") && name.endsWith(".tmp"))).toEqual([]);
  });

  test("an in-place create seen before its bytes land is never adopted or memoized", () => {
    const seen: { read?: unknown; concurrent?: unknown; concurrentError?: string } = {};
    let writerPaused = false;
    setQuotaPoolIdentityHooksForTests({
      // No hard links on this filesystem: publication falls back to exclusive create in place.
      link: () => { throw Object.assign(new Error("hard links unsupported"), { code: "EPERM" }); },
      publishedReadAttempts: 2,
      afterCreate: path => {
        if (path !== quotaPoolIdentityPath() || writerPaused) return;
        writerPaused = true;
        // The file exists and is still empty: a reader and a concurrent loser look now.
        seen.read = readQuotaPoolIdentity();
        try { seen.concurrent = ensureQuotaPoolIdentity(); } catch (error) { seen.concurrentError = (error as Error).message; }
      },
    });
    const identity = ensureQuotaPoolIdentity();
    expect(writerPaused).toBe(true);
    expect(seen.read).toBeNull();
    expect(seen.concurrent).toBeUndefined();
    expect(seen.concurrentError).toContain("not a valid regular file");
    expect(identity.homeId).toMatch(/^home_[0-9a-f]{32}$/);
    // Nothing invalid was memoized: a fresh read returns the writer's complete identity.
    resetQuotaPoolIdentityMemoForTests();
    expect(readQuotaPoolIdentity()).toEqual(identity);
  });

  test.each([0, 1, 2])("servers racing on a fresh home agree on one identity (round %i)", async () => {
      const dir = mkdtempSync(join(home, "race-"));
      const startAt = String(Date.now() + 400);
      const runs = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, "-e", IDENTITY_RACE_SCRIPT], {
        env: { ...process.env, OPENCODEX_HOME: dir, QP_START_AT: startAt }, stdout: "pipe", stderr: "pipe",
      }));
      // Read each child to completion (stdout, stderr and exit) so a loser that fails names its error.
      const results = await Promise.all(runs.map(async run => {
        const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
        return { id: out.trim(), code, error: err.trim() };
      }));
      resetQuotaPoolIdentityMemoForTests();
      const persisted = readQuotaPoolIdentity(dir)!.homeId;
      expect(results).toEqual(Array.from({ length: 4 }, () => ({ id: persisted, code: 0, error: "" })));
  });
});

describe("window mapping", () => {
  test("a declared short primary maps to burst_5h and the secondary to weekly, via the header parser", () => {
    const parsed = parseUpstreamQuotaHeaders(new Headers({
      "x-codex-primary-used-percent": "37", "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-at": String(Math.floor((NOW + HOUR) / 1000)),
      "x-codex-secondary-used-percent": "12", "x-codex-secondary-reset-at": String(Math.floor((NOW + 96 * HOUR) / 1000)),
    }))!;
    const windows = codexQuotaWindows({ ...parsed, updatedAt: NOW }, "header", NOW);
    expect(windows.map(window => [window.id, window.kind, window.usedPercent, window.windowSeconds, window.source])).toEqual([
      ["5h", "burst_5h", 37, 18_000, "header"],
      ["weekly", "weekly", 12, undefined, "header"],
    ]);
    expect(windows[0]!.resetsAt).toBe("2026-10-21T13:00:00.000Z");
  });

  test("a weekly-only reading yields no burst window at all", () => {
    const parsed = parseUpstreamQuotaHeaders(new Headers({ "x-codex-primary-used-percent": "5" }))!;
    const windows = codexQuotaWindows({ ...parsed, updatedAt: NOW }, "measured", NOW);
    expect(windows.map(window => window.kind)).toEqual(["weekly"]);
  });

  test("absent, negative and elapsed readings are omitted, never zero-filled", () => {
    expect(providerQuotaWindows({ updatedAt: NOW }, "measured", NOW)).toEqual([]);
    expect(codexQuotaWindows({ updatedAt: NOW }, "measured", NOW)).toEqual([]);
    expect(providerQuotaWindows({ weeklyPercent: -1, updatedAt: NOW }, "measured", NOW)).toEqual([]);
    // The reset passed, so the reading no longer describes the current window.
    expect(providerQuotaWindows({ fiveHourPercent: 90, fiveHourResetAt: NOW - 1, updatedAt: NOW - HOUR }, "measured", NOW)).toEqual([]);
    const kiro = providerQuotaWindows({ kiroCreditsUsed: 10, updatedAt: NOW }, "measured", NOW);
    expect(kiro).toEqual([{ id: "credits:kiro", kind: "credits", label: "Kiro credits", unit: "credits", used: 10,
      source: "measured", observedAt: "2026-10-21T12:00:00.000Z" }]);
  });

  test("model scope and refusal verdicts are preserved; unscoped exact-model rows are dropped", () => {
    const windows = providerQuotaWindows({
      updatedAt: NOW,
      customWindows: [
        { label: "Gemini Pro", percent: 20 },
        { label: "gemini-4-argon", percent: 20, modelId: "gemini-4-argon" },
        { label: "Sonnet", percent: 3, scope: "model", passiveObservedAt: NOW - 5_000 },
        { label: "Burst", percent: 40, rejected: true },
      ],
    }, "measured", NOW);
    expect(windows.map(window => [window.id, window.scopeModel, window.exhausted, window.source])).toEqual([
      ["custom:Gemini Pro", undefined, false, "measured"],
      ["family:sonnet", "family:sonnet", false, "header"],
      ["custom:Burst", undefined, true, "measured"],
    ]);
  });
});

describe("pooled windows", () => {
  const MINUTE = 60_000;
  const codex = (plan: string, quota: Omit<StoredAccountQuota, "updatedAt">, options: { eligible?: boolean; at?: number } = {}): PooledAccountInput => ({
    eligible: options.eligible ?? true,
    weight: codexCapacityWeight(plan),
    windows: codexQuotaWindows({ ...quota, updatedAt: options.at ?? NOW - MINUTE } as StoredAccountQuota, "measured", NOW),
  });
  const weekly = (percent: number) => ({ weeklyPercent: percent, weeklyResetAt: NOW + 72 * HOUR });
  const summary = (accounts: PooledAccountInput[]) =>
    pooledWindows(accounts, NOW).map(window => [window.id, window.usedPercent, window.exhausted]);

  test("weights the routable accounts by plan with a cold report cache: main 98 / pool 6 / paused 45 at Pro is 52", () => {
    const rows = [codex("pro", weekly(98)), codex("pro", weekly(6)), codex("pro", weekly(45), { eligible: false })];
    const [pooled] = pooledWindows(rows, NOW);
    expect(pooled).toEqual({
      id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 52, resetsAt: "2026-10-24T12:00:00.000Z",
      source: "estimated", observedAt: "2026-10-21T11:59:00.000Z", exhausted: false,
    });
    // The same estimate the dashboard's capacity aggregate reports for these accounts.
    const capacity = aggregateCodexPoolCapacity([98, 6, 45].map((percent, index) => ({
      isMain: index === 0, plan: "pro", paused: index === 2, quota: { weeklyPercent: percent, updatedAt: NOW - MINUTE },
    })), NOW);
    expect(capacity.quota?.weeklyPercent).toBe(52);
  });

  test("mixes plan weights", () => {
    expect(summary([codex("plus", weekly(90)), codex("pro", weekly(10))])).toEqual([["weekly", (90 + 20 * 10) / 21, false]]);
  });

  test("paused, reauth and routing-excluded accounts neither count nor keep the pool open", () => {
    const excluded = codex("pro", weekly(5), { eligible: false });
    expect(summary([codex("plus", weekly(100)), excluded, excluded])).toEqual([["weekly", 100, true], ["availability", undefined, true]]);
    expect(summary([excluded])).toEqual([]);
  });

  test("a stale reading is left out, and the pooled observation is the oldest contributing one", () => {
    const stale = codex("pro", weekly(0), { at: NOW - 31 * MINUTE });
    const older = codex("plus", weekly(30), { at: NOW - 20 * MINUTE });
    const pooled = pooledWindows([stale, older, codex("plus", weekly(50))], NOW);
    expect(pooled.map(window => [window.usedPercent, window.observedAt])).toEqual([[40, "2026-10-21T11:40:00.000Z"]]);
    expect(pooledWindows([stale], NOW)).toEqual([]);
  });

  test("a window whose reset passed is unknown, never counted as 0%", () => {
    const elapsed: PooledAccountInput = { eligible: true, weight: 1, windows: [{
      id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 0, resetsAt: new Date(NOW - 1).toISOString(),
      source: "measured", observedAt: new Date(NOW - MINUTE).toISOString(),
    }] };
    const mapped = codex("plus", { weeklyPercent: 0, weeklyResetAt: NOW - 1 });
    expect(summary([elapsed, mapped, codex("plus", weekly(80))])).toEqual([["weekly", 80, false]]);
  });

  test("an account without a reading for a window is unknown there, not 0%", () => {
    const shortOnly = codex("plus", { shortPercent: 30, shortResetAt: NOW + HOUR, shortObservedAt: NOW - MINUTE });
    expect(summary([shortOnly, codex("plus", weekly(70))])).toEqual([["5h", 30, false], ["weekly", 70, false]]);
  });

  test("accounts blocked on different windows make the pool unavailable even though each average has room", () => {
    const a = codex("plus", { shortPercent: 100, shortResetAt: NOW + HOUR, ...weekly(40) });
    const b = codex("plus", { shortPercent: 20, shortResetAt: NOW + HOUR, ...weekly(100) });
    expect(summary([a, b])).toEqual([["5h", 60, false], ["weekly", 70, false], ["availability", undefined, true]]);
    // The pool returns when the first account recovers: a's 5-hour reset.
    expect(pooledWindows([a, b], NOW).at(-1)?.resetsAt).toBe("2026-10-21T13:00:00.000Z");
    // An eligible account with no evidence yet is one routing would still try.
    expect(summary([a, b, codex("plus", {})])).toEqual([["5h", 60, false], ["weekly", 70, false]]);
  });

  test("the block's timing comes from the window that proves it, not from the percentage windows", () => {
    const blocked = codex("plus", { shortPercent: 100, shortResetAt: NOW + MINUTE, shortObservedAt: NOW - 29 * MINUTE, ...weekly(20) });
    const pooled = pooledWindows([blocked], NOW);
    expect(pooled.map(window => [window.id, window.exhausted, window.resetsAt, window.observedAt])).toEqual([
      ["5h", true, "2026-10-21T12:01:00.000Z", "2026-10-21T11:31:00.000Z"],
      ["weekly", false, "2026-10-24T12:00:00.000Z", "2026-10-21T11:59:00.000Z"],
      ["availability", true, "2026-10-21T12:01:00.000Z", "2026-10-21T11:31:00.000Z"],
    ]);
  });

  test("refusal evidence with no percentage still makes the pool unavailable", () => {
    const refused: PooledAccountInput = { eligible: true, weight: 1, windows: [{
      id: "refusal", kind: "custom", label: "Claude CLI limit", exhausted: true, resetsAt: new Date(NOW + HOUR).toISOString(),
      source: "estimated", observedAt: new Date(NOW - MINUTE).toISOString(),
    }] };
    expect(pooledWindows([refused], NOW)).toEqual([{
      id: "availability", kind: "custom", label: "Pool availability", resetsAt: "2026-10-21T13:00:00.000Z",
      source: "estimated", observedAt: "2026-10-21T11:59:00.000Z", exhausted: true,
    }]);
  });

  test("a model-scoped window exhausts only its family", () => {
    const anthropic = (opus: number, week: number): PooledAccountInput => ({ eligible: true, weight: 1, windows: providerQuotaWindows({
      weeklyPercent: week, weeklyResetAt: NOW + 72 * HOUR, updatedAt: NOW - MINUTE,
      customWindows: [{ label: "Opus", percent: opus, resetAt: NOW + 72 * HOUR, scope: "model" }],
    }, "measured", NOW) });
    const pooled = pooledWindows([anthropic(100, 30), anthropic(100, 20)], NOW);
    expect(pooled.map(window => [window.id, window.usedPercent, window.scopeModel, window.exhausted])).toEqual([
      ["weekly", 25, undefined, false],
      ["family:opus", 100, "family:opus", true],
    ]);
    expect(summary([anthropic(100, 30), anthropic(50, 20)])).toEqual([["weekly", 25, false], ["family:opus", 75, false]]);
    // One account blocked outright, the other only for Opus: Opus cannot run anywhere, other models can.
    const outright: PooledAccountInput = { eligible: true, weight: 1, windows: providerQuotaWindows({
      fiveHourPercent: 100, fiveHourResetAt: NOW + HOUR, updatedAt: NOW - MINUTE,
    }, "measured", NOW) };
    expect(pooledWindows([outright, anthropic(100, 20)], NOW).map(window => [window.id, window.scopeModel, window.exhausted, window.resetsAt]))
      .toEqual([
        ["5h", undefined, false, "2026-10-21T13:00:00.000Z"],
        ["weekly", undefined, false, "2026-10-24T12:00:00.000Z"],
        ["family:opus", "family:opus", false, "2026-10-24T12:00:00.000Z"],
        ["availability:family:opus", "family:opus", true, "2026-10-21T13:00:00.000Z"],
      ]);
  });
});

test("the dashboard reuses fresh Gemini pool usage and shows the first positive reset gain", () => {
  const provider = "google-antigravity";
  const readings = [
    { used: 0, reset: NOW + HOUR },
    { used: 60, reset: NOW + 2 * HOUR },
    { used: 30, reset: NOW + 2 * HOUR },
    { used: 100, reset: NOW + HOUR, observedAt: NOW - HOUR },
  ];
  const accounts: QuotaPoolAccount[] = readings.map(({ used, reset, observedAt }, index) => ({
    provider, accountRef: `acct_${index}`, state: "available",
    windows: providerQuotaWindows({ updatedAt: NOW - 60_000, customWindows: [
      { label: "Gem (Weekly)", percent: used, resetAt: reset, observedAt },
      { label: "Cla (Weekly)", percent: 100, resetAt: reset },
    ] }, "measured", NOW),
  }));
  accounts[1]!.label = "Account B";
  accounts[1]!.windows.push(...providerQuotaWindows({ updatedAt: NOW - 60_000, customWindows: [
    { label: "Gem", percent: 100, resetAt: NOW + 3 * HOUR },
    { label: "Gem (Daily)", percent: 100, resetAt: NOW + 4 * HOUR, observedAt: NOW - HOUR },
  ] }, "measured", NOW));
  expect(accountHeadroom(provider, accounts[1]!.windows.filter(window => window.label !== "Gem"), NOW).remainingPercent).toBe(0);
  const pooled = { windows: pooledWindows(accounts.map(account => ({ eligible: true, weight: 1, windows: account.windows })), NOW) };
  const report = antigravityDashboardReport({ provider, accounts, pooled }, NOW);
  expect(report?.quota.customWindows?.find(window => window.label === "Gem (Weekly)")).toEqual({
    label: "Gem (Weekly)", percent: 30, resetAt: NOW + HOUR,
  });
  expect(report?.nextAccount).toEqual({ label: "Account B", resetAt: NOW + 4 * HOUR });
  expect(report?.validUntil).toBe(NOW + 29 * 60_000 + 1);
  expect(report?.aggregation?.customWindows?.find(window => window.label === "Gem (Weekly)")).toEqual({
    label: "Gem (Weekly)", usedPercent: 30, includedAccounts: 3, excludedAccounts: 1, incomplete: true,
    updatedAt: NOW - 60_000, nextRecoveryAt: NOW + 2 * HOUR, nextRecoveryPercent: 30,
  });
  expect(report?.aggregation?.staleQuotaAccounts).toBe(1);
  expect(report?.aggregation?.missingQuotaAccounts).toBe(0);
});

test("native-only passive Antigravity accounts retain future-reset weekly quota past 6h without a provider config row and separate stale from missing", async () => {
  ensureQuotaPoolIdentity();
  bindNativeHarnessConfig({ nativeHarnessOnly: true });
  try {
    for (const slot of ["fresh", "weekly7h", "resetless7h", "blocked", "elapsed", "unseen"]) {
      await saveCredential("google-antigravity", {
        access: `synthetic-agy-${slot}`,
        refresh: `synthetic-agy-refresh-${slot}`,
        expires: NOW + HOUR,
        accountId: `agy-acct-${slot}`,
        email: `agy-${slot}@example.test`,
      } as never);
    }
    const accounts = getAccountSet("google-antigravity")!.accounts;
    const byEmail = new Map(accounts.map(row => [row.credential.email!, row]));
    const freshRow = byEmail.get("agy-fresh@example.test")!;
    const weekly7hRow = byEmail.get("agy-weekly7h@example.test")!;
    const resetless7hRow = byEmail.get("agy-resetless7h@example.test")!;
    const blockedRow = byEmail.get("agy-blocked@example.test")!;
    const elapsedRow = byEmail.get("agy-elapsed@example.test")!;
    const age5h = 5 * HOUR;
    const age7h = 7 * HOUR;
    const age9d = PASSIVE_OBSERVATION_MAX_AGE_MS + HOUR;

    recordPassiveAccountQuota("google-antigravity", freshRow.id, {
      updatedAt: NOW - age5h,
      customWindows: [
        { label: "Gem (Weekly)", percent: 25, resetAt: NOW + 48 * HOUR },
        { label: "Argon (Monthly)", modelId: ARGON_POOL_MODEL_ID, percent: 60, resetAt: NOW + 24 * 24 * HOUR },
      ],
    }, Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(freshRow.id, freshRow.credential));

    // >6h reading whose Gem (Weekly) reset is still in the future stays current until resetsAt.
    recordPassiveAccountQuota("google-antigravity", weekly7hRow.id, {
      updatedAt: NOW - age7h,
      customWindows: [{ label: "Gem (Weekly)", percent: 75, resetAt: NOW + 48 * HOUR }],
    }, Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(weekly7hRow.id, weekly7hRow.credential));

    // >6h resetless reading is past the 6h routing horizon -> staleQuotaAccounts.
    recordPassiveAccountQuota("google-antigravity", resetless7hRow.id, {
      updatedAt: NOW - age7h,
      customWindows: [{ label: "Gem", percent: 40 }],
    }, Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(resetless7hRow.id, resetless7hRow.credential));

    // >8d spent reading: keeps blocking remainingPercent=0 and counts as staleQuotaAccounts.
    recordPassiveAccountQuota("google-antigravity", blockedRow.id, {
      updatedAt: NOW - age9d,
      customWindows: [{ label: "Gem (Weekly)", percent: 100, resetAt: NOW + 12 * HOUR }],
    }, Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(blockedRow.id, blockedRow.credential));

    recordPassiveAccountQuota("google-antigravity", elapsedRow.id, {
      updatedAt: NOW - age7h,
      customWindows: [{ label: "Gem", percent: 80, resetAt: NOW - HOUR }],
    }, Number.MAX_SAFE_INTEGER, antigravityLoginIdentity(elapsedRow.id, elapsedRow.credential));

    const result = await readQuotaPool(config(), { now: () => NOW, claudeUsageStatePath: admissionPath });
    if (!result.ok) throw new Error(result.error);
    expect(QuotaPoolSchema.parse(result.pool)).toEqual(result.pool);
    const agy = result.pool.providers.find(provider => provider.provider === "google-antigravity");
    expect(agy).toBeDefined();
    expect(agy!.accounts).toHaveLength(6);
    expect(agy!.pooled.windows.map(window => [window.id, window.usedPercent, window.scopeModel])).toEqual([
      ["custom:Gem (Weekly)", 50, undefined],
      ["custom:Argon (Monthly)", 60, ARGON_POOL_MODEL_ID],
    ]);

    const refFor = (row: typeof freshRow) => quotaPoolAccountRef(readQuotaPoolIdentity()!, "google-antigravity", row.id);
    const unseenRow = byEmail.get("agy-unseen@example.test")!;
    const findByRow = (row: typeof freshRow) => agy!.accounts.find(account => account.accountRef === refFor(row))!;
    expect(findByRow(freshRow)).toMatchObject({
      state: "available",
      remainingPercent: 75,
      familyRemainingPercent: { [ARGON_POOL_MODEL_ID]: 40 },
    });
    expect(findByRow(weekly7hRow)).toMatchObject({ state: "available", remainingPercent: 25 });
    expect(findByRow(resetless7hRow)).toMatchObject({ state: "unknown" });
    expect(findByRow(resetless7hRow).remainingPercent).toBeUndefined();
    expect(findByRow(blockedRow)).toMatchObject({ state: "exhausted", remainingPercent: 0 });
    expect(findByRow(elapsedRow)).toMatchObject({ state: "unknown" });
    expect(findByRow(unseenRow)).toMatchObject({ state: "unknown" });

    const staleRefs = await stalePassiveAntigravityAccountRefs(NOW);
    expect(staleRefs.has(refFor(resetless7hRow))).toBe(true);
    expect(staleRefs.has(refFor(weekly7hRow))).toBe(false);
    expect(staleRefs.has(refFor(freshRow))).toBe(false);
    expect(staleRefs.has(refFor(elapsedRow))).toBe(false);
    expect(staleRefs.has(refFor(unseenRow))).toBe(false);

    const report = antigravityDashboardReport(agy!, NOW, DISK_MAX_AGE_MS, staleRefs, PASSIVE_OBSERVATION_MAX_AGE_MS);
    expect(report?.validUntil).toBe(NOW + 12 * HOUR);
    expect(report?.aggregation).toMatchObject({
      includedAccounts: 2,
      excludedAccounts: 4,
      staleQuotaAccounts: 2,
      missingQuotaAccounts: 2,
      incomplete: true,
    });
    expect(report?.aggregation?.customWindows?.find(window => window.label === "Gem (Weekly)")).toMatchObject({
      usedPercent: 50,
      includedAccounts: 2,
      excludedAccounts: 4,
      incomplete: true,
    });

    const merged = await mergeAntigravityPoolQuotaReports(config(), result.pool, [
      { provider: "google-antigravity", label: "Antigravity", source: "google-antigravity:agy-observation", updatedAt: NOW, observed: true, quota: { updatedAt: NOW } },
      { provider: "openrouter", label: "OpenRouter", source: "fixture", updatedAt: NOW, quota: { updatedAt: NOW } },
    ]);
    expect(merged.map(item => item.provider)).toEqual(["openrouter", "google-antigravity"]);
    expect(merged.find(item => item.provider === "google-antigravity")?.aggregation).toMatchObject({
      includedAccounts: 2,
      staleQuotaAccounts: 2,
      missingQuotaAccounts: 2,
    });

    // When every routable seat carries a current Gem (Weekly) window while one seat's 5h Gem reset
    // elapsed, top-level incomplete stays false and only the partial custom window stays flagged.
    const partialEntry = {
      provider: "google-antigravity",
      accounts: [
        { provider: "google-antigravity", accountRef: "acct_1", state: "available" as const, windows: providerQuotaWindows({
          updatedAt: NOW - 60_000,
          customWindows: [{ label: "Gem", percent: 10, resetAt: NOW + HOUR }, { label: "Gem (Weekly)", percent: 20, resetAt: NOW + 48 * HOUR }],
        }, "measured", NOW) },
        { provider: "google-antigravity", accountRef: "acct_2", state: "available" as const, windows: providerQuotaWindows({
          updatedAt: NOW - 7 * HOUR,
          customWindows: [{ label: "Gem (Weekly)", percent: 40, resetAt: NOW + 48 * HOUR }],
        }, "measured", NOW) },
      ],
      pooled: { windows: [] as ReturnType<typeof providerQuotaWindows> },
    };
    partialEntry.pooled.windows = pooledWindows(partialEntry.accounts.map(account => ({
      eligible: true, weight: 1, windows: account.windows, maxAgeMs: DISK_MAX_AGE_MS, retainUntilResetMaxAgeMs: PASSIVE_OBSERVATION_MAX_AGE_MS,
    })), NOW);
    const partialReport = antigravityDashboardReport(partialEntry, NOW, DISK_MAX_AGE_MS, undefined, PASSIVE_OBSERVATION_MAX_AGE_MS);
    expect(partialReport?.aggregation).toMatchObject({
      includedAccounts: 2,
      excludedAccounts: 0,
      partialWindowAccounts: 1,
      incomplete: false,
    });
    expect(partialReport?.aggregation?.customWindows?.find(window => window.label === "Gem")).toMatchObject({
      includedAccounts: 1, excludedAccounts: 1, incomplete: true,
    });
    expect(partialReport?.aggregation?.customWindows?.find(window => window.label === "Gem (Weekly)")).toMatchObject({
      includedAccounts: 2, excludedAccounts: 0, incomplete: false,
    });
  } finally {
    clearAccountQuotaCache("google-antigravity");
    bindNativeHarnessConfig(null);
  }
});

describe("capacity left per account", () => {
  const claude = (week: number, fable: number) => providerQuotaWindows({
    weeklyPercent: week, weeklyResetAt: NOW + 48 * HOUR, updatedAt: NOW - 60_000,
    customWindows: [{ label: "Fable", percent: fable, resetAt: NOW + 48 * HOUR, scope: "model" }],
  }, "measured", NOW);

  test("a model scope never has more left than the account's shared window", () => {
    // Week spent: the Fable allowance it still shows cannot be used.
    expect(accountHeadroom("anthropic", claude(100, 40), NOW)).toEqual({ remainingPercent: 0, familyRemainingPercent: { "family:fable": 0 } });
    expect(accountHeadroom("anthropic", claude(40, 100), NOW)).toEqual({ remainingPercent: 60, familyRemainingPercent: { "family:fable": 0 } });
    expect(accountHeadroom("anthropic", claude(60, 20), NOW)).toEqual({ remainingPercent: 40, familyRemainingPercent: { "family:fable": 40 } });
  });

  test("Antigravity is gated by its Gemini windows, not its Claude ones", () => {
    const windows = providerQuotaWindows({
      updatedAt: NOW - 60_000,
      customWindows: [{ label: "Gem (Weekly)", percent: 75, resetAt: NOW + 48 * HOUR }, { label: "Cla (Weekly)", percent: 20, resetAt: NOW + 48 * HOUR }],
    }, "measured", NOW);
    expect(accountHeadroom("google-antigravity", windows, NOW).remainingPercent).toBe(25);
  });

  test("a reading past the freshness bound is unknown, never capacity left", () => {
    const stale = providerQuotaWindows({ weeklyPercent: 20, weeklyResetAt: NOW + 96 * HOUR, updatedAt: NOW - 72 * HOUR }, "measured", NOW);
    expect(accountHeadroom("anthropic", stale, NOW)).toEqual({});
  });

  test("a spent Luna Reserve window leaves a Codex seat's ordinary capacity counted", () => {
    const windows = codexQuotaWindows({
      weeklyPercent: 20, weeklyResetAt: NOW + 48 * HOUR, updatedAt: NOW - 60_000,
      customWindows: [{ label: "Luna Reserve", percent: 100, resetAt: NOW + 96 * HOUR }],
    } as StoredAccountQuota, "measured", NOW);
    expect(accountHeadroom("openai", windows, NOW).remainingPercent).toBe(80);
  });

  test("an account without capacity figures stays out of the report", () => {
    const pool: QuotaPool = {
      schema: "ocx.quota-pool/1", producer: { version: "0", role: "hub", homeId: "home_x" }, generatedAt: new Date(NOW).toISOString(),
      // A seat routing never picks (a duplicate of the main login) carries windows but no capacity figures.
      providers: [{ provider: "openai", pooled: { windows: [] }, accounts: [
        { provider: "openai", accountRef: "acct_dup", label: "pdup000", state: "available", windows: claude(10, 0) },
        { provider: "openai", accountRef: "acct_ok", label: "pok0000", state: "available", windows: claude(30, 0), remainingPercent: 70 },
      ] }],
    };
    expect(reportHeadroom(pool, "openai")).toEqual({ accounts: [{ label: "pok0000", remainingPercent: 70 }] });
  });

  test("the pooled scope averages routable accounts only, and the report lists them by display name", () => {
    const account = (label: string, state: QuotaPoolAccount["state"], week: number, fable: number): QuotaPoolAccount => {
      const windows = claude(week, fable);
      return { provider: "anthropic", accountRef: `acct_${label}`, label: `o${label}`, displayLabel: `${label}@example.test`, state, windows,
        ...accountHeadroom("anthropic", windows, NOW) };
    };
    const rows = [account("a", "available", 10, 50), account("b", "exhausted", 100, 0), account("c", "paused", 0, 0)];
    const familyRemainingPercent = pooledFamilyHeadroom(rows.map(row => ({ eligible: row.state !== "paused", account: row })));
    expect(familyRemainingPercent).toEqual({ "family:fable": 25 });
    const pool: QuotaPool = {
      schema: "ocx.quota-pool/1", producer: { version: "0", role: "hub", homeId: "home_x" }, generatedAt: new Date(NOW).toISOString(),
      providers: [{ provider: "anthropic", accounts: rows, pooled: { windows: claude(55, 25), familyRemainingPercent: familyRemainingPercent! } }],
    };
    expect(reportHeadroom(pool, "anthropic")).toEqual({
      accounts: [
        { label: "a@example.test", remainingPercent: 90, fableRemainingPercent: 50 },
        { label: "b@example.test", remainingPercent: 0, fableRemainingPercent: 0 },
      ],
      fable: { usedPercent: 75, resetAt: NOW + 48 * HOUR },
    });
    expect(reportHeadroom(pool, "openai")).toEqual({});
  });

  test("reportHeadroom prefers availability recovery and falls back to eligible account Fable resets", () => {
    const availabilityMs = NOW + 12 * HOUR;
    const accountResetMs = NOW + 36 * HOUR;
    const blockedPool: QuotaPool = {
      schema: "ocx.quota-pool/1",
      producer: { version: "0", role: "hub", homeId: "home_x" },
      generatedAt: new Date(NOW).toISOString(),
      providers: [{
        provider: "anthropic",
        accounts: [{
          provider: "anthropic", accountRef: "acct_a", label: "oa", displayLabel: "a@example.test",
          state: "exhausted", remainingPercent: 0, familyRemainingPercent: { "family:fable": 0 },
          windows: claude(100, 10),
        }],
        pooled: {
          windows: [
            ...claude(100, 10),
            { id: "availability:family:fable", kind: "custom", label: "Pool availability (Fable)",
              scopeModel: "family:fable", source: "estimated", observedAt: new Date(NOW).toISOString(),
              resetsAt: new Date(availabilityMs).toISOString(), exhausted: true },
          ],
          familyRemainingPercent: { "family:fable": 0 },
        },
      }],
    };
    expect(reportHeadroom(blockedPool, "anthropic").fable).toEqual({ usedPercent: 100, resetAt: availabilityMs });

    const rejectionOnlyPool: QuotaPool = {
      schema: "ocx.quota-pool/1",
      producer: { version: "0", role: "hub", homeId: "home_x" },
      generatedAt: new Date(NOW).toISOString(),
      providers: [{
        provider: "anthropic",
        accounts: [
          {
            provider: "anthropic", accountRef: "acct_p", label: "op", displayLabel: "paused@example.test",
            state: "paused", windows: [{ id: "family:fable", kind: "custom", label: "Fable", scopeModel: "family:fable",
              source: "measured", observedAt: new Date(NOW - 60_000).toISOString(), resetsAt: new Date(NOW + 2 * HOUR).toISOString(), exhausted: true }],
          },
          {
            provider: "anthropic", accountRef: "acct_a", label: "oa", displayLabel: "a@example.test",
            state: "exhausted", remainingPercent: 60, familyRemainingPercent: { "family:fable": 0 },
            windows: [{ id: "family:fable", kind: "custom", label: "Fable", scopeModel: "family:fable",
              source: "measured", observedAt: new Date(NOW - 60_000).toISOString(), resetsAt: new Date(accountResetMs).toISOString(), exhausted: true }],
          },
        ],
        pooled: { windows: [], familyRemainingPercent: { "family:fable": 0 } },
      }],
    };
    expect(reportHeadroom(rejectionOnlyPool, "anthropic").fable).toEqual({ usedPercent: 100, resetAt: accountResetMs });
  });
});
