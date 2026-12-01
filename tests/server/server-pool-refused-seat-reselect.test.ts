import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OcxConfig } from "../../src/types";
import { routeConcreteModel } from "../../src/router";
import { resolveResponsesCodexAuth } from "../../src/server/responses/core-auth";
import type { HandleResponsesOptions } from "../../src/server/responses/core-options";
import { releaseCodexAuthContextProbeLease } from "../../src/codex/auth-context";
import { codexLocalRefusalOf } from "../../src/codex/local-refusal";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearAccountNeedsReauth, markAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { resetSharedPoolBackpressureForTests } from "../../src/routing/probe-lease";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { DataPlaneAdmission } from "../../src/server/auth-cors";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";

// A seat that the final check refuses sent nothing, so the turn can use another seat. Only a turn that is
// free to change seats may do it, and a refusal on the replacement seat is final.

const SEATS = ["seat-reselect-a", "seat-reselect-b", "seat-reselect-c"];
const local: DataPlaneAdmission = { kind: "loopback", source: "loopback" };
let home = "";
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let release: (() => void) | undefined;
let upstreamCalls: string[] = [];

const jwt = (workspace: string) => fakeChatGptJwt({ exp: Math.floor((Date.now() + 86_400_000) / 1000), chatgpt_account_id: workspace,
  "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } });

function poolConfig(): OcxConfig {
  const cfg: OcxConfig = {
    port: 0, defaultProvider: "openai", codexMainAccountHardLock: false, accountPoolStrategy: "quota", autoSwitchThreshold: 0,
    activeCodexAccountId: SEATS[0], creditCodexAccountIds: [],
    codexAccounts: SEATS.map(id => ({ id, email: `${id}@example.test`, isMain: false, plan: "pro" as const })),
    providers: { openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "pool", upstreamWebsocket: false } },
  };
  for (const id of SEATS) {
    clearAccountNeedsReauth(id);
    saveCodexAccountCredential(id, { accessToken: jwt(`workspace-${id}`), refreshToken: `refresh-${id}`,
      chatgptAccountId: `workspace-${id}`, expiresAt: Date.now() + 86_400_000 });
  }
  return cfg;
}

interface Run { result: Awaited<ReturnType<typeof resolveResponsesCodexAuth>>; resolved: string[] }

/**
 * Resolves one Luna turn. The seat each resolution selects is marked as needing reauthentication while the
 * first `refuse` resolutions run, which is the state the final check then refuses it for.
 */
async function resolve(cfg: OcxConfig, intent: "ordinary-only" | "reserve-only", refuse: number,
  bound: { uploads?: boolean; turnState?: boolean; seat?: string } = {}): Promise<Run> {
  const resolved: string[] = [];
  const options: HandleResponsesOptions = {
    admission: local, poolCapacityIntent: intent,
    onCodexAuthContextResolved: ctx => {
      if (ctx?.kind !== "pool") return;
      resolved.push(ctx.accountId);
      if (resolved.length <= refuse) markAccountNeedsReauth(ctx.accountId);
    },
  };
  const route = routeConcreteModel(cfg, "openai/gpt-6-luna");
  if (bound.seat) route.codexAccountId = bound.seat;
  const result = await resolveResponsesCodexAuth(new Request("http://localhost/v1/responses"), cfg, route, options,
    false, bound.uploads === true, undefined, bound.turnState === true);
  if (result.ok) releaseCodexAuthContextProbeLease(result.authCtx);
  return { result, resolved };
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME; previousCodexHome = process.env.CODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-seat-reselect-"));
  process.env.OPENCODEX_HOME = home; process.env.CODEX_HOME = home;
  const acl = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  setIcaclsRunnerForTests(() => acl); setAsyncIcaclsRunnerForTests(async () => acl);
  release = acquireOwnedSpendHome();
  clearAccountQuota(); clearCodexUpstreamHealth(); clearThreadAccountMap(); clearPoolRotationState(); resetQuotaQueryBackoffForTests();
  upstreamCalls = [];
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    upstreamCalls.push(String(input instanceof Request ? input.url : input));
    throw new Error("a refused seat must not send anything");
  }, { preconnect() {} }));
});
afterEach(async () => {
  mock.restore(); resetSharedPoolBackpressureForTests(); release?.(); release = undefined;
  clearAccountQuota(); clearCodexUpstreamHealth(); clearThreadAccountMap(); clearPoolRotationState(); resetQuotaQueryBackoffForTests();
  for (const id of SEATS) clearAccountNeedsReauth(id);
  await flushConfigDirHardeningForTests(); setIcaclsRunnerForTests(null); setAsyncIcaclsRunnerForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
  removeTreeWithRetry(home);
});

describe("a seat the final check refuses before anything is sent", () => {
  // Old code answered a local 401 although two healthy seats were left.
  test("is replaced by another seat instead of ending the turn", async () => {
    const cfg = poolConfig();
    // Known quota keeps selection from probing usage, so any fetch here would be a turn send.
    for (const id of SEATS) updateAccountQuota(id, 10, Date.now() + 86_400_000);
    const { result, resolved } = await resolve(cfg, "ordinary-only", 1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(resolved).toHaveLength(2);
    expect(resolved[1]).not.toBe(resolved[0]);
    expect(result.authCtx).toMatchObject({ kind: "pool", accountId: resolved[1] });
    expect(result.headers.get("chatgpt-account-id")).toBe(`workspace-${resolved[1]}`);
    expect(upstreamCalls).toEqual([]);
  });

  test("on Luna Reserve is replaced by another Reserve seat", async () => {
    const cfg = poolConfig();
    for (const id of SEATS) updateAccountQuota(id, 100, Date.now() + 86_400_000);
    const { result, resolved } = await resolve(cfg, "reserve-only", 1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(resolved).toHaveLength(2);
    expect(resolved[1]).not.toBe(resolved[0]);
    expect(result.authCtx).toMatchObject({ kind: "pool", accountId: resolved[1], poolReserve: true });
  });

  test("a turn with no refusal selects once and stays on its seat", async () => {
    const { result, resolved } = await resolve(poolConfig(), "ordinary-only", 0);
    expect(result.ok).toBe(true);
    expect(resolved).toHaveLength(1);
    if (result.ok) expect(result.authCtx).toMatchObject({ accountId: resolved[0] });
  });

  test("tries one replacement only, and the replacement's own refusal is the answer", async () => {
    const { result, resolved } = await resolve(poolConfig(), "ordinary-only", 2);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(resolved).toHaveLength(2);
    expect(result.response.status).toBe(401);
    expect(codexLocalRefusalOf(result.response)).toBe("needs-reauthentication");
  });

  test("with no other seat keeps the first seat's refusal rather than a no-credential answer", async () => {
    const cfg = poolConfig();
    cfg.codexAccounts = cfg.codexAccounts!.slice(0, 1);
    const { result, resolved } = await resolve(cfg, "ordinary-only", 1);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(resolved).toHaveLength(1);
    expect(codexLocalRefusalOf(result.response)).toBe("needs-reauthentication");
  });

  // Each of these binds the turn to the seat that serves it, so the refusal stands and nothing is re-selected.
  test.each([
    ["an uploaded file", { uploads: true }],
    ["account-bound turn state", { turnState: true }],
    ["an explicitly selected account", { seat: SEATS[0] }],
  ])("is not replaced for %s", async (_label, bound) => {
    const { result, resolved } = await resolve(poolConfig(), "ordinary-only", 1, bound);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(resolved).toHaveLength(1);
    expect(codexLocalRefusalOf(result.response)).toBeDefined();
  });
});
