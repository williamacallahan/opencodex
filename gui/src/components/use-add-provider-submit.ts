import type { Dispatch } from "react";
import { useT } from "../i18n/shared";
import { buildProviderPostBody, isReservedCodexForwardPreset, type ProviderPayload } from "../provider-payload";
import { resolvedBaseUrlForChoice } from "../base-url-choice";
import { isApiTargetCaptureCurrent, targetFetch, type ApiTargetCapture } from "../api";
import type { AddProviderModalAction, AddProviderModalState } from "./add-provider-modal-reducer";

/** Validates the add-provider form and POSTs it to the target the modal opened under. */
export function useAddProviderSubmit({ apiBase, renderCapture, renderedTargetKey, state, dispatch, onAdded }: {
  apiBase: string;
  renderCapture: ApiTargetCapture;
  renderedTargetKey: string;
  state: AddProviderModalState;
  dispatch: Dispatch<AddProviderModalAction>;
  onAdded: (name: string) => void;
}) {
  const t = useT();
  const { preset, form, endpointChoice } = state;

  return async () => {
    if (!form) return;
    if (renderedTargetKey !== renderCapture.targetKey) {
      dispatch({ type: "set-error", error: t("prov.targetChanged") });
      return;
    }
    const reserved = preset ? isReservedCodexForwardPreset(preset) : false;
    const resolvedBaseUrl = preset?.baseUrlChoices?.length
      ? resolvedBaseUrlForChoice(preset.baseUrlChoices, endpointChoice, form.baseUrl)
      : form.baseUrl.trim();
    if (!reserved && !form.name.trim()) { dispatch({ type: "set-error", error: t("modal.nameRequired") }); return; }
    if (!reserved && !resolvedBaseUrl) { dispatch({ type: "set-error", error: t("modal.baseUrlRequired") }); return; }
    if (!reserved && /\{[^}]*\}/.test(resolvedBaseUrl)) { dispatch({ type: "set-error", error: t("modal.baseUrlPlaceholderError") }); return; }
    const submitForm = { ...form, baseUrl: resolvedBaseUrl };
    let postBody: { name: string; provider: ProviderPayload };
    try {
      postBody = buildProviderPostBody(preset ?? { id: "custom" }, submitForm);
    } catch {
      dispatch({ type: "set-error", error: t("modal.invalidPreset") });
      return;
    }

    dispatch({ type: "set-saving", saving: true });
    dispatch({ type: "set-error", error: "" });
    try {
      const res = await targetFetch(renderCapture, `${apiBase}/api/providers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(postBody),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({})) as { error?: string };
        dispatch({
          type: "set-error",
          error: d.error === "target_changed"
            ? t("prov.targetChanged")
            : (d.error || t("modal.failedStatus", { status: res.status })),
        });
        return;
      }
      // The POST belongs to the target that opened this modal. A completion after a
      // switch must not select the provider or show its notice on the new target.
      if (!isApiTargetCaptureCurrent(renderCapture)) {
        dispatch({ type: "set-error", error: t("prov.targetChanged") });
        return;
      }
      onAdded(postBody.name);
    } catch {
      dispatch({ type: "set-error", error: t("modal.networkError") });
    } finally {
      dispatch({ type: "set-saving", saving: false });
    }
  };
}
