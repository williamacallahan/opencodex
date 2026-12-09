import { putCodexPoolStrategy } from "../pool-settings";
import { useCallback, useEffect, useReducer, useRef } from "react";
import { useT } from "../i18n/shared";
import {
  DEFAULT_ACCOUNT_POOL_STICKY_LIMIT,
  normalizeAccountPoolStickyLimit,
  normalizeAccountPoolStrategy,
  parseAccountPoolStickyLimitDraft,
  type AccountPoolStrategy,
} from "../account-pool-strategy";
import AccountPoolStrategyControls from "./AccountPoolStrategyControls";
import type { CodexAccountLoadObserver } from "../hooks/useCodexAccountPool";
import { INITIAL_POOL_STRATEGY_STATE, poolStrategyReducer } from "./codex-pool-strategy-state";

/**
 * Extract normalized strategy, sticky limit, and optional autoSwitchThreshold from an active-response payload.
 */
function strategyFieldsFromActive(value: unknown): {
  strategy: AccountPoolStrategy;
  stickyLimit: number;
  threshold?: number;
} | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (!("accountPoolStrategy" in row) && !("accountPoolStickyLimit" in row) && !("autoSwitchThreshold" in row)) return null;
  const threshold = typeof row.autoSwitchThreshold === "number" ? row.autoSwitchThreshold : undefined;
  return {
    strategy: normalizeAccountPoolStrategy(row.accountPoolStrategy),
    stickyLimit: normalizeAccountPoolStickyLimit(row.accountPoolStickyLimit),
    threshold,
  };
}

/**
 * Codex account-pool rotation strategy controls.
 * Prefers the shared /active read from the account-pool controller (no blocked wait).
 * Falls back to its own GET only when no shared observer is wired.
 */
