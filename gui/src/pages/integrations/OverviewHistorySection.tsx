import { useState } from "react";
import { DataSurfaceSkeleton } from "../../components/data-surface";
import type { DataSurfaceResource } from "../../data-surface";
import { useT } from "../../i18n/shared";
import { Notice } from "../../ui";
import ConsequenceDialog from "./ConsequenceDialog";
import RestoreDialog from "./RestoreDialog";
import { RollbackHistory } from "./RollbackHistory";
import { describeRefusal } from "./refusal-copy";
import { deleteJournalEntry, isMissingJournalEntry, type IntegrationJournalRow } from "./integration-api";

/** The cross-client rollback journal of the overview, with the restore and delete confirmations it opens. */
export default function OverviewHistorySection({ apiBase, historyResource, history, onRefresh }: {
  apiBase: string;
  historyResource: DataSurfaceResource<IntegrationJournalRow[]>;
  history: IntegrationJournalRow[];
  onRefresh: () => void;
}) {
  const t = useT();
  const [restoring, setRestoring] = useState<IntegrationJournalRow | null>(null);
  /* The row awaiting delete confirmation. */
  const [deleting, setDeleting] = useState<IntegrationJournalRow | null>(null);

  return (
    <>
      <h3>{t("integrations.rollback.title")}</h3>
      {/*
        The newest operation stays visible and the rest collapse. This page
        already carries a summary, an API row and the file-client cards, so fifty
        bordered rows below them buried the one control a user wants after a
        mistake. The older rows are kept rather than dropped: this is the only
        place showing one chronology ACROSS clients, since each client tab reads
        its own filtered journal.

        Cold, failed and empty also used to look identical here, because
        `data ?? []` collapses all three.
      */}
      {historyResource.state.showSkeleton ? (
        <DataSurfaceSkeleton label={t("integrations.rollback.title")} rows={2} />
      ) : historyResource.state.kind === "failed-cold" ? (
        <Notice tone="err">
          {t("integrations.rollback.failed")}{" "}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void historyResource.refresh()}>
            {t("common.retry")}
          </button>
        </Notice>
      ) : history.length === 0 ? (
        <div className="integration-empty">
          <p>{t("integrations.rollback.empty")}</p>
          <p className="page-sub">{t("integrations.rollback.emptyBody")}</p>
        </div>
      ) : (
        <RollbackHistory rows={history} showClient onRestore={setRestoring} onDelete={setDeleting} />
      )}

      {restoring && (
        <RestoreDialog
          apiBase={apiBase}
          row={restoring}
          onClose={() => setRestoring(null)}
          onRestored={onRefresh}
          onReconcile={onRefresh}
        />
      )}
      {deleting && (
        <ConsequenceDialog
          copy={{
            titleKey: "integrations.dialog.deleteEntry.title",
            changesKey: "integrations.dialog.deleteEntry.changes",
            breakageKey: "integrations.dialog.deleteEntry.breakage",
            undoKey: "integrations.dialog.deleteEntry.undo",
            confirmKey: "integrations.dialog.deleteEntry.confirm",
            vars: { path: deleting.configPath },
          }}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            try {
              await deleteJournalEntry(apiBase, deleting.opId, undefined, deleting.clientId === "aside" ? deleting.profileId : undefined);
            } catch (error) {
              // Another tab may have completed the same idempotent user action.
              // Close the stale dialog and refresh instead of offering a retry
              // that can only repeat the same 404.
              if (isMissingJournalEntry(error)) {
                setDeleting(null);
                await historyResource.refresh();
                return;
              }
              /*
               * Rethrown as a localized message because ConsequenceDialog renders
               * `error.message` verbatim. The 409 and 404 here carry a `code` and
               * no `reason`, so without this the server English reaches every
               * locale. The dialog stays open and re-enables its confirm button,
               * which makes the same press the retry.
               */
              throw new Error(describeRefusal(t, error), { cause: error });
            }
            setDeleting(null);
            await historyResource.refresh();
          }}
        />
      )}
    </>
  );
}
