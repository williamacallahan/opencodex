import { useCallback, useMemo, useReducer } from "react";
import { defaultCollapsedFamilies } from "./claude-desktop-lane";
import { toggleInSet } from "./collapse-store";
import { Notice, EmptyState } from "../ui";
import { useI18n } from "../i18n/shared";
import { readJsonOrThrow } from "../fetch-json";
import { writeSessionListCacheEntry } from "../session-list-cache";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton } from "../components/data-surface";
import ClaudeFirstPartyBindings from "../components/ClaudeFirstPartyBindings";
import ClaudeDesktopPicker from "../components/ClaudeDesktopPicker";
import ClaudeDesktopStatusBar from "../components/ClaudeDesktopStatusBar";
import ClaudeDesktopModePicker from "../components/ClaudeDesktopModePicker";
import ClaudeDesktopRoles from "../components/ClaudeDesktopRoles";
import ClaudeDesktopModelList from "../components/ClaudeDesktopModelList";
import ClaudeDesktopAdvancedLanes from "../components/ClaudeDesktopAdvancedLanes";
import { applyPreview, desiredDesktopList, sameVisibility, visibilityCounts } from "./claude-desktop-visibility";
import {
  FAMILIES,
  effectiveFamilyDefaults,
  familySize,
  listedDesktopModels,
  removalRoutes,
  removeAssignments,
  roleValue,
  type Family,
} from "./claude-desktop-roles";
import {
  FAMILY_COLLAPSE,
  FAMILY_KEYS,
  cloneProfile,
  errorMessage,
  normalizeProfile,
  readDesktopCachedAt,
  responseVisibility,
  seedDesktop,
  type CachedDesktop,
  type DesktopMode,
  type DesktopModel,
  type DesktopResponse,
} from "./claude-desktop-model";
import { desktopReducer, initialDesktopState } from "./claude-desktop-state";
import { claudeDesktopSaver } from "./claude-desktop-save";
import { useClaudeDesktopStatus } from "./use-claude-desktop-status";

