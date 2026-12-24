/**
 * Locale-aware token-count formatting, shared by Dashboard/Usage/Logs.
 *
 * Western locales use the K/M/B/T thousands scale; CJK locales (ko/zh/zh-TW) use the
 * myriad (1e4) scale — ko 만/억/조/경, zh 万/亿/兆/京, zh-TW 萬/億/兆/京 — which reads
 * naturally there.
 */
const CJK_UNITS: Record<string, Array<{ v: number; s: string }>> = {
  ko: [{ v: 1e16, s: "경" }, { v: 1e12, s: "조" }, { v: 1e8, s: "억" }, { v: 1e4, s: "만" }],
  zh: [{ v: 1e16, s: "京" }, { v: 1e12, s: "兆" }, { v: 1e8, s: "亿" }, { v: 1e4, s: "万" }],
  "zh-TW": [{ v: 1e16, s: "京" }, { v: 1e12, s: "兆" }, { v: 1e8, s: "億" }, { v: 1e4, s: "萬" }],
};

const WESTERN_UNITS = [{ v: 1e12, s: "T" }, { v: 1e9, s: "B" }, { v: 1e6, s: "M" }, { v: 1e3, s: "K" }];

/**
 * One unit and one number of decimals for a column of counts, so a longer number is a larger one. The
 * unit is the largest that leaves the smallest count at a fiftieth or more; zeros do not decide it.
 */
export function tokenColumnFormat(counts: number[], locale: string): (count: number) => string {
  const units = CJK_UNITS[locale] ?? WESTERN_UNITS;
  const smallest = Math.min(...counts.filter(count => count > 0));
  const unit = units.find(({ v }) => smallest / v >= 0.02) ?? { v: 1, s: "" };
  const digits = unit.v === 1 ? 0 : Math.max(0, Math.min(3, 1 - Math.floor(Math.log10(smallest / unit.v))));
  const format = new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return count => count === 0 ? "0" : `${format.format(count / unit.v)}${unit.s}`;
}

/** Trim a trailing ".0"/".00" so 12.00만 renders as 12만. */
function trim(s: string): string {
  return s.replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
}

export function formatTokens(n: number, locale: string): string {
  const units = CJK_UNITS[locale];
  if (units) {
    for (const u of units) {
      if (n >= u.v) {
        return `${trim((n / u.v).toFixed(1))}${u.s}`;
      }
    }
    return String(n);
  }
  if (n < 10_000) return String(n);
  if (n < 1_000_000) return `${trim((n / 1000).toFixed(1))}K`;
  if (n < 1_000_000_000) return `${trim((n / 1_000_000).toFixed(1))}M`;
  if (n < 1_000_000_000_000) return `${trim((n / 1_000_000_000).toFixed(1))}B`;
  return `${trim((n / 1_000_000_000_000).toFixed(1))}T`;
}
