import { modelLabel } from "../model-display";
import { isModelRerouted } from "./logs-model-title";

export function ServedModelLabel({ log }: {
  log: { model: string; resolvedModel?: string; servedModel?: string; wireModel?: string };
}) {
  if (isModelRerouted(log)) {
    return <>{modelLabel(log.wireModel ?? log.model)}{" → "}{modelLabel(log.servedModel!)}</>;
  }
  return <>{modelLabel(log.servedModel ?? log.resolvedModel ?? log.model)}</>;
}
