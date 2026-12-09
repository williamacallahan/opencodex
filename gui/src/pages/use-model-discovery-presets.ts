import { useCallback, useState, type MutableRefObject } from "react";
import { confirmAction } from "../action-dialogs";
import { createBoundedFetch } from "../bounded-fetch";
import { readJsonIfOk, readJsonOrThrow } from "../fetch-json";
import type { TFn } from "../i18n/shared";
import { clientCatalogRefreshFailures, type ClientCatalogRefreshFailure } from "../model-visibility";
import type { ModelPresetView } from "./models-shared";

export interface ModelDiscoveryView {
  policy: "on" | "off" | "admit";
  providers: Record<string, "on" | "off" | "admit" | "inherit">;
  recentArrivals: Record<string, Array<{ id: string; at: string; state: string }>>;
}

/** New-model policy and the per-provider preset previews, with the apply flow that writes them. */
export function useModelDiscoveryPresets({
  apiBase, t, load, publishFeedback, busyRef, catalogMutationRef, setBusy, setIntegrationFailures,
}: {
  apiBase: string;
  t: TFn;
  load: (force?: boolean, signal?: AbortSignal) => Promise<boolean>;
  publishFeedback: (ok: boolean, message: string) => void;
  busyRef: MutableRefObject<boolean>;
  catalogMutationRef: MutableRefObject<boolean>;
  setBusy: (busy: boolean) => void;
  setIntegrationFailures: (failures: ClientCatalogRefreshFailure[]) => void;
}) {
  // #2465: per-provider model-preset state. Keyed by provider so one card's busy state cannot
  // freeze the others.
  const [presets, setPresets] = useState<Record<string, ModelPresetView>>({});
  const [modelDiscovery, setModelDiscovery] = useState<ModelDiscoveryView | null>(null);
  const [presetBusy, setPresetBusy] = useState<string | null>(null);

  /**
   * #2465: load the per-provider preset preview. Rules are evaluated server-side against the
   * CURRENT catalog, so the count shown is the count an apply would produce.
   */
  const loadPresets = useCallback(async () => {
    try {
      const bounded = createBoundedFetch(15_000);
      const r = await fetch(`${apiBase}/api/model-presets`, { signal: bounded.signal });
      const data = await readJsonIfOk<{ providers?: Record<string, ModelPresetView> }>(r);
      setPresets(data?.providers ?? {});
    } catch {
      // A preset preview is decoration on top of a working Models page; failing to load it must
      // not take the page down.
      setPresets({});
    }
  }, [apiBase]);

  const loadModelDiscovery = useCallback(async () => {
    try {
      const r = await fetch(`${apiBase}/api/model-discovery`);
      setModelDiscovery((await readJsonIfOk<ModelDiscoveryView>(r)) ?? null);
    } catch { setModelDiscovery(null); }
  }, [apiBase]);

  const saveModelDiscovery = async (policy: "on" | "off" | "admit", provider?: string) => {
    const r = await fetch(`${apiBase}/api/model-discovery`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy, provider: provider ?? null }),
    });
    await readJsonIfOk(r);
    await Promise.all([loadModelDiscovery(), load()]);
  };

  const applyPreset = async (provider: string, mode: "preset" | "all", replacing?: { presetCount: number }) => {
    // Consent lives with the write, not with the button, so every caller is gated.
    if (replacing && !(await confirmAction({
      message: t("models.presetConfirmReplace", { count: String(replacing.presetCount) }),
      tone: "danger",
    }))) return;
    if (catalogMutationRef.current) return;
    catalogMutationRef.current = true;
    setPresetBusy(provider);
    setBusy(true);
    busyRef.current = true;
    try {
      const bounded = createBoundedFetch(30_000);
      const r = await fetch(`${apiBase}/api/model-presets`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider, mode }),
        signal: bounded.signal,
      });
      const res = await readJsonOrThrow<{ fallback?: string; selected?: string[]; clientIntegrations?: unknown }>(r, t("models.saveFailed"));
      if (!res) throw new Error(t("models.saveFailed"));
      if (res.fallback === "preset-empty") {
        // Never silently narrow to nothing: the server kept the previous selection, so say so
        // rather than showing a success that changed nothing.
        publishFeedback(false, t("models.presetEmpty", { provider }));
      } else {
        const failures = clientCatalogRefreshFailures(res);
        if (failures !== undefined) setIntegrationFailures(failures);
        publishFeedback(true, mode === "all"
          ? t("models.presetClearedToast", { provider })
          : t("models.presetAppliedToast", { provider, count: String(res.selected?.length ?? 0) }));
      }
      await Promise.all([loadPresets(), load()]);
    } catch (error) {
      publishFeedback(false, error instanceof Error ? error.message : String(error));
    } finally {
      setPresetBusy(null);
      setBusy(false);
      busyRef.current = false;
      catalogMutationRef.current = false;
    }
  };

  return { presets, presetBusy, modelDiscovery, loadPresets, loadModelDiscovery, saveModelDiscovery, applyPreset };
}
