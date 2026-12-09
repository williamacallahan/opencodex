import { useCallback, useId, useMemo, useState, type ReactNode } from "react";
import { useClaudeConnection } from "./use-claude-connection";
import { Notice } from "../ui";
import { useI18n, useT, LOCALES } from "../i18n/shared";
import { readJsonOrThrow } from "../fetch-json";
import { readSessionListCacheEntry, writeSessionListCacheEntry } from "../session-list-cache";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton } from "../components/data-surface";
import { backgroundHelperOptions } from "./claude-code-helper-options";
import { reconcileAutoConnectState } from "./claude-autoconnect";
import { buildManualEnv } from "./claude-manual-env";
import {
  ClaudeCodeAliasesSection,
  ClaudeCodeModelMapSection,
  ClaudeCodeQuickstartSection,
  ClaudeCodeSettingsCard,
} from "./claude-code-sections";
import { newClientId, normalizeContextAccounting, type ClaudeCodeState, type MapRow } from "./claude-code-types";
import { SmallFastModelSetting } from "./claude-code-settings";
import { ClaudeCodeTierDefaults } from "./claude-code-tier-defaults";
import { normalizeSharedProxy } from "./claude-code-first-party";
import { ClaudeCodeConnectionRow, ClaudeCodeFirstPartySection } from "./claude-code-first-party-section";
import { ClaudeCodeSaveBar } from "./claude-code-save-bar";
import {
  bumpWriteEpoch,
  liveSource,
  publishConfirmation,
  writeEpoch,
  type LiveFields,
} from "./claude-code-live";
import { useClaudeCodeConfirmations } from "./use-claude-code-confirmations";
import { useAutoCompactOptions } from "./use-auto-compact-options";
import { useClaudeFirstPartyToggle } from "./use-claude-first-party-toggle";
import {
  acknowledgeSave,
  applyServerRead,
  claudeCodeSaveBody,
  isClaudeCodeDraftDirty,
  revertEditable,
  savedCopy,
  type ClaudeCodeEditState,
} from "./claude-code-save";

export { AutoConnectSetting, SmallFastModelSetting } from "./claude-code-settings";

/** `superseded`: a write landed while this read was out, so it must not reach any draft. */
type CachedClaudeCode = { state: ClaudeCodeState; rows: MapRow[]; superseded?: boolean };

function normalizeFirstPartyState(state: ClaudeCodeState): ClaudeCodeState {
  return {
    ...state,
    cliFirstParty: state.cliFirstParty === true,
    cliFirstPartyApplied: state.cliFirstPartyApplied === true,
    desktopFirstParty: state.desktopFirstParty === true,
    interceptRunning: state.interceptRunning === true,
    interceptEligible: state.interceptEligible === undefined ? true : state.interceptEligible === true,
    sharedProxy: normalizeSharedProxy(state.sharedProxy),
    // Shared by the session cache and the GET read, so a state cached by an older proxy (no
    // field) and an older server both read as the default.
    contextAccounting: normalizeContextAccounting(state.contextAccounting),
    // The GET has no separate field: the env on this read was built under the accounting it reports.
    servedContextAccounting: normalizeContextAccounting(state.servedContextAccounting ?? state.contextAccounting),
  };
}

/**
 * One titled block of the single-page layout. The page used to show one of these at a time
 * behind an inner section rail; inside Connect that made a second sidebar next to the app's.
 */
