import type { ReactNode } from "react";
import { useI18n, type TFn } from "../i18n/shared";
import { Select } from "../ui";
import type { DesktopModel, DesktopMode } from "../pages/claude-desktop-model";
import type { Family } from "../pages/claude-desktop-roles";
import { roleOptions } from "../pages/claude-desktop-roles";

/** Stands in for the route inside the translated template so the status text can be split out. */
const ROUTE_SLOT = "\u2063route\u2063";

/**
 * A stored role choice that went unavailable, as the select shows it: the route may truncate,
 * the translated status around it never does, so a narrow trigger still says it is unavailable.
 */
function UnavailableRouteLabel({ route, t }: { route: string; t: TFn }) {
  const [before = "", after = ""] = t("claudeDesktop.roles.unavailableOption", { route: ROUTE_SLOT }).split(ROUTE_SLOT);
  return (
    <span className="claude-role-option">
      {before && <span className="claude-role-option__status">{before}</span>}
      <span className="claude-role-option__route">{route}</span>
      {after && <span className="claude-role-option__status">{after}</span>}
    </span>
  );
}

/** The Default and Quick model pickers. */
export default function ClaudeDesktopRoles({
  models,
  defaultRoute,
  quickRoute,
  haikuEmpty,
  effectiveMode,
  disabled,
  onMove,
}: {
  models: DesktopModel[];
  defaultRoute: string;
  quickRoute: string;
  haikuEmpty: boolean;
  effectiveMode: DesktopMode;
  disabled: boolean;
  onMove: (route: string, family: Family, makeDefault: boolean) => void;
}) {
  const { t } = useI18n();
  const modelByRoute = new Map(models.map(model => [model.route, model]));
  /** Options for one role: available models minus the other role's route, plus a stored choice that went unavailable. */
  const roleSelectOptions = (value: string, exclude: string, allowUnset: boolean) => {
    const options: { value: string; label: ReactNode }[] = roleOptions(models, exclude || null)
      .map(model => ({ value: model.route, label: model.label }));
    if (value && !options.some(option => option.value === value)) {
      const stale = modelByRoute.get(value);
      options.unshift({
        value,
        label: stale?.available === false || !stale ? <UnavailableRouteLabel route={value} t={t} /> : value,
      });
    }
    if (allowUnset) options.unshift({ value: "", label: t("claudeDesktop.roles.unset") });
    else if (!value) options.unshift({ value: "", label: t("claudeDesktop.roles.pick") });
    return options;
  };
  /** The full text of a role's current choice, for the trigger's tooltip when it is truncated. */
  const roleTitle = (value: string): string | undefined => {
    if (!value) return undefined;
    const model = modelByRoute.get(value);
    return model?.available ? model.label : t("claudeDesktop.roles.unavailableOption", { route: value });
  };
  return (
    <section className="card claude-desktop-roles" aria-labelledby="claude-desktop-roles-title">
      <h3 className="claude-desktop-section-title" id="claude-desktop-roles-title">{t("claudeDesktop.roles.title")}</h3>
      {effectiveMode === "first-party" && <p className="claude-desktop-roles-scope">{t("claudeDesktop.roles.gatewayScope")}</p>}
      <div className="setting-row">
        <div className="setting-label">
          <span className="title">{t("claudeDesktop.roles.default")}</span>
          <span className="desc">{t("claudeDesktop.roles.defaultDesc")}</span>
        </div>
        <div className="setting-controls">
          <Select
            value={defaultRoute}
            options={roleSelectOptions(defaultRoute, quickRoute, false)}
            onChange={route => { if (route) onMove(route, "opus", true); }}
            label={t("claudeDesktop.roles.default")}
            title={roleTitle(defaultRoute)}
            disabled={disabled}
            style={{ minWidth: 240 }}
            align="right"
            portal
          />
        </div>
      </div>
      <div className="setting-row">
        <div className="setting-label">
          <span className="title">{t("claudeDesktop.roles.quick")}</span>
          <span className="desc">{t("claudeDesktop.roles.quickDesc")}</span>
        </div>
        <div className="setting-controls">
          <Select
            value={quickRoute}
            options={roleSelectOptions(quickRoute, defaultRoute, haikuEmpty)}
            onChange={route => { if (route) onMove(route, "haiku", true); }}
            label={t("claudeDesktop.roles.quick")}
            title={roleTitle(quickRoute)}
            disabled={disabled}
            style={{ minWidth: 240 }}
            align="right"
            portal
          />
        </div>
      </div>
    </section>
  );
}
