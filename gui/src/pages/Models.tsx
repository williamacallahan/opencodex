import { useMemo } from "react";
import { useT } from "../i18n/shared";
import type { NoticeTone } from "../ui";
import { ModelsTabStrip } from "./models-tab-strip";
import ModelsCatalogTab from "./ModelsCatalogTab";
import ModelsPageHead from "./ModelsPageHead";
import ModelsRowDialogs from "./ModelsRowDialogs";
import ModelsSecondaryPanels from "./ModelsSecondaryPanels";
import { useAutoReviewSettings } from "./use-auto-review-settings";
import { useModelAliases } from "./use-model-aliases";
import { useModelContextCaps } from "./use-model-context-caps";
import { useModelDiscoveryPresets } from "./use-model-discovery-presets";
import { useModelDisplayNameEdit } from "./use-model-display-name-edit";
import { useModelPickerOrder } from "./use-model-picker-order";
import { useModelV2Settings } from "./use-model-v2-settings";
import { useModelsAppServerState } from "./use-models-app-server-state";
import { useModelsCatalog } from "./use-models-catalog";
import { useModelsControlOptions } from "./use-models-control-options";
import { useModelsFeedback } from "./use-models-feedback";
import { useModelsProviderList } from "./use-models-provider-list";
import { useModelsRowDialogs } from "./use-models-row-dialogs";
import { useModelsTabLoads } from "./use-models-tab-loads";
import { useModelsTabs } from "./use-models-tabs";
import { useModelsVisibilityControl } from "./use-models-visibility-control";
import { useShadowCallSettings } from "./use-shadow-call-settings";

export default function Models({ apiBase, restartEpoch = 0, connected = false, catalogSyncedAt, reportRestart }: { apiBase: string; restartEpoch?: number; connected?: boolean; catalogSyncedAt?: string; reportRestart: (message: string, tone: NoticeTone) => void }) {
  const t = useT();
  const appServer = useModelsAppServerState(apiBase, restartEpoch, reportRestart);
  const tabs = useModelsTabs();
  const { tab, catalogActive } = tabs;
  const cacheKey = `ocx.models.catalog.v1:${apiBase}`;
  const feedback = useModelsFeedback();
  const { setStatus, setOk, setIntegrationFailures, publishFeedback } = feedback;
  const picker = useModelPickerOrder({
    apiBase, cacheKey, catalogActive, t, publishFeedback, reloadAppServerState: appServer.reloadAppServerState,
  });
  const catalog = useModelsCatalog({ apiBase, cacheKey, catalogActive, refreshPicker: picker.refreshPicker });
  const { models, groups, disabled, selectedModels, busyRef, catalogMutationRef, setBusy, load } = catalog;
  const shadow = useShadowCallSettings({ apiBase, publishFeedback, t });
  // Reviewer override settings publish through the same toast channel.
  const autoReviewApi = useAutoReviewSettings(apiBase, t, publishFeedback);
  const visibilityApi = useModelsVisibilityControl({
    apiBase, t, load, models, selectedModels, disabled, busyRef, catalogMutationRef,
    loadGenerationRef: catalog.loadGenerationRef, loadPendingRef: catalog.loadPendingRef,
    setBusy, setStatus, setOk, setIntegrationFailures,
  });
  const aliasApi = useModelAliases({ apiBase, t, publishFeedback });
  const presetApi = useModelDiscoveryPresets({
    apiBase, t, load, publishFeedback, busyRef, catalogMutationRef, setBusy, setIntegrationFailures,
  });
  const v2Api = useModelV2Settings({ apiBase, t, setOk, setStatus, publishFeedback });
  const caps = useModelContextCaps({
    apiBase, t, load, groups, contextCaps: catalog.contextCaps, contextCapValues: catalog.contextCapValues,
    contextCapValue: catalog.contextCapValue, setContextCaps: catalog.setContextCaps,
    setContextCapValues: catalog.setContextCapValues, setContextCapValue: catalog.setContextCapValue,
    setBusy, busyRef, setStatus, setOk, publishFeedback,
  });
  const displayNameEdit = useModelDisplayNameEdit({ apiBase, t, load, publishFeedback, setModels: catalog.setModels });
  const list = useModelsProviderList(groups);
  const dialogs = useModelsRowDialogs();
  const options = useModelsControlOptions({
    models, disabled, selectedModels, t, shadowCall: shadow.shadowCall, autoReview: autoReviewApi.data,
  });
  useModelsTabLoads({
    apiBase, catalogActive, v2BusyRef: v2Api.v2BusyRef, loadShadowCall: shadow.loadShadowCall,
    loadAutoReview: autoReviewApi.load, loadV2: v2Api.loadV2, loadPresets: presetApi.loadPresets,
    loadModelDiscovery: presetApi.loadModelDiscovery,
  });

  /*
   * The catalog count is only honest once a seed or a real response has landed. With
   * the catalog gated, a cold load straight to `#models/combos` never fetches it, and
   * rendering "0/0" would present unknown as fact.
   */
  const catalogCountReady = models.length > 0 || catalog.catalogState.data !== undefined;
  const { comboCount, routingCount, compatibilityCount } = tabs;
  const { effectiveVisibleCount } = visibilityApi;

  /*
   * Quiet per-tab counts. A count is omitted, never zeroed, while it is unknown: the
   * panels report theirs up once mounted, and a tab that has never been opened has
   * nothing truthful to say.
   */
  const tabMeta = useMemo(() => ({
    catalog: catalogCountReady
      ? t("models.active", { active: effectiveVisibleCount, total: models.length })
      : undefined,
    combos: comboCount === null ? undefined : String(comboCount),
    routing: routingCount === null ? undefined : String(routingCount),
    compatibility: compatibilityCount === null ? undefined : String(compatibilityCount),
  }), [catalogCountReady, comboCount, compatibilityCount, effectiveVisibleCount, models.length, routingCount, t]);

  return (
    <>
      <ModelsPageHead tab={tab} appServer={appServer} connected={connected} catalogSyncedAt={catalogSyncedAt} />
      <ModelsTabStrip tab={tab} onSelect={tabs.selectTab} meta={tabMeta} />
      <ModelsCatalogTab
        tab={tab} apiBase={apiBase} catalog={catalog} feedback={feedback} picker={picker} caps={caps} v2Api={v2Api}
        aliasApi={aliasApi} presetApi={presetApi} shadow={shadow} autoReviewApi={autoReviewApi} options={options}
        visibilityApi={visibilityApi} list={list} dialogs={dialogs} displayNameEdit={displayNameEdit}
      />
      <ModelsSecondaryPanels
        tab={tab} mounted={tabs.mounted} apiBase={apiBase} onComboCount={tabs.setComboCount}
        onRoutingCount={tabs.setRoutingCount} onCompatibilityCount={tabs.setCompatibilityCount}
      />
      <ModelsRowDialogs
        apiBase={apiBase} displayNameEdit={displayNameEdit} dialogs={dialogs} load={load} publishFeedback={publishFeedback}
      />
    </>
  );
}
