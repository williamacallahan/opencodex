import { useCallback, useState } from "react";
import { useDataSurface } from "../../data-surface";
import { useT, type TKey } from "../../i18n/shared";
import { Notice, Switch } from "../../ui";
import ClientMark from "../../components/ClientMark";
import { markFor } from "../../components/integration-marks";
import IntegrationStateBadge from "./IntegrationStateBadge";
import ConsequenceDialog, { type ConsequenceCopy } from "./ConsequenceDialog";
import FileIntegrationHistory from "./FileIntegrationHistory";
import { useIntegrationMutationPreview } from "./useIntegrationMutationPreview";
import RaycastPlanNotice from "./RaycastPlanNotice";
import DroidReasoningDefaultsPanel from "./DroidReasoningDefaultsPanel";
import { describeRefusal } from "./refusal-copy";
import {
  loadIntegrationJournal,
  loadIntegrationState,
  canDisableKiloWithCandidateIssue,
  toggleIntegration,
  bindingFor,
  IntegrationApiError,
  type FileIntegrationClientId,
  type IntegrationJournalRow,
  type IntegrationStatus,
  type IntegrationMutationPlan,
} from "./integration-api";

export type { FileIntegrationClientId };

/*
 * Copy for the overwrite dialog, selected on WHICH conflict it is.
 *
 * Same operation, materially different thing being lost: `unowned-key` means a
 * block we did not write is in the way, `foreign-edit` means the user's own
 * change inside our block is what gets discarded. One sentence covering both
 * would have to be vague about the only part that matters.
 */
function overwriteCopy(reason: string | undefined, path: string): ConsequenceCopy {
  return {
    titleKey: "integrations.dialog.overwrite.title",
    changesKey: reason === "foreign-edit"
      ? "integrations.dialog.overwrite.changesForeign"
      : "integrations.dialog.overwrite.changesUnowned",
    breakageKey: "integrations.dialog.overwrite.breakage",
    undoKey: "integrations.dialog.overwrite.undo",
    confirmKey: "integrations.dialog.overwrite.confirm",
    vars: { path },
  };
}

const APPLY_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.apply.title",
  changesKey: "integrations.dialog.apply.changes",
  breakageKey: "integrations.dialog.apply.breakage",
  undoKey: "integrations.dialog.apply.undo",
  confirmKey: "integrations.dialog.apply.confirm",
};

const DISABLE_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.disable.title",
  changesKey: "integrations.dialog.disable.changes",
  breakageKey: "integrations.dialog.disable.breakage",
  undoKey: "integrations.dialog.disable.undo",
  confirmKey: "integrations.dialog.disable.confirm",
};

const SEMANTICS_KEY: Record<FileIntegrationClientId, TKey> = {
  opencode: "integrations.semantics.opencode",
  pi: "integrations.semantics.pi",
  "gentle-shell": "integrations.semantics.gentleShell",
  omp: "integrations.semantics.omp",
  hermes: "integrations.semantics.hermes",
  openclaw: "integrations.semantics.openclaw",
  kimi: "integrations.semantics.kimi",
  gajae: "integrations.semantics.gajae",
  dsh: "integrations.semantics.dsh",
  mcode: "integrations.semantics.mcode",
  zcode: "integrations.semantics.zcode",
  commandcode: "integrations.semantics.commandcode",
  prime: "integrations.semantics.prime",
  aside: "integrations.semantics.aside",
  raycast: "integrations.semantics.raycast",
  omo: "integrations.semantics.omo",
  cline: "integrations.semantics.cline",
  kilo: "integrations.semantics.kilo",
  droid: "integrations.semantics.droid",
  qoder: "integrations.semantics.qoder",
  "qoder-cn": "integrations.semantics.qoderCn",
  "workbuddy": "integrations.semantics.workbuddy",
  "workbuddy-ai": "integrations.semantics.workbuddyAi",
  t3code: "integrations.semantics.t3code",
};

