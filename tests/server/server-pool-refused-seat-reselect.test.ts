import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as authContext from "../../src/codex/auth-context";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OcxConfig } from "../../src/types";
import { routeConcreteModel } from "../../src/router";
import { resolveResponsesCodexAuth } from "../../src/server/responses/core-auth";
import type { HandleResponsesOptions } from "../../src/server/responses/core-options";
import { releaseCodexAuthContextProbeLease, CodexPoolAuthenticationError } from "../../src/codex/auth-context";
import { codexLocalRefusalOf } from "../../src/codex/local-refusal";
import { readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { getThreadAffinity, handOffThreadAffinityGeneration } from "../../src/codex/routing/thread-affinity";
import { createResponsesEffects } from "../../src/server/responses/response-effects";
import { noteCodexSelectionAffinity, type RequestLogContext } from "../../src/server/request-log";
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
  bound: { uploads?: boolean; turnState?: boolean; seat?: string; thread?: string; refresh?: boolean } = {}): Promise<Run> {
  const resolved: string[] = [];
  const options: HandleResponsesOptions = {
    admission: local, poolCapacityIntent: intent,
    onCodexAuthContextResolved: ctx => {
      if (ctx?.kind !== "pool") return;
      resolved.push(ctx.accountId);
      if (resolved.length <= refuse) markAccountNeedsReauth(ctx.accountId);
      // A token refresh between selection and the final check: a new credential generation, with the
      // conversation's binding handed to it the way a shared refresh does.
      if (bound.refresh && resolved.length === 1) {
        const from = readCodexAccountRecord(ctx.accountId)!.generation;
        saveCodexAccountCredential(ctx.accountId, { accessToken: jwt(`workspace-${ctx.accountId}`), refreshToken: `refresh-${ctx.accountId}`,
          chatgptAccountId: `workspace-${ctx.accountId}`, expiresAt: Date.now() + 86_400_000 });
        handOffThreadAffinityGeneration(ctx.accountId, from, from + 1);
      }
    },
  };
  const route = routeConcreteModel(cfg, "openai/gpt-6-luna");
  if (bound.seat) route.codexAccountId = bound.seat;
  const headers = bound.thread ? { "thread-id": bound.thread, "session-id": bound.thread } : undefined;
  const result = await resolveResponsesCodexAuth(new Request("http://localhost/v1/responses", { headers }), cfg, route, options,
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

describe("a thread bound to a seat", () => {
  const thread = "reselect-thread";
  // The account the thread is bound to under the key and quota lane the selection reports.
  const boundSeat = (ctx: authContext.CodexAuthContext) => {
    const { affinityKey, quotaScope } = ctx as { affinityKey?: string; quotaScope?: Parameters<typeof getThreadAffinity>[1] };
    return getThreadAffinity(affinityKey!, quotaScope)?.accountId;
  };

  // The seat is still eligible: its token refreshed between selection and the final check, and affinity follows a refresh.
  test("keeps its seat when only the credential generation changed", async () => {
    const cfg = poolConfig();
    for (const id of SEATS) updateAccountQuota(id, 10, Date.now() + 86_400_000);
    const { result, resolved } = await resolve(cfg, "ordinary-only", 0, { thread, refresh: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(resolved).toHaveLength(2);
    expect(resolved[1]).toBe(resolved[0]);
    expect(result.authCtx).toMatchObject({ kind: "pool", accountId: resolved[0] });
    expect(boundSeat(result.authCtx)).toBe(resolved[0]);
  });

  test("follows a replacement only after the replaced turn completes, and the log names the refusal", async () => {
    const cfg = poolConfig();
    SEATS.forEach((id, index) => updateAccountQuota(id, 10 + index * 20, Date.now() + 86_400_000));
    const first = await resolve(cfg, "ordinary-only", 1, { thread });
    expect(first.result.ok).toBe(true);
    if (!first.result.ok) return;
    const [refused, replacement] = first.resolved as [string, string];
    expect(replacement).not.toBe(refused);
    // Selecting the replacement does not bind the thread to it.
    expect(boundSeat(first.result.authCtx)).not.toBe(replacement);

    const logCtx: RequestLogContext = { provider: "openai", model: "gpt-6-luna" };
    noteCodexSelectionAffinity(logCtx, first.result.authCtx, cfg);
    expect(logCtx).toMatchObject({ affinity: "detour", affinityReason: "unusable", seatRefusal: "needs-reauthentication" });

    const effects = createResponsesEffects(
      { options: {}, req: new Request("http://localhost/v1/responses"), config: cfg },
      { authCtx: first.result.authCtx } as never,
      { parsed: {} as never, poolAffinityKey: null, route: routeConcreteModel(cfg, "openai/gpt-6-luna"), substituteMainCredential: false },
      { routedCompaction: false },
    );
    if (effects instanceof Response) throw new Error("effects refused");
    effects.notifyResponseComplete({ status: "completed", model: "gpt-6-luna", output: [] });
    expect(boundSeat(first.result.authCtx)).toBe(replacement);

    // The replacement now carries the most usage, so a thread that was not bound to it would be sent to the third seat.
    updateAccountQuota(replacement, 90, Date.now() + 86_400_000);
    const next = await resolve(cfg, "ordinary-only", 0, { thread });
    expect(next.result.ok).toBe(true);
    expect(next.resolved).toEqual([replacement]);
  });

  test("is not bound to the replacement when the replaced turn never completes", async () => {
    const cfg = poolConfig();
    for (const id of SEATS) updateAccountQuota(id, 10, Date.now() + 86_400_000);
    const { result, resolved } = await resolve(cfg, "ordinary-only", 1, { thread });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(resolved).toHaveLength(2);
    expect(boundSeat(result.authCtx)).not.toBe(resolved[1]);
  });

  test("releases a replacement whose credential cannot be materialized and never reports it as resolved", async () => {
    const cfg = poolConfig();
    for (const id of SEATS) updateAccountQuota(id, 10, Date.now() + 86_400_000);
    const real = authContext.materializeCodexUpstreamAuthAsync;
    let materialized = 0;
    spyOn(authContext, "materializeCodexUpstreamAuthAsync").mockImplementation(async (...args) => {
      if (++materialized === 2) throw new CodexPoolAuthenticationError("replacement credential unavailable", { refusal: "pool-no-usable-credential" });
      return real(...args);
    });
    const released: string[] = [];
    const realRelease = authContext.releaseCodexAuthContextProbeLease;
    spyOn(authContext, "releaseCodexAuthContextProbeLease").mockImplementation(ctx => {
      if (ctx?.kind === "pool") released.push(ctx.accountId);
      realRelease(ctx);
    });
    const { result, resolved } = await resolve(cfg, "ordinary-only", 1, { thread });
    expect(materialized).toBe(2);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(codexLocalRefusalOf(result.response)).toBe("needs-reauthentication");
    expect(resolved).toHaveLength(1);
    // The refused seat and the replacement each give their lease back; only the first was ever reported.
    expect(new Set(released).size).toBe(2);
    expect(released.filter(id => id !== resolved[0])).not.toHaveLength(0);
  });
});
