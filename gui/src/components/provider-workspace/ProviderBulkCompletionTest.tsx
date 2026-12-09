/**
 * Runs the bounded completion probe across every model of one provider, one request at a time,
 * and offers to hide the models that failed. Nothing is disabled without a second consent.
 */
import { useEffect, useReducer, useRef, type RefObject } from "react";
import { confirmAction } from "../../action-dialogs";
import { readJsonOrThrow } from "../../fetch-json";
import { useI18n, useT } from "../../i18n/shared";
import { putModelVisibility } from "../../model-visibility";
import type { CompletionTestResult, ProbeGate } from "./ProviderCompletionTest";

type RowOutcome = "ok" | "failed" | "skipped";
type Row = { model: string; outcome: RowOutcome; latencyMs?: number; detail?: string };
type DisableState = { kind: "idle" } | { kind: "busy" } | { kind: "done"; count: number } | { kind: "error"; message: string };

type BulkState = { rows: Row[]; running: boolean; stopped: boolean; notice: string | null; disable: DisableState };
type BulkAction =
  | { type: "start" }
  | { type: "row"; row: Row }
  | { type: "notice"; notice: string }
  | { type: "settled" }
  | { type: "stop" }
  | { type: "disable"; disable: DisableState };

const INITIAL_BULK_STATE: BulkState = { rows: [], running: false, stopped: false, notice: null, disable: { kind: "idle" } };

function bulkReducer(state: BulkState, action: BulkAction): BulkState {
  switch (action.type) {
    case "start": return { rows: [], running: true, stopped: false, notice: null, disable: { kind: "idle" } };
    case "row": return { ...state, rows: [...state.rows, action.row] };
    case "notice": return { ...state, notice: action.notice };
    case "settled": return { ...state, running: false };
    case "stop": return { ...state, stopped: true, running: false };
    case "disable": return { ...state, disable: action.disable };
  }
}

type Props = { apiBase: string; provider: string; models: string[]; gate: ProbeGate; blocked: boolean };

/** A failure the upstream actually answered for this model; transport aborts and HTTP refusals are not evidence. */
function failedModelIds(rows: readonly Row[]): string[] {
  return rows.flatMap(row => (row.outcome === "failed" ? [row.model] : []));
}

