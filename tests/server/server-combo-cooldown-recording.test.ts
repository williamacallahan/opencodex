import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearComboSelectionState } from "../../src/combos/resolve";
import * as resolveModule from "../../src/combos/resolve";
import { advanceComboAfterFailure, pickComboTarget } from "../../src/combos/resolve";
import { clearComboTargetCooldowns, coolComboTarget, isComboTargetInCooldown, reconcileComboTargetCooldowns } from "../../src/combos/failover";
import { admitWorkflowTurn, DEFAULT_WORKFLOW_BUDGET_POLICY, resetWorkflowBudgetsForTest, workflowBudgetSnapshot } from "../../src/lib/workflow-budget";
import { bindWorkflowBudgetConfig } from "../../src/lib/workflow-budget-config";
import type { RequestLogContext } from "../../src/server/request-log";
import { createInferenceSendBudget } from "../../src/server/inference/context";
import { configureSharedSpendLedger, spendPolicyFromConfig, parseSpendJournalRecord, SPEND_LEDGER_JOURNAL_FILENAME } from "../../src/lib/spend-reservation-ledger";
import { captureConfigGeneration, reconcileStateGeneration, type GenerationContext } from "../../src/lib/state-store-sweeper";
import { listLiveComboTargetKeys } from "../../src/combos/types";
import "../../src/lib/state-store-registrations";
import { providerRequestPacingStatus, resetProviderRequestPacingForTest, setProviderRequestPacingRuntimeForTest } from "../../src/providers/request-pacing";
import { sleepWithAbort } from "../../src/lib/upstream-retry";
import { INTERNAL_DEADLINE_MS, SERVER_BUDGET_MS } from "../helpers/test-budget";
import { MistralBudgetPacer, resolveMistralTransport } from "../../src/providers/mistral-transport";
import { handleResponses } from "../../src/server/responses";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import * as atomicWrite from "../../src/config/atomic-write";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { assertQuotaFixtureDrained, resetQuotaFixtureDrainForTests } from "../helpers/quota-fixture-drain";
import { QUOTA_TEARDOWN_HOOK_MS, settleQuotaProducers, teardownQuotaFixture, type QuotaSettlement } from "../helpers/quota-settlement";
import { clearResponseStateForTests, flushResponseState } from "../../src/responses/state";
import { chatSuccess, responsesSuccess } from "../helpers/combo-failover-upstream";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearCodexUpstreamHealth, clearCodexUpstreamHealthForAccount, getCodexQuotaHealthSnapshot, recordCodexUpstreamOutcome } from "../../src/codex/routing";
import { clearAccountQuota, flushQuotaObservationsForTests, setAccountQuotaFromParsed, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import {
  CodexAccountCooldownError, CodexMainAccountHardLockError, CodexMainAccountCreditsOffError,
  CodexPoolAccountCreditsOffError, CodexReserveUnavailableError, CodexReserveHelperUnsupportedError,
  CodexRecoveryWithheldError, cooldownErrorResponse,
} from "../../src/codex/auth-context";
import { isCodexAccountCooldownResponse } from "../../src/codex/account-cooldown-response";
import { consumeComboFailure } from "../../src/server/responses/core-combo-failure";
import { mapCodexAuthContextErrorToResponse } from "../../src/server/responses/codex-auth-error";
import { finalizeAccountLease } from "../../src/server/responses/core-lifetime";

/** The Responses mapping every combo child's local auth refusal goes through. */
function localRefusal(error: CodexAccountCooldownError, now: number): Response {
  const response = mapCodexAuthContextErrorToResponse(error, { now });
  if (!response) throw new Error("cooldown errors always map to a response");
  return response;
}

type HandleOptions = NonNullable<Parameters<typeof handleResponses>[3]>;
const pendingTurns: Response[] = [];
function trackTurn(response: Response): Response { pendingTurns.push(response); return response; }
function takeSpendHome(): void { release ??= acquireOwnedSpendHome(); }
function provider(adapter: string, url: string, apiKey: string): OcxConfig["providers"][string] {
  return { adapter, baseUrl: url, apiKey, allowPrivateNetwork: true };
}
function serve(handler: (request: Request) => Response | Promise<Response>) {
  upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  return upstream;
}
function baseUrl(server: ReturnType<typeof Bun.serve>): string {
  return `${server.url.toString().replace(/\/$/, "")}/v1`;
}
function comboConfig(
  providers: OcxConfig["providers"],
  targets = Object.keys(providers).map((name, index) => ({ provider: name, model: `m${index + 1}` })),
  extra: Partial<NonNullable<OcxConfig["combos"]>[string]> = {},
): OcxConfig {
  return { port: 0, defaultProvider: Object.keys(providers)[0]!, providers, combos: { free: { strategy: "failover", targets, ...extra } } };
}
async function post(
  config: OcxConfig,
  raw: Record<string, unknown> = {},
  options: HandleOptions = {},
  headers: Record<string, string> = {},
): Promise<Response> {
  takeSpendHome();
  return trackTurn(await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model: "combo/free", input: "hello", stream: false, ...raw }),
  }), config, { model: "", provider: "" }, options));
}

