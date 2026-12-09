import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { createBoundedFetch, type BoundedFetch } from "../bounded-fetch";
import { readJsonOrThrow } from "../fetch-json";
import type { TFn } from "../i18n/shared";
import type { ModelRow } from "./models-shared";

/** The display-name dialog's request lifecycle: save, confirm-or-recover, and the focus handback. */
export function useModelDisplayNameEdit({ apiBase, t, load, publishFeedback, setModels }: {
  apiBase: string;
  t: TFn;
  load: (force?: boolean, signal?: AbortSignal) => Promise<boolean>;
  publishFeedback: (ok: boolean, message: string) => void;
  setModels: Dispatch<SetStateAction<ModelRow[]>>;
}) {
  const [displayNameModel, setDisplayNameModel] = useState<ModelRow | null>(null);
  const [displayNameFlight, setDisplayNameFlight] = useState<BoundedFetch | null>(null);
  const displayNameSaving = displayNameFlight !== null;
  const [displayNameRequestError, setDisplayNameRequestError] = useState<string | null>(null);
  const [displayNameRecovery, setDisplayNameRecovery] = useState<{
    value: string | null | undefined;
    confirmed: boolean;
  } | null>(null);
  const [displayNameCurrentPending, setDisplayNameCurrentPending] = useState(false);
  const displayNameRequestRef = useRef<BoundedFetch | null>(null);
  const displayNameSavingRef = useRef(false);
  useEffect(() => () => {
    displayNameRequestRef.current?.controller.abort();
    displayNameRequestRef.current?.clear();
    displayNameRequestRef.current = null;
  }, []);
  const displayNameTriggerRef = useRef<HTMLButtonElement | null>(null);

  const openDisplayNameEdit = (model: ModelRow, trigger: HTMLButtonElement) => {
    displayNameTriggerRef.current = trigger;
    setDisplayNameRequestError(null);
    setDisplayNameRecovery(null);
    setDisplayNameCurrentPending(false);
    setDisplayNameModel(model);
  };

  const finishDisplayNameEdit = useCallback(() => {
    const trigger = displayNameTriggerRef.current;
    setDisplayNameModel(null);
    setDisplayNameRequestError(null);
    setDisplayNameRecovery(null);
    setDisplayNameCurrentPending(false);
    window.setTimeout(() => {
      if (trigger?.isConnected) trigger.focus();
    }, 0);
  }, []);

  const closeDisplayNameEdit = useCallback(() => {
    if (!displayNameSavingRef.current) finishDisplayNameEdit();
  }, [finishDisplayNameEdit]);

  // undefined retries only the read after a confirmed write or an unknown outcome.
  const saveDisplayName = useCallback(async (displayName: string | null | undefined) => {
    const model = displayNameModel;
    if (!model || displayNameSavingRef.current) return;
    const bounded = createBoundedFetch(60_000);
    displayNameRequestRef.current = bounded;
    displayNameSavingRef.current = true;
    setDisplayNameFlight(bounded);
    setDisplayNameRequestError(null);
    // A failed convergence retry cannot invalidate an earlier persistence receipt
    // for the same value. Editing the draft clears recovery and starts a new intent.
    let confirmed = displayNameRecovery?.confirmed === true
      && (displayName === undefined || displayName === displayNameRecovery.value);
    let receivedReceipt = displayName === undefined;
    let refreshOnly = displayName === undefined;
    try {
      if (displayName !== undefined) {
        const response = await fetch(
          `${apiBase}/api/providers/${encodeURIComponent(model.provider)}/model-display-names`,
          {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ modelId: model.id, displayName }),
            signal: bounded.signal,
          },
        );
        // The route can persist the value and return 503 when catalog convergence fails.
        // Keep that receipt instead of throwing away saved:true with the error body.
        type DisplayNameReceipt = {
          saved?: boolean;
          error?: string;
          displayName?: string;
          displayNameOverride?: string | null;
          displayNameSource?: ModelRow["displayNameSource"];
        };
        const result: DisplayNameReceipt | undefined = response.ok
          ? await readJsonOrThrow<DisplayNameReceipt>(response, t("models.displayNameSaveFailed"))
          : await response.json();
        bounded.signal.throwIfAborted();
        if (!result || typeof result !== "object" || Array.isArray(result)
          || (!response.ok && result.saved !== true && typeof result.error !== "string")) {
          throw new Error(t("models.displayNameSaveFailed"));
        }
        receivedReceipt = true;
        const receiptConfirmed = response.ok || result.saved === true;
        confirmed = confirmed || receiptConfirmed;
        if (receiptConfirmed) {
          const override = result.displayNameOverride === null ? undefined
            : result.displayNameOverride ?? displayName ?? undefined;
          const fields: Pick<ModelRow, "displayName" | "displayNameOverride" | "displayNameSource"> = {
            displayName: result.displayName ?? override,
            displayNameOverride: override,
            displayNameSource: result.displayNameSource ?? (override ? "operator" : undefined),
          };
          setModels(current => current.map(row => row.namespaced === model.namespaced ? { ...row, ...fields } : row));
          setDisplayNameModel({ ...model, ...fields });
          // A saved:true reset receipt omits the provider's effective fallback label.
          setDisplayNameCurrentPending(fields.displayName === undefined);
        }
        if (!response.ok) {
          throw new Error(result.error || t("models.displayNameSaveFailed"));
        }
        refreshOnly = true;
      }
      if (!await load(true, bounded.signal)) throw new Error(t("models.loadFail"));
      bounded.signal.throwIfAborted();
      publishFeedback(true, confirmed
        ? t(displayName === null || (displayName === undefined && displayNameRecovery?.value === null)
          ? "models.displayNameResetDone" : "models.displayNameSaved")
        : t("models.displayNameReloaded"));
      finishDisplayNameEdit();
    } catch (error) {
      if (displayNameRequestRef.current !== bounded) return;
      // A dropped connection or unreadable body can hide a committed write just
      // like a timeout. Reconcile by reading; never replay an unchanged old draft.
      const unknownOutcome = !receivedReceipt || bounded.signal.aborted;
      if (unknownOutcome && !confirmed) setDisplayNameCurrentPending(true);
      setDisplayNameRecovery(confirmed || unknownOutcome || refreshOnly
        ? { value: refreshOnly || unknownOutcome ? undefined : displayName, confirmed }
        : null);
      setDisplayNameRequestError(confirmed
        ? t("models.displayNameSavedRefreshFailed")
        : unknownOutcome || refreshOnly
          ? t("models.displayNameOutcomeUnknown")
          : error instanceof Error && error.message
            ? error.message
            : t("models.displayNameSaveFailed"));
    } finally {
      bounded.clear();
      if (displayNameRequestRef.current === bounded) {
        displayNameRequestRef.current = null;
        displayNameSavingRef.current = false;
      }
      setDisplayNameFlight(claim => claim === bounded ? null : claim);
    }
  }, [apiBase, displayNameModel, displayNameRecovery, finishDisplayNameEdit, load, publishFeedback, setModels, t]);

  return {
    displayNameModel, displayNameSaving, displayNameRequestError, displayNameRecovery, displayNameCurrentPending,
    setDisplayNameRecovery, openDisplayNameEdit, closeDisplayNameEdit, saveDisplayName,
  };
}
