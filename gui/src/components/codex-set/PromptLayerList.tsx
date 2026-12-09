import { useT } from "../../i18n/shared";
import type { LayerDescriptorDto, PromptProbeDto, PromptSnapshotDto } from "../../pages/codex-set-prompt";
import PromptLayerRow from "./PromptLayerRow";

/** The built-in layer rows of the Codex Set prompt panel: state layers, then the transition-only notices. */
export default function PromptLayerList({ snapshot, stateRows, transitionRows, layerText, busyId, onToggle, writeBase, onOpenLayer }: {
  snapshot: PromptSnapshotDto | undefined;
  stateRows: LayerDescriptorDto[];
  transitionRows: LayerDescriptorDto[];
  layerText: PromptProbeDto | null;
  busyId: string | null;
  onToggle: (id: string, enabled: boolean | null) => Promise<void>;
  writeBase: (path: string, payload: Record<string, unknown>) => Promise<boolean>;
  onOpenLayer: (id: string) => void;
}) {
  const t = useT();
  return (
    <>
      <ul className="codex-set-prompt__rows">
        {stateRows.map(descriptor => (
          <PromptLayerRow
            key={descriptor.id}
            descriptor={descriptor}
            toggle={snapshot?.toggles.find(s => s.id === descriptor.id)}
            bytes={layerText?.layers?.[descriptor.id]?.bytes ?? null}
            busy={busyId === descriptor.id}
            writesRefused={snapshot?.readable === false}
            onToggle={(id, enabled) => { void onToggle(id, enabled); }}
            onReset={id => { void onToggle(id, null); }}
            onSelectBase={descriptor.class === "base" && snapshot ? (useDefault => {
              // Turning it OFF has to pick something concrete. With no variant yet the
              // switch cannot act, so it opens the picker instead of writing a key that
              // would name a file the user has not written.
              if (useDefault) {
                void writeBase("/api/codex-prompt/base/select", { kind: "default" });
                return;
              }
              const first = snapshot.baseVariants[0];
              if (!first) { onOpenLayer(descriptor.id); return; }
              void writeBase("/api/codex-prompt/base/select", { kind: "variant", id: first.id });
            }) : undefined}
            baseSelection={snapshot?.baseSelection}
            onOpen={onOpenLayer}
          />
        ))}
      </ul>

      {/*
        Kept in the list rather than hidden, because a user auditing their prompt
        needs to know these exist. They are separated because they are a different
        kind of thing: a notice about a change, not a description of state.
      */}
      {transitionRows.length > 0 && (
        <>
          <div className="row codex-set-prompt__group">
            <strong>{t("codexSet.group.transition")}</strong>
          </div>
          <p className="muted small">{t("codexSet.group.transitionDesc")}</p>
          <ul className="codex-set-prompt__rows">
            {transitionRows.map(descriptor => (
              <PromptLayerRow
                key={descriptor.id}
                descriptor={descriptor}
                toggle={snapshot?.toggles.find(s => s.id === descriptor.id)}
                bytes={layerText?.layers?.[descriptor.id]?.bytes ?? null}
                transitionOnly
                busy={busyId === descriptor.id}
                writesRefused={snapshot?.readable === false}
                onToggle={(id, enabled) => { void onToggle(id, enabled); }}
                onReset={id => { void onToggle(id, null); }}
                onOpen={onOpenLayer}
              />
            ))}
          </ul>
        </>
      )}

      {/*
        Third-party extension layers cannot be enumerated (devlog 001 class E), so
        the panel says so rather than implying the list above is exhaustive. A count
        is the honest shape: rows would claim knowledge we do not have.
      */}
      {snapshot && !snapshot.extensionLayersEnumerable && (
        <p className="muted small codex-set-prompt__extensions">{t("codexSet.prompt.extensionsUnknown")}</p>
      )}
    </>
  );
}
