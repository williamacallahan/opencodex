import type { AnthropicInstanceId } from "../../../../src/providers/anthropic-instance-id";
/**
 * Opt-in Anthropic OAuth account pool controls (#294).
 * Experimental. The conditions it is meant for are static helper text next to the toggle,
 * with the selection details behind a disclosure: the notice describes how to use the pool,
 * so it is not announced as a live alert. Load and save failures keep their own messages.
 */
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef } from "react";
import { useT } from "../../i18n/shared";
import { getPoolSettings, putPoolSettings, PoolSettingsSaveStateUnknownError } from "../../pool-settings";
import { isApiTargetCaptureCurrent, targetFetch } from "../../api";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import "../../styles/anthropic-native-messages.css";
import {
  DEFAULT_ACCOUNT_POOL_QUOTA_WINDOW,
  DEFAULT_ACCOUNT_POOL_STICKY_LIMIT,
  DEFAULT_ACCOUNT_POOL_STRATEGY,
  normalizeAccountPoolQuotaWindow,
  normalizeAccountPoolStickyLimit,
  normalizeAccountPoolStrategy,
  type AccountPoolQuotaWindow,
  type AccountPoolStrategy,
} from "../../account-pool-strategy";
import {
  INITIAL_POOL_CARD_STATE,
  QUOTA_WINDOW_LABEL_KEYS,
  poolCardReducer,
  type PoolState,
} from "./anthropic-pool-card-state";
import AnthropicPoolTuning from "./AnthropicPoolTuning";

/** The public guide section that explains pool selection, failover and its limits. */
const ANTHROPIC_POOL_GUIDE_URL = "https://opencodex.me/guides/claude-code/#claude-oauth-account-pool-experimental";

/**
 * The enabled status line names only what the selected strategy actually reads
 * (src/oauth/anthropic-routing.ts). Round-robin rotates new sessions and refusal recovery
 * through the ring and reads no usage, threshold or window. Fill-first drains the active
 * account to its threshold in the window, then advances in stable order; at threshold 0 it
 * stays until cooldown or sign-in. Quota keeps a healthy active account under the threshold
 * and otherwise, and during recovery, picks the lowest usage in the window.
 */
function enabledStatus(
  t: ReturnType<typeof useT>,
  strategy: AccountPoolStrategy,
  threshold: number,
  quotaWindow: AccountPoolQuotaWindow,
): string {
  const window = t(QUOTA_WINDOW_LABEL_KEYS[quotaWindow]);
  if (strategy === "round-robin") return t("anthropicPool.enabledRoundRobinDesc");
  if (strategy === "fill-first") {
    return threshold === 0
      ? t("anthropicPool.enabledFillFirstNoThresholdDesc")
      : t("anthropicPool.enabledFillFirstDesc", { threshold, window });
  }
  return threshold === 0
    ? t("anthropicPool.enabledNoProactiveDesc", { window })
    : t("anthropicPool.enabledDesc", { threshold, window });
}

