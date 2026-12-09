import { useState } from "react";
import { useT } from "../../i18n/shared";
import type { BaseVariantImportPreview } from "./BaseVariantDialog";

/** A stacked form field (caption over a full-width `.input`), like the custom-layer dialog's. */
const FIELD = "field mt-3 grid gap-1";

/**
 * The refusal is about SILENT retargeting, not about importing. The explicit opt-in
 * copies the file into the variant directory and points the key at the copy -
 * previewed first, written only on confirm, the same shape as the
 * developer_instructions adopt flow.
 */
export default function BaseVariantImportPane({ importPreview, importRefusal, busy, onImport, onImportTitle, onCancel }: {
  importPreview: BaseVariantImportPreview | null;
  importRefusal: string | null;
  busy: boolean;
  onImport: (confirm: boolean, title?: string) => void;
  onImportTitle: (title: string) => void;
  onCancel: () => void;
}) {
  const t = useT();
  /**
   * The title the user picked for the import, seeded from each preview's
   * effectiveTitle. Editing it re-previews (the confirmation hash binds the
   * title as well as the body), so the confirm stays locked until the rebind
   * lands and `effectiveTitle` catches up with the field.
   */
  const [importTitle, setImportTitle] = useState(importPreview?.effectiveTitle ?? "");
  const previewedTitle = importPreview?.effectiveTitle ?? null;
  const [lastSeededTitle, setLastSeededTitle] = useState(previewedTitle);
  if (previewedTitle !== lastSeededTitle) {
    setLastSeededTitle(previewedTitle);
    setImportTitle(previewedTitle ?? "");
  }

  return (
      importPreview ? (
        <>
          {importRefusal !== null && <p className="muted small">{importRefusal}</p>}
          <p className="muted small">
            {t("codexSet.base.importPreview", { path: importPreview.resolvedPath ?? importPreview.rawPath ?? "" })}
          </p>
          {/*
            The exact serialized file is shown, not just the body: the title
            becomes the `# ` heading Codex will read, and CRLF/tab
            normalization is already applied — what is previewed is what is
            installed.
          */}
          <pre className="api-code codex-set-custom__adopt-preview">{importPreview.serialized}</pre>
          <p className="muted small">
            {t("codexSet.base.importFormat", {
              bodyBytes: importPreview.bodyBytes,
              serializedBytes: importPreview.serializedBytes,
            })}
          </p>
          <label className={FIELD}>
            <span>{t("codexSet.base.importTitle")}</span>
            <input
              className="input"
              type="text"
              value={importTitle}
              disabled={busy}
              maxLength={80}
              onChange={event => {
                setImportTitle(event.target.value);
                onImportTitle(event.target.value);
              }}
            />
          </label>
          {importTitle.trim() !== importPreview.effectiveTitle && (
            // The confirm hash binds the previewed title; an edited title
            // re-previews first, so until that lands there is nothing to bind.
            <p className="muted small">{t("codexSet.base.importTitlePending")}</p>
          )}
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || importTitle.trim() !== importPreview.effectiveTitle}
              onClick={() => onImport(true, importTitle.trim() || undefined)}
            >
              {t("codexSet.base.importConfirm")}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              // Same guarded path as Close and Escape: the dialog may hold
              // unsaved variant drafts, and cancelling the import must not
              // discard them without the confirmation.
              onClick={onCancel}
            >
              {t("common.cancel")}
            </button>
          </div>
        </>
      ) : (
        <>
          {importRefusal !== null && (
            <p className="muted small">{importRefusal}</p>
          )}
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={() => onImport(false)}
          >
            {t("codexSet.base.import")}
          </button>
        </>
      )
  );
}
