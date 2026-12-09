import { formatTokens } from "../format-tokens";
import { TokenBreakdown } from "../components/token-breakdown";
import { Notice } from "../ui";
import type { TFn } from "../i18n/shared";
import { formatEstimatedUsdValue } from "./logs-cost-format";
import type { summarizeFilteredLogs } from "./logs-entry";

export function LogsConversationTotals({ totals, locale, localeTag, t }: {
  totals: ReturnType<typeof summarizeFilteredLogs>;
  locale: string;
  localeTag?: string;
  t: TFn;
}) {
  return (
    <div className="logs-conversation-totals m-0">
      <Notice tone="ok">
        {t("logs.conversation.totals", {
          requests: totals.requests,
          tokens: formatTokens(totals.totalTokens, localeTag ?? locale),
          cost: formatEstimatedUsdValue(
            totals.estimatedCostUsd,
            t,
            localeTag,
            totals.priorityLowerBound,
          ),
        })}
        {" "}
        <TokenBreakdown source={totals} locale={locale} variant="stack" />
        <span className="muted">
          {t("logs.conversation.scope")}
          {(totals.unpricedRequests + totals.unmeteredRequests) > 0
            ? ` ${t("logs.conversation.excluded", {
              unpriced: totals.unpricedRequests,
              unmetered: totals.unmeteredRequests,
            })}`
            : ""}
        </span>
      </Notice>
    </div>
  );
}
