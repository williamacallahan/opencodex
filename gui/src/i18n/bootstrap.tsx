import { StrictMode, type ComponentType } from "react";
import type { Root } from "react-dom/client";
import { withAssetDeadline } from "../asset-deadline";
import { BOOT_COPY } from "./boot-copy";
import { englishLocale, getLoadedLocale, loadInitialLocale } from "./catalogs";
import { LanguageProvider } from "./provider";
import { detectInitial, localeHtmlLang, setActiveLocale } from "./shared";

export async function mountDashboard(
  root: Root,
  loadScreen: () => Promise<{ default: ComponentType }>,
  deadlines?: { screenMs?: number; localeMs?: number },
): Promise<void> {
  const requested = detectInitial();
  root.render(<p role="status" lang={localeHtmlLang(requested)}>{BOOT_COPY[requested]["common.loading"]}</p>);
  try {
    const initialLocale = loadInitialLocale(requested, deadlines?.localeMs);
    const screen = withAssetDeadline(loadScreen(), deadlines?.screenMs);
    const [{ default: Screen }, initial] = await Promise.all([screen, initialLocale]);
    root.render(<StrictMode><LanguageProvider initial={initial}><Screen /></LanguageProvider></StrictMode>);
  } catch (error) {
    console.error("Could not load the dashboard screen.", error);
    const { locale, catalog } = getLoadedLocale(requested) ?? englishLocale;
    const lang = localeHtmlLang(locale);
    setActiveLocale(locale);
    document.documentElement.lang = lang;
    root.render(<section lang={lang} role="alert">
      <h1>{catalog["errorBoundary.title"]}</h1>
      <p>{catalog["errorBoundary.message"]}</p>
      <button type="button" onClick={() => window.location.reload()}>{catalog["errorBoundary.reload"]}</button>
    </section>);
  }
}
