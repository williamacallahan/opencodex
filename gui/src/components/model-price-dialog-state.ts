import type { TKey } from "../i18n/shared";
import {
  EMPTY_CUSTOM, EMPTY_RATES,
  type CustomDraft, type InvalidField, type PricingMode, type RateDraft, type RateField,
} from "./model-price-cost";

export type PricePhase = "loading" | "loadFailed" | "ready" | "saving" | "unknown" | "refreshing" | "refreshFailed";

/** Everything the price dialog edits or reports; each action is one whole transition. */
export type PriceDialogState = {
  phase: PricePhase;
  draft: RateDraft;
  pricingMode: PricingMode;
  customDraft: CustomDraft;
  hasOverride: boolean;
  errorKey: TKey | null;
  invalidField: InvalidField | null;
  recovered: boolean;
};

export type PriceDialogAction =
  | { type: "loaded"; rates: RateDraft; mode: PricingMode; custom: CustomDraft; hasOverride: boolean; recovered: boolean }
  | { type: "loadFailed"; recover: boolean }
  | { type: "reloadStarted" }
  | { type: "mutationStarted"; refreshing: boolean }
  | { type: "receiptConfirmed" }
  | { type: "mutationFailed"; confirmed: boolean }
  | { type: "draftRejected"; field: InvalidField; errorKey: TKey }
  | { type: "rateEdited"; field: RateField; value: string }
  | { type: "modeChosen"; mode: PricingMode }
  | { type: "thresholdEdited"; value: string }
  | { type: "comparisonChosen"; value: CustomDraft["comparison"] }
  | { type: "customRateEdited"; field: RateField; value: string };

export const INITIAL_PRICE_DIALOG_STATE: PriceDialogState = {
  phase: "loading",
  draft: EMPTY_RATES,
  pricingMode: "automatic",
  customDraft: EMPTY_CUSTOM,
  hasOverride: false,
  errorKey: null,
  invalidField: null,
  recovered: false,
};

export function priceDialogReducer(state: PriceDialogState, action: PriceDialogAction): PriceDialogState {
  switch (action.type) {
    case "loaded":
      return {
        ...state,
        draft: action.rates,
        pricingMode: action.mode,
        customDraft: action.custom,
        hasOverride: action.hasOverride,
        errorKey: null,
        invalidField: null,
        // This read recovers an editable snapshot, not ordering against an earlier
        // request still running on the server or writes from another client.
        recovered: action.recovered,
        phase: "ready",
      };
    case "loadFailed":
      return {
        ...state,
        phase: action.recover ? "unknown" : "loadFailed",
        errorKey: action.recover ? "pricing.override.recoveryFailed" : "pricing.override.loadFailed",
      };
    case "reloadStarted":
      return { ...state, phase: "loading", errorKey: null };
    case "mutationStarted":
      return { ...state, phase: action.refreshing ? "refreshing" : "saving", errorKey: null, invalidField: null };
    case "receiptConfirmed":
      return { ...state, phase: "refreshing" };
    case "mutationFailed":
      return {
        ...state,
        phase: action.confirmed ? "refreshFailed" : "unknown",
        errorKey: action.confirmed ? "pricing.override.refreshFailed" : "pricing.override.outcomeUnknown",
      };
    case "draftRejected":
      return { ...state, invalidField: action.field, errorKey: action.errorKey };
    case "rateEdited":
      return {
        ...state,
        draft: {
          ...state.draft,
          cacheRead: state.draft.cacheRead || "0",
          cacheWrite: state.draft.cacheWrite || "0",
          [action.field]: action.value,
        },
        errorKey: null,
        invalidField: null,
      };
    case "modeChosen":
      return { ...state, pricingMode: action.mode, errorKey: null, invalidField: null };
    case "thresholdEdited":
      return { ...state, customDraft: { ...state.customDraft, threshold: action.value }, errorKey: null, invalidField: null };
    case "comparisonChosen":
      return { ...state, customDraft: { ...state.customDraft, comparison: action.value } };
    case "customRateEdited":
      return {
        ...state,
        customDraft: { ...state.customDraft, [action.field]: action.value },
        errorKey: null,
        invalidField: null,
      };
  }
}
