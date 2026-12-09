import { useState } from "react";
import { confirmAction } from "./action-dialogs";
import { requestProxyStop } from "./stop-proxy";
import type { TFn } from "./i18n/shared";
import type { NoticeTone } from "./ui";

/** The sidebar's stop (or disconnect) control: confirmation, the stop request, and how each outcome reads. */
export function useProxyStop({ t, connected, machineBase, report }: {
  t: TFn;
  connected: boolean;
  machineBase: string;
  report: (text: string, tone: NoticeTone) => void;
}) {
  const [stopping, setStopping] = useState(false);

  const handleStop = async () => {
    const consented = await confirmAction({
      message: t(connected ? "connection.disconnectConfirm" : "dash.stopConfirm"),
      confirmLabel: t(connected ? "connection.disconnect" : "dash.stop"),
      tone: "danger",
    });
    if (!consented) return;
    setStopping(true);
    const outcome = await requestProxyStop(machineBase, {
      formatFailure: status => t("dash.stopFailed", { status: String(status) }),
      formatStillRunning: () => t("dash.stopStillRunning"),
      formatUnknown: () => t("dash.stopUnknown"),
      mode: connected ? "client" : "standalone",
    });
    /*
     * Only an accepted stop leaves the control pending, because the page is about to go
     * away with the server. A refusal and an unknown both mean the user is still here and
     * still looking at a running dashboard, so the control comes back either way.
     *
     * They are not reported the same, though. A refusal is the server's own answer and
     * reads as a failure; an unknown is the absence of an answer, and claiming either
     * success or failure there is the thing this lane exists to stop.
     */
    if (outcome.status !== "accepted") {
      setStopping(false);
      report(outcome.message, outcome.status === "rejected" ? "err" : "warn");
    }
  };

  return { stopping, handleStop };
}