let home = "";
let previous: string | undefined;
let codex: IsolatedCodexHome | undefined;
let release: (() => void) | undefined;
let upstream: ReturnType<typeof Bun.serve> | undefined;
const target = { provider: "a", model: "m1" };
function removalContext(): GenerationContext {
  return { generation: captureConfigGeneration() + 1, providerNames: new Set(["a"]),
    comboIds: new Set(["free"]), comboTargets: new Set(), codexAccountIds: new Set(),
    oauthAccountKeys: new Set(), configRoots: new Set([home]) };
}
function config(baseUrl = "http://127.0.0.1:1/v1"): OcxConfig {
  return { port: 0, defaultProvider: "a",
    providers: { a: { adapter: "openai-chat", baseUrl, apiKey: "synthetic-key", allowPrivateNetwork: true } },
    combos: { free: { strategy: "failover", targets: [target], cooldownMs: 100, waitForCooldownMs: 1000 } } };
}
function setupComboFixture(): void {
  assertQuotaFixtureDrained();
  const prevHome = process.env.OPENCODEX_HOME;
  const nextHome = nodeFs.mkdtempSync(join(tmpdir(), "ocx-combo-recording-"));
  previous = prevHome;
  home = nextHome;
  process.env.OPENCODEX_HOME = nextHome;
  codex = installIsolatedCodexHome("ocx-combo-recording-codex-");
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearResponseStateForTests();
}
async function teardownComboFixture(settle?: () => Promise<QuotaSettlement>): Promise<void> {
  const caseHome = home;
  const casePrevious = previous;
  const codexHome = codex;
  home = "";
  previous = undefined;
  codex = undefined;
  if (!caseHome) return;
  try {
    for (const turn of pendingTurns.splice(0)) {
      if (turn.bodyUsed || !turn.body || turn.body.locked) continue;
      try { await turn.body.cancel(); } catch { /* a turn the test already drained may refuse cancel; cleanup continues */ }
    }
    await upstream?.stop(true);
    upstream = undefined;
    await flushResponseState();
    clearResponseStateForTests();
    release?.();
    release = undefined;
    clearComboSelectionState();
    clearComboTargetCooldowns();
    resetProviderRequestPacingForTest();
  } finally {
    // Any case that records quota observations or clears the quota cache queues a debounced write into this home. The
    // shared teardown joins it under a deadline inside the hook budget, restores the environment whatever happens, and
    // removes the home only after a clean settlement; a stalled write keeps the home and fails with its reason.
    await teardownQuotaFixture({
      removeDirs: [caseHome],
      codexHome,
      ...(settle ? { settle } : {}),
      restore: () => {
        if (casePrevious === undefined) delete process.env.OPENCODEX_HOME;
        else process.env.OPENCODEX_HOME = casePrevious;
      },
    });
  }
}
beforeEach(() => setupComboFixture());
afterEach(() => teardownComboFixture(), QUOTA_TEARDOWN_HOOK_MS);

