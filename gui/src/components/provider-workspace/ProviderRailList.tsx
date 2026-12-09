import { useT } from "../../i18n/shared";
import { IconTrash } from "../../icons";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import { formatProviderDisplayName } from "../../provider-icons";
import { RailRow } from "./ProviderRail";

export type RailGroup = { id: string; label: string; count: number; ariaLabel: string; items: WorkspaceItem[] };

/** Keyboard-navigable grouped provider list of the workspace rail. */
export default function ProviderRailList({
  railGroups, emptyMessage, selectedName, railTabbableName, modelCounts, modelCountsReady, defaultProvider,
  duplicateDisplayNames, onSelect, onFocusName, onRemoveProvider,
}: {
  railGroups: RailGroup[];
  /** Shown when every group is empty; null renders no message. */
  emptyMessage: string | null;
  selectedName: string | null;
  railTabbableName: string | null;
  modelCounts: Record<string, number>;
  /** False until the first model snapshot arrives, so rows show no count rather than 0. */
  modelCountsReady: boolean;
  defaultProvider: string;
  duplicateDisplayNames: ReadonlySet<string>;
  onSelect: (name: string) => void;
  onFocusName: (name: string) => void;
  onRemoveProvider?: (name: string) => void;
}) {
  const t = useT();
  return (
    <div
      className="pws-rail-list"
      role="listbox"
      aria-label={t("pws.providersAria")}
      onKeyDown={e => {
        const options = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'));
        if (options.length === 0) return;
        const active = document.activeElement as HTMLElement | null;
        const idx = options.findIndex(el => el === active || el.contains(active));
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const delta = e.key === "ArrowDown" ? 1 : -1;
          const next = idx < 0 ? (delta > 0 ? 0 : options.length - 1) : (idx + delta + options.length) % options.length;
          options[next]?.focus();
          return;
        }
        if (e.key === "Home") { e.preventDefault(); options[0]?.focus(); return; }
        if (e.key === "End") { e.preventDefault(); options[options.length - 1]?.focus(); }
      }}
    >
      {emptyMessage !== null && (
        <span className="muted pws-rail-empty" role="status">
          {emptyMessage}
        </span>
      )}
      {railGroups.map(({ id, label, count, ariaLabel, items }) => {
        if (items.length === 0) return null;
        return (
          <div key={id} className="pws-rail-group" role="group" aria-label={ariaLabel}>
            <div className="pws-rail-group-head" aria-hidden="true">
              <span className="pws-rail-group-label">{label}</span>
              <span className="pws-rail-group-count">{count}</span>
            </div>
            {items.map(item => (
              // The wrapper exists so the delete control can be a SIBLING of the row.
              // The row is a <button role="option">, so nesting an interactive child
              // inside it would be invalid HTML, break listbox focus tracking
              // (el.contains(active) would treat the trash button as the option), and
              // let one click both select and delete.
              <div key={item.name} className="pws-rail-row-wrap">
                <RailRow
                  item={item}
                  selected={selectedName === item.name}
                  tabbable={railTabbableName === item.name}
                  modelCount={modelCountsReady ? (Object.hasOwn(modelCounts, item.name) ? modelCounts[item.name] : 0) : undefined}
                  isDefault={defaultProvider === item.name}
                  showConfigId={duplicateDisplayNames.has(formatProviderDisplayName(item.name, t))}
                  onClick={() => onSelect(item.name)}
                  onFocus={() => onFocusName(item.name)}
                />
                {onRemoveProvider && (
                  <button
                    type="button"
                    className="pws-rail-row-remove"
                    // Mouse accelerator only. Keyboard and screen-reader users already
                    // have the labelled delete control in the provider detail header,
                    // and adding this to the tab order would disturb option roving.
                    tabIndex={-1}
                    aria-hidden="true"
                    onClick={event => {
                      // Defensive only: as a sibling this never reaches the row's
                      // handler, but it keeps the intent explicit if the wrapper ever
                      // gains a click handler of its own.
                      event.stopPropagation();
                      onRemoveProvider(item.name);
                    }}
                    title={t("pws.removeConfirmTitle")}
                  >
                    <IconTrash width={14} height={14} />
                  </button>
                )}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}
