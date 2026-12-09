import { useMemo } from "react";
import type { TFn } from "../i18n/shared";
import type { ProviderModelMap } from "../model-visibility";
import { shadowCallModelOptions } from "./dashboard-shared";
import { activeModelOptions, routedModelOptions, type ModelRow, type ShadowCallData } from "./models-shared";
import type { useAutoReviewSettings } from "./use-auto-review-settings";

/** Model pickers for the shadow-call and auto-review controls, limited to rows the picker can offer. */
export function useModelsControlOptions({ models, disabled, selectedModels, t, shadowCall, autoReview }: {
  models: ModelRow[];
  disabled: Set<string>;
  selectedModels: ProviderModelMap | null;
  t: TFn;
  shadowCall: ShadowCallData | null;
  autoReview: ReturnType<typeof useAutoReviewSettings>["data"];
}) {
  const shadowModelOptions = useMemo(
    () => activeModelOptions(models, disabled, selectedModels ?? {}, t),
    [models, disabled, selectedModels, t],
  );
  const shadowCallOptions = useMemo(() => {
    const activeNamespaced = new Set(shadowModelOptions.map(option => option.value));
    return shadowCallModelOptions(
      models.filter(model => activeNamespaced.has(model.namespaced)),
      shadowCall?.model,
      shadowCall?.sourceModels,
    );
  }, [models, shadowCall?.model, shadowCall?.sourceModels, shadowModelOptions]);

  const autoReviewOptions = useMemo(
    () => [{ value: "", label: "—" }, ...routedModelOptions(shadowModelOptions, models, autoReview?.model)],
    [models, shadowModelOptions, autoReview?.model],
  );
  return { shadowCallOptions, autoReviewOptions };
}
