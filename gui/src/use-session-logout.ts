import { useState, type Dispatch, type SetStateAction } from "react";
import { hasRememberedDashboardDevice, logoutApiSession } from "./api";
import type { TFn } from "./i18n/shared";
import type { NoticeTone } from "./ui";

/** Ends (or forgets) the shared dashboard session and reports a refusal. */
export function useSessionLogout({ t, report, setSharedSessionReady }: {
  t: TFn;
  report: (text: string, tone: NoticeTone) => void;
  setSharedSessionReady: Dispatch<SetStateAction<boolean>>;
}) {
  const [sessionLoggingOut, setSessionLoggingOut] = useState(false);

  const handleSessionLogout = async () => {
    if (sessionLoggingOut) return;
    setSessionLoggingOut(true);
    const loggedOut = await logoutApiSession("shared");
    setSessionLoggingOut(false);
    if (loggedOut) setSharedSessionReady(false);
    else report(t(hasRememberedDashboardDevice("shared") ? "connection.forgetDeviceFailed" : "connection.sessionLogoutFailed"), "err");
  };

  return { sessionLoggingOut, handleSessionLogout };
}
