/**
 * ProviderWorkspaceShell — the workspace chrome (WP080b): search, filter
 * popover (status/pricing/type/sort), grouped rail with keyboard navigation,
 * empty state, and a render-prop `detail` slot. Detail/Overview panel bodies
 * arrive in WP090/091; until then the slot renders a real placeholder message.
 */
import { useMemo, useState, type ReactNode } from "react";
import { UsageIncompleteNotice } from "../usage-incomplete-notice";
import { useT } from "../../i18n/shared";
import { IconSearch } from "../../icons";
import {
  applyActiveAccountReauth,
  buildProviderWorkspace,
  hideRedundantChatGptForwardProviders,
  isFreeProvider,
  sortWorkspaceItems,
  type ProviderSortMode,
  type WorkspaceItem,
  type WorkspaceProvider,
  type WorkspaceSections,
} from "../../provider-workspace/catalog";
import { providerKind } from "../../provider-workspace/kind";
import { type ProviderQuotaReportView } from "../../provider-workspace/report";
import { formatProviderDisplayName } from "../../provider-icons";
import type { PricingFilter, ProviderModelUsageRow, StatusFilter, TypeFilter } from "./types";
import ProviderOverviewDashboard from "./ProviderOverviewDashboard";
import ProviderJsonEditor, { type JsonEditorState } from "./ProviderJsonEditor";
import ProviderFilterMenu from "./ProviderFilterMenu";
import ProviderRailList from "./ProviderRailList";
import WorkspaceEmptyState from "./WorkspaceEmptyState";
import { useProviderWorkspaceModels } from "./useProviderWorkspaceModels";
import { useProviderWorkspaceReadings } from "./useProviderWorkspaceReadings";
import { providerDraftTargetLabel } from "../../provider-workspace/target-drafts";

import type { ModelRow } from "../../pages/models-shared";

export type AddProviderIntent = { tier?: "accounts" | "free" | "paid"; custom?: boolean };

/** Detail-slot data plumbed per selected provider (props-down; no shared hook). */
export interface DetailSlotData {
  usageTotals?: import("./types").ProviderUsageTotals;
  modelUsage?: ProviderModelUsageRow[];
  quotaReport?: ProviderQuotaReportView;
  availableModels: string[];
  /** Did the last successful discovery return rows? Server-reported, never inferred. */
  hasLiveModels: boolean;
  selectedModels: string[];
  modelRows: ModelRow[] | null;
  modelRevision: string;
  modelRowsReady: boolean;
  modelsLoading: boolean;
  modelsLoadFailed: boolean;
  onRetryModels?: () => void;
}

