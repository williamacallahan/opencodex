import { Notice } from "../ui";
import { useT } from "../i18n/shared";
import { fmtCapOutcome, fmtExclusion } from "../pages/routing-profile-data";
import type { DryRunFlag } from "../pages/use-routing-dry-run";
import type { DryRunResult } from "../pages/routing-profile-data";

/** Dry-run inputs, run button, and the per-candidate verdict table. */
export default function RoutingDryRunPanel({
  context,
  tools,
  image,
  structured,
  result,
  error,
  running,
  onContext,
  onFlag,
  onRun,
}: {
  context: string;
  tools: boolean;
  image: boolean;
  structured: boolean;
  result: DryRunResult | null;
  error: string;
  running: boolean;
  onContext: (value: string) => void;
  onFlag: (flag: DryRunFlag, value: boolean) => void;
  onRun: () => void;
}) {
  const t = useT();
  const unavailable = t("routing.unavailable");
  return (
    <>
      <h3>{t("routing.dryRun")}</h3>
      <label className="field-label" htmlFor="routing-context">
        {t("routing.dryRunContext")}
        <input
          id="routing-context"
          className="input"
          type="number"
          min={1}
          value={context}
          onChange={event => onContext(event.target.value)}
        />
      </label>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={tools}
          onChange={event => onFlag("tools", event.target.checked)}
        />
        {t("routing.dryRunTools")}
      </label>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={image}
          onChange={event => onFlag("image", event.target.checked)}
        />
        {t("routing.dryRunImage")}
      </label>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={structured}
          onChange={event => onFlag("structured", event.target.checked)}
        />
        {t("routing.dryRunStructured")}
      </label>
      <button type="button" className="btn btn-primary" disabled={running} onClick={onRun}>
        {t("routing.dryRunRun")}
      </button>
      {error ? <Notice tone="err">{error}</Notice> : null}
      {result ? (
        <table className="tbl">
          <thead>
            <tr>
              <th>{t("routing.candidate")}</th>
              <th>{t("routing.eligible")}</th>
              <th>{t("routing.exclusions")}</th>
              <th>{t("routing.costCap")}</th>
              <th>{t("routing.score")}</th>
            </tr>
          </thead>
          <tbody>
            {result.candidates.map((candidate, index) => (
              <tr key={`${candidate.provider}/${candidate.model}`}>
                <td>
                  {candidate.provider}/{candidate.model}
                  {index === result.selectedIndex ? ` ✓ (${t("routing.selected")})` : ""}
                </td>
                <td>{candidate.eligible ? t("routing.yes") : t("routing.no")}</td>
                <td>{candidate.exclusions.map(exclusion => fmtExclusion(exclusion.code, t)).join(", ") || t("routing.none")}</td>
                <td>{fmtCapOutcome(candidate.cost?.capOutcome, t, unavailable)}</td>
                <td>{candidate.score ? candidate.score.total.toFixed(3) : unavailable}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </>
  );
}
