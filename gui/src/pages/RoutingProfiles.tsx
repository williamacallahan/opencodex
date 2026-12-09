import { useCallback, useEffect, useReducer, useRef } from "react";
import {
  modelOptionsForProvider,
  newRoutingProfileDraft,
  routingProfilePutBody,
  routingProfileResponseError,
  routingProfileResponseSucceeded,
  type RoutingProfileDraft,
  type RoutingProfileDto,
} from "../routing-profile-editor-data";
import { readJsonIfOk } from "../fetch-json";
import { Notice } from "../ui";
import { confirmAction } from "../action-dialogs";
import { useI18n } from "../i18n/shared";
import RoutingAnalyticsPanel from "../components/RoutingAnalyticsPanel";
import RoutingDryRunPanel from "../components/RoutingDryRunPanel";
import RoutingProfileList from "../components/RoutingProfileList";
import RoutingProfileFields from "../components/RoutingProfileFields";
import { loadRoutingSnapshot } from "./routing-profiles-load";
import { INITIAL_ROUTING_STATE, routingPageReducer } from "./routing-profiles-state";
import { useRoutingDryRun } from "./use-routing-dry-run";

export default function RoutingProfiles({
  apiBase,
  active = true,
  onCountChange,
}: {
  apiBase: string;
  /**
   * False while this panel is mounted but hidden behind another Models tab. Defaults
   * true so a direct render (tests) behaves like a visible panel.
   */
  active?: boolean;
  /** Reports the profile count up to the tab strip. */
  onCountChange?: (count: number) => void;
}) {
  const { t } = useI18n();
  const [state, dispatch] = useReducer(routingPageReducer, INITIAL_ROUTING_STATE);
  const { profiles, loaded, analytics, providerNames, models, loadError, selected, draft, status, saving, catalogSuites, catalogError } = state;
  const { state: dryRun, clearDryRun, setContext, setFlag, runDryRun } = useRoutingDryRun(apiBase, selected, t);
  /** Read only when a draft is created or a candidate changes, so it never needs to redraw the panel. */
  const providerDefaultsRef = useRef<Record<string, string>>({});
  const selectedRef = useRef<RoutingProfileDto | null>(null);
  const loadGenerationRef = useRef(0);
  /** Owned by `load` so every entry point — mount, Retry, save, delete — is cancellable. */
  const loadAbortRef = useRef<AbortController | null>(null);
  /*
   * Cancelling in-flight work is not enough on its own. A save or delete can resolve
   * AFTER the panel is hidden or unmounted and then call `load()`, which would open a
   * fresh controller and four requests that the deactivation effect has already run
   * past — and whose generation is current, so its writes would land in a panel nobody
   * is looking at. `load` checks this before it starts anything.
   */
  const loadEnabledRef = useRef(true);
  /** Latest tab-strip callback, so `load` reports without re-running when the parent passes a new function. */
  const onCountChangeRef = useRef(onCountChange);
  useEffect(() => {
    onCountChangeRef.current = onCountChange;
  }, [onCountChange]);

  /*
   * Stop loading and cancel whatever is running.
   *
   * A stable callback rather than inline cleanup: reading the refs at cleanup time is
   * the point — whatever load is in flight NOW is what must be cancelled, and the
   * generation has to move past the value that load captured. Inline, that reads as a
   * stale-ref mistake to both the linter and the next reader. Naming it says the
   * latest-value read is deliberate, and it works for deactivation and unmount alike.
   */
  const cancelActiveLoad = useCallback(() => {
    loadEnabledRef.current = false;
    loadAbortRef.current?.abort();
    loadGenerationRef.current++;
  }, []);

  const notify = useCallback((message: string, ok: boolean) => {
    dispatch({ type: "status-set", status: { message, ok } });
  }, []);

  useEffect(() => {
    if (!status?.ok) return;
    const timer = window.setTimeout(() => dispatch({ type: "status-set", status: null }), 5000);
    return () => window.clearTimeout(timer);
  }, [status]);

  const selectProfile = useCallback((profile: RoutingProfileDto | null) => {
    selectedRef.current = profile;
    dispatch({ type: "profile-selected", profile });
    clearDryRun();
  }, [clearDryRun]);

  const load = useCallback(async (preferredId?: string) => {
    if (!loadEnabledRef.current) return;
    /*
     * `load` owns the controller, not the effect that happens to call it.
     *
     * There are four entry points — the mount effect, Retry, post-save, and
     * post-delete — so an effect-local controller would cancel only the first and let
     * a Retry or a mutation reload keep running after the tab hides. Generation
     * invalidation stops the state write but not the network work.
     */
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const { signal } = controller;
    const generation = ++loadGenerationRef.current;
    dispatch({ type: "load-started" });
    try {
      const snapshot = await loadRoutingSnapshot(
        apiBase,
        signal,
        () => selectedRef.current?.id ?? null,
        preferredId,
        () => generation !== loadGenerationRef.current,
      );
      if (!snapshot) return;
      const current = selectedRef.current;
      const { selected: refreshed, providerDefaults, providerNames: nextProviderNames, ...loadedState } = snapshot;
      selectedRef.current = refreshed;
      providerDefaultsRef.current = providerDefaults;
      dispatch({ type: "loaded", selected: refreshed, providerNames: nextProviderNames, ...loadedState });
      onCountChangeRef.current?.(snapshot.profiles.length);
      if (!current || !refreshed || current.id !== refreshed.id || current.revision !== refreshed.revision) {
        clearDryRun();
      }
    } catch (error) {
      if (generation !== loadGenerationRef.current) return;
      // An aborted supersede or deactivate is not a failure worth showing.
      if (signal.aborted) return;
      dispatch({ type: "load-failed", error: error instanceof Error ? error.message : String(error) });
    } finally {
      // Clear only if this request still owns the ref; a newer load may have replaced it.
      if (loadAbortRef.current === controller) loadAbortRef.current = null;
    }
  }, [apiBase, clearDryRun]);

  useEffect(() => {
    if (!active) {
      // Hidden: stop new loads, cancel work in flight, and invalidate its generation so
      // a late resolve cannot write into a panel nobody is looking at.
      cancelActiveLoad();
      return;
    }
    loadEnabledRef.current = true;
    const timer = window.setTimeout(() => void load(), 0);
    // Unmounting counts too — leaving Models entirely must not strand a request.
    return () => {
      window.clearTimeout(timer);
      cancelActiveLoad();
    };
  }, [active, cancelActiveLoad, load]);

  const defaultModelFor = (provider: string) => providerDefaultsRef.current[provider]
    ?? modelOptionsForProvider(models, provider)[0]?.id
    ?? "";

  const startCreate = () => {
    const firstProvider = providerNames[0] ?? "";
    selectedRef.current = null;
    dispatch({ type: "draft-started", draft: newRoutingProfileDraft(firstProvider, defaultModelFor(firstProvider)) });
    clearDryRun();
  };

  const cancelEdit = () => {
    if (selected) {
      dispatch({ type: "edit-cancelled" });
      return;
    }
    selectProfile(profiles[0] ?? null);
  };

  const editDraft = useCallback((update: (current: RoutingProfileDraft) => RoutingProfileDraft) => {
    dispatch({ type: "draft-edited", update });
  }, []);

  /** One write to the profile API: surface a failed response, then reload and confirm. */
  const submitMutation = async (send: () => Promise<Response>, afterOk: () => Promise<void>) => {
    dispatch({ type: "saving-set", saving: true });
    dispatch({ type: "status-set", status: null });
    try {
      const response = await send();
      const data = await readJsonIfOk<unknown>(response);
      if (!response.ok) {
        const errorBody = await response.json().catch(() => null) as unknown;
        notify(routingProfileResponseError(errorBody) ?? t("routing.loadFailed"), false);
        return;
      }
      if (!routingProfileResponseSucceeded(data)) {
        notify(routingProfileResponseError(data) ?? t("routing.loadFailed"), false);
        return;
      }
      await afterOk();
      notify(t("common.ok"), true);
    } catch (error) {
      notify(error instanceof Error ? error.message : t("routing.loadFailed"), false);
    } finally {
      dispatch({ type: "saving-set", saving: false });
    }
  };

  const saveProfile = async () => {
    if (!draft || saving) return;
    let savedId: string | undefined;
    await submitMutation(
      () => {
        const body = routingProfilePutBody(draft, selected ? "update" : "create", selected?.revision);
        savedId = body.id;
        return fetch(`${apiBase}/api/routing-profiles`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      },
      () => load(savedId),
    );
  };

  const removeProfile = async () => {
    if (!selected || saving) return;
    if (!(await confirmAction({ message: t("routing.removeConfirm", { id: selected.id }), confirmLabel: t("common.remove"), tone: "danger" }))) return;
    await submitMutation(
      () => fetch(
        `${apiBase}/api/routing-profiles?id=${encodeURIComponent(selected.id)}`,
        { method: "DELETE" },
      ),
      async () => {
        selectedRef.current = null;
        await load();
      },
    );
  };

  return (
    <div className="page" data-page="routing">
      {/*
        Embedded as a Models tab, so the page title and subtitle belong to the shell.
        Rendering them here too put "Routing Intelligence (beta)" and its description on
        screen twice — visible the moment the panel was opened in a browser, invisible to
        every static gate. The actions stay; a heading cannot carry buttons, so they sit
        in a plain toolbar row.
      */}
      <div className="row" style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginBottom: 12 }}>
        <button type="button" className="btn btn-primary btn-sm" onClick={startCreate}>
          <span aria-hidden="true">+</span> {t("routing.createProfile")}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load()}>{t("common.retry")}</button>
      </div>

      {loadError ? <Notice tone="err">{t("routing.loadFailed")}: {loadError}</Notice> : null}
      {status ? <Notice tone={status.ok ? "ok" : "err"}>{status.message}</Notice> : null}
      {loaded && !loadError && profiles.length === 0 && !draft ? <p className="muted">{t("routing.empty")}</p> : null}

      <RoutingProfileList profiles={profiles} selectedId={selected?.id ?? null} onSelect={selectProfile} />

      {draft ? (
        <form
          className="panel"
          style={{ marginTop: 14, display: "flex", flexDirection: "column", gap: 16 }}
          onSubmit={event => {
            event.preventDefault();
            void saveProfile();
          }}
        >
          <RoutingProfileFields
            draft={draft}
            selected={selected}
            providerNames={providerNames}
            models={models}
            defaultModelFor={defaultModelFor}
            catalogSuites={catalogSuites}
            catalogError={catalogError}
            onDraft={editDraft}
          />

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? t("common.saving") : t("common.save")}
            </button>
            <button type="button" className="btn btn-ghost" disabled={saving} onClick={cancelEdit}>
              {t("common.cancel")}
            </button>
            {selected ? (
              <button type="button" className="btn btn-ghost" disabled={saving} onClick={() => void removeProfile()}>
                {t("common.remove")}
              </button>
            ) : null}
          </div>
        </form>
      ) : null}

      {/* A dry-run form is dead weight until an existing profile is selected to evaluate. */}
      {selected && (
      <div className="panel" style={{ marginTop: 14, display: "flex", flexDirection: "column", gap: 10 }}>
        <RoutingDryRunPanel
          context={dryRun.context}
          tools={dryRun.tools}
          image={dryRun.image}
          structured={dryRun.structured}
          result={dryRun.result}
          error={dryRun.error}
          running={dryRun.running}
          onContext={setContext}
          onFlag={setFlag}
          onRun={() => void runDryRun()}
        />
      </div>

      )}
      {profiles.length > 0 && (
      <div className="panel" style={{ marginTop: 14, display: "flex", flexDirection: "column", gap: 10 }}>
        <RoutingAnalyticsPanel analytics={analytics} />
      </div>
      )}
    </div>
  );
}
