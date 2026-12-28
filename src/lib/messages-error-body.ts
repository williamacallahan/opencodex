import { carryReplayRefusal, isNonReplayableResponse, isReplayRefusalResponse, markResponseNonReplayable } from "./upstream-retry";
import { ANTHROPIC_PRIMARY_INSTANCE } from "../providers/anthropic-instance-id";
import { interceptEntrypoint } from "../claude/intercept/client-class";
import { appendClientRetryIn, formatClientRetryAfter } from "./client-retry-after";
import { isFinalUsageLimit, isUsageLimited, modelHoldMessage, modelHoldsOf, nextAvailableAt, type ModelHold } from "./usage-limit";
import {
  ANTHROPIC_ERROR_CODES, ANTHROPIC_ERROR_TYPES, CLAUDE_CONTEXT_OVERFLOW_MESSAGE,
  CLIENT_ERROR_CONTRACTS, clientErrorCodeMessage, upstreamContinuationMessage, actionableRefusalMessage, isProxyError, attachComboFailureEvidence, carryProxyError, proxyErrorPresentation, comboFailureEvidence, markProxyError, type ProxyErrorPresentation, type ClientErrorContract,
} from "./client-error-body";
import { classifyUpstreamCondition, upstreamConditionMessage, type UpstreamCondition, type UpstreamConditionEvidence } from "./upstream-condition";
import { redactSecretString } from "./redact";
import { CYBER_POLICY_ERROR_CODE } from "./errors";

type Rec = Record<string, unknown>;
const STATUS_TYPES: ReadonlyMap<number, string> = new Map([
  [401, "authentication_error"], [402, "billing_error"], [403, "permission_error"],
  [404, "not_found_error"], [409, "conflict_error"], [413, "request_too_large"],
  [429, "rate_limit_error"], [504, "timeout_error"], [529, "overloaded_error"],
]);
/** Select the owned sentence from the message this path previously delivered. */
export function messagesOverflowPresentation(baselineMessage: unknown): boolean {
  if (typeof baselineMessage !== "string") return false;
  const message = baselineMessage.toLowerCase();
  return message.includes("prompt is too long") || message.includes("input is too long for requested model");
}

/** Preserve the former JSON role display decision without rendering caller values. */
export function messagesRolePresentation(role: unknown): { overflow: boolean; coercionFailed: boolean } {
  let overflow = false;
  const active = new WeakSet<unknown[]>();
  const stack: { array: unknown[]; index: number }[] = [];
  let value = role;
  for (;;) {
    if (typeof value === "string") overflow ||= messagesOverflowPresentation(value);
    else if (Array.isArray(value)) {
      if (!active.has(value)) { active.add(value); stack.push({ array: value, index: 0 }); }
    } else if (value !== null && typeof value === "object" && Object.hasOwn(value, "toString")) {
      return { overflow: false, coercionFailed: true };
    }
    let next = false;
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.index < frame.array.length) { value = frame.array[frame.index++]; next = true; break; }
      active.delete(frame.array); stack.pop();
    }
    if (!next) return { overflow, coercionFailed: false };
  }
}

export function isMessagesErrorEnvelope(value: unknown): value is Rec {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Rec;
  const error = body.error;
  return body.type === "error" || (error !== null && typeof error === "object" && !Array.isArray(error)
    && (typeof (error as Rec).type === "string" || typeof (error as Rec).message === "string"));
}
/** Match the SDK's diagnostic selection on the parsed body or non-JSON response text. */
function messagesErrorDiagnostic(value: unknown, fallback: string | undefined): string | undefined {
  const message = value !== null && typeof value === "object" && Object.hasOwn(value, "message")
    ? (value as Rec).message : undefined;
  return message ? typeof message === "string" ? message : JSON.stringify(message)
    : value ? JSON.stringify(value) : fallback;
}
export function messagesRelayedOverflowPresentation(text: string, parsed: unknown): boolean {
  return messagesOverflowPresentation(messagesErrorDiagnostic(parsed, text));
}
/** The pinned SSE APIError uses the parsed-or-raw whole body and no HTTP fallback. */
export function messagesSseErrorOverflowPresentation(data: string, parsed: unknown): boolean {
  return messagesOverflowPresentation(messagesErrorDiagnostic(parsed ?? data, undefined) || "(no status code or body)");
}

