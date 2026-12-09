import { useState } from "react";
import { formatProviderDisplayName } from "../provider-icons";
import { formatTokens } from "../format-tokens";
import { TokenBreakdown } from "../components/token-breakdown";
import type { TFn } from "../i18n/shared";
import { decodeRateLabelKeys } from "./logs-decode-rate";
import { failureAttributionLabels, failureDetailLabel, upstreamConditionLabel, type failureSummary } from "./logs-failure-summary";
import { formatEstimatedUsd, formatEstimatedUsdValue } from "./logs-cost-format";
import { cacheSplit } from "./logs-token-title";
import { ServedModelLabel } from "./logs-served-model";
import {
  displayTokenTotal,
  effortLabel,
  estimateReasonKey,
  formatLogDateTime,
  formatTokPerSecond,
  metricReasonKey,
  outcomeKey,
  reasoningWireLabel,
  recoveryKindKey,
  verificationKey,
  type LogEntry,
} from "./logs-entry";

export function LogDetailBasicSection({ detail, summary, localeTag, serverTimeZone, t, onFilterConversation }: {
  detail: LogEntry;
  summary: ReturnType<typeof failureSummary>;
  localeTag?: string;
  serverTimeZone?: string;
  t: TFn;
  onFilterConversation?: (conversationId: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const reasoningWire = reasoningWireLabel(detail);
  const detailFailure = failureAttributionLabels(detail, t);

  const copyRequestId = async () => {
    if (!detail.requestId) return;
    try {
      await navigator.clipboard.writeText(detail.requestId);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // copy failure must not break the dialog
    }
  };

  return (
    <section className="log-detail-section" aria-labelledby="log-detail-basic">
      <h4 id="log-detail-basic" className="log-detail-section-title">{t("logs.detail.section.basic")}</h4>
      <div className="log-detail-grid">
        <span className="muted">{t("logs.col.time")}</span><span className="mono">{formatLogDateTime(detail.timestamp, localeTag, serverTimeZone)}</span>
        <span className="muted">{t("logs.detail.outcome.label")}</span>
        <span>{t(outcomeKey(detail))}</span>
        {detailFailure.cause && (
          <>
            <span className="muted">{t("logs.detail.cause.label")}</span>
            <span>
              {detailFailure.cause}
              {detailFailure.stage && ` (${t("logs.detail.stage.label")}: ${detailFailure.stage})`}
            </span>
          </>
        )}
        {detailFailure.resend && (
          <>
            <span className="muted">{t("logs.detail.resend.label")}</span>
            <span>{detailFailure.resend}</span>
          </>
        )}
        <span className="muted">{t("logs.detail.sends.label")}</span>
        <span className="mono">
          {summary.sends === undefined ? t("logs.detail.sends.unavailable") : summary.sends}
          {summary.unresolved !== undefined && summary.unresolved > 0
            && ` (${t("logs.detail.sends.unresolved")}: ${summary.unresolved})`}
        </span>
        {summary.retries !== undefined && <>
          <span className="muted">{t("logs.detail.retries.label")}</span>
          <span className="mono">{summary.retries}</span>
        </>}
        <span className="muted">{t("logs.col.request")}</span>
        <span className="log-detail-request-row">
          <span className="mono log-detail-break">{detail.requestId ?? "\u2014"}</span>
          {detail.requestId && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copyRequestId()}>
              {t(copied ? "logs.detail.copied" : "logs.detail.copyRequestId")}
            </button>
          )}
        </span>
        {detail.conversationId && (
          <>
            <span className="muted">{t("logs.detail.conversation")}</span>
            <span className="log-detail-request-row">
              <span className="mono log-detail-break">{detail.conversationId}</span>
              {onFilterConversation && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => onFilterConversation(detail.conversationId!)}
                >
                  {t("logs.filter.conversation.apply")}
                </button>
              )}
            </span>
          </>
        )}
        <span className="muted">{t("logs.col.model")}</span><span className="mono"><ServedModelLabel log={detail} /></span>
        <span className="muted">{t("logs.col.provider")}</span><span>{formatProviderDisplayName(detail.provider, t)}</span>
        {(detail.requestedEffort || detail.effectiveEffort) && (
          <><span className="muted">{t("logs.col.effort")}</span><span className="mono">{effortLabel(detail)}{reasoningWire ? ` (${reasoningWire})` : ""}</span></>
        )}
        {detail.errorCode && (<><span className="muted">{t("logs.col.error")}</span><span className="mono">{detail.errorCode}</span></>)}
        {upstreamConditionLabel(detail.upstreamCondition, t) && (<><span className="muted">{t("logs.col.upstreamReason")}</span><span>{upstreamConditionLabel(detail.upstreamCondition, t)}</span></>)}
        {failureDetailLabel(detail.failureDetail, t) && (<><span className="muted">{t("logs.col.failureDetail")}</span><span>{failureDetailLabel(detail.failureDetail, t)}</span></>)}
      </div>
    </section>
  );
}

