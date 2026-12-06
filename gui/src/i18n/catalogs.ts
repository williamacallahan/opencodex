import { withAssetDeadline } from "../asset-deadline";
import { BOOT_COPY } from "./boot-copy";
import { en, type TKey } from "./en";
import { LAB_CATALOG_OVERRIDES, type LabLocale } from "./lab-translations";

export type Locale = LabLocale;
export type Catalog = Readonly<Record<TKey, string>>;
export type LoadedLocale = { locale: Locale; catalog: Catalog };

const load = {
  de: () => import("./de").then(module => module.de),
  fr: () => import("./fr").then(module => module.fr),
  ko: () => import("./ko").then(module => module.ko),
  zh: () => import("./zh").then(module => module.zh),
  "zh-TW": () => import("./zh-TW").then(module => module.zhTW),
  ru: () => import("./ru").then(module => module.ru),
  ja: () => import("./ja").then(module => module.ja),
  tr: () => import("./tr").then(module => module.tr),
  vi: () => import("./vi").then(module => module.vi),
  pt: () => import("./pt").then(module => module.pt),
} satisfies Record<Exclude<Locale, "en">, () => Promise<Catalog>>;

function withLabTranslations(locale: Locale, catalog: Catalog): LoadedLocale {
  return { locale, catalog: { ...catalog, ...LAB_CATALOG_OVERRIDES[locale] } };
}

export const englishLocale = withLabTranslations("en", en);
const loaded = new Map<Locale, LoadedLocale>([["en", englishLocale]]);
const pending = new Map<Locale, Promise<LoadedLocale>>();

export function getLoadedLocale(locale: Locale): LoadedLocale | undefined {
  return loaded.get(locale);
}

export function loadLocale(locale: Locale, deadlineMs?: number): Promise<LoadedLocale> {
  if (locale === "en") return Promise.resolve(englishLocale);
  const ready = loaded.get(locale);
  if (ready) return Promise.resolve(ready);
  const active = pending.get(locale);
  if (active) return active;
  const request = withAssetDeadline(load[locale](), deadlineMs).then(catalog => {
    const translated = withLabTranslations(locale, catalog);
    loaded.set(locale, translated);
    return translated;
  }).finally(() => pending.delete(locale));
  pending.set(locale, request);
  return request;
}

export async function loadInitialLocale(locale: Locale, deadlineMs?: number): Promise<LoadedLocale> {
  try {
    return await loadLocale(locale, deadlineMs);
  } catch (error) {
    console.warn("Could not load the dashboard language; using English.", error);
    return englishLocale;
  }
}

export function localeDisplayName(locale: Locale): string {
  return BOOT_COPY[locale]["lang.nativeName"];
}

export type { TKey };
