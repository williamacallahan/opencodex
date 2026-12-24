/**
 * Harness jobs and the subscription prices they refresh.
 *
 * Loaded on demand from src/server/management-api.ts, so no other dashboard request loads the job
 * store, the capacity library or its calibration.
 *
 * Asking for a job spends nothing, so the admin token and any dashboard session may. Claiming a job
 * and posting its result belong to the runner, which holds the admin token. A result body is
 * untrusted: it is bounded and typed before anything is kept, and no email is echoed back.
 */
import { ANTHROPIC_INSTANCE_IDS } from "../../providers/anthropic-instance-id";
import { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { anthropicAccountByEmail, recordAnthropicQuotaObservations } from "../../providers/quota/anthropic-quota-observation";
import type { OcxConfig } from "../../types";
import {
  pricesDue, recordFits, recordResetChecks, resetChecks, RESET_STATUSES, subscriptionPriceReport,
  type ResetCheck, type ResetStatus,
} from "../../usage/subscription-capacity-store";
import { jsonResponse } from "../auth-cors";
import { harnessJobs, HARNESS_JOB_KINDS, type HarnessJobKind, type HarnessJobs } from "../harness-jobs";
import { readBoundedJsonRequestBody } from "../request-decompress";
import { rethrowManagementBodyTooLarge } from "./body";
import type { ManagementContext } from "./context";

/** A fit is a few kilobytes and a reset entry a few hundred bytes. */
export const HARNESS_BODY_MAX_BYTES = 256 * 1024;
const MAX_RESET_ENTRIES = 500;
/** Claude Code trusts its own reset answer for at most three days, so no answer is shown for longer. */
const RESET_CHECK_MAX_AGE_MS = 72 * 60 * 60_000;
/** A daily price job that failed is tried again after this long. */
const DUE_PRICES_RETRY_MS = 60 * 60_000;
const ERROR_CODE = /^[a-z_]{1,40}$/;

interface PostedReset { email: string; status: ResetStatus; checkedAt: number; grant?: { checkedAt?: unknown; validUntil?: unknown } }

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function reply(ctx: ManagementContext, body: unknown, status = 200): Response {
  const response = jsonResponse(body, status, ctx.req, ctx.config);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
const refuse = (ctx: ManagementContext, status: number, code: string): Response => reply(ctx, { error: { code } }, status);

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    return record(await readBoundedJsonRequestBody(req, HARNESS_BODY_MAX_BYTES));
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    return null;
  }
}

function parseResets(value: unknown, now: number): PostedReset[] | null {
  if (!Array.isArray(value) || value.length > MAX_RESET_ENTRIES) return null;
  const entries: PostedReset[] = [];
  for (const raw of value) {
    const entry = record(raw);
    const email = entry?.email, checkedAt = entry?.checkedAt, grant = entry?.grant;
    const status = RESET_STATUSES.find(candidate => candidate === entry?.status);
    if (!status || typeof email !== "string" || email.length > 320
      || typeof checkedAt !== "number" || !Number.isFinite(checkedAt) || checkedAt <= 0
      || (grant !== undefined && !record(grant))) return null;
    entries.push({ email, status, checkedAt: Math.min(checkedAt, now), ...(grant === undefined ? {} : { grant: record(grant)! }) });
  }
  return entries;
}

/** Keep each known account's status and hand Claude Code's own reset cache to the quota badge. */
function applyResets(config: OcxConfig, entries: readonly PostedReset[], now: number): void {
  const checks = new Map<string, ResetCheck>();
  for (const instance of ANTHROPIC_INSTANCE_IDS) {
    if (!configuredAnthropicInstance(config, instance)) continue;
    const accountByEmail = anthropicAccountByEmail(instance);
    const grants: unknown[] = [];
    for (const { email, status, checkedAt, grant } of entries) {
      const accountId = accountByEmail(email);
      if (accountId === undefined) continue;
      const latest = checkedAt + RESET_CHECK_MAX_AGE_MS;
      checks.set(accountId, { status, checkedAt, validUntil: typeof grant?.validUntil === "number" ? Math.min(grant.validUntil, latest) : latest });
      if (!grant) continue;
      // The cache is as old as Claude Code's own read of it, which may be before this check.
      const observedAt = typeof grant.checkedAt === "number" ? Math.min(grant.checkedAt, now) : checkedAt;
      grants.push({ email, observedAt, resetGrant: grant });
    }
    if (grants.length) recordAnthropicQuotaObservations(instance, grants, now);
  }
  recordResetChecks(checks);
}

