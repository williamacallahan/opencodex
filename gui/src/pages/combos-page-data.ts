import { type ComboItem, parseComboList } from "../combo-workspace-data";
import { hideRedundantChatGptForwardProviders } from "../provider-workspace/catalog";

export type ProviderOption = {
  name: string;
  disabled?: boolean;
  autoRollover?: boolean;
  hiddenFromPicker?: boolean;
  authMode?: string;
  adapter?: string;
  baseUrl?: string;
  defaultModel?: string;
  models?: string[];
};
export type ModelOption = {
  provider: string;
  id: string;
  namespaced?: string;
  reasoningEfforts?: string[];
  inputModalities?: string[];
  inputModalitiesDeclared?: string[];
  visionSidecarConsumer?: boolean;
};
export type ProviderDto = {
  adapter: string;
  baseUrl: string;
  disabled?: boolean;
  autoRollover?: boolean;
  defaultModel?: string;
  models?: string[];
  authMode?: string;
};
export type ConfigDto = { providers?: Record<string, ProviderDto> };
export type CachedCombosPage = {
  combos: ComboItem[];
  providers: ProviderOption[];
  models: ModelOption[];
  capabilityModels?: ModelOption[];
  cataloguedComboIds: string[];
};

export function responseError(data: unknown): string | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const error = (data as { error?: unknown }).error;
  return typeof error === "string" && error.trim() ? error : undefined;
}

export function responseSucceeded(data: unknown): boolean {
  return !!data && typeof data === "object" && !Array.isArray(data)
    && (data as { success?: unknown }).success === true;
}

/** Builds the combo workspace payload from the three raw responses it loads together. */
export function buildCombosPage(combosJson: unknown, configJson: ConfigDto, modelsRaw: unknown): CachedCombosPage {
  // /api/models returns a bare array (not { models: [...] }).
  const modelRows = Array.isArray(modelsRaw)
    ? modelsRaw
    : Array.isArray((modelsRaw as { models?: unknown })?.models)
      ? (modelsRaw as { models: unknown[] }).models
      : [];

  const combos = parseComboList(combosJson);
  const allProviders = configJson.providers ?? {};
  // Collapse canonical forward aliases only in the new-member picker. Validation keeps
  // every configured provider id, including legacy chatgpt members already in a combo.
  const visibleProviders = hideRedundantChatGptForwardProviders(allProviders);
  const providers = Object.entries(allProviders).map(([name, p]) => ({
    name,
    disabled: !!p.disabled,
    ...(p.autoRollover === false ? { autoRollover: false } : {}),
    hiddenFromPicker: p.adapter === "jev-decision" || !Object.hasOwn(visibleProviders, name),
    authMode: p.authMode,
    adapter: p.adapter,
    baseUrl: p.baseUrl,
    ...(typeof p.defaultModel === "string" ? { defaultModel: p.defaultModel } : {}),
    ...(Array.isArray(p.models) ? { models: p.models.filter((model): model is string => typeof model === "string") } : {}),
  }));

  const models: ModelOption[] = [];
  const capabilityModels: ModelOption[] = [];
  const catalogued = new Set<string>();
  const parseModalities = (raw: unknown): string[] | undefined =>
    Array.isArray(raw)
      ? raw.flatMap((modality) => {
        const trimmed = typeof modality === "string" ? modality.trim() : "";
        return trimmed ? [trimmed] : [];
      })
      : undefined;
  for (const row of modelRows) {
    if (!row || typeof row !== "object") continue;
    const model = row as {
      provider?: unknown;
      id?: unknown;
      namespaced?: unknown;
      disabled?: unknown;
      reasoningEfforts?: unknown;
      inputModalities?: unknown;
      inputModalitiesDeclared?: unknown;
      visionSidecarConsumer?: unknown;
    };
    if (typeof model.provider !== "string" || typeof model.id !== "string") continue;
    const provider = model.provider.trim();
    const id = model.id.trim();
    if (!provider || !id) continue;
    if (provider === "combo") {
      catalogued.add(id);
      continue; // combos cannot nest other combos as targets
    }
    const reasoningEfforts = Array.isArray(model.reasoningEfforts)
      ? model.reasoningEfforts.filter((effort): effort is string => typeof effort === "string")
      : undefined;
    const inputModalities = parseModalities(model.inputModalities);
    const inputModalitiesDeclared = parseModalities(model.inputModalitiesDeclared);
    const option: ModelOption = {
      provider,
      id,
      namespaced: typeof model.namespaced === "string" ? model.namespaced : undefined,
      ...(reasoningEfforts ? { reasoningEfforts } : {}),
      ...(inputModalities && inputModalities.length > 0 ? { inputModalities } : {}),
      ...(inputModalitiesDeclared && inputModalitiesDeclared.length > 0 ? { inputModalitiesDeclared } : {}),
      visionSidecarConsumer: model.visionSidecarConsumer === true,
    };
    capabilityModels.push(option);
    models.push(option); // Catalog visibility does not restrict internal Combo selection.
  }

  // Add a default placeholder only when the catalog has no row, including disabled rows.
  for (const [name, provider] of Object.entries(allProviders)) {
    const defaultModel = typeof provider.defaultModel === "string" ? provider.defaultModel.trim() : "";
    if (!defaultModel || provider.disabled) continue;
    if (!capabilityModels.some(model => model.provider === name && model.id === defaultModel)) {
      models.push({ provider: name, id: defaultModel, namespaced: `${name}/${defaultModel}` });
    }
  }

  return { combos, providers, models, capabilityModels, cataloguedComboIds: [...catalogued] } satisfies CachedCombosPage;
}
