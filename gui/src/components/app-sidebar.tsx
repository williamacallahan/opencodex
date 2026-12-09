import type { ReactNode, RefObject } from "react";
import { IconGlobe, IconHistory, IconX } from "../icons";
import { LOCALES, localeDisplayName, useI18n, type Locale, type TFn } from "../i18n/shared";
import { Select } from "../ui";
import { switchDashboardEdition } from "../lib/dashboard-edition";
import type { Page } from "../app-routing";
import type { NavGroupId } from "../nav-groups";
import type { useDesktopZoom } from "../use-desktop-zoom";
import { SidebarNav } from "./sidebar-nav";
import { SidebarGithubRow } from "./sidebar-github-row";
import { DesktopZoomControl } from "./desktop-zoom-control";
import { ThemeSwitch, type ThemeMode } from "./theme-switch";
import { ProxyControls } from "./ui-v2/proxy-controls";

/** The app's navigation drawer: brand, page rows, proxy controls, display preferences, and links. */
export function AppSidebar({
  navOpen, sidebarRef, brand, onClose, t, activeGroupId, pageLabel, pageAvailable, onNavigate, onReveal, desktopShell,
  proxy, session, theme, onThemeChange, sharedBase, githubRowEnabled, onOpenUpdate, onOpenTerminalCommand, version, zoom,
}: {
  navOpen: boolean;
  sidebarRef: RefObject<HTMLElement | null>;
  brand: ReactNode;
  onClose: () => void;
  t: TFn;
  activeGroupId: NavGroupId | null;
  pageLabel: (page: Page) => string;
  pageAvailable: (page: Page) => boolean;
  onNavigate: (page: Page) => void;
  onReveal: () => void;
  desktopShell: boolean;
  proxy: {
    online: boolean;
    uptimeLabel: string | undefined;
    connected: boolean;
    stopping: boolean;
    restarting: boolean;
    onStop: () => void;
    onRestart: () => void;
  };
  /** Present when a shared session (or a remembered device) can be ended from here. */
  session: { label: string; busy: boolean; onLogout: () => void } | null;
  theme: ThemeMode;
  onThemeChange: (theme: ThemeMode) => void;
  sharedBase: string;
  githubRowEnabled: boolean;
  onOpenUpdate: () => void;
  onOpenTerminalCommand: () => void;
  version: string;
  /** Present only where the desktop shell manages page zoom. */
  zoom: ReturnType<typeof useDesktopZoom> | null;
}) {
  const { locale, setLocale } = useI18n();
  return (
    <aside id="app-sidebar" className={`sidebar${navOpen ? " open" : ""}`} ref={sidebarRef} tabIndex={-1}>
      <div className="drawer-head">
        {brand}
        <button type="button" className="menu-toggle drawer-close" onClick={onClose}
          aria-label={t("nav.closeMenu")} title={t("nav.closeMenu")}>
          <IconX />
        </button>
      </div>
      <nav>
        {/*
          Codex Auth was once filtered out of this list whenever the workspace layout
          was active, on the grounds that the Providers workspace embeds the same
          account pool. It is now promoted to the second slot instead: there is only
          one layout, so that filter would have hidden the page permanently.
        */}
        {/*
          The sidebar is navigation only — no row owns a mutation. That rule was
          written when the Claude row carried the Claude Code connection switch;
          ClaudeCode owns GET/PUT /api/claude-code now, and the row itself is gone.
        */}
        {/*
          One row per navigation group (nav-groups.ts). A row lights up for any
          page it owns, so #logs/debug highlights Usage & Logs, and a click opens the
          group's first page.
        */}
        <SidebarNav
          activeGroupId={activeGroupId}
          pageLabel={pageLabel}
          pageAvailable={pageAvailable}
          onNavigate={onNavigate}
          onReveal={onReveal}
          desktopShell={desktopShell}
          t={t}
        />
      </nav>
      <div className="sidebar-foot">
        <ProxyControls
          label={t("dash.actions")}
          statusLabel={t(proxy.online ? "dash.online" : "dash.offline")}
          online={proxy.online}
          detail={proxy.uptimeLabel}
          stopLabel={t(proxy.connected ? "connection.disconnect" : "dash.stop")}
          stoppingLabel={t("dash.stopping")}
          restartLabel={t("dash.codexRestart")}
          restartingLabel={t("dash.codexRestarting")}
          leverHint={t("shellV2.leverHint", { restart: t("dash.codexRestart"), stop: t(proxy.connected ? "connection.disconnect" : "dash.stop") })}
          leverText={{
            hover: t("shellV2.leverHover"),
            cancel: t("shellV2.leverCancel"),
            restart: t("shellV2.leverRelease", { action: t("shellV2.leverReload") }),
            stop: t("shellV2.leverRelease", { action: proxy.connected ? t("connection.disconnect") : t("shellV2.leverStop") }),
          }}
          stopping={proxy.stopping}
          restarting={proxy.restarting}
          onStop={proxy.onStop}
          onRestart={proxy.onRestart}
          session={session ? {
            label: session.label,
            busyLabel: t("connection.sessionLoggingOut"),
            busy: session.busy,
            onClick: session.onLogout,
          } : undefined}
        />
        {/* Display preferences share one row: the language picker, then the theme orb. */}
        <div className="sidebar-pref-row">
          <div className="lang-toggle">
            <IconGlobe aria-hidden />
            <Select
              value={locale}
              options={LOCALES.map(l => ({ value: l.code, label: localeDisplayName(l.code) }))}
              onChange={v => setLocale(v as Locale)}
              label={t("lang.label")}
              placement="right"
              portal={false}
              style={{ flex: 1, minWidth: 0, width: "100%" }}
            />
          </div>
          <button type="button" className="sidebar-orb" onClick={() => switchDashboardEdition("classic")}
            aria-label={t("shellV2.uiClassic")} title={t("shellV2.uiClassicHint")}>
            <IconHistory />
          </button>
          <ThemeSwitch theme={theme} onChange={onThemeChange} />
        </div>
        <SidebarGithubRow
          apiBase={sharedBase}
          enabled={githubRowEnabled}
          onOpenUpdate={onOpenUpdate}
          onOpenTerminalCommand={onOpenTerminalCommand}
          version={<span className="sidebar-version" title={version}>v{version}</span>}
        />
        {zoom && (
          <div className="sidebar-meta-row">
            <DesktopZoomControl percent={zoom.percent} canZoomIn={zoom.canZoomIn}
              canZoomOut={zoom.canZoomOut} onStep={zoom.step} />
          </div>
        )}
      </div>
    </aside>
  );
}
