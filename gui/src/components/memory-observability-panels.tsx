import type { Locale, TFn } from "../i18n/shared";
import {
  formatAge,
  formatBytes,
  plainNumberFormat,
  type MemoryMetric,
  type SystemMemory,
} from "./memory-observability-format";

/** One labelled monospace metric cell inside a stat-row. */
export function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "warn" | "danger" }) {
  return (
    <div className="stat">
      <div className="label">{label}</div>
      <div className={`value mono${tone ? ` value--${tone}` : ""}`}>{value}</div>
      {sub && <div className="stat-sub mono">{sub}</div>}
    </div>
  );
}

/**
 * Headline pressure gauge: observed memory against the watchdog warn threshold.
 * The scalar cells below answer "what is allocated"; this answers "is that a
 * problem", which is the only question a glance at this panel should need.
 */
export function MemoryPressure({
  observedBytes,
  thresholdBytes,
  metric,
  locale,
  t,
}: {
  observedBytes: number | null;
  thresholdBytes: number | null;
  metric: MemoryMetric | null;
  locale: Locale;
  t: TFn;
}) {
  const ratio =
    observedBytes !== null && thresholdBytes !== null && thresholdBytes > 0
      ? observedBytes / thresholdBytes
      : null;
  // Warn before the watchdog fires, not at the same instant: 75% is the point
  // where a still-climbing process is worth looking at.
  const tone = ratio === null ? "unknown" : ratio >= 1 ? "over" : ratio >= 0.75 ? "warn" : "ok";
  const pct = ratio === null ? null : Math.round(ratio * 100);
  return (
    <div className={`mem-pressure mem-pressure--${tone}`}>
      <div className="mem-pressure-head">
        <span className="mem-pressure-label">
          {t("dash.mem.pressure")}
          {metric ? <span className="mem-pressure-metric mono">{metric}</span> : null}
        </span>
        <span className="mem-pressure-figure mono">
          {observedBytes === null ? "—" : formatBytes(observedBytes, locale)}
          {thresholdBytes !== null && (
            <span className="mem-pressure-limit">
              {" / "}
              {formatBytes(thresholdBytes, locale)}
            </span>
          )}
        </span>
      </div>
      <div className="mem-pressure-track" role="presentation">
        <span
          className="mem-pressure-fill"
          style={{ ["--mem-scale" as string]: String(ratio === null ? 0 : Math.min(1, Math.max(0.01, ratio))) }}
        />
      </div>
      <div className="mem-pressure-foot">
        {pct === null ? t("dash.mem.pressureUnknown") : t("dash.mem.pressureOf", { pct })}
      </div>
    </div>
  );
}

/** Collapsed secondary diagnostics: runtime memory, response store, and watchdog figures. */
export function MemoryDetails({
  data,
  observedBytes,
  observedBy,
  locale,
  t,
}: {
  data: SystemMemory | null;
  observedBytes: number | null;
  observedBy: MemoryMetric | null;
  locale: Locale;
  t: TFn;
}) {
  const responseState = data?.responseState;
  // Secondary diagnostics collapsed by default: only the headline stats stay visible.
  return (
    <details style={{ marginTop: 10 }}>
      <summary className="muted text-label" style={{ cursor: "pointer", padding: "2px 2px" }}>{t("dash.mem.details")}</summary>
      <div className="muted text-control" style={{ margin: "8px 0 0" }}>{t("dash.mem.hint")}</div>

      <div className="muted text-label" style={{ margin: "14px 0 6px" }}>{t("dash.mem.runtime")}</div>
      <div className="stat-row">
        <Stat label={t("dash.mem.observed")} value={observedBytes === null ? "—" : `${formatBytes(observedBytes, locale)} (${observedBy})`} />
        <Stat label={t("dash.mem.external")} value={data?.external === undefined ? "—" : formatBytes(data.external, locale)} />
        <Stat label={t("dash.mem.arrayBuffers")} value={data?.arrayBuffers === undefined ? "—" : formatBytes(data.arrayBuffers, locale)} />
      </div>

      <div className="muted text-label" style={{ margin: "14px 0 6px" }}>{t("dash.mem.store")}</div>
      <div className="muted text-control" style={{ marginBottom: 10 }}>{t("dash.mem.storeHint")}</div>
      <div className="stat-row">
        <Stat label={t("dash.mem.storeEntries")} value={responseState ? plainNumberFormat(locale).format(responseState.count) : "—"} />
        <Stat label={t("dash.mem.storeTotal")} value={responseState ? formatBytes(responseState.totalBytes, locale) : "—"} />
        <Stat label={t("dash.mem.storeLargest")} value={responseState ? formatBytes(responseState.largestBytes, locale) : "—"} />
        <Stat
          label={t("dash.mem.storeOldest")}
          // count distinguishes an empty store ("—") from a legit same-tick zero age ("0s").
          value={responseState ? (responseState.count === 0 ? "—" : formatAge(responseState.oldestAgeMs, locale)) : "—"}
        />
      </div>

      {data?.watchdog && (
        <div className="stat-row" style={{ marginTop: 16 }}>
          <Stat label={t("dash.mem.threshold")} value={formatBytes(data.watchdog.warnThresholdBytes, locale)} />
          <Stat
            label={t("dash.mem.lastWarn")}
            value={data.watchdog.lastWarnAt ? new Date(data.watchdog.lastWarnAt).toLocaleString(locale) : t("dash.mem.never")}
          />
        </div>
      )}
    </details>
  );
}