export function LogDetailRouteSection({ detail, t }: { detail: LogEntry; t: TFn }) {
  return (
    <section className="log-detail-section" aria-labelledby="log-detail-route">
      <h4 id="log-detail-route" className="log-detail-section-title">{t("logs.detail.route.section")}</h4>
      {detail.routeDecision ? (
        <div className="log-detail-grid">
          <span className="muted">{t("logs.detail.route.kind")}</span><span className="mono">{detail.routeDecision.routeKind ?? "–"}</span>
          {detail.routeDecision.profile?.id && (
            <><span className="muted">{t("logs.detail.route.profile")}</span>
              <span className="mono">{detail.routeDecision.profile.id} ({detail.routeDecision.profile.revision})</span></>
          )}
          {detail.routeDecision.selected?.provider && (
            <><span className="muted">{t("logs.detail.route.selected")}</span>
              <span className="mono">
                {detail.routeDecision.selected.provider}/{detail.routeDecision.selected.model}
                {detail.routeDecision.selected.reason ? ` — ${detail.routeDecision.selected.reason}` : ""}
              </span></>
          )}
          <span className="muted">{t("logs.detail.route.candidates")}</span>
          <span className="mono">
            {(detail.routeDecision.candidates ?? []).map(candidate => {
              const provider = typeof candidate.provider === "string" && candidate.provider.length > 0
                ? candidate.provider
                : "–";
              const model = typeof candidate.model === "string" && candidate.model.length > 0
                ? candidate.model
                : "–";
              const mark = candidate.eligible === true
                ? " ✓"
                : candidate.eligible === false
                  ? " ✗"
                  : " ?";
              return `${provider}/${model}${mark}`;
            }).join("  ") || "–"}
          </span>
        </div>
      ) : (
        <p className="log-detail-notes-line muted">{t("logs.detail.route.unknown")}</p>
      )}
    </section>
  );
}

export function LogDetailPerformanceSection({ detail, localeTag, t }: { detail: LogEntry; localeTag?: string; t: TFn }) {
  const decodeRate = detail.displayMetrics?.decodeTokPerSecond;
  const decodeRateLabels = decodeRateLabelKeys(decodeRate?.kind === "value" ? decodeRate : {});

  return (
    <section className="log-detail-section" aria-labelledby="log-detail-performance">
      <h4 id="log-detail-performance" className="log-detail-section-title">{t("logs.detail.section.performance")}</h4>
      <div className="log-detail-grid log-detail-performance-grid">
        <span className="muted">{t("logs.col.duration")}</span><span className="mono">{detail.durationMs}ms</span>
        <span className="muted">{t("logs.detail.endToEndTokPerSec")}</span><span className="mono">{formatTokPerSecond(detail.displayMetrics?.tokPerSecond, localeTag)}</span>
        {decodeRate?.kind === "value" && (
          <>
            <span className="muted" title={t(decodeRateLabels.hint)}>{t(decodeRateLabels.detail)}</span><span className="mono">{formatTokPerSecond(decodeRate, localeTag)}</span>
            <span className="logs-decode-basis-hint muted text-caption">{t(decodeRateLabels.hint)}</span>
          </>
        )}
        {detail.firstOutputMs !== undefined && (
          <><span className="muted">{t("logs.detail.ttft")}</span><span className="mono">{detail.firstOutputMs}ms</span></>
        )}
      </div>
      {detail.displayMetrics?.tokPerSecond.kind === "unavailable" && (
        <p className="log-detail-notes-line muted">{t(metricReasonKey(detail.displayMetrics.tokPerSecond.reason))}</p>
      )}
      {detail.displayMetrics?.decodeTokPerSecond?.kind === "unavailable" && (
        <p className="log-detail-notes-line muted">
          {t("logs.detail.decodeTokPerSec")}: {t(metricReasonKey(detail.displayMetrics.decodeTokPerSecond.reason))}
        </p>
      )}
    </section>
  );
}

