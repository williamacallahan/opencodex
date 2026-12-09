import { navigateHash } from "../../hash-routing";
import { useT } from "../../i18n/shared";
import { Notice, Switch } from "../../ui";
import ClientMark from "../../components/ClientMark";
import { describeRefusal } from "./refusal-copy";
import { canDisableKiloWithCandidateIssue } from "./integration-api";
import { NativeApiError } from "./native-api";
import { useHelpToggle } from "../../components/v2-connect/help-toggle";
import { markFor } from "../../components/integration-marks";
import IntegrationStateBadge from "./IntegrationStateBadge";
import ConsequenceDialog, { type ConsequenceCopy } from "./ConsequenceDialog";
import OverviewHistorySection from "./OverviewHistorySection";
import type { ApiKeysOverviewRow, OverviewRow } from "./overview-clients";
import { labeledPlansFor, useBulkDisable } from "./useBulkDisable";
import { useIntegrationsOverviewData } from "./useIntegrationsOverviewData";
import { useOverviewCardActions } from "./useOverviewCardActions";

const GROK_DISABLE_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.grok.title",
  changesKey: "integrations.dialog.grok.changes",
  breakageKey: "integrations.dialog.grok.breakage",
  undoKey: "integrations.dialog.grok.undo",
  confirmKey: "integrations.dialog.grok.confirm",
};

const CODEX_DISABLE_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.codex.title",
  changesKey: "integrations.dialog.codex.changes",
  breakageKey: "integrations.dialog.codex.breakage",
  undoKey: "integrations.dialog.codex.undo",
  sideEffectKey: "integrations.dialog.codex.sideEffect",
  confirmKey: "integrations.dialog.codex.confirm",
};

const DESKTOP_DISABLE_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.desktop.title",
  changesKey: "integrations.dialog.desktop.changes",
  breakageKey: "integrations.dialog.desktop.breakage",
  undoKey: "integrations.dialog.desktop.undo",
  sideEffectKey: "integrations.dialog.desktop.restart",
  confirmKey: "integrations.dialog.desktop.confirm",
};

const FILE_APPLY_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.apply.title",
  changesKey: "integrations.dialog.apply.changes",
  breakageKey: "integrations.dialog.apply.breakage",
  undoKey: "integrations.dialog.apply.undo",
  confirmKey: "integrations.dialog.apply.confirm",
};

const FILE_DISABLE_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.disable.title",
  changesKey: "integrations.dialog.disable.changes",
  breakageKey: "integrations.dialog.disable.breakage",
  undoKey: "integrations.dialog.disable.undo",
  confirmKey: "integrations.dialog.disable.confirm",
};

const BULK_DISABLE_COPY: ConsequenceCopy = {
  titleKey: "integrations.bulk.title",
  changesKey: "integrations.bulk.body",
  breakageKey: "integrations.bulk.breakage",
  undoKey: "integrations.bulk.undo",
  confirmKey: "integrations.bulk.confirm",
};

/**
 * One card, whether or not its client has a switch.
 *
 * The whole card navigates, but it is NOT a button or an anchor: it already
 * holds two controls, and nesting them inside one is invalid and takes the
 * switch off the keyboard. Instead the title is the real control and a
 * pseudo-element stretches it over the card, with the two action controls
 * lifted above it in the stacking order. That gives one tab stop named after
 * the client, leaves the switch and the settings button clickable on their
 * own, and needs no `stopPropagation` guessing about which control the user
 * meant. The badge is deliberately NOT lifted — it is not interactive, and
 * lifting it would carve a dead zone into the middle of a clickable card.
 */
