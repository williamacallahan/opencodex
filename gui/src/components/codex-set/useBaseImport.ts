import { useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { TFn } from "../../i18n/shared";
import { setClientResourceData } from "../../client-resource";
import type { DataSurfaceResource } from "../../data-surface";
import type { PromptSnapshotDto } from "../../pages/codex-set-prompt";

/** The base-prompt import flow: a previewed adoption of `model_instructions_file` and its dialog guards. */
export function useBaseImport({ apiBase, resourceKey, snapshot, resource, t, setBusyId, setError, invalidateLayerText, setOpenLayerId }: {
  apiBase: string;
  resourceKey: string;
  snapshot: PromptSnapshotDto | undefined;
  resource: DataSurfaceResource<PromptSnapshotDto>;
  t: TFn;
  setBusyId: Dispatch<SetStateAction<string | null>>;
  setError: (message: string) => void;
  invalidateLayerText: () => void;
  setOpenLayerId: (id: string | null) => void;
}) {
  const [baseImportPreview, setBaseImportPreview] = useState<{
    rawPath: string | null;
    resolvedPath: string | null;
    /** The exact file text a confirm would install, `# {title}\n{body}`. */
    serialized: string;
    serializedBytes: number;
    bodyBytes: number;
    suggestedTitle: string | null;
    /** The title the serialized text (and its hash) was built with. */
    effectiveTitle: string | null;
    previewSha256: string;
  } | null>(null);
  const [baseImportRefusal, setBaseImportRefusal] = useState<string | null>(null);
  /**
   * Stale-response guard for the import flow. Every request bumps the counter;
   * a response that arrives carrying an older number is dropped, so a preview
   * that resolves after the dialog closed — or after a newer preview — cannot
   * resurrect itself.
   */
  const baseImportSeq = useRef(0);
  const baseImportConfirmPending = useRef(false);
  /** Debounce handle for title edits, which re-preview so the hash rebinds. */
  const baseImportTitleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Adopt-shaped flow for `model_instructions_file`: the picker refuses to
   * retarget a key somebody else set, and this is the explicit opt-in — preview
   * the file body, confirm, and it becomes a managed variant the key is
   * repointed at.
   *
   * `previewSha256` binds the confirmation to the exact SERIALIZED text —
   * heading line included — the preview displayed, and the route requires it.
   * A `title` re-previews with that spelling so the hash rebinds to the user's
   * choice rather than the filename-derived suggestion.
   */
  const importBase = async (confirm: boolean, title?: string) => {
    if (!snapshot || baseImportConfirmPending.current) return;
    if (confirm) {
      baseImportConfirmPending.current = true;
      if (baseImportTitleTimer.current) {
        clearTimeout(baseImportTitleTimer.current);
        baseImportTitleTimer.current = null;
      }
    }
    const seq = ++baseImportSeq.current;
    // A read-only preview must keep the title editable; its sequence drops
    // stale responses. Only confirmation needs the mutation guard.
    if (confirm) setBusyId("base-import");
    setError("");
    try {
      const res = await fetch(apiBase + "/api/codex-prompt/base/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(confirm
          ? {
            confirm: true,
            revision: snapshot.revision,
            ...(title !== undefined ? { title } : {}),
            previewSha256: baseImportPreview?.previewSha256,
          }
          : { confirm: false, ...(title !== undefined ? { title } : {}) }),
      });
      const body = await res.json() as {
        ok?: boolean; code?: string; message?: string;
        snapshot?: PromptSnapshotDto;
        preview?: {
          rawPath: string | null; resolvedPath: string | null;
          serialized: string; serializedBytes: number; bodyBytes: number;
          suggestedTitle: string | null; effectiveTitle: string | null; previewSha256: string;
        };
      };
      // Only read-only previews expire with their view. A confirm must settle
      // the shared snapshot even when Close already fetched pre-write state.
      const responseIsCurrent = confirm || seq === baseImportSeq.current;
      if (!responseIsCurrent) return;
      if (!res.ok || !body.ok) {
        // A refusal can describe a state the snapshot no longer matches — the
        // file moved, the key was adopted elsewhere, a journal appeared.
        // Re-read so the panel shows the truth it was refused on.
        resource.refresh();
        if (body.code === "stale_revision") {
          setError(t("codexSet.prompt.staleRevision"));
          return;
        }
        // A refusal lands beside the affordance, not in the page-level error
        // notice: the user is deciding about THIS file, so the reason belongs
        // where the file is described.
        setBaseImportRefusal(body.code === "import_body_changed"
          ? t("codexSet.base.importChanged")
          : (body.message ?? t("codexSet.base.importFailed")));
        if (confirm) setBaseImportPreview(null);
        return;
      }
      if (body.snapshot) {
        setClientResourceData(resourceKey, body.snapshot);
        invalidateLayerText();
        setBaseImportPreview(null);
        setBaseImportRefusal(null);
        return;
      }
      // Preview only: nothing has been written, and the user still has to confirm.
      setBaseImportRefusal(null);
      setBaseImportPreview(body.preview ?? null);
    } catch {
      // The response is lost and the outcome is UNCERTAIN — the confirm may
      // have landed anyway. Reconcile against the file rather than trusting
      // the stale preview the dialog still holds.
      const requestIsCurrent = confirm || seq === baseImportSeq.current;
      if (!requestIsCurrent) return;
      setError(t("codexSet.prompt.writeFailed"));
      resource.refresh();
    } finally {
      if (confirm) baseImportConfirmPending.current = false;
      if (confirm || seq === baseImportSeq.current) {
        setBusyId(current => current === "base-import" ? null : current);
      }
    }
  };

  /** A title edit re-previews (debounced): the hash must bind that spelling. */
  const importTitleChange = (title: string) => {
    if (baseImportConfirmPending.current) return;
    baseImportSeq.current += 1;
    if (baseImportTitleTimer.current) clearTimeout(baseImportTitleTimer.current);
    baseImportTitleTimer.current = setTimeout(() => {
      baseImportTitleTimer.current = null;
      void importBase(false, title);
    }, 350);
  };

  const closeBaseDialog = () => {
    // Closing expires previews. A confirm keeps its write guard and settles
    // when it finishes; this refresh can still precede the server-side write.
    baseImportSeq.current += 1;
    if (baseImportTitleTimer.current) {
      clearTimeout(baseImportTitleTimer.current);
      baseImportTitleTimer.current = null;
    }
    setOpenLayerId(null);
    setBaseImportPreview(null);
    setBaseImportRefusal(null);
    // Only release the import's own busy marker — an unrelated write must keep its guard.
    if (!baseImportConfirmPending.current) {
      setBusyId(current => current === "base-import" ? null : current);
    }
    resource.refresh();
  };

  return { baseImportPreview, baseImportRefusal, importBase, importTitleChange, closeBaseDialog };
}
