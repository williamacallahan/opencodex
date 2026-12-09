import { useCallback, useEffect, useState } from "react";
import { readModelsTab, selectModelsTab, type ModelsTab } from "./models-tab";

export function useModelsTabs() {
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

  /** Counts reported up by the panels that own the underlying lists. */
  const [comboCount, setComboCount] = useState<number | null>(null);
  const [routingCount, setRoutingCount] = useState<number | null>(null);
  const [compatibilityCount, setCompatibilityCount] = useState<number | null>(null);
  return {
    tab, mounted, selectTab, catalogActive,
    comboCount, setComboCount, routingCount, setRoutingCount, compatibilityCount, setCompatibilityCount,
  };
}
