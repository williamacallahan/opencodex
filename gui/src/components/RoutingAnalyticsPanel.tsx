import { useT } from "../i18n/shared";
import { fmtMs, fmtRate, type Analytics } from "../pages/routing-profile-data";

/** Routing history summary badges and the per-candidate breakdown. */
export default function RoutingAnalyticsPanel({ analytics }: { analytics: Analytics | null }) {
  const t = useT();
  const unavailable = t("routing.unavailable");
  return (
    <>
      <h3>{t("routing.analytics")}</h3>
      {analytics ? (
        <>
          <div className="card-badges">
            <span className="badge badge-muted">{t("routing.analyticsTotal")}: {analytics.totalRequests}</span>
            <span className="badge badge-muted">{t("routing.analyticsSuccessRate")}: {fmtRate(analytics.successRate, unavailable)}</span>
            <span className="badge badge-muted">{t("routing.analyticsFallbackRate")}: {fmtRate(analytics.fallbackRate, unavailable)}</span>
            <span className="badge badge-muted">{t("routing.analyticsP50")}: {fmtMs(analytics.durationMs.p50, unavailable)}</span>
            <span className="badge badge-muted">{t("routing.analyticsP95")}: {fmtMs(analytics.durationMs.p95, unavailable)}</span>
            <span className="badge badge-muted">{t("routing.analyticsP99")}: {fmtMs(analytics.durationMs.p99, unavailable)}</span>
            <span className="badge badge-muted">{t("routing.analyticsCooldown")}: {analytics.cooldownTriggeringFailures}</span>
            <span className="badge badge-muted">{t("routing.analyticsConfidence")}: {analytics.confidence ?? unavailable}</span>
            {analytics.historyTruncated ? <span className="badge badge-muted">{t("routing.analyticsTruncated")}</span> : null}
          </div>
          <table className="tbl">
            <thead>
              <tr>
                <th>{t("routing.candidate")}</th>
                <th>{t("routing.analyticsRequests")}</th>
                <th>{t("routing.analyticsSuccessRate")}</th>
                <th>{t("routing.analyticsP50")}</th>
              </tr>
            </thead>
            <tbody>
              {analytics.breakdown.map(row => (
                <tr key={`${row.provider}/${row.model}`}>
                  <td>{row.provider}/{row.model}</td>
                  <td>{row.requests}</td>
                  <td>{fmtRate(row.successRate, unavailable)}</td>
                  <td>{fmtMs(row.p50DurationMs, unavailable)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : (
        <p className="muted">{t("routing.analyticsEmpty")}</p>
      )}
    </>
  );
}
