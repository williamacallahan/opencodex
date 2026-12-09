import { useEffect, useState } from "react";
import type { ApiKeyEntry } from "../../pages/api-keys-utils";

export interface ApiKeyDetailOptions {
  keys: ApiKeyEntry[];
  rotationSecret: { id: string; key: string; rotationId: string } | null;
  onDelete: (id: string) => Promise<boolean>;
  onRename: (id: string, name: string) => Promise<boolean>;
  onRotationStart?: (id: string) => Promise<boolean>;
  onRotationCommit?: (id: string, rotationId: string) => Promise<boolean>;
  onRotationAbort?: (id: string, rotationId: string) => Promise<boolean>;
}

/** Selection, delete confirmation, rename and rotation state for the key detail pane. */
export function useApiKeyDetail({
  keys, rotationSecret, onDelete, onRename, onRotationStart, onRotationCommit, onRotationAbort,
}: ApiKeyDetailOptions) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** Armed after a short delay so a double-click / retained focus cannot confirm immediately. */
  const [confirmArmed, setConfirmArmed] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [renamePending, setRenamePending] = useState(false);
  /** Scoped to the open editor: a page-level banner outlives the key it is about
   *  and can end up attached to whichever key the user selects next. */
  const [renameFailed, setRenameFailed] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const [rotationPending, setRotationPending] = useState(false);
  const [rotationFailed, setRotationFailed] = useState(false);
  const [rotationCopyFailed, setRotationCopyFailed] = useState(false);
  // Fallback "copied" badge for when the host shows the one-time secret without
  // wiring onCopyRotationSecret — records the copied rotation's id so a fresh
  // secret does not inherit the badge.
  const [rotationCopyFallbackId, setRotationCopyFallbackId] = useState<string | null>(null);

  const selected = selectedId ? (keys.find(k => k.id === selectedId) ?? null) : null;
  const selectedRotationId = selected
    ? (rotationSecret?.id === selected.id ? rotationSecret.rotationId : selected.pendingRotation?.id)
    : undefined;
  // A pending rotation keeps the section up no matter which handlers are wired:
  // the pending/expiry notice is status, not an action, and hiding it would
  // leave the user unable to tell a rotation is in flight — or strand a
  // revealed one-time secret. Only an idle key still needs a callable start.
  // Buttons inside keep their own per-handler gating.
  const rotationEnabled = selectedRotationId !== undefined || Boolean(onRotationStart);
  const mutationPending = deleting || renamePending || rotationPending;

  // When the host did not wire a copy handler, the one-time secret still needs
  // a way off the screen — a disabled button would strand it. Falls back to a
  // direct clipboard write; the secret is shown once, so a failed write must
  // say so instead of leaving the button to imply it copied.
  const copyRotationSecretFallback = () => {
    const secret = rotationSecret;
    if (!secret) return;
    const write = navigator.clipboard?.writeText?.(secret.key);
    if (!write) {
      setRotationCopyFailed(true);
      return;
    }
    void write.then(() => {
      setRotationCopyFailed(false);
      setRotationCopyFallbackId(secret.rotationId);
      window.setTimeout(() => setRotationCopyFallbackId(null), 2000);
    }).catch(() => {
      setRotationCopyFailed(true);
    });
  };

  const runRotation = async (operation: "start" | "commit" | "abort") => {
    if (!selected || rotationPending) return;
    setRotationPending(true);
    setRotationFailed(false);
    try {
      const rotationId = selectedRotationId;
      const ok = operation === "start"
        ? (await onRotationStart?.(selected.id)) ?? false
        : rotationId
          ? (await (operation === "commit" ? onRotationCommit : onRotationAbort)?.(selected.id, rotationId)) ?? false
          : false;
      if (!ok) setRotationFailed(true);
    } finally {
      setRotationPending(false);
    }
  };

  const clearDeleteConfirm = () => {
    setConfirmDelete(false);
    setConfirmArmed(false);
  };

  const showOverview = () => {
    setSelectedId(null);
    clearDeleteConfirm();
    setRenaming(false);
    setRenameFailed(false);
    setDeleteFailed(false);
  };

  useEffect(() => {
    // Every path that closes confirmation goes through clearDeleteConfirm(), which
    // already resets confirmArmed, so resetting again here was a redundant cascade.
    if (!confirmDelete) return;
    const timer = window.setTimeout(() => setConfirmArmed(true), 300);
    return () => window.clearTimeout(timer);
  }, [confirmDelete]);

  const handleRequestDelete = () => {
    if (!selected) return;
    setConfirmDelete(true);
  };

  const handleConfirmDelete = async () => {
    if (!selected || !confirmArmed || deleting) return;
    setDeleting(true);
    setDeleteFailed(false);
    try {
      // Navigate only on a real deletion. Clearing the selection first meant a
      // failure surfaced as a page-level banner detached from the key it was
      // about, with the pane already gone.
      if (await onDelete(selected.id)) {
        clearDeleteConfirm();
        setSelectedId(null);
      } else {
        setDeleteFailed(true);
      }
    } finally {
      setDeleting(false);
    }
  };

  const startRename = () => {
    if (!selected) return;
    setRenameDraft(selected.name);
    setRenameFailed(false);
    setRenaming(true);
  };

  const submitRename = async () => {
    if (!selected || renamePending) return;
    const next = renameDraft.trim();
    if (!next || next === selected.name) {
      setRenaming(false);
      return;
    }
    setRenamePending(true);
    setRenameFailed(false);
    try {
      // Pessimistic: a failure keeps the form and the draft, because retyping a
      // name the user already typed is the rudest possible recovery.
      if (await onRename(selected.id, next)) setRenaming(false);
      else setRenameFailed(true);
    } finally {
      setRenamePending(false);
    }
  };

  /** Opens the detail pane for a key with every transient editor state cleared. */
  const selectKey = (id: string) => {
    setSelectedId(id);
    clearDeleteConfirm();
    setRenaming(false);
    setRenameFailed(false);
    setDeleteFailed(false);
  };

  return {
    selected, selectedRotationId, rotationEnabled, mutationPending,
    confirmDelete, confirmArmed, deleting, deleteFailed,
    renaming, renameDraft, setRenameDraft, setRenaming, renamePending, renameFailed,
    rotationPending, rotationFailed, rotationCopyFailed, rotationCopyFallbackId,
    copyRotationSecretFallback, runRotation, clearDeleteConfirm, showOverview, selectKey,
    handleRequestDelete, handleConfirmDelete, startRename, submitRename,
  };
}