test("control: a forced settlement timeout makes the next case refuse before OPENCODEX_HOME changes", async () => {
  const timedOutHome = home;
  const priorHome = previous;
  const timedOutCodex = codex!;
  const realWrite = atomicWrite.atomicWriteFileAsync;
  let releaseWrite!: () => void;
  const held = new Promise<void>(resolve => { releaseWrite = resolve; });
  let writeStarted!: () => void;
  const writing = new Promise<void>(resolve => { writeStarted = resolve; });
  const writeSpy = spyOn(atomicWrite, "atomicWriteFileAsync").mockImplementation(async (...args: Parameters<typeof realWrite>) => {
    writeStarted();
    await held;
    return realWrite(...args);
  });
  let mkdtempSpy: ReturnType<typeof spyOn> | undefined;
  // A held write needs the async publisher; Windows hardening publishes synchronously and cannot be held.
  atomicWrite.setWindowsHardeningForTests(false);
  try {
    setAccountQuotaFromParsed("held-write", { weeklyPercent: 10 });
    const failed = teardownComboFixture(() => settleQuotaProducers(300));
    await writing;
    await expect(failed).rejects.toThrow(/did not settle within 300ms/);
    expect(nodeFs.existsSync(timedOutHome)).toBe(true);
    expect(process.env.OPENCODEX_HOME).toBe(priorHome);

    mkdtempSpy = spyOn(nodeFs, "mkdtempSync");
    expect(() => setupComboFixture()).toThrow(/previous case left quota producers running/);
    expect(mkdtempSpy).not.toHaveBeenCalled();
    expect(process.env.OPENCODEX_HOME).toBe(priorHome);
    expect(home).toBe("");
    expect(codex).toBeUndefined();

    // Cases that never received a home skip teardownQuotaFixture so they do not mask the refusal or touch the kept home.
    await expect(teardownComboFixture()).resolves.toBeUndefined();
    expect(nodeFs.existsSync(timedOutHome)).toBe(true);
    expect(process.env.OPENCODEX_HOME).toBe(priorHome);
  } finally {
    mkdtempSpy?.mockRestore();
    releaseWrite();
    await settleQuotaPersistenceForTests();
    atomicWrite.setWindowsHardeningForTests(null);
    writeSpy.mockRestore();
    resetQuotaFixtureDrainForTests();
    process.env.OPENCODEX_HOME = timedOutHome;
    home = timedOutHome;
    previous = priorHome;
    codex = timedOutCodex;
  }
});
test("an in-flight cooldown retry cannot initiate an opt-in reprobe", async () => {
  let hits = 0;
  const server = serve(() => {
    hits += 1;
    return hits === 1
      ? Response.json({ error: { message: "rate limited" } }, {
        status: 429, headers: { "retry-after": "2" },
      })
      : chatSuccess("unexpected immediate retry", "m1");
  });
  const cfg = comboConfig({ a: provider("openai-chat", baseUrl(server), "synthetic-key") }, [target], {
    cooldownReprobe: { enabled: true, intervalMs: 1000 }, waitForCooldownMs: 100,
  });
  const response = await post(cfg);
  await response.text();
  expect(response.status).toBe(429);
  expect(hits).toBe(1);
  expect(isComboTargetInCooldown("free", target)).toBe(true);
});

test("a local Codex pool cooldown uses capped target backoff and permits account recovery", async () => {
  let now = 1_800_000_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const nativeFetch = spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json(responsesSuccess("recovered", "gpt-5.6-terra")));
  setIcaclsRunnerForTests(() => ({ success: true, exitCode: 0, timedOut: false, stdout: "" }));
  setAsyncIcaclsRunnerForTests(async () => ({ success: true, exitCode: 0, timedOut: false, stdout: "" }));
  const accountId = "combo-local-cooldown";
  const codexTarget = { provider: "openai", model: "gpt-5.6-terra" };
  const cfg = comboConfig({ openai: {
    adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
    authMode: "forward", codexAccountMode: "pool",
  } }, [codexTarget], { cooldownMs: 3_600_000, waitForCooldownMs: 0 });
  cfg.codexAccounts = [{ id: accountId, email: "cooldown@example.test", isMain: false }];
  cfg.activeCodexAccountId = accountId;
  cfg.autoSwitchThreshold = 0;
  clearCodexUpstreamHealth();
  try {
    saveCodexAccountCredential(accountId, {
      accessToken: "synthetic-cooldown-access", refreshToken: "synthetic-cooldown-refresh",
      expiresAt: now + 86_400_000, chatgptAccountId: "synthetic-cooldown-account",
    });
    setAccountQuotaFromParsed(accountId, { weeklyPercent: 10 });
    recordCodexUpstreamOutcome(cfg, accountId, 429, { now, retryAfter: "84692", modelId: codexTarget.model });
    const health = getCodexQuotaHealthSnapshot(accountId, "shared");
    const refused = await post(cfg);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("84692");
    await refused.text();
    expect(nativeFetch).not.toHaveBeenCalled();
    expect(getCodexQuotaHealthSnapshot(accountId, "shared")).toEqual(health);
    expect(isComboTargetInCooldown("free", codexTarget, now + 599_999)).toBe(true);
    expect(isComboTargetInCooldown("free", codexTarget, now + 600_000)).toBe(false);
    // Model the operator's existing account recovery action, without clearing combo state.
    clearCodexUpstreamHealthForAccount(accountId);
    now += 600_001;
    const recovered = await post(cfg);
    expect(recovered.status).toBe(200);
    expect(await recovered.text()).toContain("recovered");
    expect(nativeFetch).toHaveBeenCalledTimes(1);
  } finally {
    nativeFetch.mockRestore();
    clock.mockRestore();
    clearAccountQuota(accountId);
    await flushQuotaObservationsForTests();
    clearCodexUpstreamHealth();
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
  }
});

