/**
 * The key list, as a table (devlog 260802/020, revised after the maintainer asked
 * for a top strip instead of a side rail).
 *
 * This replaces the workspace rail. A rail and a content pane were two vertical
 * bands competing for the same width; a table is also the better surface for what
 * these rows are, which is comparative — requests and last-used sort, a rail does
 * not. Selecting a row opens the existing detail pane.
 *
 * Every row carries its own delete control, visible at rest. When the table
 * replaced the rail, delete survived only inside the detail pane, behind a name
 * that did not read as a link — operators hovered the row, found nothing, and
 * concluded a key could not be removed. A hover-only control would repeat that on
 * touch screens, so it stays on screen.
 */
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { useT } from "../../i18n/shared";
import type { ApiKeyEntry, RevealKeyResult } from "../../pages/api-keys-utils";
import type { UsageReadMetadata } from "../../usage-summary-resource";
import { UsageIncompleteNotice } from "../usage-incomplete-notice";
import { Notice } from "../../ui";
import { isStandaloneRuntime, standaloneApiTargets } from "../../api-targets";
import { ConnectPairingForm } from "../../connect-pairing";
import { ApiKeysListRow } from "./ApiKeysListRow";
import { INITIAL_KEY_REVEAL_STATE, keyRevealReducer } from "./api-key-reveal-state";
import { useKeyDisclosure, type DisclosureResetReason } from "../../use-key-disclosure";

