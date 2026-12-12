import { useId, useState } from "react";
import { useT } from "../../i18n/shared";
import { IconTrash } from "../../icons";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import { formatProviderDisplayName } from "../../provider-icons";
import { RailRow } from "./ProviderRail";

export default function ProviderRailList({
  providers, emptyMessage, selectedName, railTabbableName, modelCounts, modelCountsReady, defaultProvider,
  duplicateDisplayNames, onSelect, onFocusName, onRemoveProvider,
}: {
  providers: WorkspaceItem[];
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
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  return (<>
    <div
      id={listId}
      className="pws-rail-list"
      data-expanded={expanded}
      role="listbox"
      aria-label={t("pws.providersAria")}
      onKeyDown={e => {
        const { key } = e;
        if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return;
        const options = e.currentTarget.querySelectorAll<HTMLElement>('[role="option"]');
        if (options.length === 0) return;
        e.preventDefault();
        if (key === "Home" || key === "End") {
          options[key === "Home" ? 0 : options.length - 1]?.focus();
          return;
        }
        const active = document.activeElement;
        const index = Array.prototype.indexOf.call(options, active);
        const delta = key === "ArrowDown" ? 1 : -1;
        const next = index < 0 ? (delta > 0 ? 0 : options.length - 1) : (index + delta + options.length) % options.length;
        options[next]?.focus();
      }}
    >
      {emptyMessage !== null && <span className="muted pws-rail-empty" role="status">{emptyMessage}</span>}
      {providers.map(item => (
        <div key={item.name} className="pws-rail-row-wrap" role="presentation">
          <RailRow
            item={item}
            selected={selectedName === item.name}
            tabbable={railTabbableName === item.name}
            modelCount={modelCountsReady && Object.hasOwn(modelCounts, item.name) ? modelCounts[item.name] : undefined}
            isDefault={defaultProvider === item.name}
            showConfigId={duplicateDisplayNames.has(formatProviderDisplayName(item.name, t))}
            onClick={() => onSelect(item.name)}
            onFocus={() => onFocusName(item.name)}
          />
          {onRemoveProvider && (
            <button
              type="button"
              className="pws-rail-row-remove"
              // Keyboard and screen-reader users have the labelled action in the detail header.
              tabIndex={-1}
              aria-hidden="true"
              onClick={event => {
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
    {providers.length > 4 && <button type="button" className="btn btn-ghost btn-sm pws-rail-expand"
      aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(value => !value)}>
      {t("models.workspace.allProviders")}
    </button>}
  </>);
}
