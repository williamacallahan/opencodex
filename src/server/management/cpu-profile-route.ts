/**
 * POST /api/system/cpu-profile — samples the serving thread with JavaScriptCore's profiler.
 *
 * Authentication is the standard management gate that already admitted the request; this adds
 * none. The profiler records every callback that runs on this thread while the wait below is
 * pending, so the answer names the JavaScript functions behind slow responses on a hub whose
 * host-level tools cannot see inside JIT frames. Only the aggregate from
 * `cpu-profile-aggregate.ts` leaves the process: function names and source locations, no
 * request data.
 */
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { registerDrainStartHook } from "../../lib/optional-shutdown-hooks";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import { readOptionalManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { aggregateCpuProfile, fitCpuProfileBody } from "./cpu-profile-aggregate";

const DEFAULT_SECONDS = 10;
const DEFAULT_INTERVAL_MICROS = 2000;
const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

interface CaptureRequest { seconds: number; intervalMicros: number }

/** The capture in flight, if any; cleared in `finally` so no exit path leaves the route locked. */
let running: { endsAt: number } | null = null;

function parseCaptureRequest(body: unknown): CaptureRequest | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "Body must be a JSON object.";
  const fields = body as Record<string, unknown>;
  const unknown = Object.keys(fields).find(key => key !== "seconds" && key !== "intervalMicros");
  if (unknown !== undefined) return `Unknown field: ${unknown}.`;
  const { seconds = DEFAULT_SECONDS, intervalMicros = DEFAULT_INTERVAL_MICROS } = fields;
  if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > 30) {
    return "seconds must be an integer from 1 to 30.";
  }
  if (typeof intervalMicros !== "number" || !Number.isInteger(intervalMicros) || intervalMicros < 500 || intervalMicros > 10_000) {
    return "intervalMicros must be an integer from 500 to 10000.";
  }
  return { seconds, intervalMicros };
}

/** Resolves when the time is up, the client leaves, or the hub starts draining. */
async function waitUntilStopped(ms: number, clientSignal: AbortSignal): Promise<void> {
  const stop = new AbortController();
  const abort = () => stop.abort();
  if (clientSignal.aborted) return;
  clientSignal.addEventListener("abort", abort, { once: true });
  const detachDrain = registerDrainStartHook("cpu-profile", abort);
  try {
    await delay(ms, undefined, { signal: stop.signal });
  } catch (error) {
    if ((error as { name?: string }).name !== "AbortError") throw error;
  } finally {
    clientSignal.removeEventListener("abort", abort);
    detachDrain();
  }
}

export async function handleCpuProfileRequest(ctx: ManagementContext): Promise<Response> {
  const { req, config } = ctx;
  let body: unknown;
  try { body = await readOptionalManagementJsonBody(req); }
  catch (error) {
    rethrowManagementBodyTooLarge(error);
    return jsonResponse({ success: false, error: "Invalid CPU profile JSON body." }, 400, req, config);
  }
  const parsed = parseCaptureRequest(body);
  if (typeof parsed === "string") return jsonResponse({ success: false, error: parsed }, 400, req, config);

  if (running) {
    const retryAfter = Math.max(1, Math.ceil((running.endsAt - Date.now()) / 1000));
    const response = jsonResponse({ success: false, error: "A CPU profile capture is already running." }, 409, req, config);
    response.headers.set("Retry-After", String(retryAfter));
    return response;
  }

  const startedAt = new Date();
  running = { endsAt: startedAt.getTime() + parsed.seconds * 1000 };
  try {
    const { profile } = await import("bun:jsc");
    const result = await profile(() => waitUntilStopped(parsed.seconds * 1000, req.signal), parsed.intervalMicros);
    const aggregate = aggregateCpuProfile(result.stackTraces, REPO_ROOT);
    return jsonResponse(fitCpuProfileBody({
      seconds: parsed.seconds,
      intervalMicros: parsed.intervalMicros,
      startedAt: startedAt.toISOString(),
      ...aggregate,
    }), 200, req, config);
  } finally {
    running = null;
  }
}
