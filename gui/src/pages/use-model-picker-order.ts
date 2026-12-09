import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createBoundedFetch, type BoundedFetch } from "../bounded-fetch";
import { useDataSurface } from "../data-surface";
import { readJsonOrThrow } from "../fetch-json";
import type { TFn } from "../i18n/shared";
import { setClientResourceData } from "../client-resource";
import {
  isModelPickerUsage, isPickerOrderSaved, isPickerOrderSettings, modelPickerOrder, modelPickerOrderMode,
  type ModelPickerOrderMode, type ModelPickerUsage, type PickerOrderSaved, type PickerOrderSettings,
} from "../model-picker-order";
import { readSessionListCache, writeSessionListCache } from "../session-list-cache";
import type { ModelRow } from "./models-shared";

/** The subagent model picker order: its cached read, its draft mode, and the single-flight save. */
export function useModelPickerOrder({ apiBase, cacheKey, catalogActive, t, publishFeedback, reloadAppServerState }: {
  apiBase: string;
  cacheKey: string;
  catalogActive: boolean;
  t: TFn;
  publishFeedback: (ok: boolean, message: string) => void;
  reloadAppServerState: () => Promise<void>;
}) {
  const pickerCacheKey = `${cacheKey}:picker-order`;
  const cachedPicker = useMemo(() => {
    const value = readSessionListCache<unknown>(pickerCacheKey);
    return isPickerOrderSettings(value) ? value : undefined;
  }, [pickerCacheKey]);
  const [pickerDraft, setPickerDraft] = useState<ModelPickerOrderMode | null>(null);
  // The save flight owns its busy state, so a settled flight clears only its own claim.
  const [pickerSaving, setPickerSaving] = useState<BoundedFetch | null>(null);
  const [pickerEditorBusy, setPickerEditorBusy] = useState(false);
  const pickerBusy = pickerSaving !== null || pickerEditorBusy;
  const pickerFlight = useRef<BoundedFetch | null>(null);
  const pickerGeneration = useRef(0);
  const pickerResource = useDataSurface<PickerOrderSettings>(
    pickerCacheKey, [apiBase],
    useCallback(async (signal: AbortSignal) => {
      const response = await fetch(`${apiBase}/api/subagent-models`, { signal });
      const data = await readJsonOrThrow<unknown>(response);
      if (!isPickerOrderSettings(data)) throw new Error("picker settings payload missing");
      if (signal.aborted) throw new Error("picker settings request aborted");
      writeSessionListCache(pickerCacheKey, data);
      return data;
    }, [apiBase, pickerCacheKey]),
    { isEmpty: () => false, enabled: catalogActive, deadlineMs: 15_000, initialData: cachedPicker },
  );
  const pickerSettings = pickerResource.state.data;
  const pickerMode = pickerDraft ?? modelPickerOrderMode(
    pickerSettings?.pickerAvailable ?? [], pickerSettings?.pickerOrder ?? [], pickerSettings?.pickerOrderMode,
  );
  const refreshPicker = pickerResource.refresh;
  const cancelPickerFlight = useCallback(() => {
    pickerGeneration.current++;
    pickerFlight.current?.controller.abort();
    pickerFlight.current?.clear();
    pickerFlight.current = null;
  }, []);
  // A new server or tab visit starts from the stored order, not the last draft.
  const [pickerScope, setPickerScope] = useState({ apiBase, catalogActive });
  if (pickerScope.apiBase !== apiBase || pickerScope.catalogActive !== catalogActive) {
    setPickerScope({ apiBase, catalogActive });
    setPickerDraft(null);
    setPickerSaving(null);
    setPickerEditorBusy(false);
  }
  useLayoutEffect(() => {
    pickerGeneration.current++;
    return cancelPickerFlight;
  }, [apiBase, catalogActive, cancelPickerFlight]);
  // Pin inferred Custom before any late GET can switch mode and unmount its draft.
  if (catalogActive && pickerDraft === null && pickerMode === "custom") setPickerDraft("custom");

  const acceptPickerOrder = (data: PickerOrderSaved & { catalogRefresh?: unknown }, custom = false) => {
    // A receipt proves only the saved fields. No old chosen/available snapshot is promoted.
    const next: PickerOrderSettings = { pickerOrder: data.pickerOrder, pickerOrderMode: data.pickerOrderMode, pickerAvailable: [] };
    setClientResourceData(pickerCacheKey, next);
    writeSessionListCache(pickerCacheKey, next);
    if (custom) setPickerDraft("custom");
    refreshPicker();
    const refresh = data.catalogRefresh;
    const converged = refresh !== null && typeof refresh === "object"
      && "status" in refresh && refresh.status === "committed"
      && "degraded" in refresh && refresh.degraded === false;
    publishFeedback(converged, t(converged ? "models.pickerOrder.saved" : "models.pickerOrder.pending"));
    void reloadAppServerState();
  };

  const savePickerOrder = async (models: readonly ModelRow[]) => {
    if (pickerFlight.current || !pickerSettings || pickerResource.state.showError || pickerMode === "custom") return;
    const owner = pickerGeneration.current;
    const mode = pickerMode;
    const available = pickerSettings.pickerAvailable;
    const bounded = createBoundedFetch(15_000);
    pickerFlight.current = bounded;
    setPickerSaving(bounded);
    const owns = () => pickerGeneration.current === owner && pickerFlight.current === bounded;
    const current = () => owns() && !bounded.signal.aborted;
    try {
      let usage: ModelPickerUsage[] = [];
      if (mode === "most-used") {
        const response = await fetch(`${apiBase}/api/usage?range=all&surface=all`, { signal: bounded.signal });
        if (!current()) return;
        const payload = await readJsonOrThrow<{ models?: unknown; usageIncomplete?: unknown }>(response, t("models.pickerOrder.usageFailed"));
        if (!current()) return;
        if (payload?.usageIncomplete === true) throw new Error(t("models.pickerOrder.usageIncomplete"));
        if (!isModelPickerUsage(payload?.models)) throw new Error(t("models.pickerOrder.usageFailed"));
        usage = payload.models;
      }
      if (!current()) return;
      const order = modelPickerOrder(mode, available, usage, models);
      const response = await fetch(`${apiBase}/api/subagent-models`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, signal: bounded.signal,
        body: JSON.stringify({ pickerOrder: order, pickerOrderMode: mode === "default" ? null : mode }),
      });
      if (!current()) return;
      const data = await readJsonOrThrow<unknown>(response, t("models.saveFailed"));
      if (!isPickerOrderSaved(data) || !("ok" in data) || data.ok !== true) throw new Error(t("models.saveFailed"));
      if (!current()) return;
      acceptPickerOrder({ pickerOrder: data.pickerOrder, pickerOrderMode: data.pickerOrderMode,
        catalogRefresh: "catalogRefresh" in data ? data.catalogRefresh : undefined });
      setPickerDraft(null);
    } catch (error) {
      if (owns()) {
        publishFeedback(false, error instanceof Error ? error.message : t("models.networkError"));
      }
    } finally {
      bounded.clear();
      if (owns()) pickerFlight.current = null;
      setPickerSaving(claim => claim === bounded ? null : claim);
    }
  };

  return {
    pickerResource, pickerSettings, pickerMode, pickerBusy, setPickerBusy: setPickerEditorBusy, setPickerDraft,
    refreshPicker, acceptPickerOrder, savePickerOrder,
  };
}
