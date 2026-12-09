import type { Dispatch } from "react";
import { readJsonOrThrow } from "../fetch-json";
import type { TFn } from "../i18n/shared";
import type { DesktopProfile } from "./claude-desktop-roles";
import { normalizeVisibility, type DesktopVisibility } from "./claude-desktop-visibility";
import { cloneProfile, type DesktopMode, type PendingAction } from "./claude-desktop-model";
import type { DesktopAction } from "./claude-desktop-state";

interface SaveContext {
  apiBase: string;
  profile: DesktopProfile | null;
  visibility: DesktopVisibility | null;
  selectedMode: DesktopMode;
  pending: PendingAction;
  dispatch: Dispatch<DesktopAction>;
  refreshStatus: () => unknown;
  t: TFn;
}

/** Writes the draft profile and, when asked, applies it to Claude Desktop in the selected mode. */
export function claudeDesktopSaver({ apiBase, profile, visibility, selectedMode, pending, dispatch, refreshStatus, t }: SaveContext) {
  return async (applyAfter: boolean) => {
    if (!profile || pending) return;
    dispatch({ type: "pending-set", pending: "save" });
    dispatch({ type: "message-set", message: null });
    try {
      const response = await fetch(`${apiBase}/api/claude-desktop`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profile, visibility: normalizeVisibility(visibility) }),
      });
      await readJsonOrThrow<{ error?: string }>(response, t("claudeDesktop.saveFailed"));
      dispatch({ type: "saved", profile: cloneProfile(profile), visibility: normalizeVisibility(visibility) });

      if (applyAfter) {
        dispatch({ type: "pending-set", pending: "apply" });
        const applyResponse = await fetch(`${apiBase}/api/claude-desktop/apply`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: selectedMode }),
        });
        const applyBody = await readJsonOrThrow<{ error?: string; saved?: boolean; warning?: string }>(
          applyResponse,
          t("claudeDesktop.applyFailed"),
        );
        // Partial success: Desktop WAS written, but the applied marker did not
        // persist, so the saved-vs-applied strip will read stale. Say so rather
        // than showing the clean success the user did not get.
        if (applyBody?.saved === false) {
          dispatch({ type: "message-set", message: { tone: "warn", text: t("claudeDesktop.appliedMarkerUnsaved") } });
          dispatch({ type: "announced", announcement: t("claudeDesktop.appliedMarkerUnsaved") });
        } else {
          dispatch({ type: "message-set", message: { tone: "ok", text: t("claudeDesktop.savedApplied") } });
          dispatch({ type: "announced", announcement: t("claudeDesktop.savedAppliedAnnounce") });
        }
        dispatch({ type: "mode-chosen", mode: null });
      } else {
        dispatch({ type: "message-set", message: { tone: "ok", text: t("claudeDesktop.saved") } });
        dispatch({ type: "announced", announcement: t("claudeDesktop.savedAnnounce") });
      }
      // Apply/save change the bar tone; do not wait for the 5s poll or the strip flips late.
      void refreshStatus();
    } catch (error) {
      const text = error instanceof Error ? error.message : t("claudeDesktop.updateFailed");
      dispatch({ type: "message-set", message: { tone: "err", text } });
      dispatch({ type: "announced", announcement: text });
    } finally {
      dispatch({ type: "pending-set", pending: null });
    }
  };
}
