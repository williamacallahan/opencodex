import { useRef, useState } from "react";
import type { ProviderModelGroup } from "../models-groups";
import type { CustomModelSeed } from "./models-custom-model-form";
import type { ModelRow } from "./models-shared";

/** Which per-row dialog is open: custom model form, context window, price override, or settings. */
export function useModelsRowDialogs() {
  const [customModalSeed, setCustomModalSeed] = useState<CustomModelSeed | null>(null);
  /** The provider group as it was when "Context" was pressed; the dialog diffs against it. */
  const [contextDialogGroup, setContextDialogGroup] = useState<ProviderModelGroup<ModelRow> | null>(null);
  const [priceModel, setPriceModel] = useState<ModelRow | null>(null);
  const priceTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [settingsModel, setSettingsModel] = useState<ModelRow | null>(null);

  const openPriceDialog = (model: ModelRow, trigger: HTMLButtonElement) => {
    priceTriggerRef.current = trigger;
    setPriceModel(model);
  };

  const closePriceDialog = () => {
    const trigger = priceTriggerRef.current;
    setPriceModel(null);
    window.setTimeout(() => {
      if (trigger?.isConnected) trigger.focus();
    }, 0);
  };

  return {
    customModalSeed, setCustomModalSeed, contextDialogGroup, setContextDialogGroup,
    priceModel, openPriceDialog, closePriceDialog, settingsModel, setSettingsModel,
  };
}
