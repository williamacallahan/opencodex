import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { getLoadedLocale, loadInitialLocale, loadLocale, type LoadedLocale } from "./catalogs";
import { en } from "./en";
import { I18nContext, LOCALES, detectInitial, interpolate, saveLocalePreference, setActiveLocale, useI18n, type Locale, type TFn, type TKey, type Vars } from "./shared";

export function LanguageProvider({ children, initial }: { children: ReactNode; initial?: LoadedLocale }) {
  const [first] = useState(() => {
    const locale = initial?.locale ?? detectInitial();
    return { locale, view: initial ?? getLoadedLocale(locale) };
  });
  const [selection, setSelection] = useState({ revision: 0, view: first.view });
  const latestRequest = useRef(0);

  useEffect(() => {
    if (first.view) return;
    let cancelled = false;
    void loadInitialLocale(first.locale).then(view => {
      if (!cancelled) setSelection({ revision: 0, view });
    });
    return () => { cancelled = true; };
  }, [first]);

  const setLocale = useCallback((next: Locale) => {
    // Even selecting the visible locale supersedes an outstanding request.
    const revision = ++latestRequest.current;
    saveLocalePreference(next);
    const ready = getLoadedLocale(next);
    setSelection(previous => ({ revision, view: ready ?? previous.view }));
    if (ready) return;
    void loadLocale(next).then(view => {
      setSelection(previous => previous.revision === revision ? { revision, view } : previous);
    }, error => {
      if (latestRequest.current === revision) console.warn("Could not load the dashboard language.", error);
    });
  }, []);

  const { view } = selection;
  const locale = view?.locale ?? "en";
  const catalog = view?.catalog;
  useLayoutEffect(() => {
    if (!catalog) return;
    setActiveLocale(locale);
    document.documentElement.lang = LOCALES.find(meta => meta.code === locale)?.htmlLang ?? "en";
  }, [catalog, locale]);

  const t: TFn = useCallback((key, vars) => interpolate(catalog?.[key] ?? en[key] ?? key, vars), [catalog]);
  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);
  return view ? <I18nContext.Provider value={value}>{children}</I18nContext.Provider> : null;
}

export function Trans({ k, cmd, vars }: { k: TKey; cmd: string; vars?: Vars }) {
  const { t } = useI18n();
  const [pre, post = ""] = t(k, vars).split("{cmd}");
  return <>{pre}<code className="chip">{cmd}</code>{post}</>;
}