export function LogDetailCostSection({ detail, localeTag, t }: { detail: LogEntry; localeTag?: string; t: TFn }) {
  const cost = detail.displayMetrics?.cost;

  return (
    <section className="log-detail-section" aria-labelledby="log-detail-cost">
      <h4 id="log-detail-cost" className="log-detail-section-title">{t("logs.detail.section.cost")}</h4>
      <p className="log-detail-notes-line muted">{t("usage.cost.disclaimer")}</p>
      {cost?.kind === "value" ? (
        <>
          <div className="log-detail-grid">
            <span className="muted">{t("logs.detail.costTotal")}</span><span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.total, t, localeTag, cost.estimate.priorityLowerBound)}</span>
            <span className="muted">{t("logs.tokens.input")}</span><span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.input, t, localeTag, cost.estimate.priorityLowerBound)}</span>
            <span className="muted">{t("logs.tokens.cacheRead")}</span><span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.cacheRead, t, localeTag, cost.estimate.priorityLowerBound)}</span>
            <span className="muted">{t("logs.tokens.cacheWrite")}</span><span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.cacheWrite, t, localeTag, cost.estimate.priorityLowerBound)}</span>
            <span className="muted">{t("logs.tokens.output")}</span><span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.output, t, localeTag, cost.estimate.priorityLowerBound)}</span>
            {cost.estimate.price && (
              <>
                <span className="muted">{t("logs.detail.matchedKey")}</span>
                <span className="mono log-detail-break">{cost.estimate.price.jawcodeProvider ?? cost.estimate.price.provider}/{cost.estimate.price.modelId}</span>
                <span className="muted">{t("logs.detail.priceSource")}</span>
                <span>{t(`logs.detail.source.${cost.estimate.price.source}`)} · {t(verificationKey(cost.estimate.price.status))}</span>
              </>
            )}
          </div>
          {cost.estimateReasons.length > 0 && (
            <ul className="log-detail-notes">
              {cost.estimateReasons.map(reason => <li key={reason}>{t(estimateReasonKey(reason))}</li>)}
            </ul>
          )}
        </>
      ) : (
        <div className="log-detail-grid">
          <span className="muted">{t("logs.detail.costTotal")}</span><span className="mono">{t("logs.cost.unavailable")}</span>
          <span className="muted">{t("logs.detail.unavailableReason")}</span>
          <span>{cost?.kind === "unavailable" ? t(metricReasonKey(cost.reason)) : t("logs.detail.reason.usage_missing")}</span>
        </div>
      )}
    </section>
  );
}

