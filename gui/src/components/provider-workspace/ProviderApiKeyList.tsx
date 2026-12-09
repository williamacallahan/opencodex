import { useState } from "react";
import { formatAccountPauseTooltip } from "../../account-pause-display";
import { useI18n, useT } from "../../i18n/shared";
import { IconTrash } from "../../icons";
import ProviderAccountQuota from "./ProviderAccountQuota";
import type { ApiKeyRow, ProviderAuthHandlers } from "./types";

/** API-key rows of a provider plus the add-key form. */
export default function ProviderApiKeyList({ providerName, keys, busy, switchingAccountId, pausingAccountId, handlers }: {
  providerName: string;
  keys: ApiKeyRow[];
  busy: boolean;
  switchingAccountId: string | null;
  pausingAccountId: string | null;
  handlers: ProviderAuthHandlers;
}) {
  const t = useT();
  const { locale } = useI18n();
  const [addingKey, setAddingKey] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);

  const submitKey = async () => {
    const key = newKey.trim();
    if (!key) return;
    setKeyBusy(true);
    try {
      const ok = await handlers.onAddApiKey(providerName, key);
      if (ok) { setNewKey(""); setAddingKey(false); }
    } finally {
      setKeyBusy(false);
    }
  };

  return (
    <>
    {keys.length > 0 && (
      <ul className="pwi-auth-list">
        {keys.map(entry => {
          const switching = switchingAccountId === entry.id;
          const pausing = pausingAccountId === entry.id;
          return (
          <li key={entry.id} className={`pwi-auth-acct${entry.active && !entry.disabled ? " pwi-auth-acct--active" : ""}`}>
            <div className={`pwi-auth-row${entry.active && !entry.disabled ? " pwi-auth-row--active" : ""}`}>
            <button type="button" className="pwi-auth-row-main"
              onClick={() => void handlers.onSwitchApiKey(providerName, entry)}
              aria-current={entry.active && !entry.disabled ? "true" : undefined}
              disabled={(entry.active && !entry.disabled) || busy || Boolean(switchingAccountId) || Boolean(pausingAccountId)} aria-label={entry.disabled ? `${t("pws.resumeAndActivateKey")} — ${entry.label ?? entry.masked}` : undefined}>
              <span className={`pwi-auth-dot ${entry.active && !entry.disabled ? "pwi-auth-dot--ok" : "pwi-auth-dot--off"}`} aria-hidden="true" />
              <span className="pwi-auth-row-copy">
                <span className="pwi-auth-row-label">{entry.label ?? entry.masked}</span>
                {entry.label && <code className="pwi-auth-row-secondary">{entry.masked} · {t("prov.accountId")}: {entry.id}</code>}
                {entry.disabled && (
                  <span className="pwi-auth-row-secondary faint">{t("pws.accountPausedHint")}</span>
                )}
              </span>
              {entry.disabled && <span className="badge badge-muted" title={entry.pauseDetails ? formatAccountPauseTooltip(t, locale, entry.pauseDetails) : undefined}>{t("codexAuth.paused")} · {t("codexAuth.resume")}</span>}
              {entry.active && !entry.disabled && <span className="badge badge-primary">{t("prov.accountActive")}</span>}
              {switching && <span className="badge badge-muted">{t("pws.accountSwitching")}</span>}
            </button>
            {handlers.onPauseApiKey && (
              <button type="button" className="btn btn-ghost btn-sm"
                aria-label={`${t(entry.disabled ? "codexAuth.resume" : "codexAuth.pause")} — ${entry.label ?? entry.masked}`}
                title={entry.disabled ? t("pws.accountPausedHint") : undefined}
                aria-busy={pausing}
                disabled={busy || Boolean(switchingAccountId) || Boolean(pausingAccountId)}
                onClick={() => void handlers.onPauseApiKey!(providerName, entry, !entry.disabled)}>
                {t(entry.disabled ? "codexAuth.resume" : "codexAuth.pause")}
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-sm"
              disabled={busy || Boolean(switchingAccountId) || Boolean(pausingAccountId)}
              onClick={() => void handlers.onEditAlias(providerName, "api-key", entry.id, entry.label)}>
              {t("prov.editAlias")}
            </button>
            <button type="button" className="btn btn-ghost btn-sm pwi-auth-row-remove"
              aria-label={`${t("common.remove")} — ${entry.label ?? entry.masked}`}
              disabled={busy || Boolean(switchingAccountId) || Boolean(pausingAccountId)}
              title={`${t("common.remove")} — ${entry.label ?? entry.masked}`}
              onClick={() => void handlers.onRemoveApiKey(providerName, entry)}>
              <IconTrash style={{ width: 13, height: 13 }} aria-hidden="true" />
            </button>
            </div>
            <div className="pwi-auth-acct-quota">
              <ProviderAccountQuota quotaMode={entry.quotaMode} quota={entry.quota}
                quotaUnavailable={entry.quotaUnavailable} quotaPending={entry.quotaPending} quotaFailure={entry.quotaFailure}
                quotaReadAt={entry.quotaReadAt} />
            </div>
          </li>
        );})}
      </ul>
    )}
    {addingKey ? (
      <div className="pwi-auth-add-key">
        <input className="input" type="password" value={newKey} onChange={e => setNewKey(e.target.value)}
          placeholder={t("modal.apiKeyPlaceholder")} autoComplete="off" disabled={keyBusy} />
        <button type="button" className="btn btn-primary btn-sm" onClick={() => void submitKey()} disabled={keyBusy || !newKey.trim()}>
          {keyBusy ? t("pws.saving") : t("pws.addKey")}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setAddingKey(false); setNewKey(""); }}>{t("common.cancel")}</button>
      </div>
    ) : (
      <button type="button" className="btn btn-ghost btn-sm" style={{ marginTop: 8 }}
        onClick={() => setAddingKey(true)}>{t("pws.addKey")}</button>
    )}
    </>
  );
}
