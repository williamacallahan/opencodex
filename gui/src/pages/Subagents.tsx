import SubagentForceControl from "../components/subagents-workspace/SubagentForceControl";
import WorkflowBudgetPanel from "../components/WorkflowBudgetPanel";
import { useCallback, useRef, useState } from "react";
import { readJsonOrThrow } from "../fetch-json";
import { Notice } from "../ui";
import { useT } from "../i18n/shared";
import SubagentsWorkspace, { FEATURED_MAX } from "../components/subagents-workspace/SubagentsWorkspace";
import { readSessionListCache, writeSessionListCache } from "../session-list-cache";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton } from "../components/data-surface";
import SubagentSurfaceWarningModal from "../components/SubagentSurfaceWarningModal";
import { SUBAGENT_SURFACE_GUIDE_URL } from "../subagent-surface";
import { useSubagentDelegation } from "./use-subagent-delegation";
import { type CachedSubagents, type FallbackFields, useSubagentFallback } from "./use-subagent-fallback";
import { useSubagentUltraMode } from "./use-subagent-ultra-mode";
import { InEffectSummary } from "../components/v2-subagents/InEffectSummary";
import { formatNamespacedModelId } from "../provider-icons";
import { sectionAnchorId } from "../section-anchors";

function seedSubagents(cacheKey: string): CachedSubagents | null {
  return readSessionListCache<CachedSubagents>(cacheKey);
}

/** Scrolls the page to one of its sections, for the section index. */
function jump(target: "featured" | "delegation" | "pin") {
  document.getElementById(sectionAnchorId("subagents", target))?.scrollIntoView({ behavior: "smooth", block: "start" });
}

