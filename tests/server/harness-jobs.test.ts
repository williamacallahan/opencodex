import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { clearAnthropicAccountPoolState } from "../../src/oauth/anthropic-routing";
import { clearAccountQuotaCache, getCachedProviderAccountQuota } from "../../src/providers/quota/account-cache";
import { createHarnessJobs, type HarnessJobKind, type HarnessJobs } from "../../src/server/harness-jobs";
import {
  createManagementSessionControl, initializeManagementAuthState, managementPrincipal, managementSessionIssuance,
  requireManagementAuth, type ManagementPrincipal,
} from "../../src/server/management-auth";
import { handleManagementAPI } from "../../src/server/management-api";
import { handleHarnessJobRoutes } from "../../src/server/management/harness-job-routes";
import type { OcxConfig } from "../../src/types";
import { BUNDLED_CALIBRATION, SUBSCRIPTION_CAPACITY_FILE } from "../../src/usage/subscription-capacity-store";
import { captureConsole } from "../helpers/captured-console";
import { remoteConfig } from "../helpers/management-auth-fixture";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const MINUTE = 60_000;
const ADMIN = "ocx_admin_harness_fixture";
const config: OcxConfig = {
  port: 0,
  defaultProvider: "anthropic",
  providers: { anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth" } },
};
let home: TempHome;
let previousToken: string | undefined;
let clock: number;
let jobs: HarnessJobs;
const spies: Array<{ mockRestore(): void }> = [];

beforeEach(() => {
  home = createTempHome("ocx-harness-jobs-");
  previousToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = ADMIN;
  clock = Date.now();
  jobs = createHarnessJobs(() => clock);
  clearAnthropicAccountPoolState(); clearAccountQuotaCache();
  spies.push(spyOn(console, "log").mockImplementation(() => {}));
});
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  if (previousToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previousToken;
  clearAnthropicAccountPoolState(); clearAccountQuotaCache();
  home.remove();
});

async function call(path: string, body?: unknown, principal: ManagementPrincipal = "admin-token", signal?: AbortSignal) {
  const req = new Request(`http://localhost${path}`, body === undefined ? {} : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
  });
  const response = await handleHarnessJobRoutes(
    { req, url: new URL(req.url), config, deps: { now: () => clock }, principal } as never, jobs);
  if (!response) throw new Error("Missing route");
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) };
}
const enqueue = async (kind: string) => (await call("/api/harness-jobs", { kind })).body.job;

test("one open job per kind; only a successful price job is reused, and only for ten minutes", async () => {
  const prices = jobs.enqueue("recalculate-prices");
  const resets = jobs.enqueue("check-resets");
  expect(jobs.enqueue("recalculate-prices").id).toBe(prices.id);
  expect(resets.id).not.toBe(prices.id);
  expect((await jobs.claim())!.id).toBe(prices.id);
  expect(jobs.enqueue("recalculate-prices")).toMatchObject({ id: prices.id, state: "running" });
  expect((await jobs.claim())!.id).toBe(resets.id);
  expect(jobs.finish(prices.id)).toBe(true);
  expect(jobs.finish(resets.id)).toBe(true);
  expect(jobs.finish(resets.id)).toBe(false);

  expect(jobs.enqueue("check-resets").id).not.toBe(resets.id);
  clock += 10 * MINUTE - 1;
  expect(jobs.enqueue("recalculate-prices")).toMatchObject({ id: prices.id, state: "done" });
  clock += 1;
  expect(jobs.enqueue("recalculate-prices")).toMatchObject({ state: "queued" });
});

test("expiry is worked out when a job is read", async () => {
  const first = jobs.enqueue("check-resets");
  clock += 2 * MINUTE;
  expect(jobs.jobs()["check-resets"]!.state).toBe("queued");
  clock += 1;
  expect(jobs.jobs()["check-resets"]).toMatchObject({ state: "expired", error: "runner_offline", finishedAt: first.createdAt + 2 * MINUTE });
  expect(await jobs.claim({ holdMs: 1 })).toBeNull();

  const second = jobs.enqueue("check-resets");
  expect(second.id).not.toBe(first.id);
  const claimed = (await jobs.claim())!;
  clock += 10 * MINUTE + 1;
  expect(jobs.jobs()["check-resets"]).toMatchObject({ state: "expired", error: "timed_out", finishedAt: claimed.startedAt! + 10 * MINUTE });

  const late = await call("/api/harness-jobs/result", { id: claimed.id, ok: true, resets: [] });
  expect(late).toMatchObject({ status: 409, body: { error: { code: "job_not_running" } } });
  expect((await call("/api/harness-jobs/result", { id: "unknown", ok: false, error: "nope" })).status).toBe(409);
});