for (const [seconds, recordedMs] of [[84692, 84_692_000], [172800, 86_400_000]] as const) {
test(`an upstream 429 with the local refusal's wire shape honors Retry-After ${seconds} up to 24h`, async () => {
  const now = 1_800_000_000_000;
  const clock = spyOn(Date, "now").mockReturnValue(now);
  let hits = 0;
  const server = serve(() => {
    hits++;
    // Even a response minted in this process loses provenance across HTTP. A header cannot
    // recover it: this mimics both the ordinary refusal body and a claimed local marker.
    const response = cooldownErrorResponse(new CodexAccountCooldownError("synthetic-upstream", now + seconds * 1000), now);
    response.headers.set("x-opencodex-local-codex-cooldown", "true");
    return response;
  });
  try {
    const cfg = comboConfig({ a: provider("openai-responses", baseUrl(server), "synthetic-key") }, [target], {
      cooldownMs: 1000, waitForCooldownMs: 0,
    });
    const response = await post(cfg);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe(String(seconds));
    await response.text();
    expect(hits).toBe(1);
    expect(isComboTargetInCooldown("free", target, now + recordedMs - 1)).toBe(true);
    expect(isComboTargetInCooldown("free", target, now + recordedMs)).toBe(false);
  } finally {
    clock.mockRestore();
  }
});
}

test("local cooldown provenance survives reconstruction but cannot be copied from wire metadata", async () => {
  const now = 1_800_000_000_000;
  const local = localRefusal(new CodexAccountCooldownError("synthetic-local", now + 84_692_000), now);
  local.headers.set("x-codex-primary-reset-at", String((now + 84_692_000) / 1000));
  expect(isCodexAccountCooldownResponse(local)).toBe(true);
  const copy = new Response(await local.clone().text(), { status: local.status, headers: local.headers });
  expect(isCodexAccountCooldownResponse(copy)).toBe(false);
  const copied = await consumeComboFailure(copy, undefined, now);
  expect(isCodexAccountCooldownResponse(copied.response)).toBe(false);
  expect(copied.retryAfter).toBe("84692");
  const consumed = await consumeComboFailure(local, undefined, now);
  expect(isCodexAccountCooldownResponse(consumed.response)).toBe(true);
  expect(consumed.retryAfter).toBe("84692");
  expect(consumed.resetAt).toEqual([String((now + 84_692_000) / 1000)]);
  expect(consumed.response.headers.get("retry-after")).toBe("84692");
  const reconstructed = await consumeComboFailure(consumed.response, undefined, now);
  expect(isCodexAccountCooldownResponse(reconstructed.response)).toBe(true);
  await copied.response.text();
  await reconstructed.response.text();
});

test("a late local refusal keeps its provenance through the retained-compaction lease wrapper", async () => {
  // Retained compaction v2 delivers every child response through finalizeAccountLease. A refusal
  // minted after admission (for example during pacing) must still reach combo recording as local.
  const now = 1_800_000_000_000;
  let released = 0;
  const local = localRefusal(new CodexAccountCooldownError("synthetic-late", now + 84_692_000), now);
  const delivered = finalizeAccountLease(local, () => { released++; });
  expect(delivered).not.toBe(local);
  expect(isCodexAccountCooldownResponse(delivered)).toBe(true);
  const consumed = await consumeComboFailure(delivered, undefined, now);
  expect(isCodexAccountCooldownResponse(consumed.response)).toBe(true);
  expect(consumed.retryAfter).toBe("84692");
  await consumed.response.text();
  expect(released).toBe(1);
});

