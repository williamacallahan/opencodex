import { websocketsEnabled } from "../config";
import { omitDisabledNativeCatalogEntries } from "../codex/catalog/native-omission";
import type { OcxConfig } from "../types";
import { isCodexControlPlaneModel } from "../codex/control-plane-models";
import { buildCatalogEntries } from "../codex/catalog/build-entries";
import { loadCatalogTemplate } from "../codex/catalog/bundled";
import { applyNativeVisibility, nativeContextLimits } from "../codex/catalog/metadata";
import { readCatalog, readCodexCatalogPath, type CatalogModel } from "../codex/catalog/parsing";
import { readNativeBaseline, retainedNativeSourcePriorities } from "../codex/catalog/native-priority";

interface CodexModelListInput {
  config: OcxConfig;
  nativeSlugs: string[];
  availableAccountNativeSlugs: string[];
  accountNativeSlugs: string[];
  accountNativeSlugsBySelector: ReadonlyMap<string, readonly string[]>;
  goOrdered: CatalogModel[];
  exactComboSlugs: ReadonlySet<string>;
  accountSelectors: string[];
  suppressedBareNativeSlugs: ReadonlySet<string>;
  disabledModels: ReadonlySet<string>;
  /** The admitted key's reach; absent for an unscoped admission, which lists everything. */
  listing?: { native(slug: string): boolean; routed(model: CatalogModel): boolean };
}

/** Read-only Codex-shaped discovery; publication and backup creation belong to sync. */
export function buildCodexModelList({
  config, nativeSlugs, availableAccountNativeSlugs, accountNativeSlugs,
  accountNativeSlugsBySelector, goOrdered, exactComboSlugs, accountSelectors,
  suppressedBareNativeSlugs, disabledModels, listing,
}: CodexModelListInput) {
  const onlyListed = (slugs: string[]): string[] => listing ? slugs.filter(listing.native) : slugs;
  const catalogPath = readCodexCatalogPath();
  const nativeSource = {
    baseline: readNativeBaseline(catalogPath),
    retainedBySlug: retainedNativeSourcePriorities(readCatalog(catalogPath, { shared: true })?.models ?? []),
  };
  const maMode = config.multiAgentMode === "v1" || config.multiAgentMode === "v2" ? config.multiAgentMode : "default";
  // Account rows include hidden supported ids so newly re-enabled natives reappear before sync.
  const catalogNativeSlugs = accountSelectors.length > 0
    ? [...new Set([...onlyListed(availableAccountNativeSlugs), ...onlyListed(accountNativeSlugs)])]
    : onlyListed(nativeSlugs);
  // The hidden reviewer row is a native OpenAI destination of its own: a scoped key gets it only when it may reach it.
  const entries = buildCatalogEntries(
    loadCatalogTemplate(), catalogNativeSlugs, goOrdered, config.subagentModels,
    websocketsEnabled(config), maMode, exactComboSlugs, accountSelectors,
    suppressedBareNativeSlugs, new Set(), nativeContextLimits(config), onlyListed(accountNativeSlugs),
    listing ? new Map([...accountNativeSlugsBySelector].map(([selector, slugs]) => [selector, slugs.filter(listing.native)] as const))
      : accountNativeSlugsBySelector,
    config.keepNativeChatGptOnV1 === true, config.modelPickerOrder, nativeSource, listing?.routed,
  ).filter(entry => !listing || !isCodexControlPlaneModel(entry.slug) || listing.native(String(entry.slug)));
  return { models: omitDisabledNativeCatalogEntries(applyNativeVisibility(entries, disabledModels, accountSelectors.length > 0, new Set(accountNativeSlugs)), config) };
}
