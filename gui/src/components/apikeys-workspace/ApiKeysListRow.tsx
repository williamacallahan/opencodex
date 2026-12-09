import { IconTrash } from "../../icons";
import { useT } from "../../i18n/shared";
import { formatCreatedDate, type ApiKeyEntry } from "../../pages/api-keys-utils";
import type { UsageReadMetadata } from "../../usage-summary-resource";

export function ApiKeysListRow({
  k, full, confirming, rowLocked, canReveal, canDelete, revealPending, revealFailed, copied, copyFailed, deleteFailed,
  confirmArmed, deleting, deleteBusy, attributionSince, usageAsOf, usageMetadata, localeTag,
  onSelect, onToggleReveal, onCopy, onConfirmDelete, onCancelConfirm, onStartConfirm,
}: {
  k: ApiKeyEntry;
  /** The revealed value while it still extends the listed prefix. */
  full: string | undefined;
  confirming: boolean;
  rowLocked: boolean;
  canReveal: boolean;
  canDelete: boolean;
  revealPending: boolean;
  revealFailed: boolean;
  copied: boolean;
  copyFailed: boolean;
  deleteFailed: boolean;
  confirmArmed: boolean;
  /** This row's delete is in flight. */
  deleting: boolean;
  /** Any row's delete is in flight. */
  deleteBusy: boolean;
  attributionSince?: string;
  usageAsOf?: string;
  usageMetadata?: UsageReadMetadata;
  localeTag?: string;
  onSelect: (id: string) => void;
  onToggleReveal: (k: ApiKeyEntry) => void;
  onCopy: (id: string, value: string) => void;
  onConfirmDelete: (id: string) => void;
  onCancelConfirm: () => void;
  onStartConfirm: (id: string) => void;
}) {
  const t = useT();
  return (
  <tr key={k.id} className={confirming ? "awi-keylist-row is-confirming" : "awi-keylist-row"}>
    <td>
      {/* A real button, not a clickable row: a `<tr>` with onClick is
          unreachable by keyboard. */}
      <button
        type="button"
        className="awi-keylist-name"
        disabled={rowLocked}
        onClick={() => onSelect(k.id)}
      >
        {k.name}
      </button>
    </td>
    <td className="awi-keylist-keycell">
      {canReveal ? (
        <span className="awi-keylist-keywrap">
          <button
            type="button"
            className={full ? "awi-keylist-key is-revealed" : "awi-keylist-key"}
            aria-expanded={full !== undefined}
            aria-label={t(full ? "api.key.hideAria" : "api.key.revealAria", { name: k.name })}
            title={t(full ? "api.key.hideHint" : "api.key.revealHint")}
            disabled={revealPending}
            onClick={() => { onToggleReveal(k); }}
          >
            <code>{full ?? k.prefix}</code>
          </button>
          {full && (
            <button
              type="button"
              className="btn btn-ghost btn-sm awi-keylist-copy"
              onClick={() => onCopy(k.id, full)}
            >
              {copied ? t("api.copied") : t("api.copy")}
            </button>
          )}
          {copyFailed && (
            <span className="awi-delete-error awi-keylist-inline-error" role="alert">{t("api.key.copyFailedShort")}</span>
          )}
          {revealFailed && (
            <span className="awi-delete-error awi-keylist-inline-error" role="alert">{t("api.key.revealFailed")}</span>
          )}
        </span>
      ) : (
        <code>{k.prefix}</code>
      )}
    </td>
    <td>
      {!k.usage || !attributionSince
        ? t("api.attribution.unavailable")
        : k.usage.ambiguous
          ? t("api.attribution.railAmbiguous")
          : usageAsOf
            ? <span title={`${t("lab.col.asOf")} ${new Date(usageAsOf).toLocaleString(localeTag)}`}>
              {k.usage.requests7d.toLocaleString(localeTag)}{" "}
              <span className="awi-usage-as-of muted">({t("lab.col.asOf")} {new Date(usageAsOf).toLocaleString(localeTag)})</span>
            </span>
            : k.usage.requests7d.toLocaleString(localeTag)}
    </td>
    <td>
      {!k.usage || !attributionSince || k.usage.ambiguous
        ? "—"
        : k.usage.lastUsedAt
          ? formatCreatedDate(k.usage.lastUsedAt, localeTag)
          : t(usageMetadata?.usageIncomplete ? "api.attribution.noRecordedUse" : "api.attribution.neverUsed")}
    </td>
    {canDelete && (
      <td className="awi-keylist-actions">
        {confirming ? (
          <span className="awi-keylist-confirm">
            <button
              type="button"
              className="btn btn-danger btn-sm"
              aria-label={t("api.key.deleteRowAria", { name: k.name })}
              disabled={!confirmArmed || deleteBusy}
              onClick={() => { onConfirmDelete(k.id); }}
            >
              {deleting ? t("api.key.deleting") : t("api.key.deleteShort")}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={deleteBusy}
              onClick={onCancelConfirm}
            >
              {t("common.cancel")}
            </button>
          </span>
        ) : (
          <button
            type="button"
            className="awi-keylist-delete"
            aria-label={t("api.key.deleteRowAria", { name: k.name })}
            title={t("api.workspace.deleteKey")}
            disabled={rowLocked}
            onClick={() => onStartConfirm(k.id)}
          >
            <IconTrash width={16} height={16} aria-hidden="true" />
          </button>
        )}
        {deleteFailed && (
          <span className="awi-delete-error awi-keylist-inline-error" role="alert">{t("api.deleteFailed")}</span>
        )}
      </td>
    )}
  </tr>

  );
}
