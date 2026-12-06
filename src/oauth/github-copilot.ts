/**
 * GitHub Copilot OAuth (device authorization grant + copilot_internal token exchange).
 *
 * Uses the public VS Code GitHub OAuth app client id (community-proven for Copilot Pro).
 * This is an unofficial bridge — GitHub may tighten or revoke access. See registry note.
 */
import { createHash } from "node:crypto";
import type { GithubCopilotIdentityEvidence, OAuthController, OAuthCredentials } from "./types";

/** VS Code's public GitHub OAuth app — required for copilot_internal/v2/token to succeed. */
export const GITHUB_COPILOT_OAUTH_CLIENT_ID = "Iv1.b507a08c87ecfe98";
export const GITHUB_COPILOT_DEFAULT_API_BASE = "https://api.githubcopilot.com";
export const GITHUB_DEVICE_VERIFY_ORIGIN = "https://github.com";
export const GITHUB_DEVICE_VERIFY_PATH = "/login/device";

const DEVICE_CODE_URL = "https://github.com/login/device/code";
const ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
const COPILOT_TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";
const GITHUB_USER_URL = "https://api.github.com/user";

const OAUTH_SCOPE = "read:user";
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_DEVICE_FLOW_TTL_MS = 15 * 60 * 1000;
const OAUTH_EXPIRY_SKEW_MS = 2 * 60 * 1000;
const MIN_POLL_MS = 1000;
/** OAuth error codes that make a refresh terminally dead (safe to surface verbatim). */
const TERMINAL_OAUTH_ERROR_CODES = new Set(["invalid_grant", "access_denied", "expired_token"]);
const IDENTITY_RETRY_DELAY_MS = 500;
const MAX_CACHE_ENTRIES = 64;
const MIN_RATE_LIMIT_BACKOFF_MS = 30_000;
const MAX_RATE_LIMIT_BACKOFF_MS = 10 * 60 * 1000;
const SAFE_ETAG = /^(?:W\/)?"[^"\r\n]{1,512}"$/;

interface RateLimitEntry {
  until: number;
  status: number;
  consecutive: number;
}

interface GithubIdentity {
  accountId: string;
  email?: string;
}

interface UserIdentityCacheEntry {
  etag: string;
  identity: GithubIdentity;
}

function canonicalGithubAccountId(id: unknown): string | undefined {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? String(id) : undefined;
}

function bindGithubCopilotIdentity(accountId: string, grant: string): GithubCopilotIdentityEvidence {
  return { v: 1, grantBinding: createHash("sha256").update(JSON.stringify([accountId, grant])).digest("hex") };
}

export function normalizeGithubCopilotIdentity(
  credential: Pick<OAuthCredentials, "accountId" | "refresh" | "githubCopilotIdentity">,
): GithubCopilotIdentityEvidence | undefined {
  const { accountId, refresh, githubCopilotIdentity } = credential;
  if (!accountId || canonicalGithubAccountId(Number(accountId)) !== accountId || !refresh || githubCopilotIdentity?.v !== 1) return undefined;
  const bound = bindGithubCopilotIdentity(accountId, refresh);
  return githubCopilotIdentity.grantBinding === bound.grantBinding ? bound : undefined;
}

const rateLimitBackoffs = new Map<string, RateLimitEntry>();
const userEtagCache = new Map<string, UserIdentityCacheEntry>();

function tokenKey(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

function setBoundedEntry<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function clearGithubCopilotCachesForTests(): void {
  rateLimitBackoffs.clear();
  userEtagCache.clear();
}

function parseRateLimitBackoffMs(headers: Headers | undefined, consecutive: number, nowMs = Date.now()): number {
  let rawMs: number | undefined;
  const retryAfter = headers?.get("retry-after");
  if (retryAfter !== null && retryAfter !== undefined) {
    const sec = Number(retryAfter);
    if (Number.isFinite(sec) && sec >= 0) {
      rawMs = sec * 1000;
    } else {
      const parsed = Date.parse(retryAfter);
      if (Number.isFinite(parsed)) rawMs = Math.max(0, parsed - nowMs);
    }
  }
  if (rawMs === undefined && headers?.get("x-ratelimit-remaining") === "0") {
    const resetSec = Number(headers.get("x-ratelimit-reset"));
    if (Number.isFinite(resetSec)) rawMs = Math.max(0, resetSec * 1000 - nowMs + 1000);
  }
  if (rawMs === undefined) {
    rawMs = MIN_RATE_LIMIT_BACKOFF_MS * Math.pow(2, Math.min(consecutive, 5));
  }
  return Math.max(MIN_RATE_LIMIT_BACKOFF_MS, Math.min(MAX_RATE_LIMIT_BACKOFF_MS, rawMs));
}

function isRateLimitedStatus(status: number, headers?: Headers): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  return headers?.get("x-ratelimit-remaining") === "0" || Boolean(headers?.get("retry-after"));
}