export default function ApiKeysListPanel({
  keys,
  keysLoading,
  keysLoadFailed,
  attributionSince,
  usageMetadata,
  usageAsOf,
  localeTag,
  apiBase,
  active = true,
  onPairingStart,
  busy,
  onSelect,
  onDelete,
  onReveal,
}: {
  keys: ApiKeyEntry[];
  keysLoading: boolean;
  keysLoadFailed: boolean;
  /** Absent means nothing is attributable yet — different from a counter reading zero. */
  attributionSince?: string;
  usageMetadata?: UsageReadMetadata;
  /** Set when the counts are dated: the time they were read. */
  usageAsOf?: string;
  localeTag?: string;
  /** Management API origin a reveal denial pairs this dashboard against. */
  apiBase: string;
  active?: boolean;
  onPairingStart?: () => void;
  /** A mutation is in flight; its result is bound to one key, so navigation waits. */
  busy: boolean;
  onSelect: (id: string) => void;
  /** Resolves true only when the key is really gone. */
  onDelete?: (id: string) => Promise<boolean>;
  /** The reveal outcome: the full key, a standing refusal, or a transient failure. */
  onReveal?: (id: string) => Promise<RevealKeyResult>;
}) {
  const t = useT();
  const [reveal, dispatch] = useReducer(keyRevealReducer, INITIAL_KEY_REVEAL_STATE);
  const copiedTimer = useRef<number | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [confirmArmed, setConfirmArmed] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteFailedId, setDeleteFailedId] = useState<string | null>(null);
  const pendingReveal = useRef<string | null>(null);
  const clearDisclosure = useCallback((reason: DisclosureResetReason) => {
    const interrupted = pendingReveal.current;
    pendingReveal.current = null;
    dispatch({ type: "clear", reason, interrupted });
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = null;
  }, []);
  const disclosure = useKeyDisclosure(apiBase, active, clearDisclosure);

  // Same 300ms fuse as the detail pane: the click that opened the confirmation
  // must not be able to land on the button that replaced it.
  useEffect(() => {
    if (!confirmId) return;
    const timer = window.setTimeout(() => setConfirmArmed(true), 300);
    return () => window.clearTimeout(timer);
  }, [confirmId]);

  // A revealed value belongs to one version of a row. Rotation keeps the id and
  // changes the key, so a value is shown only while it still extends the prefix
  // the server currently lists; a key deleted while its reveal was in flight
  // never gets its value back.
  const deletedIds = useRef(new Set<string>());
  const currentReveal = (k: ApiKeyEntry): string | undefined => {
    const value = reveal.revealed[k.id];
    return value !== undefined && value.startsWith(k.prefix.replace(/\.\.\.$/, "")) ? value : undefined;
  };

  const rowLocked = busy || deletingId !== null;

  // The same gate RemoteLink applies to its local-pairing offer: only the
  // literal same-origin loopback transport the standalone grant mint accepts.
  // An alias URL does not reveal the configured bind host, so never invent
  // a recovery URL from it; keep the generic denial guidance.
  const localPairingTarget = standaloneApiTargets(apiBase).shared;
  const canPairLocally = isStandaloneRuntime()
    && window.location.protocol === "http:"
    && ["127.0.0.1", "[::1]"].includes(window.location.hostname)
    && localPairingTarget.serverOrigin === window.location.origin;

  const toggleReveal = async (k: ApiKeyEntry) => {
    const generation = disclosure.generation.current;
    if (!disclosure.current(generation)) return;
    const id = k.id;
    dispatch({ type: "revealRequested" });
    if (currentReveal(k) !== undefined) {
      dispatch({ type: "hide", id });
      return;
    }
    if (!onReveal || reveal.pendingId) return;
    pendingReveal.current = id;
    dispatch({ type: "revealPending", id });
    try {
      const result = await onReveal(id);
      if (!disclosure.current(generation) || deletedIds.current.has(id)) return;
      if (result.ok) dispatch({ type: "revealed", id, key: result.key });
      else if (result.kind === "denied") {
        disclosure.invalidate();
        onPairingStart?.();
        dispatch({ type: "denied", id });
      }
      else dispatch({ type: "failed", id });
    } catch {
      if (disclosure.current(generation)) dispatch({ type: "failed", id });
    } finally {
      if (disclosure.current(generation)) {
        pendingReveal.current = null;
        dispatch({ type: "revealSettled" });
      }
    }
  };

  const copyFailed = (id: string) => {
    dispatch({ type: "copyFailed", id });
  };

  const copyKey = (id: string, value: string) => {
    const generation = disclosure.generation.current;
    if (!disclosure.current(generation)) return;
    dispatch({ type: "copyRequested" });
    let write: Promise<void> | undefined;
    try {
      write = navigator.clipboard?.writeText?.(value);
    } catch {
      write = undefined;
    }
    if (!write) {
      copyFailed(id);
      return;
    }
    write.then(() => {
      if (!disclosure.current(generation) || deletedIds.current.has(id)) return;
      dispatch({ type: "copied", id });
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => {
        dispatch({ type: "copyExpired", id });
        copiedTimer.current = null;
      }, 2000);
    }, () => { if (disclosure.current(generation)) copyFailed(id); });
  };

  useEffect(() => () => {
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
  }, []);

  const confirmDelete = async (id: string) => {
    if (!onDelete || !confirmArmed || deletingId) return;
    setDeletingId(id);
    setDeleteFailedId(null);
    try {
      if (await onDelete(id)) {
        deletedIds.current.add(id);
        setConfirmId(null);
        setConfirmArmed(false);
        dispatch({ type: "hide", id });
      } else {
        setDeleteFailedId(id);
      }
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="panel api-panel awi-keylist-panel" aria-busy={keysLoading}>
      <div className="api-panel-head">
        <h3 className="panel-title">
          {keysLoading ? t("api.activeKeysLoading") : t("api.activeKeys", { count: keys.length })}
        </h3>
      </div>

      <UsageIncompleteNotice data={usageMetadata} />
      {reveal.deniedId !== null && (
        <>
          <Notice tone="warn">{t("api.key.revealDenied")}</Notice>
          {/* Pairing authorizes the browser, but never discloses a value itself. */}
          {canPairLocally && (
            <ConnectPairingForm
              local
              target={localPairingTarget}
              onPairingStart={() => {
                disclosure.invalidate();
                onPairingStart?.();
              }}
              onConnected={() => {
                disclosure.invalidate();
                onPairingStart?.();
                dispatch({ type: "denialCleared" });
              }}
            />
          )}
        </>
      )}
      {keysLoading ? (
        <div className="api-active-keys-skeleton" role="status" aria-label={t("common.loading")} />
      ) : keys.length === 0 ? (
        // Two different sentences: a catalog we could not read is not an empty one.
        <p className="muted small">{keysLoadFailed ? t("api.keysLoadFailed") : t("api.noKeys")}</p>
      ) : (
        <div className="tbl-wrap">
          <table className="tbl awi-keylist-table">
            <thead>
              <tr>
                <th>{t("api.colName")}</th>
                <th>{t("api.colKey")}</th>
                <th>{t("api.attribution.requests7d")}</th>
                <th>{t("api.attribution.lastUsed")}</th>
                {onDelete && <th className="awi-keylist-actions-col"><span className="sr-only">{t("api.colActions")}</span></th>}
              </tr>
            </thead>
            <tbody>
              {keys.map(k => {
                return (
                  <ApiKeysListRow
                    key={k.id}
                    k={k}
                    full={currentReveal(k)}
                    confirming={confirmId === k.id}
                    rowLocked={rowLocked}
                    canReveal={onReveal !== undefined}
                    canDelete={onDelete !== undefined}
                    revealPending={reveal.pendingId === k.id}
                    revealFailed={reveal.failedId === k.id}
                    copied={reveal.copiedId === k.id}
                    copyFailed={reveal.copyFailedId === k.id}
                    deleteFailed={deleteFailedId === k.id}
                    confirmArmed={confirmArmed}
                    deleting={deletingId === k.id}
                    deleteBusy={deletingId !== null}
                    attributionSince={attributionSince}
                    usageAsOf={usageAsOf}
                    usageMetadata={usageMetadata}
                    localeTag={localeTag}
                    onSelect={onSelect}
                    onToggleReveal={k => { void toggleReveal(k); }}
                    onCopy={copyKey}
                    onConfirmDelete={id => { void confirmDelete(id); }}
                    onCancelConfirm={() => { setConfirmId(null); setConfirmArmed(false); setDeleteFailedId(null); }}
                    onStartConfirm={id => { setDeleteFailedId(null); setConfirmArmed(false); setConfirmId(id); }}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
