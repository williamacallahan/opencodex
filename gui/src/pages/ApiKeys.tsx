import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Notice } from "../ui";
import { readUsageMetadata } from "../usage-summary-resource";
import { useI18n, LOCALES } from "../i18n/shared";
import { readJsonOrThrow } from "../fetch-json";
import { isConnectedRuntime } from "../api-targets";
import { createBoundedFetch } from "../bounded-fetch";
import { invalidateClientResource } from "../client-resource";
import { DataSurfaceSkeleton } from "../components/data-surface";
import { useKeyDisclosure } from "../use-key-disclosure";
import ApiKeysWorkspace from "../components/apikeys-workspace/ApiKeysWorkspace";
import { MUTATION_TIMEOUT_MS, useApiKeyMutations, type RotationSecret } from "./use-api-key-mutations";
import { useApiKeysData } from "./use-api-keys-data";
import { useApiModelPanel } from "./use-api-model-panel";

interface CreateKeyResponse {
  key?: unknown;
}

interface StartRotationResponse extends CreateKeyResponse {
  rotationId?: unknown;
}

/**
 * `active` gates both resources. As one panel of the Integrations tab strip
 * this stays mounted while hidden — which is what preserves in-progress key
 * drafts — so without the gate a hidden panel would keep polling the catalog
 * behind whatever tab the user is actually looking at.
 */
