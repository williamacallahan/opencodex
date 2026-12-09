import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n/shared";
import type { CustomLayerDto, PromptSnapshotDto } from "../../pages/codex-set-prompt";
import CustomLayerRow from "./CustomLayerRow";
import PresetPicker from "./PresetPicker";
import {
  composeBodies,
  MAX_COMPOSED_BYTES,
  MAX_LAYERS,
  moveLayer,
  undoWindowMs,
  utf8Length,
} from "./custom-layer-state";

/** The custom layers of the Codex Set prompt panel: the list, the import of a foreign key, delete and its undo. */
export default function CustomLayersSection({ snapshot, busyId, adoptPreview, adoptRefusal, onAdopt, onClearAdoptPreview, writeCustom, onBlank, onPreset, onEdit, onOpenLayer }: {
  snapshot: PromptSnapshotDto;
  busyId: string | null;
  adoptPreview: { rawLine: string | null; decodedBody: string | null } | null;
  adoptRefusal: { path?: string; line?: number | null; rawLine?: string | null } | null;
  onAdopt: (confirm: boolean) => Promise<void>;
  onClearAdoptPreview: () => void;
  writeCustom: (layers: CustomLayerDto[], busyKey: string) => Promise<boolean>;
  onBlank: () => void;
  onPreset: (body: string, title: string) => void;
  onEdit: (id: string) => void;
  onOpenLayer: (id: string) => void;
}) {
  const t = useT();
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  /**
   * The just-deleted layer, kept for a short window so delete is not a one-way
   * door. Ten seconds is long enough to notice the notice, short enough that
   * restoring it cannot surprise someone mid-edit.
   */
  const [deletedLayer, setDeletedLayer] = useState<{ layer: CustomLayerDto; index: number } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
  }, []);

  return (
    <section className="codex-set-custom">
      <div className="row">
        <strong>{t("codexSet.custom.heading")}</strong>
        {snapshot.developerInstructionsState !== "external" ? (
          <PresetPicker
            // Same refusal as the built-in switches. Offering an editor over a
            // file we cannot read only trades a disabled control for a server
            // rejection after the user has typed.
            disabled={snapshot.custom.length >= MAX_LAYERS || busyId !== null || !snapshot.readable}
            onBlank={onBlank}
            onPreset={onPreset}
          />
        ) : null}
      </div>

      {snapshot.custom.length >= MAX_LAYERS && (
        <p className="muted small">{t("codexSet.custom.limitReached", { max: MAX_LAYERS })}</p>
      )}

      {/*
        An externally authored key is not ours to rewrite. Rather than telling
        the user to go delete their own instructions by hand, the panel offers
        to import them - previewed first, written only on confirmation.
      */}
      {snapshot.developerInstructionsState === "external" && snapshot.modelInstructionsFile === null && (
        <div className="codex-set-custom__adopt">
          <p className="muted small">{t("codexSet.custom.notOwned")}</p>
          {adoptRefusal && (
            // Path and line, so the user can go find the text and move it by hand.
            // "Could not be imported" alone leaves them with nothing to act on.
            <p className="muted small codex-set-custom__adopt-refusal">
              {t("codexSet.custom.adoptUnsupported", {
                path: adoptRefusal.path ?? "",
                line: adoptRefusal.line ?? 0,
              })}
            </p>
          )}
          {adoptPreview ? (
            <>
              <pre className="api-code codex-set-custom__adopt-preview">{adoptPreview.decodedBody}</pre>
              <div className="modal-actions">
                <button type="button" className="btn btn-primary btn-sm" disabled={busyId !== null} onClick={() => { void onAdopt(true); }}>
                  {t("codexSet.custom.adoptConfirm")}
                </button>
                <button type="button" className="btn btn-sm" onClick={onClearAdoptPreview}>
                  {t("common.cancel")}
                </button>
              </div>
            </>
          ) : (
            <button type="button" className="btn btn-sm" disabled={busyId !== null} onClick={() => { void onAdopt(false); }}>
              {t("codexSet.custom.adopt")}
            </button>
          )}
        </div>
      )}

      {/*
        "Replaced outside opencodex" is only true for the EXTERNAL selection:
        a managed variant also sets model_instructions_file, but that file is
        one this panel wrote, and the base row already says so.
      */}
      {snapshot.baseSelection.kind === "external" && (
        <p className="muted small codex-set-custom__replaced">
          {t("codexSet.custom.baseReplaced", { path: snapshot.baseSelection.path })}
          {" "}
          {/* The affordance lives in the base prompt's own dialog; pointing
              there beats duplicating the whole preview-confirm flow here. */}
          <button
            type="button"
            className="link-btn"
            onClick={() => onOpenLayer("base-instructions")}
          >
            {t("codexSet.custom.baseReplacedOpen")}
          </button>
        </p>
      )}

      <ul className="codex-set-prompt__rows">
        {snapshot.custom.map((layer, index) => (
          <CustomLayerRow
            key={layer.id}
            layer={layer}
            index={index}
            total={snapshot.custom.length}
            busy={busyId !== null || !snapshot.readable}
            onToggle={(id, enabled) => {
              void writeCustom(snapshot.custom.map(l => (l.id === id ? { ...l, enabled } : l)), id);
            }}
            onEdit={onEdit}
            onDelete={setConfirmingDelete}
            onMove={(id, delta) => { void writeCustom(moveLayer(snapshot.custom, id, delta), id); }}
          />
        ))}
      </ul>

      {/*
        The composed meter and preview: this page is the prompt budget, so the
        number that actually ships - the joined developer_instructions against
        its 128 KB cap - belongs on it. Over the cap the next write would be
        refused, so it renders as an error, not a stat.
      */}
      {snapshot.custom.length > 0 && (() => {
        const composed = composeBodies(snapshot.custom);
        const composedBytes = utf8Length(composed);
        return (
          <>
            <p className={composedBytes > MAX_COMPOSED_BYTES ? "notice notice-err" : "muted small"}>
              {t("codexSet.custom.composedSize", { bytes: composedBytes, max: MAX_COMPOSED_BYTES })}
            </p>
            {composed.length > 0 && (
              <details className="codex-set-custom__preview">
                <summary className="muted small">{t("codexSet.custom.composedPreview")}</summary>
                <pre className="api-code codex-set-custom__preview-body">{composed}</pre>
              </details>
            )}
          </>
        );
      })()}

      {deletedLayer && (
        // Short-lived undo for a delete that has no trash. The layer is
        // re-inserted at its old index so order-sensitive prompts survive.
        <div className="notice codex-set-custom__deleted" role="status">
          <span>{t("codexSet.custom.deletedNamed", { title: deletedLayer.layer.title })}</span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busyId !== null}
            onClick={() => {
              const { layer, index } = deletedLayer;
              const next = [...snapshot.custom];
              next.splice(Math.min(index, next.length), 0, layer);
              // Suspend expiry while the write is in flight: a click near the
              // deadline whose response lands after it must not strand the
              // notice — and on failure the window restarts so a retry stays
              // possible instead of the layer being silently unrecoverable.
              if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
              undoTimerRef.current = null;
              void (async () => {
                const done = await writeCustom(next, layer.id);
                if (!done) {
                  undoTimerRef.current = setTimeout(() => setDeletedLayer(null), undoWindowMs());
                  return;
                }
                setDeletedLayer(null);
              })();
            }}
          >
            {t("common.undo")}
          </button>
        </div>
      )}

      {confirmingDelete && (
        // Confirm first: a body can be long, and the undo window is short.
        // The named prompt below is also the accessible name: an alertdialog
        // without one is announced as an unnamed dialog, which defeats the point
        // of naming the row in the first place.
        <dialog
          open
          className="notice codex-set-custom__confirm"
          role="alertdialog"
          aria-labelledby="codex-set-delete-confirm"
        >
          {/*
            Name the row. A generic "delete this layer?" sitting under a list of
            long titles leaves the user guessing which one is pending.
          */}
          <span id="codex-set-delete-confirm">{t("codexSet.custom.deleteConfirmNamed", {
            title: snapshot.custom.find(l => l.id === confirmingDelete)?.title ?? "",
          })}</span>
          <button
            type="button"
            className="btn btn-danger btn-sm"
            onClick={() => {
              const id = confirmingDelete;
              const index = snapshot.custom.findIndex(l => l.id === id);
              const removed = index >= 0 ? snapshot.custom[index]! : null;
              setConfirmingDelete(null);
              void (async () => {
                const done = await writeCustom(snapshot.custom.filter(l => l.id !== id), id);
                // The undo offer only stands once the delete actually landed:
                // restoring a row that was never removed would just be a write.
                if (!done || !removed) return;
                if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
                setDeletedLayer({ layer: removed, index });
                undoTimerRef.current = setTimeout(() => setDeletedLayer(null), undoWindowMs());
              })();
            }}
          >
            {t("common.delete")}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setConfirmingDelete(null)}>
            {t("common.cancel")}
          </button>
        </dialog>
      )}
    </section>
  );
}
