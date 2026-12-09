import type { TKey } from "../i18n/shared";
import type { LabSupplementKey } from "../i18n/lab-translations";
import type { ArtifactStatus, CompatibilityVerdict, EvidenceLayer } from "./compatibility-matrix-shared";

export const LAYER_LABEL: Record<EvidenceLayer, TKey> = {
  protocol_conformance: "lab.layer.protocol_conformance",
  live_route_compatibility: "lab.layer.live_route_compatibility",
  task_effectiveness: "lab.layer.task_effectiveness",
};

export const LAYER_COLUMN: Record<EvidenceLayer, TKey> = {
  protocol_conformance: "lab.col.protocol",
  live_route_compatibility: "lab.col.live",
  task_effectiveness: "lab.col.task",
};

export const VERDICT_LABEL: Record<CompatibilityVerdict, TKey> = {
  UNKNOWN: "lab.verdict.UNKNOWN",
  CLAIMED: "lab.verdict.CLAIMED",
  PROBED: "lab.verdict.PROBED",
  VERIFIED: "lab.verdict.VERIFIED",
  DEGRADED: "lab.verdict.DEGRADED",
  BLOCKED: "lab.verdict.BLOCKED",
  UNSUPPORTED: "lab.verdict.UNSUPPORTED",
};

export const ARTIFACT_STATUS_LABEL: Record<ArtifactStatus, LabSupplementKey> = {
  present: "artifact.present",
  corrupt: "artifact.corrupt",
  purged_unavailable: "artifact.purged_unavailable",
};
