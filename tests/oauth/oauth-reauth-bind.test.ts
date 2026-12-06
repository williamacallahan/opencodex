import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { forceRefreshOAuthAccessSnapshot, getValidAccessTokenSnapshot, OAUTH_PROVIDERS, OAuthLoginRequiredError, OAuthReauthIdentityMismatchError, refreshGenericAccountWithLock, runLogin } from "../../src/oauth";
import { appendKiroAccountFromDeviceLogin, getAccountCredential, getAccountSet, saveAccountCredential, saveCredential } from "../../src/oauth/store";
import type { OAuthController, OAuthCredentials } from "../../src/oauth/types";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";

let TEST_DIR: string;
const previousHome = process.env.OPENCODEX_HOME;

function config(): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "openai",
    openaiProviderTierVersion: 2,
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      },
      xai: {
        adapter: "openai-completions",
        baseUrl: "https://api.x.ai/v1",
        authMode: "oauth",
      },
    },
  };
}

// No server runs here, so nothing drains the OAuth store's hardenConfigDir() flight before
// teardown; on windows-latest the icacls child outlived the 2.45 s retry (run 33610501053).
// The file tests reauth binding, not ACLs: stub both runners and flush.
const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };

beforeEach(() => {
  setIcaclsRunnerForTests(() => ICACLS_OK);
  setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
  TEST_DIR = mkdtempSync(join(tmpdir(), "ocx-oauth-reauth-bind-"));
  process.env.OPENCODEX_HOME = TEST_DIR;
});

afterEach(async () => {
  await flushConfigDirHardeningForTests();
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(TEST_DIR);
});