function OverviewCard({
  row,
  pending,
  result,
  onOpen,
  onToggle,
  onOverwrite,
  onChooseProfile,
}: {
  row: OverviewRow;
  pending: boolean;
  result: { tone: "ok" | "err"; text: string } | null;
  onOpen: () => void;
  onToggle: (() => void) | null;
  /** Present only for a conflicted file client; null everywhere else. */
  onOverwrite: (() => void) | null;
  /** Aside only: one plan names one profile, so the aggregate card cannot replace. */
  onChooseProfile: (() => void) | null;
}) {
  const t = useT();
  const detail = row.detail ?? (row.detailKey ? t(row.detailKey, row.detailVars ?? undefined) : null);
  const toggleBlocked = row.toggleBlocked !== null
    && (row.applied || row.toggleBlocked.reason === "orphaned_marker");
  const blockedText = toggleBlocked && row.toggleBlocked && (row.toggle === "claude" || row.toggle === "grok" || row.toggle === "codex")
    ? describeRefusal(t, new NativeApiError(409, {
        error: "native integration change refused",
        code: "native_integration_refused",
        clientId: row.toggle,
        reason: row.toggleBlocked.reason,
        message: row.toggleBlocked.message,
      }), undefined, row.togglePath ?? undefined)
    : null;
  const toggleOn = row.toggleOn ?? row.applied;
  const removableKiloIssue = row.status !== null && canDisableKiloWithCandidateIssue(row.status);
  // One of three readings a glance needs: connected, not yet, needs attention.
  const tone = !row.installed && row.state !== "unknown" ? "idle"
    : row.state === "current" ? "on"
    : row.state === "stale" || row.state === "conflict" || row.state === "unsafe" ? "attention"
      : row.state === "absent" ? "off" : "idle";
  return (
    <li className="integration-card" data-client={row.id} data-tone={tone}>
      <div className="integration-card-head">
        {/*
          Before the title, not inside it: the title IS the card's one control
          and its accessible name, so a mark inside the button would be read as
          part of the client name. The mark is decorative and aria-hidden.
        */}
        <ClientMark src={markFor(row.id)} label={t(row.labelKey)} size={20} />
        <h4>
          <button type="button" className="integration-card-link" onClick={onOpen}>
            {t(row.labelKey)}
          </button>
        </h4>
        <IntegrationStateBadge state={row.state} installed={row.installed} />
      </div>
      {/*
        File clients show a config path in code type, because that is a string
        the user copies. The rest show a translated sentence, which must not
        pretend to be a path.
      */}
      {detail && (
        <p className={row.detail ? "integration-path" : "integration-meta"}>{detail}</p>
      )}
      {row.status?.reason === "candidate-conflict" && row.status.conflictPaths?.map(path => (
        <Notice key={path} tone="err">{t("integrations.status.candidateConflict", { path })}</Notice>
      ))}
      {result?.tone === "err" && <Notice tone="err">{result.text}</Notice>}
      {result?.tone === "ok" && <Notice tone="ok">{result.text}</Notice>}
      <div className="integration-card-actions">
        {row.toggle && onToggle && (
          <div className="integration-toggle-control">
            <Switch
              on={toggleOn}
              onClick={onToggle}
              // Unknown is an unsettled native read; conflict/unsafe and an
              // advisory refusal must all be resolved before mutation.
              disabled={row.state === "unknown"
                || !row.installed
                || ((row.state === "conflict" || row.state === "unsafe") && !removableKiloIssue)
                || toggleBlocked
                || pending}
              label={toggleOn
                ? t("integrations.action.disable")
                : t("integrations.action.apply")}
            />
            {blockedText && <p className="integration-toggle-blocked">{blockedText}</p>}
          </div>
        )}
        <button type="button" className="btn btn-ghost" onClick={onOpen} tabIndex={-1}>
          {t("integrations.action.settings")}
        </button>
        {/*
          Only in conflict, and only for a file client. The switch beside it stays
          disabled -- this is not a second way to toggle, it is the way past a
          conflict the server permits replacing.
        */}
        {onOverwrite && (
          <button type="button" className="btn btn-danger" onClick={onOverwrite} disabled={pending}>
            {t("integrations.action.overwrite")}
          </button>
        )}
        {/*
          Aside has no aggregate writer: a fingerprint describes one profile's
          file, and the server refuses an unprofiled plan for exactly that
          reason. The card therefore sends the user to the per-profile surface
          instead of opening a dialog that could never load a plan.
        */}
        {onChooseProfile && (
          <button type="button" className="btn btn-ghost" onClick={onChooseProfile} disabled={pending}>
            {t("integrations.action.chooseProfile")}
          </button>
        )}
      </div>
    </li>
  );
}

/*
 * Apps that are not on this machine have nothing to switch on, so they fold away under
 * one disclosure instead of filling the page with "Not installed" cards. An unread
 * source (`unknown`) stays in the main grid: it may well be installed.
 */
function elsewhere(row: OverviewRow): boolean {
  return row.state !== "unknown"
    && (row.state === "not-installed" || !row.installed)
    && !(row.toggleOn ?? row.applied);
}

