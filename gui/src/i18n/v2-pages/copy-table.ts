/*
 * Shared shape of the v2 page copy tables: one row per key, one column per locale, so a
 * page's new strings land as one reviewable table instead of eleven scattered edits.
 */
export type Locale = "en" | "ko" | "de" | "fr" | "zh" | "zh-TW" | "ru" | "ja" | "tr" | "vi" | "pt";
const locales = ["en", "ko", "de", "fr", "zh", "zh-TW", "ru", "ja", "tr", "vi", "pt"] as const satisfies readonly Locale[];
const [, ...localizedLocales] = locales;

type RowFor<Columns extends readonly Locale[]> = { readonly [Column in keyof Columns]: string };
export type Row = RowFor<typeof locales>;
export type LocalizedRow = RowFor<typeof localizedLocales>;

/** Turns a table into a per-locale dictionary whose keys carry `prefix`. */
function tableFor<const Columns extends readonly Locale[]>(columns: Columns) {
  return <P extends string, R extends Record<string, RowFor<Columns>>>(prefix: P, rows: R) =>
    (locale: Columns[number]) => {
      const index = columns.indexOf(locale);
      return Object.fromEntries(
        Object.entries(rows).map(([key, row]) => [`${prefix}.${key}`, row[index]!]),
      ) as { [K in keyof R & string as `${P}.${K}`]: string };
    };
}

export const copyTable = tableFor(locales);
export const localizedCopyTable = tableFor(localizedLocales);