describe("OAuth account-scoped reauth", () => {
  test("POST /api/oauth/login rejects unknown accountId", async () => {
    const cfg = config();
    const req = new Request("http://localhost/api/oauth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "xai", accountId: "missing-slot", reauth: true }),
    });
    const resp = await handleManagementAPI(req, new URL(req.url), cfg);
    expect(resp?.status).toBe(404);
    expect(await resp?.json()).toEqual({ error: "Unknown account for reauth" });
  });

  test("runLogin reauthAccountId refuses identity mismatch", async () => {
    await saveCredential("xai", {
      access: "a1",
      refresh: "r1",
      expires: Date.now() + 60_000,
      email: "slot-a@example.test",
      accountId: "acct-a",
    });
    const slotId = getAccountSet("xai")!.activeAccountId;
    const original = OAUTH_PROVIDERS.xai.login;
    OAUTH_PROVIDERS.xai.login = async () => ({
      access: "a2",
      refresh: "r2",
      expires: Date.now() + 60_000,
      email: "other@example.test",
      accountId: "acct-other",
    });
    try {
      await expect(runLogin("xai", {} as OAuthController, { reauthAccountId: slotId })).rejects.toThrow(
        /does not match the selected account/,
      );
    } finally {
      OAUTH_PROVIDERS.xai.login = original;
    }
    expect(getAccountCredential("xai", slotId)?.access).toBe("a1");
  });

  test("runLogin reauthAccountId refreshes the same slot on identity match", async () => {
    await saveCredential("xai", {
      access: "a1",
      refresh: "r1",
      expires: Date.now() + 60_000,
      email: "slot-a@example.test",
      accountId: "acct-a",
    });
    const slotId = getAccountSet("xai")!.activeAccountId;
    const loginId = getAccountSet("xai")!.accounts[0]!.loginId;
    const original = OAUTH_PROVIDERS.xai.login;
    OAUTH_PROVIDERS.xai.login = async () => ({
      access: "a2",
      refresh: "r2",
      expires: Date.now() + 60_000,
      email: "slot-a@example.test",
      accountId: "acct-a",
    });
    try {
      await runLogin("xai", {} as OAuthController, { reauthAccountId: slotId });
    } finally {
      OAUTH_PROVIDERS.xai.login = original;
    }
    expect(getAccountCredential("xai", slotId)?.access).toBe("a2");
    expect(getAccountSet("xai")?.accounts).toHaveLength(1);
    expect(getAccountSet("xai")?.accounts[0]?.loginId).not.toBe(loginId);
  });

  test("runLogin reauthAccountId matches an email-only identity across case and surrounding whitespace", async () => {
    await saveCredential("xai", {
      access: "a1", refresh: "r1", expires: Date.now() + 60_000, email: "  Slot-A@Example.Test  ",
    });
    const slotId = getAccountSet("xai")!.activeAccountId;
    const original = OAUTH_PROVIDERS.xai.login;
    OAUTH_PROVIDERS.xai.login = async () => ({
      access: "a2", refresh: "r2", expires: Date.now() + 60_000, email: " sLoT-a@example.test ",
    });
    try {
      await runLogin("xai", {} as OAuthController, { reauthAccountId: slotId });
    } finally {
      OAUTH_PROVIDERS.xai.login = original;
    }
    expect(getAccountCredential("xai", slotId)?.access).toBe("a2");
    expect(getAccountSet("xai")?.accounts).toHaveLength(1);
  });

  test("runLogin reauth keeps an unobserved plan and clears it on an observed unknown", async () => {
    await saveCredential("xai", {
      access: "a1", refresh: "r1", expires: Date.now() + 60_000,
      email: "slot-a@example.test", accountId: "acct-a", plan: "pro",
    });
    const slotId = getAccountSet("xai")!.activeAccountId;
    const original = OAUTH_PROVIDERS.xai.login;
    try {
      OAUTH_PROVIDERS.xai.login = async () => ({
        access: "a2", refresh: "r2", expires: Date.now() + 60_000, email: "slot-a@example.test", accountId: "acct-a",
      });
      await runLogin("xai", {} as OAuthController, { reauthAccountId: slotId });
      expect(getAccountCredential("xai", slotId)?.plan).toBe("pro");
      OAUTH_PROVIDERS.xai.login = async () => ({
        access: "a3", refresh: "r3", expires: Date.now() + 60_000, email: "slot-a@example.test", accountId: "acct-a", plan: null,
      });
      await runLogin("xai", {} as OAuthController, { reauthAccountId: slotId });
      expect(getAccountCredential("xai", slotId)?.plan).toBeNull();
    } finally {
      OAUTH_PROVIDERS.xai.login = original;
    }
  });

  test("kiro-cli reauth refuses a native-origin slot before any CLI work", async () => {
    const cred: OAuthCredentials = { access: "native-access", refresh: "native-refresh", expires: Date.now() + 60_000 };
    await appendKiroAccountFromDeviceLogin(cred);
    const slotId = getAccountSet("kiro")!.activeAccountId;
    const original = OAUTH_PROVIDERS.kiro.login;
    let called = false;
    OAUTH_PROVIDERS.kiro.login = async () => { called = true; throw new Error("CLI was started"); };
    try {
      await expect(runLogin("kiro", {} as OAuthController, { reauthAccountId: slotId })).rejects.toThrow(/remove and re-add/);
    } finally { OAUTH_PROVIDERS.kiro.login = original; }
    expect(called).toBe(false);
    expect(getAccountSet("kiro")?.accounts[0]?.loginOrigin).toBe("kiro-device");
  });

  test("a refresh write keeps loginId", async () => {
    const cred: OAuthCredentials = { access: "a", refresh: "r", expires: Date.now() + 60_000 };
    await appendKiroAccountFromDeviceLogin(cred);
    const before = getAccountSet("kiro")!.accounts[0]!;
    await saveAccountCredential("kiro", before.id, { ...cred, access: "refreshed" });
    expect(getAccountSet("kiro")?.accounts[0]?.loginId).toBe(before.loginId);
  });

  test("forced Kiro add-account preserves a legacy identity-less account", async () => {
    await saveCredential("kiro", {
      access: "legacy-access",
      refresh: "legacy-refresh",
      expires: Date.now() + 60_000,
      source: "local-cli",
    });
    const original = OAUTH_PROVIDERS.kiro.login;
    OAUTH_PROVIDERS.kiro.login = async () => ({
      access: "identified-access",
      refresh: "identified-refresh",
      expires: Date.now() + 60_000,
      accountId: "arn:aws:codewhisperer:us-east-1:123456789012:profile/new",
      source: "local-cli",
    });
    try {
      await runLogin("kiro", {} as OAuthController, { forceLogin: true });
    } finally {
      OAUTH_PROVIDERS.kiro.login = original;
    }

    const set = getAccountSet("kiro")!;
    expect(set.accounts).toHaveLength(2);
    expect(set.accounts.some(account => account.credential.access === "legacy-access")).toBe(true);
    expect(getAccountCredential("kiro", set.activeAccountId)?.access).toBe("identified-access");
  });

  test("forced Kimi add-account preserves a legacy identity-less account", async () => {
    await saveCredential("kimi", {
      access: "legacy-access",
      refresh: "legacy-refresh",
      expires: Date.now() + 60_000,
    });
    const legacySlotId = getAccountSet("kimi")!.activeAccountId;
    const original = OAUTH_PROVIDERS.kimi.login;
    OAUTH_PROVIDERS.kimi.login = async () => ({
      access: "identified-access",
      refresh: "identified-refresh",
      expires: Date.now() + 60_000,
      accountId: "new-kimi-user",
    });
    try {
      await runLogin("kimi", {} as OAuthController, { forceLogin: true });
    } finally {
      OAUTH_PROVIDERS.kimi.login = original;
    }

    const set = getAccountSet("kimi")!;
    expect(set.accounts).toHaveLength(2);
    expect(set.activeAccountId).not.toBe(legacySlotId);
    expect(getAccountCredential("kimi", legacySlotId)).toMatchObject({
      access: "legacy-access",
      refresh: "legacy-refresh",
    });
    expect(getAccountCredential("kimi", set.activeAccountId)).toMatchObject({
      access: "identified-access",
      accountId: "new-kimi-user",
    });
  });

  test("forced Kimi add-account also preserves the legacy slot for opaque tokens", async () => {
    await saveCredential("kimi", {
      access: "legacy-access",
      refresh: "legacy-refresh",
      expires: Date.now() + 60_000,
    });
    const legacySlotId = getAccountSet("kimi")!.activeAccountId;
    const original = OAUTH_PROVIDERS.kimi.login;
    OAUTH_PROVIDERS.kimi.login = async () => ({
      access: "opaque-new-access",
      refresh: "opaque-new-refresh",
      expires: Date.now() + 60_000,
    });
    try {
      await runLogin("kimi", {} as OAuthController, { forceLogin: true });
    } finally {
      OAUTH_PROVIDERS.kimi.login = original;
    }

    const set = getAccountSet("kimi")!;
    expect(set.accounts).toHaveLength(2);
    expect(set.activeAccountId).not.toBe(legacySlotId);
    expect(getAccountCredential("kimi", legacySlotId)).toMatchObject({
      access: "legacy-access",
      refresh: "legacy-refresh",
    });
    expect(getAccountCredential("kimi", set.activeAccountId)).toMatchObject({
      access: "opaque-new-access",
      refresh: "opaque-new-refresh",
    });
  });

  test("non-force Kimi login upgrades the legacy identity-less slot in place", async () => {
    await saveCredential("kimi", {
      access: "legacy-access",
      refresh: "legacy-refresh",
      expires: Date.now() + 60_000,
    });
    const legacySlotId = getAccountSet("kimi")!.activeAccountId;
    const original = OAUTH_PROVIDERS.kimi.login;
    OAUTH_PROVIDERS.kimi.login = async () => ({
      access: "identified-access",
      refresh: "identified-refresh",
      expires: Date.now() + 60_000,
      accountId: "existing-kimi-user",
    });
    try {
      await runLogin("kimi", {} as OAuthController);
    } finally {
      OAUTH_PROVIDERS.kimi.login = original;
    }

    const set = getAccountSet("kimi")!;
    expect(set.accounts).toHaveLength(1);
    expect(set.activeAccountId).toBe(legacySlotId);
    expect(getAccountCredential("kimi", legacySlotId)).toMatchObject({
      access: "identified-access",
      refresh: "identified-refresh",
      accountId: "existing-kimi-user",
    });
  });

  test("non-force Kiro login upgrades a legacy identity-less slot in place", async () => {
    await saveCredential("kiro", {
      access: "legacy-access",
      refresh: "legacy-refresh",
      expires: Date.now() + 60_000,
      source: "local-cli",
    });
    const legacySlotId = getAccountSet("kiro")!.activeAccountId;
    const original = OAUTH_PROVIDERS.kiro.login;
    OAUTH_PROVIDERS.kiro.login = async () => ({
      access: "identified-access",
      refresh: "identified-refresh",
      expires: Date.now() + 60_000,
      accountId: "arn:aws:codewhisperer:us-east-1:123456789012:profile/existing",
      source: "local-cli",
    });
    try {
      await runLogin("kiro", {} as OAuthController);
    } finally {
      OAUTH_PROVIDERS.kiro.login = original;
    }

    const set = getAccountSet("kiro")!;
    expect(set.accounts).toHaveLength(1);
    expect(set.activeAccountId).toBe(legacySlotId);
    expect(getAccountCredential("kiro", legacySlotId)?.access).toBe("identified-access");
  });

  test("runLogin settles a source-less Kiro credential with its exact raw object identity", async () => {
    const rawCredential: OAuthCredentials = {
      access: "source-less-access",
      refresh: "source-less-refresh",
      expires: Date.now() + 60_000,
      accountId: "arn:aws:codewhisperer:us-east-1:123456789012:profile/source-less",
    };
    let savedCredential: OAuthCredentials | undefined;
    let settledCredential: OAuthCredentials | undefined;
    let settledPersisted: boolean | undefined;
    const original = OAUTH_PROVIDERS.kiro.login;
    OAUTH_PROVIDERS.kiro.login = async () => rawCredential;
    try {
      await runLogin("kiro", {} as OAuthController, undefined, {
        saveCredential: async (_provider, credential) => { savedCredential = credential; return null; },
        settleKiroLoginTransaction: (credential, persisted) => {
          settledCredential = credential;
          settledPersisted = persisted;
        },
      });
    } finally {
      OAUTH_PROVIDERS.kiro.login = original;
    }

    expect(savedCredential).not.toBe(rawCredential);
    expect(savedCredential?.source).toBe("oauth");
    expect(settledCredential).toBe(rawCredential);
    expect(settledPersisted).toBe(true);
  });

  test("management login passes reauthAccountId into startLoginFlow", async () => {
    const source = await Bun.file("src/server/management/oauth-account-routes.ts").text();
    expect(source).toContain("reauthAccountId: accountId");
    expect(source).toContain("Unknown account for reauth");
  });
});
import { ManagementRequest as Request } from "../helpers/management-auth";

