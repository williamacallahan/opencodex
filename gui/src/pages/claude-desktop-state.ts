import { assignFamily, type DesktopProfile, type Family } from "./claude-desktop-roles";
import type { DesktopVisibility } from "./claude-desktop-visibility";
import type { DesktopMode, PendingAction, seedDesktop } from "./claude-desktop-model";

export interface DesktopMessage {
  tone: "ok" | "err" | "warn";
  text: string;
}

export interface DesktopPageState {
  profile: DesktopProfile | null;
  savedProfile: DesktopProfile | null;
  destinations: Record<string, Family>;
  /** Desktop list membership (#7702). undefined = no draft yet, follow the loaded response. */
  visibility: DesktopVisibility | null | undefined;
  savedVisibility: DesktopVisibility | null | undefined;
  collapsedFamilies: Set<string>;
  message: DesktopMessage | null;
  announcement: string;
  pending: PendingAction;
  /**
   * The mode the user wants the next apply to use. null = follow whatever /status reports
   * (gateway by default), so a page load never silently changes an existing install.
   */
  chosenMode: DesktopMode | null;
}

export type DesktopAction =
  | {
    type: "loaded";
    profile: DesktopProfile;
    savedProfile: DesktopProfile;
    visibility: DesktopVisibility | null;
    destinations: Record<string, Family>;
    /** null keeps the user's folds; a set replaces them (load-time default with no stored preference). */
    collapsedFamilies: Set<string> | null;
  }
  | { type: "profile-edited"; update: (current: DesktopProfile) => DesktopProfile }
  | { type: "profile-imported"; profile: DesktopProfile }
  | { type: "visibility-edited"; visibility: DesktopVisibility | null }
  | { type: "destination-chosen"; route: string; family: Family }
  | { type: "model-moved"; route: string; family: Family; makeDefault: boolean; announcement: string }
  | { type: "families-folded"; collapsedFamilies: Set<string> }
  | { type: "saved"; profile: DesktopProfile; visibility: DesktopVisibility | null }
  | { type: "message-set"; message: DesktopMessage | null }
  | { type: "announced"; announcement: string }
  | { type: "pending-set"; pending: PendingAction }
  | { type: "mode-chosen"; mode: DesktopMode | null };

export function initialDesktopState(
  cached: ReturnType<typeof seedDesktop>,
  collapsedFamilies: Set<string>,
): DesktopPageState {
  return {
    profile: cached.profile,
    savedProfile: cached.savedProfile,
    destinations: cached.destinations,
    visibility: undefined,
    savedVisibility: undefined,
    collapsedFamilies,
    message: null,
    announcement: "",
    pending: null,
    chosenMode: null,
  };
}

export function desktopReducer(state: DesktopPageState, action: DesktopAction): DesktopPageState {
  switch (action.type) {
    case "loaded":
      return {
        ...state,
        profile: action.profile,
        savedProfile: action.savedProfile,
        visibility: action.visibility,
        savedVisibility: action.visibility,
        destinations: action.destinations,
        collapsedFamilies: action.collapsedFamilies ?? state.collapsedFamilies,
      };
    case "profile-edited":
      return state.profile ? { ...state, profile: action.update(state.profile) } : state;
    case "profile-imported":
      return { ...state, profile: action.profile };
    case "visibility-edited":
      return { ...state, visibility: action.visibility };
    case "destination-chosen":
      return { ...state, destinations: { ...state.destinations, [action.route]: action.family } };
    case "model-moved":
      return {
        ...state,
        profile: state.profile && assignFamily(state.profile, action.route, action.family, action.makeDefault),
        destinations: { ...state.destinations, [action.route]: action.family },
        announcement: action.announcement,
      };
    case "families-folded":
      return { ...state, collapsedFamilies: action.collapsedFamilies };
    case "saved":
      return { ...state, savedProfile: action.profile, savedVisibility: action.visibility };
    case "message-set":
      return { ...state, message: action.message };
    case "announced":
      return { ...state, announcement: action.announcement };
    case "pending-set":
      return { ...state, pending: action.pending };
    case "mode-chosen":
      return { ...state, chosenMode: action.mode };
  }
}
