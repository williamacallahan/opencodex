import type { Server } from "bun";
import { isGatewayAttributionHeader } from "../../lib/provider-client-headers";
import { cliCatalogKind, rewriteCliCatalogResponse, type CliCatalogKind } from "./cli-catalog";
import type { PemKeyPair } from "./local-ca";
import type { PickerModelEntry } from "./picker-bootstrap";

/**
 * TLS listener that terminates intercepted `api.anthropic.com` tunnels.
 *
 * The CONNECT proxy splices a Claude Code tunnel onto this socket; the client then speaks
 * HTTPS believing it reached Anthropic. Messages traffic is rewritten to a loopback URL and
 * handed to the router's own request handler, which already knows how to route mapped models
 * to providers and pass genuine Claude models through with the caller's subscription
 * credential. Every other path (usage, feedback, model listings, …) is relayed verbatim to
 * the real upstream so the client keeps behaving like a first-party install. The one exception
 * is the Claude Code CLI's own picker catalog, which `cliCatalog` may extend (cli-catalog.ts).
 */

export const CLAUDE_INTERCEPT_UPSTREAM = "https://api.anthropic.com";

const INTERCEPTED_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);

const HOP_BY_HOP_HEADERS = new Set([
  "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer",
  "proxy-authenticate", "proxy-authorization", "proxy-connection", "host", "content-length",
  "accept-encoding",
]);

// fetch() transparently decodes the body, so the encoding headers would describe bytes the
// client never sees.
const RESPONSE_STRIP_HEADERS = new Set([
  "connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length",
]);

export function isClaudeInterceptedPath(pathname: string, method: string): boolean {
  return method === "POST" && INTERCEPTED_PATHS.has(pathname);
}

/**
 * Rebuild the request as if the client had dialled the router directly on loopback: the
 * admission and Host checks then take the same path a plain loopback bind always has.
 */
export function rewriteInterceptedRequest(req: Request, loopbackOrigin: string): Request {
  const url = new URL(req.url);
  const headers = new Headers(req.headers);
  headers.set("host", loopbackOrigin.replace(/^https?:\/\//, ""));
  return new Request(`${loopbackOrigin}${url.pathname}${url.search}`, {
    method: req.method,
    headers,
    body: req.body,
    signal: req.signal,
    redirect: "manual",
    // @ts-expect-error -- streaming request bodies require half duplex under the fetch spec.
    duplex: "half",
  });
}

export function forwardHeadersForUpstream(source: Headers): Headers {
  const headers = new Headers();
  source.forEach((value, name) => {
    if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase()) && !isGatewayAttributionHeader(name)) headers.append(name, value);
  });
  return headers;
}

const MAX_RELAY_TAP_BYTES = 262_144;
const RESET_RATE_LIMITS_PATH_RE = /^\/api\/organizations\/[^/]+\/reset_rate_limits$/;

export interface ClaudeRelayedResponseEvent {
  method: string;
  path: string;
  status: number;
  authorization?: string;
  bodyText: string;
}

function shouldTapRelayedResponse(method: string, pathname: string, response: Response): boolean {
  if (response.status !== 200 || !response.body) return false;
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("json")) return false;
  const upperMethod = method.toUpperCase();
  if (upperMethod === "GET" && (pathname === "/api/oauth/usage" || pathname.startsWith("/api/oauth/usage/"))) {
    return true;
  }
  return upperMethod === "POST" && RESET_RATE_LIMITS_PATH_RE.test(pathname);
}