const rotatedGrant = "ghr_fixture_rotated_DO_NOT_LEAK";
const expiringGrant = "ghr_fixture_original_DO_NOT_LEAK";
const renewedAccess = "stub-renewed-access";

function stubCopilotSignIn(userId: number, rejectRenewedIdentity = false, beforeExchange?: () => Promise<void>): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    switch (String(input)) {
      case "https://github.com/login/device/code":
        return Response.json({ user_code: "ABCD-1234", device_code: "fixture-device", interval: 1 });
      case "https://github.com/login/oauth/access_token":
        return init?.body instanceof URLSearchParams && init.body.get("grant_type") === "refresh_token"
          ? Response.json({ access_token: renewedAccess, refresh_token: rotatedGrant })
          : Response.json({ access_token: "synthetic-new-grant" });
      case "https://api.github.com/copilot_internal/v2/token":
        await beforeExchange?.();
        return Response.json({ token: "synthetic-copilot-renewed" });
      case "https://api.github.com/user": {
        const grant = new Headers(init?.headers).get("Authorization");
        if (grant === `Bearer ${renewedAccess}`) {
          return Response.json(rejectRenewedIdentity ? { login: "fixture-login" } : { id: 42 });
        }
        if (grant === "Bearer synthetic-old-grant") return Response.json({ id: 42 });
        if (grant === "Bearer synthetic-new-grant") return Response.json({ id: userId });
        throw new Error("Unexpected GitHub grant in test");
      }
      default:
        throw new Error("Unexpected GitHub URL in test");
    }
  }) as typeof fetch;
  return () => { globalThis.fetch = originalFetch; };
}

