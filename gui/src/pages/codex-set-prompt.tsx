import { useCallback, useState } from "react";
import { useT } from "../i18n/shared";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton, DataSurfaceStatus } from "../components/data-surface";
import PromptLayerList from "../components/codex-set/PromptLayerList";
import CustomLayersSection from "../components/codex-set/CustomLayersSection";
import { usePromptProbe } from "../components/codex-set/usePromptProbe";
import { useCodexPromptWrites } from "../components/codex-set/useCodexPromptWrites";
import { useBaseImport } from "../components/codex-set/useBaseImport";
import PromptLayerDialog from "../components/codex-set/PromptLayerDialog";
import type { LayerId } from "../components/codex-set/prompt-layer-copy";
import type { TKey } from "../i18n/en";
import CustomLayerDialog from "../components/codex-set/CustomLayerDialog";
import BaseVariantDialog, { type BaseSelectionDto, type BaseVariantDto } from "../components/codex-set/BaseVariantDialog";
import {
  newLayerId,
  type Draft,
} from "../components/codex-set/custom-layer-state";

/**
 * The Prompt panel of Codex Set (WP3).
 *
 * This phase renders the five config-toggle rows and nothing else. The other
 * four layer classes are deliberately ABSENT rather than stubbed: a panel that
 * renders half a taxonomy invites a reader to assume the rest does not exist.
 * WP4 adds them together with the read-only dialog.
 *
 * No polling. The file changes when the user changes it, and a 30s timer would
 * fight the editor for no gain.
 */
export type LayerClass =
  | "base"
  | "config-toggle"
  | "feature-gated"
  | "runtime-conditional"
  | "extension-unknown";

export interface LayerDescriptorDto {
  /**
   * Narrowed to the ids the GUI has copy for. The server projects LAYER_INVENTORY,
   * so a value outside this union means the runtime shipped a layer this build does
   * not know about - handled explicitly at the render site rather than surfacing as
   * a blank row.
   */
  id: LayerId;
  class: LayerClass;
  key: string | null;
  default: boolean | null;
  order: number | null;
}

export interface ToggleStateDto {
  id: string;
  key: string;
  userFileValue: boolean | null;
  defaultedUserValue: boolean;
  default: boolean;
}

export interface CustomLayerDto {
  id: string;
  title: string;
  body: string;
  enabled: boolean;
}

/**
 * What /api/codex-prompt/text returns. `failure` carries the server's classified
 * reason; its absence on a failed response means the probe was busy or cancelled
 * rather than broken, which is the one case where an immediate retry makes sense.
 */
export interface PromptProbeDto {
  ok: boolean;
  layers?: Record<string, { text: string | null; reason: string; bytes: number; sourcePath?: string }>;
  failure?: { kind: string; command?: string; detail?: string };
  detail?: string;
}

export interface PromptSnapshotDto {
  configPath: string;
  storePath: string;
  configExists: boolean;
  readable: boolean;
  developerInstructionsOwned: boolean;
  /**
   * The precise ownership state. `developerInstructionsOwned: false` conflates an
   * ABSENT key (ordinary first run) with an EXTERNAL one (someone else wrote it),
   * and treating both as external hides + from every new user.
   */
  developerInstructionsState: "absent" | "owned" | "owned-malformed" | "external";
  drift: "journal-present" | "projection-stale" | "store-missing" | "owned-malformed" | null;
  revision: string;
  inventory: LayerDescriptorDto[];
  toggles: ToggleStateDto[];
  extensionLayersEnumerable: boolean;
  custom: CustomLayerDto[];
  modelInstructionsFile: string | null;
  baseVariants: BaseVariantDto[];
  /**
   * Three-valued. `external` is NOT folded into `default`: the key being set to a file
   * we did not write means the base prompt IS replaced, and showing that as "Codex's own
   * prompt" would be the panel lying about what the model reads.
   */
  baseSelection: BaseSelectionDto;
  maxBaseVariants: number;
}

