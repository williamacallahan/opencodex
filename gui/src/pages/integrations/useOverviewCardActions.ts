import { useEffect, useRef, useState } from "react";
import type { TFn } from "../../i18n/shared";
import { describeRefusal } from "./refusal-copy";
import { previewRecoveryFor, type PreviewRecovery } from "./preview-recovery";
import type { OverviewRow } from "./overview-clients";
import {
  loadIntegrationStates,
  previewIntegrationMutation,
  toggleIntegration,
  bindingFor,
  IntegrationApiError,
  type IntegrationMutationPlan,
  type IntegrationPlanOperation,
} from "./integration-api";
import { toggleNativeIntegration } from "./native-api";

/** The per-card switch of the integrations overview: its preview, its confirmation and its native toggles. */
export function useOverviewCardActions({ apiBase, t, refresh, refreshNativeDetails }: {
  apiBase: string;
  t: TFn;
  refresh: () => void;
  refreshNativeDetails: () => void;
}) {
  const [cardResults, setCardResults] = useState<Partial<Record<OverviewRow["id"], { tone: "ok" | "err"; text: string }>>>({});
  const [pendingToggle, setPendingToggle] = useState<OverviewRow | null>(null);
  const [plannedCard, setPlannedCard] = useState<{
    row: OverviewRow;
    operation: Exclude<IntegrationPlanOperation, "restore">;
    plan: IntegrationMutationPlan | null;
    loading: boolean;
    failure: string | null;
    recovery: PreviewRecovery | null;
  } | null>(null);
  const cardPreviewAbortRef = useRef<AbortController | null>(null);
  const cardPreviewGenerationRef = useRef(0);
  const restoreFocusRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (pendingToggle !== null) return;
    const trigger = restoreFocusRef.current;
    if (!trigger) return;
    restoreFocusRef.current = null;
    if (trigger.isConnected) trigger.focus();
  }, [pendingToggle]);

  useEffect(() => () => {
    cardPreviewGenerationRef.current += 1;
    cardPreviewAbortRef.current?.abort();
  }, []);

  /*
   * The card carries its own switch. Sending the user to a sub-page to flip
   * one client turns the overview into a directory of links, and the summary
   * counts right above it exist precisely so a user can act on what they see.
   */
  const [cardPending, setCardPending] = useState<OverviewRow["id"] | null>(null);

  const setCardResult = (id: OverviewRow["id"], result: { tone: "ok" | "err"; text: string } | null) => {
    setCardResults(current => {
      const next = { ...current };
      if (result) next[id] = result;
      else delete next[id];
      return next;
    });
  };

  const toggleCard = async (row: OverviewRow, next: boolean, plan?: IntegrationMutationPlan) => {
    if (cardPending) return;
    if (!row.toggle) return;
    setCardPending(row.id);
    setCardResult(row.id, null);
    try {
      if (row.status) {
        if (!plan && row.status.clientId !== "aside") return;
        await toggleIntegration(apiBase, row.status.clientId, {
          enabled: next,
          ...(plan ? {
            overwriteConflict: plan.operation === "overwrite",
            binding: bindingFor(plan),
          } : {}),
        });
        refresh();
      } else if (row.toggle === "claude" || row.toggle === "grok" || row.toggle === "codex" || row.toggle === "claude-desktop") {
        const result = await toggleNativeIntegration(apiBase, row.toggle, next);
        if (result.reason === "non_loopback_removed") {
          setCardResult(row.id, {
            tone: "ok",
            text: t(result.changed
              ? "integrations.native.msg.nonLoopbackRemoved"
              : "integrations.native.msg.nonLoopbackRemovedNoop"),
          });
        } else if (result.reason === "non_loopback_superseded") {
          setCardResult(row.id, { tone: "ok", text: t("integrations.native.msg.nonLoopbackSuperseded") });
        }
        refreshNativeDetails();
      }
    } catch (error) {
      if (row.status && error instanceof IntegrationApiError && error.stalePlan) throw error;
      setCardResult(row.id, {
        tone: "err",
        text: describeRefusal(t, error, undefined, row.togglePath ?? undefined),
      });
      if (row.toggle === "claude" || row.toggle === "grok" || row.toggle === "codex" || row.toggle === "claude-desktop") refreshNativeDetails();
      if (row.status) {
        throw new Error(describeRefusal(t, error, undefined, row.togglePath ?? undefined), { cause: error });
      }
    } finally {
      setCardPending(null);
    }
  };

  const requestFilePlan = async (
    row: OverviewRow,
    operation: Exclude<IntegrationPlanOperation, "restore">,
    /** Recovery replaces the failed plan it is retrying; the first request never does. */
    replacing = false,
  ) => {
    if (!row.status || (plannedCard && !replacing)) return;
    const controller = new AbortController();
    const generation = cardPreviewGenerationRef.current + 1;
    cardPreviewGenerationRef.current = generation;
    cardPreviewAbortRef.current?.abort();
    cardPreviewAbortRef.current = controller;
    setPlannedCard({ row, operation, plan: null, loading: true, failure: null, recovery: null });
    try {
      const plan = await previewIntegrationMutation(apiBase, row.status.clientId, operation, controller.signal);
      if (controller.signal.aborted || generation !== cardPreviewGenerationRef.current) return;
      cardPreviewAbortRef.current = null;
      setPlannedCard({ row, operation, plan, loading: false, failure: null, recovery: null });
    } catch (error) {
      if (controller.signal.aborted || generation !== cardPreviewGenerationRef.current) return;
      cardPreviewAbortRef.current = null;
      /*
       * No retained roster is NOT a dead end. Closing the dialog, as this used
       * to, looked like the button did nothing; keep the dialog and offer the
       * one read that makes the next preview answerable.
       */
      const recovery = previewRecoveryFor(error);
      setPlannedCard({
        row, operation, plan: null, loading: false, recovery,
        failure: recovery === null ? t("integrations.preview.failed") : null,
      });
    }
  };

  /*
   * Read the collection again, then re-ask for the plan.
   *
   * The collection read is an ordinary authoritative load and is what retains
   * the export roster the preview reads. Waiting for it — rather than the
   * fire-and-forget refresh() — is the whole recovery; nothing here writes a
   * client file, and the preview stays side-effect free.
   */
  const recoverPlannedCard = async () => {
    const planned = plannedCard;
    if (!planned) return;
    // Close and any newer preview move the generation; a stale recovery must not revive it.
    const generation = cardPreviewGenerationRef.current;
    try {
      await loadIntegrationStates(apiBase);
    } catch {
      // The preview will answer (or refuse) again; a second error banner here
      // would only obscure the one the user can act on.
    }
    if (generation !== cardPreviewGenerationRef.current) return;
    refresh();
    await requestFilePlan(planned.row, planned.operation, true);
  };

  const closePlannedCard = () => {
    cardPreviewGenerationRef.current += 1;
    cardPreviewAbortRef.current?.abort();
    cardPreviewAbortRef.current = null;
    setPlannedCard(null);
  };

  const requestToggle = (row: OverviewRow, next: boolean) => {
    if (row.status && row.status.clientId !== "aside") {
      void requestFilePlan(row, next ? "apply" : "disable");
      return;
    }
    if (row.status?.clientId === "aside") {
      // Aggregate Aside mutations have no confirmation dialog to consume a rejection.
      // toggleCard already stores the visible refusal and clears cardPending in finally.
      void toggleCard(row, next).catch(() => {});
      return;
    }
    if (next || row.id === "claude" || row.toggle === null) {
      void toggleCard(row, next);
      return;
    }
    // Codex, Grok, and Desktop disables edit another program's file.
    const activeElement = document.activeElement;
    restoreFocusRef.current = activeElement?.tagName === "BUTTON"
      ? activeElement as HTMLButtonElement
      : null;
    setPendingToggle(row);
  };

  return { cardPending, cardResults, pendingToggle, setPendingToggle, plannedCard, setPlannedCard, toggleCard, requestFilePlan, recoverPlannedCard, closePlannedCard, requestToggle };
}
