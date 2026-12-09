import { useCallback, useMemo, type KeyboardEvent } from "react";
import { useT } from "../../i18n/shared";
import type { ProviderAuthSurface } from "../../provider-workspace/auth";

export type ProviderDetailTab = "overview" | "models" | "usage" | "accounts" | "settings";

/** The detail tablist: roving tabindex with arrow, Home and End navigation. */
export default function ProviderDetailTabs({ tab, authSurface, onSelect }: {
  tab: ProviderDetailTab;
  authSurface: ProviderAuthSurface;
  onSelect: (next: ProviderDetailTab) => void;
}) {
  const t = useT();
  const tabs = useMemo<{ id: ProviderDetailTab; label: string }[]>(() => [
    { id: "overview", label: t("pws.tab.overview") },
    { id: "models", label: t("pws.tab.models") },
    { id: "usage", label: t("pws.tab.usage") },
    ...(authSurface ? [{ id: "accounts" as const, label: authSurface === "api-keys" ? t("pws.apiKeys") : t("pws.tab.accounts") }] : []),
    { id: "settings", label: t("pws.tab.settings") },
  ], [authSurface, t]);

  const onTabKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    onSelect(tabs[next]!.id);
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]
      ?.focus();
  }, [onSelect, tabs]);

  return (
    <div className="pws-detail-tabs" role="tablist">
      {tabs.map((candidate, index) => (
        <button
          key={candidate.id}
          type="button"
          role="tab"
          id={`pws-tab-${candidate.id}`}
          aria-controls={`pws-panel-${candidate.id}`}
          aria-selected={tab === candidate.id}
          tabIndex={tab === candidate.id ? 0 : -1}
          className={`pws-detail-tab${tab === candidate.id ? " pws-detail-tab--active" : ""}`}
          onClick={() => onSelect(candidate.id)}
          onKeyDown={event => onTabKeyDown(event, index)}
        >
          {candidate.label}
        </button>
      ))}
    </div>
  );
}
