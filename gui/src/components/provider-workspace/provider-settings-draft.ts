import type { ProviderSettingsDraft, ProviderSettingsPacingRule } from "../../provider-workspace/target-drafts";

export type PatchProviderDraft = (patch: Partial<ProviderSettingsDraft>) => void;

export type ProviderDraftAction =
  | { type: "patch"; patch: Partial<ProviderSettingsDraft> }
  | { type: "replace"; draft: ProviderSettingsDraft }
  /** Adds or replaces one per-model pacing override; `null` removes it. */
  | { type: "pacingModel"; model: string; rule: ProviderSettingsPacingRule | null };

/** Copies the nested pacing records so a stored draft is never edited through the form. */
export function cloneProviderSettingsDraft(draft: ProviderSettingsDraft): ProviderSettingsDraft {
  return {
    ...draft,
    keyPacing: { ...draft.keyPacing, ...(draft.keyPacing.keys ? { keys: { ...draft.keyPacing.keys } } : {}) },
    pacingModels: Object.fromEntries(Object.entries(draft.pacingModels).map(([model, rule]) => [model, { ...rule }])),
  };
}

export function providerDraftReducer(current: ProviderSettingsDraft, action: ProviderDraftAction): ProviderSettingsDraft {
  switch (action.type) {
    case "patch":
      return { ...current, ...action.patch };
    case "replace":
      return cloneProviderSettingsDraft(action.draft);
    case "pacingModel": {
      if (action.rule === null) {
        return { ...current, pacingModels: Object.fromEntries(Object.entries(current.pacingModels).filter(([id]) => id !== action.model)) };
      }
      return { ...current, pacingModels: { ...current.pacingModels, [action.model]: action.rule } };
    }
  }
}
