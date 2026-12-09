import { useCallback, useEffect, useMemo, useState } from "react";
import ComboWorkspace from "../components/ComboWorkspace";
import { comboVisionSidecarTargets } from "../combo-capabilities";
import { type ComboItem, comboModelId, toPutBody } from "../combo-workspace-data";
import { buildCombosPage, responseError, responseSucceeded, type CachedCombosPage, type ConfigDto } from "./combos-page-data";
import { useComboProviderQuotas } from "./use-combo-provider-quotas";
import { readSessionListCacheEntry, writeSessionListCacheEntry } from "../session-list-cache";
import { Notice } from "../ui";
import { useT } from "../i18n/shared";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton } from "../components/data-surface";
import { replaceHash } from "../hash-routing";
import { jevAutoCreateDecisionProvider } from "../app-routing";
import type { ComboAddIntent } from "../components/combo-workspace-types";

function seedCombos(cacheKey: string): CachedCombosPage | null {
  return readSessionListCacheEntry<CachedCombosPage>(cacheKey)?.data ?? null;
}

function seedCombosCachedAt(cacheKey: string): number | null {
  return readSessionListCacheEntry<CachedCombosPage>(cacheKey)?.cachedAt ?? null;
}

export default function Combos({
  apiBase,
  active = true,
  onCountChange,
}: {
  apiBase: string;
  /**
   * False while this panel is mounted but hidden behind another Models tab. It gates
   * the NETWORK only — the rendered tree stays put so unsaved editor drafts survive a
   * tab hop. Defaults true so the standalone page keeps its existing behaviour.
   */
  active?: boolean;
  /** Reports the combo count up to the tab strip. */
  onCountChange?: (count: number) => void;
}) {
  const t = useT();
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
  const [status, setStatus] = useState("");
  const [statusOk, setStatusOk] = useState(false);
  const [addIntent, setAddIntent] = useState<ComboAddIntent | null>(() => (
    jevAutoCreateDecisionProvider(window.location.hash) !== undefined ? "jev-auto" : null
  ));
  // A self-hosted decision row's "Create JEV Auto" pre-fills that row as the decision service.
  const [addDecisionProvider, setAddDecisionProvider] = useState<string | null>(
    () => jevAutoCreateDecisionProvider(window.location.hash) ?? null,
  );

  const closeAdd = useCallback(() => {
    setAddIntent(null);
    setAddDecisionProvider(null);
    if (jevAutoCreateDecisionProvider(window.location.hash) !== undefined) {
      replaceHash("models/combos");
    }
  }, []);

  const notify = (msg: string, ok: boolean) => {
    setStatus(msg);
    setStatusOk(ok);
  };

  // Success banners are transient; errors stay until the next notify.
  useEffect(() => {
    if (!status || !statusOk) return;
    const timer = window.setTimeout(() => {
      setStatus("");
      setStatusOk(false);
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [status, statusOk]);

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
    // render. See the `retainedData` note below.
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
  const { state } = resource;

  /*
   * Vision Sidecar enabled state for the enrollment warning. Deliberately
   * separate from the workspace payload: a failure here must never block or
   * fail the combo workspace, so errors are swallowed and `undefined`
   * (unknown) renders no warning.
   */
  const [visionEnabled, setVisionEnabled] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    fetch(`${apiBase}/api/sidecar-settings`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: unknown) => {
        if (cancelled || !data || typeof data !== "object") return;
        const vision = (data as { vision?: { enabled?: unknown } }).vision;
        if (!vision || typeof vision !== "object") return;
        setVisionEnabled(vision.enabled !== false);
      })
      .catch(() => { /* unknown stays warning-free */ });
    return () => { cancelled = true; };
  }, [active, apiBase]);

  const providerQuotas = useComboProviderQuotas(apiBase, active);

  const data = state.data ?? retainedData ?? undefined;
  const combos = data?.combos ?? [];

  /*
   * Report the count up to the tab strip from an effect keyed on the list length, not
   * during render, so a parent re-render cannot refire it.
   */
  useEffect(() => {
    if (!data) return;
    onCountChange?.(combos.length);
  }, [combos.length, data, onCountChange]);
  const providers = data?.providers ?? [];
  const models = data?.models ?? [];
  const capabilityModels = data?.capabilityModels ?? models;
  const cataloguedComboIds = new Set(data?.cataloguedComboIds ?? []);

  const saveCombo = async (item: ComboItem, isCreate: boolean, renameFrom?: string) => {
    try {
      const res = await fetch(`${apiBase}/api/combos`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(toPutBody(item, {
          ...(renameFrom ? { renameFrom } : {}),
          // Enabling images declares text-only members for the Vision Sidecar so the
          // operator never has to hand-edit provider config for a multimodal combo.
          ...(item.imageInput !== "disabled"
            ? { visionSidecarTargets: comboVisionSidecarTargets(item.targets, capabilityModels) }
            : {}),
        })),
      });
      const data = res.ok
        ? await res.json() as unknown
        : await res.json().catch(() => null) as unknown;
      const serverError = responseError(data);
      if (!res.ok || serverError || !responseSucceeded(data)) {
        const err = serverError || t("cws.saveFailed");
        notify(err, false);
        return { ok: false as const, error: err };
      }
      resource.refresh();
      notify(
        renameFrom
          ? t("cws.renamed", { from: comboModelId(renameFrom), to: item.model })
          : isCreate ? t("cws.created", { model: item.model }) : t("cws.saved"),
        true,
      );
      return { ok: true as const };
    } catch {
      const err = t("cws.saveFailed");
      notify(err, false);
      return { ok: false as const, error: err };
    }
  };

  const removeCombo = async (id: string) => {
    try {
      const res = await fetch(`${apiBase}/api/combos?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      const data = res.ok
        ? await res.json() as unknown
        : await res.json().catch(() => null) as unknown;
      const serverError = responseError(data);
      if (!res.ok || serverError || !responseSucceeded(data)) {
        const err = serverError || t("cws.removeFailed");
        notify(err, false);
        return { ok: false as const, error: err };
      }
      resource.refresh();
      notify(t("cws.removed", { id }), true);
      return { ok: true as const };
    } catch {
      const err = t("cws.removeFailed");
      notify(err, false);
      return { ok: false as const, error: err };
    }
  };

  // The skeleton owns the live region until a session seed or live workspace is available.
  if (state.showSkeleton && !data) {
    return <DataSurfaceSkeleton label={t("cws.loading")} rows={5} />;
  }

  /*
   * `!data` matters. Disabling the only subscriber schedules store eviction, so a
   * reactivation whose fetch fails is classified `failed-cold` even when this component
   * still holds a coherent retained payload — and replacing the workspace there would
   * unmount the editor and destroy the very draft retention exists to protect. With
   * retained data the workspace stays up and the failure shows in the stale banner below.
   */
  if (state.kind === "failed-cold" && !data) {
    const reason = state.error instanceof Error ? state.error.message : t("cws.loadFailed");
    return (
      <>
        <Notice tone="err">{reason}</Notice>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => resource.refresh()}>{t("common.retry")}</button>
      </>
    );
  }

  return (
    <div className="combos-workspace-shell">
      {status && (
        <div className="combos-workspace-shell-banner">
          <Notice tone={statusOk ? "ok" : "err"}>{status}</Notice>
        </div>
      )}
      {state.showError && (
        <div className="combos-workspace-shell-banner">
          <Notice tone="err">{t("cws.loadFailed")}</Notice>
        </div>
      )}
      {/* Revalidation is silent by design: existing combos stay visible, and the
          shell announces the in-flight refresh to assistive tech only. */}
      <div className="combos-workspace-shell-body" aria-busy={state.refreshing}>
        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {state.refreshing ? t("common.loading") : ""}
        </span>
        <ComboWorkspace
          apiBase={apiBase}
          combos={combos}
          providerQuotaStates={providerQuotas.states}
          providers={providers}
          models={models}
          capabilityModels={capabilityModels}
          cataloguedComboIds={cataloguedComboIds}
          visionEnabled={visionEnabled}
          loading={false}
          onRefresh={() => { resource.refresh(); providerQuotas.refresh(); }}
          onSave={saveCombo}
          onRemove={removeCombo}
          onAdd={(intent = "blank") => setAddIntent(intent)}
          adding={addIntent !== null}
          addIntent={addIntent ?? undefined}
          addDecisionProvider={addDecisionProvider}
          onCloseAdd={closeAdd}
          onCreated={() => resource.refresh()}
        />
      </div>
    </div>
  );
}