export default function IntegrationsOverview({
  apiBase,
  active = true,
}: {
  apiBase: string;
  active?: boolean;
}) {
  const t = useT();
  const help = useHelpToggle(t("integrations.catalog.title"));
  const {
    statesResource, historyResource, history, appliedClients, installedFileClients, clientsSettled,
    keysRow, rows, counts, lastChange, refresh, refreshNativeDetails,
  } = useIntegrationsOverviewData(apiBase, active);
  const { bulkPending, bulkResult, bulkPlans, requestDisableAll, recoverBulkPlans, closeBulkPlans, disableAll } = useBulkDisable({
    apiBase, t, appliedClients, rows, refresh,
  });
  const { cardPending, cardResults, pendingToggle, setPendingToggle, plannedCard, setPlannedCard, toggleCard, requestFilePlan, recoverPlannedCard, closePlannedCard, requestToggle } = useOverviewCardActions({
    apiBase, t, refresh, refreshNativeDetails,
  });

  /*
   * Replace a conflicted block, after the dialog. File clients only: the native
   * surfaces have their own ownership model and no writer path that takes this
   * flag, which is why `row.status` gates the button that opens the dialog.
   *
   * Errors propagate so the dialog can show them while the user still has cancel.
   */
  const presentRows = rows.filter(row => !elsewhere(row));
  const elsewhereRows = rows.filter(elsewhere);
  const renderCard = (row: OverviewRow) => (
    <OverviewCard
      key={row.id}
      row={row}
      pending={cardPending !== null}
      result={cardResults[row.id] ?? null}
      onOpen={() => navigateHash(row.hash)}
      onToggle={row.toggle ? () => requestToggle(row, !(row.toggleOn ?? row.applied)) : null}
      onOverwrite={row.status !== null && row.status.clientId !== "aside" && row.status.state === "conflict" && row.status.reason !== "candidate-conflict" && row.installed
        ? () => void requestFilePlan(row, "overwrite")
        : null}
      onChooseProfile={row.status?.clientId === "aside" && row.status.state === "conflict" && row.status.reason !== "candidate-conflict" && row.installed
        ? () => navigateHash(row.hash)
        : null}
    />
  );

  return (
    <section className="integrations-overview">
      <div className="integration-summary">
        <div className="integration-summary-cell">
          <span className="integration-summary-label">{t("integrations.summary.detected")}</span>
          <strong>{counts.detected}</strong>
        </div>
        <div className="integration-summary-cell" data-tone={counts.applied > 0 ? "ok" : undefined}>
          <span className="integration-summary-label">{t("integrations.summary.applied")}</span>
          <strong>{counts.applied}</strong>
        </div>
        <div className="integration-summary-cell" data-tone={counts.stale > 0 ? "warn" : undefined}>
          <span className="integration-summary-label">{t("integrations.summary.stale")}</span>
          <strong>{counts.stale}</strong>
        </div>
        {/*
          Only shown when something could not be read. A permanent cell reading
          zero is noise; a cell that appears is a signal — and without it, six
          applied out of eleven and six out of nine look identical.
        */}
        {counts.unknown > 0 && (
          <div className="integration-summary-cell">
            <span className="integration-summary-label">{t("integrations.state.unknown")}</span>
            <strong>{counts.unknown}</strong>
          </div>
        )}
        <div className="integration-summary-cell">
          <span className="integration-summary-label">{t("integrations.summary.lastChange")}</span>
          <strong className="integration-summary-when">{lastChange ? new Date(lastChange).toLocaleString() : t("integrations.status.unknown")}</strong>
        </div>
      </div>

      {/*
        Below the aggregate, above the client catalog. The summary is the
        page-level total; this is one credential surface with one action.
        Putting it above the summary would promote one surface over the
        aggregate, and merging it into the strip would make "Manage keys" read
        as a bulk control beside "Disable all".
      */}
      {/*
        The outline used to go h2 (page) straight to h4 (card), so every card
        title was an orphan level and the rollback section sat at the same depth
        as the things it is not part of. This h3 owns the catalog; rollback
        below is its sibling.
      */}
      <div className="connect-catalog-head">
        <h3>{t("integrations.catalog.title")}</h3>
        {help.button}
        <button
          type="button"
          className="btn btn-ghost btn-sm connect-disable-all"
          onClick={() => void requestDisableAll()}
          disabled={bulkPending || Boolean(bulkPlans) || appliedClients.length === 0}
        >
          {t("integrations.summary.disableAll")}
        </button>
      </div>
      {help.panel(<p>{t("integrations.onboarding")}</p>, "connect-help-panel")}
      <ApiKeysRow row={keysRow} />

      {statesResource.state.kind === "failed-cold" && (
        <Notice tone="err">{t("integrations.error.load")}</Notice>
      )}
      {/*
        A refresh that failed while older values are still on screen is a
        different sentence: the numbers below are real but may be behind.
      */}
      {statesResource.state.kind === "failed-with-stale" && (
        <Notice tone="err">{t("integrations.error.stale")}</Notice>
      )}
      {bulkResult && <Notice tone={bulkResult.tone}>{bulkResult.text}</Notice>}

      {/*
        The grid used to disappear entirely when no FILE client was installed,
        which now means hiding Codex, API keys, Claude and Grok because the
        user has not installed OpenCode. The "nothing detected" panel is about
        the file clients specifically, so it sits BELOW the grid and says so
        instead of replacing everything.
      */}
      {rows.length === 0 ? (
        statesResource.state.kind === "failed-cold" ? null : (
          <p className="page-sub">{t("common.loading")}</p>
        )
      ) : (
        <>
          {presentRows.length > 0 && <ul className="integration-cards">{presentRows.map(renderCard)}</ul>}
          {elsewhereRows.length > 0 && (
            <details className="connect-elsewhere">
              <summary>
                <span className="connect-elsewhere-title">{t("connectV2.elsewhereTitle", { count: String(elsewhereRows.length) })}</span>
                <span className="connect-elsewhere-hint">{t("connectV2.elsewhereHint")}</span>
              </summary>
              <ul className="integration-cards integration-cards--elsewhere">{elsewhereRows.map(renderCard)}</ul>
            </details>
          )}
        </>
      )}
      {clientsSettled && installedFileClients.length === 0 && (
        <div className="integration-empty">
          <h4>{t("integrations.empty.title")}</h4>
          <p>{t("integrations.empty.body")}</p>
        </div>
      )}

      <OverviewHistorySection apiBase={apiBase} historyResource={historyResource} history={history} onRefresh={refresh} />
      {pendingToggle && (
        <ConsequenceDialog
          copy={{
            ...(pendingToggle.toggle === "claude-desktop"
              ? DESKTOP_DISABLE_COPY
              : pendingToggle.id === "codex"
                ? CODEX_DISABLE_COPY
                : GROK_DISABLE_COPY),
            vars: { path: pendingToggle.togglePath ?? "" },
          }}
          onClose={() => setPendingToggle(null)}
          onConfirm={async () => {
            await toggleCard(pendingToggle, false);
            setPendingToggle(null);
          }}
        />
      )}
      {plannedCard && plannedCard.row.status && (
        <ConsequenceDialog
          copy={plannedCard.operation === "overwrite" ? {
            titleKey: "integrations.dialog.overwrite.title",
            changesKey: plannedCard.row.status.reason === "foreign-edit"
              ? "integrations.dialog.overwrite.changesForeign"
              : "integrations.dialog.overwrite.changesUnowned",
            breakageKey: "integrations.dialog.overwrite.breakage",
            undoKey: "integrations.dialog.overwrite.undo",
            confirmKey: "integrations.dialog.overwrite.confirm",
            vars: { path: plannedCard.row.status.configPath },
          } : plannedCard.operation === "disable" ? FILE_DISABLE_COPY : FILE_APPLY_COPY}
          plan={plannedCard.plan}
          planLoading={plannedCard.loading}
          planFailure={plannedCard.failure}
          previewRecovery={plannedCard.recovery}
          onPreviewRecovery={recoverPlannedCard}
          onClose={closePlannedCard}
          onConfirm={async plan => {
            if (!plan) return;
            await toggleCard(plannedCard.row, plan.operation !== "disable", plan);
            setPlannedCard(null);
          }}
        />
      )}
      {bulkPlans && (
        <ConsequenceDialog
          copy={BULK_DISABLE_COPY}
          plans={labeledPlansFor(bulkPlans.actions)}
          hasUnboundAction={bulkPlans.actions.some(item => item.plan === null)}
          planStale={bulkPlans.stale}
          planLoading={bulkPlans.loading}
          planFailure={bulkPlans.failure}
          previewRecovery={bulkPlans.recovery}
          onPreviewRecovery={recoverBulkPlans}
          onClose={closeBulkPlans}
          onConfirm={async () => { await disableAll(bulkPlans); }}
        />
      )}
    </section>
  );
}
/**
 * Credentials are one explicit action, not a clickable client card.
 *
 * No `IntegrationStateBadge`: it renders `current` as "Applied" and `absent` as
 * "Not applied" in all six locales, which is the one thing a credential row
 * must not claim — issuing a key does not apply an integration. The detail line
 * IS the state, and `data-key-state` is what keeps the four states testable and
 * stylable without borrowing client vocabulary.
 *
 * The card overlay is also deliberately absent. It exists because a card holds
 * a switch as well as a title; this row has no nested-control problem to solve,
 * so one plain button is the whole keyboard path.
 */
function ApiKeysRow({ row }: { row: ApiKeysOverviewRow }) {
  const t = useT();
  const detail = row.detailKey ? t(row.detailKey, row.detailVars ?? undefined) : null;
  return (
    <div className="integration-api-keys-row" data-client="keys" data-key-state={row.state}>
      <div className="integration-api-keys-copy">
        <h4>{t(row.labelKey)}</h4>
        {detail && <p className="integration-meta">{detail}</p>}
      </div>
      <button type="button" className="btn btn-ghost" onClick={() => navigateHash(row.hash)}>
        {t("integrations.action.manageKeys")}
      </button>
    </div>
  );
}
