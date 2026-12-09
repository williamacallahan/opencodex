import { runSerially } from "../../run-serially";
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
  type IntegrationStatus,
  type IntegrationMutationPlan,
} from "./integration-api";
import type { LabeledIntegrationPlan } from "./IntegrationPlanDetails";
import { isApplied } from "./useIntegrationsOverviewData";

export interface BulkDisableAction {
  clientId: IntegrationStatus["clientId"];
  label: string;
  /** Aggregate Aside mutations intentionally stay unbound; one fingerprint cannot describe every profile. */
  plan: IntegrationMutationPlan | null;
}

export interface BulkDisableState {
  actions: BulkDisableAction[];
  loading: boolean;
  failure: string | null;
  recovery: PreviewRecovery | null;
  stale: boolean;
  failures: string[];
}

export function labeledPlansFor(actions: readonly BulkDisableAction[]): LabeledIntegrationPlan[] {
  return actions.flatMap(item => item.plan
    ? [{ clientId: item.clientId, label: item.label, plan: item.plan }]
    : []);
}

/** Disable-all across the applied file clients: one preview of every plan, then one write per client. */
export function useBulkDisable({ apiBase, t, appliedClients, rows, refresh }: {
  apiBase: string;
  t: TFn;
  appliedClients: IntegrationStatus[];
  rows: OverviewRow[];
  refresh: () => void;
}) {
  const [bulkPending, setBulkPending] = useState(false);
  const [bulkResult, setBulkResult] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [bulkPlans, setBulkPlans] = useState<BulkDisableState | null>(null);
  const bulkPreviewAbortRef = useRef<AbortController | null>(null);
  const bulkPreviewGenerationRef = useRef(0);

  useEffect(() => () => {
    bulkPreviewGenerationRef.current += 1;
    bulkPreviewAbortRef.current?.abort();
  }, []);

  /*
   * There is deliberately no bulk route. Disabling sequences the same
   * single-client PUT the card uses, so every client gets its own snapshot and
   * its own journal row, and one refusal cannot silently swallow the rest.
   */
  const requestDisableAll = async (
    /** Recovery replaces the failed plan set it is retrying; the first request never does. */
    replacing = false,
  ) => {
    if (bulkPending || (bulkPlans && !replacing) || appliedClients.length === 0) return;
    const controller = new AbortController();
    const generation = bulkPreviewGenerationRef.current + 1;
    bulkPreviewGenerationRef.current = generation;
    bulkPreviewAbortRef.current?.abort();
    bulkPreviewAbortRef.current = controller;
    setBulkPlans({ actions: [], loading: true, failure: null, recovery: null, stale: false, failures: [] });
    try {
      const actions = await Promise.all(appliedClients.map(async client => {
        const row = rows.find(candidate => candidate.status?.clientId === client.clientId);
        if (client.clientId === "aside") {
          return { clientId: client.clientId, label: row ? t(row.labelKey) : client.clientId, plan: null };
        }
        const plan = await previewIntegrationMutation(apiBase, client.clientId, "disable", controller.signal);
        return { clientId: client.clientId, label: row ? t(row.labelKey) : client.clientId, plan };
      }));
      if (controller.signal.aborted || generation !== bulkPreviewGenerationRef.current) return;
      bulkPreviewAbortRef.current = null;
      setBulkPlans({ actions, loading: false, failure: null, recovery: null, stale: false, failures: [] });
    } catch (error) {
      if (controller.signal.aborted || generation !== bulkPreviewGenerationRef.current) return;
      bulkPreviewAbortRef.current = null;
      const recovery = previewRecoveryFor(error);
      setBulkPlans({
        actions: [], loading: false, recovery, stale: false, failures: [],
        failure: recovery === null ? t("integrations.preview.failed") : null,
      });
    }
  };

  const recoverBulkPlans = async () => {
    // Close and any newer bulk preview move the generation; a stale recovery must not revive it.
    const generation = bulkPreviewGenerationRef.current;
    try {
      await loadIntegrationStates(apiBase);
    } catch {
      // Fall through: the next preview answers again, and its refusal is the
      // message the user can act on.
    }
    if (generation !== bulkPreviewGenerationRef.current) return;
    refresh();
    await requestDisableAll(true);
  };

  const closeBulkPlans = () => {
    bulkPreviewGenerationRef.current += 1;
    bulkPreviewAbortRef.current?.abort();
    bulkPreviewAbortRef.current = null;
    setBulkPlans(null);
  };

  const disableAll = async (state: BulkDisableState) => {
    if (bulkPending || state.actions.length === 0) return;
    setBulkPending(true);
    setBulkResult(null);
    try {
      await applyDisableAll(state);
    } finally {
      setBulkPending(false);
    }
  };

  /** The serial disable run and its outcome; `disableAll` owns the pending flag around it. */
  const applyDisableAll = async (state: BulkDisableState) => {
    const failed = [...state.failures];
    const staleActions: BulkDisableAction[] = [];
    /*
     * Sequential ON PURPOSE — do not convert this to `Promise.all`.
     *
     * The server's single-flight guard is keyed per client, so it does not
     * serialize across different ones, and `writeRecord`/`deleteRecord`
     * read-modify-write a SHARED records.json with no lock. Firing six
     * disables together interleaves those writes and drops an ownership
     * record, which loses the proof that a block is ours — the next disable
     * then refuses as `unowned-key` and the block is stranded in the user's
     * config with nothing claiming it.
     *
     * Six loopback requests are cheap; a lost ownership record is not.
     */
    // Bulk disable remains file-clients-only; Grok must keep its consequence gate.
    await runSerially(state.actions, async item => {
      if (item.plan && !item.plan.canApply) {
        failed.push(`${item.clientId}: ${t("integrations.plan.refused")}`);
        return;
      }
      try {
        await toggleIntegration(apiBase, item.clientId, {
          enabled: false,
          ...(item.plan ? { binding: bindingFor(item.plan) } : {}),
        });
      } catch (error) {
        if (item.plan && error instanceof IntegrationApiError && error.stalePlan) {
          staleActions.push({ ...item, plan: error.stalePlan });
          return;
        }
        // Report which clients survived rather than a single opaque failure:
        // a partial result the user cannot see is worse than none.
        // `describeRefusal` keeps the snapshot path and the residual warning,
        // which a bare message would drop for exactly the clients that need
        // manual recovery.
        failed.push(`${item.clientId}: ${describeRefusal(t, error)}`);
      }
    });
    if (staleActions.length > 0) {
      refresh();
      setBulkPlans({ actions: staleActions, loading: false, failure: null, recovery: null, stale: true, failures: failed });
      setBulkResult(failed.length === 0
        ? null
        : { tone: "err", text: t("integrations.bulk.partial", { clients: failed.join("; ") }) });
      return;
    }
    /*
     * Confirm the outcome against the server before claiming it.
     *
     * Announcing success while the cards still read "applied" tells the user
     * two contradictory things at once, and the resource `refresh()` above
     * cannot be awaited for the answer. So re-read the states directly: this
     * one IS awaitable, and it also catches a client the server declined to
     * change without raising an error we would have seen.
     */
    let unsettled = false;
    try {
      const confirmed = await loadIntegrationStates(apiBase);
      unsettled = confirmed.clients.some(isApplied);
    } catch {
      failed.push(t("integrations.error.stale"));
    }
    if (unsettled && failed.length === 0) failed.push(t("integrations.error.stale"));
    refresh();
    setBulkPlans(null);
    setBulkResult(failed.length === 0
      ? { tone: "ok", text: t("integrations.bulk.success") }
      : { tone: "err", text: t("integrations.bulk.partial", { clients: failed.join("; ") }) });
  };

  return { bulkPending, bulkResult, bulkPlans, requestDisableAll, recoverBulkPlans, closeBulkPlans, disableAll };
}
