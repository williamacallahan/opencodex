import { IconAlert } from "../../icons";
import { useT } from "../../i18n/shared";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import { authModeLabel } from "../../provider-workspace/rail-labels";

export default function ProviderAuthSummary({
  item, needsAttention, displayEmail, oauth, reauthBusy, onReauthenticate, onCancelLogin,
}: {
  item: WorkspaceItem;
  needsAttention: boolean;
  displayEmail?: string;
  oauth?: { loggedIn?: boolean; needsReauth?: boolean };
  reauthBusy: boolean;
  onReauthenticate?: () => void;
  onCancelLogin?: () => void;
}) {
  const t = useT();
  return (
  <section className="pws-section" aria-label={t("pws.authSummary")}>
    <h3 className="pws-section-title">{t("pws.authSummary")}</h3>
    {needsAttention ? (
      <div className="pws-auth-summary pws-auth-summary--warn" role="status">
        <IconAlert style={{ width: 14, height: 14 }} aria-hidden="true" />
        <div className="pws-auth-summary-body">
          <span>
            <strong>{t("pws.status.needsAttention")}</strong>
            {" — "}
            {item.authMode === "forward"
              ? t("pws.attention.reauthForward")
              : t("pws.attention.reauth")}
          </span>
          {onReauthenticate && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={reauthBusy}
              onClick={() => onReauthenticate()}
            >
              {reauthBusy ? t("prov.waitingBrowser") : t("pws.reauthenticate")}
            </button>
          )}
          {reauthBusy && onCancelLogin && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onCancelLogin()}>
              {t("common.cancel")}
            </button>
          )}
        </div>
      </div>
    ) : (
      <div className="pws-auth-summary">
        <span className="pws-auth-dot" />
        <span>
          {item.authMode === "forward"
            ? t("pws.passthrough")
            : item.authMode === "oauth"
              ? (displayEmail
                ? t("pws.loggedInAs", { email: displayEmail })
                : oauth?.loggedIn === true
                  ? t("pws.loggedInTitle")
                  : oauth?.loggedIn === false ? t("pws.notLoggedIn") : t("startup.unverified"))
              : item.hasApiKey
                ? t("pws.apiKeyConfigured")
                : authModeLabel(item, t)}
        </span>
      </div>
    )}
  </section>
  );
}
