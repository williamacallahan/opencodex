import { useT } from "../i18n/shared";
import type { TKey } from "../i18n/shared";
import type { ConfiguredProviderSummary, ProviderModelGroup } from "../models-groups";
import { DiscoveryDependencyHint, EmptyProviderHint } from "../pages/models-provider-hints";
import { ProviderFastRow } from "../pages/models-fast-row";
import { PAGE, type discoveryFailureLabel, type ModelRow } from "../pages/models-shared";
import type { useModelAliases } from "../pages/use-model-aliases";
import type { useModelDiscoveryPresets } from "../pages/use-model-discovery-presets";
import type { useModelDisplayNameEdit } from "../pages/use-model-display-name-edit";
import type { useModelsProviderList } from "../pages/use-models-provider-list";
import type { useModelsRowDialogs } from "../pages/use-models-row-dialogs";
import type { useModelsVisibilityControl } from "../pages/use-models-visibility-control";
import { Switch } from "../ui";
import ModelRowItem from "./ModelRowItem";

export interface ProviderBodyView {
  /** Rows after the Free-only narrowing: what every count and bulk action reads. */
  scoped: ModelRow[];
  pricingKnown: boolean;
  freeOnlyOn: boolean;
  freeOnlyActive: boolean;
  /** The current page of rows after search and the enabled-first sort. */
  visible: ModelRow[];
  remaining: number;
  shown: number;
  recentIds: Set<string>;
  discoveryFailure: Parameters<typeof discoveryFailureLabel>[1] | undefined;
  isVisible: (model: ModelRow) => boolean;
}

/** An open provider card: discovery hints, the filter bar, the fast-settings row, and the model rows. */
export default function ModelProviderBody({
  group, view, apiBase, providers, contextCapValue, bulkBlocked, list, aliasApi, presetApi, visibilityApi, dialogs,
  displayNameEdit, load, publishFeedback,
}: {
  group: ProviderModelGroup<ModelRow>;
  view: ProviderBodyView;
  apiBase: string;
  providers: ConfiguredProviderSummary[];
  contextCapValue: number;
  bulkBlocked: boolean;
  list: ReturnType<typeof useModelsProviderList>;
  aliasApi: ReturnType<typeof useModelAliases>;
  presetApi: ReturnType<typeof useModelDiscoveryPresets>;
  visibilityApi: ReturnType<typeof useModelsVisibilityControl>;
  dialogs: ReturnType<typeof useModelsRowDialogs>;
  displayNameEdit: ReturnType<typeof useModelDisplayNameEdit>;
  load: (force?: boolean, signal?: AbortSignal) => Promise<boolean>;
  publishFeedback: (ok: boolean, message: string) => void;
}) {
  const t = useT();
  const { modelDiscovery, saveModelDiscovery } = presetApi;
  const { provider, rows, nativeProviderGroup, liveModels, discovery } = group;
  const { scoped, pricingKnown, freeOnlyOn, freeOnlyActive, visible, remaining, shown, recentIds, discoveryFailure, isVisible } = view;
  return (
        <div className="models-provider-body">
          {nativeProviderGroup && <p className="muted text-label models-provider-hint">{t("models.nativeHint")}</p>}
          {rows.length === 0 && (
            <EmptyProviderHint liveModels={liveModels} discovery={discovery} showFailureBadge={false} />
          )}
          {/* A group WITH rows and a failed fetch got the amber header badge and nothing that
              explains the dependency; #4075 is the reporter having to discover on their own
              that turning discovery off is what makes a manually added model usable. */}
          {rows.length > 0 && discoveryFailure && <DiscoveryDependencyHint />}
          {/* One filter bar over the list: find, narrow to free rows, and how new rows arrive. */}
          {(rows.length > PAGE / 2 || pricingKnown || (!nativeProviderGroup && modelDiscovery)) && <div className="row models-provider-filters">
            {rows.length > PAGE / 2 && (
              <input
                className="input"
                placeholder={t("models.search")}
                value={list.search[provider] ?? ""}
                onChange={e => list.setSearch(prev => ({ ...prev, [provider]: e.target.value }))}
                aria-label={t("models.search")}
              />
            )}
            {pricingKnown && (
              <Switch
                on={freeOnlyOn}
                onClick={() => list.setFreeOnly(prev => ({ ...prev, [provider]: !freeOnlyOn }))}
                label={t("models.freeOnly")}
                showLabel
              />
            )}
            {!nativeProviderGroup && modelDiscovery && (
              <div className="row models-provider-hint">
                <span className="muted text-label">{t("models.newPolicyProvider")}</span>
                <div className="segmented models-segmented" role="radiogroup" aria-label={t("models.newPolicyProvider")}>
                  {(["off", "on", "admit"] as const).map(mode => (
                    <button key={mode} type="button" role="radio"
                      aria-checked={(modelDiscovery.providers[provider] ?? "inherit") === mode}
                      className={`btn btn-sm${(modelDiscovery.providers[provider] ?? "inherit") === mode ? " btn-primary" : " btn-ghost"}`}
                      onClick={() => void saveModelDiscovery(mode, provider)}>
                      {t(`models.newPolicy_${mode}` as TKey)}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>}
          {!nativeProviderGroup && <ProviderFastRow summary={providers.find(p => p.name === provider)} apiBase={apiBase}
            onSaved={(saved, message) => { publishFeedback(saved, message); if (saved) void load(true); }} />}
          {/* Reads `scoped`, not `filtered`: with a search term that matches nothing, the
              honest message is the search one, not "this provider has no free models". */}
          {freeOnlyActive && scoped.length === 0 && rows.length > 0 && (
            <p className="muted text-label" role="status">{t("models.noFreeMatch")}</p>
          )}
          {visible.map(m => (
            <ModelRowItem
              key={m.namespaced}
              model={m}
              provider={provider}
              apiBase={apiBase}
              off={!isVisible(m)}
              isRecent={recentIds.has(m.id)}
              contextCapValue={contextCapValue}
              bulkBlocked={bulkBlocked}
              list={list}
              aliasApi={aliasApi}
              visibilityApi={visibilityApi}
              dialogs={dialogs}
              displayNameEdit={displayNameEdit}
              load={load}
              publishFeedback={publishFeedback}
            />
          ))}
           {remaining > 0 && (
             <button
               type="button"
               onClick={() => list.setLimit(prev => ({ ...prev, [provider]: shown + PAGE }))}
               className="btn btn-ghost btn-sm models-show-more"
             >{t("models.showMore", { n: remaining })}</button>
           )}
         </div>
  );
}
