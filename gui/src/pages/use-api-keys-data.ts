import { useCallback, useEffect, useMemo } from "react";
import { readUsageMetadata, type UsageReadMetadata } from "../usage-summary-resource";
import { readJsonIfOk } from "../fetch-json";
import {
  classifyExternalModel,
  externalModelId,
  type ExternalModelRow,
} from "../api-access-models";
import { readSessionListCacheEntry, writeSessionListCacheEntry } from "../session-list-cache";
import { useDataSurface } from "../data-surface";
import { useI18n } from "../i18n/shared";
import {
  DEFAULT_ENDPOINTS,
  deriveApiEndpoints,
  isApiAuthMatrix,
  isApiKeyUsage,
  isAudioApiInfo,
  parseApiSurfaces,
  type ApiEndpointInfo,
  type ApiSurfacesInfo,
  type ApiAuthMatrixRow,
  type ApiKeyEntry,
} from "./api-keys-utils";

interface KeysResponse extends UsageReadMetadata {
  usageIncluded?: boolean;
  /** The server is still reading the usage log for these keys; ask again shortly. */
  usagePending?: boolean;
  /** The last read of the usage log failed; asking again will not help until it is repaired. */
  usageUnavailable?: boolean;
  /** When the served per-key usage was completed. */
  usageAsOf?: string;
  /** The counts come from an earlier revision of the log or are past their freshness. */
  usageDated?: boolean;
  // Only an explicit minimal response may omit usage; missing statistics are not zeroes.
  keys?: Array<Omit<ApiKeyEntry, "usage"> & { usage?: ApiKeyEntry["usage"] }>;
  attributionSince?: string;
  historyTruncated?: boolean;
  authMatrix?: unknown;
  endpoint?: string;
  baseUrl?: string;
  responsesEndpoint?: string;
  chatCompletionsEndpoint?: string;
  messagesEndpoint?: string;
  modelsEndpoint?: string;
  claudeCodeEnabled?: boolean;
  surfaces?: unknown;
  audio?: unknown;
}

/** The server's Retry-After for a pending usage read (USAGE_COLD_READ_RETRY_AFTER_SECONDS). */
const KEY_USAGE_PENDING_RETRY_MS = 5_000;

type CachedKeysShape = UsageReadMetadata & {
  keys: ApiKeyEntry[];
  usageIncluded?: boolean;
  usagePending?: true;
  usageUnavailable?: true;
  usageAsOf?: string;
  usageDated?: true;
  endpoints: ApiEndpointInfo;
  claudeCodeEnabled: boolean;
  /** Absent when the server predates API surface settings. */
  surfaces?: ApiSurfacesInfo;
  /** Dataset-level: absent means nothing is attributable yet, which is a
   *  different statement from a key whose counters are zero. */
  attributionSince?: string;
  historyTruncated?: boolean;
  authMatrix: ApiAuthMatrixRow[];
};

const EMPTY_MODELS: ExternalModelRow[] = [];

/** Seed copyable endpoints only when apiBase has a usable origin/host. */
function seedEndpointsFromApiBase(apiBase: string): ApiEndpointInfo {
  const trimmed = apiBase.replace(/\/$/, "");
  if (!trimmed) return DEFAULT_ENDPOINTS;
  try {
    const url = new URL(trimmed);
    if (!url.host) return DEFAULT_ENDPOINTS;
    return deriveApiEndpoints(`${trimmed}/v1/responses`);
  } catch {
    return DEFAULT_ENDPOINTS;
  }
}

/** Session-cache entries get the same scrutiny as a network payload. */
function validCachedKeys(cached: CachedKeysShape | null): CachedKeysShape | null {
  if (!cached || !isApiAuthMatrix(cached.authMatrix)) return null;
  if (!Array.isArray(cached.keys) || cached.keys.some(key => !key || (!(cached?.usageIncluded === false && key.usage === undefined) && !isApiKeyUsage(key.usage)) || !validPendingRotation(key.pendingRotation))) return null;
  if (cached.surfaces !== undefined && !parseApiSurfaces(cached.surfaces)) {
    // Drop an unusable surface record rather than the whole entry: the page falls back to
    // the flat endpoint list until the network answer arrives.
    const { surfaces: _surfaces, ...rest } = cached;
    cached = rest;
  }
  if (cached.endpoints?.audio !== undefined && !isAudioApiInfo(cached.endpoints.audio, cached.endpoints.baseUrl)) {
    const { audio: _audio, ...endpoints } = cached.endpoints;
    return { ...cached, endpoints };
  }
  return cached;
}