export default function ProviderBulkCompletionTest({ apiBase, provider, models, gate, blocked }: Props) {
  const t = useT();
  const { locale } = useI18n();
  const [{ rows, running, stopped, notice, disable }, dispatch] = useReducer(bulkReducer, INITIAL_BULK_STATE);
  const flight = useRef<AbortController | null>(null);
  const disableFlight = useRef<AbortController | null>(null);
  const runButton = useRef<HTMLButtonElement>(null);
  const disableButton = useRef<HTMLButtonElement>(null);
  // The trigger is disabled while its consent dialog is open, and the browser refuses focus on a
  // disabled control, so the dialog cannot hand focus back itself. A declined consent records its
  // trigger here and the effect below returns focus once the control is enabled again.
  const refocus = useRef<RefObject<HTMLButtonElement | null> | null>(null);
  useEffect(() => {
    const target = refocus.current?.current;
    if (!target || target.disabled) return;
    refocus.current = null;
    if (document.activeElement === document.body || document.activeElement === null) target.focus();
  }, [running, disable.kind]);
  useEffect(() => () => {
    if (flight.current) { flight.current.abort(); flight.current = null; gate.release(); }
    disableFlight.current?.abort(); disableFlight.current = null;
  }, [gate]);

  async function testOne(model: string, signal: AbortSignal): Promise<Row | { stop: string }> {
    try {
      const response = await fetch(`${apiBase}/api/providers/test-completion?name=${encodeURIComponent(provider)}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, confirm: true }), signal,
      });
      const value = await readJsonOrThrow<CompletionTestResult>(response, t("pws.completion.failed"));
      if (!value) return { model, outcome: "skipped", detail: t("pws.completion.failed") };
      if (!value.applicable) {
        const detail = `${t("pws.completion.notApplicable")}: ${t(`pws.completion.${value.reason}`)}`;
        // Effective wire is resolved per model; a mixed-wire provider can still test later rows.
        return value.reason === "unsupported_adapter" ? { model, outcome: "skipped", detail } : { stop: detail };
      }
      if (value.ok) return { model, outcome: "ok", latencyMs: value.totalLatencyMs };
      // Admission refusals happen before upstream send and cannot establish a model failure.
      if (value.termination === "aborted" || ["credential_missing", "credential_changed", "destination_refused"].includes(value.error?.code ?? "")) {
        return { model, outcome: "skipped", detail: value.error?.code ?? "aborted" };
      }
      const detail = value.error
        ? `${value.error.code}${value.error.status !== undefined ? ` (${value.error.status})` : ""}`
        : value.termination;
      if (value.error?.code === "http_status" && [401, 403, 429].includes(value.error.status ?? 0)) {
        return { model, outcome: "skipped", detail };
      }
      return { model, outcome: "failed", latencyMs: value.totalLatencyMs, detail };
    } catch (cause) {
      return { model, outcome: "skipped", detail: cause instanceof Error ? cause.message : t("pws.completion.failed") };
    }
  }

  async function run() {
    if (models.length === 0 || flight.current || disableFlight.current || !gate.claim()) return;
    const controller = new AbortController();
    flight.current = controller;
    dispatch({ type: "start" });
    try {
      if (!await confirmAction({
        message: t("pws.completion.allConfirm", { count: String(models.length), provider }),
        confirmLabel: t("pws.completion.runAll"), signal: controller.signal, locale,
      }) || controller.signal.aborted) { refocus.current = runButton; return; }
      // Sequential on purpose: the server admits one completion test per provider at a time.
      for (const model of models) {
        if (controller.signal.aborted) break;
        const row = await testOne(model, controller.signal);
        if (controller.signal.aborted) break;
        if ("stop" in row) { dispatch({ type: "notice", notice: row.stop }); break; }
        dispatch({ type: "row", row });
      }
    } finally {
      if (flight.current === controller) {
        flight.current = null;
        gate.release();
        dispatch({ type: "settled" });
      }
    }
  }

  function stop() {
    flight.current?.abort();
    flight.current = null;
    gate.release();
    dispatch({ type: "stop" });
  }

  async function disableFailed() {
    const failed = failedModelIds(rows);
    if (failed.length === 0 || flight.current || disableFlight.current) return;
    const controller = new AbortController();
    disableFlight.current = controller;
    dispatch({ type: "disable", disable: { kind: "busy" } });
    let confirmed = false;
    try {
      confirmed = await confirmAction({
        message: t("pws.completion.disableConfirm", { count: String(failed.length), provider }),
        confirmLabel: t("pws.completion.disableFailed", { count: String(failed.length) }),
        tone: "danger", locale, signal: controller.signal,
      });
      if (!confirmed || controller.signal.aborted || disableFlight.current !== controller) {
        if (!confirmed) refocus.current = disableButton;
        return;
      }
      const response = await putModelVisibility(apiBase, "models", provider, failed.map(id => ({ id })), false, fetch, controller.signal);
      await readJsonOrThrow(response, t("pws.completion.disableError"));
      if (!controller.signal.aborted && disableFlight.current === controller) dispatch({ type: "disable", disable: { kind: "done", count: failed.length } });
    } catch (cause) {
      if (!controller.signal.aborted && disableFlight.current === controller) {
        dispatch({ type: "disable", disable: { kind: "error", message: cause instanceof Error ? cause.message : t("pws.completion.disableError") } });
      }
    } finally {
      if (disableFlight.current === controller) {
        disableFlight.current = null;
        if (!confirmed) dispatch({ type: "disable", disable: { kind: "idle" } });
      }
    }
  }

  const counts = { ok: 0, failed: 0, skipped: 0 };
  for (const row of rows) counts[row.outcome]++;
  const failedCount = counts.failed;
  const skipped = counts.skipped + (running ? 0 : models.length - rows.length);

  return (
    <div className="pws-completion-bulk">
      <div className="row pws-completion-bulk-actions">
        <button ref={runButton} type="button" className="btn btn-ghost btn-sm" disabled={models.length === 0 || running || disable.kind === "busy" || blocked} onClick={() => void run()}>
          {running ? t("pws.completion.progress", { done: String(rows.length), total: String(models.length) }) : t("pws.completion.runAll")}
        </button>
        {running && <button type="button" className="btn btn-ghost btn-sm" onClick={stop}>{t("pws.completion.stop")}</button>}
      </div>
      {notice && <p role="status" className="muted pws-completion-result">{notice}</p>}
      {rows.length > 0 && (
        <div className="pws-completion-result" data-completion-bulk-state={running ? "running" : "done"}>
          {!running && <p role="status">
            {stopped && <>{t("pws.completion.stopped", { done: String(rows.length), total: String(models.length) })} · </>}
            {t("pws.completion.summary", { passed: String(counts.ok), failed: String(failedCount), skipped: String(skipped) })}
          </p>}
          <table className="pws-completion-table">
            <tbody>
              {rows.map(row => (
                <tr key={row.model} data-model-test-outcome={row.outcome}>
                  <td><code>{row.model}</code></td>
                  <td>
                    <span className={`badge ${row.outcome === "ok" ? "badge-green" : row.outcome === "failed" ? "badge-amber" : "badge-muted"}`}>
                      {t(row.outcome === "ok" ? "pws.completion.passed" : row.outcome === "failed" ? "pws.completion.failedShort" : "pws.completion.notTested")}
                    </span>
                  </td>
                  <td className="muted">{row.latencyMs !== undefined ? `${row.latencyMs} ms` : ""}</td>
                  <td className="muted">{row.detail ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!running && failedCount > 0 && disable.kind !== "done" && (
            <button ref={disableButton} type="button" className="btn btn-ghost btn-sm" disabled={disable.kind === "busy"} onClick={() => void disableFailed()}>
              {t("pws.completion.disableFailed", { count: String(failedCount) })}
            </button>
          )}
          {disable.kind === "done" && <p role="status" className="pws-status-ok">{t("pws.completion.disabledDone", { count: String(disable.count) })}</p>}
          {disable.kind === "error" && <p role="alert" className="pws-inline-error">{disable.message}</p>}
        </div>
      )}
    </div>
  );
}
