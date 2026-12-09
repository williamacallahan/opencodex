import type { ModelRow } from "./models-shared";

/** What a custom-model dialog opens with: a blank form for a provider, or a stored custom row. */
export interface CustomModelSeed {
  mode: "add" | "edit";
  provider: string;
  customId: string;
  modelId: string;
  displayName: string;
  contextWindow: string;
  modalities: string[];
  reasoning: boolean;
  reasoningEfforts: string[];
  /**
   * Whether the ladder has been seeded at least once. `[]` is a MEANINGFUL explicit
   * no-reasoning override, so initialization is tracked separately from the array contents:
   * once seeded (an edit's stored ladder — including an explicit empty one — or a new form's
   * first enable), re-enabling the override preserves the current array even when empty.
   */
  reasoningInitialized: boolean;
}

export function customModelAddSeed(provider: string): CustomModelSeed {
  return {
    mode: "add", provider, customId: "", modelId: "", displayName: "", contextWindow: "",
    modalities: ["text"], reasoning: false, reasoningEfforts: [], reasoningInitialized: false,
  };
}

export function customModelEditSeed(row: ModelRow & { customId: string }): CustomModelSeed {
  return {
    mode: "edit",
    provider: row.provider,
    customId: row.customId,
    modelId: row.id,
    displayName: row.displayName ?? "",
    contextWindow: row.contextWindow ? String(row.contextWindow) : "",
    modalities: row.inputModalities ?? ["text"],
    // Only a STORED ladder counts as "configured": an inherited one
    // would show a phantom override that saves "inherit" over the
    // provider row's current metadata.
    reasoning: Array.isArray(row.reasoningEfforts),
    reasoningEfforts: row.reasoningEfforts ?? [],
    // A stored ladder — even an explicit empty one — is a real
    // configuration: re-enabling must preserve it, not reseed.
    reasoningInitialized: Array.isArray(row.reasoningEfforts),
  };
}

export interface CustomFormState {
  modelId: string;
  displayName: string;
  contextWindow: string;
  showCustomContext: boolean;
  modalities: string[];
  reasoning: boolean;
  reasoningEfforts: string[];
  saving: boolean;
  error: string;
}

export type CustomFormAction =
  | { type: "patch"; patch: Partial<CustomFormState> }
  | { type: "toggle-modality"; modality: string; on: boolean }
  | { type: "toggle-effort"; effort: string; on: boolean };

export function initialCustomFormState(seed: CustomModelSeed): CustomFormState {
  return {
    modelId: seed.modelId,
    displayName: seed.displayName,
    contextWindow: seed.contextWindow,
    showCustomContext: false,
    modalities: seed.modalities,
    reasoning: seed.reasoning,
    reasoningEfforts: seed.reasoningEfforts,
    saving: false,
    error: "",
  };
}

export function customFormReducer(state: CustomFormState, action: CustomFormAction): CustomFormState {
  switch (action.type) {
    case "patch":
      return { ...state, ...action.patch };
    case "toggle-modality":
      return {
        ...state,
        modalities: action.on ? [...state.modalities, action.modality] : state.modalities.filter(m => m !== action.modality),
      };
    case "toggle-effort":
      return {
        ...state,
        reasoningEfforts: action.on ? [...state.reasoningEfforts, action.effort] : state.reasoningEfforts.filter(level => level !== action.effort),
      };
  }
}