function assertNotRateLimited(scope: string, action: string, nowMs = Date.now()): void {
  const entry = rateLimitBackoffs.get(scope);
  if (!entry) return;
  if (nowMs >= entry.until) {
    rateLimitBackoffs.delete(scope);
    return;
  }
  throw githubCopilotHttpError(action, entry.status);
}

function recordRateLimit(scope: string, status: number, headers?: Headers, nowMs = Date.now()): void {
  if (!isRateLimitedStatus(status, headers)) return;
  const prev = rateLimitBackoffs.get(scope);
  const consecutive = prev ? prev.consecutive + 1 : 0;
  const backoffMs = parseRateLimitBackoffMs(headers, consecutive, nowMs);
  setBoundedEntry(rateLimitBackoffs, scope, {
    until: nowMs + backoffMs,
    status,
    consecutive: consecutive + 1,
  });
}

class GithubCopilotHttpError extends Error {
  readonly status: number;
  constructor(action: string, status: number) {
    super(`GitHub Copilot ${action} failed (${status})`);
    this.name = "GithubCopilotHttpError";
    this.status = status;
  }
}

/** Honest OpenCodex client fingerprint; VS Code-shaped values only if API requires them later. */
export const GITHUB_COPILOT_EDITOR_HEADERS: Readonly<Record<string, string>> = {
  "Editor-Version": "opencodex/0.1.0",
  "Editor-Plugin-Version": "opencodex/0.1.0",
  "Copilot-Integration-Id": "vscode-chat",
  "User-Agent": "opencodex",
  Accept: "application/json",
};

interface DeviceAuthorizationResponse {
  user_code?: string;
  device_code?: string;
  verification_uri?: string;
  verification_uri_complete?: string;
  expires_in?: number;
  interval?: number;
  error?: string;
  error_description?: string;
}

interface GithubTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
  interval?: number;
}

interface CopilotTokenResponse {
  token?: string;
  expires_at?: number;
  refresh_in?: number;
  endpoints?: { api?: string };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Login cancelled"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("Login cancelled"));
    }, { once: true });
  });
}

/** Status-only errors — never echo response bodies (may contain tokens). */
export function githubCopilotHttpError(action: string, status: number): Error {
  return new GithubCopilotHttpError(action, status);
}

export function buildGithubDeviceVerifyUrl(userCode: string): string {
  const code = userCode.trim();
  if (!code || !/^[A-Z0-9-]+$/i.test(code)) {
    throw new Error("GitHub Copilot device flow returned an invalid user code");
  }
  return `${GITHUB_DEVICE_VERIFY_ORIGIN}${GITHUB_DEVICE_VERIFY_PATH}?user_code=${encodeURIComponent(code)}`;
}

/**
 * Allowlist for browser-open URLs. Prefer {@link buildGithubDeviceVerifyUrl}; this rejects
 * phishing redirects if a caller still passes a server-supplied verification URI.
 */
export function isAllowedGithubDeviceVerifyUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.hostname.toLowerCase() !== "github.com") return false;
    if (parsed.port && parsed.port !== "443") return false;
    const path = parsed.pathname.replace(/\/+$/, "") || "/";
    return path === GITHUB_DEVICE_VERIFY_PATH;
  } catch {
    return false;
  }
}

/**
 * Tight allowlist for Copilot API hosts from token `endpoints.api`.
 * Rejects IPs, localhost, non-HTTPS, userinfo, and non-default ports.
 */
export function validateCopilotApiBaseUrl(raw: string | undefined | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (parsed.port && parsed.port !== "443") return undefined;
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost")) {
    return undefined;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return undefined;
  if (host !== "api.githubcopilot.com" && !host.endsWith(".githubcopilot.com")) return undefined;
  // Normalize to origin only (no path/query from the network).
  return `https://${host}`;
}

export function resolveCopilotApiBaseUrl(raw: string | undefined | null): string {
  return validateCopilotApiBaseUrl(raw) ?? GITHUB_COPILOT_DEFAULT_API_BASE;
}

