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

/** One client's rollback journal: the rows, plus the restore and delete confirmations they open. */
export default function FileIntegrationHistory({ apiBase, profileId, hermesProfile, resource, onRestored, onReconcile }: {
  apiBase: string;
  profileId?: number;
  hermesProfile?: string;
  resource: DataSurfaceResource<IntegrationJournalRow[]>;
  onRestored: () => void;
  onReconcile: () => void;
}) {
  const t = useT();
  const [restoring, setRestoring] = useState<IntegrationJournalRow | null>(null);
  /* The row awaiting delete confirmation. */
  const [deleting, setDeleting] = useState<IntegrationJournalRow | null>(null);
  const history = resource.state.data ?? [];

  return (
    <>
      <h4>{t("integrations.rollback.title")}</h4>
      {/*
        Cold, failed and empty used to render identically, because `data ?? []`
        collapses all three into an empty array and the empty state followed. A
        user whose journal request failed was told they had no history.
      */}
      {resource.state.showSkeleton ? (
        <DataSurfaceSkeleton label={t("integrations.rollback.title")} rows={2} />
      ) : resource.state.kind === "failed-cold" ? (
        <Notice tone="err">
          {t("integrations.rollback.failed")}{" "}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void resource.refresh()}>
            {t("common.retry")}
          </button>
        </Notice>
      ) : history.length === 0 ? (
        <p className="page-sub">{t("integrations.rollback.empty")}</p>
      ) : (
        <RollbackHistory rows={history} onRestore={setRestoring} onDelete={setDeleting} />
      )}

      {restoring && (
        <RestoreDialog
          apiBase={apiBase}
          row={restoring}
          profileId={profileId}
          hermesProfile={hermesProfile}
          onClose={() => setRestoring(null)}
          onRestored={onRestored}
          onReconcile={onReconcile}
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
              await deleteJournalEntry(apiBase, deleting.opId, undefined, profileId, hermesProfile);
            } catch (error) {
              // The requested end state is already true when another tab
              // removed this row. Reconcile the view instead of keeping a
              // confirmation open whose only possible result is another 404.
              if (isMissingJournalEntry(error)) {
                setDeleting(null);
                await resource.refresh();
                return;
              }
              // Localized before it reaches the dialog, which renders
              // `error.message` as-is; see the twin block in IntegrationsOverview.
              throw new Error(describeRefusal(t, error), { cause: error });
            }
            setDeleting(null);
            await resource.refresh();
          }}
        />
      )}
    </>
  );
}
