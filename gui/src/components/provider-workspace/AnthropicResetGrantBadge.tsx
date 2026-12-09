/**
 * Read-only badge and detail modal for passively observed Claude Code usage-limit resets
 * (`cedar_ember` / `unusedLimitResetStatusCache`). Zero upstream fetches or mutations.
 */
import { useCallback, useEffect, useId, useRef, type SyntheticEvent } from "react";
import type { ProviderQuotaResetGrant } from "../../../../src/providers/quota-types";
import { useI18n, type TFn } from "../../i18n/shared";
import { formatQuotaDateTime } from "../../intl-formatters";
import { IconTicket } from "../../icons";
import { keyedByOccurrence } from "../../list-keys";

function grantCountLabel(grant: ProviderQuotaResetGrant, t: TFn): string {
  if (typeof grant.remainingCount === "number" && typeof grant.totalCount === "number") {
    return t("anthropicReset.remainingOfTotal", {
      remaining: String(grant.remainingCount),
      total: String(grant.totalCount),
    });
  }
  if (typeof grant.remainingCount === "number") {
    return t("anthropicReset.remaining", { remaining: String(grant.remainingCount) });
  }
  return grant.eligible === false ? t("anthropicReset.ineligible") : t("anthropicReset.eligible");
}

export function AnthropicResetGrantBadge({
  grant,
  onClick,
  t,
}: {
  grant: ProviderQuotaResetGrant;
  onClick: () => void;
  t: TFn;
}) {
  const hasRemaining = typeof grant.remainingCount === "number";
  const tone = hasRemaining && grant.remainingCount! > 0
    ? "badge-amber"
    : grant.eligible === false || (hasRemaining && grant.remainingCount === 0)
      ? "badge-muted"
      : "badge-amber";
  const label = hasRemaining
    ? t("anthropicReset.badge", { count: String(grant.remainingCount) })
    : t("anthropicReset.badgeStatus");
  return (
    <button
      type="button"
      className={`badge ${tone} badge-clickable`}
      data-anthropic-reset-badge={hasRemaining ? String(grant.remainingCount) : "observed"}
      onClick={event => {
        event.stopPropagation();
        onClick();
      }}
      aria-label={label}
      title={label}
    >
      <IconTicket width={12} aria-hidden="true" />
      {hasRemaining ? grant.remainingCount : label}
    </button>
  );
}

export function AnthropicResetGrantModal({
  accountLabel,
  grant,
  onClose,
}: {
  accountLabel: string;
  grant: ProviderQuotaResetGrant;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    // Duck-typed like action-dialogs.ts: an `instanceof HTMLElement` check needs a realm that
    // exposes the global, and without it the opener would silently never get focus back.
    const active = document.activeElement as { focus?: unknown } | null;
    const opener = typeof active?.focus === "function" ? (active as HTMLElement) : null;
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
    return () => {
      if (dialog?.open && typeof dialog.close === "function") dialog.close();
      queueMicrotask(() => {
        if (opener?.isConnected) opener.focus();
      });
    };
  }, []);

  const handleCancel = useCallback((event: SyntheticEvent) => {
    event.preventDefault();
    onClose();
  }, [onClose]);

  const statusTone = grant.eligible === false ? "badge-muted" : "badge-green";

  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      aria-labelledby={titleId}
      onCancel={handleCancel}
    >
      <button
        type="button"
        className="modal-backdrop-dismiss"
        aria-label={t("common.close")}
        tabIndex={-1}
        onClick={onClose}
      />
      <div className="modal-card" onClick={event => event.stopPropagation()} role="document">
        <div className="modal-head">
          <h3 id={titleId}>{t("anthropicReset.title")}</h3>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
        <p className="muted" style={{ marginBottom: 12 }}>{accountLabel}</p>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 12 }}>
          {typeof grant.eligible === "boolean" && (
            <span className={`badge ${statusTone}`}>
              {t(grant.eligible ? "anthropicReset.eligible" : "anthropicReset.ineligible")}
            </span>
          )}
          <strong>{grantCountLabel(grant, t)}</strong>
        </div>
        {grant.ineligibleReason && (
          <p className="pws-auth-row-secondary" style={{ marginBottom: 8 }}>{grant.ineligibleReason}</p>
        )}
        {grant.validUntil !== undefined && (
          <p className="pws-auth-row-secondary" style={{ marginBottom: 8 }}>
            {t("anthropicReset.validUntil", { time: formatQuotaDateTime(grant.validUntil, locale) })}
          </p>
        )}
        {grant.items && grant.items.length > 0 && (
          <div style={{ display: "grid", gap: 8, marginBottom: 12 }}>
            {keyedByOccurrence(grant.items, item => item.id ?? `${item.status ?? ""}|${item.expiresAt ?? ""}`).map(({ item, key }, index) => (
              <div key={key} className="credit-item">
                <div className="credit-item-head">
                  <IconTicket width={13} aria-hidden="true" />
                  <span className="credit-item-label">
                    {item.status ? `${item.status} (#${index + 1})` : `#${index + 1}`}
                  </span>
                </div>
                {item.expiresAt !== undefined && (
                  <div className="credit-item-dates">
                    <span>{t("anthropicReset.expiresAt", { time: formatQuotaDateTime(item.expiresAt, locale) })}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        <p className="pws-auth-row-secondary">
          {t("anthropicReset.observedAt", { time: formatQuotaDateTime(grant.observedAt, locale) })}
        </p>
        <p className="muted" style={{ marginTop: 10 }}>{t("anthropicReset.readOnlyNote")}</p>
        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 16 }}>
          <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </dialog>
  );
}