for (const policy of [
  () => new CodexMainAccountHardLockError(1_800_084_692_000),
  () => new CodexMainAccountCreditsOffError(1_800_084_692_000),
  () => new CodexPoolAccountCreditsOffError("synthetic-policy", 1_800_084_692_000),
  () => new CodexReserveUnavailableError(),
  () => new CodexReserveHelperUnsupportedError(),
  () => new CodexRecoveryWithheldError("synthetic-policy", 1_800_084_692_000),
  () => new (class FuturePolicyError extends CodexAccountCooldownError {})("synthetic-policy", 1_800_084_692_000),
]) {
  test(`${policy().constructor.name} keeps its refusal behavior without ordinary cooldown provenance`, async () => {
    const now = 1_800_000_000_000;
    const error = policy();
    const response = localRefusal(error, now);
    expect(response.status).toBe(429);
    expect(isCodexAccountCooldownResponse(response)).toBe(false);
    const reserve = error instanceof CodexReserveUnavailableError;
    expect(response.headers.get("retry-after")).toBe(reserve ? null : "84692");
    if (error instanceof CodexMainAccountHardLockError) {
      expect(await response.clone().json()).toMatchObject({ error: {
        type: "usage_limit_reached", code: "usage_limit_reached", resets_at: 1_800_084_692,
      } });
    }
    const consumed = await consumeComboFailure(response, undefined, now);
    expect(isCodexAccountCooldownResponse(consumed.response)).toBe(false);
    expect(consumed.retryAfter).toBe(reserve ? undefined : "84692");
    if (error instanceof CodexMainAccountHardLockError) expect(consumed.upstreamCode).toBe("usage_limit_reached");
    await consumed.response.text();
  });
}

test("cooldown recording distinguishes a successful write from a stale removed writer", () => {
  expect(coolComboTarget("free", target, { cooldownMs: 1000 })).toBe(true);
  reconcileComboTargetCooldowns(removalContext());
  expect(isComboTargetInCooldown("free", target)).toBe(true);
  expect(coolComboTarget("free", target, { cooldownMs: 1000 })).toBe(false);
});
test("advance reports only the current failure's committed cooldown", () => {
  const cfg = config();
  const pick = pickComboTarget(cfg, "free")!;
  expect(pick).not.toBeNull();
  const recorded: string[] = [];
  advanceComboAfterFailure(cfg, pick, { cooldownScope: "target", onTargetCooled: t => recorded.push(t.model) });
  expect(recorded).toEqual(["m1"]);
  recorded.length = 0;
  reconcileComboTargetCooldowns(removalContext());
  advanceComboAfterFailure(cfg, pick, { cooldownScope: "target", onTargetCooled: t => recorded.push(t.model) });
  expect(recorded).toEqual([]);
  expect(isComboTargetInCooldown("free", target)).toBe(true);
});
test("a pool account's 429 cools nothing at the combo layer, other failures still cool the target", () => {
  const cfg = config();
  const account = { failedAccount: "anthropic-p2e22d0" };
  const cool = (options: Parameters<typeof advanceComboAfterFailure>[2]): boolean => {
    clearComboTargetCooldowns();
    advanceComboAfterFailure(cfg, pickComboTarget(cfg, "free")!, { cooldownScope: "target", ...options });
    return isComboTargetInCooldown("free", target);
  };
  // The outage's own header, attributed to one account of a pool.
  expect(cool({ status: 429, retryAfter: "318747", ...account })).toBe(false);
  // Unknown account: nothing else holds the target back, so the target cooldown still must.
  expect(cool({ status: 429, retryAfter: "318747" })).toBe(true);
  // A genuine target-level failure is not the account's fault and cools as it always did.
  expect(cool({ status: 503, ...account })).toBe(true);
  expect(cool({ status: 410, code: "model_not_found", ...account })).toBe(true);
  // Provider-scoped evidence (a rejected credential) outranks the account attribution.
  expect(cool({ status: 429, cooldownScope: "provider", ...account })).toBe(true);
});
async function awaitWithSettledAndDeadline(
  ready: Promise<void>,
  settled: Promise<void>,
  settledMessage: string,
  timeoutMessage: string,
  timeoutMs = INTERNAL_DEADLINE_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">(resolve => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const outcome = await Promise.race([
      ready.then(() => "ready" as const),
      settled.then(() => "settled" as const),
      timedOut,
    ]);
    if (outcome === "settled") throw new Error(settledMessage);
    if (outcome === "timeout") throw new Error(`${timeoutMessage} within ${timeoutMs} ms`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function spyFirstCooldownSleep(
  shouldGate: () => boolean,
  onSleepEntered: () => void,
  waitBeforeWake: Promise<void>,
  wakeDelayMs?: (actualDelayMs: number) => number,
) {
  const origPick = resolveModule.pickComboTargetWithWait;
  let gated = false;
  return spyOn(resolveModule, "pickComboTargetWithWait").mockImplementation((cfg, comboId, opts) => {
    if (opts.sleep || opts.waitForCooldownMs === 0) return origPick(cfg, comboId, opts);
    return origPick(cfg, comboId, {
      ...opts,
      sleep: async (delayMs, signal) => {
        if (!gated && shouldGate()) {
          gated = true;
          onSleepEntered();
          if (signal?.aborted) throw signal.reason;
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(signal!.reason);
            signal?.addEventListener("abort", onAbort, { once: true });
            void waitBeforeWake.then(() => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            });
          });
          const remainingDelay = wakeDelayMs ? wakeDelayMs(delayMs) : delayMs;
          if (remainingDelay > 0) await sleepWithAbort(remainingDelay, signal);
          return;
        }
        await sleepWithAbort(delayMs, signal);
      },
    });
  });
}

