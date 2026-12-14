import { codexCompatibleUrl } from "../../codex/context-compat";
import type { OcxConfig } from "../../types";

const RESERVED_DATA_AND_CONTROL_NAMESPACES = [
  "/v1",
  "/hybrid",
  "/strict",
  "/muse",
  "/muse-code",
  "/agy",
  "/devin",
  "/vibe",
  "/api",
  "/remote-workspace",
] as const;

const HUB_PUBLIC_BLOCKED_MANAGEMENT_PREFIXES = [
  "/api",
  "/opencodex-session",
  "/remote-workspace",
] as const;

function matchesNamespace(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function extractRawUrlPath(rawUrl: string): string {
  const schemeIdx = rawUrl.indexOf("://");
  const start = schemeIdx !== -1 ? rawUrl.indexOf("/", schemeIdx + 3) : 0;
  if (start === -1) return "";
  const queryIdx = rawUrl.indexOf("?", start);
  const hashIdx = rawUrl.indexOf("#", start);
  const end = queryIdx === -1
    ? (hashIdx === -1 ? rawUrl.length : hashIdx)
    : (hashIdx === -1 ? queryIdx : Math.min(queryIdx, hashIdx));
  return rawUrl.slice(start, end);
}

/**
 * Validate raw request target bytes before `new URL()` collapses dot segments.
 * Rejects dot-dot traversal (raw or percent-encoded), backslashes, NULs, and control bytes.
 */
export function rawUrlTraversalError(rawUrl: string): string | null {
  const rawPath = extractRawUrlPath(rawUrl);
  if (!rawPath) return null;
  if (/\\|%5c|%00|[\x00-\x1f\x7f]/i.test(rawPath)) {
    return "malformed request path";
  }
  const normalizedSlashes = rawPath.replace(/%2f/gi, "/");
  if (/(?:^|\/)(?:\.|%2e){2}(?:\/|$)/i.test(normalizedSlashes)) {
    return "malformed request path";
  }
  return null;
}

/** True when a hub separates management onto its own listener and this request arrived on public ingress. */
export function isHubPublicDataOnly(
  ingress: string,
  config: Pick<OcxConfig, "runtimeRole" | "hub">,
): boolean {
  return ingress === "public" && config.runtimeRole === "hub" && config.hub?.managementIngress?.enabled === true;
}

/** Management, pairing session, and workspace routes must never be served on the public data listener. */
export function isHubPublicBlockedManagementPath(pathname: string): boolean {
  return HUB_PUBLIC_BLOCKED_MANAGEMENT_PREFIXES.some(prefix => matchesNamespace(pathname, prefix));
}

/** Unmatched paths under API/passthrough/management namespaces must return JSON 404, never SPA HTML. */
export function isUnmatchedDataPlaneNamespace(pathname: string): boolean {
  return RESERVED_DATA_AND_CONTROL_NAMESPACES.some(prefix => matchesNamespace(pathname, prefix));
}

/** Normalize URL path defensively so header-stamping wrappers never throw on malformed raw request URLs. */
export function safeCompatiblePathname(rawUrl: string): string {
  try {
    return codexCompatibleUrl(rawUrl).pathname;
  } catch {
    return "";
  }
}
