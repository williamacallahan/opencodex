import { ToastNotice, type NoticeTone } from "../ui";
import { useT } from "../i18n/shared";

/** What the Providers page shows before its first config answer: a load error toast, or a skeleton. */
export function ProvidersBootState({ status, tone, onDismiss }: { status: string; tone: NoticeTone; onDismiss: () => void }) {
  const t = useT();
  return (
    <>
      <div className="page-head">
        <h2>{t("nav.providers")}</h2>
      </div>
      {status
        ? <ToastNotice tone={tone} onDismiss={onDismiss} dismissLabel={t("common.close")}>{status}</ToastNotice>
        : (
          <div className="providers-workspace providers-workspace--boot" aria-busy="true">
            <div className="providers-workspace-rail providers-workspace-rail--boot" aria-hidden="true" />
            <div className="providers-workspace-main">
              <p className="muted"><span className="spin" aria-hidden="true" /> {t("prov.loadingConfig")}</p>
            </div>
          </div>
        )}
    </>
  );
}