export interface OwnedAnthropicErrorOptions {
  status: number;
  type?: string;
  code?: string;
  evidence: UpstreamConditionEvidence;
  overflow?: boolean;
  contract?: ClientErrorContract;
  condition?: UpstreamCondition;
  /** Proxy-written sentence for a spent allowance the evidence names. */
  usageLimitMessage?: string;
  /** An object marked by the local producer; serialized fields cannot grant ownership. */
  localError?: { message: string };
}
export function ownedAnthropicErrorPayload(options: OwnedAnthropicErrorOptions): Rec {
  const type = ANTHROPIC_ERROR_TYPES.get(options.type ?? "")
    ?? STATUS_TYPES.get(options.status) ?? (options.status >= 500 ? "api_error" : "invalid_request_error");
  const code = options.code === "thread_unsupported_request" ? undefined : ANTHROPIC_ERROR_CODES.get(options.code ?? "");
  const message = options.overflow ? CLAUDE_CONTEXT_OVERFLOW_MESSAGE
    : options.localError && isProxyError(options.localError) ? fixedLocalMessage(options.localError, options.evidence.code ?? code, options.evidence.type) ?? options.localError.message
    : actionableRefusalMessage(options.evidence, code ?? null, options.contract)
      ?? (options.contract ? CLIENT_ERROR_CONTRACTS[options.contract] : undefined)
      ?? (options.condition ? upstreamConditionMessage(options.condition) : undefined)
      ?? (options.status === 400 && options.evidence.code === CYBER_POLICY_ERROR_CODE && !options.usageLimitMessage
        && (options.code === undefined || options.code === CYBER_POLICY_ERROR_CODE)
        ? `The provider declined this request under its cybersecurity policy (${CYBER_POLICY_ERROR_CODE}).` : undefined)
      ?? clientErrorCodeMessage(code)
      ?? upstreamContinuationMessage(options.evidence)
      ?? options.usageLimitMessage
      ?? upstreamConditionMessage(classifyUpstreamCondition(options.evidence) ?? "upstream_failed");
  return { type: "error", error: { type, message, ...(code ? { code } : {}) } };
}
export function ownedAnthropicErrorResponse(options: OwnedAnthropicErrorOptions, legacy?: Rec): Response {
  const response = Response.json(ownedAnthropicErrorPayload(options), { status: options.status, headers: { "Content-Type": "application/json" } });
  return legacy === undefined ? response : attachComboFailureEvidence(response, JSON.stringify(legacy));
}
/** The Messages-shaped 404 for a client-named model whose row is switched off, owned like its sibling local refusals. */
export function ownedDisabledModelResponse(message: string): Response {
  return markProxyError(ownedAnthropicErrorResponse({ status: 404, type: "invalid_request_error", evidence: { status: 404 },
    localError: markProxyError({ message }) }));
}
/** Admission and presentation use separate numbers; this bounds display only. */
export function boundedMessagesDisplayCount(value: number): string | undefined {
  return Number.isSafeInteger(value) && value >= 0 && value <= 1e12 ? String(value) : undefined;
}

