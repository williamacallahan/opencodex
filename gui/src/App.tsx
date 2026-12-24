import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { useKeyedClientResource } from "./client-resource";
import { useModelsTabFromHash } from "./use-models-tab-from-hash";
import { useThemePreference } from "./use-theme-preference";
import { useActionFeedback } from "./use-action-feedback";
import { useSharedSession } from "./use-shared-session";
import { useApiTargetDiscovery } from "./use-api-target-discovery";
import { useRemoteWorkspaceAvailability } from "./use-remote-workspace-availability";
import { useNavDrawer } from "./use-nav-drawer";
import { useDesktopExternalLinks } from "./use-desktop-external-links";
import { useProxyStop } from "./use-proxy-stop";
import { useSessionLogout } from "./use-session-logout";
import { withAssetDeadline } from "./asset-deadline";
import Home from "./pages/Home";
import ErrorBoundary from "./components/ErrorBoundary";
import { DataSurfaceSkeleton } from "./components/data-surface";
import QuotaSummaryBar from "./components/quota-summary-bar/QuotaSummaryBar";
import { DesktopStarOnboarding } from "./components/desktop-star-onboarding";
import { IconMenu, IconPower, IconX, IconRefresh } from "./icons";
import { groupForPage, visibleGroupPages } from "./nav-groups";
import { SectionSwitcher } from "./components/SectionSwitcher";
import { useT, type TKey } from "./i18n/shared";
import { Notice, ToastNotice } from "./ui";
import { configureApiTargets, hasApiSession, hasRememberedDashboardDevice, installApiAuthFetch } from "./api";
import { apiBaseForPlane, apiTargetIdentity, isConnectedRuntime, runtimeRoleFromDocument, standaloneApiTargets } from "./api-targets";
import { ConnectPairingForm } from "./connect-pairing";
import { validateRemoteLinkSession } from "./connect-pairing-transport";
import { type Page } from "./app-routing";
import { useAppRouteState } from "./use-app-route-state";
import { useCodexRestart } from "./use-codex-restart";
import { hostOs, isDesktopShell, openDesktopCliPage, openDesktopUpdatePage } from "./lib/desktop-shell";
import { machineHealthPath, proxyHealthOnline, readManagementHealth } from "./lib/proxy-health";
import { zoomManagedOn } from "./lib/desktop-zoom";
import { useSidebarCollapse } from "./use-sidebar-collapse";
import { useDesktopZoom } from "./use-desktop-zoom";
import { AppSidebar } from "./components/app-sidebar";
import { AppBrandButton } from "./components/app-brand-button";
import { MainTopStrip, SidebarTopStrip } from "./components/app-titlebar";
import { watchMacTitlebarMetrics, windowChromeHandlers } from "./lib/window-chrome";

const AdvancedHub = lazy(() => withAssetDeadline(import("./pages/AdvancedHub")));
const Advisor = lazy(() => withAssetDeadline(import("./pages/Advisor")));
const CodexSet = lazy(() => withAssetDeadline(import("./pages/CodexSet")));
const Dashboard = lazy(() => withAssetDeadline(import("./pages/Dashboard")));
const Integrations = lazy(() => withAssetDeadline(import("./pages/Integrations")));
const Logs = lazy(() => withAssetDeadline(import("./pages/Logs")));
const Models = lazy(() => withAssetDeadline(import("./pages/Models")));
const Prices = lazy(() => withAssetDeadline(import("./pages/Prices")));
const Providers = lazy(() => withAssetDeadline(import("./pages/Providers")));
const RemoteLink = lazy(() => withAssetDeadline(import("./pages/RemoteLink")));
const RemoteWorkspace = lazy(() => withAssetDeadline(import("./pages/RemoteWorkspace")));
const SetupHub = lazy(() => withAssetDeadline(import("./pages/SetupHub")));
const Startup = lazy(() => withAssetDeadline(import("./pages/Startup")));
const Storage = lazy(() => withAssetDeadline(import("./pages/Storage")));
const Subagents = lazy(() => withAssetDeadline(import("./pages/Subagents")));
const Usage = lazy(() => withAssetDeadline(import("./pages/Usage")));

