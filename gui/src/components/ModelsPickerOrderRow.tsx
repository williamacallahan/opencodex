import { useT } from "../i18n/shared";
import type { ModelPickerOrderMode } from "../model-picker-order";
import { InfoHint } from "../pages/models-settings-panel";
import type { ModelRow } from "../pages/models-shared";
import type { useModelPickerOrder } from "../pages/use-model-picker-order";
import { Select } from "../ui";
import ModelCatalogSettingsPanels from "./ModelCatalogSettingsPanels";

/** How the subagent model picker is ordered: the mode, its Apply button, and the custom order editor. */
export default function ModelsPickerOrderRow({ picker, apiBase, active, models, onSaved }: {
  picker: ReturnType<typeof useModelPickerOrder>;
  apiBase: string;
  active: boolean;
  models: ModelRow[];
  onSaved: () => void;
}) {
  const t = useT();
  const { pickerResource, pickerSettings, pickerMode, pickerBusy, setPickerBusy, setPickerDraft, savePickerOrder, acceptPickerOrder } = picker;
  return (
    <>
  <div className="row models-cap-row" aria-busy={pickerBusy || pickerResource.state.refreshing}>
    <span className="muted text-control">{t("models.pickerOrder.label")}</span>
    <Select
      value={pickerMode}
      options={[
        { value: "default", label: t("models.pickerOrder.default") },
        { value: "alphabetical", label: t("models.pickerOrder.alphabetical") },
        { value: "provider", label: t("models.pickerOrder.provider") },
        { value: "most-used", label: t("models.pickerOrder.mostUsed") },
        { value: "custom", label: t("models.pickerOrder.custom") },
      ]}
      onChange={value => setPickerDraft(value as ModelPickerOrderMode)}
      disabled={pickerBusy || !pickerSettings || pickerResource.state.showError}
      label={t("models.pickerOrder.label")}
    />
    <button type="button" className="btn btn-ghost btn-sm" onClick={() => void savePickerOrder(models)}
      disabled={pickerBusy || !pickerSettings || pickerResource.state.showError || pickerMode === "custom"
        || (pickerMode !== "default" && pickerSettings.pickerAvailable.length === 0)}>
      {t(pickerBusy ? "models.pickerOrder.applying" : "models.pickerOrder.apply")}
    </button>
    {pickerResource.state.showError && <>
      <span role="alert">{t("models.pickerOrder.loadFailed")}</span>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => pickerResource.refresh()}>
        {t("models.pickerOrder.retry")}
      </button>
    </>}
    <InfoHint text={t("models.pickerOrder.hint")} />
  </div>
  <ModelCatalogSettingsPanels showOrderEditor={pickerMode === "custom"} apiBase={apiBase} active={active}
    identities={models} onBusyChange={setPickerBusy} onAccepted={data => acceptPickerOrder(data, true)} onSaved={onSaved} />
    </>
  );
}