async function readBoundedTapStream(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export async function relayToUpstream(
  req: Request,
  upstreamBase: string,
  fetchImpl: typeof fetch = fetch,
  onRelayedResponse?: (event: ClaudeRelayedResponseEvent) => void,
): Promise<Response> {
  const url = new URL(req.url);
  const target = `${upstreamBase.replace(/\/$/, "")}${url.pathname}${url.search}`;
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  let upstream: Response;
  try {
    upstream = await fetchImpl(target, {
      method: req.method,
      headers: forwardHeadersForUpstream(req.headers),
      body: hasBody ? req.body : undefined,
      signal: req.signal,
      redirect: "manual",
      // @ts-expect-error -- streaming request bodies require half duplex under the fetch spec.
      duplex: "half",
    });
  } catch (error) {
    return Response.json(
      { type: "error", error: { type: "api_error", message: `intercept relay failed: ${error instanceof Error ? error.message : String(error)}` } },
      { status: 502 },
    );
  }
  const headers = new Headers();
  upstream.headers.forEach((value, name) => {
    if (!RESPONSE_STRIP_HEADERS.has(name.toLowerCase())) headers.append(name, value);
  });
  let body: BodyInit | null = upstream.body;
  if (onRelayedResponse && shouldTapRelayedResponse(req.method, url.pathname, upstream) && upstream.body) {
    const [clientBody, tapBody] = upstream.body.tee();
    body = clientBody;
    const authorization = req.headers.get("authorization") ?? undefined;
    const method = req.method.toUpperCase();
    const path = url.pathname;
    const status = upstream.status;
    void readBoundedTapStream(tapBody, MAX_RELAY_TAP_BYTES).then(bodyText => {
      if (bodyText !== null) {
        onRelayedResponse({ method, path, status, authorization, bodyText });
      }
    }).catch(() => {});
  }
  return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers });
}

export interface ClaudeInterceptListenerOptions<T = undefined> {
  leaf: PemKeyPair;
  /** Router request handler; receives the loopback-rewritten request and the intercept server. */
  dispatch: (req: Request, server: Server<T>) => Promise<Response>;
  /** Per-request decision for every path; absent preserves the existing path split. */
  route?: (req: Request) => "router" | "relay-native";
  /**
   * Rows to merge into a relayed Claude Code CLI picker catalog, or null to relay it unchanged.
   * Consulted for every catalog GET, including ones `route` sends to the native upstream.
   */
  cliCatalog?: (req: Request, kind: CliCatalogKind) => Promise<readonly PickerModelEntry[] | null>;
  /** Passive observer for relayed JSON responses (usage reset grants); never delays the client stream. */
  onRelayedResponse?: (event: ClaudeRelayedResponseEvent) => void;
  upstreamBase?: string;
  maxRequestBodySize?: number;
  idleTimeout?: number;
  fetchImpl?: typeof fetch;
  /** Test seam: bind a fixed port instead of an ephemeral one. */
  port?: number;
}

/** Bind the intercept TLS listener on an ephemeral loopback port. */
export function startClaudeInterceptListener<T = undefined>(options: ClaudeInterceptListenerOptions<T>): Server<T> {
  const upstreamBase = options.upstreamBase ?? CLAUDE_INTERCEPT_UPSTREAM;
  let loopbackOrigin = "";
  const server = Bun.serve<T>({
    port: options.port ?? 0,
    hostname: "127.0.0.1",
    tls: { cert: options.leaf.certPem, key: options.leaf.keyPem },
    idleTimeout: options.idleTimeout ?? 255,
    ...(options.maxRequestBodySize !== undefined ? { maxRequestBodySize: options.maxRequestBodySize } : {}),
    async fetch(req, requestServer) {
      const url = new URL(req.url);
      const native = options.route?.(req) === "relay-native";
      if (!native && isClaudeInterceptedPath(url.pathname, req.method)) {
        return options.dispatch(rewriteInterceptedRequest(req, loopbackOrigin), requestServer);
      }
      const upstream = native ? CLAUDE_INTERCEPT_UPSTREAM : upstreamBase;
      const catalog = options.cliCatalog ? cliCatalogKind(req.method, url.pathname) : null;
      if (catalog) {
        let models: readonly PickerModelEntry[] | null = null;
        try { models = await options.cliCatalog!(req, catalog); } catch { /* Fail open: relay unchanged. */ }
        if (models && models.length > 0) {
          return rewriteCliCatalogResponse(await relayToUpstream(req, upstream, options.fetchImpl), catalog, models);
        }
      }
      return relayToUpstream(req, upstream, options.fetchImpl, options.onRelayedResponse);
    },
  });
  loopbackOrigin = `http://127.0.0.1:${server.port}`;
  return server;
}
