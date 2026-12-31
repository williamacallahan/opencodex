import { contextEndpoint } from "../../codex/context-compat";
import { inferenceHoldActive } from "../../lib/inference-hold";
import { remoteWorkspaceEnabled } from "../../remote-control/workspace-activation";
import type { OcxConfig } from "../../types";
import { usageLedgerAdmissionStatus, usageLedgerUnderPressure } from "../../usage/ledger-admission";
import { withCors, type RequestPolicyView } from "../auth-cors";
import { serveGuiFile } from "../gui-static";
import { isDraining, RESTARTING_HEADER } from "../lifecycle";
import { isOllamaNativePath } from "../ollama-native-paths";

/**
 * Routes the unauthenticated loopback listener will serve. Everything else 404s.
 *
 * This is an allowlist rather than a filter applied to the public handler, because a filter
 * inverts the failure mode: a route added later would be reachable here by default. The
 * entries below are exactly what a directly-spawned `codex app-server` needs.
 *
 * `POST /v1/alpha/search` is the native Codex web-search relay. Codex issues it against the
 * same base URL as `/v1/responses`, so leaving it off the list turned every native web search
 * on the direct-spawn host into a 404 (#3192). The handler still runs its own admission, so a
 * loopback caller without a ChatGPT credential is refused inside it rather than by this gate.
 *
 * The standalone Images client uses the same base URL for its two POST routes. Their handler
 * keeps the paid upstream behind its own admission and forward-credential checks, so admit only
 * the exact methods and paths it serves (#3428).
 *
 * `POST /v1/messages` (Anthropic wire) and `POST /v1/chat/completions` (OpenAI chat wire)
 * are the inference endpoints the hub's OWN local clients speak: `ocx claude` and the
 * `system-env` injection and Claude Desktop 3P dial the first, Cursor Private Inference, the
 * vision `routed-describe` helper and aside/opencode the second (#4236). On a hub whose
 * public listener binds a tailnet address there is no other local socket for them, so
 * leaving them off this list left every non-Codex local client pointed at a closed port.
 * Both handlers resolve their own admission from the RECEIVING listener's policy view — the
 * same resolver and the same loopback short-circuit `/v1/responses` already uses — so this
 * adds a wire, not a trust level. `/api/*` is deliberately still absent: local management
 * discovery goes to the authenticated management surface, never to this listener.
 *
 * `POST /v1/messages/count_tokens` completes that Anthropic wire. Normally it estimates
 * locally; strict passthrough uses managed credentials, scope checks and turn ownership to
 * forward the count upstream without treating its result as generation usage. The same
 * admitted caller can already POST the whole conversation to `/v1/messages` on this socket.
 * Withholding counting costs Claude Code its server-side count, which it then silently
 * replaces with a local estimate. `/api/*`, `/healthz`,
 * `/readyz` and the GUI remain 404 here, which is the boundary that actually matters.
 *
 * `GET /v1/models` is on the list for a reason that is easy to miss. When catalog
 * materialization fails or finds no source, `syncCodex` warns and injects with
 * `catalogPath: null`; Codex then builds an ONLINE model manager and `model/list` refreshes
 * through `GET {base_url}/models`. Returning 404 there would leave the picker on its bundled
 * fallback — fixing the direct-spawn host while breaking its model list.
 */
export function loopbackRouteAllowed(url: URL, req: Request): boolean {
  const path = url.pathname;
  if (path === "/v1/responses") {
    return req.method === "POST" || req.headers.get("upgrade")?.toLowerCase() === "websocket";
  }
  if (path === "/v1/responses/compact") return req.method === "POST";
  if (path === "/v1/messages" || path === "/v1/chat/completions") return req.method === "POST";
  if (path === "/v1/messages/count_tokens") return req.method === "POST";
  if (path === "/v1/audio/transcriptions") return req.method === "POST";
  if (path === "/v1/audio/transcriptions/stream") return req.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (path === "/v1/alpha/search") return req.method === "POST";
  if (contextEndpoint(path)) return req.method === "POST";
  if (path === "/v1/images/generations" || path === "/v1/images/edits") {
    return req.method === "POST";
  }
  if (path === "/v1/models") return req.method === "GET";
  // Realtime voice — a directly-spawned `codex app-server` needs these for desktop voice
  // the same way it needs /v1/responses. Two shapes, same trust model as /v1/responses:
  //  - standalone sessions (codex-rs thread/realtime/start, WebSocket transport):
  //    WebSocket upgrades on the bare /v1/realtime and /v1/live paths only;
  //  - WebRTC calls (desktop v3 voice): POST call-create on /v1/live or
  //    /v1/realtime/calls, then the sideband join as a WebSocket upgrade on the keyed
  //    /v1/live/{callId}, /v1/realtime/calls/{callId}, or /v1/realtime?call_id= form
  //    (the join reaches this listener through the injected
  //    experimental_realtime_ws_base_url; openai/codex #35830).
  // Plain HTTP on the upgrade paths stays rejected.
  const isWebSocketUpgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (path === "/v1/realtime") return isWebSocketUpgrade;
  if (path === "/v1/live") return isWebSocketUpgrade || req.method === "POST";
  if (path === "/v1/realtime/calls") return req.method === "POST";
  if (/^\/v1\/(?:live|realtime\/calls)\/[^/]+\/?$/.test(path)) return isWebSocketUpgrade;
  return false;
}

