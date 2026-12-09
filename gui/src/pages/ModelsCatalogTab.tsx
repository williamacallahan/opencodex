import ErrorBoundary from "../components/ErrorBoundary";
import ModelContextSettingsDialog from "../components/ModelContextSettingsDialog";
import ModelCustomFormDialog from "../components/ModelCustomFormDialog";
import ModelProviderCard from "../components/ModelProviderCard";
import ModelsAliasesCard from "../components/ModelsAliasesCard";
import ModelsContextCapRow from "../components/ModelsContextCapRow";
import ModelsPickerOrderRow from "../components/ModelsPickerOrderRow";
import ModelsSettingsControls from "../components/ModelsSettingsControls";
import ModelsV2HelpDialog from "../components/ModelsV2HelpDialog";
import ModelsV2ThreadsRow from "../components/ModelsV2ThreadsRow";
import { DataSurfaceSkeleton } from "../components/data-surface";
import { ModelsProviderRail } from "../components/v2-models/models-provider-rail";
import { useT } from "../i18n/shared";
import { IconAlert, IconBoxes, IconCheck, IconChevron } from "../icons";
import { EmptyState, Notice } from "../ui";
import { describeIntegrationRefusalParts } from "./integrations/refusal-copy";
import { CustomModelsSummary, InfoHint, ModelsSettingsPanel } from "./models-settings-panel";
import { modelsSettingsSummary } from "./models-settings-summary";
import { modelsPanelDomId, modelsTabDomId, type ModelsTab } from "./models-tab";
import { modelPickerOrderMode } from "../model-picker-order";
import type { useAutoReviewSettings } from "./use-auto-review-settings";
import type { useModelAliases } from "./use-model-aliases";
import type { useModelContextCaps } from "./use-model-context-caps";
import type { useModelDiscoveryPresets } from "./use-model-discovery-presets";
import type { useModelDisplayNameEdit } from "./use-model-display-name-edit";
import type { useModelPickerOrder } from "./use-model-picker-order";
import type { useModelV2Settings } from "./use-model-v2-settings";
import type { useModelsCatalog } from "./use-models-catalog";
import type { useModelsControlOptions } from "./use-models-control-options";
import type { useModelsFeedback } from "./use-models-feedback";
import type { useModelsProviderList } from "./use-models-provider-list";
import type { useModelsRowDialogs } from "./use-models-row-dialogs";
import type { useModelsVisibilityControl } from "./use-models-visibility-control";
import type { useShadowCallSettings } from "./use-shadow-call-settings";

