import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { applyServerRead, type ClaudeCodeEditState } from "./claude-code-save";
import { confirmationListeners, type Confirmation } from "./claude-code-live";

/** Folds confirmed writes (switches and Saves from any mounted page) into this page's draft. */
export function useClaudeCodeConfirmations(
  cacheKey: string,
  setEdit: Dispatch<SetStateAction<ClaudeCodeEditState | null>>,
): symbol {
  const [pageSource] = useState(() => Symbol("claude-code-page"));
  useEffect(() => {
    const listener = (event: Confirmation, source: symbol) => {
      if (event.kind === "live") {
        const { fields } = event;
        setEdit(current => current && {
          ...current,
          draft: { ...current.draft, state: { ...current.draft.state, ...fields } },
          baseline: { ...current.baseline, state: { ...current.baseline.state, ...fields } },
        });
      } else if (source !== pageSource) {
        // Another page's Save: fold it like a server read, so unsaved edits here survive.
        const { copy } = event;
        setEdit(current => applyServerRead(current, copy));
      }
    };
    const listeners = confirmationListeners.get(cacheKey) ?? new Set();
    listeners.add(listener);
    confirmationListeners.set(cacheKey, listeners);
    return () => { listeners.delete(listener); };
  }, [cacheKey, pageSource, setEdit]);
  return pageSource;
}
