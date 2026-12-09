import { useCallback, useMemo, useRef, useState } from "react";
import { setClientResourceData } from "../client-resource";
import { useDataSurface } from "../data-surface";
import { readJsonOrThrow } from "../fetch-json";
import { buildProviderModelGroups, type ConfiguredProviderSummary } from "../models-groups";
import { fetchSelectedModels, shouldApplyLoadGeneration, type ProviderModelMap } from "../model-visibility";
import { readSessionListCache, writeSessionListCache } from "../session-list-cache";
import { collectDisabledNamespaced, type ModelRow, type ProviderContextCapsResponse } from "./models-shared";

export type CachedModelsPage = {
  models: ModelRow[];
  providers: ConfiguredProviderSummary[];
  selectedModels: ProviderModelMap;
  disabled: string[];
  contextCaps: Record<string, number>;
  contextCapValues?: Record<string, number>;
  contextCapValue: number;
};

/** The model catalog read, its session cache, and the single-flight reload every mutation ends with. */
export function useModelsCatalog({ apiBase, cacheKey, catalogActive, refreshPicker }: {
  apiBase: string;
  cacheKey: string;
  catalogActive: boolean;
  refreshPicker: () => void;
}) {
  const cached = useMemo(() => readSessionListCache<CachedModelsPage>(cacheKey), [cacheKey]);
  const [models, setModels] = useState<ModelRow[]>(() => cached?.models ?? []);
  const [providers, setProviders] = useState<ConfiguredProviderSummary[]>(() => cached?.providers ?? []);
  const [disabled, setDisabled] = useState<Set<string>>(() => new Set(cached?.disabled ?? []));
  const [selectedModels, setSelectedModels] = useState<ProviderModelMap | null>(() => cached?.selectedModels ?? null);
  const [contextCaps, setContextCaps] = useState<Record<string, number>>(() => cached?.contextCaps ?? {});
  const [contextCapValues, setContextCapValues] = useState<Record<string, number>>(() => cached?.contextCapValues ?? {});
  const [contextCapValue, setContextCapValue] = useState(() => cached?.contextCapValue ?? 350_000);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const catalogMutationRef = useRef(false);
  const loadGenerationRef = useRef(0);
  const loadPendingRef = useRef(false);
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const fetchCatalog = useCallback(async (signal: AbortSignal): Promise<CachedModelsPage> => {
    const generation = loadGenerationRef.current;
    const [modelsRes, capsRes, providersRes, selectionData] = await Promise.all([
      // Every request carries the resource signal, so leaving the catalog tab cancels
      // the work rather than only discarding its result.
      fetch(`${apiBase}/api/models`, { signal }),
      fetch(`${apiBase}/api/provider-context-caps`, { signal }),
      fetch(`${apiBase}/api/providers`, { signal }),
      fetchSelectedModels(apiBase, fetch, signal),
    ]);
    const [data, capsData, providerData] = await Promise.all([
      readJsonOrThrow<ModelRow[]>(modelsRes),
      readJsonOrThrow<ProviderContextCapsResponse>(capsRes),
      readJsonOrThrow<ConfiguredProviderSummary[]>(providersRes),
    ]);
    if (data === undefined || capsData === undefined || providerData === undefined) {
      throw new Error("models payload missing");
    }
    if (signal.aborted) throw new Error("models request aborted");
    const nextDisabled = collectDisabledNamespaced(data);
    const value = typeof capsData.value === "number" && Number.isFinite(capsData.value) && capsData.value > 0
      ? capsData.value
      : (typeof capsData.cap === "number" && Number.isFinite(capsData.cap) && capsData.cap > 0 ? capsData.cap : undefined);
    const nextCapValue = value !== undefined ? value : 350_000;
    const next = {
      models: data,
      providers: providerData,
      selectedModels: selectionData,
      disabled: [...nextDisabled],
      contextCaps: capsData.caps ?? {},
      contextCapValues: capsData.values ?? capsData.caps ?? {},
      contextCapValue: nextCapValue,
    } satisfies CachedModelsPage;
    if (generation === loadGenerationRef.current) writeSessionListCache(cacheKey, next);
    return next;
  }, [apiBase, cacheKey]);

  const applyCatalog = useCallback((next: CachedModelsPage) => {
    const nextGroups = buildProviderModelGroups(next.models, next.providers);
    setSelectedProvider(prev => (
      prev !== null && !nextGroups.some(group => group.provider === prev)
        ? null
        : prev
    ));
    setModels(next.models);
    setProviders(next.providers);
    setDisabled(new Set(next.disabled));
    setSelectedModels(next.selectedModels);
    setContextCapValue(next.contextCapValue);
    setContextCaps(next.contextCaps);
    setContextCapValues(next.contextCapValues ?? next.contextCaps);
  }, []);

  const catalogResource = useDataSurface<CachedModelsPage>(
    cacheKey,
    [apiBase],
    async (signal) => {
      const generation = loadGenerationRef.current;
      const next = await fetchCatalog(signal);
      // A manual mutation refresh may have invalidated this request while its JSON was decoding.
      // Do not let the aborted catalog repaint controls after the newer result is applied.
      if (signal.aborted) throw new Error("models request aborted");
      if (!catalogMutationRef.current && generation === loadGenerationRef.current) applyCatalog(next);
      return next;
    },
    // Gated on the catalog tab: a 10-second poll that keeps running while the user
    // reads Combos or Routing is exactly the hidden work this workspace avoids.
    // Live model discovery is slow; the catalog gets a raised deadline so a slow
    // response is never misread as a hung one.
    { isEmpty: () => false, pollMs: 10_000, initialData: cached ?? undefined, enabled: catalogActive, deadlineMs: 60_000 },
  );
  const catalogState = catalogResource.state;

  const load = useCallback(async (force = false, signal?: AbortSignal): Promise<boolean> => {
    if (loadPendingRef.current && !force) return false;
    loadPendingRef.current = true;
    const generation = ++loadGenerationRef.current;
    try {
      const next = await fetchCatalog(signal ?? new AbortController().signal);
      if (!shouldApplyLoadGeneration(generation, loadGenerationRef.current)) return false;
      applyCatalog(next);
      // Follow-up mutation refreshes retain their existing awaitable contract while publishing
      // the result through the same shared store used by the initial catalog subscription.
      setClientResourceData(cacheKey, next);
      refreshPicker();
      return true;
    } catch {
      return false;
    } finally {
      if (shouldApplyLoadGeneration(generation, loadGenerationRef.current)) {
        loadPendingRef.current = false;
      }
    }
  }, [applyCatalog, cacheKey, fetchCatalog, refreshPicker]);

  const groups = useMemo(
    () => buildProviderModelGroups(models, providers),
    [models, providers],
  );

  return {
    cached, models, setModels, providers, disabled, selectedModels,
    contextCaps, setContextCaps, contextCapValues, setContextCapValues, contextCapValue, setContextCapValue,
    busy, setBusy, busyRef, catalogMutationRef, loadGenerationRef, loadPendingRef,
    selectedProvider, setSelectedProvider, catalogResource, catalogState, load, groups,
  };
}