const PAGE_TKEY: Record<Page, TKey> = {
  home: "shellV2.navHome",
  setup: "shellV2.pageChecklist",
  advanced: "shellV2.pageAllSettings",
  // The old dashboard is now the "Proxy details" member of the Advanced row.
  dashboard: "shellV2.pageProxyDetails",
  startup: "nav.startup",
  providers: "nav.providers",
  models: "nav.models",
  subagents: "nav.subagents",
  advisor: "nav.advisor",
  logs: "nav.logs",
  usage: "nav.usage",
  prices: "nav.prices",
  storage: "nav.storage",
  remote: "nav.remote",
  "remote-workspace": "nav.remoteWorkspace",
  "codex-set": "nav.codexSet",
  integrations: "nav.connect",
  claude: "nav.claude",
};

const API_BASE = import.meta.env.VITE_API_BASE || "";
const INITIAL_TARGETS = standaloneApiTargets(API_BASE);
configureApiTargets(INITIAL_TARGETS);
installApiAuthFetch();


export interface RemoteWorkspaceRouteProps {
  available: boolean;
  apiBase: string;
  hubOrigin: string;
  onOpenRemoteLink: () => void;
}

export function RemoteWorkspaceRoute({ available, apiBase, hubOrigin, onOpenRemoteLink }: RemoteWorkspaceRouteProps): ReactElement {
  const t = useT();
  if (!available) {
    return <section className="panel"><h2>{t("nav.remoteWorkspace")}</h2><Notice tone="warn">{t("link.workspaceUnavailable")} <button type="button" className="link-btn" onClick={onOpenRemoteLink}>{t("nav.remote")}</button></Notice></section>;
  }
  return <RemoteWorkspace apiBase={apiBase} hubOrigin={hubOrigin} />;
}

/*
 * The section switcher hides once only one member is left (Remote Workspace becoming
 * unavailable). If a switcher button had focus, hand it to this page's sidebar row when that
 * row is on screen, else to the main region, so keyboard focus never drops to <body>.
 */
function focusAfterSwitcher(): void {
  const row = document.querySelector<HTMLElement>(".sidebar .nav-item.active");
  const box = row?.getBoundingClientRect();
  const onScreen = !!box && box.width > 0 && box.height > 0
    && box.right > 0 && box.left < window.innerWidth
    && box.bottom > 0 && box.top < window.innerHeight;
  if (row && onScreen) {
    row.focus({ preventScroll: true });
    return;
  }
  const main = document.querySelector<HTMLElement>("main.main");
  if (!main) return;
  main.tabIndex = -1;
  main.focus({ preventScroll: true });
}

