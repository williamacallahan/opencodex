import { useT } from "../i18n/shared";
import { IconPencil } from "../icons";
import type { useModelAliases } from "../pages/use-model-aliases";

/** Every saved model alias, with its source and an edit button. */
export default function ModelsAliasesCard({ aliasApi }: { aliasApi: ReturnType<typeof useModelAliases> }) {
  const t = useT();
  const { aliases, saveModelAlias } = aliasApi;
  return (
    <div className="card models-aliases-card" aria-label={t("models.aliasesTable")}>
      <div className="row group-head"><strong>{t("models.aliases")}</strong></div>
      {Object.entries(aliases.models).flatMap(([provider, rows]) => Object.entries(rows).map(([model, value]) => (
        <div className="row models-model-row" key={`${provider}/${model}`}>
          <code className="mono text-caption" style={{ flex: 1 }}>{provider}/{model}</code>
          <strong className="mono text-control">{value.alias}</strong>
          <span className="models-chip muted text-caption">{value.source === "builtin" ? t("models.aliasAuto") : t("models.aliasUser")}</span>
          {value.stale && <span className="badge badge-amber">{t("models.aliasStale")}</span>}
          <button type="button" className="btn btn-ghost btn-sm" aria-label={t("models.editModelAlias")} onClick={() => void saveModelAlias(provider, model)}><IconPencil style={{ width: 13, height: 13 }} /></button>
        </div>
      )))}
    </div>
  );
}