async function requestDeviceAuthorization(signal?: AbortSignal): Promise<{
  userCode: string;
  deviceCode: string;
  verifyUrl: string;
  expiresInMs: number;
  intervalMs: number;
}> {
  const response = await fetch(DEVICE_CODE_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "opencodex",
    },
    body: new URLSearchParams({
      client_id: GITHUB_COPILOT_OAUTH_CLIENT_ID,
      scope: OAUTH_SCOPE,
    }),
    signal,
  });
  if (!response.ok) throw githubCopilotHttpError("device authorization", response.status);
  const payload = (await response.json()) as DeviceAuthorizationResponse;
  if (!payload.user_code || !payload.device_code) {
    throw new Error("GitHub Copilot device authorization response missing required fields");
  }
  // Construct verify URL ourselves — never trust verification_uri_complete for openUrl.
  const verifyUrl = buildGithubDeviceVerifyUrl(payload.user_code);
  return {
    userCode: payload.user_code,
    deviceCode: payload.device_code,
    verifyUrl,
    expiresInMs: typeof payload.expires_in === "number" ? payload.expires_in * 1000 : DEFAULT_DEVICE_FLOW_TTL_MS,
    intervalMs: typeof payload.interval === "number" && payload.interval > 0
      ? payload.interval * 1000
      : DEFAULT_POLL_INTERVAL_MS,
  };
}

async function pollGithubDeviceToken(
  deviceCode: string,
  intervalMs: number,
  expiresInMs: number,
  signal?: AbortSignal,
): Promise<{ access: string; refresh?: string }> {
  const deadline = Date.now() + expiresInMs;
  let waitMs = Math.max(MIN_POLL_MS, intervalMs);
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("Login cancelled");
    // RFC 8628: wait the interval BEFORE every poll — an immediate first request is a
    // cadence violation GitHub may answer with slow_down.
    await sleep(waitMs, signal);
    if (Date.now() >= deadline) break;
    const response = await fetch(ACCESS_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "opencodex",
      },
      body: new URLSearchParams({
        client_id: GITHUB_COPILOT_OAUTH_CLIENT_ID,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
      // Bound each poll by the remaining lifetime so a hung fetch cannot outlive the flow.
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(MIN_POLL_MS, deadline - Date.now()))])
        : AbortSignal.timeout(Math.max(MIN_POLL_MS, deadline - Date.now())),
    });
    const payload = (await response.json().catch(() => ({}))) as GithubTokenResponse;
    if (response.ok && payload.access_token) {
      // Classic OAuth apps issue a non-expiring `gho_` access token with NO refresh token;
      // expiring-token apps add `ghr_`. Both are valid device-flow successes.
      return {
        access: payload.access_token,
        ...(payload.refresh_token ? { refresh: payload.refresh_token } : {}),
      };
    }
    const error = payload.error;
    if (error === "authorization_pending") {
      continue;
    }
    if (error === "slow_down") {
      // RFC 8628 §3.5: slow_down means increase the interval by 5 seconds; the
      // server-provided `interval` wins when it demands even more.
      const retryAfter = typeof payload.interval === "number" && payload.interval > 0
        ? payload.interval * 1000
        : 0;
      waitMs = Math.max(waitMs + 5000, retryAfter);
      continue;
    }
    if (error === "expired_token") throw new Error("GitHub Copilot device authorization expired");
    if (error === "access_denied") throw new Error("GitHub Copilot device authorization denied");
    if (error === "unsupported_grant_type" || error === "incorrect_device_code") {
      throw new Error(`GitHub Copilot device flow failed (${error})`);
    }
    if (!response.ok && isRateLimitedStatus(response.status, response.headers)) {
      const remaining = deadline - Date.now();
      const backoffMs = parseRateLimitBackoffMs(response.headers, 0);
      if (remaining > backoffMs + MIN_POLL_MS) {
        waitMs = Math.max(waitMs + 5000, backoffMs);
        continue;
      }
    }
    if (!response.ok) throw githubCopilotHttpError("device token poll", response.status);
    throw new Error(`GitHub Copilot device flow failed (${error ?? "unknown"})`);
  }
  throw new Error("GitHub Copilot device flow timed out");
}

