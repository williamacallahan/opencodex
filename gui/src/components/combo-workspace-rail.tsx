import type { ComboItem, ComboSections } from "../combo-workspace-data";
import { IconChevron, IconPlus, IconSearch, IconShuffle } from "../icons";
import { useT } from "../i18n/shared";

/** Left rail of the combos workspace: header actions, search, and the grouped combo list. */
export function ComboWorkspaceRail({
  combos,
  filtered,
  sections,
  query,
  onQueryChange,
  activeId,
  creatingFirstCombo,
  jevAutoExists,
  onSelect,
  onAddClick,
  onAddJev,
}: {
  combos: ComboItem[];
  filtered: ComboItem[];
  sections: ComboSections;
  query: string;
  onQueryChange: (query: string) => void;
  activeId: string | null;
  creatingFirstCombo: boolean;
  jevAutoExists: boolean;
  onSelect: (id: string) => void;
  onAddClick: () => void;
  onAddJev: () => void;
}) {
  const t = useT();
  return (
    <aside className="combos-workspace-rail" aria-label={t("cws.railAria")}>
      <div className="combos-workspace-rail-header">
        <div className="combos-workspace-rail-heading">
          <div className="combos-workspace-rail-title">{t("nav.combos")}</div>
          <div className="combos-workspace-rail-count">{combos.length}</div>
        </div>
        <button type="button" className={`btn ${creatingFirstCombo ? "btn-ghost" : "btn-primary"} btn-sm`} onClick={onAddClick} aria-label={t("cws.add")}>
          <IconPlus width={14} height={14} /> {t("cws.add")}
        </button>
      </div>
      <div className="cwi-jev-quick-action">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={onAddJev}
          disabled={jevAutoExists}
          title={jevAutoExists ? t("cws.jev.exists") : t("cws.jev.setupHint")}
        >
          <IconShuffle width={14} height={14} /> {t("cws.jev.create")}
        </button>
        {jevAutoExists && <span className="muted">{t("cws.jev.exists")}</span>}
      </div>
      {/* Search has no decision value until at least one combo exists. */}
      {combos.length > 0 && (
      <div className="cwi-search-row">
        <div className="cwi-search-wrap">
          <IconSearch className="cwi-search-icon" aria-hidden="true" />
          <input
            className="input cwi-search-input"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={t("cws.searchPlaceholder")}
            aria-label={t("cws.searchPlaceholder")}
          />
        </div>
      </div>
      )}
      <div className="combos-workspace-rail-list">
        {creatingFirstCombo ? (
          <div className="combos-workspace-rail-empty"><strong>{t("cws.emptyTitle")}</strong><p>{t("cws.empty.createDesc")}</p></div>
        ) : filtered.length === 0 && combos.length > 0 ? (
          <p className="muted" style={{ padding: "16px" }}>{t("cws.noSearchResults")}</p>
        ) : (
          <>
            {([
              ["failover", sections.failover, "cws.group.failover"],
              ["round-robin", sections.roundRobin, "cws.group.roundRobin"],
              ["other", sections.other, "cws.group.other"],
            ] as const).map(([key, items, labelKey]) => (
              items.length > 0 ? (
                <div key={key} className="combos-workspace-rail-group">
                  <div className="combos-workspace-rail-group-head">
                    <span className="pwi-dot" aria-hidden="true" />
                    {t(labelKey)}
                    <span className="combos-workspace-rail-count">{items.length}</span>
                  </div>
                  {items.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`combos-workspace-rail-row${activeId === item.id ? " combos-workspace-rail-row--selected" : ""}`}
                      onClick={() => onSelect(item.id)}
                      aria-current={activeId === item.id ? "true" : undefined}
                    >
                      <span className="combos-workspace-rail-icon" aria-hidden="true">
                        <IconShuffle width={16} height={16} />
                      </span>
                      <span className="combos-workspace-rail-name">{item.model}</span>
                      <span className="combos-workspace-rail-meta">
                        {item.targets.length === 1
                          ? t("cws.targetCountOne")
                          : t("cws.targetCount", { count: item.targets.length })}
                      </span>
                      <IconChevron className="combos-workspace-rail-chevron" aria-hidden="true" />
                    </button>
                  ))}
                </div>
              ) : null
            ))}
          </>
        )}
      </div>
    </aside>
  );
}
