import type { MutableRefObject } from "react";
import type { TFn } from "../i18n/shared";
import { useModelVisibility } from "../use-model-visibility";
import {
  clientCatalogRefreshFailures,
  modelVisible as savedModelVisible,
  type ClientCatalogRefreshFailure,
  type ModelVisibilityScope,
  type ModelVisibilityTarget,
  type ProviderModelMap,
} from "../model-visibility";
import type { ModelRow } from "./models-shared";

/** Optimistic visibility switches: the write queue, the final-visibility rule, and the headline count. */
export function useModelsVisibilityControl({
  apiBase, t, load, models, selectedModels, disabled, busyRef, catalogMutationRef, loadGenerationRef, loadPendingRef,
  setBusy, setStatus, setOk, setIntegrationFailures,
}: {
  apiBase: string;
  t: TFn;
  load: (force?: boolean, signal?: AbortSignal) => Promise<boolean>;
  models: ModelRow[];
  selectedModels: ProviderModelMap | null;
  disabled: Set<string>;
  busyRef: MutableRefObject<boolean>;
  catalogMutationRef: MutableRefObject<boolean>;
  loadGenerationRef: MutableRefObject<number>;
  loadPendingRef: MutableRefObject<boolean>;
  setBusy: (busy: boolean) => void;
  setStatus: (status: string) => void;
  setOk: (ok: boolean) => void;
  setIntegrationFailures: (failures: ClientCatalogRefreshFailure[]) => void;
}) {
  const visibility = useModelVisibility(apiBase, {
    onQueued: () => { ++loadGenerationRef.current; setStatus(""); },
    onBusy: value => { ++loadGenerationRef.current; loadPendingRef.current = false; catalogMutationRef.current = value; busyRef.current = value; setBusy(value); },
    onResponse: body => {
      const failures = clientCatalogRefreshFailures(body);
      if (failures !== undefined) setIntegrationFailures(failures);
    },
    refresh: signal => load(true, signal),
    onSettled: error => { setOk(!error); setStatus(t(error ?? "models.applied")); },
  });
  const modelVisible = (selected: ProviderModelMap, provider: string, id: string, native: boolean, blocked: boolean) =>
    visibility.visible(provider, id, native, savedModelVisible(selected, provider, id, native, blocked));

  // Not memoized: `visibility.visible` closes over the draft overrides and changes with them,
  // so a memo keyed on it would recompute on every render anyway.
  const effectiveVisibleCount = selectedModels
    ? models.filter(model => modelVisible(
      selectedModels,
      model.provider,
      model.id,
      model.native === true,
      disabled.has(model.namespaced),
    )).length
    : 0;

  const applyVisibility = async (
    scope: ModelVisibilityScope,
    provider: string,
    targets: ModelVisibilityTarget[],
    enabled: boolean,
  ) => {
    if (busyRef.current && !visibility.isRunning()) return;
    visibility.enqueue(scope, provider, targets, enabled);
  };

  return { visibility, modelVisible, effectiveVisibleCount, applyVisibility };
}