/** The kinds a claim names, every kind when it names none, or null when one is unknown or the body unreadable. */
function claimedKinds(body: Record<string, unknown> | null): readonly HarnessJobKind[] | null {
  if (!body) return null;
  if (body.kinds === undefined) return HARNESS_JOB_KINDS;
  if (!Array.isArray(body.kinds) || body.kinds.length === 0) return null;
  const kinds = HARNESS_JOB_KINDS.filter(kind => (body.kinds as unknown[]).includes(kind));
  return body.kinds.every(kind => (kinds as unknown[]).includes(kind)) ? kinds : null;
}

/**
 * Queue the daily price job when a runner that can do it asks for work, so nothing here runs on a
 * timer and an outage of any length is caught up by the first claim after it.
 */
function queueDuePrices(jobs: HarnessJobs, now: number): void {
  if (!pricesDue(now)) return;
  const last = jobs.jobs()["recalculate-prices"];
  // A job no runner picked up was never tried, so it does not start the wait.
  if (last && last.error !== "runner_offline" && (last.finishedAt === undefined || now - last.finishedAt < DUE_PRICES_RETRY_MS)) return;
  jobs.enqueue("recalculate-prices");
}

async function handleResult(ctx: ManagementContext, jobs: HarnessJobs): Promise<Response> {
  const body = await readBody(ctx.req);
  const id = body?.id;
  if (!body || typeof id !== "string" || typeof body.ok !== "boolean") return refuse(ctx, 400, "invalid_result");
  const job = jobs.running(id);
  if (!job) return refuse(ctx, 409, "job_not_running");
  const fail = (status: number, code: string): Response => {
    jobs.finish(id, code);
    return refuse(ctx, status, code);
  };
  if (!body.ok) {
    if (typeof body.error !== "string" || !ERROR_CODE.test(body.error)) return fail(400, "invalid_result");
    jobs.finish(id, body.error);
    return reply(ctx, { ok: true });
  }
  const now = ctx.deps.now?.() ?? Date.now();
  if (job.kind === "recalculate-prices") {
    const outcome = recordFits(body.fits, now);
    if (outcome !== "recorded") return fail(outcome === "persist_failed" ? 503 : 422, outcome);
  } else {
    const entries = parseResets(body.resets, now);
    if (!entries) return fail(400, "invalid_result");
    applyResets(ctx.config, entries, now);
  }
  jobs.finish(id);
  return reply(ctx, { ok: true });
}

export async function handleHarnessJobRoutes(ctx: ManagementContext, jobs: HarnessJobs = harnessJobs): Promise<Response | null> {
  const { url, req, principal } = ctx;
  if (url.pathname === "/api/subscription-capacity" && req.method === "GET") {
    const period = url.searchParams.get("period") ?? "ordinary";
    if (period !== "ordinary" && period !== "now") return refuse(ctx, 400, "invalid_period");
    return reply(ctx, {
      ...subscriptionPriceReport(period, ctx.deps.now?.() ?? Date.now()),
      job: jobs.jobs()["recalculate-prices"] ?? null,
      runner: jobs.runner("recalculate-prices"),
    });
  }
  if (url.pathname === "/api/harness-jobs" && req.method === "GET") {
    return reply(ctx, {
      runners: Object.fromEntries(HARNESS_JOB_KINDS.map(kind => [kind, jobs.runner(kind)])),
      jobs: jobs.jobs(),
      resets: resetChecks(ctx.deps.now?.() ?? Date.now()),
    });
  }
  if (url.pathname === "/api/harness-jobs" && req.method === "POST") {
    if (principal !== "admin-token" && principal !== "gui-session") return refuse(ctx, 403, "dashboard_session_required");
    const body = await readBody(req);
    const kind = HARNESS_JOB_KINDS.find(candidate => candidate === body?.kind);
    if (!kind) return refuse(ctx, 400, "invalid_kind");
    return reply(ctx, { job: jobs.enqueue(kind) });
  }
  if (url.pathname === "/api/harness-jobs/claim" && req.method === "POST") {
    if (principal !== "admin-token") return refuse(ctx, 403, "admin_token_required");
    const kinds = claimedKinds(await readBody(req));
    if (!kinds) return refuse(ctx, 400, "invalid_kind");
    if (kinds.includes("recalculate-prices")) queueDuePrices(jobs, ctx.deps.now?.() ?? Date.now());
    return reply(ctx, { job: await jobs.claim({ kinds, signal: req.signal }) });
  }
  if (url.pathname === "/api/harness-jobs/result" && req.method === "POST") {
    if (principal !== "admin-token") return refuse(ctx, 403, "admin_token_required");
    return handleResult(ctx, jobs);
  }
  return null;
}