/**
 * Module-private: exporting it broke the Fast Refresh rule this repository
 * lints for, and nothing outside this file ever called it. The exported types
 * above are erased at build time, so they do not trip the same rule.
 */
function codexPromptResourceKey(apiBase: string): string {
  return "codex-prompt:" + apiBase;
}

/** One message per drift state; a new state upstream breaks the build here. */
const DRIFT_KEYS: Record<Exclude<PromptSnapshotDto["drift"], null>, TKey> = {
  "journal-present": "codexSet.drift.journalPresent",
  "projection-stale": "codexSet.drift.projectionStale",
  "store-missing": "codexSet.drift.storeMissing",
  "owned-malformed": "codexSet.drift.ownedMalformed",
};

export default function CodexSetPrompt({ apiBase }: { apiBase: string }) {
  const t = useT();
  const resourceKey = codexPromptResourceKey(apiBase);
  const [openLayerId, setOpenLayerId] = useState<string | null>(null);
  // null = closed, "new" = the + flow, otherwise the id being edited.
  const [editing, setEditing] = useState<string | null>(null);
  /**
   * A preset chosen from the picker seeds the ordinary editor. It is a starting
   * point, not a locked artifact, so it travels as a draft rather than being saved
   * directly.
   */
  const [presetSeed, setPresetSeed] = useState<{ title: string; body: string } | null>(null);

  const load = useCallback(async (signal: AbortSignal): Promise<PromptSnapshotDto> => {
    const res = await fetch(apiBase + "/api/codex-prompt", { signal });
    if (!res.ok) throw new Error(String(res.status));
    return await res.json() as PromptSnapshotDto;
  }, [apiBase]);

  const resource = useDataSurface<PromptSnapshotDto>(resourceKey, [apiBase], load, {
    isEmpty: snapshot => snapshot.inventory.length === 0,
  });
  const snapshot = resource.data;
  const state = resource.state;
  const { layerText, setLayerText, invalidateLayerText } = usePromptProbe(apiBase);
  const { error, setError, busyId, setBusyId, repairBusy, adoptPreview, setAdoptPreview, adoptRefusal, onToggle, writeBase, writeCustom, adopt, repair } = useCodexPromptWrites({
    apiBase, resourceKey, snapshot, resource, t, invalidateLayerText, setLayerText,
  });
  const { baseImportPreview, baseImportRefusal, importBase, importTitleChange, closeBaseDialog } = useBaseImport({
    apiBase, resourceKey, snapshot, resource, t, setBusyId, setError, invalidateLayerText, setOpenLayerId,
  });

  const saveDraft = async (draft: Draft) => {
    if (!snapshot) return;
    const existing = snapshot.custom;
    const next = draft.id === null
      ? [...existing, { id: newLayerId(existing), title: draft.title, body: draft.body, enabled: true }]
      // Editing keeps the id: it is stable across edits, which is what lets the
      // store and the projection stay in agreement.
      : existing.map(l => (l.id === draft.id ? { ...l, title: draft.title, body: draft.body } : l));
    // Close only after the write lands. Closing first threw away the text the user
    // just typed whenever the write was refused - a stale revision, a transient
    // failure - and the re-read that follows can restore the file but not a draft
    // that no longer exists anywhere.
    const saved = await writeCustom(next, draft.id ?? "new");
    if (saved) setEditing(null);
  };

  // Assembly order, so the list reads the way the prompt is actually built.
  // Every class renders; the row decides what each one gets.
  //
  // A null order means the position is registration-order dependent rather than fixed
  // in world_state.rs - an extension-contributed section. Those sort AFTER every known
  // position instead of collapsing to 0, which would have put them at the very top and
  // claimed they are assembled first. The stable fallback keeps two such layers in
  // inventory order relative to each other rather than swapping unpredictably.
  const rows = [...(snapshot?.inventory ?? [])]
    .filter(d => d.class !== "extension-unknown")
    .sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER));

  /**
   * Two kinds of layer, split by what they ARE rather than by a scope flag.
   *
   * A transition notice exists only to announce a change - entering realtime,
   * switching model mid-conversation. There is no steady state for it to describe,
   * so it never appears in an ordinary turn. Every other layer describes
   * configuration or context and renders when its snapshot first appears or
   * changes.
   *
   * Note what this is NOT: "ships every turn" versus "sometimes". Sections are
   * diff-rendered, so an unchanged layer of either kind sends nothing.
   */
  const TRANSITION_ONLY = new Set(["realtime", "model-switch"]);
  const stateRows = rows.filter(d => !TRANSITION_ONLY.has(d.id));
  const transitionRows = rows.filter(d => TRANSITION_ONLY.has(d.id));
  const openDescriptor = rows.find(d => d.id === openLayerId) ?? null;

  /**
   * The layer under the open editor, and where it sits.
   *
   * A refresh can delete it out from under the dialog - another tab, a hand edit.
   * Falling back to `null` silently turned the editor into a NEW-layer form
   * carrying the deleted layer's text, so Save would have recreated a layer the
   * user had just removed. Index -1 is the signal that this happened.
   */
  const editingIndex = editing === null || editing === "new"
    ? -1
    : (snapshot?.custom.findIndex(l => l.id === editing) ?? -1);
  const editingLayer = editingIndex >= 0 ? snapshot!.custom[editingIndex]! : null;

  /**
   * The layer vanished while its editor was open - another tab, a hand edit.
   *
   * Keeping the dialog would let Save recreate what the user just deleted, and
   * silently swapping to a neighbour would put someone else's text under their
   * cursor. So the editor closes and the panel says why.
   *
   * Derived, not written from an effect. Calling setState synchronously in an
   * effect body cascades an extra render - which is what lint rejects - and
   * every input here is already known while rendering.
   */
  const layerGone = editing !== null && editing !== "new" && snapshot !== undefined && editingIndex < 0;


  return (
    <div className="panel codex-set-prompt">
      <div className="row">
        <strong>{t("codexSet.prompt.title")}</strong>
        {/*
          Manual re-measure: the probe runs once on mount, so a user who fixes
          codex or a file mid-session had no way to ask again short of reloading.
        */}
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={layerText === null || busyId !== null}
          onClick={invalidateLayerText}
        >
          {t("codexSet.prompt.remeasure")}
        </button>
      </div>
      {/*
        Fixed copy from devlog 003 section 3. Neither "applies immediately" nor
        "restart required" is proven, and the frontend reload path is UNKNOWN
        upstream, so the panel promises only what the runtime actually does.
      */}
      <p className="card-sub">{t("codexSet.prompt.timing")}</p>

      {/*
        One announcement per transition: the status line yields its live region to
        the error notice so a screen reader is not told the same thing twice.
      */}
      {state.refreshing && (
        <DataSurfaceStatus live={!state.showError}>
          {t("common.loading")}
        </DataSurfaceStatus>
      )}

      {state.showSkeleton && (
        <DataSurfaceSkeleton label={t("common.loading")} rows={5} />
      )}

      {snapshot && !snapshot.readable && (
        <div className="notice notice-err" role="alert">{t("codexSet.prompt.unreadable")}</div>
      )}
      {/*
        A failed read must be visible. Without this the cold failure rendered as a
        title and an empty list, and a failed refresh over existing rows read as
        settled - the two states the loading contract exists to keep apart.
      */}
      {state.showError && (
        <div className="notice notice-err" role="alert">{t("codexSet.prompt.loadFailed")}</div>
      )}
      {(error || layerGone) && (
        <div className="notice notice-err" role="alert">
          {layerGone ? t("codexSet.custom.layerGone") : error}
        </div>
      )}

      {/*
        Drift is never silently self-healed: the user is told what state the file
        is in and repairs it deliberately, because two of the four branches
        rewrite content they authored.
      */}
      {snapshot?.drift && (
        <div className="notice codex-set-prompt__drift" role="alert" data-drift={snapshot.drift}>
          <span>{t(DRIFT_KEYS[snapshot.drift])}</span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={repairBusy}
            onClick={() => { void repair(true); }}
          >
            {t("codexSet.prompt.repair")}
          </button>
        </div>
      )}

      <PromptLayerList
        snapshot={snapshot}
        stateRows={stateRows}
        transitionRows={transitionRows}
        layerText={layerText}
        busyId={busyId}
        onToggle={onToggle}
        writeBase={writeBase}
        onOpenLayer={setOpenLayerId}
      />

      {openDescriptor && (
        // The base row opens the VARIANT picker, not the read-only dialog: it is the
        // one layer with something to choose between.
        openDescriptor.class === "base" && snapshot ? (
          <BaseVariantDialog
            variants={snapshot.baseVariants}
            selection={snapshot.baseSelection}
            maxVariants={snapshot.maxBaseVariants}
            busy={busyId !== null || !snapshot.readable}
            importPreview={baseImportPreview}
            importRefusal={baseImportRefusal}
            onSelect={sel => { void writeBase("/api/codex-prompt/base/select", sel); }}
            onSave={input => writeBase("/api/codex-prompt/base", input)}
            onDelete={id => { void writeBase("/api/codex-prompt/base", { id, delete: true }); }}
            onImport={(confirm, title) => { void importBase(confirm, title); }}
            onImportTitle={importTitleChange}
            onClose={closeBaseDialog}
          />
        ) : (
        <PromptLayerDialog
          descriptor={openDescriptor}
          toggle={snapshot?.toggles.find(s => s.id === openDescriptor.id)}
          text={layerText?.layers?.[openDescriptor.id]}
          probe={layerText}
          busy={busyId !== null}
          onToggle={(id, enabled) => { void onToggle(id, enabled); }}
          onReset={id => { void onToggle(id, null); }}
          onClose={() => setOpenLayerId(null)}
          onRemeasure={invalidateLayerText}
        />
        )
      )}

      {/*
        Custom layers compose into developer_instructions, NEVER into
        model_instructions_file: that key REPLACES the entire base prompt, so
        wiring + to it would delete Codex's own instructions on first save.
        devlog 000 records this as the deliberate deviation from the literal ask.
      */}
      {snapshot && (
        <CustomLayersSection
          snapshot={snapshot}
          busyId={busyId}
          adoptPreview={adoptPreview}
          adoptRefusal={adoptRefusal}
          onAdopt={adopt}
          onClearAdoptPreview={() => setAdoptPreview(null)}
          writeCustom={writeCustom}
          onBlank={() => { setPresetSeed(null); setEditing("new"); }}
          onPreset={(body, title) => { setPresetSeed({ body, title }); setEditing("new"); }}
          onEdit={setEditing}
          onOpenLayer={setOpenLayerId}
        />
      )}

      {editing && snapshot && !layerGone && (
        <CustomLayerDialog
          layer={editing === "new" ? null : editingLayer}
          seed={editing === "new" ? presetSeed : null}
          others={snapshot.custom}
          busy={busyId !== null}
          // Navigation only exists while the edited layer is still in the list.
          // Deriving the position from a findIndex that can return -1 produced
          // "0 / 3" for a layer another tab had just deleted.
          navigation={editingIndex >= 0 && snapshot.custom.length > 1 ? {
            position: editingIndex + 1,
            total: snapshot.custom.length,
            onPrev: () => { if (editingIndex > 0) setEditing(snapshot.custom[editingIndex - 1]!.id); },
            onNext: () => {
              if (editingIndex < snapshot.custom.length - 1) setEditing(snapshot.custom[editingIndex + 1]!.id);
            },
          } : undefined}
          onSave={saveDraft}
          onClose={() => { setEditing(null); setPresetSeed(null); }}
        />
      )}
    </div>
  );
}
