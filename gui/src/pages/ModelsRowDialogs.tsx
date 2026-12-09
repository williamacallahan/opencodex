import ModelDisplayNameDialog from "../components/ModelDisplayNameDialog";
import ModelPriceDialog from "../components/ModelPriceDialog";
import ModelSettingsDialog from "../components/ModelSettingsDialog";
import type { useModelDisplayNameEdit } from "./use-model-display-name-edit";
import type { useModelsRowDialogs } from "./use-models-row-dialogs";

/** The display-name, price-override, and settings dialogs opened from a model row. */
export default function ModelsRowDialogs({ apiBase, displayNameEdit, dialogs, load, publishFeedback }: {
  apiBase: string;
  displayNameEdit: ReturnType<typeof useModelDisplayNameEdit>;
  dialogs: ReturnType<typeof useModelsRowDialogs>;
  load: (force?: boolean, signal?: AbortSignal) => Promise<boolean>;
  publishFeedback: (ok: boolean, message: string) => void;
}) {
  const {
    displayNameModel, displayNameSaving, displayNameRequestError, displayNameRecovery, displayNameCurrentPending,
    setDisplayNameRecovery, closeDisplayNameEdit, saveDisplayName,
  } = displayNameEdit;
  const { priceModel, closePriceDialog, settingsModel, setSettingsModel } = dialogs;
  return (
    <>
  {displayNameModel && (
    <ModelDisplayNameDialog
      model={displayNameModel}
      saving={displayNameSaving}
      requestError={displayNameRequestError}
      currentNamePending={displayNameCurrentPending}
      mutationOutcomeUnknown={displayNameRecovery?.confirmed === false}
      onRetry={displayNameRecovery ? () => void saveDisplayName(displayNameRecovery.value) : undefined}
      onEdit={() => setDisplayNameRecovery(null)}
      onSave={value => void saveDisplayName(value)}
      onReset={() => void saveDisplayName(null)}
      onClose={closeDisplayNameEdit}
    />
  )}
  {priceModel && (
    <ModelPriceDialog
      key={`${apiBase}/${priceModel.namespaced}`}
      model={priceModel}
      apiBase={apiBase}
      onRefresh={signal => load(true, signal)}
      onClose={closePriceDialog}
    />
  )}
  {settingsModel && (
    <ModelSettingsDialog key={`${apiBase}/${settingsModel.namespaced}`} row={settingsModel} apiBase={apiBase}
      onRefresh={signal => load(true, signal)} onFeedback={publishFeedback}
      onClose={() => setSettingsModel(null)} />
  )}
    </>
  );
}
