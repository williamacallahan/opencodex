import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n/shared";
import { lintPromptLayer } from "./prompt-lint";
import {
  findInvalidCharacter,
  MAX_BODY_BYTES,
  normalizeBody,
  utf8Length,
} from "./custom-layer-state";
import BaseVariantActions from "./BaseVariantActions";
import BaseVariantEditor from "./BaseVariantEditor";
import BaseVariantImportPane from "./BaseVariantImportPane";
import { useBaseVariantSwipe } from "./use-base-variant-swipe";
import { NEW_SLOT_KEY, useBaseVariantDrafts, type Slot } from "./use-base-variant-drafts";

export interface BaseVariantDto {
  id: string;
  title: string;
  body: string;
  bytes: number;
}

export type BaseSelectionDto =
  | { kind: "default" }
  | { kind: "variant"; id: string }
  | { kind: "external"; path: string };

export interface BaseVariantImportPreview {
  rawPath: string | null;
  resolvedPath: string | null;
  serialized: string;
  serializedBytes: number;
  bodyBytes: number;
  suggestedTitle: string | null;
  /** The title the previewed text (and the hash bound to it) was built with. */
  effectiveTitle: string | null;
}

/**
 * The base-prompt variant picker.
 *
 * Three ways to move, because the ask names swipe but a settings page also has to be
 * operable without it: a horizontal pointer drag, ArrowLeft/ArrowRight, and explicit
 * prev/next buttons. The buttons are also what a screen reader announces, so they are
 * the accessible surface rather than a fallback.
 *
 * Slot 1 is the DEFAULT, read-only by construction rather than by a disabled attribute:
 * there is no stored body for it, so the dialog has nothing to put in an editor. It says
 * why instead of showing greyed-out controls, which would imply the capability exists and
 * is temporarily unavailable.
 */