async function refreshGithubAccessToken(
  refreshToken: string,
  signal?: AbortSignal,
  onRotation?: (refresh: string) => Promise<void>,
): Promise<{ access: string; refresh: string }> {
  const scope = `refresh:${tokenKey(refreshToken)}`;
  assertNotRateLimited(scope, "token refresh");
  const response = await fetch(ACCESS_TOKEN_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "opencodex",
    },
    body: new URLSearchParams({
      client_id: GITHUB_COPILOT_OAUTH_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
    signal,
  });
  const payload = (await response.json().catch(() => ({}))) as GithubTokenResponse;
  if (!response.ok) {
    if (isRateLimitedStatus(response.status, response.headers)) {
      recordRateLimit(scope, response.status, response.headers);
    }
    // Extract ONLY the allowlisted OAuth error code — never the body or error_description,
    // which can echo credential material. The code lets the shared terminal-refresh
    // detector mark the account needsReauth instead of retrying a revoked grant forever.
    const code = payload.error && TERMINAL_OAUTH_ERROR_CODES.has(payload.error) ? payload.error : undefined;
    throw new Error(
      code
        ? `GitHub Copilot token refresh failed: ${code} (HTTP ${response.status})`
        : `GitHub Copilot token refresh failed (${response.status})`,
    );
  }
  rateLimitBackoffs.delete(scope);
  const refresh = typeof payload.refresh_token === "string" && payload.refresh_token ? payload.refresh_token : refreshToken;
  if (refresh !== refreshToken) await onRotation?.(refresh);
  if (typeof payload.access_token !== "string" || !payload.access_token) {
    throw new Error("GitHub Copilot token refresh missing access token");
  }
  return { access: payload.access_token, refresh };
}

async function exchangeCopilotToken(githubAccessToken: string, signal?: AbortSignal): Promise<{
  access: string;
  expires: number;
  apiBaseUrl: string;
}> {
  const scope = `copilot:${tokenKey(githubAccessToken)}`;
  assertNotRateLimited(scope, "token exchange");
  const response = await fetch(COPILOT_TOKEN_URL, {
    method: "GET",
    headers: {
      ...GITHUB_COPILOT_EDITOR_HEADERS,
      Authorization: `token ${githubAccessToken}`,
    },
    signal,
  });
  if (!response.ok) {
    if (isRateLimitedStatus(response.status, response.headers)) {
      recordRateLimit(scope, response.status, response.headers);
    }
    throw githubCopilotHttpError("token exchange", response.status);
  }
  rateLimitBackoffs.delete(scope);
  const payload = (await response.json().catch(() => ({}))) as CopilotTokenResponse;
  if (!payload.token || typeof payload.token !== "string") {
    throw new Error("GitHub Copilot token exchange missing token");
  }
  let expires: number;
  if (typeof payload.expires_at === "number" && Number.isFinite(payload.expires_at)) {
    // expires_at is unix seconds from GitHub.
    expires = payload.expires_at * 1000 - OAUTH_EXPIRY_SKEW_MS;
  } else if (typeof payload.refresh_in === "number" && payload.refresh_in > 0) {
    expires = Date.now() + payload.refresh_in * 1000 - OAUTH_EXPIRY_SKEW_MS;
  } else {
    expires = Date.now() + 25 * 60 * 1000 - OAUTH_EXPIRY_SKEW_MS;
  }
  return {
    access: payload.token,
    expires,
    apiBaseUrl: resolveCopilotApiBaseUrl(payload.endpoints?.api),
  };
}

