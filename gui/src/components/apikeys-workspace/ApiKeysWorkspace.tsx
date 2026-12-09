/**
 * ApiKeysWorkspace — rail + main for the API tab. Overview hosts the existing
 * endpoint/auth/generate/models/usage panels; selecting a key opens detail.
 */
import { useMemo } from "react";
import { SectionTabs } from "../section-tabs";
import { sectionAnchorId } from "../../section-anchors";
import { useT } from "../../i18n/shared";
import type { ExternalModelRow, GatewayInboundProtocol } from "../../api-access-models";
import {
  type ApiAuthMatrixRow,
  type ApiEndpointInfo,
  type ApiKeyEntry,
  type ApiSurfacesInfo,
  type ModelTests,
  type RevealKeyResult,
} from "../../pages/api-keys-utils";
import {
  ApiKeysEndpointsPanel,
  ApiKeysManagePanel,
  ApiKeysModelsPanel,
  ApiKeysUsagePanel,
} from "../../pages/api-keys-panels";
import ClientConfigPanel from "./ClientConfigPanel";
import ApiKeysListPanel from "./ApiKeysListPanel";
import { ApiKeyDetail } from "./ApiKeyDetail";
import { useApiKeyDetail } from "./use-api-key-detail";
import type { UsageReadMetadata } from "../../usage-summary-resource";
import { DictationPanel, LiveVoicePanel } from "./AudioApiPanel";
import { ProtocolPlanPanel } from "../protocols/ProtocolPlanPanel";

export interface ApiKeysWorkspaceProps {
  keys: ApiKeyEntry[];
  /** Management API origin the client-config panel fetches from. */
  apiBase: string;
  active?: boolean;
  onPairingStart?: () => void;
  /** Dataset-level. Absent means nothing is attributable yet — a different
   *  statement from a key whose counters read zero. */
  attributionSince?: string;
  historyTruncated?: boolean;
  usageMetadata?: UsageReadMetadata;
  /** Why there are no counts: still being read (asked again shortly) or a failed read. */
  usageState?: "pending" | "unavailable";
  /** Set when the counts are dated: the time they were read, shown beside them. */
  usageAsOf?: string;
  authMatrix: ApiAuthMatrixRow[];
  keysLoading: boolean;
  keysLoadFailed: boolean;
  endpoints: ApiEndpointInfo;
  claudeCodeEnabled: boolean;
  /** Per-API state and source; absent from a server that predates surface settings. */
  surfaces?: ApiSurfacesInfo;
  /** Reload after the Messages toggle wrote a new setting. */
  onSurfacesChanged?: () => void;
  localeTag?: string;
  newName: string;
  creating: boolean;
  newKey: string | null;
  copied: boolean;
  rotationSecret?: { id: string; key: string; rotationId: string } | null;
  rotationCopied?: boolean;
  filteredModels: ExternalModelRow[];
  /** Unfiltered catalog for the path preview picker; the model search must not narrow it. */
  planModels?: ExternalModelRow[];
  modelsLoading: boolean;
  /** Quiet revalidation / retry over rows already on screen — not a skeleton. */
  modelsRefreshing?: boolean;
  modelsLoadFailed: boolean;
  modelCount: number;
  hasModelData: boolean;
  modelQuery: string;
  copiedModelId: string | null;
  modelTests: ModelTests;
  canTestModels: boolean;
  onNewNameChange: (value: string) => void;
  onCreate: () => void;
  onDismissNewKey: () => void;
  onCopyKey: () => void;
  onDelete: (id: string) => Promise<boolean>;
  /** Full key for a click-to-reveal in the key table; absent hides the control.
   *  The result discriminates a standing 403 refusal — the list answers it with
   *  the pairing surface, not a retry hint — from a transient failure. */
  onRevealKey?: (id: string) => Promise<RevealKeyResult>;
  onRename: (id: string, name: string) => Promise<boolean>;
  onRotationStart?: (id: string) => Promise<boolean>;
  onRotationCommit?: (id: string, rotationId: string) => Promise<boolean>;
  onRotationAbort?: (id: string, rotationId: string) => Promise<boolean>;
  onCopyRotationSecret?: () => void;
  onDismissRotationSecret?: () => void;
  onModelQueryChange: (value: string) => void;
  onCopyModelId: (modelId: string) => void;
  onTestModel: (model: ExternalModelRow, protocol: GatewayInboundProtocol) => void;
  onRetryModels: () => void;
  sourceLabel: (model: ExternalModelRow) => string;
  protocolLabel: (protocol: GatewayInboundProtocol) => string;
}

