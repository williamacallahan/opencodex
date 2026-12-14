import type { ResponsesWireBody } from "../../codex/responses-wire-body";
import {
  applyCodexRoutingHint,
  CODEX_RESPONSES_LITE_HEADER,
  CODEX_RESPONSES_LITE_METADATA_KEY,
} from "../../codex/forward-transport-headers";

/** Per-turn headers the WebSocket carries in `client_metadata` of each frame, not in the upgrade. */
export const CODEX_WS_FRAME_HEADERS = ["x-codex-turn-state", "x-codex-turn-metadata"] as const;

export const CODEX_RESPONSES_HTTP_URL = "https://chatgpt.com/backend-api/codex/responses";
export const CODEX_RESPONSES_WS_URL = "wss://chatgpt.com/backend-api/codex/responses";
export const WS_BETA = "responses_websockets=2026-02-06";
export const CODEX_PRE_PARSED_BODY = Symbol("ocx.codex.preParsedBody");

interface PreParsedCodexBodyEntry {
  bodyText: string;
  parsed: Record<string, unknown>;
  layout?: ResponsesWireBody;
}

/**
 * Attach an already-built wire payload object alongside its serialized `init.body` so Codex
 * HTTP/WS preparation and pool-identity checks skip redundant multi-MB `JSON.parse` passes.
 */
export function withPreParsedCodexBody<T extends RequestInit>(
  init: T,
  bodyText: string,
  parsed: Record<string, unknown> | undefined,
  layout?: ResponsesWireBody,
): T {
  if (!parsed) { clearPreParsedCodexBody(init); return init; }
  return Object.assign(init, { [CODEX_PRE_PARSED_BODY]: { bodyText, parsed, layout } satisfies PreParsedCodexBodyEntry });
}

/** The object and the member spans belong to one serialization; neither survives a changed body. */
function matchingBody(init: RequestInit | undefined): PreParsedCodexBodyEntry | undefined {
  if (!init || typeof init.body !== "string") return undefined;
  const entry = (init as Record<symbol, unknown>)[CODEX_PRE_PARSED_BODY] as PreParsedCodexBodyEntry | undefined;
  return entry && entry.bodyText === init.body ? entry : undefined;
}

export function getPreParsedCodexBody(init: RequestInit | undefined): Record<string, unknown> | undefined {
  return matchingBody(init)?.parsed;
}

/** Drop the attached parsed wire object once HTTP serialization/fallback can no longer run. */
export function clearPreParsedCodexBody(init: RequestInit | undefined): void {
  if (!init) return;
  delete (init as Record<symbol, unknown>)[CODEX_PRE_PARSED_BODY];
}

export interface PreparedCodexWsRequest {
  /** Fully synthesized frame; the transport measures this exact text before dialing. */
  frameText: string;
  /** Exact UTF-8 byte length of {@link frameText}, measured once at preparation. */
  frameTextBytes: number;
  /** Already-constructed outbound frame object for same-turn routing/control checks without re-parsing. */
  parsedFrame?: Record<string, unknown>;
  headers: Record<string, string>;
  /** Original HTTP body/framing/options with only the canonical routing hint re-derived. */
  httpInit: RequestInit;
  canonical: boolean;
  /** The request's model id, when the body names one: a model the relayed metadata may report. */
  model?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function applyLiteMetadata(body: Record<string, unknown>, headers: Headers): boolean {
  const metadata = body.client_metadata;
  // Native client metadata is a string map. Do not spread malformed input or
  // turn boolean/number values into plausible but invented protocol strings.
  if (metadata !== undefined && (!isRecord(metadata)
    || Object.values(metadata).some(value => typeof value !== "string"))) return false;
  const lite = headers.get(CODEX_RESPONSES_LITE_HEADER);
  if (lite === "true" || lite === "false") {
    body.client_metadata = { ...(metadata as Record<string, string> | undefined),
      [CODEX_RESPONSES_LITE_METADATA_KEY]: lite };
  }
  for (const name of CODEX_WS_FRAME_HEADERS) {
    const value = headers.get(name);
    const current = body.client_metadata as Record<string, string> | undefined;
    if (value !== null && !Object.hasOwn(current ?? {}, name)) {
      body.client_metadata = { ...current, [name]: value };
    }
  }
  return true;
}

/** Pure preparation; null keeps malformed requests on the existing HTTP fallback path. */
export function prepareCodexHttpInit(url: string, init: RequestInit): RequestInit {
  if (url !== CODEX_RESPONSES_HTTP_URL || typeof init.body !== "string") return init;
  const headers = new Headers(init.headers);
  let body: unknown = getPreParsedCodexBody(init);
  if (body === undefined) {
    try { body = JSON.parse(init.body); } catch { /* malformed body cannot authorize a hint */ }
  }
  applyCodexRoutingHint(headers, body);
  return { ...init, headers };
}

/** Null refuses only WS conversion; canonical HTTP normalization is independently reusable. */
export function prepareCodexWsRequest(url: string, init: RequestInit): PreparedCodexWsRequest | null {
  if (typeof init.body !== "string") return null;
  try {
    const entry = matchingBody(init);
    const parsed: unknown = entry?.parsed ?? JSON.parse(init.body);
    if (!isRecord(parsed)) return null;
    const body: Record<string, unknown> = { ...parsed };
    const canonical = url === CODEX_RESPONSES_HTTP_URL;
    const httpHeaders = new Headers(init.headers);
    if (canonical) {
      if (!applyLiteMetadata(body, httpHeaders)) return null;
      applyCodexRoutingHint(httpHeaders, body);
    }
    const layout = entry?.layout?.text === init.body ? entry.layout : undefined;
    const httpInit = withPreParsedCodexBody({ ...init, headers: httpHeaders }, init.body, parsed, layout);
    // WS is implicitly streaming; retain every other caller field except type.
    delete body.stream;
    body.type = "response.create";
    const frameText = layout ? layout.createFrame(parsed, body) : JSON.stringify(body);
    const frameTextBytes = Buffer.byteLength(frameText, "utf8");
    const headers: Record<string, string> = {};
    httpHeaders.forEach((value, key) => {
      if (key === "content-type" || key === "content-length" || key === "accept" || key === "accept-encoding") return;
      headers[key] = value;
    });
    // Preserve the existing beta composition for both canonical and opted-in gateways.
    headers["openai-beta"] = headers["openai-beta"]
      ? headers["openai-beta"].includes("responses_websockets")
        ? headers["openai-beta"]
        : `${headers["openai-beta"]}, ${WS_BETA}`
      : WS_BETA;
    return {
      frameText,
      frameTextBytes,
      parsedFrame: body,
      headers,
      httpInit,
      canonical,
      ...(typeof body.model === "string" ? { model: body.model } : {}),
    };
  } catch {
    return null;
  }
}
