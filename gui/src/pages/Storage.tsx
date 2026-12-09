import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useI18n, type TFn, type Locale } from "../i18n/shared";
import { EmptyState } from "../ui";
import { IconRefresh } from "../icons";
import { formatBytes } from "../format-bytes";
import { cachedNumberFormat } from "../intl-formatters";
import StorageWorkspace, {
  type StorageReport,
} from "../components/storage-workspace/StorageWorkspace";
import { readSessionListCache, writeSessionListCache } from "../session-list-cache";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton, DataSurfaceStatus } from "../components/data-surface";
import { quietButton } from "../components/v2-logs/classes";
import { cn } from "@/lib/utils";
import { useStorageCleanupPolicy } from "./use-storage-cleanup-policy";
import {
  PolicyMeta,
  PolicyScheduleFields,
  PolicyTargetFields,
  PolicyThresholdField,
} from "./storage-policy-fields";


interface CleanupPreview {
  percent: number;
  count: number;
  bytes: number;
  digest: string;
  candidates: Array<{ relPath: string; bytes: number; physicalRelPaths?: string[] }>;
}

interface CleanupResult {
  ok: boolean;
  mode: "quarantine" | "permanent";
  count: number;
  bytes: number;
  trashDir?: string;
  error?: string;
  message?: string;
  skippedReferencedPaths?: string[];
}

interface TrashEntry {
  id: string;
  epoch: string;
  fileCount: number;
  bytes: number;
  quarantinedAt?: number;
  mode?: "quarantine" | "permanent";
}

interface TrashList {
  entries: TrashEntry[];
}

interface RestoreResult {
  ok: boolean;
  count: number;
  bytes: number;
  trashDir?: string;
  error?: string;
  message?: string;
}

const PRESETS = [10, 25, 50] as const;

const localizedCatch = (e: unknown, fallback: string): string => {
  if (!(e instanceof Error)) return fallback;
  const msg = e.message;
  if (
    msg === "Failed to fetch"
    || msg.includes("NetworkError")
    || msg.includes("network error")
    || msg.includes("JSON")
    || msg.includes("Unexpected end of")
  ) {
    return fallback;
  }
  return msg || fallback;
};

