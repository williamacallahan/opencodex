import { useT } from "../../i18n/shared";
import { discoveryFailureLabel, type ModelRow } from "../../pages/models-shared";
import { modelVisible } from "../../model-visibility";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import type { CompletionProbeStatus } from "./ProviderCompletionTest";
import type { ProviderProbeController } from "./use-provider-probe-state";

export default function ProviderFirstResponse({
  item, effectiveStatus, needsAttention, needsOAuthLogin, vertexUnverified, completionProbe, reverifyModel,
  selectedModels, modelRows, modelRowsReady, modelsLoading, modelsLoadFailed, availableModels,
  onRetryModels, openModelsAction, onOpenConnect,
}: {
  item: WorkspaceItem;
  effectiveStatus: string;
  needsAttention: boolean;
  needsOAuthLogin: boolean;
  vertexUnverified: boolean;
  completionProbe: ProviderProbeController["completionProbe"];
  reverifyModel: ProviderProbeController["reverifyModel"];
  selectedModels?: string[];
  modelRows?: ModelRow[] | null;
  modelRowsReady: boolean;
  modelsLoading: boolean;
  modelsLoadFailed: boolean;
  availableModels: string[];
  onRetryModels?: () => void;
  openModelsAction?: () => void;
  onOpenConnect?: () => void;
}) {
  const t = useT();
  const configuredModels = [
    ...new Set([
      ...(item.models ?? []),
      ...(item.defaultModel ? [item.defaultModel] : []),
    ]),
  ];

  const providerStepState = item.disabled === true
    ? "disabled"
    : needsAttention
      ? "needs-attention"
      : needsOAuthLogin
        ? "needs-login"
        : effectiveStatus === "needs-setup" || effectiveStatus === "unverified"
          ? "needs-setup"
          : "saved";
  const providerStepText = providerStepState === "disabled"
    ? t("pws.firstResponse.providerDisabled")
    : providerStepState === "needs-attention"
      ? t("pws.firstResponse.providerNeedsAttention")
      : providerStepState === "needs-login"
        ? t("pws.firstResponse.providerNeedsLogin")
        : providerStepState === "needs-setup"
          ? t(vertexUnverified ? "pws.vertexSavedUnverified" : "pws.firstResponse.providerNeedsSetup")
          : t("pws.firstResponse.providerSaved");

  const providerRows = (modelRows ?? []).filter(row => row.provider === item.name);
  const enabledRows = providerRows.filter(row =>
    modelVisible({ [item.name]: selectedModels ?? [] }, item.name, row.id, row.native === true, row.disabled),
  );
  const snapshotReady = modelRows !== undefined && modelRows !== null && modelRowsReady;
  // Once the model snapshot has settled, its rows are authoritative for whether initial
  // selection is still pending: /api/config is not re-read when discovery finishes without an
  // open registration notice, so a stale item.initialModelSelection.status === "pending" must
  // not override a ready snapshot whose rows have already cleared initialSelectionPending.
  const isPending = snapshotReady
    ? providerRows.some(row => row.initialSelectionPending === true)
    : item.initialModelSelection?.status === "pending";
  const discoveryFailure = item.liveModels !== false && item.discovery?.status === "failed"
    ? item.discovery
    : undefined;
  const modelsStepState = modelsLoading
    ? "loading"
    : modelsLoadFailed
      ? "failed"
      : discoveryFailure && (!snapshotReady || isPending || enabledRows.length === 0)
        ? "failed"
        : isPending
          ? "pending"
          : snapshotReady
            ? enabledRows.length > 0
              ? (discoveryFailure ? "ready-discovery-failed" : "ready")
              : (providerRows.length > 0 || item.initialModelSelection?.status === "all-off")
                ? "all-off"
                : configuredModels.length > 0
                  ? "configured"
                  : "empty"
            : item.initialModelSelection?.status === "all-off"
              ? "all-off"
              : configuredModels.length > 0 || availableModels.length > 0
                ? "configured"
                : "empty";
  const modelsStepText = modelsStepState === "loading"
    ? t("pws.firstResponse.modelsLoading")
    : modelsStepState === "failed"
      ? (discoveryFailure ? discoveryFailureLabel(t, discoveryFailure) : t("pws.firstResponse.modelsFailed"))
      : modelsStepState === "pending"
        ? t("pws.firstResponse.modelsPending")
        : modelsStepState === "ready-discovery-failed"
          ? t("pws.firstResponse.modelsReadyDiscoveryFailed", { count: enabledRows.length })
          : modelsStepState === "ready"
            ? t("pws.firstResponse.modelsReady", { count: enabledRows.length })
            : modelsStepState === "all-off"
              ? t("pws.firstResponse.modelsAllOff")
              : modelsStepState === "configured"
                ? t("pws.firstResponse.modelsConfigured", { count: configuredModels.length || availableModels.length })
                : t("pws.firstResponse.modelsEmpty");
  const probeStepState: CompletionProbeStatus = completionProbe?.status ?? "untested";
  const reverifyPending = probeStepState === "untested" && reverifyModel !== null;
  const probeStepText = probeStepState === "testing"
    ? t("pws.testing")
    : probeStepState === "ok"
      ? t("pws.firstResponse.probeOk", { model: completionProbe?.model ?? "" })
      : probeStepState === "failed"
        ? t("pws.firstResponse.probeFailed", { model: completionProbe?.model ?? "" })
        : probeStepState === "not-applicable"
          ? t("pws.completion.notApplicable")
          : reverifyPending
            ? t("pws.firstResponse.probeReverify", { model: reverifyModel })
            : t("pws.firstResponse.probeUntested");
  return (
    <div className="pws-first-response" aria-label={t("pws.firstResponse.title")}>
      <div className="pws-first-response-row" data-first-response-step="provider" data-step-state={providerStepState}>
        <span className="pws-first-response-label">{t("pws.firstResponse.stepProvider")}</span>
        <span className={providerStepState === "saved" ? "pws-status-ok" : "pws-status-warn"}>
          {providerStepText}
        </span>
      </div>
      <div className="pws-first-response-row" data-first-response-step="models" data-step-state={modelsStepState}>
        <span className="pws-first-response-label">{t("pws.firstResponse.stepModels")}</span>
        <span className={
          modelsStepState === "ready"
            ? "pws-status-ok"
            : modelsStepState === "failed" || modelsStepState === "all-off" || modelsStepState === "empty" || modelsStepState === "ready-discovery-failed"
              ? "pws-status-warn"
              : "muted"
        }>
          {modelsStepText}
        </span>
        {modelsStepState === "failed" && onRetryModels && (
          <button type="button" className="link-btn" onClick={onRetryModels}>
            {t("common.retry")}
          </button>
        )}
        {openModelsAction && (
          <button type="button" className="link-btn" onClick={openModelsAction}>
            {t("pws.firstResponse.openProviderModels")}
          </button>
        )}
      </div>
      <div className="pws-first-response-row" data-first-response-step="clients" data-step-state="info">
        <span className="pws-first-response-label">{t("pws.firstResponse.stepClients")}</span>
        <span className="muted">{t("pws.firstResponse.clientStep", { provider: item.name })}</span>
        {onOpenConnect && (
          <button type="button" className="link-btn" onClick={onOpenConnect}>
            {t("pws.firstResponse.openConnect")}
          </button>
        )}
      </div>
      <div
        className="pws-first-response-row"
        data-first-response-step="probe"
        data-step-state={probeStepState}
        {...(reverifyPending ? { "data-reverify-pending": "true" } : {})}
      >
        <span className="pws-first-response-label">{t("pws.firstResponse.stepProbe")}</span>
        <span className={
          probeStepState === "ok"
            ? "pws-status-ok"
            : probeStepState === "failed" || reverifyPending
              ? "pws-status-warn"
              : "muted"
        }>
          {probeStepText}
        </span>
      </div>
      <div className="pws-first-response-row" data-first-response-step="disconnect" data-step-state="info">
        <span className="pws-first-response-label">{t("pws.firstResponse.stepDisconnect")}</span>
        <span className="muted">{t("pws.firstResponse.disconnectNote", { provider: item.name })}</span>
        {onOpenConnect && (
          <button type="button" className="link-btn" onClick={onOpenConnect}>
            {t("pws.firstResponse.openConnect")}
          </button>
        )}
      </div>
    </div>
  );
}