/** The catalog tab: its panel shell and the whole model workspace (settings, provider rail, cards, dialogs). */
export default function ModelsCatalogTab({
  tab, apiBase, catalog, feedback, picker, caps, v2Api, aliasApi, presetApi, shadow, autoReviewApi, options,
  visibilityApi, list, dialogs, displayNameEdit,
}: {
  tab: ModelsTab;
  apiBase: string;
  catalog: ReturnType<typeof useModelsCatalog>;
  feedback: ReturnType<typeof useModelsFeedback>;
  picker: ReturnType<typeof useModelPickerOrder>;
  caps: ReturnType<typeof useModelContextCaps>;
  v2Api: ReturnType<typeof useModelV2Settings>;
  aliasApi: ReturnType<typeof useModelAliases>;
  presetApi: ReturnType<typeof useModelDiscoveryPresets>;
  shadow: ReturnType<typeof useShadowCallSettings>;
  autoReviewApi: ReturnType<typeof useAutoReviewSettings>;
  options: ReturnType<typeof useModelsControlOptions>;
  visibilityApi: ReturnType<typeof useModelsVisibilityControl>;
  list: ReturnType<typeof useModelsProviderList>;
  dialogs: ReturnType<typeof useModelsRowDialogs>;
  displayNameEdit: ReturnType<typeof useModelDisplayNameEdit>;
}) {
  const t = useT();
  const {
    models, groups, cached, catalogState, catalogResource, contextCapValue, selectedModels, disabled, busy, selectedProvider,
    setSelectedProvider, load,
  } = catalog;
  const { status, ok, integrationFailures, publishFeedback } = feedback;
  const { v2, v2Note, v2ThreadsChildren } = v2Api;
  const { modelVisible, visibility, effectiveVisibleCount } = visibilityApi;
  const { shadowCall } = shadow;
  const autoReview = autoReviewApi.data;
  const { pickerSettings, pickerResource } = picker;
  const catalogData = catalogState.data ?? cached;
  const catalogColdFailure = catalogState.kind === "failed-cold"
    ? (catalogState.error instanceof Error ? catalogState.error.message : t("models.loadFail"))
    : null;
  const selectedModelMap = selectedModels ?? {};
  const catalogCold = catalogState.showSkeleton && !catalogData;
  const visibleGroups = selectedProvider
    ? groups.filter(group => group.provider === selectedProvider)
    : groups;
  const customCount = models.filter(m => m.custom).length;

  const workspace = (
  <div className="models-workspace-shell">
    {status && (
      <div className={`action-toast notice ${ok ? "notice-ok" : "notice-err"}`} role="status" aria-live="polite">
        {ok ? <IconCheck /> : <IconAlert />}
        <span>{status}</span>
      </div>
    )}
    {/* Keep the last-good catalog interactive but make a failed revalidation explicit. */}
    {catalogState.showError && <Notice tone="err">{t("models.loadFail")}</Notice>}
    {integrationFailures.length > 0 && <div className="models-integration-warning">
      <Notice tone="warn">
        {t("models.integrationRefreshWarning")}
        <ul>{integrationFailures.map(row => <li key={`${row.client}:${row.profileId ?? "all"}`}>
          {row.client}{row.profileId === undefined ? "" : `:${row.profileId}`}: {describeIntegrationRefusalParts(t, {
            clientId: row.client, message: row.reason === "integration_mutation_busy" ? t("integrations.error.busy") : row.reason,
            reason: row.refusalReason, snapshotPath: row.snapshotPath, residual: row.residual,
          })}
        </li>)}</ul>
      </Notice>
    </div>}
    <ModelsSettingsPanel title={t("models.settingsPanel.title")} attentionLabel={t("models.settingsPanel.attention")}
      warn={!!(v2?.enabled && v2.agentsMaxThreadsConflict) || v2Note !== "" || pickerResource.state.showError}
      summary={modelsSettingsSummary(t, { multiAgentMode: v2?.multiAgentMode, v2Threads: v2ThreadsChildren, keepNativeOnV1: v2?.keepNativeChatGptOnV1 === true,
        shadowEnabled: shadowCall?.enabled === true, shadowModel: shadowCall?.model, windowOn: caps.allCapped, windowValue: contextCapValue, newModelsOff: presetApi.modelDiscovery?.policy === "off", aliasesOn: aliasApi.aliases.defaults.global,
        autoReviewEnabled: autoReview?.enabled === true, autoReviewModel: autoReview?.model,
        pickerMode: modelPickerOrderMode(pickerSettings?.pickerAvailable ?? [], pickerSettings?.pickerOrder ?? [], pickerSettings?.pickerOrderMode) })}>
      <ModelsSettingsControls presetApi={presetApi} aliasApi={aliasApi} shadow={shadow} autoReviewApi={autoReviewApi} options={options} v2Api={v2Api} />
      <ModelsV2ThreadsRow v2Api={v2Api} />
      <ModelsContextCapRow caps={caps} contextCapValue={contextCapValue} busy={busy} />
      <ModelsPickerOrderRow picker={picker} apiBase={apiBase} active={tab === "catalog"} models={models} onSaved={() => catalogResource.refresh()} />
      {aliasApi.showAliases && <ModelsAliasesCard aliasApi={aliasApi} />}
    </ModelsSettingsPanel>
    <div className="models-workspace-root" aria-busy={visibility.pending || catalogState.refreshing || undefined}>
      <ModelsProviderRail selected={selectedProvider} onSelect={setSelectedProvider}
        all={{ active: effectiveVisibleCount, total: models.length }}
        // Same final-visibility rule as the provider card, so the rail never disagrees with it.
        items={groups.map(({ provider, rows }) => ({ provider, total: rows.length,
          active: rows.filter(m => modelVisible(selectedModelMap, provider, m.id, m.native === true, disabled.has(m.namespaced))).length }))} />
      <section className="models-workspace-main" aria-label={t("models.workspace.mainAria")}>
        <div className="row models-collapse-controls">
          <button type="button" className="btn btn-ghost btn-sm text-caption" onClick={() => list.setAllCollapsed(true)} disabled={busy}>
            <IconChevron width={12} height={12} aria-hidden="true" /> {t("models.collapseAll")}
          </button>
          <button type="button" className="btn btn-ghost btn-sm text-caption" onClick={() => list.setAllCollapsed(false)} disabled={busy}>
            <IconChevron width={12} height={12} aria-hidden="true" style={{ transform: "rotate(90deg)" }} /> {t("models.expandAll")}
          </button>
          <InfoHint text={t("models.orderHint")} />
          <CustomModelsSummary count={customCount} label={t("models.customSummary", { count: customCount })} />
        </div>
        <div className="models-provider-list">
          {visibleGroups.map(group => (
            <ModelProviderCard
              key={group.provider} group={group} apiBase={apiBase} catalog={catalog} list={list} caps={caps}
              aliasApi={aliasApi} presetApi={presetApi} visibilityApi={visibilityApi} dialogs={dialogs}
              displayNameEdit={displayNameEdit} load={load} publishFeedback={publishFeedback}
            />
          ))}
        </div>
        {groups.length === 0 && (
          <EmptyState icon={<IconBoxes />} title={t("models.noRouted")}>
            {t("models.noRoutedHint")}
          </EmptyState>
        )}
      </section>
    </div>
    {v2Api.v2HelpOpen && <ModelsV2HelpDialog onClose={() => v2Api.setV2HelpOpen(false)} />}
    {dialogs.contextDialogGroup && (
      <ModelContextSettingsDialog
        group={dialogs.contextDialogGroup} groups={groups} apiBase={apiBase} load={load}
        publishFeedback={publishFeedback} onClose={() => dialogs.setContextDialogGroup(null)}
      />
    )}
    {dialogs.customModalSeed && (
      <ModelCustomFormDialog
        seed={dialogs.customModalSeed} models={models} apiBase={apiBase} load={load}
        publishFeedback={publishFeedback} onClose={() => dialogs.setCustomModalSeed(null)}
      />
    )}
  </div>
  );

  return (
    <div
      className="models-tab-panel"
      role="tabpanel"
      id={modelsPanelDomId("catalog")}
      aria-labelledby={modelsTabDomId("catalog")}
      hidden={tab !== "catalog"}
    >
        <ErrorBoundary
          pageName={t("models.tab.catalog")}
          title={t("errorBoundary.title")}
          message={t("errorBoundary.message")}
          detailsLabel={t("errorBoundary.details")}
          reloadLabel={t("errorBoundary.reload")}
        >
          {catalogCold
            ? <DataSurfaceSkeleton label={t("models.loading")} rows={5} />
            : catalogColdFailure !== null
              ? (
                <>
                  <Notice tone="err">{catalogColdFailure}</Notice>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => catalogResource.refresh()}>{t("common.retry")}</button>
                </>
              )
              : workspace}
        </ErrorBoundary>
    </div>
  );
}