/**
 * Routes the loopback hub-management listener will serve. This is default-deny so adding a
 * data-plane or health route to the public handler cannot silently expose it through Tailscale
 * Serve. A dotted GUI path is admitted only when it resolves to a packaged file; extensionless
 * GETs intentionally retain the existing SPA fallback.
 */
export function managementIngressRouteAllowed(config: OcxConfig, url: URL, req: Request): boolean {
  const rawPath = url.pathname;
  if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
    return remoteWorkspaceEnabled(config) && rawPath === "/remote-workspace/agent";
  }
  if (rawPath === "/remote-workspace/pair") return remoteWorkspaceEnabled(config) && req.method === "POST";
  if (rawPath === "/opencodex-session") return req.method === "GET" || req.method === "POST";
  // Ollama-compatible inference paths are data plane, not management: never via Tailscale Serve.
  if (isOllamaNativePath(rawPath)) return false;
  if (rawPath.startsWith("/api/")) return true;
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return false;
  }
  if (
    decodedPath.startsWith("/v1/")
    || decodedPath === "/healthz"
    || decodedPath === "/readyz"
  ) return false;
  if (decodedPath === "/" || !decodedPath.includes(".")) return true;
  return serveGuiFile(rawPath) !== null;
}

// Codex maps 503 + server_is_overloaded to ServerOverloaded ("model at capacity"), retried
// only with retry advice that older clients ignore (#6642); server_restarting is a
// retryable UnexpectedStatus in every version and never reads as model capacity.
// Keep JSON (empty / non-JSON 503 means "Unknown error", #452) and Retry-After.
// Drain and busy run BEFORE auth/origin checks: use the receiving listener's policy
// (#1102), because shared public `config` could echo a rebinding origin on loopback.
export function drainingResponse(req: Request, policy: RequestPolicyView): Response {
  if (!isDraining() && !inferenceHoldActive()) {
    // Refused only because the usage ledger is unproved: not a restart, so no restart code, wording or replay marker.
    const status = usageLedgerAdmissionStatus();
    // A fenced ledger is terminal whatever its journal holds: no "retry" advice.
    const starting = status === "pending" || (status === "ready" && usageLedgerUnderPressure());
    return withCors(new Response(JSON.stringify({
      error: { type: "server_error", code: "usage_ledger_not_ready", message: starting ? "The usage ledger is starting; retry this request." : "The usage ledger is unavailable." },
    }), { status: 503, headers: { "Content-Type": "application/json", ...(starting ? { "Retry-After": "1" } : {}) } }), req, policy);
  }
  return withCors(new Response(JSON.stringify({
    error: { type: "server_error", code: "server_restarting", message: "OpenCodex is restarting; retry this request." },
  }), {
    status: 503,
    // Rejected before the request was read, so a holding gate may replay it; no other 503 carries this.
    headers: { "Content-Type": "application/json", "Retry-After": "5", [RESTARTING_HEADER]: "1" },
  }), req, policy);
}

export function serverBusyResponse(req: Request, resource: string, policy: RequestPolicyView): Response {
  return withCors(new Response(JSON.stringify({
    error: { type: "server_error", code: "server_busy", message: `${resource} capacity reached` },
  }), {
    status: 503,
    headers: { "Content-Type": "application/json", "Retry-After": "1" },
  }), req, policy);
}

export function packageTreeChangedResponse(req: Request, policy: RequestPolicyView, message: string): Response {
  return withCors(new Response(JSON.stringify({
    error: { type: "server_error", code: "package_tree_changed", message },
  }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  }), req, policy);
}