const copilot = "github-copilot";
const legacyCopilot = { access: "synthetic-old-access", refresh: "synthetic-old-grant", expires: 0 };

describe("GitHub Copilot account-scoped reauth", () => {
  test.each(["fixture-login", "42"])("the stored grant can verify a legacy row (%s) before same-user reauth", async accountId => {
    await saveCredential(copilot, { ...legacyCopilot, accountId });
    const slotId = getAccountSet(copilot)!.activeAccountId;
    const restoreFetch = stubCopilotSignIn(42);
    try {
      const stored = getAccountCredential(copilot, slotId)!;
      await refreshGenericAccountWithLock(copilot, slotId, OAUTH_PROVIDERS[copilot], stored);
      expect(getAccountCredential(copilot, slotId)?.accountId).toBe("42");
      await runLogin(copilot, {}, { reauthAccountId: slotId });
    } finally {
      restoreFetch();
    }
    expect(getAccountSet(copilot)?.accounts.map(row => row.id)).toEqual([slotId]);
    expect(getAccountCredential(copilot, slotId)?.refresh).toBe("synthetic-new-grant");
  });

  test("a distinct legacy login name stays untouched by a fresh sign-in", async () => {
    await saveCredential(copilot, { ...legacyCopilot, accountId: "fixture-login" });
    const slotId = getAccountSet(copilot)!.activeAccountId;
    const previous = getAccountCredential(copilot, slotId);
    const restoreFetch = stubCopilotSignIn(42);
    try {
      await expect(runLogin(copilot, {}, { reauthAccountId: slotId })).rejects.toBeInstanceOf(OAuthLoginRequiredError);
      await runLogin(copilot, {});
    } finally {
      restoreFetch();
    }
    const accounts = getAccountSet(copilot)!;
    expect(accounts.accounts).toHaveLength(2);
    expect(getAccountCredential(copilot, slotId)).toEqual(previous);
    expect(getAccountCredential(copilot, accounts.activeAccountId)?.accountId).toBe("42");
  });

  test("defers a new sign-in while rollback could learn the same ID for a legacy slot", async () => {
    await saveCredential(copilot, legacyCopilot);
    const slotId = getAccountSet(copilot)!.activeAccountId;
    const previous = getAccountCredential(copilot, slotId);
    const restoreFetch = stubCopilotSignIn(42);
    try {
      const result = await runLogin(copilot, {}).catch(error => error);
      expect(result).toBeInstanceOf(OAuthLoginRequiredError);
      expect(String(result)).toContain("Review the existing account in account settings");
    } finally { restoreFetch(); }
    expect(getAccountSet(copilot)?.accounts.map(row => row.id)).toEqual([slotId]);
    expect(getAccountCredential(copilot, slotId)).toEqual(previous);
  });

  test("a concurrent forced refresh waits for a bearer, not only its stored replacement grant", async () => {
    await saveCredential(copilot, { ...legacyCopilot, refresh: expiringGrant, expires: Date.now() + 3_600_000 });
    const rejected = await getValidAccessTokenSnapshot(copilot);
    const reachedExchange = Promise.withResolvers<void>();
    const releaseExchange = Promise.withResolvers<void>();
    const restoreFetch = stubCopilotSignIn(42, false, () => {
      reachedExchange.resolve();
      return releaseExchange.promise;
    });
    try {
      const first = forceRefreshOAuthAccessSnapshot(rejected);
      await Promise.race([reachedExchange.promise, first]);
      expect(getAccountCredential(copilot, rejected.accountId)?.refresh).toBe(rotatedGrant);
      const second = forceRefreshOAuthAccessSnapshot(rejected);
      releaseExchange.resolve();
      const [firstSnapshot, secondSnapshot] = await Promise.all([first, second]);
      expect(firstSnapshot.accessToken).toBe("synthetic-copilot-renewed");
      expect(secondSnapshot).toEqual(firstSnapshot);
    } finally {
      releaseExchange.resolve();
      restoreFetch();
    }
  });

  test("a fresh sign-in cannot create a rollback-ambiguous numeric identity", async () => {
    await saveCredential(copilot, { ...legacyCopilot, accountId: "42" });
    const slotId = getAccountSet(copilot)!.activeAccountId;
    const previous = getAccountCredential(copilot, slotId);
    const restoreFetch = stubCopilotSignIn(42);
    try {
      await expect(runLogin(copilot, {})).rejects.toBeInstanceOf(OAuthLoginRequiredError);
    } finally { restoreFetch(); }
    expect(getAccountSet(copilot)?.accounts.map(row => row.id)).toEqual([slotId]);
    expect(getAccountCredential(copilot, slotId)).toEqual(previous);
  });

  test("refuses a different verified GitHub principal without changing the selected slot", async () => {
    const restoreFirstSignIn = stubCopilotSignIn(42);
    try { await runLogin(copilot, {}); } finally { restoreFirstSignIn(); }
    const slotId = getAccountSet(copilot)!.activeAccountId;
    const previous = getAccountCredential(copilot, slotId);
    const restoreFetch = stubCopilotSignIn(99);
    try {
      await expect(runLogin(copilot, {}, { reauthAccountId: slotId })).rejects.toBeInstanceOf(OAuthReauthIdentityMismatchError);
    } finally {
      restoreFetch();
    }
    expect(getAccountCredential(copilot, slotId)).toEqual(previous);
  });

  test("retains a replacement grant when verification fails after renewal", async () => {
    await saveCredential(copilot, { ...legacyCopilot, accountId: "fixture-login", refresh: expiringGrant });
    const slotId = getAccountSet(copilot)!.activeAccountId;
    const previous = getAccountCredential(copilot, slotId)!;
    const restoreFetch = stubCopilotSignIn(42, true);
    try {
      await expect(refreshGenericAccountWithLock(copilot, slotId, OAUTH_PROVIDERS[copilot], previous))
        .rejects.toThrow(/could not verify github account identity/i);
    } finally { restoreFetch(); }
    const checkpoint = getAccountCredential(copilot, slotId);
    expect(checkpoint).toMatchObject({ refresh: rotatedGrant, access: "", expires: 0, accountId: "fixture-login" });
    expect(checkpoint?.githubCopilotIdentity).toBeUndefined();
  });

  test("refuses a duplicate verified GitHub identity without losing the replacement grant", async () => {
    await saveCredential(copilot, { ...legacyCopilot, accountId: "fixture-login", refresh: expiringGrant });
    const slotId = getAccountSet(copilot)!.activeAccountId;
    const previous = getAccountCredential(copilot, slotId)!;
    const restoreFetch = stubCopilotSignIn(42);
    try {
      await runLogin(copilot, {});
      await expect(refreshGenericAccountWithLock(copilot, slotId, OAUTH_PROVIDERS[copilot], previous))
        .rejects.toBeInstanceOf(OAuthLoginRequiredError);
    } finally {
      restoreFetch();
    }
    const set = getAccountSet(copilot)!;
    expect(set.accounts.find(row => row.id === slotId)?.needsReauth).toBe(true);
    const checkpoint = getAccountCredential(copilot, slotId);
    expect(checkpoint).toMatchObject({ refresh: rotatedGrant, access: "", expires: 0, accountId: "fixture-login" });
    expect(checkpoint?.githubCopilotIdentity).toBeUndefined();
    expect(getAccountCredential(copilot, set.activeAccountId)?.refresh).toBe("synthetic-new-grant");
  });
});
