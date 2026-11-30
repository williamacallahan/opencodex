/**
 * POST /api/system/cpu-profile — samples the serving thread with JavaScriptCore's profiler.
 *
 * Admitted only for the admin credential: a dashboard session can be issued on loopback without
 * it, and this route briefly occupies the thread that serves inference. The profiler records every callback that runs on this thread while the wait below is
 * pending, so the answer names the JavaScript functions behind slow responses on a hub whose
 * host-level tools cannot see inside JIT frames. Only the aggregate from
 * `cpu-profile-aggregate.ts` leaves the process: function names and source locations, no
 * request data.
 */
import { setTimeout as delay } from "node:timers/promises";
import { didRunDrainStartHooks, registerDrainStartHook } from "../../lib/optional-shutdown-hooks";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import { readOptionalManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { aggregateCpuProfile, fitCpuProfileBody } from "./cpu-profile-aggregate";

const DEFAULT_SECONDS = 10;
const DEFAULT_INTERVAL_MICROS = 2000;
/** What one capture may record: JavaScriptCore builds every sample natively before this route sees any. */
export const CPU_PROFILE_MAX_SAMPLES = 10_000;
const SOURCE_DIR_SUFFIX = "/src/server/management";

/**
 * The checkout root, or null when this module is not running from a source tree: the compiled
 * sidecar resolves `import.meta.dir` under `/$bunfs/root`, where "three parents up" is `/`.
 * Pure string test, no file I/O at import.
 */
function repositoryRoot(moduleDir: string): string | null {
  const normalized = moduleDir.replaceAll("\\", "/");
  if (!normalized.endsWith(SOURCE_DIR_SUFFIX) || normalized.includes("$bunfs")) return null;
  return normalized.slice(0, -SOURCE_DIR_SUFFIX.length) || null;
}

const REPO_ROOT = repositoryRoot(import.meta.dir);

interface CaptureRequest { seconds: number; intervalMicros: number }

/** The capture in flight, if any; cleared in `finally` so no exit path leaves the route locked. */
let running: { endsAt: number } | null = null;

function parseCaptureRequest(body: unknown): CaptureRequest | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "Body must be a JSON object.";
  const fields = body as Record<string, unknown>;
  const unknown = Object.keys(fields).find(key => key !== "seconds" && key !== "intervalMicros");
  if (unknown !== undefined) return "Body contains an unsupported field.";
  const { seconds = DEFAULT_SECONDS, intervalMicros = DEFAULT_INTERVAL_MICROS } = fields;
  if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > 30) {
    return "seconds must be an integer from 1 to 30.";
  }
  if (typeof intervalMicros !== "number" || !Number.isInteger(intervalMicros) || intervalMicros < 1000 || intervalMicros > 10_000) {
    return "intervalMicros must be an integer from 1000 to 10000.";
  }
  if ((seconds * 1_000_000) / intervalMicros > CPU_PROFILE_MAX_SAMPLES) {
    return `A capture is limited to ${CPU_PROFILE_MAX_SAMPLES} samples (seconds x 1000000 / intervalMicros); lower seconds or raise intervalMicros.`;
  }
  return { seconds, intervalMicros };
}

function refusalWhenUnwanted(req: Request, config: ManagementContext["config"]): Response | null {
  if (didRunDrainStartHooks()) return jsonResponse({ success: false, error: "The hub is shutting down." }, 503, req, config);
  if (req.signal.aborted) return jsonResponse({ success: false, error: "Client closed the request." }, 499, req, config);
  return null;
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
  if (ctx.principal !== "admin-token") return jsonResponse({ error: "Admin token required" }, 403, req, config);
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
    const refusal = refusalWhenUnwanted(req, config);
    if (refusal) return refusal;
    const result = await profile(() => waitUntilStopped(parsed.seconds * 1000, req.signal), parsed.intervalMicros);
    // A report nobody will read costs serving-thread time the draining hub needs.
    const cutShort = refusalWhenUnwanted(req, config);
    if (cutShort) return cutShort;
    const aggregate = await aggregateCpuProfile(result.stackTraces, REPO_ROOT);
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
