import { useMemo, useState, type MutableRefObject } from "react";
import { readJsonOrThrow } from "../fetch-json";
import type { TFn } from "../i18n/shared";
import type { ProviderModelGroup } from "../models-groups";
import { CUSTOM_OPTION, type ModelRow, type ProviderContextCapsResponse } from "./models-shared";

/** The context-window cap: its global value, the per-provider switches, and the custom editors. */
export function useModelContextCaps({
  apiBase, t, load, groups, contextCaps, contextCapValues, contextCapValue,
  setContextCaps, setContextCapValues, setContextCapValue, setBusy, busyRef, setStatus, setOk, publishFeedback,
}: {
  apiBase: string;
  t: TFn;
  load: (force?: boolean, signal?: AbortSignal) => Promise<boolean>;
  groups: ProviderModelGroup<ModelRow>[];
  contextCaps: Record<string, number>;
  contextCapValues: Record<string, number>;
  contextCapValue: number;
  setContextCaps: (caps: Record<string, number>) => void;
  setContextCapValues: (values: Record<string, number>) => void;
  setContextCapValue: (value: number) => void;
  setBusy: (busy: boolean) => void;
  busyRef: MutableRefObject<boolean>;
  setStatus: (status: string) => void;
  setOk: (ok: boolean) => void;
  publishFeedback: (ok: boolean, message: string) => void;
}) {
  const [customCap, setCustomCap] = useState("");
  const [showCustom, setShowCustom] = useState(false);
  const [providerCapCustomOpen, setProviderCapCustomOpen] = useState<Record<string, boolean>>({});
  const [providerCapCustomDraft, setProviderCapCustomDraft] = useState<Record<string, string>>({});

  const toggleProviderCap = async (provider: string) => {
    setBusy(true);
    busyRef.current = true;
    setStatus("");
    // Send the desired next state, not the current one: clicking the switch turns a
    // currently-unset cap on (enabled: true) and a currently-set cap off (enabled: false).
    const enabled = contextCaps[provider] === undefined;
    try {
      const r = await fetch(`${apiBase}/api/provider-context-caps`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, enabled }),
      });
      try {
        const data = await readJsonOrThrow<ProviderContextCapsResponse>(r, t("models.capSaveFailed"));
        setContextCaps(data?.caps ?? {});
        setContextCapValues(data?.values ?? data?.caps ?? {});
        setOk(true);
        setStatus(t("models.capApplied"));
        await load(true);
      } catch (e) {
        setOk(false);
        setStatus(e instanceof Error ? e.message : t("models.capSaveFailed"));
      }
    } catch {
      setOk(false); setStatus(t("models.networkError"));
    } finally {
      setBusy(false);
      busyRef.current = false;
    }
  };

  const putCap = async (body: Record<string, unknown>) => {
    setBusy(true);
    busyRef.current = true;
    setStatus("");
    try {
      const r = await fetch(`${apiBase}/api/provider-context-caps`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      try {
        const data = await readJsonOrThrow<ProviderContextCapsResponse>(r, t("models.capSaveFailed"));
        if (typeof data?.value === "number" && Number.isFinite(data.value) && data.value > 0) setContextCapValue(data.value);
        setContextCaps(data?.caps ?? {});
        setContextCapValues(data?.values ?? data?.caps ?? {});
        setOk(true);
        setStatus(t("models.capApplied"));
        await load(true);
      } catch (e) {
        setOk(false);
        setStatus(e instanceof Error ? e.message : t("models.capSaveFailed"));
      }
    } catch {
      setOk(false); setStatus(t("models.networkError"));
    } finally {
      setBusy(false);
      busyRef.current = false;
    }
  };

  const allCapped = useMemo(
    () => {
      // Cap aggregate counts routed providers only; the single native group has no cap
      // switch. Zero-row routed providers are included: they can still hold a per-provider
      // cap (e.g. a custom model added later), and excluding them would let "set all"
      // silently overwrite that cap when the global value changes. Saved caps of providers
      // that are no longer in `groups` (e.g. disabled after receiving a custom cap) are
      // also counted: the management API rewrites every key in providerContextCaps when
      // setAll is true, so any saved cap that differs from the current value must keep the
      // aggregate off.
      const routed = groups.filter(group => !group.native);
      return routed.length > 0
        && routed.every(group => contextCaps[group.provider] === contextCapValue)
        && Object.keys(contextCaps).every(key => contextCaps[key] === contextCapValue);
    },
    [groups, contextCaps, contextCapValue],
  );

  const setGlobalCap = (value: number) => {
    if (!Number.isSafeInteger(value) || value <= 0) return;
    // Only when "apply to every routed provider" is checked does the new value re-point every
    // provider; otherwise it just becomes the default for future toggles and providers keep
    // their own values.
    void putCap(allCapped ? { value, setAll: true } : { value });
  };

  const onSelectProviderCap = (provider: string, raw: string) => {
    if (raw === CUSTOM_OPTION) {
      setProviderCapCustomOpen(prev => ({ ...prev, [provider]: true }));
      setProviderCapCustomDraft(prev => ({ ...prev, [provider]: String(contextCaps[provider] ?? contextCapValues[provider] ?? contextCapValue) }));
      return;
    }
    setProviderCapCustomOpen(prev => ({ ...prev, [provider]: false }));
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value > 0 && value !== contextCaps[provider]) {
      void putCap({ provider, enabled: true, value });
    }
  };

  const applyProviderCustomCap = (provider: string) => {
    const value = Number((providerCapCustomDraft[provider] ?? "").replace(/[_,\s]/g, ""));
    // Fractional values are rejected (the server floors, so 0.5 would silently become 0).
    // The editor stays open when validation fails.
    if (!Number.isSafeInteger(value) || value <= 0) { publishFeedback(false, t("models.capSaveFailed")); return; }
    setProviderCapCustomOpen(prev => ({ ...prev, [provider]: false }));
    void putCap({ provider, enabled: true, value });
  };

  const onSelectCap = (raw: string) => {
    if (raw === CUSTOM_OPTION) { setShowCustom(true); setCustomCap(String(contextCapValue)); return; }
    setShowCustom(false);
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value > 0 && value !== contextCapValue) setGlobalCap(value);
  };

  const applyCustomCap = () => {
    const value = Number(customCap.replace(/[_,\s]/g, ""));
    if (!Number.isSafeInteger(value) || value <= 0) { publishFeedback(false, t("models.capSaveFailed")); return; }
    setShowCustom(false);
    setGlobalCap(value);
  };

  const setAll = () => { void putCap({ setAll: !allCapped }); };

  return {
    customCap, setCustomCap, showCustom, providerCapCustomOpen, providerCapCustomDraft, setProviderCapCustomDraft,
    allCapped, toggleProviderCap, onSelectProviderCap, applyProviderCustomCap, onSelectCap, applyCustomCap, setAll,
  };
}
