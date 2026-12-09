import { useState, type DragEvent } from "react";
import { IconChevron } from "../icons";
import { useI18n } from "../i18n/shared";
import { Select } from "../ui";
import { LANE_PAGE, laneView, rowStartsOpen } from "../pages/claude-desktop-lane";
import { FAMILY_KEYS, formatContextWindow, type DesktopModel } from "../pages/claude-desktop-model";
import { FAMILIES, removalRoutes, type DesktopProfile, type Family } from "../pages/claude-desktop-roles";

/** Per-family lanes: search, paging, folds, and per-model default, alias and move controls. */
export default function ClaudeDesktopAdvancedLanes({
  profile,
  models,
  modelsByFamily,
  effectiveDefaults,
  destinations,
  collapsedFamilies,
  disabled,
  onToggleFamily,
  onMove,
  onSetDefault,
  onDestination,
  onRemoveUnavailable,
}: {
  profile: DesktopProfile;
  models: DesktopModel[];
  modelsByFamily: Record<Family, DesktopModel[]>;
  effectiveDefaults: Record<Family, string | null>;
  destinations: Record<string, Family>;
  collapsedFamilies: Set<string>;
  disabled: boolean;
  onToggleFamily: (family: Family) => void;
  onMove: (route: string, family: Family) => void;
  onSetDefault: (route: string, family: Family) => void;
  onDestination: (route: string, family: Family) => void;
  onRemoveUnavailable: (routes: string[]) => void;
}) {
  const { t } = useI18n();
  // Lane density: search and paging are RENDER-ONLY. modelsByFamily and effectiveDefaults must
  // keep seeing every model — filtering the source arrays would silently change which model is
  // the effective default, turning a view filter into a data mutation.
  const [laneSearch, setLaneSearch] = useState<Record<string, string>>({});
  const [laneLimit, setLaneLimit] = useState<Record<string, number>>({});
  // Which rows the user has explicitly opened or closed. Deliberately NOT persisted:
  // a family's fold is a durable preference, but which single model you were inspecting
  // is not, and restoring five open rows on reload would rebuild the wall this removes.
  const [openRows, setOpenRows] = useState<Record<string, boolean>>({});
  // The Advanced disclosure is view state only.
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const dropOnLane = (event: DragEvent<HTMLElement>, family: Family) => {
    event.preventDefault();
    const route = event.dataTransfer.getData("text/plain");
    if (route) onMove(route, family);
  };

  // The family lanes stay mounted while folded: drag, move, search and per-family defaults
  // keep working, and the summary carries every warning so nothing actionable hides.
  return (
    <details
      className="claude-desktop-advanced"
      open={advancedOpen}
      onToggle={event => setAdvancedOpen((event.currentTarget as HTMLDetailsElement).open)}
    >
      <summary>
        <span className="claude-desktop-advanced-title">
          <IconChevron className="ocx-chevron" width={14} height={14} aria-hidden="true" style={{ transform: advancedOpen ? "rotate(90deg)" : "none" }} />
          {t("claudeDesktop.advanced.title")}
        </span>
        <span className="claude-desktop-advanced-chips">
          {FAMILIES.map(family => {
            const count = modelsByFamily[family].length;
            const stored = profile.defaults[family];
            const shown = effectiveDefaults[family];
            return (
              <span key={family} className="claude-desktop-advanced-chip">
                <b>{t(FAMILY_KEYS[family])}</b>
                {shown ? <code title={shown}>{shown}</code> : <span>{t("claudeDesktop.advanced.empty")}</span>}
                {count > 0 && <span className="claude-desktop-advanced-count">{count}</span>}
                {count > 0 && stored === null && <span className="claude-default-needed">{t("claudeDesktop.chooseDefault")}</span>}
                {shown && stored !== null && shown !== stored && <span className="claude-default-needed">{t("claudeDesktop.temporaryDefault")}</span>}
              </span>
            );
          })}
        </span>
      </summary>
      <p className="claude-desktop-advanced-desc">{t("claudeDesktop.advanced.desc")}</p>
    <div className="ocx-group-stack" aria-label={t("claudeDesktop.assignmentsLabel")}>
      {FAMILIES.map(family => {
        // Render-only narrowing: the lane header, effectiveDefaults and every assignment keep
        // reading the full list, so filtering can never change what Claude Desktop resolves.
        const all = modelsByFamily[family];
        const lane = laneView(all, laneSearch[family] ?? "", laneLimit[family] ?? LANE_PAGE);
        const isCollapsed = collapsedFamilies.has(family);
        const familyDefault = effectiveDefaults[family];
        return (
        <section
          key={family}
          className={`ocx-group${isCollapsed ? " collapsed" : ""}`}
          aria-labelledby={`claude-lane-${family}`}
          onDragOver={event => event.preventDefault()}
          onDrop={event => dropOnLane(event, family)}
        >
          <header className={`ocx-group-head${isCollapsed ? "" : " open"}`}>
            {/* The button goes INSIDE the heading: a heading is not phrasing content, so
                nesting it the other way round is invalid. This keeps the family in the
                a11y tree and gives the toggle its name. */}
            <h3 id={`claude-lane-${family}`} className="ocx-group-heading">
              <button
                type="button"
                className="ocx-group-toggle"
                aria-expanded={!isCollapsed}
                aria-controls={`claude-lane-body-${family}`}
                onClick={() => onToggleFamily(family)}
              >
                <IconChevron
                  className="ocx-chevron"
                  width={14}
                  height={14}
                  aria-hidden="true"
                  style={{ transform: isCollapsed ? "none" : "rotate(90deg)" }}
                />
                <span className="ocx-group-name">{t(FAMILY_KEYS[family])}</span>
                <span className="ocx-group-count">
                  {t(all.length === 1 ? "claudeDesktop.modelCountOne" : "claudeDesktop.modelCountMany", { count: all.length })}
                </span>
                {/* Collapsed legibility: the resolved default is what a user opens a
                    family to check, so it stays readable while folded. */}
                {familyDefault && <code className="claude-lane-default" title={familyDefault}>{familyDefault}</code>}
              </button>
            </h3>
            {/* Warnings stay outside the fold — never hide state the user must act on. */}
            {all.length > 0 && profile.defaults[family] === null && <span className="claude-default-needed">{t("claudeDesktop.chooseDefault")}</span>}
            {familyDefault && familyDefault !== profile.defaults[family] && (
              <span className="claude-default-needed" title={familyDefault}>{t("claudeDesktop.temporaryDefault")}</span>
            )}
          </header>

          {!isCollapsed && (
          <div id={`claude-lane-body-${family}`}>
          {lane.showSearch && (
            <input
              className="input claude-lane-search"
              type="search"
              placeholder={t("models.search")}
              aria-label={t("models.search")}
              value={laneSearch[family] ?? ""}
              onChange={event => {
                const next = event.target.value;
                setLaneSearch(current => ({ ...current, [family]: next }));
                // A new query starts from the first page; otherwise a previously expanded lane
                // would hide the very matches the user just searched for.
                setLaneLimit(current => ({ ...current, [family]: LANE_PAGE }));
              }}
            />
          )}

          <div className="claude-lane-models">
            {all.length === 0 ? (
              <div className="claude-lane-empty">{t("claudeDesktop.laneEmpty")}</div>
            ) : lane.noMatch ? (
              <div className="claude-lane-empty">{t("claudeDesktop.laneNoMatch")}</div>
            ) : lane.shown.map(model => {
              const assignment = profile.assignments[model.route];
              const context = formatContextWindow(model.contextWindow, t);
              const destination = destinations[model.route] ?? "opus";
              const rowOpen = openRows[model.route] ?? rowStartsOpen(model.route, effectiveDefaults[family]);
              return (
                <article
                  key={model.route}
                  className={`claude-model-card${rowOpen ? " open" : ""}`}
                  draggable={model.available}
                  onDragStart={event => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", model.route); }}
                >
                  {/* Summary: identification and triage only. Availability, context and
                      effort stay OUT of the fold because they are what you scan to pick a
                      default — only the edit affordances are hidden. */}
                  <button
                    type="button"
                    className="claude-model-summary"
                    aria-expanded={rowOpen}
                    aria-controls={`claude-model-body-${model.route}`}
                    onClick={() => setOpenRows(current => ({ ...current, [model.route]: !rowOpen }))}
                  >
                    <IconChevron
                      className="ocx-chevron"
                      width={12}
                      height={12}
                      aria-hidden="true"
                      style={{ transform: rowOpen ? "rotate(90deg)" : "none" }}
                    />
                    <span className="claude-model-names">
                      <strong title={model.label}>{model.label}</strong>
                      <code title={model.route}>{model.route}</code>
                    </span>
                    {context && <span className="claude-model-context">{context}</span>}
                    {/* Distinguish "we do not know the window" from "we know it is
                        small": a blank reads as broken. */}
                    {!context && <span className="claude-model-context claude-model-context-unknown">{t("claudeDesktop.contextUnknown")}</span>}
                    {/* Read-only view of the 1M capability the written config already
                        carries — distinct from the context number, because a 984k
                        model is below the threshold. */}
                    {model.supports1m === true && <span className="claude-1m-chip">{t("claudeDesktop.supports1m")}</span>}
                    {model.effortSupported === false && <span className="claude-effort-badge off">{t("claudeDesktop.effort.displayOnly")}</span>}
                    {model.effortSupported === true && <span className="claude-effort-badge on">{t("claudeDesktop.effort.supported")}</span>}
                    {profile.defaults[family] === model.route && (
                      <span className="claude-row-default">{t("claudeDesktop.defaultBadge")}</span>
                    )}
                    <span className={`badge ${model.available ? "badge-green" : "badge-muted"}`}>
                      {model.available ? t("claudeDesktop.available") : t("claudeDesktop.unavailable")}
                    </span>
                  </button>

                  {rowOpen && (
                  <div className="claude-model-body" id={`claude-model-body-${model.route}`}>
                  {effectiveDefaults[family] === model.route && profile.defaults[family] !== model.route && (
                    <span className="claude-effective-default">{t("claudeDesktop.temporaryDefault")}</span>
                  )}

                  <div className="claude-field">
                    <span>{t("claudeDesktop.alias")}</span>
                    <code className="claude-alias" title={assignment.alias}>{assignment.alias}</code>
                  </div>

                  <label className="claude-default-radio">
                    <input
                      type="radio"
                      name={`default-${family}`}
                      checked={profile.defaults[family] === model.route}
                      disabled={!model.available}
                      onChange={() => onSetDefault(model.route, family)}
                    />
                    {t("claudeDesktop.useAsDefault", { family: t(FAMILY_KEYS[family]) })}
                  </label>

                  {!model.available && assignment && (
                    <div className="claude-remove-row">
                      <span className="claude-remove-hint">
                        {(() => {
                          // A tier's default must be available, so removing the default of a tier
                          // with no available member also clears the tier's other stale routes.
                          const others = removalRoutes(profile, [model.route], models).length - 1;
                          return others > 0
                            ? t("claudeDesktop.removeUnavailableTierHint", { n: others })
                            : t("claudeDesktop.removeUnavailableHint");
                        })()}
                      </span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={disabled}
                        onClick={() => onRemoveUnavailable([model.route])}
                      >
                        {t("claudeDesktop.removeUnavailable")}
                      </button>
                    </div>
                  )}

                  <div className="claude-move-row">
                    <label htmlFor={`move-${model.route}`}>{t("claudeDesktop.moveTo")}</label>
                    <Select
                      id={`move-${model.route}`}
                      fullWidth
                      triggerClassName="h-[34px] py-1"
                      value={destination}
                      disabled={!model.available}
                      onChange={next => onDestination(model.route, next as Family)}
                      options={FAMILIES.map(option => ({ value: option, label: t(FAMILY_KEYS[option]) }))}
                    />
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={!model.available || destination === family}
                      onClick={() => onMove(model.route, destination)}
                    >
                      {t("claudeDesktop.move")}
                    </button>
                  </div>
                  </div>
                  )}
                </article>
              );
            })}
            {lane.hidden > 0 && (
              <button
                type="button"
                className="btn btn-ghost btn-sm claude-lane-more"
                onClick={() => setLaneLimit(current => ({ ...current, [family]: (current[family] ?? LANE_PAGE) + LANE_PAGE }))}
              >
                {t("models.showMore", { n: lane.hidden })}
              </button>
            )}
          </div>
          </div>
          )}
        </section>
        );
      })}
    </div>
    </details>
  );
}
