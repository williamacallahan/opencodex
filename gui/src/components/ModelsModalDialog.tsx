import { useEffect, useRef, type ReactNode } from "react";
import { useT } from "../i18n/shared";

/**
 * Native modal shell for the Models page dialogs: `<dialog>` supplies the focus trap and the
 * Escape cancel. `dismissDisabled` blocks both Escape and the backdrop while a write is in flight.
 * The first descendant marked `data-autofocus` takes focus once the dialog is open.
 */
export default function ModelsModalDialog({ label, dismissDisabled = false, onDismiss, children }: {
  label: string;
  dismissDisabled?: boolean;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    return () => { if (dialog.open) dialog.close(); };
  }, []);
  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      aria-label={label}
      onCancel={event => {
        event.preventDefault();
        if (!dismissDisabled) onDismiss();
      }}
    >
      <button
        type="button"
        className="modal-backdrop-dismiss"
        aria-label={t("common.close")}
        tabIndex={-1}
        disabled={dismissDisabled}
        onClick={onDismiss}
      />
      <div className="modal-card" onClick={event => event.stopPropagation()}>
        {children}
      </div>
    </dialog>
  );
}
