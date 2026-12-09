import { useEffect, useRef, useState } from "react";
import type { TFn } from "../../i18n/shared";
import { previewRecoveryFor, type PreviewRecovery } from "./preview-recovery";
import {
  loadIntegrationState,
  previewIntegrationMutation,
  type FileIntegrationClientId,
  type IntegrationMutationPlan,
  type IntegrationPlanOperation,
} from "./integration-api";

export interface PlannedMutation {
  operation: Exclude<IntegrationPlanOperation, "restore">;
  plan: IntegrationMutationPlan | null;
  loading: boolean;
  failure: string | null;
  recovery: PreviewRecovery | null;
  droidReasoningDefaults?: Record<string, string>;
}

/**
 * The preview step in front of every apply, disable and overwrite: asks the server what the
 * mutation would do, holds that plan for the confirmation dialog, and drops a preview that a
 * newer request or a close has outrun.
 */
export function useIntegrationMutationPreview({ apiBase, client, profileId, hermesProfile, t, blocked, droidDraftValues, refresh }: {
  apiBase: string;
  client: FileIntegrationClientId;
  profileId?: number;
  hermesProfile?: string;
  t: TFn;
  /** The surface has no status yet or a write is already in flight. */
  blocked: boolean;
  /** The Droid reasoning draft for this scope, previewed with an apply or overwrite. */
  droidDraftValues: Record<string, string> | undefined;
  refresh: () => void;
}) {
  const [plannedMutation, setPlannedMutation] = useState<PlannedMutation | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewGenerationRef = useRef(0);

  useEffect(() => () => {
    previewGenerationRef.current += 1;
    previewAbortRef.current?.abort();
  }, []);

  const requestMutation = async (
    operation: Exclude<IntegrationPlanOperation, "restore">,
    reasoningDefaults = client === "droid" && operation !== "disable" ? droidDraftValues : undefined,
    /** Recovery replaces the failed plan it is retrying; the first request never does. */
    replacing = false,
  ) => {
    if (blocked || (plannedMutation && !replacing)) return;
    const defaultsSnapshot = reasoningDefaults === undefined ? undefined : { ...reasoningDefaults };
    const controller = new AbortController();
    const generation = previewGenerationRef.current + 1;
    previewGenerationRef.current = generation;
    previewAbortRef.current?.abort();
    previewAbortRef.current = controller;
    setPlannedMutation({ operation, plan: null, loading: true, failure: null, recovery: null });
    try {
      const plan = await previewIntegrationMutation(apiBase, client, operation, controller.signal, profileId, defaultsSnapshot, hermesProfile);
      if (controller.signal.aborted || generation !== previewGenerationRef.current) return;
      previewAbortRef.current = null;
      setPlannedMutation({ operation, plan, loading: false, failure: null, recovery: null, droidReasoningDefaults: defaultsSnapshot });
    } catch (error) {
      if (controller.signal.aborted || generation !== previewGenerationRef.current) return;
      previewAbortRef.current = null;
      // A missing retained roster is recoverable from this dialog. Closing it,
      // as this used to, left the user with a button that appeared to do
      // nothing at all; the preview itself never gathers models.
      const recovery = previewRecoveryFor(error);
      setPlannedMutation({
        operation, plan: null, loading: false, recovery,
        failure: recovery === null ? t("integrations.preview.failed") : null,
      });
    }
  };

  /*
   * Re-read this surface's own data, then ask for the plan again.
   *
   * The state resource refreshes through the ordinary profile/client read, and the
   * server's integration reads are the loads that retain an export roster. No new
   * endpoint and no write: the preview stays a read, and the retry only repeats
   * the question now that an answer exists.
   */
  const recoverPlannedMutation = async () => {
    const pendingOperation = plannedMutation;
    if (!pendingOperation) return;
    // Close and any newer preview move the generation; a stale recovery must not revive it.
    const generation = previewGenerationRef.current;
    const defaults = pendingOperation.droidReasoningDefaults;
    /*
     * This read IS the recovery: the server retains its export roster from an
     * ordinary integration load, so waiting for this one is what makes the
     * next preview answerable. The resource refresh below only repaints the
     * surface with the same data; it cannot be awaited for the answer.
     */
    try {
      await loadIntegrationState(apiBase, client, undefined, profileId, hermesProfile);
    } catch {
      // A failed read is not a plan; fall through and let the preview say so
      // again rather than reporting a second, unrelated error.
    }
    if (generation !== previewGenerationRef.current) return;
    refresh();
    await requestMutation(pendingOperation.operation, defaults, true);
  };

  const closePlannedMutation = () => {
    previewGenerationRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setPlannedMutation(null);
  };

  return { plannedMutation, setPlannedMutation, requestMutation, recoverPlannedMutation, closePlannedMutation };
}