test("a held claim wakes on a new job, and a newer claim ends the older one", async () => {
  expect(jobs.runner("check-resets")).toEqual({ online: false, lastSeenAt: null });
  const older = jobs.claim();
  const newer = jobs.claim();
  expect(await older).toBeNull();
  expect(jobs.runner("check-resets")).toEqual({ online: true, lastSeenAt: clock });
  const job = jobs.enqueue("check-resets");
  expect(job.state).toBe("running");
  expect(await newer).toMatchObject({ id: job.id, state: "running" });
  clock += 90_000;
  expect(jobs.runner("check-resets").online).toBe(false);
  expect(await jobs.claim({ holdMs: 1 })).toBeNull();
});

test("runners that serve different kinds wait side by side and are present apart", async () => {
  const prices = jobs.claim({ kinds: ["recalculate-prices"] });
  const resets = jobs.claim({ kinds: ["check-resets"] });
  const job = jobs.enqueue("recalculate-prices");
  expect(await prices).toMatchObject({ id: job.id, state: "running" });
  clock += 90_000;
  expect([jobs.runner("recalculate-prices").online, jobs.runner("check-resets").online]).toEqual([false, true]);
  // A runner is never handed a kind it did not name, and a newer claim for the same kinds ends the older one.
  expect(await jobs.claim({ kinds: ["recalculate-prices"], holdMs: 1 })).toBeNull();
  const newer = jobs.claim({ kinds: ["check-resets"] });
  expect(await resets).toBeNull();
  const check = jobs.enqueue("check-resets");
  expect(await newer).toMatchObject({ id: check.id });

  expect((await call("/api/harness-jobs")).body.runners).toEqual({
    "recalculate-prices": { online: true, lastSeenAt: clock }, "check-resets": { online: true, lastSeenAt: clock } });
  for (const body of [{ kinds: [] }, { kinds: ["check-resets", "spend-reset"] }, { kinds: "check-resets" }, "unreadable"]) {
    expect(await call("/api/harness-jobs/claim", body)).toMatchObject({ status: 400, body: { error: { code: "invalid_kind" } } });
  }
});

test("prices that are due are queued by the claim of a runner that serves them, one try an hour", async () => {
  /** What a claim is given at once; one that would wait is given up. */
  const claim = async (...kinds: HarnessJobKind[]) => {
    const caller = new AbortController();
    const answer = call("/api/harness-jobs/claim", { kinds }, "admin-token", caller.signal);
    await Bun.sleep(20);
    caller.abort();
    return (await answer).body.job;
  };
  expect(await claim("check-resets")).toBeNull();
  expect(jobs.jobs()).toEqual({});
  const first = await claim("recalculate-prices");
  expect(first).toMatchObject({ kind: "recalculate-prices", state: "running" });
  await call("/api/harness-jobs/result", { id: first.id, ok: false, error: "refresh_failed" });
  clock += 60 * MINUTE - 1;
  expect(await claim("recalculate-prices")).toBeNull();
  clock += 1;
  const second = await claim("recalculate-prices", "check-resets");
  expect(second).toMatchObject({ kind: "recalculate-prices", state: "running" });
  expect(second.id).not.toBe(first.id);
  await call("/api/harness-jobs/result", { id: second.id, ok: false, error: "refresh_failed" });

  // Asked for while no runner was there: the first claim after it returns does not wait out the hour.
  const missed = await enqueue("recalculate-prices");
  clock += 7 * MINUTE;
  expect(jobs.jobs()["recalculate-prices"]).toMatchObject({ id: missed.id, state: "expired", error: "runner_offline" });
  const caughtUp = await claim("recalculate-prices");
  expect(caughtUp).toMatchObject({ kind: "recalculate-prices", state: "running" });
  expect(caughtUp.id).not.toBe(missed.id);
});