async function fetchGithubIdentityOnce(githubAccessToken: string, signal?: AbortSignal): Promise<GithubIdentity | undefined> {
  const key = tokenKey(githubAccessToken);
  const scope = `user:${key}`;
  assertNotRateLimited(scope, "identity lookup");
  const cached = userEtagCache.get(key);
  const reqHeaders: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${githubAccessToken}`,
    "User-Agent": "opencodex",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (cached) reqHeaders["If-None-Match"] = cached.etag;

  const response = await fetch(GITHUB_USER_URL, {
    headers: reqHeaders,
    redirect: "error",
    signal,
  });
  if (response.status === 304 && cached) {
    rateLimitBackoffs.delete(scope);
    const refreshedEtag = response.headers.get("etag");
    if (refreshedEtag && SAFE_ETAG.test(refreshedEtag)) cached.etag = refreshedEtag;
    return cached.identity;
  }
  if (!response.ok) {
    if (isRateLimitedStatus(response.status, response.headers)) {
      recordRateLimit(scope, response.status, response.headers);
    }
    throw githubCopilotHttpError("identity lookup", response.status);
  }
  rateLimitBackoffs.delete(scope);
  userEtagCache.delete(key);
  const user: { id?: unknown; email?: unknown } | null = await response.json();
  const accountId = canonicalGithubAccountId(user?.id);
  if (!accountId) return undefined;
  const email = user?.email;
  const identity: GithubIdentity = {
    accountId,
    ...(typeof email === "string" && email.includes("@") ? { email } : {}),
  };
  const etag = response.headers.get("etag");
  if (etag && SAFE_ETAG.test(etag)) {
    setBoundedEntry(userEtagCache, key, { etag, identity });
  }
  return identity;
}

/**
 * Identity is REQUIRED for multi-account safety: an identity-less credential would
 * replace the active slot in the auth store and clobber another GitHub account. One
 * retry covers transient 5xx/network /user failures; auth and rate-limit failures fail
 * immediately without hammering GitHub.
 */
async function fetchGithubIdentity(githubAccessToken: string, signal?: AbortSignal): Promise<GithubIdentity> {
  try {
    const identity = await fetchGithubIdentityOnce(githubAccessToken, signal);
    if (identity) return identity;
  } catch (error) {
    if (
      error instanceof GithubCopilotHttpError &&
      (error.status === 401 || error.status === 403 || error.status === 429)
    ) {
      throw error;
    }
  }
  await sleep(IDENTITY_RETRY_DELAY_MS, signal);
  const identity = await fetchGithubIdentityOnce(githubAccessToken, signal);
  if (!identity) throw new Error("Could not verify GitHub account identity — retry the login");
  return identity;
}

/**
 * The credential `refresh` field carries the DURABLE GitHub grant:
 * - `ghr_…` refresh token (expiring-token apps) → renewed via the refresh grant;
 * - `gho_…` access token (classic apps, no refresh token) → re-exchanged directly.
 * The `access` field always holds the short-lived Copilot API token.
 * On refresh, previously verified identity for the same durable grant skips `/user`.
 */
async function credentialsFromGithubAccess(
  githubAccess: string,
  durableGrant: string,
  signal?: AbortSignal,
  existingIdentity?: GithubIdentity,
): Promise<OAuthCredentials> {
  assertNotRateLimited(`copilot:${tokenKey(githubAccess)}`, "token exchange");
  const [copilot, identity] = await Promise.all([
    exchangeCopilotToken(githubAccess, signal),
    existingIdentity ?? fetchGithubIdentity(githubAccess, signal),
  ]);
  return {
    ...copilot, ...identity, refresh: durableGrant, source: "oauth",
    githubCopilotIdentity: bindGithubCopilotIdentity(identity.accountId, durableGrant),
  };
}

export async function loginGithubCopilot(ctrl: OAuthController): Promise<OAuthCredentials> {
  const device = await requestDeviceAuthorization(ctrl.signal);
  if (!isAllowedGithubDeviceVerifyUrl(device.verifyUrl)) {
    throw new Error("GitHub Copilot refused to open a non-allowlisted verification URL");
  }
  ctrl.onAuth?.({
    url: device.verifyUrl,
    instructions: `Enter code: ${device.userCode}`,
    deviceCode: device.userCode,
  });
  ctrl.onProgress?.("Waiting for GitHub device authorization…");
  const github = await pollGithubDeviceToken(
    device.deviceCode,
    device.intervalMs,
    device.expiresInMs,
    ctrl.signal,
  );
  ctrl.onProgress?.("Exchanging GitHub token for Copilot access…");
  // Access-only responses (classic gho_ tokens) store the access token itself as the
  // durable grant; expiring-token apps store the ghr_ refresh token.
  return credentialsFromGithubAccess(github.access, github.refresh ?? github.access, ctrl.signal);
}

/**
 * Refresh = renew the durable GitHub grant, then Copilot re-exchange.
 * `refreshToken` is credentials.refresh: a `ghr_` token runs the GitHub refresh grant;
 * anything else (a durable `gho_` access token) re-exchanges directly — both shapes
 * recover expiry AND upstream 401s.
 */
export async function refreshGithubCopilotToken(
  refreshToken: string,
  signal?: AbortSignal,
  credential?: OAuthCredentials,
  checkpointRotation?: (checkpoint: OAuthCredentials) => Promise<void>,
): Promise<OAuthCredentials> {
  const existingIdentity = credential?.refresh === refreshToken && credential.accountId && normalizeGithubCopilotIdentity(credential)
    ? { accountId: credential.accountId, ...(credential.email ? { email: credential.email } : {}) }
    : undefined;
  if (refreshToken.startsWith("ghr_")) {
    const github = await refreshGithubAccessToken(refreshToken, signal, credential && checkpointRotation
      ? refresh => checkpointRotation({
        ...credential, refresh, access: "", expires: 0,
        githubCopilotIdentity: existingIdentity ? bindGithubCopilotIdentity(existingIdentity.accountId, refresh) : undefined,
      })
      : undefined);
    return credentialsFromGithubAccess(github.access, github.refresh, signal, existingIdentity);
  }
  return credentialsFromGithubAccess(refreshToken, refreshToken, signal, existingIdentity);
}
