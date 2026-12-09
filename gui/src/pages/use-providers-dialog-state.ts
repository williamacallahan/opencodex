import { useState } from "react";
import type { AddProviderIntent } from "../components/provider-workspace/ProviderWorkspaceShell";

/** Open/closed state of the Providers page dialogs and the confirmations that must not outlive their target. */
export function useProvidersDialogState(draftTargetKey: string) {
  const [adding, setAdding] = useState(false);
  const [addIntent, setAddIntent] = useState<AddProviderIntent | null>(null);
  const [removeConfirmName, setRemoveConfirmName] = useState<string | null>(null);
  // A destructive confirmation belongs to the target that opened it. Close it when the
  // logical target changes so the next confirm cannot delete a same-named provider on
  // the new server.
  const [removeConfirmIdentity, setRemoveConfirmIdentity] = useState(draftTargetKey);
  if (removeConfirmIdentity !== draftTargetKey) {
    setRemoveConfirmIdentity(draftTargetKey);
    setRemoveConfirmName(null);
  }
  /** ChatGPT/Codex login from Add Provider → Accounts (uses /api/codex-auth, not /api/oauth). */
  const [codexLoginOpen, setCodexLoginOpen] = useState(false);
  // `accountId` rides along so acknowledging the warning continues the SAME operation.
  // Without it, a reauth that reached the modal would resume as a plain login and target
  // the active account instead of the one the user clicked.
  const [oauthTosPending, setOauthTosPending] = useState<
    { provider: string; addAccount: boolean; accountId?: string } | null
  >(null);
  return {
    adding, setAdding, addIntent, setAddIntent, removeConfirmName, setRemoveConfirmName,
    codexLoginOpen, setCodexLoginOpen, oauthTosPending, setOauthTosPending,
  };
}
