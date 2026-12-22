/**
 * GitHub star state for the GUI sidebar star control.
 *
 * Starring goes through the user's own `gh` login — opencodex never holds a
 * GitHub token of its own. That makes three states possible, and the sidebar
 * needs to tell them apart:
 *
 * - `starred` / `not-starred` — `gh` is authenticated and answered.
 * - `unauthenticated` — `gh` is missing or logged out, so a click cannot star.
 *   The control still links out to the repository page in that case.
 *
 * Every `gh` invocation is a process spawn, so reads are cached. A star write
 * invalidates the cache immediately, which is why the click path never has to
 * wait for the TTL to see its own result.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { ghEnvironment } from "./gh-environment";
import { commandInvocation } from "../lib/win-exec";

export const STAR_REPO = "lidge-jun/opencodex";
export const STAR_REPO_URL = `https://github.com/${STAR_REPO}`;
/**
 * Every `gh` call pins the host. `gh` honours `GH_HOST` and a GHES login, so an
 * unpinned `auth status` can report "authenticated" for an enterprise host and an
 * unpinned `api` call would then read (or star) a same-named repository there.
 */
const GH_HOSTNAME = "github.com";

/** TTLs scale by stability: starred rarely reverses; unauthenticated/not-starred recheck sooner. */
const STARRED_CACHE_TTL_MS = 60 * 60_000;
const UNAUTHENTICATED_CACHE_TTL_MS = 15 * 60_000;
const NOT_STARRED_CACHE_TTL_MS = 10 * 60_000;
const MIN_RATE_LIMIT_BACKOFF_MS = 60_000;
const MAX_RATE_LIMIT_BACKOFF_MS = 60 * 60_000;
const API_TIMEOUT_MS = 10_000;
const MAX_STDOUT_BYTES = 8_192;
const ETAG_PATTERN = /^(?:W\/)?"[^"\r\n]{1,512}"$/;

export type StarState = "starred" | "not-starred" | "unauthenticated";

export interface StarStatus {
  state: StarState;
  repo: string;
  url: string;
}

/** Reason codes for a failed star write. Never carries `gh` output — see `starRepository`. */
export type StarErrorCode = "gh_unavailable" | "gh_failed";

export interface GhResult {
  status: number | null;
  stdout?: string;
}

export interface StarDeps {
  /** Runs `gh` with the given args; resolves null when `gh` is unavailable. */
  runGh: (args: string[], timeoutMs: number) => Promise<GhResult | null>;
  nowMs: () => number;
}

