/**
 * ProviderSettings — adapter/baseUrl/defaultModel/authMode/note editing form
 * for the workspace Settings tab (WP091). Uses PATCH /api/providers via an
 * onUpdateProvider prop; the upstream wire panel below the adapter field is read-only
 * and never saves on its own. May fetch `/api/provider-presets` once per provider
 * to discover `baseUrlChoices` (e.g. Qwen Cloud endpoint picker).
 *
 * The form is keyed by dashboard target and provider name, so a same-name provider on
 * another server never inherits this draft. Unsaved drafts are parked in the page-owned
 * in-memory store; a changed saved baseline requires an explicit keep/use-saved choice.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { matchChoiceId, resolvedBaseUrlForChoice } from "../../base-url-choice";
import { confirmAction } from "../../action-dialogs";
import { useT } from "../../i18n/shared";
import { isCatalogProviderId } from "../../provider-icons";
import { isVertexProvider } from "../../provider-workspace/catalog";
import ProviderBehaviorFields from "./ProviderBehaviorFields";
import ProviderConnectionFields from "./ProviderConnectionFields";
import ProviderPacingSettings from "./ProviderPacingSettings";
import ProviderSettingsActionBars from "./ProviderSettingsActionBars";
import {
  cloneProviderSettingsDraft,
  providerDraftReducer,
  type PatchProviderDraft,
} from "./provider-settings-draft";
import { useAccountModeFocus } from "./useAccountModeFocus";
import { useProviderPacingStatus } from "./useProviderPacingStatus";
import { useProviderPresetChoices } from "./useProviderPresetChoices";
import type { WorkspaceItem, ProviderUpdateCallback } from "./types";
import {
  createProviderDraftStore,
  draftRequestPacing,
  positiveInteger,
  positiveRpm,
  providerDraftTargetLabel,
  providerSettingsDraftFromItem,
  providerSettingsDirty,
  providerSettingsEntryDirty,
  providerSettingsDraftSignature,
  providerSettingsDeltaPatch,
  providerPacingConflicts,
  rebaseProviderSettingsDraft,
  type ProviderDraftStore,
  type ProviderSettingsDraft,
} from "../../provider-workspace/target-drafts";
import { useRenderTargetCapture } from "../../use-render-target-capture";

const EMPTY_MODELS: string[] = [];

/** One mounted form's token in the draft store; referential identity is the whole point. */
function createProviderDraftOwner(): symbol {
  return Symbol("provider-draft-owner");
}

type ProviderSettingsProps = {
  item: WorkspaceItem;
  availableModels?: string[];
  /** When set, load endpoint choices for catalog providers that expose baseUrlChoices. */
  apiBase?: string;
  /** Identity of the dashboard server this form edits; drafts are scoped to it. */
  targetKey?: string;
  /** Nonsecret label for the logical target; never a credential or machine key id. */
  targetLabel?: string;
  /** Page-owned in-memory store so drafts survive a target switch. */
  draftStore?: ProviderDraftStore;
  onUpdateProvider?: ProviderUpdateCallback;
  /** Lets parent dialogs trigger the same save path as the sticky bar. */
  onRegisterSave?: (save: (() => Promise<boolean>) | null) => void;
  /** Lets the leave dialog use this form's owner-checked discard. */
  onRegisterDiscard?: (discard: (() => void) | null) => void;
  /**
   * A non-zero token asks this form to bring the Codex account mode control into view and focus
   * it (the Codex Auth mode badge, #8501). A token present at mount counts as a new request.
   */
  accountModeFocusToken?: number;
  /** Called once the account mode focus request has been handled. */
  onAccountModeFocused?: () => void;
};

/**
 * Target-scoped wrapper. A provider name is only unique within one dashboard server, so
 * changing the target remounts the form: the new target reads its own draft (or its saved
 * values), and the previous target's draft stays parked in the store for its return.
 */
export default function ProviderSettings(props: ProviderSettingsProps) {
  const targetKey = props.targetKey ?? "";
  const localStore = useMemo(() => props.draftStore ?? createProviderDraftStore(), [props.draftStore]);
  return (
    <ProviderSettingsForm
      key={`${targetKey}\u0000${props.item.name}`}
      {...props}
      targetKey={targetKey}
      draftStore={localStore}
    />
  );
}

