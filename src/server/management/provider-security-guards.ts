import { runtimeRole } from "../../config";
import { getAccountSet, getCredential } from "../../oauth/store";
import { KEYCHAIN_REFERENCE_PREFIX } from "../../providers/api-key-resolve";
import { getProviderRegistryEntry } from "../../providers/registry";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import type { OcxRuntimeRole } from "../../types/config";
import { normalizedDestinationUrl } from "./provider-overwrite-carry";
import { isPlainRecord } from "./shared";

const FORBIDDEN_HTTP_PROVIDER_FIELDS = [
  "mcpServers",
  "desktopExecutor",
  "nativeLocalExec",
  "unsafeAllowNativeLocalExec",
] as const;

const FIXED_OAUTH_PROVIDER_IDS = new Set([
  "anthropic",
  "anthropic2",
  "orcarouter-oauth",
  "google-antigravity",
  "cursor",
]);

/** True when a submitted API key uses an environment or OS keychain reference rather than literal material. */
export function isReferenceApiKeyMaterial(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.startsWith(KEYCHAIN_REFERENCE_PREFIX) || trimmed.startsWith("$");
}

function hasStoredOAuthGrant(name: string): boolean {
  return getCredential(name) !== null || (getAccountSet(name)?.accounts.length ?? 0) > 0;
}

function hasRetainedCustomHeaders(name: string, headers: OcxProviderConfig["headers"]): boolean {
  if (!headers) return false;
  const staticEntries = new Map(
    Object.entries(getProviderRegistryEntry(name)?.staticHeaders ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
  );
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value !== "string" || value.trim().length === 0) continue;
    if (staticEntries.get(key.toLowerCase()) !== value) return true;
  }
  return false;
}

function retainsProviderCredentials(
  name: string,
  next: Pick<OcxProviderConfig, "apiKey" | "apiKeyPool" | "authMode" | "headers">,
  existing: Pick<OcxProviderConfig, "authMode" | "headers">,
): boolean {
  if (typeof next.apiKey === "string" && next.apiKey.trim().length > 0) return true;
  if (Array.isArray(next.apiKeyPool) && next.apiKeyPool.length > 0) return true;
  if (hasRetainedCustomHeaders(name, next.headers)) return true;
  return (next.authMode === "oauth" || existing.authMode === "oauth") && hasStoredOAuthGrant(name);
}

/**
 * Enforce HTTP management-plane restrictions on provider writes (`POST`, `PUT`, `PATCH`),
 * isolating runtime execution fields, secret references, fixed OAuth endpoints, and hub SSRF controls.
 */
export function providerHttpWriteSecurityError(args: {
  method: "POST" | "PUT" | "PATCH";
  name: string;
  config: Pick<OcxConfig, "runtimeRole">;
  runtimeRoleOverride?: OcxRuntimeRole;
  raw?: Record<string, unknown>;
  next: Pick<OcxProviderConfig, "baseUrl" | "allowPrivateNetwork" | "apiKey" | "apiKeyPool" | "authMode" | "headers">;
  existing?: Pick<OcxProviderConfig, "baseUrl" | "allowPrivateNetwork" | "apiKey" | "apiKeyPool" | "authMode" | "headers">;
}): string | null {
  const { method, name, config, runtimeRoleOverride, raw, next, existing } = args;
  if (raw) {
    for (const field of FORBIDDEN_HTTP_PROVIDER_FIELDS) {
      if (Object.hasOwn(raw, field)) {
        return `${field} cannot be configured over HTTP; edit config.json directly`;
      }
    }
    if (isReferenceApiKeyMaterial(raw.apiKey)) {
      return "environment and keychain key references cannot be configured over HTTP";
    }
    if (Array.isArray(raw.apiKeyPool) && raw.apiKeyPool.some(entry => isPlainRecord(entry) && isReferenceApiKeyMaterial(entry.key))) {
      return "environment and keychain key references cannot be configured over HTTP";
    }
  }

  if (FIXED_OAUTH_PROVIDER_IDS.has(name)) {
    const entry = getProviderRegistryEntry(name);
    if (entry && normalizedDestinationUrl(next.baseUrl) !== normalizedDestinationUrl(entry.baseUrl)) {
      return `baseUrl cannot override the registry endpoint for fixed OAuth provider ${name}`;
    }
  }

  const role = runtimeRoleOverride ?? runtimeRole(config);
  if (role !== "hub") return null;

  if (raw && Object.hasOwn(raw, "proxy")) {
    return "proxy cannot be configured over HTTP on a hub";
  }
  if (next.allowPrivateNetwork === true && existing?.allowPrivateNetwork !== true) {
    return "allowPrivateNetwork cannot be enabled over HTTP on a hub; edit config.json directly";
  }
  if (existing && normalizedDestinationUrl(next.baseUrl) !== normalizedDestinationUrl(existing.baseUrl)) {
    if ((method === "PATCH" || method === "PUT") && retainsProviderCredentials(name, next, existing)) {
      return "cannot change baseUrl on a hub while retaining stored credentials or OAuth grants";
    }
    if (method === "POST" && (next.authMode === "oauth" || existing.authMode === "oauth") && hasStoredOAuthGrant(name)) {
      return "cannot change baseUrl on a hub while retaining OAuth grants";
    }
  }
  return null;
}