const TAB_LABEL_KEY: Record<FileIntegrationClientId, TKey> = {
  opencode: "integrations.tab.opencode",
  pi: "integrations.tab.pi",
  "gentle-shell": "integrations.tab.gentleShell",
  omp: "integrations.tab.omp",
  hermes: "integrations.tab.hermes",
  openclaw: "integrations.tab.openclaw",
  kimi: "integrations.tab.kimi",
  gajae: "integrations.tab.gajae",
  dsh: "integrations.tab.dsh",
  mcode: "integrations.tab.mcode",
  zcode: "integrations.tab.zcode",
  commandcode: "integrations.tab.commandcode",
  prime: "integrations.tab.prime",
  aside: "integrations.tab.aside",
  raycast: "integrations.tab.raycast",
  omo: "integrations.tab.omo",
  cline: "integrations.tab.cline",
  kilo: "integrations.tab.kilo",
  droid: "integrations.tab.droid",
  qoder: "integrations.tab.qoder",
  "qoder-cn": "integrations.tab.qoderCn",
  "workbuddy": "integrations.tab.workbuddy",
  "workbuddy-ai": "integrations.tab.workbuddyAi",
  t3code: "integrations.tab.t3code",
};

type FileIntegrationPageProps = {
  apiBase: string;
  client: FileIntegrationClientId;
  active?: boolean;
  profileId?: number;
  profileLabel?: string;
  /** A named Hermes profile (#7674); omitted for the default profile. */
  hermesProfile?: string;
  /** Called whenever this page re-reads its state, so a surrounding list can follow. */
  onRefresh?: () => void;
};

export default function FileIntegrationPage(props: FileIntegrationPageProps) {
  return <FileIntegrationControls key={JSON.stringify([props.apiBase, props.client, props.profileId, props.hermesProfile])} {...props} />;
}