function ArchivedCleanupPanel({
  apiBase,
  locale,
  t,
  onDone,
}: {
  apiBase: string;
  locale: Locale;
  t: TFn;
  onDone: () => void;
}) {
  const [percent, setPercent] = useState(25);
  const [preview, setPreview] = useState<CleanupPreview | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [permanent, setPermanent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const closeConfirm = useCallback((clearPreview = false) => {
    setConfirmOpen(false);
    setPermanent(false);
    if (clearPreview) setPreview(null);
  }, []);

  useEffect(() => {
    if (!confirmOpen) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    cancelRef.current?.focus();
    return () => {
      previousFocusRef.current?.focus();
    };
  }, [confirmOpen]);

  const mapCleanupError = (code: string | undefined, fallback?: string, trashDir?: string) => {
    switch (code) {
      case "codex_busy": return t("storage.cleanup.err.codex_busy");
      case "stale_preview": return t("storage.cleanup.err.stale_preview");
      case "restore_pending_overlap": return t("storage.cleanup.err.restore_pending_overlap");
      case "referenced_history": return t("storage.cleanup.err.referenced_history");
      case "invalid_digest": return t("storage.cleanup.err.invalid_digest");
      case "invalid_mode": return t("storage.cleanup.err.invalid_mode");
      case "fs_failed":
        return trashDir
          ? t("storage.cleanup.err.fs_failed_trash", { trashDir })
          : t("storage.cleanup.err.fs_failed");
      case "db_reconcile_failed": return t("storage.cleanup.err.db_reconcile_failed");
      case "cleanup_failed": return t("storage.cleanup.err.cleanup_failed");
      default: return fallback ?? t("storage.cleanup.cleanupFailed");
    }
  };

  const formatPreset = (value: number) =>
    t("storage.cleanup.preset", {
      percent: cachedNumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(value / 100),
    });

  const runPreview = async () => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const res = await fetch(`${apiBase}/api/storage/cleanup/preview`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ percent }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(mapCleanupError(json.error, t("storage.cleanup.previewFailed")));
      }
      const json = await res.json() as CleanupPreview;
      setPreview(json);
      setConfirmOpen(true);
    } catch (e) {
      setError(localizedCatch(e, t("storage.cleanup.previewFailed")));
    } finally {
      setBusy(false);
    }
  };

  const runCleanup = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${apiBase}/api/storage/cleanup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          percent: preview.percent,
          mode: permanent ? "permanent" : "quarantine",
          digest: preview.digest,
        }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({})) as CleanupResult;
        if (json.error === "stale_preview") {
          // Digest can never succeed again — send the user back to Preview.
          closeConfirm(true);
        }
        throw new Error(mapCleanupError(json.error, json.message, json.trashDir));
      }
      const json = await res.json() as CleanupResult;
      if (!json.ok) {
        if (json.error === "stale_preview") {
          closeConfirm(true);
        }
        throw new Error(mapCleanupError(json.error, json.message, json.trashDir));
      }
      closeConfirm(true);
      const complete = permanent
          ? t("storage.cleanup.donePermanent", { count: String(json.count), size: formatBytes(json.bytes, locale) })
          : t("storage.cleanup.doneQuarantine", { count: String(json.count), size: formatBytes(json.bytes, locale) });
      setStatus(json.skippedReferencedPaths?.length
        ? `${complete} ${t("storage.cleanup.skippedReferenced", { count: String(json.skippedReferencedPaths.length) })}`
        : complete);
      onDone();
    } catch (e) {
      // Keep the dialog open (except stale_preview) so the failure is visible.
      setError(localizedCatch(e, t("storage.cleanup.cleanupFailed")));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="storage-cleanup-pane">
      <p className="muted storage-manual-panel__help">{t("storage.cleanup.help")}</p>

      <div className="storage-manual-panel__controls">
        <label className="storage-manual-panel__slider">
          <span className="muted mono" style={{ minWidth: "3.5rem", fontVariantNumeric: "tabular-nums" }}>
            {t("storage.cleanup.percent", { percent: String(percent) })}
          </span>
          <input
            type="range"
            min={1}
            max={100}
            value={percent}
            onChange={e => setPercent(Number(e.target.value))}
            disabled={busy}
            style={{ flex: 1, minWidth: 0 }}
            aria-label={t("storage.cleanup.slider")}
          />
        </label>
        <div className="storage-manual-panel__presets">
          {PRESETS.map(p => (
            <button
              key={p}
              type="button"
              className={`btn btn-ghost btn-sm${percent === p ? " active" : ""}`}
              disabled={busy}
              onClick={() => setPercent(p)}
            >
              {formatPreset(p)}
            </button>
          ))}
        </div>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void runPreview()}>
          {t("storage.cleanup.preview")}
        </button>
      </div>

      {status && <p className="muted storage-manual-panel__status">{status}</p>}
      {error && !confirmOpen && <p className="storage-manual-panel__status" style={{ color: "var(--red)" }}>{error}</p>}

      {confirmOpen && preview && (
        <dialog
          ref={dialogRef}
          className="modal-overlay"
          aria-labelledby="storage-cleanup-confirm-title"
          onCancel={e => { e.preventDefault(); if (!busy) closeConfirm(); }}
        >
          <button
            type="button"
            className="modal-backdrop-dismiss"
            aria-label={t("common.close")}
            tabIndex={-1}
            disabled={busy}
            onClick={() => closeConfirm()}
          />
          <div className="modal-card">
            <h3 id="storage-cleanup-confirm-title">{t("storage.cleanup.confirmTitle")}</h3>
            <p>
              {t("storage.cleanup.confirmBody", {
                count: String(preview.count),
                size: formatBytes(preview.bytes, locale),
                percent: String(preview.percent),
              })}
            </p>
            {preview.candidates.length > 0 && (
              <ul className="mono muted" style={{ maxHeight: 160, overflow: "auto", fontSize: "var(--text-caption)" }}>
                {preview.candidates.slice(0, 8).map(c => (
                  <li key={c.relPath}>{c.relPath}</li>
                ))}
                {preview.count > 8 && (
                  <li>{t("storage.cleanup.moreFiles", { n: String(Math.max(0, preview.count - 8)) })}</li>
                )}
              </ul>
            )}
            <label style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 12 }}>
              <input
                type="checkbox"
                checked={permanent}
                disabled={busy}
                onChange={e => setPermanent(e.target.checked)}
              />
              <span>{t("storage.cleanup.permanent")}</span>
            </label>
            <p className="muted" style={{ marginTop: 8, fontSize: "var(--text-caption)" }}>
              {permanent ? t("storage.cleanup.permanentWarn") : t("storage.cleanup.quarantineNote")}
            </p>
            {error && <p style={{ marginTop: 12, color: "var(--red)" }}>{error}</p>}
            <div className="dialog-actions" style={{ marginTop: 16 }}>
              <button
                ref={cancelRef}
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => closeConfirm()}
              >
                {t("storage.cleanup.cancel")}
              </button>
              <button
                type="button"
                className={permanent ? "btn btn-danger" : "btn"}
                disabled={busy || preview.count === 0}
                onClick={() => void runCleanup()}
              >
                {permanent ? t("storage.cleanup.confirmPermanent") : t("storage.cleanup.confirmQuarantine")}
              </button>
            </div>
          </div>
        </dialog>
      )}
    </section>
  );
}