for (const phase of ["cooldown", "queued", "provider removal while queued", "redirected provider removal"] as const) test.each([true, false])(`a ${phase} retry requires uninterrupted target membership (replaced: %s)`, async replaced => {
  let sends = 0;
  const server = serve(() => ++sends === 1
    ? Response.json({ error: { message: "first target unavailable" } }, { status: 503, headers: { "x-should-retry": "false" } })
    : chatSuccess("retry served", "m1"));
  const cfg = config(baseUrl(server));
  const physical = phase === "redirected provider removal" ? "b" : "a";
  if (physical === "b") {
    cfg.providers.b = { ...cfg.providers.a!, models: ["m2"] };
    cfg.blockedModelRedirects = { "a/m1": "b/m2" };
  }
  if (phase === "cooldown") {
    cfg.combos!.free!.cooldownMs = 5_000;
    cfg.combos!.free!.waitForCooldownMs = 10_000;
  } else {
    cfg.combos!.free!.cooldownMs = 0;
    cfg.providers[physical]!.requestPacing = { enabled: true, minIntervalMs: 5_000 };
  }
  const live = () => ({ ...removalContext(), providerNames: new Set(Object.keys(cfg.providers)), comboTargets: listLiveComboTargetKeys(cfg) });
  reconcileStateGeneration(live());
  const enteredPhase = Promise.withResolvers<void>();
  const releasePhase = Promise.withResolvers<void>();
  const abort = new AbortController();
  let pickSpy: ReturnType<typeof spyOn> | undefined;
  if (phase === "cooldown") {
    pickSpy = spyFirstCooldownSleep(
      () => sends >= 1 && isComboTargetInCooldown("free", target),
      () => enteredPhase.resolve(),
      releasePhase.promise,
      () => 0,
    );
  } else {
    let pacingNow = Date.now();
    setProviderRequestPacingRuntimeForTest({
      now: () => pacingNow,
      setTimer(callback, delayMs) {
        const handle: { timer?: ReturnType<typeof setTimeout>; cancelled: boolean } = { cancelled: false };
        const arm = () => {
          if (handle.cancelled) return;
          pacingNow += delayMs;
          handle.timer = setTimeout(callback, 0);
        };
        if (sends >= 1 && providerRequestPacingStatus(physical, cfg.providers[physical]!).queued > 0) {
          enteredPhase.resolve();
          void releasePhase.promise.then(arm);
        } else {
          arm();
        }
        return handle;
      },
      clearTimer(handle) {
        const entry = handle as { timer?: ReturnType<typeof setTimeout>; cancelled: boolean } | undefined;
        if (!entry) return;
        entry.cancelled = true;
        if (entry.timer) clearTimeout(entry.timer);
      },
      enqueueMicrotask: queueMicrotask,
    });
  }
  const pending = post(cfg, {}, { abortSignal: abort.signal });
  const pendingSettled = pending.then(() => undefined, () => undefined);
  try {
    await awaitWithSettledAndDeadline(
      enteredPhase.promise,
      pendingSettled,
      `request settled before the retry reached ${phase}`,
      `retry did not reach ${phase}`,
    );
    if (replaced) reconcileStateGeneration(physical === "b" ? { ...live(), providerNames: new Set(["a"]) }
      : { ...removalContext(), ...(phase === "provider removal while queued" && { providerNames: new Set<string>() }) });
    reconcileStateGeneration(live());
    releasePhase.resolve();
    const response = await pending;
    expect(response.status).toBe(replaced ? 503 : 200);
    expect(await response.text()).toContain(replaced ? "first target unavailable" : "retry served");
    expect(sends).toBe(replaced ? 1 : 2);
  } finally {
    releasePhase.resolve();
    abort.abort();
    pickSpy?.mockRestore();
    resetProviderRequestPacingForTest();
    await Promise.allSettled([pending]);
  }
}, SERVER_BUDGET_MS);