export default function ProviderWorkspaceShell({
  providers,
  apiBase,
  targetKey,
  targetLabel,
  defaultProvider,
  selectedName,
  onSelect,
  onRemoveProvider,
  onAddProvider,
  onEditConfig,
  jsonEditor,
  jsonSaving = false,
  modelsRefreshToken = 0,
  fetchDiscovery = false,
  onModelsSettled,
  activeAccountNeedsReauth,
  /** Stable key of active OAuth account ids — refetch overview quotas after account switch. */
  quotaRefreshEpoch = 0,
  quotaForceRefresh = false,
  onQuotaRefreshSettled,
  onRefreshAllQuotas,
  detail,
}: {
  providers: Record<string, WorkspaceProvider>;
  apiBase: string;
  /** Logical target identity for target-scoped usage caches. */
  targetKey?: string;
  /** Nonsecret logical target label for draft/save-target copy. */
  targetLabel?: string;
  defaultProvider: string;
  selectedName: string | null;
  onSelect: (name: string | null) => void;
  /** WP4: mouse accelerator for deleting a provider straight from the rail. */
  onRemoveProvider?: (name: string) => void;
  onAddProvider: (intent?: AddProviderIntent) => void;
  onEditConfig?: () => void;
  jsonEditor?: JsonEditorState;
  jsonSaving?: boolean;
  /** Bump after login/config changes so /api/selected-models is refetched. */
  modelsRefreshToken?: number;
  /** Join per-provider `/api/providers` discovery status into the revision-bound model snapshot. */
  fetchDiscovery?: boolean;
  /** Registration feedback re-reads config only after this discovery actually settles. */
  onModelsSettled?: (ok: boolean) => void;
  activeAccountNeedsReauth?: Record<string, boolean>;
  /**
   * Monotonic quota revision. It moves only when something actually invalidates the quota
   * view — an account switch, a login or logout, a key change, a config save — so account
   * data arriving on a cold load no longer re-triggers the read once per provider.
   */
  quotaRefreshEpoch?: number;
  /**
   * Called when a FORCED quota read settles, with whether it succeeded.
   *
   * The shell owns the only `/api/provider-quotas` read in this workspace, forced
   * `?refresh=1` included — the header QuotaSummaryBar keeps a separate passive 60s read
   * that never forces one — so the shell owns the only truthful completion signal for a
   * forced refresh. An operator-facing refresh button that resolved on its own would report
   * success before the response landed: `fetchProviderQuotas(true)` is a synchronous state
   * bump, not a request.
   */
  onQuotaRefreshSettled?: (ok: boolean, epoch: number) => void;
  /** True when the bump came from a mutation that needs the server to bypass its TTL. */
  quotaForceRefresh?: boolean;
  /**
   * Force a fresh read of every provider's quota from the aggregate overview.
   * Omitted when the page cannot drive one, which is what hides the control.
   */
  onRefreshAllQuotas?: () => Promise<boolean>;
  /** Detail body for the selected provider (WP090); a placeholder renders when absent. */
  detail?: (item: WorkspaceItem, data: DetailSlotData) => ReactNode;
}) {
  const t = useT();
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>({ ready: true, needsSetup: true, unverified: true, disabled: true });
  const [pricingFilter, setPricingFilter] = useState<PricingFilter>({ free: true, paid: true });
  const [typeFilter, setTypeFilter] = useState<TypeFilter>({ cloud: true, local: true, selfHosted: true, login: true });
  const [sortMode, setSortMode] = useState<ProviderSortMode>("az");
  const [railFocusName, setRailFocusName] = useState<string | null>(null);
  const cacheTarget = targetKey ?? apiBase;
  const {
    modelSnapshot, modelsLoading, modelsLoadFailed, modelRevision, modelRowsReady, modelCounts, retryModels,
  } = useProviderWorkspaceModels({ apiBase, cacheTarget, modelsRefreshToken, fetchDiscovery, onModelsSettled });
  const { usageMetadata, usageTotals, usageModels, quotaReports, usageLoading, quotasLoading } = useProviderWorkspaceReadings({
    apiBase, targetKey, cacheTarget, quotaRefreshEpoch, quotaForceRefresh, onQuotaRefreshSettled,
  });

  const sections = useMemo(() => {
    const base = buildProviderWorkspace(hideRedundantChatGptForwardProviders(providers));
    return applyActiveAccountReauth(base, activeAccountNeedsReauth ?? {});
  }, [providers, activeAccountNeedsReauth]);

  const allItems = useMemo(
    () => [...sections.ready, ...sections.needsSetup, ...sections.unverified, ...sections.disabled],
    [sections],
  );
  const freeCount = useMemo(() => allItems.filter(isFreeProvider).length, [allItems]);
  const paidCount = allItems.length - freeCount;
  const typeCounts = useMemo(() => {
    const counts = { cloud: 0, local: 0, selfHosted: 0, login: 0 };
    for (const item of allItems) counts[providerKind(item)] += 1;
    return counts;
  }, [allItems]);

  const filteredSections = useMemo((): WorkspaceSections => {
    const q = search.trim().toLowerCase();
    const byQueryAndFacets = (items: WorkspaceItem[]) => {
      const filtered = items.filter(p => {
        if (q && !p.name.toLowerCase().includes(q) && !p.adapter.toLowerCase().includes(q)) return false;
        const free = isFreeProvider(p);
        if (free && !pricingFilter.free) return false;
        if (!free && !pricingFilter.paid) return false;
        if (!typeFilter[providerKind(p)]) return false;
        return true;
      });
      return sortWorkspaceItems(filtered, sortMode);
    };
    return {
      ready: statusFilter.ready ? byQueryAndFacets(sections.ready) : [],
      needsSetup: statusFilter.needsSetup ? byQueryAndFacets(sections.needsSetup) : [],
      unverified: statusFilter.unverified ? byQueryAndFacets(sections.unverified) : [],
      disabled: statusFilter.disabled ? byQueryAndFacets(sections.disabled) : [],
    };
  }, [sections, search, statusFilter, pricingFilter, typeFilter, sortMode]);

  const filterActive =
    !statusFilter.ready || !statusFilter.needsSetup || !statusFilter.unverified || !statusFilter.disabled
    || !pricingFilter.free || !pricingFilter.paid
    || !typeFilter.cloud || !typeFilter.local || !typeFilter.selfHosted || !typeFilter.login
    || sortMode !== "az";

  const resetFilters = () => {
    setStatusFilter({ ready: true, needsSetup: true, unverified: true, disabled: true });
    setPricingFilter({ free: true, paid: true });
    setTypeFilter({ cloud: true, local: true, selfHosted: true, login: true });
    setSortMode("az");
  };

  const selectedItem = useMemo(
    () => selectedName ? allItems.find(p => p.name === selectedName) ?? null : null,
    [selectedName, allItems],
  );

  const duplicateDisplayNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of allItems) {
      const label = formatProviderDisplayName(item.name, t);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [label, n] of counts.entries()) {
      if (n > 1) dups.add(label);
    }
    return dups;
  }, [allItems, t]);

  if (allItems.length === 0) {
    return <WorkspaceEmptyState onAddProvider={onAddProvider} />;
  }

  const statusFilterOptions = [
    { key: "ready" as const, label: t("pws.status.ready"), count: sections.ready.length },
    { key: "needsSetup" as const, label: t("pws.status.needsSetup"), count: sections.needsSetup.length },
    { key: "unverified" as const, label: t("pws.vertexUnverified"), count: sections.unverified.length },
    { key: "disabled" as const, label: t("prov.disabledBadge"), count: sections.disabled.length },
  ];
  const railGroups = [
    { id: "ready", label: t("pws.status.ready"), count: filteredSections.ready.length, ariaLabel: t("pws.groupReady", { count: filteredSections.ready.length }), items: filteredSections.ready },
    { id: "needs-setup", label: t("pws.status.needsSetup"), count: filteredSections.needsSetup.length, ariaLabel: t("pws.groupNeedsSetup", { count: filteredSections.needsSetup.length }), items: filteredSections.needsSetup },
    { id: "unverified", label: t("pws.vertexUnverified"), count: filteredSections.unverified.length, ariaLabel: `${t("pws.vertexUnverified")} (${filteredSections.unverified.length})`, items: filteredSections.unverified },
    { id: "disabled", label: t("prov.disabledBadge"), count: filteredSections.disabled.length, ariaLabel: t("pws.groupDisabled", { count: filteredSections.disabled.length }), items: filteredSections.disabled },
  ];
  const visibleRailNames = railGroups.flatMap(group => group.items.map(item => item.name));
  const railTabbableName = railFocusName && visibleRailNames.includes(railFocusName)
    ? railFocusName
    : selectedName && visibleRailNames.includes(selectedName)
      ? selectedName
      : visibleRailNames[0] ?? null;

  return (
    <div className="pws-shell-container">
      <div className="pws-root">
        <aside className="pws-rail" aria-label={t("pws.providerList")}>
        <div className="pws-search-row">
          <div className="pws-search-wrap">
            <IconSearch className="pws-search-icon" width={14} height={14} aria-hidden="true" />
            <input
              type="search"
              className="input pws-search-input"
              placeholder={t("pws.searchPlaceholder")}
              value={search}
              onChange={e => setSearch(e.target.value)}
              aria-label={t("pws.searchPlaceholder")}
            />
          </div>
          <ProviderFilterMenu
            statusFilter={statusFilter}
            pricingFilter={pricingFilter}
            typeFilter={typeFilter}
            sortMode={sortMode}
            statusFilterOptions={statusFilterOptions}
            freeCount={freeCount}
            paidCount={paidCount}
            typeCounts={typeCounts}
            filterActive={filterActive}
            onStatusFilterChange={setStatusFilter}
            onPricingFilterChange={setPricingFilter}
            onTypeFilterChange={setTypeFilter}
            onSortModeChange={setSortMode}
            onReset={resetFilters}
          />
        </div>
        <ProviderRailList
          railGroups={railGroups}
          emptyMessage={Object.values(filteredSections).every(items => items.length === 0)
            ? (search ? t("pws.noSearchResults") : filterActive ? t("pws.noMatchFilters") : t("pws.noProvidersConfigured"))
            : null}
          selectedName={selectedName}
          railTabbableName={railTabbableName}
          modelCounts={modelCounts}
          modelCountsReady={modelSnapshot !== null}
          defaultProvider={defaultProvider}
          duplicateDisplayNames={duplicateDisplayNames}
          onSelect={onSelect}
          onFocusName={setRailFocusName}
          onRemoveProvider={onRemoveProvider}
        />
        </aside>
        <main className="pws-main" aria-label={t("pws.workspaceMainAria")}>
        {!jsonEditor?.open && <UsageIncompleteNotice data={usageMetadata} />}
        {jsonEditor?.open ? (
          <ProviderJsonEditor
            editor={jsonEditor}
            providerName={t("nav.providers")}
            targetLabel={targetLabel ?? providerDraftTargetLabel(apiBase)}
            saving={jsonSaving}
            onSave={() => { void jsonEditor.onSave(); }}
          />
        ) : selectedItem ? (
          detail?.(
            modelRowsReady && selectedItem.discovery === undefined && modelSnapshot?.discovery?.[selectedItem.name]
              ? { ...selectedItem, discovery: modelSnapshot.discovery[selectedItem.name] }
              : selectedItem,
            {
            usageTotals: usageTotals[selectedItem.name],
            modelUsage: usageModels[selectedItem.name],
            quotaReport: quotaReports[selectedItem.name],
            availableModels: modelSnapshot?.selection.available[selectedItem.name] ?? [],
            hasLiveModels: (modelSnapshot?.selection.liveModelCounts[selectedItem.name] ?? 0) > 0,
            selectedModels: modelSnapshot?.selection.selected[selectedItem.name] ?? [],
            modelRows: modelSnapshot?.rows.filter(row => row.provider === selectedItem.name) ?? null,
            modelRevision,
            modelRowsReady,
            modelsLoading: modelsLoading || (!modelRowsReady && !modelsLoadFailed),
            modelsLoadFailed,
            onRetryModels: retryModels,
          },
          ) ?? (
            <div className="pws-detail-placeholder">
              <h3>{formatProviderDisplayName(selectedItem.name, t)}</h3>
              <p className="muted">{t("pws.detailComingSoon")}</p>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => onSelect(null)}>
                {t("modal.back")}
              </button>
            </div>
          )
        ) : (
          <ProviderOverviewDashboard
            sections={sections}
            quotaReports={quotaReports}
            usageTotals={usageTotals}
            usageLoading={usageLoading}
            quotasLoading={quotasLoading}
            onSelectProvider={(name) => onSelect(name)}
            onEditConfig={onEditConfig}
            {...(onRefreshAllQuotas ? { onRefreshAllQuotas } : {})}
          />
        )}
        </main>
      </div>
    </div>
  );
}
