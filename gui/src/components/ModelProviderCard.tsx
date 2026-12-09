import type { ProviderModelGroup } from "../models-groups";
import { PAGE, filterFreeModelRows, freeOnlyInForce, modelPricingKnown, type ModelRow } from "../pages/models-shared";
import type { useModelAliases } from "../pages/use-model-aliases";
import type { useModelContextCaps } from "../pages/use-model-context-caps";
import type { useModelDiscoveryPresets } from "../pages/use-model-discovery-presets";
import type { useModelDisplayNameEdit } from "../pages/use-model-display-name-edit";
import type { useModelsCatalog } from "../pages/use-models-catalog";
import type { useModelsProviderList } from "../pages/use-models-provider-list";
import type { useModelsRowDialogs } from "../pages/use-models-row-dialogs";
import type { useModelsVisibilityControl } from "../pages/use-models-visibility-control";
import ModelProviderBody from "./ModelProviderBody";
import ModelProviderHead from "./ModelProviderHead";

/** One provider's card: derives its counts and visible page once, then hands them to header and body. */
export default function ModelProviderCard({
  group, apiBase, catalog, list, caps, aliasApi, presetApi, visibilityApi, dialogs, displayNameEdit, load, publishFeedback,
}: {
  group: ProviderModelGroup<ModelRow>;
  apiBase: string;
  catalog: ReturnType<typeof useModelsCatalog>;
  list: ReturnType<typeof useModelsProviderList>;
  caps: ReturnType<typeof useModelContextCaps>;
  aliasApi: ReturnType<typeof useModelAliases>;
  presetApi: ReturnType<typeof useModelDiscoveryPresets>;
  visibilityApi: ReturnType<typeof useModelsVisibilityControl>;
  dialogs: ReturnType<typeof useModelsRowDialogs>;
  displayNameEdit: ReturnType<typeof useModelDisplayNameEdit>;
  load: (force?: boolean, signal?: AbortSignal) => Promise<boolean>;
  publishFeedback: (ok: boolean, message: string) => void;
}) {
  const { providers, disabled, contextCaps, contextCapValues, contextCapValue, busy } = catalog;
  const selectedModelMap = catalog.selectedModels ?? {};
  const { modelVisible, visibility } = visibilityApi;
  const { provider, rows, liveModels, discovery } = group;
  const isCollapsed = list.collapsed.has(provider);
  // Final visibility, not just the disable flag: a model is visible to Codex only when the
  // provider allowlist admits it AND it is not disabled. Reading `disabled` alone made the
  // switches disagree with what the picker actually offers.
  const isVisible = (model: ModelRow) => modelVisible(
    selectedModelMap,
    provider,
    model.id,
    model.native === true,
    disabled.has(model.namespaced),
  );
  const freeOnlyOn = list.freeOnly[provider] === true;
  // The control is offered only where the provider actually published per-token prices.
  // A provider whose rows are all unclassified — Ollama, a static catalog, anything with no
  // pricing in /models — would otherwise get a switch whose only possible effect is to empty
  // the list, which reads as a bug rather than as "this provider does not say".
  const pricingKnown = modelPricingKnown(rows);
  // Free-only narrows BEFORE the header counts, search, the enabled-first sort, and the PAGE
  // slice below. Filtering after the slice would leave free models stranded behind Show more
  // on a 200-row OpenRouter list, which is the exact case the issue reports.
  //
  // `scoped` is the set every count and bulk action reads. Search is deliberately NOT part of
  // it: the search box has always been a transient find-as-you-type that leaves the counts
  // alone, while Free only is a narrowing the user holds on, so a header still reading the
  // whole provider would claim more models than the list under it shows.
  // Gated on `pricingKnown` through `freeOnlyInForce`: the switch below is hidden when the
  // provider stops publishing prices, so a narrowing left on from an earlier render must lapse
  // with it rather than empty the list behind a control that is no longer there.
  const freeOnlyActive = freeOnlyInForce(freeOnlyOn, rows);
  const scoped = filterFreeModelRows(rows, freeOnlyActive);
  const activeCount = scoped.filter(isVisible).length;
  const recentForProvider = presetApi.modelDiscovery?.recentArrivals[provider] ?? [];
  const recentIds = new Set(recentForProvider.map(row => row.id));
  const capOn = contextCaps[provider] !== undefined;
  // Show the value the next enable will actually use, including a remembered selection.
  const capDisplayValue = contextCaps[provider] ?? contextCapValues[provider] ?? contextCapValue;
  const discoveryFailure = liveModels && discovery?.status === "failed" ? discovery : undefined;
  const q = (list.search[provider] ?? "").trim().toLowerCase();
  const filtered = q ? scoped.filter(m => m.id.toLowerCase().includes(q)) : scoped;
  // Display-only: enabled models float to the top of each provider group so they
  // stay findable in long lists. The sort is stable, so the server order is kept
  // inside each partition, and this does not affect the picker order above
  // (visibility toggles still only filter).
  const sorted = filtered.toSorted((a, b) => Number(!isVisible(a)) - Number(!isVisible(b)));
  const shown = list.limit[provider] ?? PAGE;
  const visible = sorted.slice(0, shown);
  const remaining = filtered.length - visible.length;
   // An empty provider has nothing to send: keep both bulk buttons inert so we never PUT an
   // empty target list (the management API rejects it with 400).
   // Bulk follows the same scoped set as the counts it sits beside: with Free only on, an
   // "All on" that enabled the 197 paid rows the header is not counting would be the exact
   // surprise the header fix exists to prevent. Pending stays keyed to the whole provider,
   // because initial discovery is a provider state that no display filter can clear.
   const hasRows = scoped.length > 0;
   const selectionPending = rows.some(model => model.initialSelectionPending);
   const allOn = !hasRows || scoped.every(isVisible);
   const allOff = !hasRows || scoped.every(m => !isVisible(m));
   const bulkToggle = (enable: boolean) => {
     if (!hasRows || selectionPending) return;
     void visibilityApi.applyVisibility(
       "provider",
       provider,
       scoped.map(m => ({ id: m.id, native: m.native === true })),
       enable,
     );
   };
  const bulkBlocked = busy && !visibility.pending;
  const headView = {
    isCollapsed, activeCount, scopedCount: scoped.length, recentCount: recentForProvider.length, capOn,
    capDisplayValue, discoveryFailure, allOn, allOff, selectionPending, bulkToggle,
  };
  const bodyView = {
    scoped, pricingKnown, freeOnlyOn, freeOnlyActive, visible, remaining, shown, recentIds, discoveryFailure, isVisible,
  };
  return (
    <div className="card models-provider-card">
      <ModelProviderHead
        group={group} view={headView} busy={busy} bulkBlocked={bulkBlocked} list={list} caps={caps}
        aliasApi={aliasApi} presetApi={presetApi} dialogs={dialogs}
      />
      {!isCollapsed && (
        <ModelProviderBody
          group={group} view={bodyView} apiBase={apiBase} providers={providers} contextCapValue={contextCapValue}
          bulkBlocked={bulkBlocked} list={list} aliasApi={aliasApi} presetApi={presetApi} visibilityApi={visibilityApi}
          dialogs={dialogs} displayNameEdit={displayNameEdit} load={load} publishFeedback={publishFeedback}
        />
      )}
    </div>
  );
}