async function readBoundedText(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  maxBytes: number,
): Promise<string> {
  if (!stream || typeof stream === "number") return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (value.byteLength >= remaining) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch {
    return "";
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

/**
 * Async, timeout-bounded `gh` runner. A synchronous spawn here would block Bun's event
 * loop for the whole timeout: a stalled credential helper would freeze proxy traffic,
 * not just this sidebar poll. `stderr` is discarded and `stdout` is parsed solely for
 * HTTP status/ETag/rate-limit headers before being dropped so account data never leaks.
 */
export async function spawnGh(args: string[], timeoutMs: number, resolveExecutable = resolveTrustedGhExecutable): Promise<GhResult | null> {
  try {
    const executable = resolveExecutable();
    if (!executable) return null;
    const trustedPath = (process.platform === "win32" ? win32 : posix).dirname(executable);
    const env = Object.fromEntries(
      Object.entries(ghEnvironment()).filter(([key]) => key.toLowerCase() !== "path"),
    );
    env.PATH = trustedPath;
    const invocation = commandInvocation(executable, args);
    const proc = Bun.spawn([invocation.file, ...invocation.args], {
      cwd: homedir(),
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      windowsHide: true,
      ...(invocation.options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* already gone */ } }, timeoutMs);
    try {
      const [status, stdout] = await Promise.all([
        proc.exited,
        readBoundedText(proc.stdout, MAX_STDOUT_BYTES),
      ]);
      return { status, stdout };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // `gh` is not installed / not executable.
    return null;
  }
}

/** Literal system install roots keep automatic polling clear of environment-derived Windows paths and caller PATH. */
function trustedGhDirectories(
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== "win32") {
    return [
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/opt/homebrew/bin",
      "/opt/local/bin",
      "/home/linuxbrew/.linuxbrew/bin",
      "/snap/bin",
      "/run/current-system/sw/bin",
    ];
  }
  return ["C:\\Program Files\\GitHub CLI", "C:\\Program Files (x86)\\GitHub CLI"];
}

export function resolveTrustedGhExecutable(
  platform: NodeJS.Platform = process.platform,
  _env: Record<string, string | undefined> = process.env,
  exists: (path: string) => boolean = existsSync,
): string | null {
  const filename = platform === "win32" ? "gh.exe" : "gh";
  const paths = platform === "win32" ? win32 : posix;
  for (const directory of trustedGhDirectories(platform)) {
    const candidate = paths.join(directory, filename);
    if (paths.isAbsolute(candidate) && exists(candidate)) return candidate;
  }
  return null;
}

interface CachedStarEntry {
  timestamp: number;
  state: StarState;
  etag?: string;
}

interface ParsedGhResponse {
  httpStatus: number | null;
  etag?: string;
  retryAfterMs?: number;
  rateLimitRemaining?: number;
  rateLimitResetMs?: number;
}

interface ProbeOutcome {
  state: StarState;
  etag?: string;
  clearEtag?: boolean;
  rateLimitBackoffMs?: number;
  resetBackoff?: boolean;
}

const productionDeps: StarDeps = { runGh: spawnGh, nowMs: () => Date.now() };
let defaultDeps = productionDeps;

let cached: CachedStarEntry | null = null;
let backoffUntil = 0;
let consecutiveRateLimits = 0;
/** Coalesces concurrent probes so parallel sidebar polls share one `gh` run. */
let inflight: Promise<StarState> | null = null;
/**
 * Bumped by every authoritative write (a star POST) and by explicit invalidation. A probe
 * that started before the bump is stale on arrival: without this, a read in flight during
 * a successful star would land afterwards and overwrite `starred` with the `not-starred`
 * it observed before the write.
 */
let generation = 0;

function ttlForState(state: StarState): number {
  if (state === "starred") return STARRED_CACHE_TTL_MS;
  if (state === "unauthenticated") return UNAUTHENTICATED_CACHE_TTL_MS;
  return NOT_STARRED_CACHE_TTL_MS;
}

function parseGhHttpResponse(stdout: string, nowMs: number): ParsedGhResponse {
  const lines = stdout.split(/\r?\n/);
  let current: ParsedGhResponse | null = null;
  let inHeaderBlock = false;
  for (const line of lines) {
    const statusMatch = /^HTTP\/[\d.]+\s+(\d{3})\b/i.exec(line);
    if (statusMatch) {
      current = { httpStatus: Number(statusMatch[1]) };
      inHeaderBlock = true;
      continue;
    }
    if (!inHeaderBlock) {
      if (current && line.trim() !== "") break;
      continue;
    }
    if (!current) continue;
    if (line.trim() === "") {
      inHeaderBlock = false;
      continue;
    }
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const name = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();
    if (name === "etag" && ETAG_PATTERN.test(value)) {
      current.etag = value;
    } else if (name === "retry-after") {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) {
        current.retryAfterMs = seconds * 1_000;
      } else {
        const parsedDate = Date.parse(value);
        if (Number.isFinite(parsedDate)) {
          current.retryAfterMs = Math.max(0, parsedDate - nowMs);
        }
      }
    } else if (name === "x-ratelimit-remaining") {
      const remaining = Number(value);
      if (Number.isFinite(remaining)) current.rateLimitRemaining = remaining;
    } else if (name === "x-ratelimit-reset") {
      const resetSec = Number(value);
      if (Number.isFinite(resetSec)) current.rateLimitResetMs = resetSec * 1_000;
    }
  }
  return current ?? { httpStatus: null };
}

function computeRateLimitBackoffMs(parsed: ParsedGhResponse, nowMs: number, consecutive: number): number {
  let rawMs: number;
  if (parsed.retryAfterMs !== undefined) {
    rawMs = parsed.retryAfterMs;
  } else if (parsed.rateLimitRemaining === 0 && parsed.rateLimitResetMs !== undefined) {
    rawMs = parsed.rateLimitResetMs - nowMs + 1_000;
  } else {
    rawMs = MIN_RATE_LIMIT_BACKOFF_MS * Math.pow(2, Math.min(consecutive, 6));
  }
  return Math.max(MIN_RATE_LIMIT_BACKOFF_MS, Math.min(MAX_RATE_LIMIT_BACKOFF_MS, rawMs));
}

async function probeStarOutcome(
  deps: StarDeps,
  etag?: string,
  prevState?: StarState,
): Promise<ProbeOutcome> {
  const args = ["api", "-i", "--hostname", GH_HOSTNAME];
  if (etag) args.push("-H", `If-None-Match: ${etag}`);
  args.push(`/user/starred/${STAR_REPO}`);

  const result = await deps.runGh(args, API_TIMEOUT_MS);
  if (!result) return { state: "unauthenticated", clearEtag: true, resetBackoff: true };

  if (result.stdout === undefined) {
    if (result.status === 0) return { state: "starred", resetBackoff: true };
    if (result.status === 4) return { state: "unauthenticated", clearEtag: true, resetBackoff: true };
    return { state: "not-starred", resetBackoff: true };
  }

  const now = deps.nowMs();
  const parsed = parseGhHttpResponse(result.stdout, now);
  if (parsed.httpStatus === 200 || parsed.httpStatus === 204) {
    return { state: "starred", etag: parsed.etag, resetBackoff: true };
  }
  if (parsed.httpStatus === 304) {
    return { state: prevState ?? "not-starred", etag: parsed.etag ?? etag, resetBackoff: true };
  }
  if (parsed.httpStatus === 404) {
    return { state: "not-starred", etag: parsed.etag, clearEtag: !parsed.etag, resetBackoff: true };
  }
  if (parsed.httpStatus === 401) {
    return { state: "unauthenticated", clearEtag: true, resetBackoff: true };
  }
  if (parsed.httpStatus === 429 || parsed.retryAfterMs !== undefined || parsed.rateLimitRemaining === 0) {
    return {
      state: prevState ?? "not-starred",
      etag,
      rateLimitBackoffMs: computeRateLimitBackoffMs(parsed, now, consecutiveRateLimits),
    };
  }
  if (parsed.httpStatus === 403) throw new Error("GitHub star status read was forbidden");
  if (parsed.httpStatus === null) {
    if (result.status === 4) return { state: "unauthenticated", clearEtag: true, resetBackoff: true };
    if (result.status === 0) return { state: "starred", resetBackoff: true };
  }
  return { state: prevState ?? "not-starred", etag };
}

/**
 * Probe `gh` for the star state in a single `gh api -i` call. Unauthenticated `gh`
 * exits 4 locally without making a network request; authenticated responses return
 * HTTP 204 (`starred`), 404 (`not-starred`), or 304 (`If-None-Match` cache hit).
 */
export async function probeStarState(deps: StarDeps = defaultDeps): Promise<StarState> {
  return (await probeStarOutcome(deps)).state;
}

/** Cached star state; `gh` is only spawned when the cache is cold or expired and not backed off. */
export async function getStarStatus(deps: StarDeps = defaultDeps): Promise<StarStatus> {
  const now = deps.nowMs();
  if (now < backoffUntil) {
    return { state: cached?.state ?? "not-starred", repo: STAR_REPO, url: STAR_REPO_URL };
  }
  if (cached && now - cached.timestamp < ttlForState(cached.state)) {
    return { state: cached.state, repo: STAR_REPO, url: STAR_REPO_URL };
  }
  if (!inflight) {
    // Stamp with the time the probe STARTED. Reading the clock on completion would push
    // the TTL forward by the probe's own duration, so a caller that advanced its clock
    // past the TTL could still be served the previous answer.
    const startedAt = now;
    const startedGeneration = generation;
    const prevCached = cached;
    // The slot is cleared inside the same continuation that commits the cache. Using
    // `.finally()` for that defers it by a microtask, which leaves a window where the
    // next caller awaits an already-settled probe instead of starting a fresh one.
    const probe = probeStarOutcome(deps, prevCached?.etag, prevCached?.state).then(
      outcome => {
        if (inflight === probe) inflight = null;
        // A write landed while this read was in flight — its result is authoritative.
        if (startedGeneration !== generation) return cached?.state ?? outcome.state;
        const nextEtag = outcome.clearEtag ? undefined : outcome.etag ?? prevCached?.etag;
        if (outcome.rateLimitBackoffMs !== undefined) {
          consecutiveRateLimits += 1;
          backoffUntil = startedAt + outcome.rateLimitBackoffMs;
          cached = {
            timestamp: prevCached?.timestamp ?? 0,
            state: outcome.state,
            ...(nextEtag ? { etag: nextEtag } : {}),
          };
          return outcome.state;
        }
        if (outcome.resetBackoff) {
          consecutiveRateLimits = 0;
          backoffUntil = 0;
        }
        cached = {
          timestamp: startedAt,
          state: outcome.state,
          ...(nextEtag ? { etag: nextEtag } : {}),
        };
        return outcome.state;
      },
      error => {
        if (inflight === probe) inflight = null;
        throw error;
      },
    );
    inflight = probe;
  }
  const state = await inflight;
  return { state, repo: STAR_REPO, url: STAR_REPO_URL };
}

export function invalidateStarStatusCache(): void {
  generation += 1;
  cached = null;
  backoffUntil = 0;
  consecutiveRateLimits = 0;
  inflight = null;
}

/**
 * Route tests must not launch the user's `gh` executable: its installation,
 * authentication helper, and Windows shim are all outside the route contract.
 * Production keeps the real runner; tests install an explicit deterministic
 * dependency and must reset it afterwards.
 */
export function setStarDepsForTests(deps: StarDeps | null): void {
  defaultDeps = deps ?? productionDeps;
  invalidateStarStatusCache();
}

/**
 * Star the repository through the user's `gh` login. Returns the resulting
 * state so the caller does not need a second round trip; an unauthenticated
 * `gh` reports back rather than failing loudly, because the sidebar renders
 * that case as "open GitHub instead".
 *
 * Failures report a fixed reason code. `gh` writes the authenticated account name and
 * request details to stderr, so forwarding that text would leak account data through the
 * management API.
 */
export async function starRepository(
  deps: StarDeps = defaultDeps,
): Promise<{ ok: boolean; status: StarStatus; code?: StarErrorCode }> {
  const result = await deps.runGh(
    ["api", "-i", "--hostname", GH_HOSTNAME, "-X", "PUT", `/user/starred/${STAR_REPO}`],
    API_TIMEOUT_MS,
  );
  if (!result) {
    generation += 1;
    backoffUntil = 0;
    consecutiveRateLimits = 0;
    cached = { timestamp: deps.nowMs(), state: "unauthenticated" };
    return {
      ok: false,
      status: { state: "unauthenticated", repo: STAR_REPO, url: STAR_REPO_URL },
      code: "gh_unavailable",
    };
  }
  const now = deps.nowMs();
  const parsed = result.stdout !== undefined ? parseGhHttpResponse(result.stdout, now) : { httpStatus: null };
  if (parsed.httpStatus === 401 || (parsed.httpStatus === null && result.status === 4)) {
    generation += 1;
    backoffUntil = 0;
    consecutiveRateLimits = 0;
    cached = { timestamp: now, state: "unauthenticated" };
    return {
      ok: false,
      status: { state: "unauthenticated", repo: STAR_REPO, url: STAR_REPO_URL },
      code: "gh_unavailable",
    };
  }
  if (parsed.httpStatus === 403 || parsed.httpStatus === 429) {
    generation += 1;
    if (parsed.httpStatus === 429 || parsed.retryAfterMs !== undefined || parsed.rateLimitRemaining === 0) {
      const backoffMs = computeRateLimitBackoffMs(parsed, now, consecutiveRateLimits);
      consecutiveRateLimits += 1;
      backoffUntil = now + backoffMs;
    }
    const fallbackState: StarState = cached?.state ?? "not-starred";
    cached = {
      timestamp: cached?.timestamp ?? 0,
      state: fallbackState,
      ...(cached?.etag ? { etag: cached.etag } : {}),
    };
    return {
      ok: false,
      status: { state: fallbackState, repo: STAR_REPO, url: STAR_REPO_URL },
      code: "gh_failed",
    };
  }
  const succeeded = parsed.httpStatus === 200 || parsed.httpStatus === 204
    || (parsed.httpStatus === null && result.status === 0);
  if (!succeeded) {
    invalidateStarStatusCache();
    return {
      ok: false,
      status: { state: "not-starred", repo: STAR_REPO, url: STAR_REPO_URL },
      code: "gh_failed",
    };
  }
  // Authoritative: this call just starred the repo. Bumping the generation makes any
  // read that is still in flight discard its now-obsolete observation.
  generation += 1;
  backoffUntil = 0;
  consecutiveRateLimits = 0;
  cached = { timestamp: now, state: "starred" };
  return { ok: true, status: { state: "starred", repo: STAR_REPO, url: STAR_REPO_URL } };
}
