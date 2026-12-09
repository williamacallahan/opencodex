import { IconChevron, IconTrash } from "../../icons";
import { useT } from "../../i18n/shared";
import { API_KEY_NAME_MAX_LENGTH, formatCreatedDate } from "../../pages/api-keys-utils";
import type { UsageReadMetadata } from "../../usage-summary-resource";
import { UsageIncompleteNotice } from "../usage-incomplete-notice";
import type { useApiKeyDetail } from "./use-api-key-detail";

/** One key's detail pane: delete confirmation, rename, rotation, and attribution. */
export function ApiKeyDetail({
  detail, localeTag, rotationSecret, rotationCopied, onCopyRotationSecret, onDismissRotationSecret,
  onRotationCommit, onRotationAbort, attributionSince, historyTruncated, usageMetadata, usageState, usageAsOf,
}: {
  detail: ReturnType<typeof useApiKeyDetail>;
  localeTag?: string;
  rotationSecret: { id: string; key: string; rotationId: string } | null;
  rotationCopied: boolean;
  onCopyRotationSecret?: () => void;
  onDismissRotationSecret?: () => void;
  onRotationCommit?: (id: string, rotationId: string) => Promise<boolean>;
  onRotationAbort?: (id: string, rotationId: string) => Promise<boolean>;
  attributionSince?: string;
  historyTruncated?: boolean;
  usageMetadata?: UsageReadMetadata;
  usageState?: "pending" | "unavailable";
  usageAsOf?: string;
}) {
  const t = useT();
  const {
    selected, selectedRotationId, rotationEnabled, mutationPending,
    confirmDelete, confirmArmed, deleting, deleteFailed,
    renaming, renameDraft, setRenameDraft, setRenaming, renamePending, renameFailed,
    rotationPending, rotationFailed, rotationCopyFailed, rotationCopyFallbackId,
    copyRotationSecretFallback, runRotation, clearDeleteConfirm, showOverview,
    handleRequestDelete, handleConfirmDelete, startRename, submitRename,
  } = detail;
  if (!selected) return null;
  return (
    <div className="awi-detail">
      <div className="awi-detail-toolbar">
        <button type="button" className="awi-back" onClick={showOverview} disabled={mutationPending}>
          <IconChevron className="awi-back-chevron" aria-hidden="true" />
          {t("modal.back")}
        </button>
      </div>
      <div className="awi-detail-body">
        <div className="awi-detail-head">
          <h2 className="awi-detail-title">{selected.name}</h2>
          <span className="awi-detail-actions">
            {confirmDelete ? (
              <>
                <button
                  key="confirm-delete"
                  type="button"
                  className="btn btn-danger btn-sm awi-confirm-delete"
                  onClick={() => { void handleConfirmDelete(); }}
                  disabled={!confirmArmed || deleting}
                >
                  <IconTrash /> {deleting ? t("api.key.deleting") : t("api.confirm")}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={clearDeleteConfirm} disabled={deleting}>
                  {t("common.cancel")}
                </button>
              </>
            ) : (
              <>
                <button
                  key="rename"
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={startRename}
                  disabled={renaming}
                >
                  {t("api.key.rename")}
                </button>
                <button
                  key="request-delete"
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={handleRequestDelete}
                  aria-label={t("api.deleteAria")}
                >
                  <IconTrash /> {t("api.workspace.deleteKey")}
                </button>
              </>
            )}
          </span>
        </div>
        {confirmDelete && (
          <p className="muted awi-delete-hint">{t("api.workspace.deleteConfirm")}</p>
        )}
        {deleteFailed && (
          <p className="awi-delete-error" role="alert">{t("api.deleteFailed")}</p>
        )}
        {renaming && (
          <div className="awi-rename">
            <label className="awi-rename-label" htmlFor="awi-key-name">{t("api.key.name")}</label>
            <input
              id="awi-key-name"
              className="input"
              type="text"
              value={renameDraft}
              maxLength={API_KEY_NAME_MAX_LENGTH}
              disabled={renamePending}
              onChange={event => setRenameDraft(event.target.value)}
              onKeyDown={event => {
                // Enter still saves, without relying on implicit form
                // submission (which browsers and test DOMs disagree on).
                if (event.key === "Enter") { event.preventDefault(); void submitRename(); }
              }}
            />
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => { void submitRename(); }}
              disabled={renamePending}
            >
              {renamePending ? t("api.key.renaming") : t("api.key.saveName")}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setRenaming(false)}
              disabled={renamePending}
            >
              {t("common.cancel")}
            </button>
            {renameFailed && (
              <p className="awi-rename-error" role="alert">{t("api.key.renameFailed")}</p>
            )}
          </div>
        )}
        <div className="awi-section">
          <h3 className="awi-section-title">{t("api.workspace.keyDetails")}</h3>
          <dl className="awi-kv">
            <div className="awi-kv-row">
              <dt>{t("api.workspace.keyPrefix")}</dt>
              <dd><code>{selected.prefix}</code></dd>
            </div>
            <div className="awi-kv-row">
              <dt>{t("api.colCreated")}</dt>
              <dd>{formatCreatedDate(selected.createdAt, localeTag)}</dd>
            </div>
          </dl>
        </div>
        {rotationEnabled && <div className="awi-section" aria-live="polite">
          <h3 className="awi-section-title">{t("api.rotation.title")}</h3>
          {selectedRotationId ? (
            <>
              <p className="muted">{t("api.rotation.pending")}</p>
              {selected.pendingRotation && (
                <p className="muted">{t("api.rotation.expires")} {formatCreatedDate(selected.pendingRotation.expiresAt, localeTag)}</p>
              )}
              {rotationSecret?.id === selected.id && (
                <div className="api-key-reveal" role="status">
                  <p>{t("api.rotation.secretOnce")}</p>
                  <code>{rotationSecret.key}</code>
                  <span>
                    <button type="button" className="btn btn-sm" onClick={onCopyRotationSecret ?? copyRotationSecretFallback}>
                      {(rotationCopied || rotationCopyFallbackId === rotationSecret.rotationId) ? t("api.copied") : t("api.copy")}
                    </button>
                    {onDismissRotationSecret && (
                      <button type="button" className="btn btn-ghost btn-sm" onClick={onDismissRotationSecret}>{t("common.close")}</button>
                    )}
                  </span>
                  {rotationCopyFailed && <p className="awi-delete-error" role="alert">{t("api.key.copyFailed")}</p>}
                </div>
              )}
              {(onRotationCommit || onRotationAbort) && (
                <div className="awi-detail-actions">
                  {onRotationCommit && (
                    <button type="button" className="btn btn-sm" disabled={rotationPending} onClick={() => { void runRotation("commit"); }}>
                      {t("api.rotation.commit")}
                    </button>
                  )}
                  {onRotationAbort && (
                    <button type="button" className="btn btn-ghost btn-sm" disabled={rotationPending} onClick={() => { void runRotation("abort"); }}>
                      {t("api.rotation.abort")}
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              <p className="muted">{t("api.rotation.description")}</p>
              <button type="button" className="btn btn-ghost btn-sm" disabled={rotationPending} onClick={() => { void runRotation("start"); }}>
                {rotationPending ? t("api.rotation.starting") : t("api.rotation.start")}
              </button>
            </>
          )}
          {rotationFailed && <p className="awi-delete-error" role="alert">{t("api.rotation.failed")}</p>}
        </div>}
        <div className="awi-section">
          <h3 className="awi-section-title">{t("api.attribution.title")}</h3>
          <UsageIncompleteNotice data={usageMetadata} />
          {/* Branch on the DATASET field, not on `usage`: a key with zero
              requests under a live dataset really was used zero times,
              which is not the same as having nothing to attribute. */}
          {!selected.usage ? (
            <p className="muted" role="status">{t(usageState === "pending" ? "common.loading" : "api.attribution.unavailable")}</p>
          ) : !attributionSince ? (
            <p className="muted">{t("api.attribution.unavailableDetail")}</p>
          ) : selected.usage.ambiguous ? (
            <p className="muted">{t("api.attribution.ambiguous")}</p>
          ) : (
            <dl className="awi-kv">
              <div className="awi-kv-row">
                <dt>{t("api.attribution.requests7d")}</dt>
                <dd>{selected.usage.requests7d.toLocaleString(localeTag)}</dd>
              </div>
              <div className="awi-kv-row">
                <dt>{historyTruncated || usageMetadata?.usageIncomplete ? t("api.attribution.totalRequestsAvailable") : t("api.attribution.totalRequests")}</dt>
                <dd>{selected.usage.totalRequests.toLocaleString(localeTag)}</dd>
              </div>
              <div className="awi-kv-row">
                <dt>{t("api.attribution.lastUsed")}</dt>
                <dd>{selected.usage.lastUsedAt
                  ? formatCreatedDate(selected.usage.lastUsedAt, localeTag)
                  : t(usageMetadata?.usageIncomplete ? "api.attribution.noRecordedUse" : "api.attribution.neverUsed")}</dd>
              </div>
              <div className="awi-kv-row">
                <dt>{historyTruncated || usageMetadata?.usageIncomplete ? t("api.attribution.sinceAvailable") : t("api.attribution.since")}</dt>
                <dd>{formatCreatedDate(attributionSince, localeTag)}</dd>
              </div>
              {usageAsOf && (
                <div className="awi-kv-row awi-usage-as-of">
                  <dt>{t("lab.col.asOf")}</dt>
                  <dd>{new Date(usageAsOf).toLocaleString(localeTag)}</dd>
                </div>
              )}
            </dl>
          )}
        </div>
      </div>
    </div>
  );
}