test.each([[false, false], [false, true], [true, false], [true, true]])("Mistral charges only dispatched sends after its transport wait (enforced: %s, replaced: %s)", async (enforced, replaced) => {
  const cfg = config("https://api.mistral.ai/v1");
  const live = () => ({ ...removalContext(), comboTargets: listLiveComboTargetKeys(cfg) });
  reconcileStateGeneration(live());
  let now = 0, sends = 0, waited = false;
  const pacer = new MistralBudgetPacer(() => now, async delay => {
    waited = true;
    if (replaced) reconcileStateGeneration(removalContext());
    reconcileStateGeneration(live());
    now += delay;
  });
  cfg.providers.a = resolveMistralTransport({ ...cfg.providers.a!, fetch: Object.assign(async () => ++sends === 1
    ? Response.json({ error: { message: "first target unavailable" } }, { status: 503, headers: {
      "x-should-retry": "false", "x-ratelimit-remaining-tokens-minute": "0", "retry-after": "0.1",
    } }) : chatSuccess("retry served", "m1"), { preconnect: fetch.preconnect }) }, pacer);
  takeSpendHome();
  if (enforced) cfg.spend = { pool: { maxTokens: 1_000_000 } };
  configureSharedSpendLedger(spendPolicyFromConfig(cfg.spend, undefined, ["a"]));
  const sendBudget = createInferenceSendBudget(new Request("http://localhost"), { provider: "a", model: "m1" });
  const response = await post(cfg, {}, { sendBudget });
  expect(sendBudget.spendEnforced).toBe(enforced);
  expect(sendBudget.used).toBe(sends);
  if (enforced) {
    const journal = await Bun.file(join(home, SPEND_LEDGER_JOURNAL_FILENAME)).text();
    expect(journal.trim().split("\n").map(parseSpendJournalRecord).filter(row => row?.kind === "dispatch")).toHaveLength(sends);
  }
  expect(waited).toBe(true);
  expect(sends).toBe(replaced ? 1 : 2);
  expect(response.status).toBe(replaced ? 503 : 200);
  expect(await response.text()).toContain(replaced ? "first target unavailable" : "retry served");
});

test.each([[false, true], [true, true], [true, false], [false, false]])("direct Mistral books a same-key 429 retry only if its transport sends (cancel: %s, spend ceiling: %s)", async (cancel, enforced) => {
  const cfg = config("https://api.mistral.ai/v1");
  const abort = new AbortController();
  let now = 0, sends = 0;
  const waits: number[] = [];
  const pacer = new MistralBudgetPacer(() => now, async (delay, signal) => {
    waits.push(delay);
    if (cancel) abort.abort();
    signal?.throwIfAborted();
    now += delay;
  });
  cfg.providers.a = resolveMistralTransport({ ...cfg.providers.a!, retryOn429: { intervalMs: 0 },
    fetch: Object.assign(async () => ++sends === 1 ? Response.json({ message: "minute limit" }, { status: 429, headers: {
      "x-ratelimit-limit-tokens-minute": "1000", "x-ratelimit-remaining-tokens-minute": "400", "x-ratelimit-tokens-query-cost": "600",
    } }) : chatSuccess("retry served", "m1"), { preconnect: fetch.preconnect }) }, pacer);
  takeSpendHome();
  if (enforced) cfg.spend = { pool: { maxTokens: 1_000_000 } };
  configureSharedSpendLedger(spendPolicyFromConfig(cfg.spend, undefined, ["a"]));
  const root = "mistral-refetch";
  const policy = { ...DEFAULT_WORKFLOW_BUDGET_POLICY, maxPhysicalSends: 3 };
  bindWorkflowBudgetConfig({ workflowBudget: policy });
  try {
    const admission = admitWorkflowTurn(root, "interactive", policy);
    if (!admission?.admitted) throw new Error("workflow admission refused");
    admission.lease.release();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const request = new Request("http://localhost/v1/responses", { method: "POST",
      headers: { "content-type": "application/json", "x-codex-parent-thread-id": root },
      body: JSON.stringify({ model: "a/m1", input: "hello", stream: false }) });
    const response = await handleResponses(request, cfg, logCtx, { abortSignal: abort.signal });
    await response.text();
    expect(waits).toEqual([60_000]);
    expect(response.status).toBe(cancel ? 499 : 200);
    expect(sends).toBe(cancel ? 1 : 2);
    if (enforced) {
      const journal = await Bun.file(join(home, SPEND_LEDGER_JOURNAL_FILENAME)).text();
      expect(journal.trim().split("\n").map(parseSpendJournalRecord).filter(row => row?.kind === "dispatch")).toHaveLength(sends);
    }
    expect({ workflow: workflowBudgetSnapshot(root, policy)?.sends, keyAttempts: logCtx.attempts?.map(a => a.sendCount) })
      .toEqual({ workflow: sends, keyAttempts: [sends] });
  } finally {
    bindWorkflowBudgetConfig(null);
    resetWorkflowBudgetsForTest();
  }
});

