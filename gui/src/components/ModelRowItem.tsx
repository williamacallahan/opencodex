import { confirmAction } from "../action-dialogs";
import { useT } from "../i18n/shared";
import { IconPencil } from "../icons";
import { modelLabel } from "../model-display";
import { formatProviderDisplayName } from "../provider-icons";
import { Switch } from "../ui";
import { fmtK, type ModelRow } from "../pages/models-shared";
import { customModelEditSeed } from "../pages/models-custom-model-form";
import type { useModelAliases } from "../pages/use-model-aliases";
import type { useModelDisplayNameEdit } from "../pages/use-model-display-name-edit";
import type { useModelsProviderList } from "../pages/use-models-provider-list";
import type { useModelsRowDialogs } from "../pages/use-models-row-dialogs";
import type { useModelsVisibilityControl } from "../pages/use-models-visibility-control";

/** One model row: its visibility switch, badges, per-model edit actions, and the hover details card. */
export default function ModelRowItem({
  model: m, provider, apiBase, off, isRecent, contextCapValue, bulkBlocked, list, aliasApi, visibilityApi, dialogs,
  displayNameEdit, load, publishFeedback,
}: {
  model: ModelRow;
  provider: string;
  apiBase: string;
  off: boolean;
  isRecent: boolean;
  contextCapValue: number;
  bulkBlocked: boolean;
  list: ReturnType<typeof useModelsProviderList>;
  aliasApi: ReturnType<typeof useModelAliases>;
  visibilityApi: ReturnType<typeof useModelsVisibilityControl>;
  dialogs: ReturnType<typeof useModelsRowDialogs>;
  displayNameEdit: ReturnType<typeof useModelDisplayNameEdit>;
  load: (force?: boolean, signal?: AbortSignal) => Promise<boolean>;
  publishFeedback: (ok: boolean, message: string) => void;
}) {
  const t = useT();
const deleteCustomModel = async (id: string, name: string) => {
  if (!(await confirmAction({ message: t("models.customDeleteConfirm", { name }), confirmLabel: t("common.delete"), tone: "danger" }))) return;
  try {
    const r = await fetch(`${apiBase}/api/custom-models/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (r.ok) {
      publishFeedback(true, t("models.customDeleted"));
      await load(true);
    } else {
      publishFeedback(false, t("models.customSaveFailed"));
    }
  } catch {
    publishFeedback(false, t("models.networkError"));
  }
};

  return (
    <div
      className="model-row-wrap"
      onMouseEnter={(e) => list.onRowEnter(m.namespaced, e.currentTarget)}
      onMouseLeave={list.onRowLeave}
      onFocus={(e) => list.onRowFocus(m.namespaced, e.currentTarget)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) list.setHoveredModel(null);
      }}
    >
      <div className="row models-model-row">
        <Switch on={!off} onClick={() => void visibilityApi.applyVisibility("models", provider, [{ id: m.id, native: m.native === true }], off)} disabled={bulkBlocked || m.initialSelectionPending} label={m.native ? m.id : m.namespaced} />
       <span className="models-model-main">
       {aliasApi.aliases.models[provider]?.[m.id] && <strong className="mono text-control">{aliasApi.aliases.models[provider][m.id].alias}</strong>}
       <span className="models-model-identity">
         <code className="mono text-control" style={{ color: off ? "var(--faint)" : "var(--text)", textDecoration: off ? "line-through" : "none" }}>{m.native ? modelLabel(m.id) : m.namespaced}</code>
         {!m.native && m.displayName?.trim() && m.displayName.trim() !== m.namespaced && (
           <span className="models-model-friendly text-caption">{m.displayName.trim()}</span>
         )}
       </span>
       {m.initialSelectionPending && <span className="models-chip muted" role="status">{t("models.initialSelectionPending")}</span>}
       {/* #1711: listed and selectable, but every usable target is out of credit.
           Not a visibility change and not the operator's disable flag — the row is
           still offered, which is what the issue asks for. */}
       {m.quotaInactiveReason === "no_credit" && (
         <span className="models-chip muted" role="status" title={t("models.inactiveNoCreditHint")}>
           {t("models.inactiveNoCredit")}
         </span>
       )}
       {aliasApi.aliases.models[provider]?.[m.id]?.source === "builtin" && <span className="models-chip muted text-caption">{t("models.aliasAuto")}</span>}
       {m.custom && <span className="models-chip muted mono text-caption">{t("models.customBadge")}</span>}
       {!m.native && m.provider !== "combo" && m.manualPricing === true && <span className="models-chip muted text-caption">{t("pricing.override.badge")}</span>}
       {!m.custom && isRecent && <span className="badge badge-amber">{t("models.newBadge")}</span>}
       {m.contextCapped && <span className="models-chip muted mono text-caption">{t("models.contextCappedValue", { value: fmtK(m.contextCap ?? contextCapValue) })}</span>}
       </span>
       {/* Per-model edits, right-aligned like a table's action column. */}
       <span className="models-model-actions" role="group" aria-label={t("modelsV2.modelActions")}>
        <button type="button" className="btn btn-ghost btn-sm" aria-label={t("models.editModelAlias")} title={t("models.editModelAlias")} onClick={() => void aliasApi.saveModelAlias(provider, m.id)}><IconPencil style={{ width: 13, height: 13 }} /></button>
        {!m.native && !m.custom && (
          <button
            type="button"
            className="btn btn-ghost btn-sm text-caption models-display-name-trigger"
            aria-haspopup="dialog"
            aria-label={t("models.displayNameActionLabel", { model: m.namespaced })}
            onClick={event => {
              displayNameEdit.openDisplayNameEdit(m, event.currentTarget);
            }}
          >
            {t("models.displayNameAction")}
          </button>
        )}
        {!m.native && m.provider !== "combo" && (
          <button
            type="button"
            className="btn btn-ghost btn-sm text-caption models-display-name-trigger"
            aria-haspopup="dialog"
            aria-label={t("pricing.override.actionLabel", { model: m.namespaced })}
            onClick={event => {
              dialogs.openPriceDialog(m, event.currentTarget);
            }}
          >
            {t("pricing.override.action")}
          </button>
        )}
        {!m.native && !m.custom && m.provider !== "combo" && <button type="button" className="btn btn-ghost btn-sm text-caption models-display-name-trigger" aria-haspopup="dialog" aria-label={t("models.settingsTitle", { model: m.namespaced })} onClick={() => dialogs.setSettingsModel(m)}>{t("models.customEdit")}</button>}
       </span>
      </div>
      {list.hoveredModel?.namespaced === m.namespaced && (() => {
        const r = list.hoveredModel.rect;
        const tipTop = r.bottom + 4;
        const flipUp = tipTop + 360 > window.innerHeight;
        return (
          <div
            className={`model-tip${m.custom ? " has-actions" : ""}${flipUp ? " flip-up" : ""}`}
            role="tooltip"
            style={{
              position: "fixed",
              left: r.left + 24,
              ...(flipUp
                ? { bottom: window.innerHeight - r.top + 4 }
                : { top: tipTop }),
            }}
            onMouseEnter={list.keepRowTipOpen}
            onMouseLeave={list.onRowLeave}
          >
             <div className="model-tip-id">{m.native ? m.id : m.namespaced}</div>
            {m.displayName && <div className="model-tip-display">{m.displayName}</div>}
            {m.custom && (
              <span className="models-chip models-chip--tip muted mono text-caption">
                {t("models.customBadge")}
              </span>
            )}
            <div className="model-tip-grid">
              <span className="model-tip-key">{t("models.tipProvider")}</span>
              <span className="model-tip-val">{formatProviderDisplayName(m.provider, t)}</span>
              {(m.contextWindow || m.contextCap) && (
                <>
                  <span className="model-tip-key">{t("models.tipContext")}</span>
                  <span className="model-tip-val">{fmtK(m.contextWindow ?? m.contextCap ?? 0)}</span>
                </>
              )}
              {m.inputModalities && m.inputModalities.length > 0 && (
                <>
                  <span className="model-tip-key">{t("models.tipModalities")}</span>
                  <span className="model-tip-val">{m.inputModalities.join(", ")}</span>
                </>
              )}
              <span className="model-tip-key">{t("models.tipStatus")}</span>
              <span className="model-tip-val">{off ? t("models.tipDisabled") : t("models.tipActive")}</span>
            </div>
            {m.custom && m.customId && (
              <div className="model-tip-actions">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm text-caption"
                  onClick={() => {
                    dialogs.setCustomModalSeed(customModelEditSeed({ ...m, customId: m.customId! }));
                    list.setHoveredModel(null);
                  }}
                >{t("models.customEdit")}</button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm text-caption"
                  style={{ color: "var(--red)" }}
                 onClick={() => {
                   // Hover is cleared AFTER the dialog closes, not before it
                   // opens: dropping it first unmounts this button, and the
                   // dialog then has nothing to return focus to.
                   void deleteCustomModel(m.customId!, m.displayName ?? m.id)
                     .finally(() => list.setHoveredModel(null));
                 }}
                >{t("models.customDelete")}</button>
              </div>
            )}
          </div>
        );
      })()}
    </div>
  );
}