test("a claimer that has gone is never handed a job", async () => {
  const gone = new AbortController();
  const waiting = call("/api/harness-jobs/claim", { kinds: ["check-resets"] }, "admin-token", gone.signal);
  while (!jobs.runner("check-resets").online) await Bun.sleep(1);
  gone.abort();
  expect((await waiting).body).toEqual({ job: null });
  expect(jobs.enqueue("check-resets").state).toBe("queued");
  // Already gone when the claim arrives: the queued job stays queued.
  expect(await jobs.claim({ signal: gone.signal })).toBeNull();
  expect(jobs.jobs()["check-resets"]!.state).toBe("queued");
});

test("only the admin token claims and reports", async () => {
  const job = await enqueue("check-resets");
  for (const principal of ["gui-session", "local-read-capability"] as const) {
    expect((await call("/api/harness-jobs/claim", {}, principal)).status).toBe(403);
    expect((await call("/api/harness-jobs/result", { id: job.id, ok: false, error: "nope" }, principal)).status).toBe(403);
  }
  expect((await call("/api/harness-jobs", { kind: "check-resets" }, "local-read-capability")).status).toBe(403);
  expect((await call("/api/harness-jobs", { kind: "spend-reset" })).status).toBe(400);
  expect((await call("/api/harness-jobs/claim", { kinds: ["check-resets"] })).body.job).toMatchObject({ id: job.id, state: "running" });
  expect((await call("/api/harness-jobs/result", { id: job.id, ok: false, error: "cli_missing" })).body).toEqual({ ok: true });
  expect((await call("/api/harness-jobs")).body.jobs["check-resets"]).toMatchObject({ state: "failed", error: "cli_missing" });
});

test("a reset check maps emails to known accounts, feeds the badge and echoes no email", async () => {
  writeFileSync(home.path("auth.json"), JSON.stringify({ anthropic: { activeAccountId: "seat", accounts: [
    { id: "seat", credential: { access: "synthetic-access", refresh: "", expires: clock + 3_600_000, email: "seat@example.com" } },
  ] } }), { mode: 0o600 });
  const job = await enqueue("check-resets");
  await jobs.claim();
  const checkedAt = clock - MINUTE;
  const posted = await call("/api/harness-jobs/result", { id: job.id, ok: true, resets: [
    { email: " Seat@Example.com ", status: "available", checkedAt, grant: { holdsUnusedReset: true, checkedAt, validUntil: clock + 3_600_000 } },
    { email: "stranger@example.com", status: "none", checkedAt },
  ] });
  expect(posted.body).toEqual({ ok: true });
  const listed = await call("/api/harness-jobs");
  expect(listed.body.resets).toEqual({ seat: { status: "available", checkedAt, validUntil: clock + 3_600_000 } });
  expect(listed.body.jobs["check-resets"].state).toBe("done");
  expect(listed.text).not.toContain("example.com");
  expect(readFileSync(home.path(SUBSCRIPTION_CAPACITY_FILE), "utf8")).not.toContain("example.com");
  expect(getCachedProviderAccountQuota("anthropic", "seat")?.resetGrant).toMatchObject({ remainingCount: 1, observedAt: checkedAt });
});

test("a reset answer is dropped after three days, or sooner when Claude Code says so", async () => {
  writeFileSync(home.path("auth.json"), JSON.stringify({ anthropic: { activeAccountId: "seat", accounts: ["seat", "other"].map(id => (
    { id, credential: { access: "synthetic-access", refresh: "", expires: clock + 3_600_000, email: `${id}@example.com` } })) } }), { mode: 0o600 });
  const job = await enqueue("check-resets");
  await jobs.claim();
  await call("/api/harness-jobs/result", { id: job.id, ok: true, resets: [
    { email: "seat@example.com", status: "none", checkedAt: clock, grant: { holdsUnusedReset: false, checkedAt: clock, validUntil: clock + MINUTE } },
    { email: "other@example.com", status: "sign_in_needed", checkedAt: clock },
  ] });
  const shown = async () => Object.keys((await call("/api/harness-jobs")).body.resets).sort();
  expect(await shown()).toEqual(["other", "seat"]);
  clock += MINUTE;
  expect(await shown()).toEqual(["other"]);
  clock += 72 * 60 * MINUTE;
  expect(await shown()).toEqual([]);
});