test("a stale in-flight single-target request does not replay a reconciled-away target", async () => {
  let hits = 0;
  upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    hits += 1;
    if (hits > 1) return chatSuccess("unexpected replay", "m1");
    // The request already captured its generation. A sibling records cooldown,
    // then management removes the target before this response reaches failover.
    expect(coolComboTarget("free", target, { cooldownMs: 100 })).toBe(true);
    reconcileComboTargetCooldowns(removalContext());
    return Response.json({ error: { message: "rate limited" } }, { status: 429 });
  } });
  release = acquireOwnedSpendHome();
  const cfg = config(`${upstream.url.toString().replace(/\/$/, "")}/v1`);
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "combo/free", input: "hello", stream: false }),
  }), cfg, { model: "", provider: "" });
  await response.text();
  expect(response.status).toBe(429);
  expect(hits).toBe(1);
}, 15000);



// Moved from tests/server/server-combo-failover-e2e.test.ts to keep that file under its file-size cap.
  test("single-target wait does not retry a request-local refusal", async () => {
    let hits = 0;
    const upstream = serve(() => {
      hits += 1;
      return Response.json({ error: { type: "invalid_request_error", message: "Unsupported parameter: user" } }, { status: 400 });
    });
    const response = await post(comboConfig({ a: provider("openai-responses", baseUrl(upstream), "key-a") }, [
      { provider: "a", model: "m1" },
    ], { cooldownMs: 50, waitForCooldownMs: 500 }), { user: "synthetic-client" });
    expect(response.status).toBe(400);
    expect(hits).toBe(1);
  });

  test("a concurrent cooldown does not retry a request-local refusal", async () => {
    // Two requests share one target: the first stays in flight on a gate while the second
    // fails hot and writes the SHARED cooldown. The first request's own failure records no
    // cooldown (scope "none"), so the foreign entry alone must not arm the retry gate —
    // it would wait out the sibling's cooldown and replay the refused request.
    let markHeld!: () => void;
    let releaseHeld!: () => void;
    const heldRequest = new Promise<void>(resolve => { markHeld = resolve; });
    const gate = new Promise<void>(resolve => { releaseHeld = resolve; });
    let hits = 0;
    const upstream = serve(async () => {
      hits += 1;
      if (hits === 1) {
        markHeld();
        await gate;
        return Response.json({ error: { type: "invalid_request_error", message: "Unsupported parameter: user" } }, { status: 400 });
      }
      // 429 rather than 5xx so the failure reaches the combo layer directly:
      // fetchWithTransientRetry would absorb a 503 before it could cool the target.
      return hits === 2
        ? Response.json({ error: { message: "rate limited" } }, { status: 429 })
        : chatSuccess("single target recovered", "m1");
    });
    const config = comboConfig({ a: provider("openai-responses", baseUrl(upstream), "key-a") }, [
      { provider: "a", model: "m1" },
    ], { cooldownMs: 5_000, waitForCooldownMs: 10_000 });

    const target = { provider: "a", model: "m1" };
    const targetCooled = Promise.withResolvers<void>();
    const releaseCooling = Promise.withResolvers<void>();
    const abort = new AbortController();
    const pickSpy = spyFirstCooldownSleep(
      () => isComboTargetInCooldown("free", target),
      () => targetCooled.resolve(),
      releaseCooling.promise,
      () => 0,
    );
    const refused = post(config, { user: "synthetic-client" }, { abortSignal: abort.signal });
    let cooling: Promise<Response> | undefined;
    try {
      await heldRequest;
      cooling = post(config, {}, { abortSignal: abort.signal });
      const coolingSettled = cooling.then(() => undefined, () => undefined);
      await awaitWithSettledAndDeadline(
        targetCooled.promise,
        coolingSettled,
        "sibling request settled without cooling the target",
        "sibling request never cooled the target",
      );
      expect(isComboTargetInCooldown("free", target)).toBe(true);
      releaseHeld();
      const refusal = await refused;
      releaseCooling.resolve();
      const cooled = await cooling;
      expect(refusal.status).toBe(400);
      expect(cooled.status).toBe(200);
      // The cooling request hits twice (failure, then its own post-cooldown retry); the
      // refused request must hit exactly once.
      expect(hits).toBe(3);
    } finally {
      releaseHeld();
      releaseCooling.resolve();
      abort.abort();
      pickSpy.mockRestore();
      await Promise.allSettled([refused, ...(cooling ? [cooling] : [])]);
    }
  }, SERVER_BUDGET_MS);

