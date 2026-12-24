/**
 * Prices: what a week of each subscription buys on each model, and what its tokens then cost.
 *
 * The hub refreshes the numbers once a day and only does arithmetic here, so this reads the report
 * when the page opens and once after a recalculation. No polling and no revalidation on focus.
 */
import { Fragment, useCallback, useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui-v2/button";
import { SegmentedControl } from "@/components/ui-v2/segmented-control";
import { DataSurfaceSkeleton } from "../components/data-surface";
import { readJsonOrThrow } from "../fetch-json";
import { tokenColumnFormat } from "../format-tokens";
import { useHarnessJob, type HarnessJob, type HarnessRunner } from "../hooks/useHarnessJob";
import { useI18n } from "../i18n/shared";
import { IconAlert, IconRefresh } from "../icons";
import { cachedDateFormatter, cachedNumberFormat, formatQuotaDateTime } from "../intl-formatters";

type Period = "ordinary" | "now";
type Requests = "cached" | "uncached";
/** The half of the table a narrow page shows. */
type Figures = "tokens" | "prices";
type Provider = "openai" | "anthropic" | "antigravity";
interface TokenMix { newInput: number; cachedInput: number; output: number }

interface CapacityRow {
  provider: Provider;
  plan: string;
  planLabel: string;
  model: string;
  label: string;
  effectivePrice: Record<PriceClass, number>;
  /** Tokens a week buys at the usual mix, and with no caching at all. */
  week: TokenMix & { total: number };
  uncachedWeekTotal: number;
  relativeError: number | null;
  note: string | null;
  method: string | null;
}

export interface CapacityResponse {
  period: Period;
  updates: Record<Provider, { calculatedAt: string; source: "bundled" | "recalculated"; stale: boolean }>;
  promotion: { provider: Provider; name: string; endsAt: string; usageMultiplier: number } | null;
  job: HarnessJob | null;
  runner: HarnessRunner;
  mix: TokenMix;
  providerMethods: Partial<Record<Provider, string>>;
  rows: CapacityRow[];
}

const PRICE_CLASSES = ["uncachedInput", "cacheWrite", "cacheRead", "output"] as const;
type PriceClass = typeof PRICE_CLASSES[number];
const PRICE_LABELS = {
  uncachedInput: "prices.newInput", cacheWrite: "prices.cacheWrite", cacheRead: "prices.cacheRead", output: "prices.output",
} as const;
const TOKEN_CLASSES = ["total", "newInput", "cachedInput", "output"] as const;
const TOKEN_LABELS = {
  total: "prices.total", newInput: "prices.newInput", cachedInput: "prices.cacheRead", output: "prices.output",
} as const;
const PROVIDER_NAMES = { anthropic: "Claude", openai: "ChatGPT", antigravity: "Antigravity" } as const;
/** The plans with rows of their own. ChatGPT Pro $500 prices a token like the $200 plan, so a sentence holds it. */
const PLANS = ["max_20x", "pro", "ultra_20x"];
/** Measurements at least this uncertain say so beside the model. */
const SHOWN_ERROR = 0.05;
/** One refresh accepts every provider at one moment, so a provider this far behind missed the latest. */
const SAME_REFRESH_MS = 60_000;

/** One number of decimals for a column, enough for two digits of its smallest price, so sizes line up. */
function priceFormat(values: number[]): Intl.NumberFormat {
  const digits = Math.max(2, 1 - Math.floor(Math.log10(Math.min(...values))));
  return cachedNumberFormat("en-US", {
    style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", minimumFractionDigits: digits, maximumFractionDigits: digits,
  });
}

function weekOf(row: CapacityRow, requests: Requests, mix: TokenMix): CapacityRow["week"] {
  if (requests === "cached") return row.week;
  const total = row.uncachedWeekTotal, output = total * mix.output;
  return { total, newInput: total - output, cachedInput: 0, output };
}

/** Whether requests of this kind are never billed at this price: it is shown, but quieter. */
function unusedPrice(row: CapacityRow, requests: Requests, name: PriceClass): boolean {
  return requests === "cached" ? row.provider === "anthropic" && name === "uncachedInput" : name === "cacheWrite" || name === "cacheRead";
}

/**
 * Every plan on every model. A narrow page shows one half at a time as a grid (prices.css), so the roles
 * are written out: without a table layout a browser may drop the implied ones.
 */
function PriceTable({ data, requests, figures, planNotes }: {
  data: CapacityResponse; requests: Requests; figures: Figures; planNotes: (rows: CapacityRow[]) => ReactNode;
}) {
  const { t, locale } = useI18n();
  const groups = PLANS.map(plan => data.rows.filter(row => row.plan === plan)).filter(rows => rows.length > 0);
  const shown = groups.flat().map(row => ({ row, week: weekOf(row, requests, data.mix) }));
  const tokens = TOKEN_CLASSES.map(name => ({
    name, label: t(TOKEN_LABELS[name]), format: tokenColumnFormat(shown.map(({ week }) => week[name]), locale),
  }));
  const prices = PRICE_CLASSES.map(name => ({
    name, label: t(PRICE_LABELS[name]), format: priceFormat(shown.map(({ row }) => row.effectivePrice[name])),
  }));
  const percent = (value: number) => cachedNumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(value);
  const promoted = data.period === "now";
  return (
    <table className="tbl prices-tbl" role="table" aria-label={t("nav.prices")} data-figures={figures}>
      <colgroup><col className="prices-model-col" /><col span={8} /></colgroup>
      <thead role="rowgroup">
        <tr role="row" className="prices-groups">
          <th scope="col" role="columnheader" rowSpan={2}>{t("prices.model")}</th>
          <th scope="colgroup" role="columnheader" colSpan={4} className="prices-group"><span>{t(promoted ? "prices.tokensNext7" : "prices.tokensPerWeek")}</span></th>
          <th scope="colgroup" role="columnheader" colSpan={4} className="prices-group"><span>{t(promoted ? "prices.perMillionMonth" : "prices.perMillion")}</span></th>
        </tr>
        <tr role="row">
          {tokens.map(({ name, label }) => <th key={name} scope="col" role="columnheader" className="num prices-token">{label}</th>)}
          {prices.map(({ name, label }, index) => (
            <th key={name} scope="col" role="columnheader" className={`num prices-price${index === 0 ? " prices-split" : ""}`}>{label}</th>
          ))}
        </tr>
      </thead>
      {groups.map(rows => (
        <tbody key={rows[0]!.plan} role="rowgroup">
          <tr role="row" className="prices-plan">
            <th scope="rowgroup" role="rowheader" colSpan={9}>{rows[0]!.planLabel}{planNotes(rows)}</th>
          </tr>
          {rows.map(row => {
            const { week } = shown.find(entry => entry.row === row)!;
            return (
              <Fragment key={row.model}>
                <tr role="row" className={row.note ? "prices-noted" : undefined}>
                  <th scope="row" role="rowheader" className="prices-model">
                    {row.label}
                    {/* A note below the row already says why it is not measured. */}
                    {!row.note && row.relativeError === null && <span className="prices-qualifier">{t("prices.notTested")}</span>}
                    {row.relativeError !== null && row.relativeError >= SHOWN_ERROR
                      && <span className="prices-qualifier">{t("prices.accurateTo", { percent: percent(row.relativeError) })}</span>}
                  </th>
                  {tokens.map(({ name, format }) => (
                    <td key={name} role="cell" className={`num prices-token${name === "total" ? " prices-total" : ""}`}>{format(week[name])}</td>
                  ))}
                  {prices.map(({ name, format }, index) => (
                    <td key={name} role="cell" className={`num prices-price${index === 0 ? " prices-split" : ""}${unusedPrice(row, requests, name) ? " prices-unused" : ""}`}>
                      {format.format(row.effectivePrice[name])}
                    </td>
                  ))}
                </tr>
                {row.note && <tr role="row" className="prices-note-row"><td role="cell" colSpan={9}><p className="prices-note">{row.note}</p></td></tr>}
              </Fragment>
            );
          })}
        </tbody>
      ))}
    </table>
  );
}

export default function Prices({ apiBase }: { apiBase: string }) {
  const { t, locale } = useI18n();
  const [period, setPeriod] = useState<Period>("ordinary");
  const [requests, setRequests] = useState<Requests>("cached");
  const [figures, setFigures] = useState<Figures>("tokens");
  /** What became of a request pressed here while the computer that recalculates was offline. */
  const [asked, setAsked] = useState<"waiting" | "expired" | null>(null);
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<CapacityResponse | null>(null);
  const [failedRequest, setFailedRequest] = useState<string | null>(null);
  const request = `${period}:${revision}`;
  const failed = failedRequest === request;
  const reload = useCallback(() => setRevision(current => current + 1), []);
  const { phase, start, accept } = useHarnessJob({ apiBase, kind: "recalculate-prices", onEnded: job => {
    setAsked(job?.state === "expired" ? "expired" : null);
    if (job?.state === "done") reload();
  } });

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${apiBase}/api/subscription-capacity?period=${period}`, { signal: controller.signal })
      .then(response => readJsonOrThrow<CapacityResponse>(response))
      .then(next => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(next?.rows)) throw new Error("Invalid capacity report");
        setData(next);
        setFailedRequest(null);
        accept(next.job, next.runner);
      })
      .catch(() => { if (!controller.signal.aborted) setFailedRequest(request); });
    return () => controller.abort();
  }, [accept, apiBase, period, request]);

  const heading = <h2 className="m-0">{t("nav.prices")}</h2>;
  const loadFailure = (
    <div className="ui-v2 flex flex-wrap items-center justify-center gap-3 rounded-[12px] bg-surface px-6 py-6 text-center ring-1 ring-line" role="alert">
      <span className="text-danger [&_svg]:size-5" aria-hidden="true"><IconAlert /></span>
      <p className="m-0 text-[14px] text-fg">{t("prices.loadFailed")}</p>
      <Button variant="outline" size="sm" onClick={reload}>{t("common.retry")}</Button>
    </div>
  );
  if (!data) {
    return (
      <div className="flex flex-col gap-4">
        <div className="page-head">{heading}</div>
        {failed ? loadFailure : <DataSurfaceSkeleton label={t("prices.loading")} rows={6} />}
      </div>
    );
  }

  const share = (value: number) => cachedNumberFormat(locale, { style: "percent", maximumFractionDigits: 2 }).format(value);
  // A bundled calibration carries a date and no time: show that date in every time zone.
  const when = ({ calculatedAt, source }: CapacityResponse["updates"][Provider]) => source === "bundled"
    ? cachedDateFormatter(locale, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(Date.parse(calculatedAt))
    : formatQuotaDateTime(Date.parse(calculatedAt), locale);
  const updates = (Object.keys(PROVIDER_NAMES) as Provider[]).map(provider => ({ provider, ...data.updates[provider] }));
  const latest = updates.reduce((newest, update) => Date.parse(update.calculatedAt) > Date.parse(newest.calculatedAt) ? update : newest);
  const behind = updates.filter(update => Date.parse(latest.calculatedAt) - Date.parse(update.calculatedAt) > SAME_REFRESH_MS);
  const rowsOf = (plan: string) => data.rows.filter(row => row.plan === plan);
  const pro = rowsOf("pro")[0], promax = rowsOf("promax")[0];
  /** What holds for a whole plan stands under its name. */
  const planNotes = (rows: CapacityRow[]): ReactNode => {
    const { provider } = rows[0]!;
    const old = behind.find(update => update.provider === provider);
    return (
      <>
        {old && <p className="prices-note prices-old">{t("prices.behind", { time: when(old) })}</p>}
        {provider === "anthropic" && requests === "cached" && <p className="prices-note">{t("prices.claudeWrites")}</p>}
        {provider === "openai" && pro && promax && (
          <p className="prices-note">
            {t("prices.largerPlan", {
              plan: promax.planLabel, base: pro.planLabel,
              times: cachedNumberFormat(locale, { maximumFractionDigits: 1 }).format(promax.week.total / pro.week.total),
            })}
          </p>
        )}
      </>
    );
  };
  const waiting = phase === "offline" && asked === "waiting";
  const status = phase === "working" ? t("prices.recalculating")
    : phase === "offline" ? t(waiting ? "prices.offlineWaiting" : asked === "expired" ? "prices.offlineExpired" : "prices.offline")
    : phase === "failed" ? t("prices.failed")
    : t(latest.stale ? "prices.overdue" : "prices.daily");
  const calm = phase === "working" || waiting || (phase === "idle" && !latest.stale);
  const methods = PLANS.flatMap(plan => {
    const rows = rowsOf(plan), provider = rows[0] && data.providerMethods[rows[0].provider];
    return [...(provider ? [provider] : []), ...rows.flatMap(({ method }) => method ? [method] : [])];
  });
  return (
    <div className="prices-page flex flex-col gap-4">
      <div>
        <div className="page-head">
          {heading}
          <div className="page-head-actions">
            <Button size="sm" disabled={phase === "working" || waiting} onClick={() => { setAsked("waiting"); void start(); }}>
              <IconRefresh aria-hidden="true" />
              {t("prices.recalculate")}
            </Button>
          </div>
        </div>
        <div className="flex flex-col gap-x-6 gap-y-2 min-[1100px]:flex-row min-[1100px]:items-start min-[1100px]:justify-between">
          <p className="m-0 max-w-[72ch] text-[13px] text-pretty text-fg-muted">
            {requests === "cached"
              ? t("prices.mixCached", { cached: share(data.mix.cachedInput), newInput: share(data.mix.newInput), output: share(data.mix.output) })
              : t("prices.mixUncached", { newInput: share(1 - data.mix.output), output: share(data.mix.output) })}
          </p>
          <div className="min-[1100px]:max-w-[300px] min-[1100px]:text-right">
            <p className="m-0 text-xs text-fg-muted tabular-nums">
              {behind.length > 0
                ? t("prices.updatedExcept", { time: when(latest), providers: behind.map(({ provider }) => PROVIDER_NAMES[provider]).join(", ") })
                : t("prices.updatedAt", { time: when(latest) })}
            </p>
            <p className={`m-0 text-xs text-pretty ${calm ? "text-fg-muted" : "text-warning"}`} role="status">{status}</p>
          </div>
        </div>
      </div>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-2">
          <SegmentedControl<Requests>
            aria-label={t("prices.requests")}
            value={requests}
            onChange={setRequests}
            items={[{ value: "cached", label: t("prices.cachedRequests") }, { value: "uncached", label: t("prices.uncachedRequests") }]}
          />
          {data.promotion && (
            <SegmentedControl<Period>
              aria-label={t("prices.period")}
              value={period}
              onChange={setPeriod}
              items={[{ value: "ordinary", label: t("prices.ordinary") }, { value: "now", label: t("prices.now") }]}
            />
          )}
        </div>
        {data.promotion && (
          <p className="m-0 max-w-[80ch] text-xs text-pretty text-fg-muted">
            {t(data.period === "now" ? "prices.promotionCounted" : "prices.promotion", {
              provider: PROVIDER_NAMES[data.promotion.provider],
              times: cachedNumberFormat(locale, { maximumFractionDigits: 1 }).format(1 / data.promotion.usageMultiplier),
              date: formatQuotaDateTime(Date.parse(data.promotion.endsAt), locale),
            })}
          </p>
        )}
      </div>
      {failed && loadFailure}
      {/* Numbers for the other period stay readable, dimmed, until the chosen one arrives. */}
      <div className={`prices-panel min-w-0 rounded-[12px] bg-surface p-3 ring-1 ring-line sm:px-5 sm:py-4${data.period !== period ? " opacity-50" : ""}`} aria-busy={data.period !== period && !failed}>
        <div className="prices-figures">
          <SegmentedControl<Figures>
            aria-label={t("prices.figures")}
            value={figures}
            onChange={setFigures}
            items={[{ value: "tokens", label: t("prices.tokensPerWeek") }, { value: "prices", label: t("prices.perMillion") }]}
          />
          {/* The column groups that say this in a wide page are hidden here. */}
          {data.period === "now" && <p className="prices-note">{t("prices.promotionSpan")}</p>}
        </div>
        <PriceTable data={data} requests={requests} figures={figures} planNotes={planNotes} />
      </div>
      {methods.length > 0 && (
        <details className="prices-methods">
          <summary>{t("prices.methods")}</summary>
          {methods.map(method => <p key={method} className="prices-note">{method}</p>)}
        </details>
      )}
    </div>
  );
}
