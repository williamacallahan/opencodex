import { Select } from "../ui";
import { NumberStepper } from "../components/NumberStepper";
import { clampNumberDraft } from "../clamp-draft";
import { formatBytes } from "../format-bytes";
import type { Locale, TFn } from "../i18n/shared";
import type {
  CleanupPolicy,
  PolicyDraftField,
  PolicyPanelState,
  PolicyTargetMode,
} from "./storage-cleanup-policy";

interface PolicyDraftProps {
  t: TFn;
  state: PolicyPanelState;
  /** True while a save or a run is in flight; every control is disabled. */
  busy: boolean;
  editDraft: (field: PolicyDraftField, value: string) => void;
  setEditing: (editing: boolean) => void;
  savePolicy: (patch?: Partial<CleanupPolicy>) => Promise<void>;
}

export function PolicyThresholdField({ t, state, busy, editDraft, setEditing, savePolicy }: PolicyDraftProps) {
  return (
      <div className="field storage-policy-trigger">
        <label className="field-label" htmlFor="storage-policy-threshold">
          {t("storage.policy.trigger")}
        </label>
        <div className="storage-policy-trigger-row">
          <span className="storage-policy-trigger-hint">{t("storage.policy.threshold")}</span>
          <span
            className="codex-auto-switch-input-wrap"
            onBlur={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
              setEditing(false);
              void savePolicy();
            }}
          >
            <input
              id="storage-policy-threshold"
              className="input mono codex-auto-switch-input"
              type="number"
              min={0}
              step={0.1}
              inputMode="decimal"
              value={state.thresholdGb}
              disabled={busy}
              aria-label={t("storage.policy.threshold")}
              onFocus={() => setEditing(true)}
              onChange={e => {
                editDraft("thresholdGb", e.target.value);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || busy) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  void savePolicy();
                }
              }}
            />
            <span className="codex-auto-switch-unit" aria-hidden="true">GiB</span>
            <NumberStepper
              disabled={busy}
              incrementLabel={t("storage.policy.thresholdInc")}
              decrementLabel={t("storage.policy.thresholdDec")}
              onIncrement={() => {
                editDraft("thresholdGb", clampNumberDraft(state.thresholdGb, 0.1, 0, 10_000, 0.1));
              }}
              onDecrement={() => {
                editDraft("thresholdGb", clampNumberDraft(state.thresholdGb, -0.1, 0, 10_000, 0.1));
              }}
            />
          </span>
        </div>
      </div>
  );
}

export function PolicyTargetFields({ t, state, busy, editDraft, setEditing, savePolicy, chooseTarget }: PolicyDraftProps & {
  chooseTarget: (mode: PolicyTargetMode) => void;
}) {
  return (
      <fieldset className="field storage-policy-target">
        <legend className="field-label">{t("storage.policy.target")}</legend>
        <label className="storage-policy-target-row">
          <input
            type="radio"
            name="storage-policy-target"
            checked={state.targetMode === "percent"}
            disabled={busy}
            onChange={() => {
              chooseTarget("percent");
            }}
          />
          <span className="storage-policy-target-label">{t("storage.policy.targetPercent")}</span>
          {state.targetMode === "percent" && (
            <span
              className="codex-auto-switch-input-wrap"
              onBlur={(event) => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                setEditing(false);
                void savePolicy();
              }}
            >
              <input
                id="storage-policy-percent"
                className="input mono codex-auto-switch-input"
                type="number"
                min={1}
                max={100}
                step={1}
                inputMode="numeric"
                value={state.percent}
                disabled={busy}
                aria-label={t("storage.policy.targetPercent")}
                onFocus={() => setEditing(true)}
                onChange={e => {
                  editDraft("percent", e.target.value);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || busy) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void savePolicy();
                  }
                }}
              />
              <span className="codex-auto-switch-unit" aria-hidden="true">%</span>
              <NumberStepper
                disabled={busy}
                incrementLabel={t("storage.policy.percentInc")}
                decrementLabel={t("storage.policy.percentDec")}
                onIncrement={() => {
                  editDraft("percent", clampNumberDraft(state.percent, 1, 1, 100));
                }}
                onDecrement={() => {
                  editDraft("percent", clampNumberDraft(state.percent, -1, 1, 100));
                }}
              />
            </span>
          )}
        </label>
        <label className="storage-policy-target-row">
          <input
            type="radio"
            name="storage-policy-target"
            checked={state.targetMode === "reduce"}
            disabled={busy}
            onChange={() => {
              chooseTarget("reduce");
            }}
          />
          <span className="storage-policy-target-label">{t("storage.policy.targetReduce")}</span>
          {state.targetMode === "reduce" && (
            <span
              className="codex-auto-switch-input-wrap"
              onBlur={(event) => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                setEditing(false);
                void savePolicy();
              }}
            >
              <input
                id="storage-policy-reduce"
                className="input mono codex-auto-switch-input"
                type="number"
                min={0}
                step={0.1}
                inputMode="decimal"
                value={state.reduceGb}
                disabled={busy}
                aria-label={t("storage.policy.targetReduce")}
                onFocus={() => setEditing(true)}
                onChange={e => {
                  editDraft("reduceGb", e.target.value);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || busy) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void savePolicy();
                  }
                }}
              />
              <span className="codex-auto-switch-unit" aria-hidden="true">GiB</span>
              <NumberStepper
                disabled={busy}
                incrementLabel={t("storage.policy.reduceInc")}
                decrementLabel={t("storage.policy.reduceDec")}
                onIncrement={() => {
                  editDraft("reduceGb", clampNumberDraft(state.reduceGb, 0.1, 0, 10_000, 0.1));
                }}
                onDecrement={() => {
                  editDraft("reduceGb", clampNumberDraft(state.reduceGb, -0.1, 0, 10_000, 0.1));
                }}
              />
            </span>
          )}
        </label>
      </fieldset>
  );
}