export default function BaseVariantDialog({
  variants,
  selection,
  maxVariants,
  busy,
  importPreview,
  importRefusal,
  onSelect,
  onSave,
  onDelete,
  onImport,
  onImportTitle,
  onClose,
}: {
  variants: readonly BaseVariantDto[];
  selection: BaseSelectionDto;
  maxVariants: number;
  busy: boolean;
  /**
   * The serialized variant once a preview landed — the exact text a confirm
   * installs, `# {title}` heading and normalized body included. `null` while
   * the import offer is just a button; the confirm below it writes nothing
   * until pressed.
   */
  importPreview: BaseVariantImportPreview | null;
  /** Why an import was refused, when it was — shown beside the offer. */
  importRefusal: string | null;
  onSelect: (selection: BaseSelectionDto) => void;
  /**
   * Reports the write's outcome: the dialog decides what a failed save keeps —
   * drafts, the open confirmation — and an unresolved answer guesses either way.
   */
  onSave: (input: { id: string | null; title: string; body: string }) => Promise<boolean>;
  onDelete: (id: string) => void;
  onImport: (confirm: boolean, title?: string) => void;
  /** A title edit re-previews (debounced upstream) so the hash rebinds to it. */
  onImportTitle: (title: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const dialogRef = useRef<HTMLDialogElement>(null);

  /**
   * The ring. Default first because it is what a fresh install is on, then the authored
   * variants in stored order, then one empty slot while there is room - so adding a
   * variant is the same left/right gesture as choosing one.
   */
  const slots: Slot[] = [
    { kind: "default" },
    ...variants.map(variant => ({ kind: "variant" as const, variant })),
    ...(variants.length < maxVariants ? [{ kind: "new" as const }] : []),
  ];

  const liveIndex = selection.kind === "variant"
    ? Math.max(0, slots.findIndex(s => s.variant?.id === selection.id))
    : 0;
  const [index, setIndex] = useState(liveIndex);
  const slot = slots[Math.min(index, slots.length - 1)]!;

  /**
   * The draft identity for the visible slot: the variant id, NEW_SLOT_KEY for the
   * empty slot, null for the read-only default which has no editor at all.
   */
  const editingKey = slot.kind === "default" ? null : (slot.variant?.id ?? NEW_SLOT_KEY);

  const { title, setTitle, body, setBody, draftsRef, lastKeyRef, pendingSaveRef, liveRef, parkedDirtyRef } = useBaseVariantDrafts({
    variants, editingKey, slot,
  });
  const editedDirty = editingKey !== null
    && (title !== (slot.variant?.title ?? "") || body !== (slot.variant?.body ?? ""));

  /**
   * A pending save-confirm pins the slot it was opened for (`targetKey`) and
   * freezes navigation until answered - otherwise the user could swipe before
   * confirming and the save would land on the wrong variant.
   */
  const [discardAction, setDiscardAction] = useState<{ kind: "close" } | { kind: "save"; targetKey: string | null } | null>(null);

  const step = useCallback((delta: number) => {
    setIndex(current => {
      const next = current + delta;
      // Wrap, so a ring of three does not dead-end at either edge.
      if (next < 0) return slots.length - 1;
      if (next >= slots.length) return 0;
      return next;
    });
  }, [slots.length]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const { onPointerDown, onPointerUp, onKeyDown } = useBaseVariantSwipe(step, busy || discardAction !== null);

  const requestClose = useCallback(() => {
    if (parkedDirtyRef.current || editedDirty) { setDiscardAction({ kind: "close" }); return; }
    onClose();
  }, [parkedDirtyRef, editedDirty, onClose]);

  /**
   * Escape arrives as `cancel`. Without a preventDefault the native close fires
   * before the dirty check can run, and a half-written variant was gone without
   * a word - the same fix the custom-layer editor needed.
   */
  const handleCancel = useCallback((event: React.SyntheticEvent) => {
    event.preventDefault();
    requestClose();
  }, [requestClose]);

  const isLive = slot.kind === "default"
    ? selection.kind === "default"
    : slot.kind === "variant" && selection.kind === "variant" && selection.id === slot.variant!.id;
  const external = selection.kind === "external";

  /**
   * Same courtesy validation the custom-layer editor gets: the route enforces
   * these limits either way, but discovering a 64 KB overflow after pressing
   * Save is worse than seeing it while typing.
   */
  const normalized = normalizeBody(body);
  const bodyBytes = utf8Length(normalized);
  const invalid = findInvalidCharacter(normalized);
  const problem: { kind: "body-too-large"; bytes: number } | { kind: "invalid-character"; position: number } | null =
    bodyBytes > MAX_BODY_BYTES
      ? { kind: "body-too-large", bytes: bodyBytes }
      : invalid !== null
        ? { kind: "invalid-character", position: invalid.position }
        : null;
  const normalizationApplied = normalized !== body;
  // No memo: the body is capped at 64 KB and the lint pass is a handful of
  // regexes, so recomputing per render is cheaper than fighting the compiler's
  // manual-memoization rules over it.
  const findings = lintPromptLayer(normalized);

  const problemMessage = !problem ? null
    : problem.kind === "body-too-large" ? t("codexSet.custom.bodyTooLarge", { bytes: problem.bytes, max: MAX_BODY_BYTES })
    : t("codexSet.custom.invalidCharacter", { position: problem.position });

  const saveNow = async (targetKey: string | null) => {
    if (busy || problem !== null || body.trim().length === 0 || targetKey !== editingKey) return;
    const submitted = { title, body };
    const savedTitle = title.replace(/[\r\n]+/g, " ").trim() || slot.variant?.id || "";
    // Recorded BEFORE the write so the variants effect can reconcile by id
    // whichever way the snapshot arrives while the request is in flight.
    pendingSaveRef.current = { id: slot.variant?.id ?? null, title: savedTitle, body: normalized };
    const saved = await onSave({ id: slot.variant?.id ?? null, title, body: normalized });
    if (!saved) {
      // Nothing landed: every draft is still live work, and a pending
      // confirmation stays open so the user can retry or dismiss it.
      pendingSaveRef.current = null;
      return;
    }
    const savedKey = targetKey ?? NEW_SLOT_KEY;
    draftsRef.current.delete(savedKey);
    // An existing slot keeps its identity, so the slot-change effect cannot
    // replace raw input with the canonical values just saved. Preserve newer
    // edits or a different visible slot if either changed during the request.
    if (savedKey !== NEW_SLOT_KEY && lastKeyRef.current === targetKey
      && liveRef.current.title === submitted.title && liveRef.current.body === submitted.body) {
      liveRef.current = { title: savedTitle, body: normalized };
      setTitle(savedTitle);
      setBody(normalized);
    }
    if (discardAction?.kind === "save") {
      // "Discard the others and save" resolves only now that the save landed:
      // the other parked drafts are the discarded ones, and the confirmation
      // closes. On failure above both are deliberately untouched.
      for (const key of [...draftsRef.current.keys()]) {
        if (key !== savedKey) draftsRef.current.delete(key);
      }
      setDiscardAction(null);
    }
  };
  const requestSave = () => {
    if (busy || problem !== null) return;
    if (parkedDirtyRef.current) { setDiscardAction({ kind: "save", targetKey: editingKey }); return; }
    void saveNow(editingKey);
  };

  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay codex-set-base-dialog"
      aria-label={t("codexSet.base.title")}
      onCancel={handleCancel}
      onClose={onClose}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
    >
      <div className="modal-card">
        <div className="row">
          <strong>{t("codexSet.base.title")}</strong>
          <span className="codex-set-base-dialog__nav">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-label={t("codexSet.base.prev")}
              disabled={busy || slots.length < 2 || discardAction !== null}
              onClick={() => step(-1)}
            >
              &larr;
            </button>
            <span className="codex-set-base-dialog__pos" data-slot-kind={slot.kind}>
              {t("codexSet.base.position", { position: index + 1, total: slots.length })}
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-label={t("codexSet.base.next")}
              disabled={busy || slots.length < 2 || discardAction !== null}
              onClick={() => step(1)}
            >
              &rarr;
            </button>
          </span>
        </div>

        <p className="card-sub">{t("codexSet.base.swipeHint")}</p>

        {/* C5: Dot indicator showing ring position — a swipe affordance the
            text "1 / 2" alone does not provide. */}
        {slots.length > 1 && (
          <div className="codex-set-base-dialog__dots" aria-hidden="true">
            {slots.map((_, i) => (
              <span
                key={i}
                className={`codex-set-base-dialog__dot${i === index ? " active" : ""}`}
              />
            ))}
          </div>
        )}

        {external && (
          // Never silently retarget a key somebody else set. The panel already reports
          // this state; the picker refuses to act while it holds.
          <div className="notice notice-err" role="alert">
            {t("codexSet.base.externalBlocked", { path: selection.path })}
          </div>
        )}

        {external && (
          <BaseVariantImportPane
            importPreview={importPreview}
            importRefusal={importRefusal}
            busy={busy}
            onImport={onImport}
            onImportTitle={onImportTitle}
            onCancel={requestClose}
          />
        )}

        <BaseVariantEditor
          slotKind={slot.kind}
          title={title}
          body={body}
          busy={busy}
          external={external}
          bodyBytes={bodyBytes}
          normalized={normalized}
          normalizationApplied={normalizationApplied}
          problemMessage={problemMessage}
          findings={findings}
          onTitleChange={setTitle}
          onBodyChange={setBody}
        />

        <BaseVariantActions
          slot={slot}
          busy={busy}
          external={external}
          isLive={isLive}
          saveBlocked={busy || external || problem !== null || body.trim().length === 0}
          discardAction={discardAction}
          discardSaveBlocked={busy || problem !== null || body.trim().length === 0}
          editingKey={editingKey}
          onKeepEditing={() => setDiscardAction(null)}
          onSaveDiscarded={targetKey => { void saveNow(targetKey); }}
          onSave={requestSave}
          onSelect={onSelect}
          onDelete={onDelete}
          onClose={onClose}
          onRequestClose={requestClose}
        />
      </div>
    </dialog>
  );
}
