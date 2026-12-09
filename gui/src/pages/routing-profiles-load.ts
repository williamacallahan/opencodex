import type { ModelOption, RoutingProfileDto } from "../routing-profile-editor-data";
import {
  parseModels,
  parseProfiles,
  selectedAfterLoad,
  uniqueCatalogSuites,
  type Analytics,
  type ConfigDto,
  type LabCatalogSuiteOption,
} from "./routing-profile-data";

export interface RoutingSnapshot {
  profiles: RoutingProfileDto[];
  selected: RoutingProfileDto | null;
  analytics: Analytics | null;
  providerNames: string[];
  providerDefaults: Record<string, string>;
  models: ModelOption[];
  /** null when the lab catalog could not be read. */
  catalogSuites: LabCatalogSuiteOption[] | null;
}

/** Reads the five management endpoints behind the routing panel; null when `isStale` says a newer load owns the panel. */
export async function loadRoutingSnapshot(
  apiBase: string,
  signal: AbortSignal,
  readCurrentId: () => string | null,
  preferredId: string | undefined,
  isStale: () => boolean,
): Promise<RoutingSnapshot | null> {
  const [profilesRes, analyticsRes, configRes, modelsRes, catalogRes] = await Promise.all([
    fetch(`${apiBase}/api/routing-profiles`, { signal }),
    fetch(`${apiBase}/api/routing-analytics`, { signal }),
    fetch(`${apiBase}/api/config`, { signal }),
    fetch(`${apiBase}/api/models`, { signal }),
    fetch(`${apiBase}/api/lab/catalog`, { signal }),
  ]);
  if (!profilesRes.ok) throw new Error(`load-${profilesRes.status}`);
  const [profilesJson, analyticsJson, configJson, modelsJson, catalogJson] = await Promise.all([
    profilesRes.json() as Promise<unknown>,
    analyticsRes.ok ? analyticsRes.json() as Promise<Analytics> : Promise.resolve(null),
    configRes.ok ? configRes.json() as Promise<ConfigDto> : Promise.resolve({} as ConfigDto),
    modelsRes.ok ? modelsRes.json() as Promise<unknown> : Promise.resolve([]),
    catalogRes.ok
      ? (catalogRes.json() as Promise<{ scenarios?: unknown[] }>).catch(() => null)
      : Promise.resolve(null),
  ]);
  if (isStale()) return null;

  const profiles = parseProfiles(profilesJson);
  const configuredProviders = configJson.providers ?? {};
  const providerNames: string[] = [];
  const defaultEntries: Array<[string, string]> = [];
  for (const [name, provider] of Object.entries(configuredProviders)) {
    if (provider.disabled === true) continue;
    providerNames.push(name);
    if (typeof provider.defaultModel === "string") defaultEntries.push([name, provider.defaultModel.trim()]);
  }
  providerNames.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    profiles,
    selected: selectedAfterLoad(profiles, readCurrentId(), preferredId),
    analytics: analyticsJson,
    providerNames,
    providerDefaults: Object.fromEntries(defaultEntries),
    models: parseModels(modelsJson),
    catalogSuites: catalogJson && Array.isArray(catalogJson.scenarios)
      ? uniqueCatalogSuites(catalogJson.scenarios)
      : null,
  };
}