export default function ApiKeysWorkspace({
  keys,
  apiBase,
  active = true,
  onPairingStart,
  attributionSince,
  historyTruncated,
  usageMetadata,
  usageState,
  usageAsOf,
  authMatrix,
  keysLoading,
  keysLoadFailed,
  endpoints,
  claudeCodeEnabled,
  surfaces,
  onSurfacesChanged,
  localeTag,
  newName,
  creating,
  newKey,
  copied,
  rotationSecret = null,
  rotationCopied = false,
  filteredModels,
  planModels,
  modelsLoading,
  modelsRefreshing = false,
  modelsLoadFailed,
  modelCount,
  hasModelData,
  modelQuery,
  copiedModelId,
  modelTests,
  canTestModels,
  onNewNameChange,
  onCreate,
  onDismissNewKey,
  onCopyKey,
  onDelete,
  onRevealKey,
  onRename,
  onRotationStart,
  onRotationCommit,
  onRotationAbort,
  onCopyRotationSecret,
  onDismissRotationSecret,
  onModelQueryChange,
  onCopyModelId,
  onTestModel,
  onRetryModels,
  sourceLabel,
  protocolLabel,
}: ApiKeysWorkspaceProps) {
  const t = useT();
  const detail = useApiKeyDetail({ keys, rotationSecret, onDelete, onRename, onRotationStart, onRotationCommit, onRotationAbort });
  const { selected, mutationPending } = detail;

  /** The strip's items. Counts sit in `meta` so the strip reports scale, not just names. */
  const sectionTabs = useMemo(() => [
    { id: "keys", label: t("api.section.keys"), meta: keysLoading ? undefined : String(keys.length) },
    { id: "connect", label: t("api.section.connect") },
    { id: "endpoints", label: t("api.section.endpoints") },
    { id: "plan", label: t("api.section.plan") },
    { id: "dictation", label: t("audio.dictation") },
    { id: "live-voice", label: t("audio.liveVoice") },
    { id: "models", label: t("api.section.models"), meta: String(modelCount) },
    { id: "examples", label: t("api.section.examples") },
  ], [t, keys.length, keysLoading, modelCount]);

  return (
    <div className="apikeys-workspace-shell">
      {/* No side rail. Sections stay in the document and a pinned strip scrolls to
          one, the pattern Usage / Logs / Subagents already use. A rail plus a
          content pane was a second vertical band competing for the same width,
          and at 1280px it cost the content column 252px it could not spare. */}
      {!selected && <SectionTabs scope="api" items={sectionTabs} ariaLabel={t("api.workspace.sections")} mobileReadingLine={108} />}
      <div className="apikeys-workspace-root">
        <section className="apikeys-workspace-main" aria-label={t("api.workspace.details")}>
          {selected ? (
            <ApiKeyDetail
              detail={detail} localeTag={localeTag} rotationSecret={rotationSecret} rotationCopied={rotationCopied}
              onCopyRotationSecret={onCopyRotationSecret} onDismissRotationSecret={onDismissRotationSecret}
              onRotationCommit={onRotationCommit} onRotationAbort={onRotationAbort}
              attributionSince={attributionSince} historyTruncated={historyTruncated} usageMetadata={usageMetadata}
              usageState={usageState} usageAsOf={usageAsOf}
            />
          ) : (
            <div className="awi-overview">
              {/* One column, in reading order: identity (generate a key) →
                  transport (where to point a client) → reference (what the
                  endpoints accept) → inventory (what to call) → examples. Each
                  step is a precondition of the next, and the pinned strip above
                  scrolls to one instead of swapping the page. */}
              <div className="awi-overview-section">
                <div id={sectionAnchorId("api", "keys")} className="awi-section-anchor">
                  <ApiKeysManagePanel
                    keys={keys}
                    keysLoading={keysLoading}
                    keysLoadFailed={keysLoadFailed}
                    newName={newName}
                    creating={creating}
                    newKey={newKey}
                    copied={copied}
                    confirmDelete={null}
                    localeTag={localeTag}
                    showKeyList={false}
                    onNewNameChange={onNewNameChange}
                    onCreate={onCreate}
                    onDismissNewKey={onDismissNewKey}
                    onCopyKey={onCopyKey}
                    onConfirmDelete={() => {}}
                    onCancelDelete={() => {}}
                    onDelete={() => {}}
                  />
                  {/* The rail used to own key navigation. With it gone the list is a
                      table in its own section, which is also where a comparative
                      surface belongs: requests and last-used sort, a rail does not. */}
                  <ApiKeysListPanel
                    keys={keys}
                    keysLoading={keysLoading}
                    keysLoadFailed={keysLoadFailed}
                    attributionSince={attributionSince}
                    usageMetadata={usageMetadata}
                    usageAsOf={usageAsOf}
                    localeTag={localeTag}
                    apiBase={apiBase}
                    active={active}
                    onPairingStart={onPairingStart}
                    busy={mutationPending}
                    onDelete={onDelete}
                    onReveal={onRevealKey}
                    onSelect={detail.selectKey}
                  />
                </div>
                {/* Transport before reference: "where do I point a client" is the
                    question a reader has before "what headers does it accept". */}
                <div id={sectionAnchorId("api", "connect")} className="awi-section-anchor">
                  <ClientConfigPanel apiBase={apiBase} baseUrl={endpoints.baseUrl} hasKeys={keys.length > 0} />
                </div>
                <div id={sectionAnchorId("api", "endpoints")} className="awi-section-anchor">
                  <ApiKeysEndpointsPanel
                    endpoints={endpoints}
                    claudeCodeEnabled={claudeCodeEnabled}
                    authMatrix={authMatrix}
                    surfaces={surfaces}
                    apiBase={apiBase}
                    onSurfacesChanged={onSurfacesChanged}
                  />
                </div>
                {/* Reference, then prediction: which path a request would take through the
                    endpoints above. Asked of the server on demand; it sends nothing upstream. */}
                <div id={sectionAnchorId("api", "plan")} className="awi-section-anchor">
                  <ProtocolPlanPanel key={apiBase} apiBase={apiBase} models={planModels ?? filteredModels} protocolLabel={protocolLabel} />
                </div>
                <div id={sectionAnchorId("api", "dictation")} className="awi-section-anchor">
                  {active && <DictationPanel key={`${apiBase}:${JSON.stringify(endpoints.audio)}`} audio={endpoints.audio} />}
                </div>
                <div id={sectionAnchorId("api", "live-voice")} className="awi-section-anchor">
                  {active && <LiveVoicePanel key={`${apiBase}:${JSON.stringify(endpoints.audio)}`} audio={endpoints.audio} />}
                </div>
                <div id={sectionAnchorId("api", "models")} className="awi-section-anchor">
                <ApiKeysModelsPanel
                  filteredModels={filteredModels}
                  modelsLoading={modelsLoading}
                  modelsRefreshing={modelsRefreshing}
                  modelsLoadFailed={modelsLoadFailed}
                  modelCount={modelCount}
                  hasModelData={hasModelData}
                  modelQuery={modelQuery}
                  copiedModelId={copiedModelId}
                  modelTests={modelTests}
                  claudeCodeEnabled={claudeCodeEnabled}
                  onModelQueryChange={onModelQueryChange}
                  onCopyModelId={onCopyModelId}
                  onTestModel={onTestModel}
                  onRetryModels={onRetryModels}
                  canTestModels={canTestModels}
                  sourceLabel={sourceLabel}
                  protocolLabel={protocolLabel}
                />
                </div>
                <div id={sectionAnchorId("api", "examples")} className="awi-section-anchor">
                  <ApiKeysUsagePanel endpoints={endpoints} claudeCodeEnabled={claudeCodeEnabled} />
                </div>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