function validPendingRotation(value: ApiKeyEntry["pendingRotation"] | unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const pending = value as Record<string, unknown>;
  return typeof pending.id === "string" && !!pending.id
    && typeof pending.createdAt === "string" && !Number.isNaN(Date.parse(pending.createdAt))
    && typeof pending.expiresAt === "string" && !Number.isNaN(Date.parse(pending.expiresAt));
}

/** The keys, per-key usage, and external model catalog resources behind the API access page. */
export function useApiKeysData(apiBase: string, active: boolean) {
  const { t } = useI18n();
  // v2: a v1 session entry has no auth matrix, and defaulting that to [] would
  // turn stale client state into an apparently authoritative empty auth table.
  const keysCacheKey = `ocx.apikeys.list.v2:${apiBase}`;
  const modelsCacheKey = `ocx.apikeys.models.v1:${apiBase}`;
  const keysResourceKey = `api-keys:${apiBase}`;
  const modelsResourceKey = `api-models:${apiBase}`;
  // A cache entry is arbitrary parsed JSON. Trusting it would reintroduce exactly
  // what the network path refuses: an empty matrix rendering as an authoritative
  // "no rules" table, or a row without `usage` throwing on first render.
  const cachedKeysEntry = readSessionListCacheEntry<CachedKeysShape>(keysCacheKey);
  const cachedModelsEntry = readSessionListCacheEntry<ExternalModelRow[]>(modelsCacheKey);
  const cachedKeys = validCachedKeys(cachedKeysEntry?.data ?? null);
  const cachedModels = cachedModelsEntry?.data ?? null;

  const fetchKeys = useCallback(async (signal: AbortSignal, includeUsage = false): Promise<CachedKeysShape> => {
    const res = await fetch(`${apiBase}/api/keys`, { signal, headers: includeUsage ? {} : { Prefer: "return=minimal" } });
    const data = await readJsonIfOk<KeysResponse>(res);
    // The auth matrix is server truth; without it the page would have to describe
    // the rules from memory, which is the defect this replaces.
    if (!data || !isApiAuthMatrix(data.authMatrix)) throw new Error(t("api.keysLoadFailed"));
    const rows = data.keys ?? [];
    if (rows.some(key => (!(data.usageIncluded === false && key.usage === undefined) && !isApiKeyUsage(key.usage)) || !validPendingRotation(key.pendingRotation))) throw new Error(t("api.keysLoadFailed"));
    const validatedKeys = rows as ApiKeyEntry[];
    const derived = deriveApiEndpoints(data.endpoint ?? "");
    // An older server sends no surfaces; the endpoints panel then keeps its flat list.
    const surfaces = parseApiSurfaces(data.surfaces);
    const next: CachedKeysShape = {
      // Validate rather than coerce. A missing or malformed `usage` used to
      // become zeroes, which says "used zero times" about data we could not
      // read — and every reader downstream would believe it.
      keys: validatedKeys,
      ...(data.usageIncluded === false ? { usageIncluded: false } : {}),
      ...(data.usagePending === true ? { usagePending: true as const } : {}),
      ...(data.usageUnavailable === true ? { usageUnavailable: true as const } : {}),
      ...(typeof data.usageAsOf === "string" ? { usageAsOf: data.usageAsOf } : {}),
      ...(data.usageDated === true ? { usageDated: true as const } : {}),
      endpoints: {
        baseUrl: data.baseUrl ?? derived.baseUrl,
        responses: data.responsesEndpoint ?? data.endpoint ?? DEFAULT_ENDPOINTS.responses,
        chatCompletions: data.chatCompletionsEndpoint ?? derived.chatCompletions,
        messages: data.messagesEndpoint ?? derived.messages,
        models: data.modelsEndpoint ?? derived.models,
        ...(isAudioApiInfo(data.audio, data.baseUrl ?? derived.baseUrl) ? { audio: data.audio } : {}),
      },
      claudeCodeEnabled: data.claudeCodeEnabled !== false,
      ...(surfaces ? { surfaces } : {}),
      ...(data.attributionSince ? { attributionSince: data.attributionSince } : {}),
      ...(data.historyTruncated === true ? { historyTruncated: true } : {}),
      ...readUsageMetadata(data),
      authMatrix: data.authMatrix,
    };
    // Prefixes only — never the secret key material.
    if (!signal.aborted) writeSessionListCacheEntry(keysCacheKey, next);
    return next;
  }, [apiBase, keysCacheKey, t]);

  const fetchKeyUsage = useCallback((signal: AbortSignal) => fetchKeys(signal, true), [fetchKeys]);

  const fetchModels = useCallback(async (signal: AbortSignal): Promise<ExternalModelRow[]> => {
    const res = await fetch(`${apiBase}/v1/models`, { signal });
    if (!res.ok) throw new Error(t("api.modelsLoadFailed"));
    const data = await res.json() as unknown;
    const rawRows = Array.isArray(data)
      ? data
      : (typeof data === "object" && data !== null && Array.isArray((data as { data?: unknown }).data)
        ? (data as { data: unknown[] }).data
        : null);
    if (!rawRows) throw new Error(t("api.modelsLoadFailed"));
    const rows = rawRows
      .filter((row): row is { id: string; owned_by?: string; is_combo?: boolean } => (
        typeof row === "object"
        && row !== null
        && typeof (row as { id?: unknown }).id === "string"
      ))
      .map(row => classifyExternalModel(row))
      .sort((a, b) => externalModelId(a).localeCompare(externalModelId(b)));
    writeSessionListCacheEntry(modelsCacheKey, rows);
    return rows;
  }, [apiBase, modelsCacheKey, t]);

  // Keys and models intentionally remain independent resources: a slow catalog must never
  // block endpoint/key management, and each cache key retains its own session seed.
  const keysResource = useDataSurface<CachedKeysShape>(
    keysResourceKey,
    [apiBase],
    fetchKeys,
    {
      isEmpty: data => data.keys.length === 0,
      initialData: cachedKeys ?? undefined,
      initialDataCachedAt: cachedKeysEntry?.cachedAt ?? null,
      staleAfterMs: 60_000,
      enabled: active,
    },
  );
  const keyUsageResource = useDataSurface<CachedKeysShape>(
    `api-key-usage:${apiBase}`, [apiBase], fetchKeyUsage,
    { isEmpty: data => data.keys.length === 0, enabled: active && keysResource.state.data?.usageIncluded === false },
  );
  // Usage still being read is not "no usage": ask once more after the server's retry interval,
  // cancelled when the page deactivates. A further pending answer arms the next one.
  const keyUsagePending = keyUsageResource.state.data?.usagePending === true;
  const keyUsageRefreshing = keyUsageResource.state.refreshing;
  const refreshKeyUsage = keyUsageResource.refresh;
  useEffect(() => {
    if (!active || !keyUsagePending || keyUsageRefreshing) return;
    const timer = setTimeout(() => refreshKeyUsage(), KEY_USAGE_PENDING_RETRY_MS);
    return () => clearTimeout(timer);
  }, [active, keyUsagePending, keyUsageRefreshing, refreshKeyUsage]);
  const modelsResource = useDataSurface<ExternalModelRow[]>(
    modelsResourceKey,
    [apiBase],
    fetchModels,
    {
      isEmpty: models => models.length === 0,
      initialData: cachedModels ?? undefined,
      initialDataCachedAt: cachedModelsEntry?.cachedAt ?? null,
      staleAfterMs: 60_000,
      enabled: active,
    },
  );
  const keysState = keysResource.state;
  const modelsState = modelsResource.state;
  const keysData = keysState.data ?? cachedKeys;
  const usageData = keyUsageResource.state.data ?? (keysData?.usageIncluded === false ? undefined : keysData);
  const models = modelsState.data ?? cachedModels ?? EMPTY_MODELS;
  const keys = useMemo(() => {
    const usageById = new Map(usageData?.keys.map(key => [key.id, key.usage]));
    return (keysData?.keys ?? []).map(key => ({ ...key, usage: usageById.get(key.id) ?? key.usage }));
  }, [keysData, usageData]);
  const endpoints = keysData?.endpoints ?? seedEndpointsFromApiBase(apiBase);
  const claudeCodeEnabled = keysData?.claudeCodeEnabled ?? true;
  const surfaces = keysData?.surfaces;
  const attributionSince = usageData?.attributionSince;
  const historyTruncated = usageData?.historyTruncated === true;
  // `?? []` only ever fires while there is no key data at all — both the network
  // and cache paths reject a payload without a valid matrix, so an empty table
  // can never be presented as the server's answer.
  const authMatrix = keysData?.authMatrix ?? [];
  const refreshKeys = () => { keysResource.refresh(); keyUsageResource.refresh(); };
  const refreshModels = modelsResource.refresh;

  return {
    keysResourceKey,
    keysState,
    modelsState,
    keysData,
    usageData,
    keyUsageFailed: keyUsageResource.state.showError,
    models,
    cachedModels,
    keys,
    endpoints,
    claudeCodeEnabled,
    surfaces,
    attributionSince,
    historyTruncated,
    authMatrix,
    refreshKeys,
    refreshModels,
  };
}
