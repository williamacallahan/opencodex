import { useState } from "react";
import type { TFn } from "../../i18n/shared";
import { setClientResourceData } from "../../client-resource";
import type { DataSurfaceResource } from "../../data-surface";
import type { CustomLayerDto, PromptSnapshotDto } from "../../pages/codex-set-prompt";

/**
 * The write verbs of the Codex Set prompt panel (toggle, base variants, custom layers, adopt,
 * repair) and the busy and error state they share. Each re-reads on a stale revision rather than
 * retrying, because a retry would overwrite whatever moved the file.
 */
export function useCodexPromptWrites({ apiBase, resourceKey, snapshot, resource, t, invalidateLayerText, setLayerText }: {
  apiBase: string;
  resourceKey: string;
  snapshot: PromptSnapshotDto | undefined;
  resource: DataSurfaceResource<PromptSnapshotDto>;
  t: TFn;
  invalidateLayerText: () => void;
  setLayerText: (text: null) => void;
}) {
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [adoptPreview, setAdoptPreview] = useState<{ rawLine: string | null; decodedBody: string | null } | null>(null);
  /**
   * A refused adopt has to say WHERE. "The existing value could not be imported"
   * leaves the user with no way to act; the file path and line number are what let
   * them move the text by hand.
   */
  const [adoptRefusal, setAdoptRefusal] = useState<{ path?: string; line?: number | null; rawLine?: string | null } | null>(null);
  const [repairBusy, setRepairBusy] = useState(false);

  /**
   * `enabled: null` is the restore-default verb: the key line is deleted rather
   * than rewritten, so the documented default is followed again instead of being
   * frozen by a literal that happens to match it today.
   */
  const onToggle = async (id: string, enabled: boolean | null) => {
    if (!snapshot) return;
    setBusyId(id);
    setError("");
    try {
      const res = await fetch(apiBase + "/api/codex-prompt/toggle", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, enabled, revision: snapshot.revision }),
      });
      const body = await res.json() as { ok?: boolean; code?: string; message?: string; snapshot?: PromptSnapshotDto };
      if (!res.ok || !body.ok || !body.snapshot) {
        // A stale revision means another tab or a hand edit moved the file. Re-read
        // rather than retrying blindly: a retry would overwrite whatever moved it.
        if (body.code === "stale_revision") {
          resource.refresh();
          setError(t("codexSet.prompt.staleRevision"));
          return;
        }
        setError(body.message ?? t("codexSet.prompt.writeFailed"));
        // Never leave a switch showing a state the file does not have.
        resource.refresh();
        return;
      }
      setClientResourceData(resourceKey, body.snapshot);
      invalidateLayerText();
      // The measured text belongs to the configuration that just changed. Keeping
      // it would show a layer's old body next to a switch that now says off.
      setLayerText(null);
    } catch {
      setError(t("codexSet.prompt.writeFailed"));
      resource.refresh();
    } finally {
      setBusyId(null);
    }
  };

  /**
   * One writer for all three base-variant verbs.
   *
   * They share a failure contract worth writing once: a stale revision means another
   * tab or a hand edit moved the file, so re-read rather than retry - a retry would
   * overwrite whatever moved it.
   */
  const writeBase = async (path: string, payload: Record<string, unknown>): Promise<boolean> => {
    if (!snapshot || busyId !== null) return false;
    setBusyId("base");
    setError("");
    try {
      const res = await fetch(apiBase + path, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...payload, revision: snapshot.revision }),
      });
      const body = await res.json() as { ok?: boolean; code?: string; message?: string; snapshot?: PromptSnapshotDto };
      if (!res.ok || !body.ok || !body.snapshot) {
        if (body.code === "stale_revision") {
          resource.refresh();
          setError(t("codexSet.prompt.staleRevision"));
          return false;
        }
        setError(body.message ?? t("codexSet.prompt.writeFailed"));
        resource.refresh();
        return false;
      }
      setClientResourceData(resourceKey, body.snapshot);
      // The base prompt is a prompt layer like any other, so the measured text that
      // described the old one is no longer about this configuration.
      invalidateLayerText();
      setLayerText(null);
      return true;
    } catch {
      setError(t("codexSet.prompt.writeFailed"));
      resource.refresh();
      return false;
    } finally {
      setBusyId(null);
    }
  };

  /**
   * Full-replacement write. The route is shaped that way on purpose: order is
   * composition order, so a reorder needs no separate verb and a delete is just
   * the remaining list.
   */
  const writeCustom = async (layers: CustomLayerDto[], busyKey: string): Promise<boolean> => {
    if (!snapshot) return false;
    // Keeping the editor open until the write lands (so a refusal cannot discard a
    // draft) also means Save stays reachable while a PUT is in flight. Without this
    // guard two full-replacement writes can leave with the same revision: one lands,
    // the other comes back stale, and the user sees an error for work that succeeded.
    if (busyId !== null) return false;
    setBusyId(busyKey);
    setError("");
    const previous = snapshot.custom;
    try {
      const res = await fetch(apiBase + "/api/codex-prompt/custom", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ layers, revision: snapshot.revision }),
      });
      const body = await res.json() as { ok?: boolean; code?: string; message?: string; snapshot?: PromptSnapshotDto };
      if (!res.ok || !body.ok || !body.snapshot) {
        if (body.code === "stale_revision") {
          resource.refresh();
          setError(t("codexSet.prompt.staleRevision"));
          return false;
        }
        setError(body.message ?? t("codexSet.prompt.writeFailed"));
        // Restore the previous list rather than leaving the UI showing an edit
        // the file never accepted.
        setClientResourceData(resourceKey, { ...snapshot, custom: previous });
        resource.refresh();
        return false;
      }
      setClientResourceData(resourceKey, body.snapshot);
      invalidateLayerText();
      return true;
    } catch {
      setError(t("codexSet.prompt.writeFailed"));
      resource.refresh();
      return false;
    } finally {
      setBusyId(null);
    }
  };

  const adopt = async (confirm: boolean) => {
    if (!snapshot) return;
    setBusyId("adopt");
    setError("");
    try {
      const res = await fetch(apiBase + "/api/codex-prompt/adopt", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(confirm ? { confirm: true, revision: snapshot.revision } : { confirm: false }),
      });
      const body = await res.json() as {
        ok?: boolean; code?: string; message?: string;
        snapshot?: PromptSnapshotDto;
        preview?: { rawLine: string | null; decodedBody: string | null };
        path?: string; line?: number | null; rawLine?: string | null;
      };
      if (!res.ok || !body.ok) {
        setError(body.message ?? t("codexSet.custom.adoptRefused"));
        setAdoptPreview(null);
        // Only an unsupported FORM has a place to point at; other refusals do not.
        setAdoptRefusal(body.code === "adopt_unsupported_form"
          ? { path: body.path, line: body.line, rawLine: body.rawLine }
          : null);
        return;
      }
      if (body.snapshot) {
        setClientResourceData(resourceKey, body.snapshot);
        invalidateLayerText();
        setAdoptPreview(null);
        return;
      }
      // Preview only: nothing has been written, and the user still has to confirm.
      setAdoptPreview(body.preview ?? null);
    } catch {
      setError(t("codexSet.prompt.writeFailed"));
    } finally {
      setBusyId(null);
    }
  };

  /**
   * Drift is REPORTED by GET and resolved only here, on an explicit,
   * revision-checked POST. Every state the route repairs goes through this one
   * call: journal-present replays the journal as a locked recovery-only
   * operation — never a layers write, which used to project an empty
   * developer_instructions whenever the store file was missing — and the panel
   * surfaces whatever the route says.
   */
  const repair = async (confirm: boolean) => {
    if (!snapshot || snapshot.drift === null) return;
    setRepairBusy(true);
    setError("");
    try {
      const res = await fetch(apiBase + "/api/codex-prompt/repair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(confirm ? { confirm: true, revision: snapshot.revision } : { confirm: false }),
      });
      const body = await res.json() as { ok?: boolean; code?: string; message?: string; snapshot?: PromptSnapshotDto };
      if (!res.ok || !body.ok) {
        if (body.code === "stale_revision") {
          resource.refresh();
          invalidateLayerText();
          setError(t("codexSet.prompt.staleRevision"));
          return;
        }
        setError(body.message ?? t("codexSet.prompt.repairFailed"));
        return;
      }
      if (body.snapshot) setClientResourceData(resourceKey, body.snapshot);
      else resource.refresh();
      invalidateLayerText();
    } catch {
      setError(t("codexSet.prompt.repairFailed"));
    } finally {
      setRepairBusy(false);
    }
  };

  return { error, setError, busyId, setBusyId, repairBusy, adoptPreview, setAdoptPreview, adoptRefusal, onToggle, writeBase, writeCustom, adopt, repair };
}
