import { useT } from "../../i18n/shared";
import { MAX_BODY_BYTES } from "./custom-layer-state";
import type { LintFinding } from "./prompt-lint";

/** A stacked form field (caption over a full-width `.input`), like the custom-layer dialog's. */
const FIELD = "field mt-3 grid gap-1";

/** The read-only default notice, or the title and body fields of an authored or new variant. */
export default function BaseVariantEditor({
  slotKind, title, body, busy, external, bodyBytes, normalized, normalizationApplied, problemMessage, findings,
  onTitleChange, onBodyChange,
}: {
  slotKind: "default" | "variant" | "new";
  title: string;
  body: string;
  busy: boolean;
  external: boolean;
  bodyBytes: number;
  normalized: string;
  normalizationApplied: boolean;
  problemMessage: string | null;
  findings: readonly LintFinding[];
  onTitleChange: (title: string) => void;
  onBodyChange: (body: string) => void;
}) {
  const t = useT();
  return slotKind === "default" ? (
    <div className="codex-set-base-dialog__default">
      <strong>{t("codexSet.base.defaultTitle")}</strong>
      {/*
        Read-only because there is nothing stored to edit, not because a control was
        disabled. That distinction is the difference between "you cannot change this"
        and "this is not a thing that exists".
      */}
      <p className="muted small">{t("codexSet.base.defaultBody")}</p>
    </div>
  ) : (
    <>
      <label className={FIELD}>
        <span>{t("codexSet.base.variantTitle")}</span>
        <input
          className="input"
          type="text"
          value={title}
          disabled={busy || external}
          onChange={event => onTitleChange(event.target.value)}
        />
      </label>
      <label className={FIELD}>
        <span>{t("codexSet.base.variantBody")}</span>
        <textarea
          className="input"
          rows={12}
          value={body}
          disabled={busy || external}
          onChange={event => onBodyChange(event.target.value)}
        />
      </label>
      <p className="muted small">{t("codexSet.custom.bodySize", { bytes: bodyBytes, max: MAX_BODY_BYTES })}</p>
      {normalizationApplied && (
        // Quiet note, not an error: the text is accepted, just stored canonically.
        <p className="muted small codex-set-custom-dialog__normalized">{t("codexSet.custom.normalized")}</p>
      )}
      {problemMessage && (
        <div className="notice notice-err" role="alert">{problemMessage}</div>
      )}
      {findings.length > 0 && (
        // Warnings, never blockers - a variant that deliberately takes over the
        // base prompt is allowed to restate things it genuinely wants.
        <ul className="codex-set-custom-dialog__lint">
          {findings.map((finding, i) => (
            <li key={finding.rule + ":" + i} data-lint-rule={finding.rule} data-lint-level={finding.level}>
              {t(finding.messageKey)}
              {finding.span && (
                <code className="codex-set-custom-dialog__span">{normalized.slice(finding.span[0], finding.span[1])}</code>
              )}
            </li>
          ))}
        </ul>
      )}
      {/* The whole point, stated where the user decides: a variant REPLACES Codex
          own base prompt rather than adding to it. */}
      <p className="muted small">{t("codexSet.base.replacesWarning")}</p>
    </>
  );
}
