import { useState } from "react";
import { isApiTargetCaptureCurrent, targetFetch, type ApiTargetCapture } from "../../api";
import { useT } from "../../i18n/shared";
import { LoginHint as LoginHintView } from "../login-url-block";
import type { LoginHint } from "./types";

/** The "waiting for the browser" panel of an OAuth login, with the paste-a-code fallback. */
export default function ProviderLoginWait({ apiBase, providerName, hint, loginCapture, onCancelLogin }: {
  apiBase: string;
  providerName: string;
  hint: LoginHint;
  loginCapture?: ApiTargetCapture;
  onCancelLogin?: (provider: string) => void;
}) {
  const t = useT();
  const [manualCode, setManualCode] = useState("");
  const [manualCodeBusy, setManualCodeBusy] = useState(false);
  const [manualCodeMsg, setManualCodeMsg] = useState("");
  const [manualCodeOk, setManualCodeOk] = useState(true);
  // Paste fallback for when the browser cannot reach the loopback callback
  // (remote dashboard, SSH, blocked localhost). A rejected paste reports why and
  // leaves the flow running, so the user can correct it and try again.
  const submitManualCode = async () => {
    const input = manualCode.trim();
    if (!input || manualCodeBusy) return;
    if (!loginCapture) {
      setManualCodeOk(false);
      setManualCodeMsg(t("prov.targetChanged"));
      return;
    }
    setManualCodeBusy(true);
    setManualCodeMsg("");
    try {
      const res = await targetFetch(loginCapture, `${apiBase}/api/oauth/login/code`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: providerName, input }),
      });
      if (!isApiTargetCaptureCurrent(loginCapture)) {
        setManualCodeOk(false);
        setManualCodeMsg(t("prov.targetChanged"));
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        setManualCodeOk(false);
        setManualCodeMsg(data.error === "target_changed"
          ? t("prov.targetChanged")
          : t("prov.pasteFail", { error: data.error || res.statusText }));
        return;
      }
      setManualCode("");
      setManualCodeOk(true);
      setManualCodeMsg(t("prov.pasteOk"));
    } catch {
      setManualCodeOk(false);
      setManualCodeMsg(t("modal.networkError"));
    } finally {
      setManualCodeBusy(false);
    }
  };
  return (
    <div className="pwi-auth-wait">
      <span className="pwi-spin-inline" aria-hidden="true" />
      <div className="pwi-auth-wait-copy">
        <div className="pwi-auth-wait-title">{t("prov.waitingBrowser")}</div>
        <LoginHintView
          hint={{
            url: hint.url,
            deviceCode: hint.deviceCode,
            instructions: hint.instructions,
            browserLaunch: hint.browserLaunch,
          }}
          paste={{
            value: manualCode,
            busy: manualCodeBusy,
            message: manualCodeMsg,
            ok: manualCodeOk,
            onChange: setManualCode,
            onSubmit: () => { void submitManualCode(); },
          }}
        />
        {onCancelLogin && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => onCancelLogin(providerName)}>
            {t("common.cancel")}
          </button>
        )}
      </div>
    </div>
  );
}
