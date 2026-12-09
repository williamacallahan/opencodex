import { useT } from "../i18n/shared";
import type { RoutingProfileDto } from "../routing-profile-editor-data";

/** Saved routing profiles; the pressed card is the one being edited and dry-run. */
export default function RoutingProfileList({
  profiles,
  selectedId,
  onSelect,
}: {
  profiles: RoutingProfileDto[];
  selectedId: string | null;
  onSelect: (profile: RoutingProfileDto) => void;
}) {
  const t = useT();
  if (profiles.length === 0) return null;
  return (
    <div className="panel" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {profiles.map(profile => (
        <button
          key={profile.id}
          type="button"
          className="model-card"
          style={{ textAlign: "left", cursor: "pointer" }}
          onClick={() => onSelect(profile)}
          aria-pressed={selectedId === profile.id}
        >
          <div className="card-badges">
            <strong>{profile.id}</strong>
            <span className="badge badge-muted">{profile.model}</span>
            <span className="badge badge-muted">{t("routing.revision")}: {profile.revision}</span>
          </div>
        </button>
      ))}
    </div>
  );
}