test("malformed and oversized results are refused", async () => {
  const bad = [
    { resets: "none" },
    { resets: [{ email: "a@example.com", status: "spent", checkedAt: 1 }] },
    { resets: [{ email: 1, status: "none", checkedAt: 1 }] },
    { resets: [{ email: "a@example.com", status: "none", checkedAt: "now" }] },
    { resets: Array.from({ length: 501 }, () => ({ email: "a@example.com", status: "none", checkedAt: 1 })) },
  ];
  for (const body of bad) {
    const job = await enqueue("check-resets");
    await jobs.claim();
    const posted = await call("/api/harness-jobs/result", { id: job.id, ok: true, ...body });
    expect(posted).toMatchObject({ status: 400, body: { error: { code: "invalid_result" } } });
    expect(posted.text).not.toContain("example.com");
    expect(jobs.jobs()["check-resets"]).toMatchObject({ state: "failed", error: "invalid_result" });
  }
  await expect(call("/api/harness-jobs/result", { id: "x", pad: "x".repeat(300_000) })).rejects.toThrow();
});

test("a price result is applied or fails the job, and the price route reports it", async () => {
  const logs = captureConsole(["warn"], /^\[subscription-capacity\] no acceptable new fit for .+; keeping the previous prices$/);
  try {
    const plan = BUNDLED_CALIBRATION.providers.openai.plans.pro!.weeklyUnits.value;
    const fit = (value: number) => ({ steps: 40, seats: 4, medianError: 0.02, heldOutMedianError: 0.03, factors: { "plan:pro": { value, stderr: 1 } } });
    const run = async (value: number) => {
      const job = await enqueue("recalculate-prices");
      await jobs.claim();
      return call("/api/harness-jobs/result", { id: job.id, ok: true, fits: { openai: fit(value) } });
    };
    expect(await run(plan * 3)).toMatchObject({ status: 422, body: { error: { code: "fit_rejected" } } });
    expect((await call("/api/subscription-capacity")).body).toMatchObject({ updates: { openai: { source: "bundled" } }, job: { state: "failed", error: "fit_rejected" } });

    // A failure is never handed back in place of a new attempt.
    expect((await run(plan * 1.1)).body).toEqual({ ok: true });
    const report = (await call("/api/subscription-capacity?period=now")).body;
    expect(report).toMatchObject({ updates: { openai: { source: "recalculated" }, anthropic: { source: "bundled" } }, period: "now", job: { state: "done" }, runner: { online: true, lastSeenAt: clock } });
    expect(report.updates.openai.quality).toEqual({ steps: 40, seats: 4, medianError: 0.02, heldOutMedianError: 0.03 });
    expect((await call("/api/subscription-capacity?period=later")).status).toBe(400);
    expect(logs.lines("warn")).toHaveLength(2);
  } finally {
    logs.restore();
  }
});

test("a remembered dashboard may ask for a job but not claim one", async () => {
  const server = { ...remoteConfig(), hostname: "127.0.0.1" };
  const state = initializeManagementAuthState(server);
  const origin = "http://127.0.0.1:10100";
  const dispatch = async (path: string, token: string, body?: object, headers: Record<string, string> = {}) => {
    const req = new Request(origin + path, { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}), headers: {
      Host: "127.0.0.1:10100", Origin: origin, "User-Agent": "harness-fixture", "content-type": "application/json",
      "X-OpenCodex-API-Key": token, ...headers,
    } });
    expect(requireManagementAuth(req, state, server)).toBeNull();
    return (await handleManagementAPI(req, new URL(req.url), server, {}, managementPrincipal(req, state, server)!,
      createManagementSessionControl(state), { trustedLoopback: true, guiSessionIssuance: managementSessionIssuance(req, state) }))!;
  };
  // Remember takes no body.
  const remembered = await dispatch("/api/session/remember", ADMIN);
  const { session } = await remembered.json();
  expect(session.issuance).toBe("remembered-admin");
  const headers = {
    Cookie: remembered.headers.get("Set-Cookie")!.split(";")[0]!,
    "X-OpenCodex-GUI-Origin": origin, "X-OpenCodex-CSRF-Token": session.csrfToken,
  };
  const asked = await dispatch("/api/harness-jobs", session.token, { kind: "check-resets" }, headers);
  expect(asked.status).toBe(200);
  expect((await asked.json()).job).toMatchObject({ kind: "check-resets", state: "queued" });
  expect((await dispatch("/api/harness-jobs/claim", session.token, {}, headers)).status).toBe(403);
});
