import ClaudeInterceptStart from "./ClaudeInterceptStart";
import { LOCALES, useI18n } from "../i18n/shared";
import type { DesktopMode, DesktopStatus, PendingAction } from "../pages/claude-desktop-model";

/** The always-mounted Desktop status row: serving state, health, and the save/apply actions. */
export default function ClaudeDesktopStatusBar({
  apiBase,
  status,
  statusFailed,
  effectiveMode,
  pendingApply,
  dirty,
  noneVisible,
  modeDirty,
  pending,
  onSave,
  onRefreshStatus,
}: {
  apiBase: string;
  status: DesktopStatus | null;
  statusFailed: boolean;
  effectiveMode: DesktopMode;
  pendingApply: boolean;
  dirty: boolean;
  noneVisible: boolean;
  modeDirty: boolean;
  pending: PendingAction;
  onSave: (applyAfter: boolean) => void;
  onRefreshStatus: () => void;
}) {
  const { t, locale } = useI18n();
  const localeTag = LOCALES.find(l => l.code === locale)?.htmlLang;
  // Always mount the bar (pending strut when status is still cold) so a late /status
  // response cannot insert a full row under the title and shove the lanes down.
  return (
    <div
      className={`claude-status-bar ${
        statusFailed && !status
          ? "not-applied"
          : !status
            ? "pending"
            : !status.desiredEnabled
              ? "not-applied"
            : effectiveMode === "gateway" && status.activeProfile === false
              ? "not-applied"
              : status.stale || (status.applied && pendingApply)
                ? "stale"
                : status.applied
                  ? "applied"
                  : "not-applied"
      }`}
      aria-busy={(!status && !statusFailed) || undefined}
    >
      <span className="claude-status-dot" />
      {/* Desktop serving another profile outranks content drift: stale config that is
          read still works, a config that is never read does not. First-party never
          writes a Desktop profile, so that check only applies in gateway mode. */}
      <span>
        {statusFailed && !status
          ? t("claudeDesktop.loadFail")
          : !status
            ? t("claudeDesktop.loading")
            : !status.desiredEnabled
              ? t("claudeDesktop.status.disabled")
            : effectiveMode === "gateway" && status.activeProfile === false
              ? t("claudeDesktop.status.notActiveProfile")
              : status.stale
                ? t("claudeDesktop.status.stale")
                : status.applied && pendingApply
                  ? t("claudeDesktop.status.pendingApply")
                : status.applied
                  ? effectiveMode === "first-party" ? t("claudeDesktop.status.appliedFirstParty") : t("claudeDesktop.status.applied")
                  : t("claudeDesktop.status.notApplied")}
      </span>
      {status?.firstParty && effectiveMode === "first-party" && status.desiredEnabled && (
        <span className="claude-status-health">
          {status.firstParty.interceptRunning
            ? t("claudeDesktop.firstParty.proxyRunning", { port: status.firstParty.proxyPort })
            : <ClaudeInterceptStart apiBase={apiBase} reason={status.firstParty.interceptReason} port={status.firstParty.proxyPort} onStarted={onRefreshStatus} />}
        </span>
      )}
      {status?.health.lastRequestAt && (
        <span className="claude-status-health">
          {t("claudeDesktop.health.lastRequest")}:{" "}
          {new Date(status.health.lastRequestAt).toLocaleTimeString(localeTag)}
        </span>
      )}
      {status && status.health.requestCount > 0 && (
        <span className="claude-status-health">
          {t("claudeDesktop.health.stats", { count: status.health.requestCount, errors: status.health.errorCount })}
        </span>
      )}
      {/* One row for both answers: whether Desktop runs the profile, and whether the
          profile on screen is saved. The actions stay with the state they change. */}
      <span className="claude-status-actions">
        <span className={`claude-dirty${dirty ? " active" : ""}`}>{dirty ? t("claudeDesktop.unsaved") : t("claudeDesktop.upToDate")}</span>
        <span className="claude-save-actions">
          <button type="button" className="btn btn-ghost btn-sm" disabled={!dirty || noneVisible || pending !== null} onClick={() => onSave(false)}>
            {pending === "save" ? t("claudeDesktop.saving") : t("common.save")}
          </button>
          <button type="button" className="btn btn-primary btn-sm" disabled={noneVisible || pending !== null} onClick={() => onSave(true)}>
            {pending === "apply" ? t("claudeDesktop.applying") : pending === "save" ? t("claudeDesktop.saving") : status?.desiredEnabled === false ? t("claudeDesktop.enableApply") : modeDirty ? t("claudeDesktop.switchModeApply") : t("claudeDesktop.saveApply")}
          </button>
        </span>
      </span>
    </div>
  );
}
