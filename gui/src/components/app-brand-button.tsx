import { useT } from "../i18n/shared";
import { BrandMark } from "./ui-v2/brand-mark";

/**
 * The brand is the control users reach for first when they want out of a deep page, so it is
 * a button that returns home. The topbar and the drawer head show the full brand with the
 * version; the wide-screen strip carries the wordmark beside the collapse toggle (the version
 * moves to the sidebar foot there).
 */
export function AppBrandButton({ onHome, current, version, strip = false }: {
  onHome: () => void;
  current: boolean;
  version?: string;
  strip?: boolean;
}) {
  const t = useT();
  return (
    <button
      type="button"
      className={`brand brand-home${strip ? " brand--strip" : ""}`}
      onClick={onHome}
      aria-label={t("nav.goHome")}
      title={t("nav.goHome")}
      {...(current ? { "aria-current": "page" as const } : {})}
    >
      <BrandMark
        className={`ui-v2 brand-logo-v2 ${strip ? "h-[22px] w-[25px]" : "h-[24px] w-[27px]"}`}
        label={t("app.logoAria")}
      />
      <span className="name">opencodex</span>
      {version !== undefined && <span className="ver" title={version}>v{version}</span>}
    </button>
  );
}
