import { useRef, type ChangeEvent } from "react";
import { useI18n } from "../i18n/shared";
import ClaudeDesktopVisibility from "./ClaudeDesktopVisibility";
import {
  formatContextWindow, normalizeProfile,
  type DesktopModel, type DesktopResponse,
} from "../pages/claude-desktop-model";
import { removableUnavailableRoutes, roleListOrder, type DesktopProfile } from "../pages/claude-desktop-roles";
import type { AppliedDesktopModel, DesktopVisibility, ListedDesktopModel } from "../pages/claude-desktop-visibility";

/** The visibility list plus profile import and export. */
export default function ClaudeDesktopModelList({
  data,
  models,
  profile,
  visibility,
  appliedModels,
  defaultRoute,
  quickRoute,
  disabled,
  onVisibility,
  onRemoveUnavailable,
  onImported,
  onNotice,
}: {
  data: DesktopResponse;
  models: DesktopModel[];
  profile: DesktopProfile;
  visibility: DesktopVisibility | null;
  appliedModels: AppliedDesktopModel[] | null;
  defaultRoute: string;
  quickRoute: string;
  disabled: boolean;
  onVisibility: (next: DesktopVisibility | null) => void;
  onRemoveUnavailable: (routes: string[]) => void;
  onImported: (profile: DesktopProfile) => void;
  onNotice: (announcement: string, message?: { tone: "ok" | "err"; text: string }) => void;
}) {
  const { t } = useI18n();
  const importRef = useRef<HTMLInputElement>(null);
  const rendered: ListedDesktopModel[] = Array.isArray(data.rendered) ? data.rendered : [];
  const listed = roleListOrder(models, defaultRoute || null, quickRoute || null);
  const removable = removableUnavailableRoutes(models, profile);

  const exportProfile = () => {
    // eslint-disable-next-line local-i18n/no-hardcoded-ui-strings -- file content newline, not UI text
    const url = URL.createObjectURL(new Blob([`${JSON.stringify(profile, null, 2)}\n`], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "claude-desktop-profile.json";
    anchor.click();
    URL.revokeObjectURL(url);
    onNotice(t("claudeDesktop.exported"));
  };

  const importProfile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const candidate = JSON.parse(await file.text()) as Partial<DesktopProfile>;
      if (candidate.version !== 1 || !candidate.assignments || !candidate.defaults) throw new Error(t("claudeDesktop.importExpected"));
      onImported(normalizeProfile({ ...data, profile: candidate as DesktopProfile }));
      onNotice(t("claudeDesktop.importedAnnounce"), { tone: "ok", text: t("claudeDesktop.importReady") });
    } catch (error) {
      const text = error instanceof Error ? error.message : t("claudeDesktop.importInvalid");
      onNotice(t("claudeDesktop.importFailed", { error: text }), { tone: "err", text });
    }
  };

  return (
    // Always mounted: Import/Export must stay reachable with an empty catalog, as they were in the toolbar.
    <section className="claude-desktop-list" aria-labelledby="claude-desktop-list-title">
      <div className="claude-desktop-list-head">
        <h3 className="claude-desktop-section-title" id="claude-desktop-list-title">
          {t("claudeDesktop.roles.listTitle")}
          <span className="count">{models.length}</span>
        </h3>
        <div className="claude-profile-tools">
          <input ref={importRef} type="file" accept="application/json,.json" hidden onChange={event => void importProfile(event)} />
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => importRef.current?.click()}>{t("claudeDesktop.importJson")}</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={exportProfile}>{t("claudeDesktop.exportJson")}</button>
          {removable.length > 0 && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={disabled}
              onClick={() => onRemoveUnavailable(removable)}
            >
              {t("claudeDesktop.removeAllUnavailable", { n: removable.length })}
            </button>
          )}
        </div>
      </div>
      {models.length > 0 && <p className="claude-desktop-list-hint">{t("claudeDesktop.roles.listHint")}</p>}
      {models.length > 0 && (
        <ClaudeDesktopVisibility
          models={listed}
          visibility={visibility}
          onChange={onVisibility}
          rendered={rendered}
          appliedModels={appliedModels}
          disabled={disabled}
          badges={model => {
            const context = formatContextWindow(model.contextWindow, t);
            return (
              <>
                {model.route === defaultRoute && <span className="claude-row-default">{t("claudeDesktop.defaultBadge")}</span>}
                {model.route === quickRoute && <span className="claude-row-default claude-row-quick">{t("claudeDesktop.roles.quickBadge")}</span>}
                {context && <span className="claude-model-context">{context}</span>}
                {model.supports1m === true && <span className="claude-1m-chip">{t("claudeDesktop.supports1m")}</span>}
                {!model.available && <span className="badge badge-muted">{t("claudeDesktop.unavailable")}</span>}
              </>
            );
          }}
        />
      )}
    </section>
  );
}