export default function Subagents({ apiBase }: { apiBase: string }) {
  const t = useT();
  const cacheKey = `ocx.subagents.v1:${apiBase}`;
  const cached = seedSubagents(cacheKey);
  const [chosen, setChosen] = useState<string[]>(() => cached?.chosen ?? []);
  const rosterRevision = useRef(0);
  const committed = useRef<CachedSubagents | null>(cached);
  const [status, setStatus] = useState("");
  const [ok, setOk] = useState(false);
  /** True for the whole autosave drain, so a roster refresh never lands between two writes. */
  const saveInFlight = useRef(false);
  /** The newest roster waiting behind the in-flight write; older queued lists are dropped. */
  const queuedRoster = useRef<string[] | null>(null);
  /** Mirrors `chosen` synchronously, so two clicks in one render both build on the latest list. */
  const latestChosen = useRef<string[]>(chosen);
  const setRoster = useCallback((next: string[]) => {
    latestChosen.current = next;
    setChosen(next);
  }, []);
  const delegation = useSubagentDelegation(apiBase);
  /** The Claude Code pin as the pin panel last read or wrote it, for the summary tiles. */
  const [pin, setPin] = useState<string | null | undefined>(undefined);
  const report = { setOk, setStatus };
  const ultra = useSubagentUltraMode(apiBase, report);
  const { ultraMode, ultraModeCurrent, ultraSaving, pendingSurface, setPendingSurface, saveUltraMode } = ultra;
  // An auxiliary success cannot seed a successful roster before its own read settles.
  const commitFallbackRead = useCallback((next: FallbackFields) => {
    if (!committed.current) return;
    committed.current = { ...committed.current, ...next };
    writeSessionListCache(cacheKey, committed.current);
  }, [cacheKey]);
  const commitFallbackSave = (next: FallbackFields, available: string[]) => {
    committed.current = { available, chosen: committed.current?.chosen ?? [], ...next };
    writeSessionListCache(cacheKey, committed.current);
  };
  const fallbackState = useSubagentFallback({
    apiBase, cached, onRead: commitFallbackRead, onSaved: commitFallbackSave,
    currentApiBase: ultra.currentApiBase, report,
  });

  const loadSubagents = useCallback(async (signal?: AbortSignal): Promise<CachedSubagents> => {
    // Auxiliary fallback discovery must neither reject nor delay the roster resource.
    const rosterReadRevision = rosterRevision.current;
    const rosterRes = await fetch(`${apiBase}/api/subagent-models`, { signal });
    const response = await readJsonOrThrow<{ available?: string[]; chosen?: string[] }>(rosterRes, t("sub.loadFail"));
    if (!response) throw new Error(t("sub.loadFail"));
    const available = response.available ?? [];
    const availableSet = new Set(available);
    const rosterCurrent = rosterReadRevision === rosterRevision.current && !saveInFlight.current;
    const next = {
      ...fallbackState.snapshot.current,
      available,
      chosen: rosterCurrent ? (response.chosen ?? []).filter(model => availableSet.has(model)) : committed.current?.chosen ?? [],
    };
    if (signal?.aborted) throw signal.reason;
    committed.current = next;
    if (rosterCurrent) setRoster(next.chosen);
    writeSessionListCache(cacheKey, next);
    return next;
  }, [apiBase, cacheKey, fallbackState.snapshot, setRoster, t]);

  // The shared resource owns mount loading and retries; the session seed keeps this workspace
  // usable while the first live response is in flight.
  const resource = useDataSurface<CachedSubagents>(
    cacheKey,
    [apiBase],
    loadSubagents,
    { isEmpty: () => false, initialData: cached ?? undefined },
  );
  const { state } = resource;
  const load = resource.refresh;
  const snapshot = state.data ?? cached;
  const available = snapshot?.available ?? [];

  // Every roster edit saves itself. Writes are serialized: while one PUT is in flight only the
  // newest edit waits, so rapid clicks end on the last list the operator made.
  const persistRoster = async (models: string[]) => {
    queuedRoster.current = models;
    if (saveInFlight.current) return;
    saveInFlight.current = true;
    setStatus("");
    let failure: unknown = null;
    let applied = models;
    while (queuedRoster.current) {
      const sending = queuedRoster.current;
      queuedRoster.current = null;
      try {
        const r = await fetch(`${apiBase}/api/subagent-models`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ models: sending }),
        });
        const d = await readJsonOrThrow<{ applied?: string[] }>(r, t("sub.saveFailed"));
        applied = d?.applied ?? sending;
        // The server holds this list even if a newer edit is queued, so it is the restore point.
        // A legacy roster-only seed does not prove that an empty fallback was loaded.
        committed.current = { ...committed.current, available, chosen: applied };
        writeSessionListCache(cacheKey, committed.current);
        failure = null;
      } catch (error) {
        failure = error;
      }
    }
    rosterRevision.current += 1;
    saveInFlight.current = false;
    if (failure) {
      setRoster(committed.current?.chosen ?? []);
      setOk(false);
      setStatus(failure instanceof Error && failure.message ? failure.message : t("sub.networkError"));
      return;
    }
    setRoster(applied);
    setOk(true);
    setStatus(t("sub.saved", { n: applied.length, cmd: "ocx sync" }));
  };

  const editRoster = (next: string[]) => {
    rosterRevision.current += 1;
    setRoster(next);
    void persistRoster(next);
  };
  const toggle = (m: string) => {
    const prev = latestChosen.current;
    if (!prev.includes(m) && prev.length >= FEATURED_MAX) return;
    editRoster(prev.includes(m) ? prev.filter(x => x !== m) : [...prev, m]);
  };
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    const next = [...latestChosen.current];
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j]!, next[i]!];
    editRoster(next);
  };

  // The skeleton owns the live region while this resource has no content yet.
  if (state.showSkeleton && !snapshot) {
    return <DataSurfaceSkeleton label={t("sub.loading")} rows={4} />;
  }

  if (state.kind === "failed-cold") {
    const reason = state.error instanceof Error ? state.error.message : t("sub.loadFail");
    return (
      <>
        <Notice tone="err">{reason}</Notice>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => load()}>{t("common.retry")}</button>
      </>
    );
  }

  const firstOption = delegation.available.find(option => option.namespaced === delegation.model);
  const firstModel = !delegation.model ? ""
    : firstOption ? formatNamespacedModelId(`${firstOption.provider}/${firstOption.model}`, t) : delegation.model;

  return (
    <>
      <div className="page-head flex-col items-start gap-1.5">
        <h2>{t("nav.subagents")}</h2>
        <p className="m-0 text-[14px] text-fg-muted">{t("subagentsV2.lede")}</p>
      </div>
      <div className="mt-5 mb-6">
        <InEffectSummary
          chosen={chosen}
          max={FEATURED_MAX}
          firstModel={firstModel}
          firstEffort={delegation.effort}
          pin={pin}
          onJump={jump}
        />
      </div>
      {status && <Notice tone={ok ? "ok" : "err"}>{status}</Notice>}
      {state.showError && <Notice tone="err">{t("sub.loadFail")}</Notice>}
      {fallbackState.error && (
        <Notice tone="err">
          {t("sub.fallbackLabel")}: {t("sub.loadFail")}
          {fallbackState.error !== t("sub.loadFail") && <> {fallbackState.error}</>}
          <button type="button" className="btn btn-ghost btn-sm" disabled={fallbackState.loading} onClick={fallbackState.retry}>{t("common.retry")}</button>
        </Notice>
      )}
      <SubagentsWorkspace
        available={available}
        fallbackAvailable={fallbackState.available ?? []}
        chosen={chosen}
        onToggle={toggle}
        onMove={move}
        fallback={fallbackState.models}
        fallbackPollMs={fallbackState.pollMs}
        fallbackBusy={fallbackState.busy || !fallbackState.loaded}
        onFallbackChange={fallbackState.changeModels}
        onFallbackPollMsChange={fallbackState.changePollMs}
        onFallbackSave={() => { void fallbackState.save(available); }}
        settingsExtra={<>
          <SubagentForceControl key={apiBase} apiBase={apiBase} roster={chosen}
            id={sectionAnchorId("subagents", "pin")} onForceChange={setPin} />
          <WorkflowBudgetPanel apiBase={apiBase} id={sectionAnchorId("subagents", "budget")} />
        </>}
        delegation={{
          apiBase,
          model: delegation.model,
          effort: delegation.effort,
          efforts: delegation.efforts,
          available: delegation.available,
          guidanceEnabled: delegation.guidanceEnabled,
          syncCodexDefaults: delegation.syncCodexDefaults,
          saving: delegation.saving,
          onSave: patch => { void delegation.save(patch); },
          ultraMode,
          ultraSaving: ultraSaving || !ultraModeCurrent,
          // This page carries the same v1/base/v2 switch as Models and the Dashboard, so it
          // needs the same gate: base and v2 wait for an answer, everything else writes.
          onUltraModeSave: patch => {
            if (patch.multiAgentMode === "default" || patch.multiAgentMode === "v2") {
              setPendingSurface({ mode: patch.multiAgentMode, apiBase });
              return;
            }
            void saveUltraMode(patch);
          },
          ultraLoadFailed: ultra.ultraLoadFailed,
          onUltraModeRetry: () => { void ultra.retryUltraMode(); },
        }}
      />
      {pendingSurface && pendingSurface.apiBase === apiBase && (
        <SubagentSurfaceWarningModal
          reason="selection"
          mode={pendingSurface.mode}
          docsUrl={SUBAGENT_SURFACE_GUIDE_URL}
          busy={ultraSaving}
          onContinue={() => {
            const next = pendingSurface.mode;
            setPendingSurface(null);
            // Answer the advisory too: this operator has just read the same warning.
            void saveUltraMode({ multiAgentMode: next, multiAgentSurfaceAdvisoryAcknowledged: true });
          }}
          onChooseV1={() => {
            setPendingSurface(null);
            if (ultraMode.multiAgentMode !== "v1") void saveUltraMode({ multiAgentMode: "v1", multiAgentSurfaceAdvisoryAcknowledged: true });
          }}
          onDismiss={() => setPendingSurface(null)}
        />
      )}
    </>
  );
}
