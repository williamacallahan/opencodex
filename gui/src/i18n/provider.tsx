import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ToastNotice } from "../ui";
import { getLoadedLocale, loadInitialLocale, loadLocale, localeDisplayName, type LoadedLocale } from "./catalogs";
import { en } from "./en";
import { I18nContext, detectInitial, interpolate, localeHtmlLang, saveLocalePreference, setActiveLocale, useI18n, type Locale, type TFn, type TKey, type Vars } from "./shared";

export function LanguageProvider({ children, initial }: { children: ReactNode; initial?: LoadedLocale }) {
  const [first] = useState(() => {
    const locale = initial?.locale ?? detectInitial();
    return { locale, view: initial ?? getLoadedLocale(locale) };
  });
  const [selection, setSelection] = useState<{
    revision: number; view: LoadedLocale | undefined; persist: boolean; failed?: Locale;
  }>({ revision: 0, view: first.view, persist: false });
  const latestRequest = useRef(0);

  useEffect(() => {
    if (first.view) return;
    let cancelled = false;
    void loadInitialLocale(first.locale).then(view => {
      if (!cancelled) setSelection({ revision: 0, view, persist: false });
    });
    return () => { cancelled = true; };
  }, [first]);

  const setLocale = useCallback((next: Locale) => {
    // Even selecting the visible locale supersedes an outstanding request.
    const revision = ++latestRequest.current;
    const ready = getLoadedLocale(next);
    setSelection(previous => ({ revision, view: ready ?? previous.view, persist: ready !== undefined }));
    if (ready) return;
    void loadLocale(next).then(view => {
      setSelection(previous => previous.revision === revision ? { revision, view, persist: true } : previous);
    }, error => {
      if (latestRequest.current !== revision) return;
      console.warn("Could not load the dashboard language.", error);
      setSelection(previous => previous.revision === revision ? { ...previous, failed: next } : previous);
    });
  }, []);

  const { view, persist, revision, failed } = selection;
  const locale = view?.locale ?? "en";
  const catalog = view?.catalog;
  useLayoutEffect(() => {
    if (!catalog) return;
    setActiveLocale(locale);
    document.documentElement.lang = localeHtmlLang(locale);
    if (persist && latestRequest.current === revision) saveLocalePreference(locale);
  }, [catalog, locale, persist, revision]);

  const t: TFn = useCallback((key, vars) => interpolate(catalog?.[key] ?? en[key] ?? key, vars), [catalog]);
  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);
  return view ? (
    <I18nContext.Provider value={value}>
      {failed && (
        <ToastNotice tone="err" dismissLabel={t("common.close")}
          onDismiss={() => setSelection(previous => ({ ...previous, failed: undefined }))}>
          {localeDisplayName(failed)}: {t("errorBoundary.title")}{" "}
          <button className="btn btn-secondary" type="button" onClick={() => window.location.reload()}>{t("errorBoundary.reload")}</button>
        </ToastNotice>
      )}
      {children}
    </I18nContext.Provider>
  ) : null;
}

export function Trans({ k, cmd, vars }: { k: TKey; cmd: string; vars?: Vars }) {
  const { t } = useI18n();
  const [pre, post = ""] = t(k, vars).split("{cmd}");
  return <>{pre}<code className="chip">{cmd}</code>{post}</>;
}
