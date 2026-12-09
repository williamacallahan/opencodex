import { useCombosPage } from "./use-combos-page";
import { useCompatibilityMatrix } from "./use-compatibility-matrix";
import type { ModelsTab } from "./models-tab";

/**
 * The Combos and Compatibility data live here, above their panels, so the tab badges are
 * derived from the same payload the panels render. A count stays unknown (null) until the
 * tab has been opened: a tab nobody visited has nothing truthful to say.
 */
export function useModelsSecondaryPages(apiBase: string, tab: ModelsTab, mounted: ReadonlySet<ModelsTab>) {
  const combos = useCombosPage(apiBase, tab === "combos");
  const matrix = useCompatibilityMatrix(apiBase, tab === "compatibility");
  const comboCount = mounted.has("combos") && combos.data ? combos.data.combos.length : null;
  const compatibilityCount = mounted.has("compatibility") ? matrix.reportedCount : null;
  return { combos, matrix, comboCount, compatibilityCount };
}
