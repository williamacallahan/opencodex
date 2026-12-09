import { cn } from "@/lib/utils";
import type { TFn } from "../i18n/shared";
import { logsTabKeyDown, selectLogsTab, type LogsTab } from "./logs-tab-keydown";

/** The Logs / Debug tab buttons: a raised plate on the selected one. */
function tabClass(selected: boolean): string {
  return cn(
    "ui-v2 inline-flex h-7 cursor-pointer items-center rounded-[8px] px-3 text-[13px] font-medium transition-colors duration-200",
    "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-highlight",
    selected ? "bg-raised text-fg shadow-sm ring-1 ring-line dark:bg-surface-2" : "text-fg-subtle hover:text-fg-muted",
  );
}

export function LogsTabBar({ tab, t }: { tab: LogsTab; t: TFn }) {
  return (
    <div
      className="inline-flex items-center gap-0.5 rounded-control bg-surface p-0.5 ring-1 ring-inset ring-line"
      role="tablist"
      aria-label={t("nav.logs")}
    >
      <button
        type="button"
        role="tab"
        id="logs-tab-logs"
        aria-selected={tab === "logs"}
        aria-controls="logs-panel-logs"
        tabIndex={tab === "logs" ? 0 : -1}
        className={tabClass(tab === "logs")}
        onClick={() => selectLogsTab("logs")}
        onKeyDown={logsTabKeyDown}
      >
        {t("logs.tabLogs")}
      </button>
      <button
        type="button"
        role="tab"
        id="logs-tab-debug"
        aria-selected={tab === "debug"}
        aria-controls="logs-panel-debug"
        tabIndex={tab === "debug" ? 0 : -1}
        className={tabClass(tab === "debug")}
        onClick={() => selectLogsTab("debug")}
        onKeyDown={logsTabKeyDown}
      >
        {t("logs.tabDebug")}
      </button>
    </div>
  );
}