export function LogDetailAttemptsSection({ detail, localeTag, t }: { detail: LogEntry; localeTag?: string; t: TFn }) {
  if (!detail.attempts?.length) return null;

  return (
    <section className="log-detail-section" aria-labelledby="log-detail-attempts">
      <h4 id="log-detail-attempts" className="log-detail-section-title">{t("logs.detail.section.attempts")}</h4>
      <p className="log-detail-notes-line muted">{t("logs.detail.attempt.e2eNote")}</p>
      <div className="log-detail-attempts-wrap">
        <table className="tbl log-detail-attempts">
          <thead><tr>
            <th className="num">#</th>
            <th>{t("logs.detail.attempt.target")}</th>
            <th className="num">{t("logs.col.duration")}</th>
            <th className="num" title={t("logs.detail.endToEndTokPerSec")}>{t("logs.col.tokPerSec")}</th>
            <th className="num">{t("logs.col.estimatedCost")}</th>
            <th>{t("logs.detail.attempt.reason")}</th>
          </tr></thead>
          <tbody>{detail.attempts.toSorted((a, b) => a.ordinal - b.ordinal).map(attempt => {
            const attemptCost = attempt.displayMetrics?.cost;
            const decodeRate = attempt.displayMetrics?.decodeTokPerSecond;
            const decodeRateLabels = decodeRateLabelKeys(decodeRate?.kind === "value" ? decodeRate : {});
            const attemptReasoningWire = reasoningWireLabel(attempt);
            const matched = attemptCost?.kind === "value" ? attemptCost.estimate.price : undefined;
            const attemptFailure = failureAttributionLabels(attempt, t);
            // The derived cause leads, because it is the one value in this row that says
            // WHY in a vocabulary an operator can act on. `errorCode` stays behind it
            // rather than being dropped: it is the exact wire code, which is what a bug
            // report needs.
            const reason = attemptFailure.cause
              ?? attempt.errorCode
              ?? (attempt.recoveryKinds.length
                ? attempt.recoveryKinds.map(kind => t(recoveryKindKey(kind))).join(", ")
                : undefined)
              ?? (attemptCost?.kind === "unavailable" ? t(metricReasonKey(attemptCost.reason)) : t("logs.detail.attempt.completed"));
            return (
              <tr key={`${attempt.ordinal}-${attempt.provider}-${attempt.model}`}>
                <td className="num mono">{attempt.ordinal}</td>
                <td>
                  <span>{formatProviderDisplayName(attempt.provider, t)}</span><br />
                  <span className="mono muted log-detail-break">{attempt.model}</span>
                  {(attempt.requestedEffort || attempt.effectiveEffort) && (
                    <>
                      <br />
                      <span className="mono muted text-caption log-detail-break">
                        {effortLabel(attempt)}{attemptReasoningWire ? ` (${attemptReasoningWire})` : ""}
                      </span>
                    </>
                  )}
                  {matched && (
                    <>
                      <br />
                      <span className="muted text-caption log-detail-break">
                        {matched.jawcodeProvider ?? matched.provider}/{matched.modelId} · {t(`logs.detail.source.${matched.source}`)} · {t(verificationKey(matched.status))}
                      </span>
                    </>
                  )}
                </td>
                <td className="num mono">{attempt.durationMs}ms</td>
                <td className="num mono">
                  {formatTokPerSecond(attempt.displayMetrics?.tokPerSecond, localeTag)}
                  {/* #4038: the DTO already carries a per-attempt decode rate measured on
                      that attempt's own TTFT, so the attempt table stacks it the same way
                      the parent row and the list do. */}
                  {decodeRate?.kind === "value" && (
                    <span className="logs-stack-end logs-decode-rate muted" title={t(decodeRateLabels.detail)}>
                      <span>{formatTokPerSecond(decodeRate, localeTag)}</span>
                      <span className="text-caption">{t(decodeRateLabels.short)}</span>
                    </span>
                  )}
                </td>
                <td className="num mono">{formatEstimatedUsd(attemptCost, t, localeTag)}</td>
                <td className="log-detail-break">{reason}</td>
              </tr>
            );
          })}</tbody>
        </table>
      </div>
    </section>
  );
}

export function LogDetailUsageSection({ detail, localeCode, t }: { detail: LogEntry; localeCode: string; t: TFn }) {
  const tokenSplit = cacheSplit(detail);

  return (
    <section className="log-detail-section" aria-labelledby="log-detail-usage">
      <h4 id="log-detail-usage" className="log-detail-section-title">{t("logs.detail.section.usage")}</h4>
      <div className="log-detail-grid">
        <span className="muted">{t("logs.tokens.input")}</span><span className="mono">{detail.usage ? formatTokens(detail.usage.inputTokens, localeCode) : "\u2014"}</span>
        <span className="muted">{t("logs.tokens.output")}</span><span className="mono">{detail.usage ? formatTokens(detail.usage.outputTokens, localeCode) : "\u2014"}</span>
        <span className="muted">{t("logs.tokens.cacheRead")}</span><span className="mono">{tokenSplit.read !== undefined ? formatTokens(tokenSplit.read, localeCode) : "\u2014"}</span>
        <span className="muted">{t("logs.tokens.cacheWrite")}</span><span className="mono">{tokenSplit.write !== undefined ? formatTokens(tokenSplit.write, localeCode) : "\u2014"}</span>
        <span className="muted">{t("logs.tokens.reasoning")}</span><span className="mono">{detail.usage?.reasoningOutputTokens !== undefined ? formatTokens(detail.usage.reasoningOutputTokens, localeCode) : "\u2014"}</span>
        <span className="muted">{t("logs.detail.totalTokens")}</span><span className="mono">{displayTokenTotal(detail) !== undefined ? formatTokens(displayTokenTotal(detail)!, localeCode) : "\u2014"}<TokenBreakdown source={detail.usage ?? {}} locale={localeCode} variant="detail" /></span>
        {detail.usage?.contextTotalTokens !== undefined && (
          <>
            <span className="muted">{t("logs.tokens.contextTotal")}</span>
            <span className="mono">{formatTokens(detail.usage.contextTotalTokens, localeCode)}</span>
          </>
        )}
      </div>
      {detail.usageStatus === "estimated" && (
        <p className="log-detail-notes-line muted">{t("logs.tokens.estimatedNote")}</p>
      )}
    </section>
  );
}
