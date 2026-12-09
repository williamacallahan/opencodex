/**
 * ProviderDialogs — confirmation and warning dialogs for the workspace
 * Settings tab (WP091): remove provider, unsaved-leave, JSON save-before-leave.
 */
import { useEffect, useRef, type ReactNode } from "react";
import { useT } from "../../i18n/shared";

/**
 * Native modal shell shared by the workspace confirmations: `showModal()` gives the focus
 * trap and inert background, Escape routes to `onCancel`, and the invisible backdrop control
 * keeps click-outside dismissal keyboard-reachable.
 */
function ModalConfirmDialog({ label, onCancel, children }: { label: string; onCancel: () => void; children: ReactNode }) {
  const t = useT();
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      role="alertdialog"
      aria-label={label}
      onCancel={event => { event.preventDefault(); onCancel(); }}
    >
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} onClick={onCancel} />
      <div className="modal-card dialog">{children}</div>
    </dialog>
  );
}

export function RemoveConfirmDialog({
  providerName, defaultProviderName, onConfirm, onCancel,
}: {
  providerName: string;
  /** The automatic replacement when deleting the current default provider. */
  defaultProviderName: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <ModalConfirmDialog label={t("pws.removeConfirmTitle")} onCancel={onCancel}>
      <h3>{t("pws.removeConfirmTitle")}</h3>
      <p>{defaultProviderName
        ? t("pws.removeDefaultConfirmBody", { name: providerName, defaultProvider: defaultProviderName })
        : t("pws.removeConfirmBody", { name: providerName })}</p>
      <div className="dialog-actions">
        <button type="button" className="btn btn-ghost" onClick={onCancel}>{t("common.cancel")}</button>
        <button type="button" className="btn btn-danger" onClick={onConfirm}>{t("pws.removeConfirm")}</button>
      </div>
    </ModalConfirmDialog>
  );
}

export function UnsavedLeaveDialog({
  onSave, onDiscard, onCancel, saving = false,
}: {
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
  saving?: boolean;
}) {
  const t = useT();
  return (
    <ModalConfirmDialog label={t("pws.unsavedLeaveTitle")} onCancel={onCancel}>
      <h3>{t("pws.unsavedLeaveTitle")}</h3>
      <p>{t("pws.unsavedLeaveBody")}</p>
      <div className="dialog-actions">
        <button type="button" className="btn btn-ghost" onClick={onCancel}>{t("common.cancel")}</button>
        <button type="button" className="btn btn-ghost" onClick={onDiscard}>{t("pws.discardSettings")}</button>
        <button type="button" className="btn btn-primary" onClick={onSave} disabled={saving}>
          {saving ? t("pws.saving") : t("pws.saveSettings")}
        </button>
      </div>
    </ModalConfirmDialog>
  );
}
