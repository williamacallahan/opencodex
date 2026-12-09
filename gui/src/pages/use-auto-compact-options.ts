import { useMemo } from "react";
import { useT } from "../i18n/shared";
import { AUTO_COMPACT_WINDOW_DEFAULT, formatCompactWindow } from "./claude-code-types";

/**
 * Auto-compact window presets (devlog 020 + user request): dropdown like the model
 * pickers. "" means "use the runtime default"; a saved off-ladder value is surfaced as
 * its own option. The default itself is on the ladder so the empty choice and the
 * explicit one are visibly the same number.
 */
export function useAutoCompactOptions(autoCompactWindow: number | null, localeTag: string) {
  const t = useT();
  const autoCompactOptions = useMemo(() => {
    const ladder = [
      100_000, 200_000, 250_000, 300_000, 350_000, 400_000, 500_000, 600_000, 750_000,
      AUTO_COMPACT_WINDOW_DEFAULT, 900_000, 1_000_000,
    ].sort((a, b) => a - b);
    // Compact SI-style units (1M / 350k) — technical number format, not prose.
    const current = autoCompactWindow;
    const values = current !== null && !ladder.includes(current) ? [...ladder, current].sort((a, b) => a - b) : ladder;
    return [
      // The label carries the number instead of hardcoding it in nine locale files, which
      // is how "350k (default)" survived a default change.
      { value: "", label: t("claude.autoCompactDefault", { value: formatCompactWindow(AUTO_COMPACT_WINDOW_DEFAULT, localeTag) }) },
      ...values.map(value => ({ value: String(value), label: formatCompactWindow(value, localeTag) })),
    ];
  }, [autoCompactWindow, t, localeTag]);
  return autoCompactOptions;
}
