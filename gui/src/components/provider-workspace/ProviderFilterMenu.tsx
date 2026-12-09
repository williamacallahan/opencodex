import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n/shared";
import { IconFilter } from "../../icons";
import type { ProviderSortMode } from "../../provider-workspace/catalog";
import type { PricingFilter, StatusFilter, TypeFilter } from "./types";

const SORT_DEFS: { id: ProviderSortMode; labelKey: "pws.sort.az" | "pws.sort.za" | "pws.sort.freePaid" | "pws.sort.paidFree" | "pws.sort.accountsFirst" }[] = [
  { id: "az", labelKey: "pws.sort.az" },
  { id: "za", labelKey: "pws.sort.za" },
  { id: "free-paid", labelKey: "pws.sort.freePaid" },
  { id: "paid-free", labelKey: "pws.sort.paidFree" },
  { id: "accounts-first", labelKey: "pws.sort.accountsFirst" },
];

/** Filter button and popover (status, pricing, type, sort) of the provider rail. */
export default function ProviderFilterMenu({
  statusFilter, pricingFilter, typeFilter, sortMode, statusFilterOptions, freeCount, paidCount, typeCounts,
  filterActive, onStatusFilterChange, onPricingFilterChange, onTypeFilterChange, onSortModeChange, onReset,
}: {
  statusFilter: StatusFilter;
  pricingFilter: PricingFilter;
  typeFilter: TypeFilter;
  sortMode: ProviderSortMode;
  statusFilterOptions: Array<{ key: keyof StatusFilter; label: string; count: number }>;
  freeCount: number;
  paidCount: number;
  typeCounts: Record<keyof TypeFilter, number>;
  filterActive: boolean;
  onStatusFilterChange: (update: (previous: StatusFilter) => StatusFilter) => void;
  onPricingFilterChange: (update: (previous: PricingFilter) => PricingFilter) => void;
  onTypeFilterChange: (update: (previous: TypeFilter) => TypeFilter) => void;
  onSortModeChange: (mode: ProviderSortMode) => void;
  onReset: () => void;
}) {
  const t = useT();
  const [filterOpen, setFilterOpen] = useState(false);
  const filterWrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!filterOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (filterWrapRef.current && !filterWrapRef.current.contains(e.target as Node)) setFilterOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setFilterOpen(false); };
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [filterOpen]);

  return (
    <div className="pws-filter-wrap" ref={filterWrapRef}>
      <button
        type="button"
        className={`pws-filter-btn${filterActive || filterOpen ? " pws-filter-btn--active" : ""}`}
        onClick={() => setFilterOpen(open => !open)}
        aria-label={t("pws.filterAria")}
        aria-expanded={filterOpen}
        aria-controls="pws-provider-filters"
      >
        <IconFilter width={18} height={18} aria-hidden="true" />
        {filterActive && <span className="pws-filter-dot" aria-hidden="true" />}
      </button>
      {filterOpen && (
        <div id="pws-provider-filters" className="pws-filter-menu" role="group" aria-label={t("pws.providerFiltersAria")}>
          <div className="pws-filter-title">{t("pws.filters")}</div>
          <div className="pws-filter-head">{t("pws.filterStatus")}</div>
          {statusFilterOptions.map(({ key, label, count }) => (
            <label key={key} className="pws-filter-option">
              <input
                type="checkbox"
                checked={statusFilter[key]}
                onChange={() => onStatusFilterChange(prev => ({ ...prev, [key]: !prev[key] }))}
              />
              <span className="pws-filter-label">{label}</span>
              <span className="pws-filter-count">{count}</span>
            </label>
          ))}
          <div className="pws-filter-head">{t("pws.pricing")}</div>
          <label className="pws-filter-option">
            <input type="checkbox" checked={pricingFilter.free} onChange={() => onPricingFilterChange(prev => ({ ...prev, free: !prev.free }))} />
            <span className="pws-filter-label">{t("modal.badge.free")}</span>
            <span className="pws-filter-count">{freeCount}</span>
          </label>
          <label className="pws-filter-option">
            <input type="checkbox" checked={pricingFilter.paid} onChange={() => onPricingFilterChange(prev => ({ ...prev, paid: !prev.paid }))} />
            <span className="pws-filter-label">{t("pws.paid")}</span>
            <span className="pws-filter-count">{paidCount}</span>
          </label>
          <div className="pws-filter-head">{t("pws.filterType")}</div>
          {([
            { key: "cloud" as const, label: t("pws.type.cloud"), count: typeCounts.cloud },
            { key: "local" as const, label: t("pws.type.local"), count: typeCounts.local },
            { key: "selfHosted" as const, label: t("pws.type.selfHosted"), count: typeCounts.selfHosted },
            { key: "login" as const, label: t("pws.type.login"), count: typeCounts.login },
          ]).map(({ key, label, count }) => (
            <label key={key} className="pws-filter-option">
              <input
                type="checkbox"
                checked={typeFilter[key]}
                onChange={() => onTypeFilterChange(prev => ({ ...prev, [key]: !prev[key] }))}
              />
              <span className="pws-filter-label">{label}</span>
              <span className="pws-filter-count">{count}</span>
            </label>
          ))}
          <div className="pws-filter-head">{t("pws.sort")}</div>
          <div className="pws-sort-grid" role="group" aria-label={t("pws.sortProvidersAria")}>
            {SORT_DEFS.map(opt => (
              <button
                key={opt.id}
                type="button"
                className={`pws-sort-btn${sortMode === opt.id ? " pws-sort-btn--active" : ""}`}
                onClick={() => onSortModeChange(opt.id)}
                aria-pressed={sortMode === opt.id}
              >
                {t(opt.labelKey)}
              </button>
            ))}
          </div>
          <div className="pws-filter-footer">
            <button type="button" className="link-btn" onClick={onReset} disabled={!filterActive}>
              {t("pws.resetAll")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
