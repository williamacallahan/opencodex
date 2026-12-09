import { useEffect, useState } from "react";
import { readModelsTab, type ModelsTab } from "./pages/models-tab";

/**
 * The Models tab named by the hash. App needs it for one reason only: the full-bleed combos
 * modifier lives on `.main-inner`, which is App's element. Models owns every other tab concern.
 */
export function useModelsTabFromHash(): ModelsTab {
  const [modelsTab, setModelsTab] = useState<ModelsTab>(readModelsTab);
  useEffect(() => {
    const syncModelsTab = () => setModelsTab(readModelsTab());
    window.addEventListener("hashchange", syncModelsTab);
    window.addEventListener("popstate", syncModelsTab);
    return () => {
      window.removeEventListener("hashchange", syncModelsTab);
      window.removeEventListener("popstate", syncModelsTab);
    };
  }, []);
  return modelsTab;
}
