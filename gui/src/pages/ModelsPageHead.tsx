import { CodexStaleBanner } from "../components/codex-stale-banner";
import { Button } from "@/components/ui-v2/button";
import { ModelsAbout } from "../components/v2-models/models-about";
import { useT, type TKey } from "../i18n/shared";
import { IconRefresh } from "../icons";
import { ModelCatalogDelivery } from "./models-catalog-state";
import { ModelsReloadFocusBoundary } from "./models-reload-focus-boundary";
import type { ModelsTab } from "./models-tab";
import type { useModelsAppServerState } from "./use-models-app-server-state";

/** One plain lead line per tab; a longer description (if any) opens from the "?" beside it. */
const SUBTITLE_TKEY: Record<ModelsTab, [lede: TKey, about?: TKey]> = {
  catalog: ["modelsV2.ledeCatalog", "models.subtitle"],
  combos: ["modelsV2.ledeCombos", "models.subtitle.combos"],
  routing: ["models.subtitle.routing"],
  compatibility: ["models.subtitle.compatibility"],
};

/**
 * Title, one plain line for the active tab, and the one page action. The long
 * description and the catalog's delivery process open from "?", rendered here rather
 * than in the panel because hidden panels stay mounted.
 */
export default function ModelsPageHead({ tab, appServer, connected, catalogSyncedAt }: {
  tab: ModelsTab;
  appServer: ReturnType<typeof useModelsAppServerState>;
  connected: boolean;
  catalogSyncedAt?: string;
}) {
  const t = useT();
  const { appServerState, reloadHeadRef, reloadBannerRef, codexRestarting, handleCodexRestart } = appServer;
  return (
  <ModelsReloadFocusBoundary stale={appServerState === "stale"} headRef={reloadHeadRef} bannerRef={reloadBannerRef}>
    <div className="page-head">
      <div className="ui-v2 flex min-w-0 flex-col gap-1">
        <h2 className="m-0 text-title font-semibold tracking-[-0.025em] text-fg">{t("nav.models")}</h2>
        <p className="m-0 text-[14px] leading-5 text-fg-muted">{t(SUBTITLE_TKEY[tab][0])}</p>
      </div>
      <div className="page-head-actions">
        {SUBTITLE_TKEY[tab][1] && <ModelsAbout key={tab} text={t(SUBTITLE_TKEY[tab][1])}>
          {tab === "catalog" && <ModelCatalogDelivery connected={connected} catalogSyncedAt={catalogSyncedAt} />}
        </ModelsAbout>}
        {appServerState !== "stale" && <Button data-models-reload-action ref={reloadHeadRef} variant="outline" size="sm" onClick={() => { void handleCodexRestart(); }} disabled={codexRestarting}>
          <span className={codexRestarting ? "inline-flex animate-spin" : "inline-flex"}><IconRefresh aria-hidden="true" /></span>
          {codexRestarting ? t("dash.codexRestarting") : t("dash.codexRestart")}
        </Button>}
      </div>
    </div>
    <CodexStaleBanner
      state={appServerState} actionRef={reloadBannerRef}
      controller={{ restarting: codexRestarting, restart: handleCodexRestart }}
    />
  </ModelsReloadFocusBoundary>
  );
}
