import { useEffect, useState } from "react";
import { Button } from "@/components/ui-v2/button";
import { useI18n } from "../i18n/shared";
import { Banner } from "../components/v2-startup/primitives";

type MachineShim = { installed?: boolean; healthy?: boolean };

/** Banner and actions for the connected machine's CLI shim; owns its own fetch state. */
export function StartupMachineShimBanner({ machineApiBase }: { machineApiBase: string }) {
  const { t } = useI18n();
  const [machineShim, setMachineShim] = useState<MachineShim | null>(null);
  const [machineBusy, setMachineBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(`${machineApiBase}/api/machine/shim`, { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(value => { if (!controller.signal.aborted) setMachineShim(value); })
      .catch(() => { if (!controller.signal.aborted) setMachineShim(null); });
    return () => controller.abort();
  }, [machineApiBase]);

  const runMachineShim = async (action: "install" | "repair" | "uninstall") => {
    setMachineBusy(true);
    try {
      const response = await fetch(`${machineApiBase}/api/machine/shim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (response.ok) {
        const value = await response.json() as { shim?: MachineShim };
        setMachineShim(value.shim ?? null);
      }
    } finally { setMachineBusy(false); }
  };

  return (
    <Banner tone={machineShim?.healthy ? "ok" : "warn"} className="startup-machine" action={(
      <>
        <Button variant="outline" size="sm" disabled={machineBusy} onClick={() => void runMachineShim("repair")}>{t("connection.machine.repairShim")}</Button>
        {machineShim?.installed && <Button variant="ghost" size="sm" disabled={machineBusy} onClick={() => void runMachineShim("uninstall")}>{t("connection.machine.removeShim")}</Button>}
      </>
    )}>
      <strong className="font-semibold">{t("connection.machine.title")}</strong>{" "}
      <span className="text-fg-muted">{machineShim?.healthy ? t("connection.machine.shimHealthy") : t("connection.machine.shimNeedsAttention")}</span>
    </Banner>
  );
}