export default function ClaudeDesktop({
  apiBase,
  active = true,
}: {
  apiBase: string;
  active?: boolean;
}) {
  const { t } = useI18n();
  const cacheKey = `ocx.claude-desktop.v1:${apiBase}`;
  const resourceKey = `claude-desktop:${apiBase}`;
  const cached = useMemo(() => seedDesktop(cacheKey), [cacheKey]);
  const [state, dispatch] = useReducer(
    desktopReducer,
    cached,
    seed => initialDesktopState(seed, FAMILY_COLLAPSE.read() ?? new Set(FAMILIES)),
  );
  const { message, announcement, pending, chosenMode, collapsedFamilies, destinations: draftDestinations } = state;
  const fetchDesktop = useCallback(async (signal: AbortSignal): Promise<CachedDesktop> => {
    const response = await fetch(`${apiBase}/api/claude-desktop`, { signal });
    const payload = await readJsonOrThrow<DesktopResponse | { error?: string }>(
      response,
      t("claudeDesktop.loadFail"),
    );
    if (!payload || !("profile" in payload) || !("models" in payload)) {
      throw new Error(errorMessage(payload, t("claudeDesktop.loadFail")));
    }
    const normalized = normalizeProfile(payload);
    const next = { data: payload, profile: normalized };
    if (signal.aborted) throw new Error("Claude Desktop request aborted");
    // A successful read is authoritative until the user edits again. Updating drafts here keeps
    // the established save→reload contract without synchronizing resource data in an effect.
    // Fold empty families on load, but only while the user has no stored preference.
    // Doing it here rather than per render means a later move or import can never
    // re-fold a section the user opened.
    let folded: Set<string> | null = null;
    if (FAMILY_COLLAPSE.read() === null) {
      const counts = Object.fromEntries(FAMILIES.map(family => [family, 0])) as Record<Family, number>;
      for (const model of payload.models) counts[normalized.assignments[model.route]?.family ?? "opus"] += 1;
      folded = defaultCollapsedFamilies(counts);
    }
    dispatch({
      type: "loaded",
      profile: normalized,
      savedProfile: cloneProfile(normalized),
      visibility: responseVisibility(payload),
      destinations: Object.fromEntries(payload.models.map(model => [model.route, normalized.assignments[model.route]?.family ?? "opus"])),
      collapsedFamilies: folded,
    });
    writeSessionListCacheEntry(cacheKey, next);
    return next;
  }, [apiBase, cacheKey, t]);

  const desktopResource = useDataSurface<CachedDesktop>(
    resourceKey,
    [apiBase],
    fetchDesktop,
    {
      isEmpty: () => false,
      enabled: active,
      initialData: cached.held ?? undefined,
      initialDataCachedAt: readDesktopCachedAt(cacheKey),
      staleAfterMs: 60_000,
    },
  );
  const loadState = desktopResource.state;
  const resourceData = loadState.data ?? (cached.data && cached.profile ? { data: cached.data, profile: cached.profile } : null);
  const data = resourceData?.data ?? null;
  const profile = state.profile ?? resourceData?.profile ?? null;
  const savedProfile = state.savedProfile ?? resourceData?.profile ?? null;
  const resourceDestinations = resourceData
    ? Object.fromEntries(resourceData.data.models.map(model => [model.route, resourceData.profile.assignments[model.route]?.family ?? "opus"]))
    : {} as Record<string, Family>;
  const destinations = Object.keys(draftDestinations).length > 0 ? draftDestinations : resourceDestinations;

  const visibility = state.visibility === undefined ? responseVisibility(data) : state.visibility;
  const savedVisibility = state.savedVisibility === undefined ? responseVisibility(data) : state.savedVisibility;
  const dirty = useMemo(
    () => (profile !== null && savedProfile !== null && JSON.stringify(profile) !== JSON.stringify(savedProfile))
      || !sameVisibility(visibility, savedVisibility),
    [profile, savedProfile, visibility, savedVisibility],
  );

  // #8165: an unavailable route the draft no longer assigns is gone from every list at once,
  // before the save reloads the server's model list without it.
  const models = useMemo(() => (data && profile ? listedDesktopModels(data.models, profile) : []), [data, profile]);

  const modelsByFamily = useMemo(() => {
    const grouped = Object.fromEntries(FAMILIES.map(family => [family, [] as DesktopModel[]])) as Record<Family, DesktopModel[]>;
    if (!profile) return grouped;
    for (const model of models) grouped[profile.assignments[model.route]?.family ?? "opus"].push(model);
    return grouped;
  }, [models, profile]);

  const effectiveDefaults = useMemo(
    () => profile
      ? effectiveFamilyDefaults(models, profile)
      : { opus: null, fable: null, sonnet: null, haiku: null } as Record<Family, string | null>,
    [models, profile],
  );

  const { statusResource, status, statusFailed, firstPartyBindings, setBindingsOverride, pickerSuggestions } =
    useClaudeDesktopStatus(apiBase, active);
  // Until /status answers, the effective mode is unknown: the picker renders unchecked and
  // disabled instead of flashing the gateway default at a first-party install. A confirmed
  // /status failure unlocks it (the status bar already shows the error) so an apply can still
  // be attempted, but no "current" badge is claimed.
  const modeKnown = status !== null;
  const modePickable = modeKnown || statusFailed;
  const effectiveMode: DesktopMode = status?.mode ?? "gateway";
  const selectedMode: DesktopMode = chosenMode ?? effectiveMode;
  const modeDirty = modeKnown && selectedMode !== effectiveMode;

  /** Drop unavailable assignments from the draft; Save writes it through the existing profile PUT. */
  const removeUnavailable = (routes: string[]) => {
    if (!profile || routes.length === 0) return;
    const removed = removalRoutes(profile, routes, data?.models ?? []);
    dispatch({ type: "profile-edited", update: current => removeAssignments(current, routes, data?.models ?? []) });
    dispatch({ type: "announced", announcement: t("claudeDesktop.removedUnavailable", { n: removed.length }) });
  };

  /**
   * One path for both surfaces: the Advanced lanes move a model (makeDefault=false), the
   * Models card makes it the family's default (makeDefault=true). Both update the lane's move
   * target and announce, so Advanced never shows a stale destination after a role change.
   */
  const moveModel = (route: string, family: Family, makeDefault = false) => {
    if (!profile) return;
    if (!makeDefault && profile.assignments[route]?.family === family) return;
    dispatch({
      type: "model-moved",
      route,
      family,
      makeDefault,
      announcement: t("claudeDesktop.moved", { route, family: t(FAMILY_KEYS[family]) }),
    });
  };

  const toggleFamily = (family: Family) => {
    // The first toggle also persists, so the load-time default becomes a real preference
    // the moment the user disagrees with it.
    const next = toggleInSet(collapsedFamilies, family);
    FAMILY_COLLAPSE.write(next);
    dispatch({ type: "families-folded", collapsedFamilies: next });
  };

  const save = claudeDesktopSaver({
    apiBase, profile, visibility, selectedMode, pending, dispatch, refreshStatus: () => statusResource.refresh(), t,
  });

  if (loadState.kind === "disabled" && !resourceData) return null;
  if (loadState.showSkeleton && !resourceData) {
    return <DataSurfaceSkeleton label={t("claudeDesktop.loading")} rows={4} />;
  }
  if (loadState.kind === "failed-cold") {
    const reason = loadState.error instanceof Error ? loadState.error.message : t("claudeDesktop.loadFail");
    return (
      <div className="claude-desktop-error">
        <Notice tone="err">{reason}</Notice>
        <button type="button" className="btn btn-ghost" onClick={() => desktopResource.refresh()}>{t("claudeDesktop.retry")}</button>
      </div>
    );
  }
  if (!data || !profile) return null;

  const defaultRoute = roleValue(profile, effectiveDefaults, "opus");
  const quickRoute = roleValue(profile, effectiveDefaults, "haiku");
  const haikuEmpty = familySize(models, profile, "haiku") === 0;
  const noneVisible = visibilityCounts(models, visibility).selected === 0 && models.some(model => model.available);
  // Saved but not yet written: Desktop's list differs from what the saved selection produces.
  const savedPreview = Array.isArray(data.rendered) ? applyPreview(desiredDesktopList(data.rendered, savedVisibility), status?.appliedModels ?? null) : null;
  const pendingApply = effectiveMode === "gateway" && !!savedPreview && (savedPreview.added.length > 0 || savedPreview.removed.length > 0);

  return (
    <>
      <div className="claude-desktop-toolbar">
        <p className="claude-panel-lead">{t("claudeDesktop.subtitle", { port: data.port })}</p>
      </div>

      <ClaudeDesktopModePicker
        disabled={pending !== null || !modePickable}
        modePickable={modePickable}
        modeKnown={modeKnown}
        selectedMode={selectedMode}
        effectiveMode={effectiveMode}
        modeDirty={modeDirty}
        onChoose={mode => dispatch({ type: "mode-chosen", mode })}
      />

      <ClaudeDesktopStatusBar
        apiBase={apiBase}
        status={status}
        statusFailed={statusFailed}
        effectiveMode={effectiveMode}
        pendingApply={pendingApply}
        dirty={dirty}
        noneVisible={noneVisible}
        modeDirty={modeDirty}
        pending={pending}
        onSave={applyAfter => void save(applyAfter)}
        onRefreshStatus={() => statusResource.refresh()}
      />
      {status?.riskWarning && selectedMode !== "first-party" && <p className="claude-mode-risk" role="note">{t("claudeDesktop.mode.firstPartyRisk")}</p>}

      <div className="sr-only" aria-live="polite" aria-atomic="true">{announcement}</div>
      {message && <Notice tone={message.tone}>{message.text}</Notice>}
      {loadState.showError && <Notice tone="err">{t("claudeDesktop.loadFail")}</Notice>}
      {statusFailed && status && <Notice tone="err">{t("claudeDesktop.loadFail")}</Notice>}

      {effectiveMode === "first-party" && (
        status?.firstParty?.picker && (
          <ClaudeDesktopPicker
            key={`${status.firstParty.picker.reason}:${status.firstParty.picker.desired}:${status.firstParty.picker.effective}:${status.firstParty.picker.models}:${status.firstParty.picker.hint ?? ""}`}
            apiBase={apiBase}
            picker={status.firstParty.picker}
            pickerReason={status.firstParty.pickerReason}
            pickerFailurePort={status.firstParty.pickerFailurePort}
            onUpdated={() => void statusResource.refresh()}
          />
        )
      )}

      {effectiveMode === "first-party" && (
        <ClaudeFirstPartyBindings
          apiBase={apiBase}
          bindings={firstPartyBindings}
          suggestions={pickerSuggestions}
          models={models}
          onSaved={next => {
            setBindingsOverride(next);
            void statusResource.refresh();
          }}
        />
      )}

      {models.length === 0 && (
        <EmptyState title={t("claudeDesktop.emptyTitle")}>{t("claudeDesktop.emptyHint")}</EmptyState>
      )}

      {models.length > 0 && (
        <ClaudeDesktopRoles
          models={models}
          defaultRoute={defaultRoute}
          quickRoute={quickRoute}
          haikuEmpty={haikuEmpty}
          effectiveMode={effectiveMode}
          disabled={pending !== null}
          onMove={moveModel}
        />
      )}

      <ClaudeDesktopModelList
        data={data}
        models={models}
        profile={profile}
        visibility={visibility}
        appliedModels={effectiveMode === "gateway" ? status?.appliedModels ?? null : null}
        defaultRoute={defaultRoute}
        quickRoute={quickRoute}
        disabled={pending !== null}
        onVisibility={next => dispatch({ type: "visibility-edited", visibility: next })}
        onRemoveUnavailable={removeUnavailable}
        onImported={imported => dispatch({ type: "profile-imported", profile: imported })}
        onNotice={(nextAnnouncement, nextMessage) => {
          if (nextMessage) dispatch({ type: "message-set", message: nextMessage });
          dispatch({ type: "announced", announcement: nextAnnouncement });
        }}
      />

      <ClaudeDesktopAdvancedLanes
        profile={profile}
        models={models}
        modelsByFamily={modelsByFamily}
        effectiveDefaults={effectiveDefaults}
        destinations={destinations}
        collapsedFamilies={collapsedFamilies}
        disabled={pending !== null}
        onToggleFamily={toggleFamily}
        onMove={moveModel}
        onSetDefault={(route, family) => dispatch({
          type: "profile-edited",
          update: current => ({ ...current, defaults: { ...current.defaults, [family]: route } }),
        })}
        onDestination={(route, family) => dispatch({ type: "destination-chosen", route, family })}
        onRemoveUnavailable={removeUnavailable}
      />
    </>
  );
}