export default function CodexPoolStrategySetting({
  apiBase,
  subscribeLoadObserver,
  readLastActive,
  onStrategyResolved,
  threshold: propThreshold,
}: {
  apiBase: string;
  subscribeLoadObserver?: (observer: CodexAccountLoadObserver) => () => void;
  readLastActive?: () => unknown;
  onStrategyResolved?: (strategy: AccountPoolStrategy) => void;
  threshold?: number;
}) {
  const t = useT();
  const [{ strategy, stickyDraft, serverThreshold, hydrated, loadError, error, saving }, dispatch] = useReducer(
    poolStrategyReducer, INITIAL_POOL_STRATEGY_STATE);
  // The committed limit is read only by handlers; the draft is what the input shows.
  const stickyLimitRef = useRef(DEFAULT_ACCOUNT_POOL_STICKY_LIMIT);
  const hydratedRef = useRef(false);
  const savingRef = useRef(false);
  /** Set when an /active read arrives mid-save; triggers one post-save refresh. */
  const deferredActiveRefreshRef = useRef(false);
  const revisionRef = useRef(0);

  const applyServer = useCallback((json: {
    accountPoolStrategy?: unknown;
    accountPoolStickyLimit?: unknown;
    autoSwitchThreshold?: unknown;
  }) => {
    const nextStrategy = normalizeAccountPoolStrategy(json.accountPoolStrategy);
    const nextSticky = normalizeAccountPoolStickyLimit(json.accountPoolStickyLimit);
    onStrategyResolved?.(nextStrategy);
    stickyLimitRef.current = nextSticky;
    hydratedRef.current = true;
    dispatch({
      type: "serverApplied",
      strategy: nextStrategy,
      stickyLimit: nextSticky,
      threshold: typeof json.autoSwitchThreshold === "number" ? json.autoSwitchThreshold : undefined,
    });
  }, [onStrategyResolved]);

  const applyActivePayload = useCallback((value: unknown) => {
    const fields = strategyFieldsFromActive(value);
    if (!fields) return;
    applyServer({
      accountPoolStrategy: fields.strategy,
      accountPoolStickyLimit: fields.stickyLimit,
      autoSwitchThreshold: fields.threshold,
    });
  }, [applyServer]);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${apiBase}/api/codex-auth/active`);
      if (!res.ok) throw new Error("load");
      const payload = await res.json() as {
        accountPoolStrategy?: unknown;
        accountPoolStickyLimit?: unknown;
        autoSwitchThreshold?: unknown;
      };
      // A save started while this GET was in flight — retry once after it settles.
      if (savingRef.current) {
        deferredActiveRefreshRef.current = true;
        return;
      }
      applyServer(payload);
    } catch {
      if (!savingRef.current) dispatch({ type: "loadFailed" });
    }
  }, [apiBase, applyServer]);

  const scheduleDeferredActiveRefresh = useCallback(() => {
    if (!deferredActiveRefreshRef.current) return;
    deferredActiveRefreshRef.current = false;
    queueMicrotask(() => {
      if (savingRef.current) {
        deferredActiveRefreshRef.current = true;
        return;
      }
      void load();
    });
  }, [load]);

  // Shared /active observer (preferred): same payload the pool already fetched.
  // Ignore stale polls that started before a PUT bumped revision; mid-save reads
  // arm one post-save /active refresh instead of being dropped forever.
  // Replay readLastActive on subscribe so late mounts hydrate without waiting a poll.
  useEffect(() => subscribeLoadObserver?.({
    beginActiveRead: () => revisionRef.current,
    acceptActiveRead: (value, startedRevision) => {
      if (startedRevision !== revisionRef.current) return;
      if (savingRef.current) {
        deferredActiveRefreshRef.current = true;
        return;
      }
      applyActivePayload(value);
    },
    rejectActiveRead: () => {
      if (!hydratedRef.current) dispatch({ type: "loadFailed" });
    },
  }), [subscribeLoadObserver, applyActivePayload]);
  useEffect(() => {
    if (!subscribeLoadObserver || savingRef.current || !readLastActive) return;
    applyActivePayload(readLastActive());
  }, [subscribeLoadObserver, applyActivePayload, readLastActive]);

  useEffect(() => {
    if (!readLastActive || subscribeLoadObserver) return;
    if (savingRef.current) return;
    applyActivePayload(readLastActive());
  }, [readLastActive, applyActivePayload, subscribeLoadObserver]);

  // Standalone fallback when no shared controller observer is wired (keeps tests without observer green).
  useEffect(() => {
    if (subscribeLoadObserver) return;
    // Not a synchronous cascade: load() reaches `await fetch(...)` before it touches any
    // setter, so state never updates during this effect's own render pass.
    // eslint-disable-next-line react-hooks/set-state-in-effect, react/react-compiler
    void load();
  }, [load, subscribeLoadObserver]);

  const save = async (next: {
    strategy?: AccountPoolStrategy;
    stickyLimit?: number;
  }) => {
    if (savingRef.current) return;
    const previousStrategy = strategy;
    const previousSticky = stickyLimitRef.current;
    if (next.strategy !== undefined) onStrategyResolved?.(next.strategy);
    if (next.stickyLimit !== undefined) stickyLimitRef.current = next.stickyLimit;
    savingRef.current = true;
    dispatch({ type: "saveStarted", strategy: next.strategy, stickyLimit: next.stickyLimit });
    revisionRef.current += 1;
    try {
      const result = await putCodexPoolStrategy(apiBase, next);
      revisionRef.current += 1;
      if (result.ok) {
        onStrategyResolved?.(result.strategy);
        stickyLimitRef.current = result.stickyLimit;
        hydratedRef.current = true;
        dispatch({ type: "saveAcknowledged", strategy: result.strategy, stickyLimit: result.stickyLimit });
      } else {
        onStrategyResolved?.(previousStrategy);
        stickyLimitRef.current = previousSticky;
        dispatch({
          type: "saveRejected",
          message: t("accountPool.strategyUpdateFailed"),
          strategy: previousStrategy,
          stickyLimit: previousSticky,
        });
      }
    } finally {
      savingRef.current = false;
      dispatch({ type: "saveSettled" });
      scheduleDeferredActiveRefresh();
    }
  };

  // Block writes until /active confirms — defaults paint for CLS but must not overwrite server state.
  const controlsDisabled = saving || loadError || !hydrated;

  return (
    <div className="card account-pool-strategy-card" aria-busy={saving || (!hydrated && !loadError)}>
      {/*
        The title and description now live in the setting row itself, so the card no longer
        repeats them above an unnamed select. Only the load failure still needs its own line:
        there is no row to attach it to when the controls are replaced by a retry button.
      */}
      {loadError && (
        <div className="card-sub" role="alert">{t("accountPool.strategyLoadFailed")}</div>
      )}
      {loadError && (
        <button type="button" className="btn btn-ghost btn-sm account-pool-strategy-card__retry" onClick={() => { void load(); }}>
          {t("common.retry")}
        </button>
      )}
      {!loadError && (
        <AccountPoolStrategyControls
          codex
          strategy={strategy}
          threshold={propThreshold !== undefined ? propThreshold : serverThreshold}
          stickyDraft={stickyDraft}
          disabled={controlsDisabled}
          strategySelectId="codex-pool-strategy"
          stickyInputId="codex-pool-sticky-limit"
          onStrategyChange={(next) => {
            if (controlsDisabled || next === strategy) return;
            void save({ strategy: next });
          }}
          onStickyDraftChange={draftValue => dispatch({ type: "stickyDraftEdited", draft: draftValue })}
          onStickyCommit={(nextDraft) => {
            if (controlsDisabled) return;
            const parsed = parseAccountPoolStickyLimitDraft(nextDraft ?? stickyDraft);
            if (parsed === null) {
              dispatch({ type: "stickyDraftInvalid", restored: stickyLimitRef.current, message: t("accountPool.stickyLimitInvalid") });
              return;
            }
            if (parsed === stickyLimitRef.current) {
              dispatch({ type: "stickyDraftUnchanged", parsed });
              return;
            }
            void save({ stickyLimit: parsed });
          }}
        />
      )}
      {error && (
        <div role="alert" className="card-sub account-pool-strategy-card__error">
          {error}
        </div>
      )}
    </div>
  );
}