function FileIntegrationControls({
  apiBase,
  client,
  active = true,
  profileId,
  profileLabel,
  hermesProfile,
  onRefresh,
}: FileIntegrationPageProps) {
  const t = useT();
  const scopeKey = profileId !== undefined ? `${client}:${profileId}`
    : hermesProfile !== undefined ? `${client}/${hermesProfile}` : client;
  const [pending, setPending] = useState(false);
  const [droidReasoningDraft, setDroidReasoningDraft] = useState<{
    scopeKey: string;
    values: Record<string, string>;
  } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const fetchState = useCallback(
    (signal: AbortSignal) => loadIntegrationState(apiBase, client, signal, profileId, hermesProfile),
    [apiBase, client, profileId, hermesProfile],
  );
  const fetchHistory = useCallback(
    async (signal: AbortSignal) => (await loadIntegrationJournal(apiBase, client, signal, profileId, hermesProfile)).operations,
    [apiBase, client, profileId, hermesProfile],
  );

  const stateResource = useDataSurface<IntegrationStatus>(
    `integration-state:${apiBase}:${scopeKey}`,
    [apiBase, client, profileId, hermesProfile],
    fetchState,
    {
      isEmpty: () => false,
      enabled: active,
      sessionCacheKey: `ocx.integrations.state.v1:${apiBase}:${scopeKey}`,
    },
  );
  const historyResource = useDataSurface<IntegrationJournalRow[]>(
    `integration-journal:${apiBase}:${scopeKey}`,
    [apiBase, client, profileId, hermesProfile],
    fetchHistory,
    {
      isEmpty: rows => rows.length === 0,
      enabled: active,
      sessionCacheKey: `ocx.integrations.client-journal.v1:${apiBase}:${scopeKey}`,
    },
  );

  const candidate = stateResource.state.data ?? null;
  const status = candidate && (profileId === undefined
    || (candidate.profileId === profileId && typeof candidate.enabled === "boolean"))
    && candidate.hermesProfile === hermesProfile ? candidate : null;

  const refresh = () => {
    void stateResource.refresh();
    void historyResource.refresh();
    onRefresh?.();
  };

  const resetDroidDraft = () => {
    setDroidReasoningDraft(null);
    refresh();
  };

  const { plannedMutation, setPlannedMutation, requestMutation, recoverPlannedMutation, closePlannedMutation } = useIntegrationMutationPreview({
    apiBase, client, profileId, hermesProfile, t,
    blocked: !status || pending,
    droidDraftValues: droidReasoningDraft?.scopeKey === scopeKey ? droidReasoningDraft.values : undefined,
    refresh,
  });

  const mutate = async (plan: IntegrationMutationPlan) => {
    if (!status || pending) return;
    setPending(true);
    setFailure(null);
    try {
      await toggleIntegration(apiBase, client, {
        enabled: plan.operation !== "disable",
        overwriteConflict: plan.operation === "overwrite",
        profileId,
        hermesProfile,
        binding: bindingFor(plan),
        ...(plan.operation !== "disable" && plannedMutation?.droidReasoningDefaults !== undefined
          ? { droidReasoningDefaults: plannedMutation.droidReasoningDefaults }
          : {}),
      });
      setPlannedMutation(null);
      if (client === "droid") setDroidReasoningDraft(null);
    } catch (error) {
      refresh();
      if (error instanceof IntegrationApiError && error.stalePlan) throw error;
      throw new Error(describeRefusal(t, error), { cause: error });
    } finally {
      setPending(false);
      refresh();
    }
  };

  /*
   * The one way past a conflict. Separate from `mutate` because it must not be
   * reachable from the switch: the switch is locked in this state precisely
   * because we cannot know what the user wants kept, and the whole point of the
   * escape hatch is that they say so.
   *
   * Errors are NOT swallowed here -- they propagate so ConsequenceDialog can
   * render them inside the dialog, where the user still has the cancel button.
   */
  /*
   * The switch means exactly what its label says.
   *
   * `stale` also means our block is in the file, so the switch reads applied —
   * but it once sent `enabled: true` for that state, which asked the server to
   * REFRESH while the control was labelled Disable. Turning a switch off has
   * to remove the block; updating a stale block is a separate action with its
   * own button below.
   */
  const toggle = () => void requestMutation(enabled ? "disable" : "apply");

  if (!status) {
    return (
      <section className="integration-client-page">
        {stateResource.state.showError
          ? (
            <Notice tone="err">{t("integrations.error.load")}
              <button type="button" className="btn btn-ghost btn-sm" onClick={refresh} disabled={stateResource.state.refreshing}>{t("common.retry")}</button>
            </Notice>
          )
          : <p className="page-sub">{t("common.loading")}</p>}
      </section>
    );
  }

  const removableKiloIssue = canDisableKiloWithCandidateIssue(status);
  const applied = status.state === "current" || status.state === "stale" || removableKiloIssue;
  const enabled = profileId !== undefined ? status.enabled === true : applied;
  const profileUnavailable = profileId !== undefined && (stateResource.state.showError || stateResource.state.refreshing);
  // A profile may stop future sync even when its file cannot be changed; the
  // writer still refuses unsafe deletion and reports the actual state separately.
  const locked = (!status.installed || ((status.state === "conflict" || status.state === "unsafe") && !removableKiloIssue))
    && !(profileId !== undefined && enabled);

  return (
    <section className="integration-client-page">
      <div className="integration-client-head">
        <ClientMark src={markFor(client)} label={t(TAB_LABEL_KEY[client])} size={24} />
        <h3>{profileLabel ?? t(TAB_LABEL_KEY[client])}</h3>
        <IntegrationStateBadge
          state={status.state}
          installed={status.installed}
          id={`integration-state-${client}${profileId === undefined ? "" : `-${profileId}`}${hermesProfile === undefined ? "" : `-${hermesProfile}`}`}
        />
        <Switch
          on={enabled}
          onClick={toggle}
          disabled={locked || pending || profileUnavailable}
          label={enabled ? t("integrations.action.disable") : t("integrations.action.apply")}
        />
      </div>

      {profileId !== undefined && stateResource.state.showError && (
        <Notice tone="err">{t("integrations.aside.loadError")}
          <button type="button" className="btn btn-ghost btn-sm" onClick={refresh} disabled={pending || stateResource.state.refreshing}>{t("common.retry")}</button>
        </Notice>
      )}
      {/*
        Updating a stale block is its own action. Folding it into the switch
        made "off" mean "refresh", which is the opposite of what the control
        said it would do.
      */}
      {status.state === "stale" && enabled && (
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => void requestMutation("apply")}
          disabled={pending}
        >
          {t("integrations.action.refresh")}
        </button>
      )}

      {client === "droid" && status.droidReasoning && (
        <DroidReasoningDefaultsPanel
          reasoning={status.droidReasoning}
          defaults={droidReasoningDraft?.scopeKey === scopeKey
            ? droidReasoningDraft.values
            : status.droidReasoning.defaults}
          disabled={pending || plannedMutation !== null}
          onChange={values => setDroidReasoningDraft({ scopeKey, values })}
          onReview={() => void requestMutation("apply")}
        />
      )}

      {/*
        Conflict used to be a dead end: the switch locks, the page explains why,
        and the only way forward was to open the file and edit it by hand -- which
        is the thing a user came to a dashboard to avoid. The switch stays locked
        and this is the way past an overwriteable conflict, behind a dialog
        that names the file and says what is lost.
      */}
      {status.installed && status.state === "conflict" && status.reason !== "candidate-conflict" && (
        <button
          type="button"
          className="btn btn-danger"
          onClick={() => void requestMutation("overwrite")}
          disabled={pending}
        >
          {t("integrations.action.overwrite")}
        </button>
      )}

      <p className="page-sub">{t(SEMANTICS_KEY[client])}</p>
      <p className="integration-path">{status.configPath}</p>
      {status.reason === "candidate-conflict" && status.conflictPaths?.map(path => (
        <Notice key={path} tone="err">{t("integrations.status.candidateConflict", { path })}</Notice>
      ))}
      {/* Only the raycast envelope carries this; the guard is the field, not the id. */}
      {status.raycast && <RaycastPlanNotice install={status.raycast} />}
      {/*
        A file the client no longer opens. The badge above stays truthful about
        the file -- our block really is where we put it -- so this is the only
        place that can say the client has stopped reading it.
      */}
      {status.supersededBy && (
        <Notice tone="err">
          {status.supersededReason === "missing-store" && status.missingStoreDocument !== undefined
            ? t("integrations.status.missingStore", { path: status.supersededBy, document: status.missingStoreDocument })
            : t("integrations.status.supersededStore", { path: status.supersededBy })}
        </Notice>
      )}

      {status.appliedAt && (
        <p className="integration-meta">
          {t("integrations.status.appliedAt")}: {new Date(status.appliedAt).toLocaleString()}
        </p>
      )}
      {status.retentionDegraded && (
        <Notice tone="err">{t("integrations.retention.degraded")}</Notice>
      )}
      {failure && <Notice tone="err">{failure}</Notice>}

      <FileIntegrationHistory
        apiBase={apiBase}
        profileId={profileId}
        hermesProfile={hermesProfile}
        resource={historyResource}
        onRestored={() => { if (client === "droid") resetDroidDraft(); else refresh(); }}
        onReconcile={refresh}
      />
      {plannedMutation && (
        <ConsequenceDialog
          copy={plannedMutation.operation === "overwrite"
            ? overwriteCopy(status.reason, status.configPath)
            : plannedMutation.operation === "disable" ? DISABLE_COPY : APPLY_COPY}
          plan={plannedMutation.plan}
          planLoading={plannedMutation.loading}
          planFailure={plannedMutation.failure}
          previewRecovery={plannedMutation.recovery}
          onPreviewRecovery={recoverPlannedMutation}
          missingStorePath={status.supersededReason === "missing-store" ? status.supersededBy : undefined}
          onClose={closePlannedMutation}
          onConfirm={async plan => { if (plan) await mutate(plan); }}
        />
      )}
    </section>
  );
}