function CcwSection({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  const headingId = useId();
  return (
    <section className="ccw-section" aria-labelledby={headingId}>
      <h3 className="ccw-section-title" id={headingId}>
        {title}
        {count != null ? <span className="count">{count}</span> : null}
      </h3>
      {children}
    </section>
  );
}

export default function ClaudeCode({ apiBase, active = true }: { apiBase: string; active?: boolean }) {
  const t = useT();
  const { locale } = useI18n();
  const localeTag = LOCALES.find(l => l.code === locale)?.htmlLang ?? "en";
  const cacheKey = `ocx.claude-code.v1:${apiBase}`;
  const resourceKey = `claude-code:${apiBase}`;
  const cachedEntry = useMemo(() => readSessionListCacheEntry<CachedClaudeCode>(cacheKey), [cacheKey]);
  const cached = useMemo(() => {
    if (!cachedEntry?.data) return null;
    return {
      ...cachedEntry.data,
      state: normalizeFirstPartyState(cachedEntry.data.state),
    };
  }, [cachedEntry]);
  /*
   * Draft and the server copy it is compared against live in ONE state object, so a read can
   * never update one without the other. A read replaces a clean draft and only refreshes the
   * server-owned fields of a dirty one (applyServerRead): the 1P toggle and the post-Save
   * refresh both re-read, and neither may throw away an edit the user has not saved.
   */
  const [edit, setEdit] = useState<ClaudeCodeEditState | null>(
    () => cached ? { draft: cached, baseline: cached, adoptNextRead: false } : null,
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [status, setStatus] = useState("");
  const [ok, setOk] = useState(false);
  /*
   * The connection switch moved here from the sidebar's Claude nav row, which
   * had made a navigation entry the owner of a mutation — and left it homeless
   * once the three integration pages collapsed into one.
   *
   * It keeps the sidebar's IMMEDIATE semantics rather than becoming another
   * draft: the Settings card below commits on Save, and quietly changing this
   * control's meaning would be worse than moving it. The in-flight ref
   * serializes rapid clicks so three taps cannot become three PUTs.
   */
  const { pending: connectionPending, change: changeConnection } = useClaudeConnection(apiBase);

  const fetchCode = useCallback(async (signal: AbortSignal): Promise<CachedClaudeCode> => {
    const epoch = writeEpoch(cacheKey);
    const res = await fetch(`${apiBase}/api/claude-code`, { signal });
    const r = await readJsonOrThrow<ClaudeCodeState & { modelMap?: Record<string, string> }>(
      res,
      t("claude.loadFail"),
    );
    if (!r) throw new Error(t("claude.loadFail"));
    const nextState = normalizeFirstPartyState({
      ...r,
      // No coercion: an absent config key is AUTO, and coercing it to subscription is
      // what silently converted an untouched auto config on every save.
      authMode: r.authMode === "proxy" || r.authMode === "subscription" ? r.authMode : "auto",
      ...reconcileAutoConnectState(r),
      fastMode: r.fastMode ?? null,
      maxContextTokens: r.maxContextTokens ?? null,
      autoContext: r.autoContext !== false,
      autoCompactWindow: r.autoCompactWindow ?? null,
      injectAgents: r.injectAgents !== false,
      effectiveModelEnv: r.effectiveModelEnv ?? {},
    });
    const nextRows = Object.entries(r.modelMap ?? {}).map(([from, to]) => ({ id: newClientId(), from, to: String(to) }));
    const next = { state: nextState, rows: nextRows };
    if (signal.aborted) throw new Error("Claude Code request aborted");
    // Superseded by a write: hand it to the resource marked, so no mount folds it into a draft.
    if (epoch !== writeEpoch(cacheKey)) return { ...next, superseded: true };
    writeSessionListCacheEntry(cacheKey, next);
    return next;
  }, [apiBase, cacheKey, t]);

  const codeResource = useDataSurface<CachedClaudeCode>(
    resourceKey,
    [apiBase],
    fetchCode,
    {
      isEmpty: () => false,
      enabled: active,
      initialData: cached ?? undefined,
      initialDataCachedAt: cachedEntry?.cachedAt ?? null,
      staleAfterMs: 60_000,
    },
  );
  const loadState = codeResource.state;
  /*
   * Every mount folds each new server read into its own draft here, during render, instead of
   * the fetcher doing it: the resource is shared, so a refresh another (possibly unmounted)
   * page started must still reach the page on screen.
   */
  const [seenRead, setSeenRead] = useState(loadState.data);
  if (loadState.data !== seenRead) {
    setSeenRead(loadState.data);
    const read = loadState.data;
    if (read && !read.superseded) setEdit(current => applyServerRead(current, { state: read.state, rows: read.rows }));
  }
  const data = loadState.data ?? cached;
  const state = edit?.draft.state ?? data?.state ?? null;
  const rows = edit?.draft.rows ?? data?.rows ?? [];
  const dirty = edit !== null && isClaudeCodeDraftDirty(edit.draft, edit.baseline);

  const setState = (nextState: ClaudeCodeState) => {
    setEdit(current => current && { ...current, draft: { ...current.draft, state: nextState }, adoptNextRead: false });
  };
  const setRows = (nextRows: MapRow[]) => {
    setEdit(current => current && { ...current, draft: { ...current.draft, rows: nextRows }, adoptNextRead: false });
  };
  /**
   * Fields committed by their own control land in draft AND baseline, since they are not
   * edits, and in the confirmed state and session copy right away, so a reread that fails
   * afterwards cannot leave the page or a revisit showing the old value.
   */
  const applyLive = (fields: LiveFields) => {
    const stored = readSessionListCacheEntry<CachedClaudeCode>(cacheKey)?.data;
    if (stored) writeSessionListCacheEntry(cacheKey, { ...stored, state: { ...stored.state, ...fields } });
    // Live fields are not edits, so every page (this one included) takes them as-is.
    publishConfirmation(cacheKey, { kind: "live", fields }, liveSource);
  };
  const pageSource = useClaudeCodeConfirmations(cacheKey, setEdit);

  const modelOptions = useMemo(
    () => backgroundHelperOptions(state?.available, t("claude.smallFastModelUnsetOption")),
    [state?.available, t],
  );

  const autoCompactOptions = useAutoCompactOptions(state?.autoCompactWindow ?? null, localeTag);

  const firstParty = useClaudeFirstPartyToggle({
    apiBase, cacheKey, state, setOk, setStatus, applyLive, refresh: codeResource.refresh,
  });

  /**
   * Immediate connection toggle. Waits for the response instead of flipping
   * optimistically: this writes the user's Claude settings file, so a switch
   * that showed "on" after a failed PUT would be lying about their config.
   */
  const toggleConnection = async () => {
    if (!state) return;
    setStatus("");
    await changeConnection(!state.enabled, enabled => {
      bumpWriteEpoch(cacheKey);
      applyLive({ enabled });
      codeResource.refresh();
    }, error => {
      setOk(false);
      setStatus(error instanceof Error && error.message ? error.message : t("claude.networkError"));
    });
  };

  const save = async () => {
    if (!state || !edit || saving) return;
    const submitted = edit.draft;
    setStatus("");
    setSaveError("");
    setSaving(true);
    setEdit(current => current && { ...current, savePending: true });
    // Reads already in flight predate this Save; none of them may reach the draft or cache.
    bumpWriteEpoch(cacheKey);
    try {
      const r = await fetch(`${apiBase}/api/claude-code`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        // Built from the captured draft, so the request and its acknowledgement can never diverge.
        body: JSON.stringify(claudeCodeSaveBody(submitted.state, submitted.rows)),
      });
      await readJsonOrThrow(r, t("claude.saveFailed"));
      bumpWriteEpoch(cacheKey);
      /*
       * Replace the session copy now, so a failed refresh cannot leave pre-Save values to reseed
       * a revisit. The session copy is the one record every mount shares of what the server has
       * confirmed (accepted reads and immediate switches write it), so the switch values come
       * from it, not from this page: another mount may have confirmed newer ones while this PUT
       * was out. Only the fields this Save submitted are laid on top.
       */
      const stored = readSessionListCacheEntry<CachedClaudeCode>(cacheKey)?.data;
      const copy = savedCopy(stored?.state ?? submitted.state, submitted);
      writeSessionListCacheEntry(cacheKey, copy);
      publishConfirmation(cacheKey, { kind: "saved", copy }, pageSource);
      // The submitted draft is what the server now holds; edits made meanwhile stay dirty.
      setEdit(current => acknowledgeSave(current, submitted));
      setOk(true);
      setSaveError("");
      setStatus(t("claude.saved"));
      codeResource.refresh();
    } catch (error) {
      setEdit(current => current && { ...current, savePending: false });
      setOk(false);
      setSaveError(error instanceof Error && error.message ? error.message : t("claude.networkError"));
    } finally {
      setSaving(false);
    }
  };

  const revert = () => {
    setStatus("");
    setSaveError("");
    setEdit(current => current && {
      draft: { state: revertEditable(current.draft.state, current.baseline.state), rows: current.baseline.rows },
      baseline: current.baseline,
      adoptNextRead: false,
    });
  };

  // A hidden Code tab remains mounted for draft preservation, but must not advertise a
  // disabled fetch as loading before the user ever opens it.
  if (loadState.kind === "disabled" && !data) return null;
  if (loadState.showSkeleton && !data) {
    return <DataSurfaceSkeleton label={t("claude.loading")} rows={3} />;
  }
  if (loadState.kind === "failed-cold") {
    const reason = loadState.error instanceof Error ? loadState.error.message : t("claude.loadFail");
    return (
      <div className="claudecode-workspace-shell">
        <Notice tone="err">{reason}</Notice>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => codeResource.refresh()}>{t("common.retry")}</button>
      </div>
    );
  }
  if (!state) return null;

  return (
    <div className="claudecode-workspace-shell claudecode-doc">
      {status && <Notice tone={ok ? "ok" : "err"}>{status}</Notice>}
      {loadState.showError && <Notice tone="err">{t("claude.loadFail")}</Notice>}
      <ClaudeCodeFirstPartySection
        apiBase={apiBase}
        state={state}
        pending={firstParty.pending}
        onToggle={() => void firstParty.toggle()}
        onInterceptStarted={() => codeResource.refresh()}
      />

      <CcwSection title={t("claude.quickstart")}>
        <ClaudeCodeQuickstartSection manualEnv={buildManualEnv(state)} />
      </CcwSection>

      <CcwSection title={t("claude.workspace.settings")}>
        <ClaudeCodeSettingsCard
          state={state}
          autoCompactOptions={autoCompactOptions}
          availableModels={state.available ?? []}
          onStateChange={setState}
        />
      </CcwSection>

      <CcwSection title={t("claude.tierDefaults.title")}>
        <ClaudeCodeTierDefaults state={state} options={modelOptions} onChange={setState} apiBase={apiBase}
          dirty={!!edit && isClaudeCodeDraftDirty(edit.draft, edit.baseline)} />
      </CcwSection>

      <CcwSection title={t("claude.smallFastModel")}>
        <SmallFastModelSetting
          value={state.smallFastModel}
          tierHaikuModel={state.tierModels?.haiku}
          options={modelOptions}
          onChange={smallFastModel => setState({ ...state, smallFastModel })}
        />
      </CcwSection>

      <CcwSection title={t("claude.modelMap")} count={rows.length}>
        <ClaudeCodeModelMapSection rows={rows} onRowsChange={setRows} />
      </CcwSection>

      <CcwSection title={t("claude.aliases")} count={state.aliases.length}>
        <ClaudeCodeAliasesSection aliases={state.aliases} />
      </CcwSection>

      <div className="card claudecode-master-card">
        <ClaudeCodeConnectionRow
          enabled={state.enabled}
          pending={connectionPending}
          onToggle={() => void toggleConnection()}
        />
      </div>

      <ClaudeCodeSaveBar
        dirty={dirty}
        saving={saving}
        saveError={saveError}
        onRevert={revert}
        onSave={() => { void save(); }}
      />
    </div>
  );
}