export function PolicyScheduleFields({ t, policy, busy, savePolicy }: {
  t: TFn;
  policy: CleanupPolicy;
  busy: boolean;
  savePolicy: (patch?: Partial<CleanupPolicy>) => Promise<void>;
}) {
  return (
    <>
      <div className="storage-policy-selects">
        <label className="field" htmlFor="storage-policy-schedule">
          <span className="field-label">{t("storage.policy.schedule")}</span>
          <Select
            id="storage-policy-schedule"
            fullWidth
            value={policy.schedule}
            disabled={busy}
            onChange={value => { if (value !== policy.schedule) void savePolicy({ schedule: value as CleanupPolicy["schedule"] }); }}
            options={[
              { value: "manual", label: t("storage.policy.schedule.manual") },
              { value: "startup", label: t("storage.policy.schedule.startup") },
              { value: "daily", label: t("storage.policy.schedule.daily") },
              { value: "weekly", label: t("storage.policy.schedule.weekly") },
            ]}
          />
        </label>

        <label className="field" htmlFor="storage-policy-mode">
          <span className="field-label">{t("storage.policy.mode")}</span>
          <Select
            id="storage-policy-mode"
            fullWidth
            value={policy.mode}
            disabled={busy}
            onChange={value => { if (value !== policy.mode) void savePolicy({ mode: value as CleanupPolicy["mode"] }); }}
            options={[
              { value: "quarantine", label: t("storage.policy.mode.quarantine") },
              { value: "permanent", label: t("storage.policy.mode.permanent") },
            ]}
          />
        </label>
      </div>
      {policy.mode === "permanent" && (
        <p className="err storage-policy-warn" role="status">{t("storage.policy.permanentWarn")}</p>
      )}
    </>
  );
}

export function PolicyMeta({ t, policy, locale }: { t: TFn; policy: CleanupPolicy; locale: Locale }) {
  const formatWhen = (ms: number | undefined) =>
    ms === undefined ? t("storage.policy.never") : new Date(ms).toLocaleString(locale);

  return (
    <div className="storage-policy-meta">
      <div className="storage-policy-meta-item">
        <span className="muted">{t("storage.policy.lastRun")}</span>
        <span className="storage-policy-meta-value">
          {formatWhen(policy.lastRun?.at)}
          {policy.lastRun
            ? ` · ${t("storage.policy.lastRunDetail", {
              count: String(policy.lastRun.removed),
              size: formatBytes(policy.lastRun.freedBytes, locale),
            })}`
            : ""}
        </span>
      </div>
      <div className="storage-policy-meta-item">
        <span className="muted">{t("storage.policy.nextRun")}</span>
        <span className="storage-policy-meta-value">{formatWhen(policy.nextRun)}</span>
      </div>
    </div>
  );
}
