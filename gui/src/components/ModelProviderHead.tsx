import { useT } from "../i18n/shared";
import type { ProviderModelGroup } from "../models-groups";
import { IconChevron, IconPencil } from "../icons";
import { providerDisplaySlug } from "../provider-icons";
import { Switch } from "../ui";
import { discoveryFailureLabel, fmtK, type ModelRow } from "../pages/models-shared";
import { customModelAddSeed } from "../pages/models-custom-model-form";
import type { useModelAliases } from "../pages/use-model-aliases";
import type { useModelContextCaps } from "../pages/use-model-context-caps";
import type { useModelDiscoveryPresets } from "../pages/use-model-discovery-presets";
import type { useModelsProviderList } from "../pages/use-models-provider-list";
import type { useModelsRowDialogs } from "../pages/use-models-row-dialogs";
import ModelPresetControl from "./ModelPresetControl";
import ModelProviderCapCluster from "./ModelProviderCapCluster";
import { ProviderMark } from "./v2-models/provider-mark";

export interface ProviderCardView {
  isCollapsed: boolean;
  activeCount: number;
  scopedCount: number;
  recentCount: number;
  capOn: boolean;
  capDisplayValue: number;
  discoveryFailure: Parameters<typeof discoveryFailureLabel>[1] | undefined;
  allOn: boolean;
  allOff: boolean;
  selectionPending: boolean;
  bulkToggle: (enable: boolean) => void;
}

/** A provider card's header: collapse toggle with counts, preset and bulk controls, alias and cap tools. */
export default function ModelProviderHead({ group, view, busy, bulkBlocked, list, caps, aliasApi, presetApi, dialogs }: {
  group: ProviderModelGroup<ModelRow>;
  view: ProviderCardView;
  busy: boolean;
  /** `busy` outside a pending visibility drain: the bulk buttons stay live while one is queued. */
  bulkBlocked: boolean;
  list: ReturnType<typeof useModelsProviderList>;
  caps: ReturnType<typeof useModelContextCaps>;
  aliasApi: ReturnType<typeof useModelAliases>;
  presetApi: ReturnType<typeof useModelDiscoveryPresets>;
  dialogs: ReturnType<typeof useModelsRowDialogs>;
}) {
  const t = useT();
  const { provider, nativeProviderGroup } = group;
  const { aliases, saveProviderAlias, setDefaultAliases } = aliasApi;
  const { isCollapsed, activeCount, scopedCount, recentCount, capOn, capDisplayValue, discoveryFailure, allOn, allOff, selectionPending, bulkToggle } = view;
  const preset = presetApi.presets[provider];
  return (
   <div className={`row group-head models-provider-head${isCollapsed ? "" : " open"}`}>
      <button
        type="button"
        className="row models-provider-toggle"
        onClick={() => list.toggleCollapse(provider)}
        aria-expanded={!isCollapsed}
        style={{ flex: "1 1 auto", border: 0, background: "transparent", padding: 0, color: "inherit", cursor: "pointer", textAlign: "left" }}
      >
      <IconChevron style={{ width: 14, height: 14, color: "var(--muted)", transform: isCollapsed ? "none" : "rotate(90deg)", transition: "transform .12s" }} />
      <ProviderMark name={provider} />
      <span className="text-body font-semibold" style={{ whiteSpace: "nowrap" }}>{providerDisplaySlug(provider)}</span>
      {aliases.providers[provider] && <span className="models-chip models-chip--identifier mono text-caption">{aliases.providers[provider]}</span>}
      {nativeProviderGroup && <span className="models-chip muted mono text-caption">{t("models.nativeGroupLabel")}</span>}
     {discoveryFailure && (
       <span
         className="badge badge-amber"
         role="status"
         title={discoveryFailureLabel(t, discoveryFailure)}
       >
         {t("models.discoveryFailedBadge")}
       </span>
     )}
      <span className="muted mono text-label models-provider-count">{t("models.active", { active: activeCount, total: scopedCount })}</span>
      {recentCount > 0 && <span className="models-chip mono text-caption">{t("models.newCount", { count: recentCount })}</span>}
      {isCollapsed && capOn && <span className="models-chip muted mono text-caption">{t("models.contextCappedValue", { value: fmtK(capDisplayValue) })}</span>}
      </button>
       <div className="row models-provider-actions">
         {preset && <ModelPresetControl provider={provider} preset={preset} busy={busy} presetBusy={presetApi.presetBusy} selectionPending={view.selectionPending} applyPreset={presetApi.applyPreset} />}
         <div className="models-bulk" role="group" aria-label={t("modelsV2.bulkLabel")}>
           <button type="button" className="btn btn-ghost btn-sm text-caption" disabled={bulkBlocked || allOn || selectionPending} onClick={() => bulkToggle(true)}>{t("models.allOn")}</button>
           <button type="button" className="btn btn-ghost btn-sm text-caption" disabled={bulkBlocked || allOff || selectionPending} onClick={() => bulkToggle(false)}>{t("models.allOff")}</button>
         </div>
       </div>
       {/* The rare per-provider settings: a quiet second line, shown while the card is open. */}
       {!isCollapsed && <div className="row models-provider-actions models-provider-tools" role="group" aria-label={t("modelsV2.providerTools")}>
         <button type="button" className="btn btn-ghost btn-sm models-alias-edit" aria-label={t("models.editProviderAlias")} title={t("models.editProviderAlias")} onClick={() => void saveProviderAlias(provider)}><IconPencil style={{ width: 14, height: 14 }} /></button>
        <Switch
          on={aliases.defaults.providers[provider] ?? aliases.defaults.global}
          onClick={() => void setDefaultAliases(!(aliases.defaults.providers[provider] ?? aliases.defaults.global), provider)}
          label={t("models.useDefaultAliases")}
          showLabel
        />
        {
          <button
            type="button"
            className="btn btn-ghost btn-sm text-caption"
            onClick={(e) => {
              e.stopPropagation();
              dialogs.setCustomModalSeed(customModelAddSeed(provider));
            }}
            aria-haspopup="dialog"
          ><span aria-hidden="true">+</span> {t("models.customAdd")}</button>
         }
      <ModelProviderCapCluster group={group} capOn={capOn} capDisplayValue={capDisplayValue} busy={busy} caps={caps} dialogs={dialogs} />
    </div>}
  </div>
  );
}
