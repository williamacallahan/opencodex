import { useT } from "../i18n/shared";
import { CUSTOM_OPTION, THREAD_OPTION_SET, THREAD_OPTIONS } from "../pages/models-shared";
import type { useModelV2Settings } from "../pages/use-model-v2-settings";
import { Select } from "../ui";

/** Maximum concurrent sub-agent threads per session, shown once the v2 status has loaded. */
export default function ModelsV2ThreadsRow({ v2Api }: { v2Api: ReturnType<typeof useModelV2Settings> }) {
  const t = useT();
  const {
    v2, v2Busy, v2Note, v2ThreadsChildren, showThreadsCustom, threadsCustom, setThreadsCustom, onSelectThreads, putV2Threads,
  } = v2Api;
  if (!v2) return null;
  return (
    <div className="models-v2-detail-row row">
      <span className="muted text-control">{t("models.v2ThreadsLabel")}</span>
      <Select
        value={showThreadsCustom
          ? CUSTOM_OPTION
          : (v2ThreadsChildren !== null ? String(v2ThreadsChildren) : "")}
        options={[
          ...(v2ThreadsChildren === null
            ? [{ value: "", label: t("models.v2ThreadsDefault") }] : []),
          ...(v2ThreadsChildren !== null && !THREAD_OPTION_SET.has(v2ThreadsChildren) && !showThreadsCustom
            ? [{ value: String(v2ThreadsChildren), label: String(v2ThreadsChildren) }] : []),
          ...THREAD_OPTIONS.map(v => ({ value: String(v), label: String(v) })),
          { value: CUSTOM_OPTION, label: t("models.custom") },
        ]}
        onChange={v => onSelectThreads(v)}
        disabled={v2Busy}
        label={t("models.v2ThreadsLabel")}
      />
      {showThreadsCustom && (
        <>
          <input
            className="input"
            style={{ width: 100 }}
            inputMode="numeric"
            value={threadsCustom}
            onChange={e => setThreadsCustom(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") void putV2Threads(Number(threadsCustom.replace(/[_,\s]/g, ""))); }}
            disabled={v2Busy}
            aria-label={t("models.v2ThreadsLabel")}
          />
          <button type="button" className="btn btn-sm" disabled={v2Busy}
            onClick={() => { void putV2Threads(Number(threadsCustom.replace(/[_,\s]/g, ""))); }}>
            {t("models.v2ThreadsApply")}
          </button>
        </>
      )}
      {v2.enabled && v2.agentsMaxThreadsConflict && (
        <span className="mono text-label" style={{ color: "var(--err, #e5484d)" }}>{t("models.v2Conflict")}</span>
      )}
      {v2Note && <span className="muted text-label">{v2Note}</span>}
    </div>
  );
}
