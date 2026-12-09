import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n/shared";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import type { ProviderUpdateCallback } from "./types";

export default function ProviderOverviewNotes({ item, onUpdateProvider }: {
  item: WorkspaceItem;
  onUpdateProvider?: ProviderUpdateCallback;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editing) textareaRef.current?.focus();
  }, [editing]);

  const save = useCallback(async () => {
    if (saving || !onUpdateProvider) return;
    const trimmed = draft.trim();
    if (trimmed === (item.note ?? "")) {
      setEditing(false);
      setError("");
      return;
    }
    setSaving(true);
    try {
      const result = await onUpdateProvider(item.name, { note: trimmed || undefined });
      if (!result.ok) {
        setError(result.error || t("prov.saveFailed"));
        return;
      }
      setError("");
      setEditing(false);
    } finally {
      setSaving(false);
    }
  // oxlint-disable-next-line react/react-compiler -- preserve existing callback dependency semantics during Oxlint migration
  }, [draft, item.name, item.note, onUpdateProvider, saving, t]);

  if (!editing) {
    return (
      <section className="pws-section pws-notes-section" aria-label={t("pws.notes")}>
        <h3 className="pws-section-title">{t("pws.notes")}</h3>
        <button
          type="button"
          className="pws-notes-display"
          onClick={() => {
            if (!onUpdateProvider) return;
            setDraft(item.note ?? "");
            setError("");
            setEditing(true);
          }}
          disabled={!onUpdateProvider}
        >
          {item.note || <span className="muted">{t("pws.notePlaceholder")}</span>}
        </button>
      </section>
    );
  }

  return (
    <section className="pws-section pws-notes-section" aria-label={t("pws.notes")}>
      <h3 className="pws-section-title">{t("pws.notes")}</h3>
      <textarea
        ref={textareaRef}
        className="pws-notes-textarea"
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={() => void save()}
        onKeyDown={e => {
          if (e.key === "Escape") { setDraft(item.note ?? ""); setError(""); setEditing(false); }
        }}
        placeholder={t("pws.notePlaceholder")}
        rows={3}
        disabled={saving}
      />
      {error ? <p className="pws-inline-error" role="alert">{error}</p> : null}
    </section>
  );
}