export default function AnthropicAccountPoolSettings({
  apiBase,
  targetKey,
  provider = "anthropic",
  accountCount,
  onThresholdChange,
}: {
  apiBase: string;
  targetKey?: string;
  provider?: AnthropicInstanceId;
  accountCount: number;
  onThresholdChange?: (threshold: number) => void;
}) {
  const t = useT();
  // The card's render owns the target for its save.
  const renderCapture = useRenderTargetCapture(apiBase, targetKey);
  const [{ state, draft, stickyDraft, saving, error, loadError, warning, reloadRequired, reloadVersion, reloading }, dispatch] =
    useReducer(poolCardReducer, INITIAL_POOL_CARD_STATE);
  const onThresholdChangeRef = useRef(onThresholdChange);
  const mountedRef = useRef(true);
  const apiBaseRef = useRef(apiBase);
  const providerRef = useRef(provider);
  const saveAbortRef = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      saveAbortRef.current?.abort();
      saveAbortRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    onThresholdChangeRef.current = onThresholdChange;
    apiBaseRef.current = apiBase;
    providerRef.current = provider;
  }, [apiBase, provider, onThresholdChange]);

  useEffect(() => {
    let cancelled = false;
    const ac = new AbortController();
    // Promise chain rather than async/await: every setter then lives in a `.then`
    // callback guarded by the same `cancelled` flag, which is the shape static analysis
    // (react-doctor no-set-state-after-await-in-effect) can actually verify. The
    // behaviour is unchanged — the guard and the abort controller were already here.
    //
    // Deferred by a microtask, not a timer: a timer had to be cancelled in cleanup, so a
    // mount-then-unmount dropped the request entirely. The abort controller already covers
    // in-flight cancellation, which is the part that actually needs to be cancellable.
    void Promise.resolve()
      // Through the shared pool client, which speaks the one contract every kind answers on.
      .then(() => getPoolSettings(apiBase, provider, (input, init) => fetch(input, init), { signal: ac.signal }))
      .then(settings => {
        if (!settings) throw new Error("load");
        return settings;
      })
      .then(json => {
        if (cancelled) return;
        const nextThreshold = typeof json.autoSwitchThreshold === "number" ? json.autoSwitchThreshold : 80;
        const nextSticky = normalizeAccountPoolStickyLimit(json.stickyLimit);
        dispatch({
          type: "loaded",
          state: {
            enabled: json.enabled === true,
            threshold: nextThreshold,
            strategy: normalizeAccountPoolStrategy(json.strategy),
            stickyLimit: nextSticky,
            quotaWindow: normalizeAccountPoolQuotaWindow(json.quotaWindow),
            nativeMessages: json.nativeMessages === true,
          },
        });
        onThresholdChangeRef.current?.(nextThreshold);
      })
      .catch(() => {
        if (cancelled || ac.signal.aborted) return;
        dispatch({ type: "loadFailed" });
      });
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [apiBase, provider, reloadVersion]);

  const save = useCallback(async (next: PoolState) => {
    const requestApiBase = apiBase;
    const requestProvider = provider;
    const capture = renderCapture;
    saveAbortRef.current?.abort();
    const controller = new AbortController();
    saveAbortRef.current = controller;
    const currentRequest = () => mountedRef.current && apiBaseRef.current === requestApiBase && providerRef.current === requestProvider
      && saveAbortRef.current === controller && !controller.signal.aborted;
    const previousState = state;
    dispatch({ type: "saveStarted" });
    try {
      // The client owns the field mapping: `threshold` becomes `autoSwitchThreshold` and the
      // provider is always sent, so no call site can forget either.
      const json = await putPoolSettings(requestApiBase, requestProvider, {
        enabled: next.enabled,
        threshold: next.threshold,
        strategy: next.strategy,
        stickyLimit: next.stickyLimit,
        quotaWindow: next.quotaWindow,
        nativeMessages: next.nativeMessages,
      }, (input, init) => targetFetch(capture, input, init), { signal: controller.signal });
      if (!currentRequest() || !isApiTargetCaptureCurrent(capture)) return;
      if (!json) throw new Error("save");
      const savedThreshold = typeof json.autoSwitchThreshold === "number" ? json.autoSwitchThreshold : next.threshold;
      const savedStrategy = normalizeAccountPoolStrategy(json?.strategy ?? next.strategy);
      const savedSticky = normalizeAccountPoolStickyLimit(json?.stickyLimit ?? next.stickyLimit);
      const savedWindow = normalizeAccountPoolQuotaWindow(json?.quotaWindow ?? next.quotaWindow);
      dispatch({
        type: "saved",
        state: {
          enabled: json.enabled ?? next.enabled,
          threshold: savedThreshold,
          strategy: savedStrategy,
          stickyLimit: savedSticky,
          quotaWindow: savedWindow,
          nativeMessages: json.nativeMessages === true,
        },
        warning: json.warning === "config_bookkeeping_failed",
      });
      onThresholdChangeRef.current?.(savedThreshold);
    } catch (failure) {
      if (!currentRequest()) return;
      if (failure instanceof PoolSettingsSaveStateUnknownError) {
        dispatch({ type: "saveStateUnknown" });
        return;
      }
      dispatch({ type: "saveFailed", message: t("anthropicPool.saveFailed"), previous: previousState });
    } finally {
      // Unmount clears the ref and a newer save replaces it, so owning it implies this card still
      // shows the request's target (the parent keys the card by target).
      if (saveAbortRef.current === controller) {
        saveAbortRef.current = null;
        dispatch({ type: "saveSettled" });
      }
    }
  }, [apiBase, provider, renderCapture, state, t]);

  const enabled = state?.enabled === true;
  const threshold = state?.threshold ?? 80;
  const strategy = state?.strategy ?? DEFAULT_ACCOUNT_POOL_STRATEGY;
  const stickyLimit = state?.stickyLimit ?? DEFAULT_ACCOUNT_POOL_STICKY_LIMIT;
  const quotaWindow = state?.quotaWindow ?? DEFAULT_ACCOUNT_POOL_QUOTA_WINDOW;
  const nativeMessages = state?.nativeMessages ?? true;
  // The window is inert ONLY under round-robin, which never scores a usage bar at any stage.
  //
  // A 0 threshold is not inertness: it disables PROACTIVE usage-based switching, but
  // new-session selection and 429 recovery still consult the configured window (see
  // pickLowestUsage / rotateAnthropicAccountOn429). Treating fill-first + threshold 0 as
  // inert told operators the window had no effect when it still governed two routing stages.
  const quotaWindowInert = strategy === "round-robin";
  const loading = reloading || (state === null && !loadError && !reloadRequired);
  // Always allow turning the pool off; only block enabling when fewer than 2 accounts.
  const controlsDisabled = loading || saving || loadError || reloadRequired;
  const toggleDisabled = controlsDisabled || (!enabled && accountCount < 2);

  return (
    <div className="card anthropic-pool-card" aria-busy={loading || saving}>
      <div className="card-row" style={{ alignItems: "flex-start", gap: 12 }}>
        <div style={{ flex: 1 }}>
          <strong>{t("anthropicPool.title")}</strong>
          <div className="card-sub" style={{ marginTop: 4 }}>
            {reloadRequired
              ? t("anthropicPool.saveStateUnknown")
              : loadError
              ? t("anthropicPool.loadFailed")
              : loading
                ? t("common.loading")
                : enabled
                  ? enabledStatus(t, strategy, threshold, quotaWindow)
                  : t("anthropicPool.disabledDesc")}
          </div>
        </div>
        <button
          type="button"
          className={`toggle ${enabled ? "on" : ""}`}
          disabled={toggleDisabled}
          aria-pressed={reloadRequired ? undefined : enabled}
          aria-label={t("anthropicPool.title")}
          title={enabled ? t("anthropicPool.on") : t("anthropicPool.off")}
          onClick={() => {
            void save({
              enabled: !enabled,
              threshold,
              strategy,
              stickyLimit,
              quotaWindow,
              nativeMessages,
            });
          }}
        >
          <span className="toggle-knob" />
        </button>
      </div>

      <p className="card-sub anthropic-pool-card__notice">
        {t("anthropicPool.experimentalWarning")}
      </p>

      {accountCount < 2 && (
        <div className="card-sub" style={{ marginTop: 8 }}>{t("anthropicPool.needTwoAccounts")}</div>
      )}

      <details className="anthropic-pool-card__details">
        <summary>{t("anthropicPool.detailsSummary")}</summary>
        <p>{t("anthropicPool.detailsEnabling")}</p>
        <p>{t("anthropicPool.detailsFailover")}</p>
        <p>{t("anthropicPool.detailsActivity")}</p>
        <label className="anthropic-pool-card__native-messages">
          <input
            type="checkbox"
            checked={state ? nativeMessages : false}
            disabled={controlsDisabled || !state}
            aria-label={t("anthropicPool.nativeMessagesLabel")}
            aria-describedby="anthropic-pool-native-messages-help"
            onChange={(event) => {
              void save({ enabled, threshold, strategy, stickyLimit, quotaWindow, nativeMessages: event.target.checked });
            }}
          />
          <span className="anthropic-pool-card__native-messages-copy">
            <span className="field-label">{t("anthropicPool.nativeMessagesLabel")}</span>
            <span id="anthropic-pool-native-messages-help" className="card-sub">{t("anthropicPool.nativeMessagesHelp")}</span>
          </span>
        </label>
        <p>
          <a href={ANTHROPIC_POOL_GUIDE_URL} target="_blank" rel="noreferrer">{t("anthropicPool.detailsGuide")}</a>
        </p>
      </details>

      {enabled && state && (
        <AnthropicPoolTuning
          state={state}
          draft={draft}
          stickyDraft={stickyDraft}
          controlsDisabled={controlsDisabled}
          quotaWindowInert={quotaWindowInert}
          save={save}
          dispatch={dispatch}
        />
      )}

      {reloadRequired && (
        <div role="alert" className="anthropic-pool-card__save-warning">
          <p>{t("anthropicPool.saveStateUnknown")}</p>
          {loadError && <p>{t("anthropicPool.loadFailed")}</p>}
          <button type="button" className="btn btn-ghost btn-sm" disabled={reloading} onClick={() => {
            dispatch({ type: "reloadRequested" });
          }}>{t("anthropicPool.reloadSettings")}</button>
        </div>
      )}
      {warning && (
        <div role="status" className="anthropic-pool-card__save-warning">{t("anthropicPool.saveWarning")}</div>
      )}
      {error && (
        <div role="alert" className="card-sub" style={{ marginTop: 8, color: "var(--danger, #c44)" }}>
          {error}
        </div>
      )}
    </div>
  );
}
