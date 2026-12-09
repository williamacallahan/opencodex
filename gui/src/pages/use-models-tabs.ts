import { useCallback, useEffect, useState } from "react";
import { useModelsSecondaryPages } from "./use-models-secondary-pages";
import { readModelsTab, selectModelsTab, type ModelsTab } from "./models-tab";

export function useModelsTabs(apiBase: string) {
  /*
   * Tab state. The hash is the source of truth, so refresh, bookmark, and
   * Back/Forward keep the choice — same contract as `#logs` / `#logs/debug`.
   *
   * Panels mount lazily and then STAY mounted, hidden, so a half-typed combo draft
   * survives a tab hop. The mounted set accumulates in the handler rather than an
   * effect: an effect would cost a second render pass on every switch for a value both
   * callers already know.
   */
  const [tab, setTab] = useState<ModelsTab>(readModelsTab);
  const [mounted, setMounted] = useState<ReadonlySet<ModelsTab>>(() => new Set([readModelsTab()]));

  const activateTab = useCallback((next: ModelsTab) => {
    setTab(next);
    setMounted(current => (current.has(next) ? current : new Set([...current, next])));
  }, []);

  useEffect(() => {
    const syncFromHash = () => activateTab(readModelsTab());
    window.addEventListener("hashchange", syncFromHash);
    window.addEventListener("popstate", syncFromHash);
    return () => {
      window.removeEventListener("hashchange", syncFromHash);
      window.removeEventListener("popstate", syncFromHash);
    };
  }, [activateTab]);

  const selectTab = useCallback((next: ModelsTab) => {
    // Deliberate navigation: push a history entry so Back/Forward restore the tab.
    selectModelsTab(next);
    activateTab(next);
  }, [activateTab]);

  const catalogActive = tab === "catalog";

  // Combos and Compatibility data are lifted here so their badges derive from it.
  const secondary = useModelsSecondaryPages(apiBase, tab, mounted);
  /** The routing panel still reports its count up from its own load path. */
  const [routingCount, setRoutingCount] = useState<number | null>(null);
  return {
    tab, mounted, selectTab, catalogActive, routingCount, setRoutingCount,
    combos: secondary.combos, matrix: secondary.matrix,
    comboCount: secondary.comboCount, compatibilityCount: secondary.compatibilityCount,
  };
}
