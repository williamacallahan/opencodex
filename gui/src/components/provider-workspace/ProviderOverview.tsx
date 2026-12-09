import { anthropicInstanceRowShapeMatches, isAnthropicInstanceId } from "../../../../src/providers/anthropic-instance-id";
/**
 * ProviderOverview — 2-column layout: left (CONNECTION + Auth summary) / right
 * (STATS + Notes). Phase 030 of workspace design parity.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { readJsonOrThrow } from "../../fetch-json";
import { useT, useI18n } from "../../i18n/shared";
import { TokenBreakdown } from "../token-breakdown";
import { IconAlert, IconCheck } from "../../icons";
import { binProviderStatus, usesUnverifiedVertexCredentials, type WorkspaceItem } from "../../provider-workspace/catalog";
import { formatRequestCount, formatTokenCount } from "../../provider-workspace/usage";
import type { ModelRow } from "../../pages/models-shared";
import type { ProviderQuotaReportView } from "../../provider-workspace/report";
import type { AccountQuotaReading, ProviderUsageTotals } from "./types";
import { authModeLabel } from "../../provider-workspace/rail-labels";
import type { ProviderUpdateCallback } from "./types";
import ProviderCurrentQuota from "./ProviderCurrentQuota";
import type { CatalogPreset } from "../provider-catalog/provider-presets";
import ProviderSponsor from "./ProviderSponsor";
import ProviderAuthSummary from "./ProviderAuthSummary";
import ProviderFirstResponse from "./ProviderFirstResponse";
import ProviderOverviewNotes from "./ProviderOverviewNotes";
import ProviderCompletionTest from "./ProviderCompletionTest";
import { useProviderProbeState, type ProviderProbeController } from "./use-provider-probe-state";

type ConnectionTestResult = {
  applicable?: boolean;
  ok?: boolean;
  latencyMs?: number;
  reason?: string;
  message?: string;
  error?: string;
};

type ConnectionTestState = {
  key: string;
  testing: boolean;
  result: ConnectionTestResult | null;
};

const EMPTY_MODELS: string[] = [];

export default function ProviderOverview({
  item, preset, usageTotals, quotaReport, currentQuotaReading, onRefreshQuota, oauthEmail, activeQuotaCredentialId, currentAccountLabel, oauth,
  apiBase, connectionIdentity, probeController, availableModels = EMPTY_MODELS, selectedModels, modelRows, modelRowsReady = false,
  modelsLoading = false, modelsLoadFailed = false, onRetryModels, onOpenAccounts, onOpenModelsTab, onOpenModels, onOpenConnect,
  onEditSettings, onViewUsage, onUpdateProvider,
  onCreateJevAuto,
  onReauthenticate, onCancelLogin, reauthBusy = false,
}: {
  item: WorkspaceItem;
  preset?: CatalogPreset;
  usageTotals?: ProviderUsageTotals;
  quotaReport?: ProviderQuotaReportView;
  currentQuotaReading?: AccountQuotaReading;
  onRefreshQuota?: () => Promise<boolean>;
  oauthEmail?: string;
  activeQuotaCredentialId?: string;
  currentAccountLabel?: string;
  /** Login state for OAuth summaries that carry no email (e.g. Cursor/Kimi). */
  oauth?: { loggedIn?: boolean; needsReauth?: boolean };
  apiBase?: string;
  probeController?: ProviderProbeController;
  availableModels?: string[];
  selectedModels?: string[];
  modelRows?: ModelRow[] | null;
  modelRowsReady?: boolean;
  modelsLoading?: boolean;
  modelsLoadFailed?: boolean;
  onRetryModels?: () => void;
  onOpenAccounts?: () => void;
  onOpenModelsTab?: () => void;
  onOpenModels?: () => void;
  onOpenConnect?: () => void;
  /** Opaque active credential identity used only to invalidate stale probe results. */
  connectionIdentity?: string;
  onEditSettings?: () => void;
  onViewUsage?: () => void;
  onCreateJevAuto?: () => void;
  onUpdateProvider?: ProviderUpdateCallback;
  onReauthenticate?: () => void;
  onCancelLogin?: () => void;
  reauthBusy?: boolean;
}) {
  const t = useT();
  const { locale } = useI18n();
  const status = binProviderStatus(item);
  const vertexUnverified = usesUnverifiedVertexCredentials(item);
  const needsAttention = Boolean(item.activeNeedsReauth) || oauth?.needsReauth === true;
  const needsOAuthLogin = item.authMode === "oauth" && oauth?.loggedIn === false;
  const effectiveStatus = item.disabled === true
    ? "disabled"
    : vertexUnverified && !needsAttention ? "unverified"
    : needsAttention || needsOAuthLogin || status === "needs-setup"
      ? "needs-setup"
      : "ready";
  const statusText = effectiveStatus === "ready"
    ? t("pws.status.ready")
    : effectiveStatus === "unverified" ? t("pws.vertexUnverified")
    : effectiveStatus === "needs-setup"
      ? (needsAttention ? t("pws.status.needsAttention") : vertexUnverified ? t("pws.vertexUnverified") : t("pws.status.needsSetup"))
      : t("prov.disabledBadge");
  const requests = usageTotals?.requests;
  const tokens = usageTotals?.totalTokens;
  const fallbackProbeController = useProviderProbeState(item, apiBase, connectionIdentity, availableModels);
  const activeProbe = probeController ?? fallbackProbeController;
  const { connectionProbeKey, completionModels, selectedModel: probeSelectedModel, completionProbe, reverifyModel } = activeProbe;
  const [connectionTest, setConnectionTest] = useState<ConnectionTestState | null>(null);
  const connectionAbortRef = useRef<{ key: string; controller: AbortController } | null>(null);
  const testingConnection = connectionTest?.key === connectionProbeKey && connectionTest.testing;
  const connectionResult = connectionTest?.key === connectionProbeKey ? connectionTest.result : null;
  useEffect(() => {
    return () => {
      if (connectionAbortRef.current?.key === connectionProbeKey) {
        connectionAbortRef.current.controller.abort();
        connectionAbortRef.current = null;
      }
    };
  }, [connectionProbeKey]);

  const testConnection = useCallback(async () => {
    // "" is the same-origin dashboard, a real server; only an omitted base has nothing to probe.
    if (apiBase === undefined) return;
    connectionAbortRef.current?.controller.abort();
    const controller = new AbortController();
    connectionAbortRef.current = { key: connectionProbeKey, controller };
    setConnectionTest({ key: connectionProbeKey, testing: true, result: null });
    try {
      const response = await fetch(`${apiBase}/api/providers/test?name=${encodeURIComponent(item.name)}`, {
        method: "POST",
        signal: controller.signal,
      });
      const result = await readJsonOrThrow<ConnectionTestResult>(response, t("pws.connectionFailed"));
      if (!result) throw new Error(t("pws.connectionFailed"));
      if (!controller.signal.aborted) {
        setConnectionTest({ key: connectionProbeKey, testing: false, result });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setConnectionTest({
          key: connectionProbeKey,
          testing: false,
          result: {
            applicable: true,
            ok: false,
            error: error instanceof Error ? error.message : t("pws.connectionFailed"),
          },
        });
      }
    } finally {
      if (connectionAbortRef.current?.controller === controller) {
        connectionAbortRef.current = null;
      }
    }
  }, [apiBase, connectionProbeKey, item.name, t]);

  const connectionState = connectionResult?.applicable === false
    ? "not-applicable"
    : connectionResult?.ok === true
      ? "ok"
      : "failed";
  const connectionText = connectionResult?.applicable === false
    ? t("pws.connectionNotApplicable")
    : connectionResult?.ok === true
      ? (connectionResult.message || t("pws.connectionOk"))
      : (connectionResult?.error || t("pws.connectionFailed"));
  const displayEmail = isAnthropicInstanceId(item.name) && anthropicInstanceRowShapeMatches(item.name, item) ? undefined : oauthEmail;
  const currentClaudeAccount = isAnthropicInstanceId(item.name) && anthropicInstanceRowShapeMatches(item.name, item) ? currentAccountLabel : undefined;
  const openModelsAction = onOpenModelsTab ?? onOpenModels;
  const fixCredentialsAction = onOpenAccounts ?? onEditSettings;

  return (
    <>
    <ProviderSponsor item={item} preset={preset} />
    <div className="pws-overview-layout">
      <div className="pws-overview-main">
      <section className="pws-section" aria-label={t("pws.connection")}>
        <h3 className="pws-section-title">{t("pws.connection")}</h3>
        <dl className="pws-kv">
          <div className="pws-kv-row">
            <dt>{t("dash.status")}</dt>
            <dd className={effectiveStatus === "ready" ? "pws-status-ok" : "pws-status-warn"}>
              {effectiveStatus === "ready"
                ? <IconCheck style={{ width: 13, height: 13 }} aria-hidden="true" />
                : <IconAlert style={{ width: 13, height: 13 }} aria-hidden="true" />}
              {statusText}
            </dd>
          </div>
          <div className="pws-kv-row">
            <dt>{t("modal.baseUrl")}</dt>
            <dd><code>{item.baseUrl?.trim() ? item.baseUrl : "—"}</code></dd>
          </div>
          <div className="pws-kv-row">
            <dt>{t("pws.cell.auth")}</dt>
            <dd>{displayEmail ? `${authModeLabel(item, t)} · ${displayEmail}` : authModeLabel(item, t)}</dd>
          </div>
          {currentClaudeAccount && <div className="pws-kv-row">
            <dt>{t("pws.accountCurrent")}</dt><dd>{currentClaudeAccount}</dd>
          </div>}
          <div className="pws-kv-row">
            <dt>{t("modal.defaultModel")}</dt>
            <dd>{item.defaultModel ?? <span className="muted">—</span>}</dd>
          </div>
        </dl>
        <ProviderFirstResponse
          item={item}
          effectiveStatus={effectiveStatus}
          needsAttention={needsAttention}
          needsOAuthLogin={needsOAuthLogin}
          vertexUnverified={vertexUnverified}
          completionProbe={completionProbe}
          reverifyModel={reverifyModel}
          selectedModels={selectedModels}
          modelRows={modelRows}
          modelRowsReady={modelRowsReady}
          modelsLoading={modelsLoading}
          modelsLoadFailed={modelsLoadFailed}
          availableModels={availableModels}
          onRetryModels={onRetryModels}
          openModelsAction={openModelsAction}
          onOpenConnect={onOpenConnect}
        />
        {apiBase !== undefined && (
          <div className="row" style={{ marginTop: 12, alignItems: "center" }}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={testingConnection}
              onClick={() => void testConnection()}
            >
              {testingConnection ? t("pws.testing") : t("pws.testConnection")}
            </button>
            {connectionResult && (
              <span
                role="status"
                className={connectionState === "ok" ? "pws-status-ok" : connectionState === "failed" ? "pws-status-warn" : "muted"}
                data-connection-test-state={connectionState}
              >
                {connectionText}
              </span>
            )}
            {connectionResult && connectionState === "failed" && fixCredentialsAction && (
              <button
                type="button"
                className="link-btn"
                data-connection-recovery-action="fix-connection"
                onClick={fixCredentialsAction}
              >
                {t(onOpenAccounts ? "pws.completion.recovery.fixAuth" : "pws.completion.recovery.fixSettings")}
              </button>
            )}
          </div>
        )}
        {apiBase !== undefined && (
          <ProviderCompletionTest
            key={item.name}
            apiBase={apiBase}
            provider={item.name}
            probeKey={connectionProbeKey}
            models={completionModels}
            selectedModel={probeSelectedModel}
            onSelectedModelChange={activeProbe.selectModel}
            initialResult={completionProbe?.result ?? null}
            initialError={completionProbe?.error ?? null}
            onStatusChange={activeProbe.reportStatus}
            onFixCredentials={fixCredentialsAction}
            onFixSettings={onEditSettings}
            onFixModels={openModelsAction}
          />
        )}
        {onEditSettings && (
          <button type="button" className="link-btn pws-edit-settings-link" onClick={onEditSettings}>
            {t("pws.editSettings")}
          </button>
        )}
      </section>

      {item.adapter === "jev-decision" && onCreateJevAuto && (
        <section className="pws-section" aria-label={t("cws.jev.create")}>
          <h3 className="pws-section-title">{t("cws.jev.create")}</h3>
          <p className="muted" style={{ marginTop: 0 }}>{t("cws.jev.setupHint")}</p>
          <button type="button" className="btn btn-primary btn-sm" onClick={onCreateJevAuto}>
            {t("cws.jev.create")}
          </button>
        </section>
      )}

      <ProviderAuthSummary
        item={item}
        needsAttention={needsAttention}
        displayEmail={displayEmail}
        oauth={oauth}
        reauthBusy={reauthBusy}
        onReauthenticate={onReauthenticate}
        onCancelLogin={onCancelLogin}
      />
      <ProviderOverviewNotes item={item} onUpdateProvider={onUpdateProvider} />
      </div>

      <aside className="pws-overview-sidebar">
      <section className="pws-section" aria-label={t("pws.statsAria")}>
        <h3 className="pws-section-title">{t("pws.statsTitle")}</h3>
        <dl className="pws-kv">
          {typeof requests === "number" && (
            <div className="pws-kv-row">
              <dt>{t("pws.stats.totalRequests")}</dt>
              <dd className="pws-kv-mono">{formatRequestCount(requests, locale)}</dd>
            </div>
          )}
          {typeof tokens === "number" && (
            <div className="pws-kv-row">
              <dt>{t("pws.stats.totalTokens")}</dt>
              <dd className="pws-kv-mono">{formatTokenCount(tokens, locale)}<TokenBreakdown source={usageTotals ?? {}} locale={locale} variant="stack" /></dd>
            </div>
          )}
          {typeof requests !== "number" && typeof tokens !== "number" && (
            <div className="muted">{t("pws.usageUnavailable")}</div>
          )}
        </dl>
        {onViewUsage && (
          <button type="button" className="link-btn pws-view-usage-link" onClick={onViewUsage}>
            {t("pws.viewUsage")} →
          </button>
        )}
      </section>

      <ProviderCurrentQuota key={`${item.name}:${item.authMode}:${activeQuotaCredentialId ?? ""}`} report={quotaReport} reading={currentQuotaReading} onRefreshQuota={onRefreshQuota} />
      </aside>
    </div>
    </>
  );
}
