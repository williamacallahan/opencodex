import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createBoundedFetch } from "../../bounded-fetch";
import { readJsonOrThrow } from "../../fetch-json";
import type { ModelRow } from "../../pages/models-shared";
import type { ProviderDiscoverySummary } from "../../models-groups";
import { parseModelInventory, countModelInventory, parseModelSelection, parseProviderDiscoveryMap } from "../../provider-workspace/model-inventory";

export type ModelSnapshot = {
  revision: string; rows: ModelRow[]; selection: ReturnType<typeof parseModelSelection>;
  discovery?: Record<string, ProviderDiscoverySummary>;
};

/** Revision-bound model inventory, selection and discovery snapshot for the workspace. */
export function useProviderWorkspaceModels({ apiBase, cacheTarget, modelsRefreshToken, fetchDiscovery, onModelsSettled }: {
  apiBase: string;
  cacheTarget: string;
  modelsRefreshToken: number;
  fetchDiscovery: boolean;
  onModelsSettled?: (ok: boolean) => void;
}) {
  const [modelSnapshot, setModelSnapshot] = useState<ModelSnapshot | null>(null);
  const modelSnapshotRef = useRef(modelSnapshot);
  useLayoutEffect(() => { modelSnapshotRef.current = modelSnapshot; }, [modelSnapshot]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsLoadFailed, setModelsLoadFailed] = useState(false);
  const [modelsLoadEpoch, setModelsLoadEpoch] = useState(0);
  const modelRevision = JSON.stringify([apiBase, cacheTarget, modelsRefreshToken, modelsLoadEpoch]);
  const modelRowsReady = modelSnapshot?.revision === modelRevision && !modelsLoading && !modelsLoadFailed;
  const modelCounts = useMemo(() => countModelInventory(modelSnapshot?.rows ?? []), [modelSnapshot]);
  const modelsSettled = useRef(onModelsSettled);
  useEffect(() => { modelsSettled.current = onModelsSettled; }, [onModelsSettled]);
  const retryModels = useCallback(() => {
    setModelsLoading(true);
    setModelsLoadFailed(false);
    setModelsLoadEpoch(epoch => epoch + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const bounded = createBoundedFetch(60_000);
    const timeout = window.setTimeout(() => {
      if (modelSnapshotRef.current === null) setModelsLoading(true);
      void (async () => {
        let succeeded = false;
        try {
          // Adopt this pair together. The server does not promise a transaction across reads.
          const [selection, rows] = await Promise.all([
            fetch(`${apiBase}/api/selected-models`, { signal: bounded.signal })
              .then(readJsonOrThrow).then(parseModelSelection),
            fetch(`${apiBase}/api/models`, { signal: bounded.signal })
              .then(readJsonOrThrow).then(parseModelInventory),
          ]);
          // Fetch /api/providers after discovery has run inside /api/selected-models + /api/models,
          // and commit it in the same revision-bound snapshot so discovery status can never lag or
          // survive a later refresh pass.
          const discovery = fetchDiscovery
            ? await fetch(`${apiBase}/api/providers`, { signal: bounded.signal })
                .then(readJsonOrThrow).then(parseProviderDiscoveryMap)
            : undefined;
          if (cancelled) return;
          setModelSnapshot({ revision: modelRevision, selection, rows, ...(discovery ? { discovery } : {}) });
          setModelsLoadFailed(false);
          succeeded = true;
        } catch {
          if (cancelled) return;
          setModelsLoadFailed(true);
        } finally {
          bounded.controller.abort();
          bounded.clear();
          if (!cancelled) { setModelsLoading(false); modelsSettled.current?.(succeeded); }
        }
      })();
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      bounded.controller.abort();
      bounded.clear();
    };
  }, [apiBase, fetchDiscovery, modelRevision]);

  return { modelSnapshot, modelsLoading, modelsLoadFailed, modelRevision, modelRowsReady, modelCounts, retryModels };
}
