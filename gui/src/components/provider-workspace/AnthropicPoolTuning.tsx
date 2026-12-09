import type { Dispatch } from "react";
import { useT } from "../../i18n/shared";
import {
  ACCOUNT_POOL_QUOTA_WINDOWS,
  normalizeAccountPoolQuotaWindow,
  parseAccountPoolStickyLimitDraft,
} from "../../account-pool-strategy";
import AccountPoolStrategyControls from "../AccountPoolStrategyControls";
import { Select } from "../../ui";
import { QUOTA_WINDOW_LABEL_KEYS, type PoolCardAction, type PoolState } from "./anthropic-pool-card-state";

/** Threshold, strategy, sticky-limit and quota-window controls shown while the pool is enabled. */
export default function AnthropicPoolTuning({
  state, draft, stickyDraft, controlsDisabled, quotaWindowInert, save, dispatch,
}: {
  state: PoolState;
  draft: string;
  stickyDraft: string;
  controlsDisabled: boolean;
  quotaWindowInert: boolean;
  save: (next: PoolState) => Promise<void>;
  dispatch: Dispatch<PoolCardAction>;
}) {
  const t = useT();
  const { threshold, strategy, stickyLimit, quotaWindow, nativeMessages } = state;
  return (
    <>
      <label className="field anthropic-pool-card__field">
        <span className="field-label">{t("anthropicPool.threshold")}</span>
        <input
          className="input mono"
          type="number"
          min={0}
          max={100}
          step={1}
          value={draft}
          disabled={controlsDisabled}
          aria-label={t("anthropicPool.thresholdAria")}
          onChange={(event) => dispatch({ type: "draftChanged", value: event.target.value })}
          onBlur={() => {
            const parsed = Number(draft);
            if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
              dispatch({ type: "thresholdRejected", threshold, message: t("anthropicPool.thresholdInvalid") });
              return;
            }
            if (parsed !== threshold) {
              void save({
                enabled: true,
                threshold: parsed,
                strategy,
                stickyLimit,
                quotaWindow,
                nativeMessages,
              });
            }
          }}
        />
        <div className="card-sub" style={{ marginTop: 4 }}>{t("anthropicPool.thresholdHelp")}</div>
      </label>

      <AccountPoolStrategyControls
        strategy={strategy}
        stickyDraft={stickyDraft}
        disabled={controlsDisabled}
        strategySelectId="anthropic-pool-strategy"
        stickyInputId="anthropic-pool-sticky-limit"
        onStrategyChange={(next) => {
          if (next === strategy) return;
          void save({
            enabled: true,
            threshold,
            strategy: next,
            stickyLimit,
            quotaWindow,
            nativeMessages,
          });
        }}
        onStickyDraftChange={(value) => dispatch({ type: "stickyDraftChanged", value })}
        onStickyCommit={(nextDraft) => {
          const parsed = parseAccountPoolStickyLimitDraft(nextDraft ?? stickyDraft);
          if (parsed === null) {
            dispatch({ type: "stickyRejected", stickyLimit, message: t("accountPool.stickyLimitInvalid") });
            return;
          }
          if (parsed === stickyLimit) {
            dispatch({ type: "stickyAccepted", stickyLimit: parsed });
            return;
          }
          void save({
            enabled: true,
            threshold,
            strategy,
            stickyLimit: parsed,
            quotaWindow,
            nativeMessages,
          });
        }}
      />

      <div className="field anthropic-pool-card__field anthropic-pool-card__field--quota-window">
        <span className="field-label">{t("accountPool.quotaWindow")}</span>
        <Select
          id="anthropic-pool-quota-window"
          value={quotaWindow}
          options={ACCOUNT_POOL_QUOTA_WINDOWS.map((value) => ({
            value,
            label: t(QUOTA_WINDOW_LABEL_KEYS[value]),
          }))}
          disabled={controlsDisabled || quotaWindowInert}
          label={t("accountPool.quotaWindow")}
          onChange={(next) => {
            const parsed = normalizeAccountPoolQuotaWindow(next);
            if (parsed === quotaWindow) return;
            void save({
              enabled: true,
              threshold,
              strategy,
              stickyLimit,
              quotaWindow: parsed,
              nativeMessages,
            });
          }}
        />
        <div className="card-sub" style={{ marginTop: 4 }}>{t("accountPool.quotaWindowDesc")}</div>
        <div className="card-sub" style={{ marginTop: 4 }}>
          {quotaWindowInert ? t("accountPool.quotaWindowInert") : t("accountPool.quotaWindowHint")}
        </div>
      </div>
    </>
  );
}
