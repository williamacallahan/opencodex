import ErrorBoundary from "../components/ErrorBoundary";
import { useT } from "../i18n/shared";
import { CombosView } from "./Combos";
import { CompatibilityMatrixView } from "./CompatibilityMatrix";
import type { CombosPage } from "./use-combos-page";
import type { CompatibilityMatrixState } from "./use-compatibility-matrix";
import { modelsPanelDomId, modelsTabDomId, type ModelsTab } from "./models-tab";
import RoutingProfiles from "./RoutingProfiles";

/**
 * Combos, Routing, and Compatibility. The panel SHELL is always present; only its contents mount
 * lazily. A conditional wrapper left the tab's `aria-controls` pointing at an element that did
 * not exist until the tab had been visited once.
 */
export default function ModelsSecondaryPanels({
  tab, mounted, apiBase, combos, matrix, onRoutingCount,
}: {
  tab: ModelsTab;
  mounted: ReadonlySet<ModelsTab>;
  apiBase: string;
  combos: CombosPage;
  matrix: CompatibilityMatrixState;
  onRoutingCount: (count: number | null) => void;
}) {
  const t = useT();
  return (
    <>
  <div
    className="models-tab-panel models-tab-panel--fill"
    role="tabpanel"
    id={modelsPanelDomId("combos")}
    aria-labelledby={modelsTabDomId("combos")}
    hidden={tab !== "combos"}
  >
    {mounted.has("combos") && (
      <ErrorBoundary
        pageName={t("models.tab.combos")}
        title={t("errorBoundary.title")}
        message={t("errorBoundary.message")}
        detailsLabel={t("errorBoundary.details")}
        reloadLabel={t("errorBoundary.reload")}
      >
        <CombosView apiBase={apiBase} active={tab === "combos"} page={combos} />
      </ErrorBoundary>
    )}
  </div>

  <div
    className="models-tab-panel"
    role="tabpanel"
    id={modelsPanelDomId("routing")}
    aria-labelledby={modelsTabDomId("routing")}
    hidden={tab !== "routing"}
  >
    {mounted.has("routing") && (
      <ErrorBoundary
        pageName={t("models.tab.routing")}
        title={t("errorBoundary.title")}
        message={t("errorBoundary.message")}
        detailsLabel={t("errorBoundary.details")}
        reloadLabel={t("errorBoundary.reload")}
      >
        <RoutingProfiles apiBase={apiBase} active={tab === "routing"} onCountChange={onRoutingCount} />
      </ErrorBoundary>
    )}
  </div>

  <div
    className="models-tab-panel"
    role="tabpanel"
    id={modelsPanelDomId("compatibility")}
    aria-labelledby={modelsTabDomId("compatibility")}
    hidden={tab !== "compatibility"}
  >
    {mounted.has("compatibility") && (
      <ErrorBoundary
        pageName={t("models.tab.compatibility")}
        title={t("errorBoundary.title")}
        message={t("errorBoundary.message")}
        detailsLabel={t("errorBoundary.details")}
        reloadLabel={t("errorBoundary.reload")}
      >
        <CompatibilityMatrixView matrix={matrix} />
      </ErrorBoundary>
    )}
  </div>
    </>
  );
}
