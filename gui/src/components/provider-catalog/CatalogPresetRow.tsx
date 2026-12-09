import { useT } from "../../i18n/shared";
import { isSubscriptionCliProvider } from "../../provider-workspace/subscription-cli";
import { ProviderIcon } from "../provider-workspace/ProviderRail";
import { noteNeedsReveal, type CatalogPreset } from "./provider-presets";

function CatalogPresetBadges({ preset: p }: { preset: CatalogPreset }) {
  const t = useT();
  // A subscription CLI row is keyless because the CLI owns the account, not because it is
  // free: it gets its own badge, and neither the Free nor the API-key badge.
  const subscriptionCli = isSubscriptionCliProvider(p);
  const auth = subscriptionCli ? <span className="badge badge-amber">{t("modal.badge.subscriptionCli")}</span>
    : p.codexAccountMode === "direct" ? <span className="badge badge-green">{t("modal.badge.direct")}</span>
    : p.codexAccountMode === "pool" ? <span className="badge badge-accent">{t("modal.badge.pool")}</span>
    : p.auth === "oauth" ? <span className="badge badge-accent">{t("modal.badge.oauth")}</span>
    : p.auth === "forward" ? <span className="badge badge-green">{t("modal.badge.codexLogin")}</span>
    : p.auth === "local" ? <span className="badge badge-amber">{t("modal.badge.local")}</span>
    : p.keyOptional ? null // keyless free: the Free badge alone says it all
    : <span className="badge badge-muted">{t("modal.badge.apiKey")}</span>;
  // Free pricing is orthogonal to auth: NVIDIA (freeTier + key required) shows BOTH
  // the Free badge and the API-key badge — free pricing never hides a key requirement.
  const free = (p.freeTier || p.keyOptional) && p.auth === "key" && !subscriptionCli
    ? <span className="badge badge-green">{t("modal.badge.free")}</span>
    : null;
  const sponsor = p.sponsor
    ? <span className="badge badge-accent provider-catalog-sponsor" title={p.sponsorUrl}>{t("modal.badge.sponsor")}</span>
    : null;
  return <>{sponsor}{free}{auth}</>;
}

export default function CatalogPresetRow({ preset: p, onSelectPreset, onShowNote }: {
  preset: CatalogPreset;
  onSelectPreset: (preset: CatalogPreset) => void;
  onShowNote?: (preset: CatalogPreset) => void;
}) {
  const t = useT();
  // The reveal control is a SIBLING of the row button, never a child of it: the row
  // is already a <button>, and a button inside a button is invalid HTML that the
  // parser may hoist out of the row -- at which point `stopPropagation` never runs.
  return (
    <div className="provider-catalog-row-wrap">
      <button type="button" className="list-row" onClick={() => onSelectPreset(p)}>
        {/*
          The one list a user reads to CHOOSE a provider, and until now the only
          provider surface with no marks at all. `CatalogPreset.id` is the
          registry id, so this reuses `providerIconSrc` and, with it, the
          mask/plate decision the rail already owns -- a mark cannot be legible
          in the workspace and invisible here.
        */}
        <ProviderIcon name={p.id} adapter={p.adapter} cls="provider-icon provider-icon-sm" />
        <div>
          <div className="title">{p.label}</div>
          <div className="sub"><code className="chip">{p.adapter}</code>{p.note ? ` · ${p.note}` : ""}</div>
        </div>
        <div className="provider-catalog-badges"><CatalogPresetBadges preset={p} /></div>
      </button>
      {onShowNote && noteNeedsReveal(p.note) && (
        <button
          type="button"
          className="link-btn provider-catalog-note-more"
          onClick={() => onShowNote(p)}
        >
          {t("modal.noteMore")}
        </button>
      )}
    </div>
  );
}