export default function App() {
  const { page, navigateToPage } = useAppRouteState();
  const modelsTab = useModelsTabFromHash();
  const { theme, setTheme } = useThemePreference();
  const t = useT();
  const [hubPairingOpen, setHubPairingOpen] = useState(false);
  const { actionFeedback, setActionFeedback, report } = useActionFeedback();
  const { sharedSessionReady, setSharedSessionReady, sharedSessionEpoch, setSharedSessionEpoch } = useSharedSession();
  const { targets, targetsSettled, targetError } = useApiTargetDiscovery(API_BASE, INITIAL_TARGETS, setSharedSessionReady);

  const machineBase = apiBaseForPlane("machine", targets);
  const sharedBase = apiBaseForPlane("shared", targets);
  const sharedTarget = apiTargetIdentity(targets);

  const remoteWorkspaceAvailable = useRemoteWorkspaceAvailability(page, sharedSessionReady, sharedBase);
  // The sidebar row that owns this page, and the members its switcher may offer.
  const activeGroup = groupForPage(page);
  const sectionPages = activeGroup ? visibleGroupPages(activeGroup, { remoteWorkspaceAvailable }) : [];
  // Claude is a tab inside Connect: both pages render one Integrations shell under one
  // boundary, so moving between Claude and another Connect tab keeps drafts and focus.
  const shellPage: Page = page === "claude" ? "integrations" : page;
  const deferredPage = page !== "home";
  // A Hub can serve the dashboard on a public HTTPS origin without requiring an admin token.
  // Such a request cannot mint the ordinary loopback session; only an operator-paired session
  // can manage Remote Link. Pairing recovery therefore follows the actual runtime role and the
  // RemoteLink authorization result, not the unrelated admin-token prompt policy.
  const hubPairingAvailable = page === "remote" && runtimeRoleFromDocument() === "hub";
  const remotePairingFormOpen = hubPairingAvailable && hubPairingOpen;

  // Codex-style rail collapse on wide screens, persisted; Cmd/Ctrl+B toggles too.
  const desktopShell = isDesktopShell();
  const { collapsed: navCollapsed, toggle: toggleNavCollapse } = useSidebarCollapse({ shortcut: desktopShell });
  const desktopMac = desktopShell && hostOs() === "macos";
  const zoomManaged = desktopShell && zoomManagedOn(hostOs());
  const desktopZoom = useDesktopZoom({ managed: zoomManaged });
  const { navOpen, setNavOpen, menuBtnRef, sidebarRef } = useNavDrawer();
  const appRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (desktopMac && appRef.current) return watchMacTitlebarMetrics(appRef.current);
  }, [desktopMac]);
  // Menu search and row shortcuts live in SidebarNav; App only says how to show the rail
  // (expand the collapsed rail, open the phone drawer) and how to navigate.
  const revealSidebar = useCallback(() => {
    if (navCollapsed) toggleNavCollapse();
    if (typeof window.matchMedia === "function" && window.matchMedia("(max-width: 760px)").matches) setNavOpen(true);
  }, [navCollapsed, toggleNavCollapse, setNavOpen]);
  // Deliberate sidebar navigation — push a history entry and close the phone drawer.
  const sidebarNavigate = (target: Page) => {
    navigateToPage(target);
    setNavOpen(false);
  };
  const sidebarPageLabel = (target: Page) => t(PAGE_TKEY[target]);
  const sidebarPageAvailable = (target: Page) => target !== "remote-workspace" || remoteWorkspaceAvailable;
  useDesktopExternalLinks();

  // A connected Child's machine plane is its machine listener even before discovery settles
  // (or when it fails), so the served role counts as well as the discovered targets.
  const healthPath = machineHealthPath(targets.connected || isConnectedRuntime());
  const healthPoll = useKeyedClientResource(
    `app-health:${machineBase}${healthPath}`,
    [machineBase, healthPath, targetsSettled],
    signal => readManagementHealth(machineBase, healthPath, signal),
    { pollMs: 30_000, enabled: targetsSettled },
  );

  const displayedVersion: string = healthPoll.data?.version ?? __APP_VERSION__;
  // The sidebar status follows the health check: a failed or missing health route is "Offline",
  // never a default "Online". Before the first answer it stays Online, as the page itself
  // loaded from this proxy.
  const proxyOnline = proxyHealthOnline(healthPoll.data, healthPoll.error);
  const uptime = proxyOnline ? healthPoll.data?.uptime ?? null : null;
  // The sidebar row is narrow, so it shows the time alone; the status word is its tooltip.
  const uptimeLabel = uptime === null ? undefined : t("shellV2.uptimeValue", { h: String(Math.floor(uptime / 3600)), m: String(Math.floor((uptime % 3600) / 60)) });

  // The sidebar control is on every page, including Models. Bumping an epoch on a
  // settled restart lets the models tab re-read staleness without the two surfaces
  // sharing a controller — the backend is already single-flight, so what is missing
  // is invalidation, not mutual exclusion.
  const [codexRestartEpoch, setCodexRestartEpoch] = useState(0);
  const { restarting: codexRestarting, restart: handleCodexRestart } = useCodexRestart(sharedBase, {
    onSettled: () => setCodexRestartEpoch(epoch => epoch + 1),
    report,
  });

  const { stopping, handleStop } = useProxyStop({ t, connected: targets.connected, machineBase, report });

  const { sessionLoggingOut, handleSessionLogout } = useSessionLogout({ t, report, setSharedSessionReady });
  const deviceForgetAvailable = hasRememberedDashboardDevice("shared");
  const endSessionLabel = t(deviceForgetAvailable ? "connection.forgetDevice" : "connection.sessionLogout");

  // One node, two mount points (mobile topbar and drawer head); closing the drawer is required
  // because the second mount lives inside it. `navigateToPage` pushes a history entry, so Back
  // still returns to where the user came from.
  const brand = (
    <AppBrandButton
      onHome={() => { navigateToPage("home"); setNavOpen(false); }}
      current={page === "home"}
      version={displayedVersion}
    />
  );
  const stripBrand = <AppBrandButton strip onHome={() => navigateToPage("home")} current={page === "home"} />;

  const quotaSummary = targetsSettled && page !== "startup" && (!targets.connected || sharedSessionReady) && (
    <ErrorBoundary key={sharedBase} pageName={t("quotaSummary.aria")} title={t("errorBoundary.title")} message={t("errorBoundary.message")} detailsLabel={t("errorBoundary.details")} reloadLabel={t("errorBoundary.reload")}>
      <QuotaSummaryBar apiBase={sharedBase} />
    </ErrorBoundary>
  );

  return (
    <div ref={appRef} className={`app${desktopShell ? " app--desktop" : ""}${desktopMac ? " app--macos" : ""}${navCollapsed ? " app--nav-collapsed" : ""}`}>
      <DesktopStarOnboarding
        apiBase={sharedBase}
        enabled={targetsSettled && !targets.connected && !isConnectedRuntime() && !targetError}
      />
      {actionFeedback && (
        <ToastNotice tone={actionFeedback.tone} onDismiss={() => setActionFeedback(null)} dismissLabel={t("common.close")}>
          {actionFeedback.text}
        </ToastNotice>
      )}
      {/* inert while the drawer is open: keeps focus and assistive tech inside the drawer */}
      {/* At narrow widths the sidebar strip is hidden and the main strip scrolls away, so in
          the desktop shell the sticky header is the window's drag surface. */}
      <header className="mobile-topbar" inert={navOpen} {...(desktopShell ? windowChromeHandlers() : {})}>
        <button ref={menuBtnRef} type="button" className="menu-toggle" onClick={() => setNavOpen(o => !o)}
          aria-expanded={navOpen} aria-controls="app-sidebar"
          aria-label={t(navOpen ? "nav.closeMenu" : "nav.openMenu")} title={t(navOpen ? "nav.closeMenu" : "nav.openMenu")}>
          <IconMenu />
        </button>
        {brand}
        <div className="mobile-topbar-actions">
          {(targets.connected || deviceForgetAvailable) && sharedSessionReady && (
            <button type="button" className="sidebar-orb" onClick={() => { void handleSessionLogout(); }} disabled={sessionLoggingOut}
              aria-label={sessionLoggingOut ? t("connection.sessionLoggingOut") : endSessionLabel} title={endSessionLabel}>
              <IconX />
            </button>
          )}
          <button type="button" className="sidebar-orb sidebar-orb--danger" onClick={handleStop} disabled={stopping}
            aria-label={t(targets.connected ? "connection.disconnect" : "dash.stop")} title={t(targets.connected ? "connection.disconnect" : "dash.stop")}>
            <IconPower />
          </button>
          <button type="button" className="sidebar-orb"
            onClick={() => { void handleCodexRestart(); }} disabled={codexRestarting}
            aria-label={t("dash.codexRestart")} title={t("dash.codexRestart")}>
            <IconRefresh />
          </button>
        </div>
      </header>
      {navOpen && <div className="drawer-scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />}
      {/* Fixed to the window's top-left; kept outside .sidebar so the sidebar's
         backdrop-filter containing block can't clip it to 0 width when collapsed. */}
      <SidebarTopStrip collapsed={navCollapsed} onToggle={toggleNavCollapse} brand={stripBrand} />
      <AppSidebar
        navOpen={navOpen}
        sidebarRef={sidebarRef}
        brand={brand}
        onClose={() => setNavOpen(false)}
        t={t}
        activeGroupId={activeGroup?.id ?? null}
        pageLabel={sidebarPageLabel}
        pageAvailable={sidebarPageAvailable}
        onNavigate={sidebarNavigate}
        onReveal={revealSidebar}
        desktopShell={desktopShell}
        proxy={{
          online: proxyOnline,
          uptimeLabel,
          connected: targets.connected,
          stopping,
          restarting: codexRestarting,
          onStop: handleStop,
          onRestart: () => { void handleCodexRestart(); },
        }}
        session={(targets.connected || deviceForgetAvailable) && sharedSessionReady
          ? { label: endSessionLabel, busy: sessionLoggingOut, onLogout: () => { void handleSessionLogout(); } }
          : null}
        theme={theme}
        onThemeChange={setTheme}
        sharedBase={sharedBase}
        githubRowEnabled={targetsSettled && (!targets.connected || sharedSessionReady)}
        onOpenUpdate={() => {
          setNavOpen(false);
          if (openDesktopUpdatePage()) return;
          navigateToPage("dashboard", "update");
        }}
        onOpenTerminalCommand={() => {
          setNavOpen(false);
          openDesktopCliPage();
        }}
        version={displayedVersion}
        zoom={zoomManaged ? desktopZoom : null}
      />

      <main className="main" inert={navOpen}>
        {/* Inside the desktop shell the strip is the integrated title bar's right half —
            draggable, at the very top of the window, level with the traffic lights — so it
            exists even while the bar inside it does not. The browser dashboard keeps the
            bar as it was: no strip, no reserved row. */}
        {desktopShell ? <MainTopStrip>{quotaSummary}</MainTopStrip> : quotaSummary}
        {/*
          Combos is full-bleed, unlike every other surface, and it is reachable only as
          a Models tab. `.main-inner` is App's element, so App is the only place that
          can know which tab is showing.
        */}
        <div className={`main-inner${
          page === "models" && modelsTab === "combos" ? " main-inner--combos" : ""
        }`}>
          {/*
            Outside the page-keyed ErrorBoundary on purpose: that boundary remounts on
            every page change, which would destroy the button the user just activated
            and drop keyboard focus to <body>.
          */}
          {targetsSettled && sectionPages.length > 1 && (
            <SectionSwitcher
              items={sectionPages.map(member => ({ page: member, label: t(PAGE_TKEY[member]) }))}
              currentPage={page}
              onNavigate={navigateToPage}
              ariaLabel={t("nav.sectionNavigation")}
              onFocusOrphaned={focusAfterSwitcher}
            />
          )}
          {/* Outside the page boundary: a page that fails to render must not hide whose state this is. */}
          {targetsSettled && targets.link && (
            <Notice tone="warn">
              {targets.link.home
                ? t("connection.linkManaged", { home: targets.link.home, linkId: targets.link.linkId })
                : t("connection.linkManagedUnnamed", { linkId: targets.link.linkId })}
            </Notice>
          )}
          <ErrorBoundary
            key={shellPage}
            pageName={t(PAGE_TKEY[shellPage])}
            title={t("errorBoundary.title")}
            message={t("errorBoundary.message")}
            detailsLabel={t("errorBoundary.details")}
            reloadLabel={t("errorBoundary.reload")}
            reloadDocument={deferredPage}
          >
            {!targetsSettled ? (
              <div className="alert">{t("connection.discovering")}</div>
            ) : (
              <>
                {/*
                  A failed discovery is a banner, not a replacement. It used to take over the
                  whole body, so a slow or restarting proxy cost a standalone user their
                  dashboard over a plane they never turned on. The requests that actually
                  need the machine plane report their own errors.
                */}
                {targetError && (
                  <div className="alert alert-err" role="alert">{t(targetError === "client-state-changed" ? "connection.clientStateChanged" : "connection.machineUnavailable")}</div>
                )}
                {((targets.connected && !sharedSessionReady) || remotePairingFormOpen) && (
                  <ConnectPairingForm key={`${targets.shared.serverOrigin}:${targets.shared.bootstrapPath}`} target={targets.shared} focusOnMount={remotePairingFormOpen} onConnected={async signal => {
                    if (remotePairingFormOpen) await validateRemoteLinkSession(sharedBase, undefined, signal);
                    signal.throwIfAborted();
                    setHubPairingOpen(false);
                    setSharedSessionReady(hasApiSession("shared"));
                    setSharedSessionEpoch(epoch => epoch + 1);
                  }} />
                )}
                {page === "home" && <Home apiBase={sharedBase} targetKey={sharedTarget.key} navigate={navigateToPage}
                  onReloadCodex={() => { void handleCodexRestart(); }} reloadingCodex={codexRestarting} />}
                {deferredPage && (
                  <Suspense fallback={<DataSurfaceSkeleton label={t("common.loading")} rows={5} />}>
                    {page === "setup" && <SetupHub apiBase={sharedBase} navigate={navigateToPage} />}
                    {page === "advanced" && <AdvancedHub navigate={navigateToPage} />}
                    {page === "dashboard" && <Dashboard apiBase={sharedBase} targetKey={sharedTarget.key} readOnly={targets.link !== undefined} connected={targets.connected}
                      authenticationPending={targets.connected && !sharedSessionReady} refreshEpoch={sharedSessionEpoch} />}
                    {page === "startup" && <Startup apiBase={sharedBase} machineApiBase={machineBase} connected={targets.connected} />}
                    {page === "providers" && <Providers apiBase={sharedBase} targetKey={sharedTarget.key} targetLabel={sharedTarget.label} />}
                    {page === "models" && <Models key={sharedBase} apiBase={sharedBase} restartEpoch={codexRestartEpoch} connected={targets.connected} catalogSyncedAt={targets.catalogSyncedAt} reportRestart={report} />}
                    {page === "subagents" && <Subagents key={sharedBase} apiBase={sharedBase} />}
                    {page === "advisor" && <Advisor key={sharedBase} apiBase={sharedBase} />}
                    {page === "logs" && <Logs apiBase={sharedBase} />}
                    {page === "usage" && <Usage apiBase={sharedBase} connected={targets.connected || isConnectedRuntime()} apiKeyId={targets.apiKeyId} topology={targetError || (isConnectedRuntime() && !targets.connected) ? "unknown" : targets.usageTopology} />}
                    {page === "prices" && <Prices key={sharedBase} apiBase={sharedBase} />}
                    {page === "storage" && <Storage apiBase={sharedBase} />}
                    {page === "remote" && !remotePairingFormOpen && <RemoteLink key={`${sharedBase}:${sharedSessionEpoch}`} apiBase={sharedBase} diagnosticsApiBase={targets.link ? machineBase : sharedBase} sessionReady={sharedSessionReady} pairingRecoveryAvailable={hubPairingAvailable} onRequestPairing={() => setHubPairingOpen(true)} workspaceAvailable={remoteWorkspaceAvailable} onOpenWorkspace={() => navigateToPage("remote-workspace")} />}
                    {page === "remote-workspace" && <RemoteWorkspaceRoute available={remoteWorkspaceAvailable} apiBase={sharedBase} hubOrigin={targets.shared.serverOrigin} onOpenRemoteLink={() => navigateToPage("remote")} />}
                    {page === "codex-set" && <CodexSet apiBase={sharedBase} machineApiBase={machineBase} connected={targets.connected} targetKey={sharedTarget.key} />}
                    {shellPage === "integrations" && <Integrations apiBase={sharedBase} machineApiBase={machineBase} connected={targets.connected} />}
                  </Suspense>
                )}
              </>
            )}
          </ErrorBoundary>
        </div>
      </main>
    </div>
  );
}
