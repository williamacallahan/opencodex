import { useT } from "../../i18n/shared";
import type { BaseSelectionDto } from "./BaseVariantDialog";
import type { Slot } from "./use-base-variant-drafts";

export type BaseVariantDiscardAction = { kind: "close" } | { kind: "save"; targetKey: string | null };

/** The dialog footer: the discard confirmation while one is pending, the slot's actions otherwise. */
export default function BaseVariantActions({
  slot, busy, external, isLive, saveBlocked, discardAction, discardSaveBlocked, editingKey,
  onKeepEditing, onSaveDiscarded, onSave, onSelect, onDelete, onClose, onRequestClose,
}: {
  slot: Slot;
  busy: boolean;
  external: boolean;
  isLive: boolean;
  saveBlocked: boolean;
  discardAction: BaseVariantDiscardAction | null;
  discardSaveBlocked: boolean;
  editingKey: string | null;
  onKeepEditing: () => void;
  onSaveDiscarded: (targetKey: string | null) => void;
  onSave: () => void;
  onSelect: (selection: BaseSelectionDto) => void;
  onDelete: (id: string) => void;
  onClose: () => void;
  onRequestClose: () => void;
}) {
  const t = useT();
  return discardAction ? (
    // role="alertdialog" + a named prompt, for the same reason as the custom
    // layer editor's discard: an unnamed one is announced as an empty dialog.
    <dialog
      open
      className="modal-actions codex-set-custom-dialog__discard"
      role="alertdialog"
      aria-labelledby="codex-set-base-dialog-discard"
    >
      <span id="codex-set-base-dialog-discard" className="muted small">
        {t(discardAction.kind === "save" ? "codexSet.custom.discardOthersAndSave" : "codexSet.custom.discardPrompt")}
      </span>
      <button type="button" className="btn btn-sm" onClick={onKeepEditing}>
        {t("codexSet.custom.keepEditing")}
      </button>
      <button
        type="button"
        className="btn btn-danger btn-sm"
        disabled={discardAction.kind === "save" && (discardSaveBlocked || discardAction.targetKey !== editingKey)}
        onClick={() => discardAction.kind === "save" ? onSaveDiscarded(discardAction.targetKey) : onClose()}
      >
        {t(discardAction.kind === "save" ? "common.save" : "common.discard")}
      </button>
    </dialog>
  ) : (
    <div className="modal-actions">
      {slot.kind !== "default" && (
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={saveBlocked}
          onClick={onSave}
        >
          {t("common.save")}
        </button>
      )}
      {!isLive && slot.kind !== "new" && (
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy || external}
          onClick={() => onSelect(slot.kind === "default"
            ? { kind: "default" }
            : { kind: "variant", id: slot.variant!.id })}
        >
          {t("codexSet.base.use")}
        </button>
      )}
      {isLive && <span className="pill">{t("codexSet.base.inUse")}</span>}
      {slot.kind === "variant" && (
        <button
          type="button"
          className="btn btn-danger btn-sm"
          disabled={busy || external}
          onClick={() => onDelete(slot.variant!.id)}
        >
          {t("common.delete")}
        </button>
      )}
      <button type="button" className="btn btn-sm" onClick={onRequestClose}>
        {t("common.close")}
      </button>
    </div>
  );
}
