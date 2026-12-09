import { useEffect, useRef, useState } from "react";
import type { ProviderModelGroup } from "../models-groups";
import { readCollapsedProviders, writeCollapsedProviders, type ModelRow } from "./models-shared";

/** Per-provider card view state: search, Free-only, paging, collapse, and the hover tooltip. */
export function useModelsProviderList(groups: ProviderModelGroup<ModelRow>[]) {
  const [search, setSearch] = useState<Record<string, string>>({});
  // Per-provider Free-only narrowing (#3666). Session UX, not persisted config: it answers
  // "what can I run for nothing right now", which is a question about this sitting, and the
  // provider list it applies to changes underneath a stored value.
  const [freeOnly, setFreeOnly] = useState<Record<string, boolean>>({});
  const [limit, setLimit] = useState<Record<string, number>>({});
  const initialCollapsed = readCollapsedProviders();
  const [collapsed, setCollapsed] = useState<Set<string>>(() => initialCollapsed ?? new Set());
  const [startedWithoutPreference] = useState(initialCollapsed === null);
  const [needsDefaultCollapse, setNeedsDefaultCollapse] = useState(initialCollapsed === null);
  const [hoveredModel, setHoveredModel] = useState<{ namespaced: string; rect: DOMRect } | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
  }, []);

  // One-shot default collapse, applied while rendering so CACHED groups are collapsed on the
  // very first paint, even when revalidation is slow or fails; moving it into the load()
  // success path would render cached providers expanded and leave them expanded whenever the
  // refresh errors. The storage write follows in an effect because rendering must stay pure.
  if (needsDefaultCollapse && groups.length > 0) {
    setNeedsDefaultCollapse(false);
    setCollapsed(new Set(groups.map(group => group.provider)));
  }
  useEffect(() => {
    if (startedWithoutPreference && !needsDefaultCollapse) writeCollapsedProviders(collapsed);
  }, [startedWithoutPreference, needsDefaultCollapse, collapsed]);

  const toggleCollapse = (p: string) => {
    setCollapsed(prev => {
      const n = new Set(prev);
      if (n.has(p)) n.delete(p); else n.add(p);
      writeCollapsedProviders(n);
      return n;
    });
  };
  const setAllCollapsed = (collapse: boolean) => {
    setCollapsed(() => {
      const n = collapse ? new Set(groups.map(group => group.provider)) : new Set<string>();
      writeCollapsedProviders(n);
      return n;
    });
  };

  const onRowEnter = (namespaced: string, el: HTMLElement) => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      setHoveredModel({ namespaced, rect: el.getBoundingClientRect() });
    }, 300);
  };

  const onRowFocus = (namespaced: string, el: HTMLElement) => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    setHoveredModel({ namespaced, rect: el.getBoundingClientRect() });
  };

  const onRowLeave = () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => setHoveredModel(null), 120);
  };

  const keepRowTipOpen = () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
  };

  return {
    search, setSearch, freeOnly, setFreeOnly, limit, setLimit, collapsed, toggleCollapse, setAllCollapsed,
    hoveredModel, setHoveredModel, onRowEnter, onRowFocus, onRowLeave, keepRowTipOpen,
  };
}