const METHOD: ReadonlyMap<string, string> = new Map(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"].map(method => [method, method]));
const MESSAGES_PATH: ReadonlyMap<string, string> = new Map([["/v1/messages", "/v1/messages"], ["/v1/messages/count_tokens", "/v1/messages/count_tokens"]]);
/** Other listeners retain their own endpoint diagnostics. */
export function messagesUnknownEndpointMessage(req: Request): string {
  const method = METHOD.get(req.method) ?? "unsupported";
  const path = new URL(req.url).pathname;
  const localPath = MESSAGES_PATH.get(path);
  if (localPath) return `Unknown endpoint: ${method} ${localPath}`;
  const safePath = redactSecretString(path.replace(/[\u0000-\u001f\u007f]/g, "")).slice(0, 120);
  return `Unknown endpoint: ${method} ${safePath}`;
}

/** Surface projection uses construction metadata; shared producer bodies retain their own wire. */
const FIXED_MESSAGES: ReadonlyMap<ProxyErrorPresentation, string> = new Map([
  ["roster", "The selected Google Antigravity account does not list the requested model. Choose a model your accounts list, select an account with access, or review account failover settings before retrying."],
  ["pacing", "The provider request queue is full or has expired. Wait for queued requests to finish, then retry."],
  ["input", "The input exceeds the configured admission limit. Start a new session or choose a model with a larger input limit."],
  ["outbound", "The provider request body exceeds the configured limit. Reduce the request size before retrying."],
  ["inbound", "The request body exceeds the configured limit. Reduce the request size before retrying."],
  ["send", "request send budget exhausted before dispatch"],
  ["cooldown", "The selected Codex account is cooling down. Run 'ocx account list openai' to find the id, then 'ocx account clear-cooldown openai <id>' to lift it, or switch accounts with 'ocx account use openai <id>'."],
  ["cooldown_pinned", "The selected Codex account is cooling down. This request is pinned to that selector and will not switch accounts; choose another account-qualified model or retry later."],
  ["hard_lock", "Codex main account is blocked by the main-account quota policy. Choose another account, wait for quota to reset, or disable codexMainAccountHardLock in Settings."],
  ["recovery", "The selected Codex account is held after repeated upstream failures and the pool's recovery budget for this window is spent, so nothing was sent upstream. Retry later. This clears on its own as the account recovers; no cooldown to lift and no account to switch."],
  ["usage", "Every account that can serve this model has reached its usage limit. Wait for a reset or choose another model."],
  ["usage_fable", "Every account that can serve Fable has reached its Fable usage limit; other Claude models (such as Opus or Sonnet) still have capacity. Wait for a reset or switch models."],
  ["model_availability", "The requested model is unavailable for the selected account. Choose a supported model or retry when it becomes available."],
  ["oauth_login", "The configured provider needs sign-in. Run ocx login for that provider, then retry."],
  ["discovery", "Antigravity login could not discover a Cloud Code Assist project for this account. Ensure the account has Antigravity/Cloud Code Assist access and try again."],
  ["muse_http", "The Muse Code credential was rejected by the Meta Model API. Renew it with `muse login` or copy it again from https://dev.meta.ai, then retry."],
  ["config", "The configured OAuth provider is unsupported. Remove or reconfigure the provider in the OpenCodex configuration."],
  ["workflow", "The configured token ceiling is spent, so this send was refused before contacting a provider. Review the task, account and pool spending limits to grant more."],
  ["workflow_unbound", "The configured token ceiling is spent, including unassigned provider-pool history. Resolve verified pool mappings or adjust the spending limits before retrying."],
  ["scope", "The requested model is not allowed for this API key."],
  ["body_stall", "anthropic passthrough body stalled: no upstream bytes arrived before the configured timeout"],
  ["body_overflow", "anthropic passthrough body exceeded the safe limit"],
  ["combo", "No available targets for combo; review target availability, quota and cooldowns before retrying."],
  ["pool_refresh", "Codex credential refresh did not complete for the selected Codex pool account; retry this request. If it keeps failing, sign in to that account again."],
  ["copilot", "GitHub Copilot Auto negotiation failed; retry or check your Copilot account permissions."],
]);
const LOCAL_CODES: ReadonlyMap<string, ProxyErrorPresentation> = new Map([
  ["request_send_budget_exhausted", "send"], ["send_budget_exhausted", "send"], ["model_not_allowed_for_key", "scope"],
]);
/** Only the primary Anthropic pool is loaded from fleet setup tokens (`cswap-fleet-tokens hub`); pool 2 and every other OAuth provider sign in with `ocx login`. */
function presentationMessage(kind: ProxyErrorPresentation): string | undefined {
  if (!kind.startsWith("oauth_login:")) return FIXED_MESSAGES.get(kind);
  const provider = kind.slice("oauth_login:".length);
  return `The ${provider} provider needs sign-in. ${provider === ANTHROPIC_PRIMARY_INSTANCE ? "Run cswap-fleet-tokens hub" : "Run ocx login for that provider"}, then retry.`;
}
function fixedLocalMessage(local: object, code?: string, type?: string): string | undefined {
  const kind = proxyErrorPresentation(local) ?? LOCAL_CODES.get(code ?? "") ?? LOCAL_CODES.get(type ?? "");
  return kind === undefined ? undefined : presentationMessage(kind);
}
function isMessagesRequest(req: Request): boolean {
  const path = new URL(req.url).pathname;
  return path === "/v1/messages" || path === "/v1/messages/count_tokens";
}
/** One account ran out while the provider still has others, so the next attempt can be served. */
export const ACCOUNT_USAGE_LIMIT_MESSAGE = "The account serving this session reached its usage limit; retry to continue on another account.";
/** The Chat envelope of the same answer: retryable, because the next attempt reaches another account. */
export function accountUsageLimitPayload() {
  return { error: { message: ACCOUNT_USAGE_LIMIT_MESSAGE, type: "rate_limit_error", param: null, code: "rate_limit_exceeded" } };
}

/**
 * Claude Code writes "Server is temporarily limiting requests (not your usage limit)" before the
 * message of every 429 a subscription session receives, whatever the body says. A usage limit that a
 * retry cannot outlast therefore leaves as 402 `billing_error`, which it shows as written and does not
 * retry, and one that a retry can outlast as 529. Every other client keeps the 429 its SDK expects.
 */
function usageLimitMessagesResponse(req: Request, response: Response, holds: readonly ModelHold[]): Response {
  const now = Date.now();
  const next = nextAvailableAt(holds);
  const claudeCode = interceptEntrypoint(req.headers.get("user-agent")) !== null;
  const status = !claudeCode ? 429 : isFinalUsageLimit(holds, now) ? 402 : 529;
  // Without a date the provider's own wait is the best advice there is, so it stands.
  const final = status === 402 || (isFinalUsageLimit(holds, now) && (next !== null || !response.headers.has("retry-after")));
  const headers = new Headers(response.headers);
  for (const name of ["content-length", "content-encoding"]) headers.delete(name);
  headers.set("content-type", "application/json");
  if (final) {
    headers.set("x-should-retry", "false");
    if (next !== null) headers.set("retry-after", formatClientRetryAfter((next - now) / 1000)!);
  }
  const sibling = proxyErrorPresentation(response) === "usage_fable" ? " Other Claude models (such as Opus or Sonnet) still have capacity." : "";
  const body = { type: "error", error: { type: status === 402 ? "billing_error" : status === 529 ? "overloaded_error" : "rate_limit_error",
    message: modelHoldMessage(holds, now) + sibling, code: "usage_limit_reached" } };
  const out = carryProxyError(response, new Response(JSON.stringify(body), { status, headers }));
  if (isNonReplayableResponse(response)) markResponseNonReplayable(out);
  const evidence = comboFailureEvidence(response);
  return evidence === undefined ? out : attachComboFailureEvidence(out, evidence);
}

export async function normalizeMessagesProxyRefusal(req: Request, response: Response): Promise<Response> {
  if (response.ok) return response;
  const holds = modelHoldsOf(response);
  // The strict listener forwards upstream bytes as they are; only a refusal written here carries holds.
  const messagesRequest = isMessagesRequest(req) || /^\/strict\/v1\/messages(?:\/count_tokens)?$/.test(new URL(req.url).pathname);
  if (messagesRequest && isUsageLimited(holds) && !isReplayRefusalResponse(response)) return usageLimitMessagesResponse(req, response, holds);
  if (messagesRequest && holds?.length === 0 && response.status === 429 && !isReplayRefusalResponse(response)
    && interceptEntrypoint(req.headers.get("user-agent")) !== null) {
    const headers = new Headers(response.headers); headers.delete("content-length");
    return carryProxyError(response, Response.json({ type: "error", error: { type: "overloaded_error", message: ACCOUNT_USAGE_LIMIT_MESSAGE } }, { status: 529, headers }));
  }
  if (!isMessagesRequest(req) || !isProxyError(response)) return response;
  const kind = proxyErrorPresentation(response);
  if (kind === undefined) return response;
  const message = kind === "combo" && holds?.length ? modelHoldMessage(holds) : presentationMessage(kind);
  if (message === undefined) throw new Error("Unknown local Messages presentation");
  const original = await response.clone().json() as Rec;
  const error = original.error as Rec;
  // A combo or pool usage refusal keeps its earliest recovery; the header is already clamped seconds.
  const presented = kind === "combo" || kind === "usage" || kind === "usage_fable" ? appendClientRetryIn(message, response.headers.get("retry-after")) : message;
  // Behind a 429 Claude Code would call this "not your usage limit", which is false for the spent target.
  const overloaded = kind === "combo" && response.status === 429 && holds?.length && interceptEntrypoint(req.headers.get("user-agent")) !== null;
  const next = { ...error, ...(overloaded ? { type: "overloaded_error" } : {}), message: messagesOverflowPresentation(error.message) ? CLAUDE_CONTEXT_OVERFLOW_MESSAGE : presented };
  if (kind === "scope") delete (next as Rec).model;
  const headers = new Headers(response.headers); headers.delete("content-length");
  const out = carryProxyError(response, carryReplayRefusal(response, new Response(JSON.stringify({ ...original, error: next }), { status: overloaded ? 529 : response.status, headers })));
  if (isNonReplayableResponse(response)) markResponseNonReplayable(out);
  const evidence = comboFailureEvidence(response);
  return evidence === undefined ? out : attachComboFailureEvidence(out, evidence);
}
