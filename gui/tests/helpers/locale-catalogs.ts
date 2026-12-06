import { loadLocale, type Catalog, type Locale } from "../../src/i18n/catalogs";
import { LOCALES } from "../../src/i18n/shared";

export function loadCatalogFixtures(): Promise<Record<Locale, Catalog>>;
export function loadCatalogFixtures<Code extends Locale>(...codes: Code[]): Promise<Record<Code, Catalog>>;
export async function loadCatalogFixtures(...codes: Locale[]): Promise<Record<string, Catalog>> {
  const namedLocales = codes.length ? codes : LOCALES.map(({ code }) => code);
  return Object.fromEntries(await Promise.all(namedLocales.map(async code => [code, (await loadLocale(code)).catalog] as const)));
}