function QuarantineTrashPanel({
  apiBase,
  locale,
  t,
  onDone,
  reloadToken,
  onEntriesChange,
}: {
  apiBase: string;
  locale: Locale;
  t: TFn;
  onDone: () => void;
  reloadToken: number;
  onEntriesChange?: (entries: TrashEntry[]) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [confirmEntry, setConfirmEntry] = useState<TrashEntry | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const closeConfirm = useCallback(() => setConfirmEntry(null), []);

  useEffect(() => {
    if (!confirmEntry) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    cancelRef.current?.focus();
    return () => {
      previousFocusRef.current?.focus();
    };
  }, [confirmEntry]);

  const loadTrash = useCallback(async (signal: AbortSignal): Promise<TrashEntry[]> => {
    const res = await fetch(`${apiBase}/api/storage/trash`, { signal });
    if (!res.ok) throw new Error(t("storage.trash.listFailed"));
    const json = await res.json() as TrashList;
    const next = Array.isArray(json.entries) ? json.entries : [];
    onEntriesChange?.(next);
    return next;
  }, [apiBase, onEntriesChange, t]);
  const trashResource = useDataSurface<TrashEntry[]>(
    `storage-trash:${apiBase}`,
    [apiBase, reloadToken],
    loadTrash,
    { isEmpty: entries => entries.length === 0 },
  );
  const trashState = trashResource.state;
  const entries = trashState.data ?? [];

  const mapRestoreError = (code: string | undefined, fallback?: string) => {
    switch (code) {
      case "codex_busy": return t("storage.trash.err.codex_busy");
      case "invalid_trash": return t("storage.trash.err.invalid_trash");
      case "missing_trash": return t("storage.trash.err.missing_trash");
      case "dest_exists": return t("storage.trash.err.dest_exists");
      case "fs_failed": return t("storage.trash.err.fs_failed");
      case "db_reconcile_failed": return t("storage.trash.err.db_reconcile_failed");
      case "storage_mutation_busy": return t("storage.trash.err.storage_mutation_busy");
      case "restore_failed": return t("storage.trash.err.restore_failed");
      case "restore_worker_timeout": return t("storage.trash.err.restore_worker_timeout");
      case "restore_worker_aborted": return t("storage.trash.err.restore_worker_aborted");
      case "restore_worker_failed":
        return fallback ?? t("storage.trash.err.restore_worker_failed");
      default: return fallback ?? t("storage.trash.restoreFailed");
    }
  };

  const runRestore = async () => {
    if (!confirmEntry) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${apiBase}/api/storage/trash/restore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: confirmEntry.id }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({})) as RestoreResult;
        throw new Error(mapRestoreError(json.error, json.message));
      }
      const json = await res.json() as RestoreResult;
      if (!json.ok) {
        throw new Error(mapRestoreError(json.error, json.message));
      }
      closeConfirm();
      setStatus(t("storage.trash.done", {
        count: String(json.count),
        size: formatBytes(json.bytes, locale),
      }));
      onDone();
    } catch (e) {
      setError(localizedCatch(e, t("storage.trash.restoreFailed")));
    } finally {
      setBusy(false);
    }
  };

  const formatWhen = (entry: TrashEntry) => {
    const ms = entry.quarantinedAt ?? Number(entry.epoch.split("-")[0]);
    if (!Number.isFinite(ms) || ms <= 0) return "—";
    return new Date(ms).toLocaleString(locale);
  };

  const modeLabel = (mode: TrashEntry["mode"]) => {
    if (mode === "permanent") return t("storage.trash.mode.permanent");
    if (mode === "quarantine") return t("storage.trash.mode.quarantine");
    return "—";
  };

  return (
    <section className="storage-cleanup-pane storage-quarantine-pane">
      <p className="muted storage-manual-panel__help">{t("storage.trash.help")}</p>

      {status && <p className="muted storage-manual-panel__status">{status}</p>}
      {error && !confirmEntry && <p className="storage-manual-panel__status" style={{ color: "var(--red)" }} role="alert">{error}</p>}
      {trashState.showError && !confirmEntry && (
        <p className="storage-manual-panel__status" style={{ color: "var(--red)" }} role="alert">
          {trashState.error instanceof Error ? trashState.error.message : t("storage.trash.listFailed")}
        </p>
      )}
      {trashState.refreshing && !trashState.showSkeleton && (
        <DataSurfaceStatus live={!trashState.showError}>{t("storage.trash.loading")}</DataSurfaceStatus>
      )}

      {trashState.showSkeleton ? (
        <DataSurfaceSkeleton label={t("storage.trash.loading")} rows={2} />
      ) : entries.length === 0 ? (
        <p className="muted storage-manual-panel__status">{t("storage.trash.empty")}</p>
      ) : (
        <div className="tbl-wrap storage-manual-panel__table">
          <table className="tbl">
            <thead>
              <tr>
                <th>{t("storage.trash.col.when")}</th>
                <th className="num">{t("storage.trash.col.files")}</th>
                <th className="num">{t("storage.trash.col.size")}</th>
                <th>{t("storage.trash.col.mode")}</th>
                <th>{t("storage.trash.col.id")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {entries.map(entry => (
                <tr key={entry.id}>
                  <td className="muted">{formatWhen(entry)}</td>
                  <td className="num">{entry.fileCount}</td>
                  <td className="num mono">{formatBytes(entry.bytes, locale)}</td>
                  <td className="muted">{modeLabel(entry.mode)}</td>
                  <td className="mono" style={{ fontSize: "var(--text-caption)" }}>{entry.id}</td>
                  <td>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => {
                        setError(null);
                        setConfirmEntry(entry);
                      }}
                    >
                      {t("storage.trash.restore")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {confirmEntry && (
        <dialog
          ref={dialogRef}
          className="modal-overlay"
          aria-labelledby="storage-trash-confirm-title"
          onCancel={e => { e.preventDefault(); if (!busy) closeConfirm(); }}
        >
          <button
            type="button"
            className="modal-backdrop-dismiss"
            aria-label={t("common.close")}
            tabIndex={-1}
            disabled={busy}
            onClick={() => closeConfirm()}
          />
          <div className="modal-card">
            <h3 id="storage-trash-confirm-title">{t("storage.trash.confirmTitle")}</h3>
            <p>
              {t("storage.trash.confirmBody", {
                count: String(confirmEntry.fileCount),
                size: formatBytes(confirmEntry.bytes, locale),
                id: confirmEntry.id,
              })}
            </p>
            {error && <p style={{ marginTop: 12, color: "var(--red)" }}>{error}</p>}
            <div className="dialog-actions" style={{ marginTop: 16 }}>
              <button
                ref={cancelRef}
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => closeConfirm()}
              >
                {t("storage.trash.cancel")}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void runRestore()}
              >
                {t("storage.trash.confirmRestore")}
              </button>
            </div>
          </div>
        </dialog>
      )}
    </section>
  );
}

function AutoCleanupPolicyPanel({
  apiBase,
  locale,
  t,
  onDone,
}: {
  apiBase: string;
  locale: Locale;
  t: TFn;
  onDone: () => void;
}) {
  const { state, editDraft, chooseTarget, setEditing, savePolicy, runNow } = useStorageCleanupPolicy({
    apiBase,
    locale,
    t,
    onDone,
  });
  const { policy, loading, saving, running, status, error } = state;
  const busy = saving || running;

  if (loading && !policy) {
    return (
      <section className="storage-cleanup-pane">
        <p className="muted storage-policy-help">{t("storage.policy.loading")}</p>
      </section>
    );
  }

  if (!policy) {
    return (
      <section className="storage-cleanup-pane">
        {error && <p className="err" role="alert">{error}</p>}
      </section>
    );
  }

  const draftProps = { t, state, busy, editDraft, setEditing, savePolicy };

  return (
    <section className="storage-cleanup-pane">
      <p className="muted storage-policy-help">{t("storage.policy.help")}</p>

      <div className="storage-policy-enable">
        <div className="storage-policy-enable-row">
          <button
            type="button"
            className={`toggle${policy.enabled ? " on" : ""}`}
            disabled={busy}
            aria-pressed={policy.enabled}
            aria-label={t("storage.policy.enabled")}
            title={t("storage.policy.enabledHint")}
            onClick={() => void savePolicy({ enabled: !policy.enabled })}
          >
            <span className="toggle-knob" />
          </button>
          <span>{t("storage.policy.enabled")}</span>
        </div>
      </div>

      <div className="storage-policy-fields">
        <PolicyThresholdField {...draftProps} />
        <PolicyTargetFields {...draftProps} chooseTarget={chooseTarget} />
        <PolicyScheduleFields t={t} policy={policy} busy={busy} savePolicy={savePolicy} />
      </div>

      <PolicyMeta t={t} policy={policy} locale={locale} />

      <div className="storage-policy-actions">
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void savePolicy()}>
          {t("storage.policy.save")}
        </button>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void runNow()}>
          {running ? t("storage.policy.running") : t("storage.policy.runNow")}
        </button>
        <span
          className={`storage-policy-actions__status${error ? " is-error" : ""}`}
          role={error ? "alert" : "status"}
          aria-live="polite"
        >
          {error ?? status ?? ""}
        </span>
      </div>
    </section>
  );
}

type StorageCleanupTab = "policy" | "quarantine";

function StorageCleanupCard({
  apiBase,
  locale,
  t,
  archivedCount,
  showQuarantine,
  trashReloadToken,
  onDone,
  onTrashEntriesChange,
}: {
  apiBase: string;
  locale: Locale;
  t: TFn;
  archivedCount: number;
  showQuarantine: boolean;
  trashReloadToken: number;
  onDone: () => void;
  onTrashEntriesChange: (entries: TrashEntry[]) => void;
}) {
  const [tab, setTab] = useState<StorageCleanupTab>("policy");
  const policyTabRef = useRef<HTMLButtonElement>(null);
  const quarantineTabRef = useRef<HTMLButtonElement>(null);
  const tabs: Array<{ id: StorageCleanupTab; label: string; ref: typeof policyTabRef }> = [
    { id: "policy", label: t("storage.cleanupCard.tab.policy"), ref: policyTabRef },
    { id: "quarantine", label: t("storage.cleanupCard.tab.quarantine"), ref: quarantineTabRef },
  ];

  const selectTab = (next: StorageCleanupTab) => {
    setTab(next);
    window.requestAnimationFrame(() => (next === "policy" ? policyTabRef : quarantineTabRef).current?.focus());
  };

  const handleTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      selectTab(tab === "policy" ? "quarantine" : "policy");
    } else if (event.key === "Home") {
      event.preventDefault();
      selectTab("policy");
    } else if (event.key === "End") {
      event.preventDefault();
      selectTab("quarantine");
    }
  };

  return (
    <section className="panel storage-cleanup-card" aria-labelledby="storage-cleanup-card-title">
      <div className="page-tabs storage-cleanup-card__tabs" role="tablist" aria-label={t("storage.cleanupCard.tabs")}>
        {tabs.map(({ id, label, ref }) => (
          <button
            key={id}
            type="button"
            role="tab"
            ref={ref}
            id={`storage-cleanup-tab-${id}`}
            aria-selected={tab === id}
            aria-controls={`storage-cleanup-panel-${id}`}
            tabIndex={tab === id ? 0 : -1}
            className={`page-tab${tab === id ? " page-tab--active" : ""}`}
            onKeyDown={handleTabKey}
            onClick={() => selectTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <h3 id="storage-cleanup-card-title" className="panel-title">{t("storage.cleanupCard.title")}</h3>

      <div className="storage-cleanup-card__stack">
        <div
          id="storage-cleanup-panel-policy"
          role="tabpanel"
          aria-labelledby="storage-cleanup-tab-policy"
          className="storage-cleanup-card__body storage-cleanup-policy-split"
          data-active={tab === "policy" ? "true" : "false"}
          aria-hidden={tab !== "policy"}
          {...(tab !== "policy" ? { inert: true } : {})}
        >
          <AutoCleanupPolicyPanel apiBase={apiBase} locale={locale} t={t} onDone={onDone} />
          <aside className="storage-cleanup-manual" aria-labelledby="storage-cleanup-manual-title">
            <h4 id="storage-cleanup-manual-title" className="storage-cleanup-manual__title">{t("storage.cleanup.title")}</h4>
            {archivedCount > 0
              ? <ArchivedCleanupPanel apiBase={apiBase} locale={locale} t={t} onDone={onDone} />
              : <p className="muted storage-manual-panel__status">{t("storage.cleanup.noArchives")}</p>}
          </aside>
        </div>

        <div
          id="storage-cleanup-panel-quarantine"
          role="tabpanel"
          aria-labelledby="storage-cleanup-tab-quarantine"
          className="storage-cleanup-card__body"
          data-active={tab === "quarantine" ? "true" : "false"}
          aria-hidden={tab !== "quarantine"}
          {...(tab !== "quarantine" ? { inert: true } : {})}
        >
          {showQuarantine ? (
            <QuarantineTrashPanel
              apiBase={apiBase}
              locale={locale}
              t={t}
              onDone={onDone}
              reloadToken={trashReloadToken}
              onEntriesChange={onTrashEntriesChange}
            />
          ) : (
            <p className="muted storage-manual-panel__status">{t("storage.trash.empty")}</p>
          )}
        </div>
      </div>
    </section>
  );
}

export default function Storage({ apiBase }: { apiBase: string }) {
  const { t, locale } = useI18n();
  const storageCacheKey = `ocx.storage.report.v1:${apiBase}`;
  const cachedReport = readSessionListCache<StorageReport>(storageCacheKey);
  const [scanStatus, setScanStatus] = useState<string | null>(null);
  const [trashReloadToken, setTrashReloadToken] = useState(0);
  const manualRefreshRef = useRef(false);
  // Stamp trash awareness with apiBase so a base change invalidates without an effect.
  const [trashInfo, setTrashInfo] = useState({ apiBase, settled: false, hasEntries: false });
  const fetchStorage = useCallback(async (signal: AbortSignal): Promise<StorageReport> => {
    try {
      const res = await fetch(`${apiBase}/api/storage`, { signal });
      if (!res.ok) throw new Error(t("storage.error"));
      const report = await res.json() as StorageReport;
      writeSessionListCache(storageCacheKey, report);
      if (manualRefreshRef.current) {
        manualRefreshRef.current = false;
        setScanStatus(t("storage.rescanned"));
      }
      return report;
    } catch (error) {
      if (manualRefreshRef.current) {
        manualRefreshRef.current = false;
        setScanStatus(t("storage.error"));
      }
      if (signal.aborted) throw error;
      throw new Error(t("storage.error"), { cause: error });
    }
  }, [apiBase, storageCacheKey, t]);
  const reportResource = useDataSurface<StorageReport>(
    `storage-report:${apiBase}`,
    [apiBase],
    fetchStorage,
    { isEmpty: report => report.total.fileCount === 0 && report.error === undefined },
  );
  const reportState = reportResource.state;
  const data = reportState.data ?? cachedReport;
  const loading = reportState.refreshing || (reportState.showSkeleton && !data);
  const refreshReport = reportResource.refresh;

  const refreshAll = useCallback(() => {
    setScanStatus(null);
    manualRefreshRef.current = true;
    refreshReport();
    setTrashReloadToken(n => n + 1);
  }, [refreshReport]);

  const onTrashEntriesChange = useCallback((entries: TrashEntry[]) => {
    setTrashInfo({ apiBase, settled: true, hasEntries: entries.length > 0 });
  }, [apiBase]);

  const trashSettled = trashInfo.apiBase === apiBase && trashInfo.settled;
  const trashHasEntries = trashInfo.apiBase === apiBase && trashInfo.hasEntries;
  const reportFailed = data?.error !== undefined;
  const empty = !loading && !reportState.showError && !reportFailed && data!.total.fileCount === 0 && trashSettled && !trashHasEntries;
  const archivedCount = data?.buckets.find(b => b.key === "archived_sessions")?.fileCount ?? 0;
  const showBody = Boolean(data) && !reportFailed;
  // While storage is empty, keep the trash panel mounted until it reports so we
  // do not flash the empty state over a non-empty quarantine.
  const showTrashWhileSettling = showBody && (data!.total.fileCount > 0 || !trashSettled || trashHasEntries);

  return (
    <div className="storage-v2 flex min-w-0 flex-col gap-4 font-sans text-fg">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-80 flex-col gap-1">
          <h2 id="storage-page-title" className="m-0 text-title font-semibold tracking-[-0.025em]">{t("storage.title")}</h2>
          <p className="m-0 text-[13px] leading-5 text-fg-muted">{t("storage.subtitle")}</p>
        </div>
        <div className="storage-page-head-actions flex items-center gap-2">
          <span className="storage-page-head-feedback text-[13px] text-fg-muted" role="status" aria-live="polite">
            {scanStatus ?? ""}
          </span>
          <button type="button" className={cn(quietButton, "disabled:cursor-default disabled:opacity-50")} disabled={loading} onClick={() => void refreshAll()}>
            <span className={cn("inline-flex", loading && "animate-spin")}><IconRefresh aria-hidden /></span>
            {t("storage.refresh")}
          </button>
        </div>
      </div>
      {data && data.error === undefined && (
        <p className="storage-page-meta m-0 -mt-2">
          <code className="mono storage-page-meta__home" title={data.codexHome}>{data.codexHome}</code>
          <span className="storage-page-meta__sep" aria-hidden="true">·</span>
          <span>
            {t("storage.snapshot.lastScan")}:{" "}
            {new Date(data.generatedAt).toLocaleString(locale)}
          </span>
        </p>
      )}

      {reportState.showSkeleton && !data ? (
        <DataSurfaceSkeleton label={t("storage.loading")} rows={5} />
      ) : reportState.kind === "failed-cold" && !data ? (
        <>
          <div className="alert alert-err" role="alert">
            {reportState.error instanceof Error ? reportState.error.message : t("storage.error")}
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => refreshReport()}>{t("common.retry")}</button>
        </>
      ) : reportFailed ? (
        <>
          <div className="alert alert-err" role="alert">{t("storage.error")}</div>
        </>
      ) : (
        <>
          {reportState.showError && <div className="alert alert-err" role="alert">{t("storage.error")}</div>}
          {empty ? <EmptyState title={t("storage.empty")} /> : data && data.total.fileCount > 0 && <StorageWorkspace report={data} locale={locale} apiBase={apiBase} />}
        </>
      )}

      {data && data.error === undefined && reportState.refreshing && !reportState.showSkeleton && (
        <DataSurfaceStatus live={!reportState.showError}>{t("storage.loading")}</DataSurfaceStatus>
      )}

      {showBody && (
        <StorageCleanupCard
          apiBase={apiBase}
          locale={locale}
          t={t}
          archivedCount={archivedCount}
          showQuarantine={showTrashWhileSettling}
          trashReloadToken={trashReloadToken}
          onDone={() => void refreshAll()}
          onTrashEntriesChange={onTrashEntriesChange}
        />
      )}
    </div>
  );
}