export default function ApiKeys({ apiBase, active = true }: { apiBase: string; active?: boolean }) {
  const { t, locale } = useI18n();
  const localeTag = LOCALES.find(l => l.code === locale)?.htmlLang;
  const currentApiBase = useRef(apiBase);
  useLayoutEffect(() => { currentApiBase.current = apiBase; }, [apiBase]);
  const [hiddenMutationBase, setHiddenMutationBase] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [rotationSecret, setRotationSecret] = useState<RotationSecret | null>(null);
  const [rotationCopied, setRotationCopied] = useState(false);
  const creatingRef = useRef(false);
  const clearDisclosure = useCallback(() => {
    setNewKey(null);
    setCopied(false);
    setRotationSecret(null);
    setRotationCopied(false);
  }, []);
  const disclosure = useKeyDisclosure(apiBase, active, clearDisclosure);

  const apiData = useApiKeysData(apiBase, active);
  const { keysResourceKey, keysState, modelsState, keysData, usageData, models, cachedModels, keys, endpoints, claudeCodeEnabled, surfaces, attributionSince, historyTruncated, authMatrix, refreshKeys, refreshModels } = apiData;
  const { handleDelete, handleReveal, handleRename, finishRotation } = useApiKeyMutations({
    apiBase, setActionError, refreshKeys, setRotationSecret,
  });
  const modelPanel = useApiModelPanel({ models, endpoints, newKey });
  const { modelQuery, copiedModelId, modelTests, filteredModels } = modelPanel;

  const handleCreate = async (name?: string): Promise<boolean> => {
    const generation = disclosure.generation.current;
    if (creatingRef.current) return false;
    creatingRef.current = true;
    setCreating(true);
    setActionError(null);
    setHiddenMutationBase(null);
    try {
      const effectiveName = name ?? newName;
      const res = await fetch(`${apiBase}/api/keys`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: effectiveName || "default" }),
      });
      if (res.ok) {
        if (currentApiBase.current === apiBase) refreshKeys();
        else invalidateClientResource(keysResourceKey);
      }
      const data = await readJsonOrThrow<CreateKeyResponse>(res, t("api.createFailed"));
      if (!disclosure.current(generation)) {
        setHiddenMutationBase(apiBase);
        return true;
      }
      if (typeof data?.key !== "string" || data.key.length === 0) {
        setActionError(t("api.createFailed"));
        return false;
      }
      setNewKey(data.key);
      setNewName("");
      return true;
    } catch {
      setActionError(t("api.createFailed"));
      return false;
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  const handleRotationStart = async (id: string): Promise<boolean> => {
    const generation = disclosure.generation.current;
    setActionError(null);
    setHiddenMutationBase(null);
    const bounded = createBoundedFetch(MUTATION_TIMEOUT_MS);
    try {
      const res = await fetch(`${apiBase}/api/keys/rotate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
        signal: bounded.signal,
      });
      if (res.ok) {
        if (currentApiBase.current === apiBase) refreshKeys();
        else invalidateClientResource(keysResourceKey);
      }
      const data = await readJsonOrThrow<StartRotationResponse>(res, t("api.rotation.startFailed"));
      if (!disclosure.current(generation)) {
        setHiddenMutationBase(apiBase);
        return true;
      }
      if (!data || typeof data.key !== "string" || !data.key || typeof data.rotationId !== "string" || !data.rotationId) return false;
      setRotationSecret({ id, key: data.key, rotationId: data.rotationId });
      return true;
    } catch {
      return false;
    } finally {
      bounded.clear();
    }
  };

  const copyRotationSecret = async () => {
    if (!rotationSecret) return;
    const generation = disclosure.generation.current;
    try {
      await navigator.clipboard.writeText(rotationSecret.key);
      if (!disclosure.current(generation)) return;
      setRotationCopied(true);
      window.setTimeout(() => { if (disclosure.current(generation)) setRotationCopied(false); }, 2000);
    } catch {
      if (disclosure.current(generation)) setActionError(t("api.key.copyFailed"));
    }
  };

  const copyKey = async () => {
    if (!newKey) return;
    const generation = disclosure.generation.current;
    setActionError(null);
    try {
      await navigator.clipboard.writeText(newKey);
      if (!disclosure.current(generation)) return;
      setCopied(true);
      window.setTimeout(() => { if (disclosure.current(generation)) setCopied(false); }, 2000);
    } catch {
      if (!disclosure.current(generation)) return;
      // The one-time key is the only string in the product with no second
      // chance, so a silent failure here is the worst kind. Keep it on screen.
      setCopied(false);
      setActionError(t("api.key.copyFailed"));
    }
  };

  // Subtitle names ONE header. It used to advertise `Authorization: Bearer` too,
  // which /v1/responses and /v1/chat/completions reject — the per-endpoint rule
  // lives in the auth matrix now, where it can be right.
  const subtitleParts = t("api.subtitle").split("{authHeader}");

  return (
    <section
      className="api-page"
      aria-busy={keysState.refreshing || modelsState.refreshing || undefined}
    >
      <div className="page-head">
        <h2>{t("api.title")}</h2>
      </div>
      <p className="page-sub">
        {subtitleParts[0]}
        <code>x-opencodex-api-key</code>
        {subtitleParts[1]}
      </p>

      {hiddenMutationBase === apiBase && <Notice tone="warn">{t("api.key.mutationHidden")}</Notice>}
      {actionError && <Notice tone="err">{actionError}</Notice>}
      {keysState.showError && keysData && <Notice tone="err">{t("api.keysLoadFailed")}</Notice>}
      {apiData.keyUsageFailed && <Notice tone="warn">{t("api.attribution.unavailable")}</Notice>}
      {/* The model failure is reported inside the models panel, beside the
          retry that repairs it. A page banner said it a second time and stayed
          up while the panel below it showed perfectly good cached rows. */}

      {keysState.showSkeleton && !keysData ? (
        <DataSurfaceSkeleton label={t("api.activeKeysLoading")} rows={4} />
      ) : keysState.kind === "failed-cold" && !keysData ? (
        <>
          <Notice tone="err">{keysState.error instanceof Error ? keysState.error.message : t("api.keysLoadFailed")}</Notice>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => refreshKeys()}>{t("common.retry")}</button>
        </>
      ) : (
        <>
          <ApiKeysWorkspace
        key={apiBase}
        active={active}
        onPairingStart={() => disclosure.invalidate()}
        keys={keys}
        apiBase={apiBase}
        attributionSince={attributionSince}
        historyTruncated={historyTruncated}
        usageMetadata={readUsageMetadata(usageData)}
        usageState={usageData?.usagePending ? "pending" : usageData?.usageUnavailable ? "unavailable" : undefined}
        usageAsOf={usageData?.usageDated ? usageData.usageAsOf : undefined}
        authMatrix={authMatrix}
        keysLoading={false}
        keysLoadFailed={keysState.showError}
        endpoints={endpoints}
        claudeCodeEnabled={claudeCodeEnabled}
        surfaces={surfaces}
        onSurfacesChanged={() => { refreshKeys(); }}
        localeTag={localeTag}
        newName={newName}
        creating={creating}
        newKey={newKey}
        copied={copied}
        rotationSecret={rotationSecret}
        rotationCopied={rotationCopied}
        filteredModels={filteredModels}
        planModels={models}
        modelsLoading={modelsState.showSkeleton && !modelsState.data && !cachedModels}
        // Only announce progress on a retry after failure — quiet warm revisits stay silent.
        modelsRefreshing={modelsState.refreshing && modelsState.showError && (modelsState.data !== undefined || cachedModels !== null)}
        modelsLoadFailed={modelsState.showError}
        modelCount={models.length}
        // `readSessionListCache` answers `null`, not `undefined`, when it has
        // nothing — comparing against `undefined` made a failed cold load look
        // like a successfully-read empty catalog.
        hasModelData={modelsState.data !== undefined || cachedModels !== null}
        modelQuery={modelQuery}
        copiedModelId={copiedModelId}
        modelTests={modelTests}
        onNewNameChange={setNewName}
        onCreate={() => { void handleCreate(); }}
        onDismissNewKey={() => setNewKey(null)}
        onCopyKey={() => { void copyKey(); }}
        onDelete={handleDelete}
        onRevealKey={handleReveal}
        onRename={handleRename}
        {...(isConnectedRuntime() ? {
          // Key rotation is a connected-client operation: it swaps the data key this
          // machine uses against its hub, with a commit/abort handshake the hub arbitrates.
          // A standalone install has no hub to rotate against, so offering the control
          // there advertises remote hub to someone who never enabled it — and the buttons
          // would drive a handshake with nothing on the other end.
          onRotationStart: handleRotationStart,
          onRotationCommit: (id: string, rotationId: string) => finishRotation(id, rotationId, "commit"),
          onRotationAbort: (id: string, rotationId: string) => finishRotation(id, rotationId, "abort"),
          onCopyRotationSecret: () => { void copyRotationSecret(); },
          onDismissRotationSecret: () => setRotationSecret(null),
        } : {})}
        onModelQueryChange={modelPanel.setModelQuery}
        onCopyModelId={(modelId) => { void modelPanel.copyModelId(modelId); }}
        onTestModel={(model, protocol) => { void modelPanel.testModel(model, protocol); }}
        onRetryModels={() => { refreshModels({ forceLoading: true }); }}
        canTestModels={newKey !== null}
        sourceLabel={modelPanel.sourceLabel}
        protocolLabel={modelPanel.protocolLabel}
          />
        </>
      )}
    </section>
  );
}