function ProviderSettingsForm({
  item, availableModels = EMPTY_MODELS, apiBase, targetKey, targetLabel, draftStore, onUpdateProvider, onRegisterSave, onRegisterDiscard,
  accountModeFocusToken = 0, onAccountModeFocused,
}: ProviderSettingsProps & { targetKey: string; draftStore: ProviderDraftStore }) {
  const t = useT();
  // This mount's identity in the draft store. Created once per mount, so a newer
  // mount for the same target supersedes an older one.
  const [draftOwner] = useState(createProviderDraftOwner);
  const authorityRef = useRef(0);
  const [initial] = useState(() => {
    const base = providerSettingsDraftFromItem(item);
    const restored = draftStore.claim(targetKey, item.name, draftOwner, { draft: base, baseline: base });
    return {
      draft: restored.draft,
      baseline: restored.baseline,
    };
  });
  const [draft, dispatchDraft] = useReducer(providerDraftReducer, initial.draft, cloneProviderSettingsDraft);
  const patchDraft = useCallback<PatchProviderDraft>(patch => dispatchDraft({ type: "patch", patch }), []);
  const { adapter, baseUrl, pacingEnabled, keyPacing, pacingRpm, pacingDelay, pacingConcurrency } = draft;
  const [baseline, setBaseline] = useState<ProviderSettingsDraft>(initial.baseline);
  const [saving, setSaving] = useState(false);
  // This form's render owns the target for every save it starts, including a mode change
  // confirmed after a dialog. A module target change that has not re-rendered the form
  // cannot retarget the save.
  const formCapture = useRenderTargetCapture(apiBase ?? "", targetKey);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [accountMode, setAccountMode] = useState<"pool" | "direct">(item.codexAccountMode ?? "pool");
  const [modeSaving, setModeSaving] = useState(false);
  const [modeMsg, setModeMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const accountModeFieldRef = useAccountModeFocus(accountModeFocusToken, onAccountModeFocused);
  const [endpointChoice, setEndpointChoice] = useState(() => "custom");
  const { baseUrlChoices, choicesStatus } = useProviderPresetChoices(
    apiBase, item.name, choices => setEndpointChoice(matchChoiceId(choices, baseUrl)));
  const pacingStatus = useProviderPacingStatus(apiBase, item.name);

  const applyDraft = (next: ProviderSettingsDraft) => dispatchDraft({ type: "replace", draft: next });

  const draftSignature = providerSettingsDraftSignature(draft);
  const baselineSignature = providerSettingsDraftSignature(baseline);
  /** A real user edit, as distinct from saved values arriving under an untouched form. */
  const edited = draftSignature !== baselineSignature;
  /** The bar follows the saved item until its refresh lands, even after a confirmed save. */
  const dirty = providerSettingsEntryDirty({ draft, baseline }, item);
  const baselineChanged = providerSettingsDirty(baseline, item);
  const pacingConflictPaths = providerPacingConflicts(baseline, draft, item.requestPacing);
  /** Saved values moved under a dirty draft; the user must choose a side. */
  const conflict = (edited && baselineChanged) || pacingConflictPaths.length > 0;
  const targetKeyRef = useRef(targetKey);
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    targetKeyRef.current = targetKey;
    draftRef.current = draft;
  });

  // Adopt saved values while rendering: the React pattern for a prop-driven reset.
  // A clean form follows the saved item in the same commit, and a dirty draft keeps
  // what the user typed, so the conflict banner can ask which side wins.
  const savedDraft = providerSettingsDraftFromItem(item);
  const savedSignature = providerSettingsDraftSignature(savedDraft);
  const [syncedSignature, setSyncedSignature] = useState(savedSignature);
  if (syncedSignature !== savedSignature) {
    setSyncedSignature(savedSignature);
    if (!edited) {
      applyDraft(savedDraft);
      setBaseline(savedDraft);
      setEndpointChoice(matchChoiceId(baseUrlChoices, savedDraft.baseUrl));
      setMsg(null);
      setModeMsg(null);
    }
  }

  // Park this target's draft (or clear it once it matches the saved values). Memory only:
  // credentials must never be persisted by the dashboard without an explicit request.
  useEffect(() => {
    draftStore.writeOwned(targetKey, item.name, draftOwner, { draft, baseline });
  }, [baseline, draft, draftOwner, draftStore, edited, item.name, targetKey]);

  // Account mode is adopted separately from the settings fields above: a mode PATCH
  // refresh must not reset an in-progress draft, and the same render-phase pattern
  // keeps the select on the saved value without a second render.
  const savedAccountMode = item.codexAccountMode ?? "pool";
  const [syncedAccountMode, setSyncedAccountMode] = useState(savedAccountMode);
  if (syncedAccountMode !== savedAccountMode) {
    setSyncedAccountMode(savedAccountMode);
    setAccountMode(savedAccountMode);
  }

  const vertexSettings = isVertexProvider(item) && (item.name === "google-vertex" || adapter.trim() === "google");

  const isPreset = isCatalogProviderId(item.name);
  const hasEndpointPicker = choicesStatus === "ready" && !!(baseUrlChoices && baseUrlChoices.length > 0);
  // Lock plain baseUrl for presets while loading or when there is no picker.
  // On fetch error, keep it editable so allowBaseUrlOverride providers are not trapped.
  const plainBaseUrlLocked = isPreset && choicesStatus !== "error";

  const save = async (): Promise<boolean> => {
    if (!onUpdateProvider) { setMsg({ ok: false, text: t("pws.updatesUnavailable") }); return false; }
    if (modeSaving) return false;
    if (conflict) { setMsg({ ok: false, text: t("pws.draftConflictResolveFirst") }); return false; }
    const saveTarget = targetKey;
    const saveProvider = item.name;
    const saveAuthority = authorityRef.current;
    const submittedSignature = providerSettingsDraftSignature(draft);
    const pacingDraft = draftRequestPacing(draft);
    const nextBaseUrl = hasEndpointPicker
      ? resolvedBaseUrlForChoice(baseUrlChoices, endpointChoice, baseUrl)
      : baseUrl.trim();
    if (!adapter.trim() || !nextBaseUrl) { setMsg({ ok: false, text: t("pws.adapterBaseRequired") }); return false; }
    setSaving(true);
    setMsg(null);
    try {
      const rpmInvalid = pacingRpm.trim() !== "" && (positiveRpm(pacingRpm) === undefined || Number(pacingRpm) > 60_000);
      const delayInvalid = pacingDelay.trim() !== ""
        && (positiveInteger(pacingDelay) === undefined || Number(pacingDelay) > 3_600_000);
      const concurrencyInvalid = pacingConcurrency.trim() !== "" && positiveInteger(pacingConcurrency) === undefined;
      if (concurrencyInvalid) {
        setMsg({ ok: false, text: t("pws.pacingCapInvalid") }); return false;
      }
      if (rpmInvalid || delayInvalid) {
        setMsg({ ok: false, text: t("pws.pacingValueInvalid") }); return false;
      }
      if (Object.entries(keyPacing.keys ?? {}).some(([field, value]) =>
        !Number.isFinite(value) || value <= 0
        || (field !== "requestsPerMinute" && !Number.isSafeInteger(value))
        || (field === "requestsPerMinute" && (value < 1 / 60 || value > 60_000))
        || (field === "minIntervalMs" && value > 3_600_000))) {
        setMsg({ ok: false, text: t("pws.keyLimitInvalid") }); return false;
      }
      if (pacingEnabled && !pacingDraft.requestsPerMinute && !pacingDraft.minIntervalMs && !pacingDraft.maxConcurrentRequests && !pacingDraft.models && !pacingDraft.keys && pacingDraft.keySelection !== "round-robin") {
        setMsg({ ok: false, text: t("pws.pacingRuleRequired") }); return false;
      }
      const { patch } = providerSettingsDeltaPatch(draft, baseline, item, nextBaseUrl);
      if (Object.keys(patch).length === 0) {
        setBaseline(draft);
        draftStore.clear(saveTarget, saveProvider);
        setMsg({ ok: true, text: t("pws.settingsSaved") });
        return true;
      }
      const res = await onUpdateProvider(item.name, patch, formCapture);
      if (authorityRef.current !== saveAuthority) return res.ok;
      // The save belongs to the target that started it. If the dashboard moved while the
      // request was in flight, its result must not be announced or applied on the new target.
      if (targetKeyRef.current !== saveTarget) {
        if (res.ok) {
          const stored = draftStore.read(saveTarget, saveProvider);
          if (stored && providerSettingsDraftSignature(stored.draft) !== submittedSignature) {
            draftStore.writeOwned(saveTarget, saveProvider, draftOwner, { draft: stored.draft, baseline: draft });
          } else {
            draftStore.writeOwned(saveTarget, saveProvider, draftOwner, { draft, baseline: draft });
          }
        }
        return res.ok;
      }
      setMsg(res.ok ? { ok: true, text: t("pws.settingsSaved") } : { ok: false, text: res.error || t("prov.saveFailed") });
      if (res.ok) {
        const currentDraft = draftRef.current;
        setBaseline(draft);
        if (providerSettingsDraftSignature(currentDraft) === submittedSignature) {
          draftStore.writeOwned(saveTarget, saveProvider, draftOwner, { draft, baseline: draft });
        } else {
          draftStore.writeOwned(saveTarget, saveProvider, draftOwner, { draft: currentDraft, baseline: draft });
        }
      }
      return res.ok;
    } finally {
      // The form is keyed by target, so a save that outlives its target belongs to an unmounted form.
      setSaving(false);
    }
  };

  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  });
  useEffect(() => {
    if (!onRegisterSave) return;
    onRegisterSave(() => saveRef.current());
    return () => onRegisterSave(null);
  }, [onRegisterSave]);

  const applyAccountMode = async (next: "pool" | "direct", capture = formCapture) => {
    if (modeSaving || saving || next === accountMode) return;
    if (!onUpdateProvider) { setModeMsg({ ok: false, text: t("pws.updatesUnavailable") }); return; }
    const modeTarget = targetKey;
    setModeSaving(true);
    setModeMsg(null);
    try {
      const res = await onUpdateProvider("openai", { codexAccountMode: next }, capture);
      if (targetKeyRef.current !== modeTarget) return;
      if (res.ok) {
        setAccountMode(next);
        setModeMsg({ ok: true, text: t("pws.accountModeSaved") });
      } else {
        setModeMsg({ ok: false, text: res.error || t("pws.accountModeFailed") });
      }
    } catch {
      setModeMsg({ ok: false, text: t("pws.accountModeFailed") });
    } finally {
      setModeSaving(false);
    }
  };

  /**
   * Asks before switching, because flipping modes rebinds running threads and changes quota
   * accounting. Written as a named async function rather than a promise chain inside the
   * handler: a floating `.then` in a JSX handler has no rejection path and is what
   * `no-floating-then-in-jsx-handler` exists to catch.
   */
  const requestAccountMode = async (next: "pool" | "direct") => {
    // A refusal leaves `accountMode` unchanged, and the Select only ever shows that state,
    // so the declined option never appears chosen.
    // Capture before the dialog: the confirmation belongs to the target that opened it.
    const capture = formCapture;
    if (await confirmAction({ message: t("pws.accountModeConfirm") })) await applyAccountMode(next, capture);
  };

  const discard = () => {
    const next = providerSettingsDraftFromItem(item);
    applyDraft(next);
    setBaseline(next);
    setMsg(null);
    authorityRef.current += 1;
    draftStore.clearOwned(targetKey, item.name, draftOwner);
    draftStore.claim(targetKey, item.name, draftOwner, { draft: next, baseline: next });
    setEndpointChoice(matchChoiceId(baseUrlChoices, next.baseUrl));
  };

  const discardRef = useRef(discard);
  useEffect(() => { discardRef.current = discard; });
  useEffect(() => {
    if (!onRegisterDiscard) return;
    onRegisterDiscard(() => discardRef.current());
    return () => onRegisterDiscard(null);
  }, [onRegisterDiscard]);

  /** Explicit conflict resolution: keep the saved values, or rebase the draft onto them. */
  const useSavedValues = () => discard();
  const keepDraft = () => {
    const latest = providerSettingsDraftFromItem(item);
    const rebased = rebaseProviderSettingsDraft(baseline, draft, latest);
    applyDraft(rebased);
    setBaseline(latest);
    setEndpointChoice(matchChoiceId(baseUrlChoices, rebased.baseUrl));
    setMsg(null);
  };

  return (
    <div className="pwi-settings-form">
      <ProviderConnectionFields
        item={item}
        apiBase={apiBase}
        availableModels={availableModels}
        draft={draft}
        patchDraft={patchDraft}
        baseUrlChoices={baseUrlChoices}
        hasEndpointPicker={hasEndpointPicker}
        plainBaseUrlLocked={plainBaseUrlLocked}
        endpointChoice={endpointChoice}
        onEndpointChoiceChange={setEndpointChoice}
        vertexSettings={vertexSettings}
      />
      <ProviderBehaviorFields
        item={item}
        draft={draft}
        patchDraft={patchDraft}
        accountMode={accountMode}
        accountModeFieldRef={accountModeFieldRef}
        accountModeDisabled={modeSaving || saving}
        modeSaving={modeSaving}
        modeMsg={modeMsg}
        onAccountModeChange={next => { void requestAccountMode(next); }}
      />
      <ProviderPacingSettings
        providerName={item.name}
        availableModels={availableModels}
        draft={draft}
        patchDraft={patchDraft}
        dispatchDraft={dispatchDraft}
        pacingStatus={pacingStatus}
        onMessage={setMsg}
      />
      <ProviderSettingsActionBars
        conflict={conflict}
        pacingConflictPaths={pacingConflictPaths}
        dirty={dirty}
        saving={saving}
        modeSaving={modeSaving}
        targetLabel={targetLabel ?? providerDraftTargetLabel(targetKey)}
        msg={msg}
        onUseSaved={useSavedValues}
        onKeepDraft={keepDraft}
        onDiscard={discard}
        onSave={() => { void save(); }}
      />
    </div>
  );
}
