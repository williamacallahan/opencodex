import { routingProfileDraftFromDto, type ModelOption, type RoutingProfileDraft, type RoutingProfileDto } from "../routing-profile-editor-data";
import type { Analytics, LabCatalogSuiteOption } from "./routing-profile-data";

export interface RoutingPageState {
  profiles: RoutingProfileDto[];
  loaded: boolean;
  analytics: Analytics | null;
  providerNames: string[];
  models: ModelOption[];
  loadError: string;
  selected: RoutingProfileDto | null;
  draft: RoutingProfileDraft | null;
  status: { message: string; ok: boolean } | null;
  saving: boolean;
  catalogSuites: LabCatalogSuiteOption[];
  catalogError: boolean;
}

export type RoutingPageAction =
  | { type: "load-started" }
  | {
    type: "loaded";
    profiles: RoutingProfileDto[];
    selected: RoutingProfileDto | null;
    analytics: Analytics | null;
    providerNames: string[];
    models: ModelOption[];
    /** null when the lab catalog could not be read. */
    catalogSuites: LabCatalogSuiteOption[] | null;
  }
  | { type: "load-failed"; error: string }
  | { type: "profile-selected"; profile: RoutingProfileDto | null }
  | { type: "draft-started"; draft: RoutingProfileDraft }
  | { type: "draft-edited"; update: (current: RoutingProfileDraft) => RoutingProfileDraft }
  | { type: "edit-cancelled" }
  | { type: "status-set"; status: RoutingPageState["status"] }
  | { type: "saving-set"; saving: boolean };

export const INITIAL_ROUTING_STATE: RoutingPageState = {
  profiles: [],
  loaded: false,
  analytics: null,
  providerNames: [],
  models: [],
  loadError: "",
  selected: null,
  draft: null,
  status: null,
  saving: false,
  catalogSuites: [],
  catalogError: false,
};

export function routingPageReducer(state: RoutingPageState, action: RoutingPageAction): RoutingPageState {
  switch (action.type) {
    case "load-started":
      return { ...state, loaded: false, loadError: "" };
    case "loaded":
      return {
        ...state,
        profiles: action.profiles,
        loaded: true,
        selected: action.selected,
        draft: action.selected ? routingProfileDraftFromDto(action.selected) : null,
        analytics: action.analytics,
        providerNames: action.providerNames,
        models: action.models,
        catalogSuites: action.catalogSuites ?? [],
        catalogError: action.catalogSuites === null,
      };
    case "load-failed":
      return { ...state, loadError: action.error };
    case "profile-selected":
      return {
        ...state,
        selected: action.profile,
        draft: action.profile ? routingProfileDraftFromDto(action.profile) : null,
        status: null,
      };
    case "draft-started":
      return { ...state, selected: null, draft: action.draft, status: null };
    case "draft-edited":
      return state.draft ? { ...state, draft: action.update(state.draft) } : state;
    case "edit-cancelled":
      return state.selected
        ? { ...state, draft: routingProfileDraftFromDto(state.selected), status: null }
        : state;
    case "status-set":
      return { ...state, status: action.status };
    case "saving-set":
      return { ...state, saving: action.saving };
  }
}
