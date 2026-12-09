import { useState, type RefObject } from "react";
import type { ProviderDraftStore } from "../../provider-workspace/target-drafts";
import { UnsavedLeaveDialog } from "./ProviderDialogs";
import type { ProviderDetailTab } from "./ProviderDetailTabs";

export type PendingSettingsLeave = { next: ProviderDetailTab | "deselect"; targetKey: string };

/** Asks whether to save, discard or keep the Settings draft before the user leaves the Settings tab. */
export default function ProviderSettingsLeaveDialog({
  pending, settingsTargetKey, providerName, draftStore, discardRef, saveRef, onClose, onLeave,
}: {
  pending: PendingSettingsLeave;
  settingsTargetKey: string;
  providerName: string;
  draftStore: ProviderDraftStore;
  discardRef: RefObject<(() => void) | null>;
  saveRef: RefObject<(() => Promise<boolean>) | null>;
  onClose: () => void;
  onLeave: (next: PendingSettingsLeave["next"]) => void;
}) {
  const [leaveSaving, setLeaveSaving] = useState(false);
  return (
    <UnsavedLeaveDialog
      saving={leaveSaving}
      onCancel={() => { if (!leaveSaving) onClose(); }}
      onDiscard={() => {
        if (leaveSaving) return;
        onClose();
        // The confirmation belongs to the target that opened it. A stale confirmation
        // must not clear the new target's draft or navigate under it.
        if (pending.targetKey !== settingsTargetKey) return;
        // Discard means the parked draft must not come back when Settings is reopened.
        if (discardRef.current) discardRef.current();
        else draftStore.clear(pending.targetKey, providerName);
        onLeave(pending.next);
      }}
      onSave={() => {
        void (async () => {
          if (leaveSaving) return;
          if (pending.targetKey !== settingsTargetKey) {
            onClose();
            return;
          }
          setLeaveSaving(true);
          try {
            const ok = await saveRef.current?.() ?? false;
            if (!ok) return;
            onClose();
            onLeave(pending.next);
          } finally {
            setLeaveSaving(false);
          }
        })();
      }}
    />
  );
}
