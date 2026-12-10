import { useCallback, useMemo, useState } from "react";
import {
  type ComboItem,
  comboModelId,
  emptyDraft,
  filterCombos,
  groupCombos,
  jevAutoDraft,
  jevDecisionProviderIssue,
} from "../combo-workspace-data";
import { AddComboModal } from "./combo-workspace-add-modal";
import { DetailPanel } from "./combo-workspace-detail-panel";
import { RemoveComboDialog, UnsavedLeaveDialog } from "./combo-workspace-dialogs";
import { ComboWorkspaceRail } from "./combo-workspace-rail";
import { OverviewPanel } from "./combo-workspace-overview-panel";
import type { ComboWorkspaceProps } from "./combo-workspace-types";

export type { ModelOption, ProviderOption, ComboWorkspaceProps } from "./combo-workspace-types";

export default function ComboWorkspace({
  apiBase,
  combos,
  providerQuotaStates,
  providers,
  models,
  capabilityModels = models,
  cataloguedComboIds,
  visionEnabled,
  loading,
  onRefresh,
  onSave,
  onRemove,
  onAdd,
  adding,
  addIntent,
  addDecisionProvider,
  onCloseAdd,
  onCreated,
}: ComboWorkspaceProps) {
  const providerMap = useMemo(
    () => Object.fromEntries(providers.map((provider) => [provider.name, {
      disabled: provider.disabled,
      autoRollover: provider.autoRollover,
      adapter: provider.adapter,
      baseUrl: provider.baseUrl,
      defaultModel: provider.defaultModel,
      models: provider.models,
    }])),
    [providers],
  );
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pendingSelect, setPendingSelect] = useState<string | null | undefined>(undefined);
  const [removeId, setRemoveId] = useState<string | null>(null);
  const [localBaseline, setLocalBaseline] = useState<{ source: ComboItem; item: ComboItem } | null>(null);
  const firstComboDraft = useMemo(() => emptyDraft(), []);
  const jevAutoExists = useMemo(
    () => combos.some(combo => combo.id === "jev-auto" || combo.alias === "jev-auto"),
    [combos],
  );
  const jevTargetProviders = useMemo(
    () => new Set(providers.flatMap(provider => !provider.disabled
      && provider.autoRollover !== false
      && !provider.hiddenFromPicker
      && provider.adapter !== "jev-decision" ? [provider.name] : [])),
    [providers],
  );
  const addDraft = useMemo(() => {
    if (addIntent !== "jev-auto") return undefined;
    // A deep-linked row that is not a usable decision service falls back to TypeSafe.
    const usable = providers.length === 0
      || jevDecisionProviderIssue(addDecisionProvider, providerMap) === null;
    return jevAutoDraft(models, jevTargetProviders, usable ? addDecisionProvider : null);
  }, [addDecisionProvider, addIntent, jevTargetProviders, models, providerMap, providers.length]);

  const filtered = useMemo(() => filterCombos(combos, query), [combos, query]);
  const sections = useMemo(() => groupCombos(filtered), [filtered]);
  const existingComboAliases = useMemo(
    () => combos.flatMap((combo) => combo.alias ? [combo.alias] : []),
    [combos],
  );
  const activeId = selectedId && combos.some((c) => c.id === selectedId) ? selectedId : null;
  const selected = combos.find((c) => c.id === activeId) ?? null;
  const baseline = selected && localBaseline?.source === selected ? localBaseline.item : selected;

  const [detailDirty, setDetailDirty] = useState(false);

  // Identity constraints for the detail editor: every OTHER combo's id (rename
  // collisions) and alias (public-name uniqueness), collected in one pass.
  const otherComboIds: string[] = [];
  const otherComboAliases: string[] = [];
  if (baseline) {
    for (const combo of combos) {
      if (combo.id === baseline.id) continue;
      otherComboIds.push(combo.id);
      if (combo.alias) otherComboAliases.push(combo.alias);
    }
  }

  const trySelect = useCallback((id: string | null) => {
    if (id === activeId) return;
    if (!detailDirty) {
      setSelectedId(id);
      setLocalBaseline(null);
      return;
    }
    setPendingSelect(id);
  }, [activeId, detailDirty]);

  const confirmDiscard = () => {
    if (pendingSelect === undefined) return;
    setSelectedId(pendingSelect);
    setLocalBaseline(null);
    setDetailDirty(false);
    setPendingSelect(undefined);
  };

  const cancelPending = () => setPendingSelect(undefined);

  const showUnsaved = pendingSelect !== undefined && detailDirty;
  const creatingFirstCombo = !loading && combos.length === 0 && !adding;
  const handleAdd = () => {
    if (creatingFirstCombo) {
      document.getElementById("cwi-edit-id")?.focus();
      return;
    }
    onAdd();
  };

  return (
    <div className={`combos-workspace-root${creatingFirstCombo ? " combos-workspace-root--empty" : ""}`}>
      <ComboWorkspaceRail
        combos={combos}
        filtered={filtered}
        sections={sections}
        query={query}
        onQueryChange={setQuery}
        activeId={activeId}
        creatingFirstCombo={creatingFirstCombo}
        jevAutoExists={jevAutoExists}
        onSelect={trySelect}
        onAddClick={handleAdd}
        onAddJev={() => onAdd("jev-auto")}
      />

      <div className="combos-workspace-main">
        {baseline && selected ? (
          <DetailPanel
            key={baseline.id}
            apiBase={apiBase}
            baseline={baseline}
            combos={combos.filter((c) => c.id !== baseline.id)}
            otherIds={otherComboIds}
            otherAliases={otherComboAliases}
            providerMap={providerMap}
            providerQuotaStates={providerQuotaStates}
            providers={providers}
            models={models}
            capabilityModels={capabilityModels}
            visionEnabled={visionEnabled}
            onBack={() => trySelect(null)}
            onSaved={(item) => {
              setDetailDirty(false);
              // A rename retires the old id: follow the combo to its new key so the
              // detail panel (keyed by id) remounts against the refreshed baseline.
              if (item.id !== baseline.id) {
                setSelectedId(item.id);
                setLocalBaseline(null);
              } else {
                setLocalBaseline({ source: selected, item });
              }
              onRefresh();
            }}
            onRequestRemove={() => setRemoveId(baseline.id)}
            onSave={onSave}
            onDirtyChange={setDetailDirty}
          />
        ) : creatingFirstCombo ? (
          <DetailPanel
            key="first-combo"
            apiBase={apiBase}
            baseline={firstComboDraft}
            isCreate
            otherIds={[]}
            otherAliases={[]}
            providerMap={providerMap}
            providerQuotaStates={providerQuotaStates}
            providers={providers}
            models={models}
            capabilityModels={capabilityModels}
            visionEnabled={visionEnabled}
            onSaved={(item) => {
              setDetailDirty(false);
              setSelectedId(item.id);
              setLocalBaseline(null);
              onCreated(item.id);
            }}
            onSave={onSave}
            onDirtyChange={setDetailDirty}
          />
        ) : (
          <OverviewPanel
            combos={combos}
            cataloguedComboIds={cataloguedComboIds}
            providerMap={providerMap}
            providerQuotaStates={providerQuotaStates}
            providers={providers}
            onSelect={(id) => trySelect(id)}
            onAdd={onAdd}
          />
        )}
      </div>

      {adding && (
        <AddComboModal
          key={`${addIntent ?? "blank"}:${addDraft?.decisionProvider ?? ""}`}
          apiBase={apiBase}
          combos={combos}
          existingIds={combos.map((c) => c.id)}
          existingAliases={existingComboAliases}
          providerMap={providerMap}
          providerQuotaStates={providerQuotaStates}
          providers={providers}
          models={models}
          capabilityModels={capabilityModels}
          initialDraft={addDraft}
          onClose={onCloseAdd}
          onSubmit={async (item) => {
            const res = await onSave(item, true);
            if (res.ok) {
              onCloseAdd();
              onCreated(item.id);
              setSelectedId(item.id);
              setLocalBaseline(null);
            }
            return res;
          }}
        />
      )}

      {removeId && (
        <RemoveComboDialog
          model={combos.find((c) => c.id === removeId)?.model ?? comboModelId(removeId)}
          onCancel={() => setRemoveId(null)}
          onConfirm={() => {
            void (async () => {
              const res = await onRemove(removeId);
              setRemoveId(null);
              if (res.ok) {
                if (activeId === removeId) {
                  setSelectedId(null);
                  setLocalBaseline(null);
                }
                onRefresh();
              }
            })();
          }}
        />
      )}

      {showUnsaved && (
        <UnsavedLeaveDialog onKeep={cancelPending} onDiscard={confirmDiscard} />
      )}
    </div>
  );
}
