import { StrictMode, type ComponentType } from "react";
import type { Root } from "react-dom/client";
import { loadInitialLocale } from "./catalogs";
import { en } from "./en";
import { LanguageProvider } from "./provider";
import { detectInitial, setActiveLocale } from "./shared";

export async function mountDashboard(root: Root, loadScreen: () => Promise<{ default: ComponentType }>): Promise<void> {
  try {
    const initialLocale = loadInitialLocale(detectInitial());
    const [{ default: Screen }, initial] = await Promise.all([loadScreen(), initialLocale]);
    root.render(<StrictMode><LanguageProvider initial={initial}><Screen /></LanguageProvider></StrictMode>);
  } catch (error) {
    console.error("Could not load the dashboard screen.", error);
    setActiveLocale("en");
    document.documentElement.lang = "en";
    root.render(<section lang="en" role="alert">
      <h1>{en["errorBoundary.title"]}</h1>
      <p>{en["errorBoundary.message"]}</p>
      <button type="button" onClick={() => window.location.reload()}>{en["errorBoundary.reload"]}</button>
    </section>);
  }
}
