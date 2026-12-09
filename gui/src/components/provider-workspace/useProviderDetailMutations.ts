import { useMemo, useState } from "react";
import type { ApiTargetCapture } from "../../api";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import type { ProviderAuthHandlers, ProviderUpdateCallback, ProviderUpdatePatch, ProviderUpdateResult } from "./types";

/**
 * Wraps the page's provider update and auth handlers so a confirmed change to the connection
 * bumps `mutationRevision`, which invalidates probe results measured against the old connection.
 */
export function useProviderDetailMutations({ apiBase, targetKey, onUpdateProvider, authHandlers }: {
  apiBase: string;
  targetKey?: string;
  onUpdateProvider?: ProviderUpdateCallback;
  authHandlers?: ProviderAuthHandlers;
}) {
  const [mutationRevision, setMutationRevision] = useState(0);
  // The detail pane's render owns the target for every child update. A module-level
  // target change that has not re-rendered this pane cannot retarget a stale form.
  const updateCapture = useRenderTargetCapture(apiBase, targetKey);
  const handleUpdateProvider = useMemo(
    () => onUpdateProvider
      ? async (name: string, patch: ProviderUpdatePatch, capture?: ApiTargetCapture): Promise<ProviderUpdateResult> => {
          // A form that owns its capture keeps it; this pane only supplies one when the
          // caller did not. Replacing a form capture here would reintroduce the gap.
          const result = await onUpdateProvider(name, patch, capture ?? updateCapture);
          const affectsConnection = Object.keys(patch).some(key => key !== "note" && key !== "setDefault");
          if (result.ok && affectsConnection) setMutationRevision(revision => revision + 1);
          return result;
        }
      : undefined,
    [onUpdateProvider, updateCapture],
  );
  const wrappedAuthHandlers = useMemo<ProviderAuthHandlers | undefined>(() => {
    if (!authHandlers) return undefined;
    const bump = () => setMutationRevision(revision => revision + 1);
    // Void-returning handlers (such as removeApiKey or login launchers) resolve normally when
    // confirmation is cancelled or a dialog opens; confirmed roster changes already flow through
    // accounts/keys/oauth in connectionIdentity above. Only explicit boolean/outcome receipts
    // bump mutationRevision directly.
    return {
      ...authHandlers,
      async onAddApiKey(provider, key) {
        const ok = await authHandlers.onAddApiKey(provider, key);
        if (ok) bump();
        return ok;
      },
      ...(authHandlers.onNativeLoginSettled
        ? {
            async onNativeLoginSettled(provider, outcome) {
              await authHandlers.onNativeLoginSettled?.(provider, outcome);
              if (outcome === "added") bump();
            },
          }
        : {}),
    };
  }, [authHandlers]);
  return { mutationRevision, handleUpdateProvider, wrappedAuthHandlers };
}
