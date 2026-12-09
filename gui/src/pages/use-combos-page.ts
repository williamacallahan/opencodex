import { useCallback, useMemo, useState } from "react";
import { useDataSurface } from "../data-surface";
import { readSessionListCacheEntry, writeSessionListCacheEntry } from "../session-list-cache";
import { buildCombosPage, type CachedCombosPage, type ConfigDto } from "./combos-page-data";

function seedCombos(cacheKey: string): CachedCombosPage | null {
  return readSessionListCacheEntry<CachedCombosPage>(cacheKey)?.data ?? null;
}

function seedCombosCachedAt(cacheKey: string): number | null {
  return readSessionListCacheEntry<CachedCombosPage>(cacheKey)?.cachedAt ?? null;
}

/**
 * Loads the combo workspace. The Models page owns this hook, not the panel, so the tab
 * badge derives its count from the same payload the panel renders and a mount that finds
 * fresh data in the resource store (and so skips the fetch) still counts.
 */
export function useCombosPage(apiBase: string, active: boolean) {
  const cacheKey = `ocx.combos.workspace.v2:${apiBase}`;
  const cached = useMemo(() => seedCombos(cacheKey), [cacheKey]);

  /*
   * The last coherent payload, kept so a hidden panel can keep rendering.
   *
   * While `active` is false the resource is disabled and reports `data: undefined` with
   * no skeleton and no error. Falling back to empty arrays there swaps the whole
   * ComboWorkspace for a first-run empty state and takes every unsaved draft with it —
   * proven in a browser: type into a combo, switch tabs, come back, field blank.
   *
   * State rather than a ref: this repo avoids render-time ref reads under React
   * Compiler, and a ref would not re-render when the retained payload changes. Written
   * on the load success path, never during render and never from an effect.
   */
  const [retainedData, setRetainedData] = useState<CachedCombosPage | null>(cached ?? null);

  const loadCombos = useCallback(async (signal?: AbortSignal): Promise<CachedCombosPage> => {
    // Keep all three requests parallel: this workspace is only coherent once every input arrives.
    const [combosRes, configRes, modelsRes] = await Promise.all([
      // Signals were missing entirely, so resource cleanup could not cancel these.
      fetch(`${apiBase}/api/combos`, { signal }),
      fetch(`${apiBase}/api/config`, { signal }),
      fetch(`${apiBase}/api/models`, { signal }),
    ]);
    if (!combosRes.ok || !configRes.ok || !modelsRes.ok) {
      throw new Error("combo workspace load failed");
    }
    const combosJson = await combosRes.json();
    const configJson = await configRes.json() as ConfigDto;
    const modelsRaw = await modelsRes.json() as unknown;
    const next = buildCombosPage(combosJson, configJson, modelsRaw);
    writeSessionListCacheEntry(cacheKey, next);
    // Retain the coherent payload here — one place, on the success path, never during
    // render. See the `retainedData` note above.
    setRetainedData(next);
    return next;
  }, [apiBase, cacheKey]);

  const resource = useDataSurface<CachedCombosPage>(
    cacheKey,
    [apiBase],
    loadCombos,
    /*
     * Gate the network, never the tree. A hidden panel must not fetch, but the rendered
     * workspace has to stay mounted so an unsaved editor draft survives a tab hop.
     * Disabling reports `data: undefined`, so `retainedData` below keeps the last good
     * payload and the subtree never unmounts.
     */
    {
      isEmpty: () => false,
      initialData: cached ?? undefined,
      initialDataCachedAt: seedCombosCachedAt(cacheKey),
      staleAfterMs: 60_000,
      enabled: active,
    },
  );

  const data = resource.state.data ?? retainedData ?? undefined;
  return { resource, data };
}

export type CombosPage = ReturnType<typeof useCombosPage>;
