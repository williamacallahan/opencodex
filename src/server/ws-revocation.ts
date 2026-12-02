import type { ServerWebSocket } from "bun";
import type { OcxConfig } from "../types";
import type { DataPlaneAdmission } from "./auth-cors";
import type { WsData } from "./ws-bridge";

const socketsByKeyId = new Map<string, Set<ServerWebSocket<WsData>>>();
const keyIdBySocket = new WeakMap<ServerWebSocket<WsData>, string>();

/** Track an open data-plane WebSocket owned by a configured API key. */
export function trackKeyWebSocket(ws: ServerWebSocket<WsData>): void {
  const admission = ws.data.admission;
  if (admission?.kind !== "configured") return;
  const keyId = admission.keyId;
  let set = socketsByKeyId.get(keyId);
  if (!set) {
    set = new Set();
    socketsByKeyId.set(keyId, set);
  }
  set.add(ws);
  keyIdBySocket.set(ws, keyId);
}

/** Untrack a WebSocket when it closes. */
export function untrackKeyWebSocket(ws: ServerWebSocket<WsData>): void {
  const keyId = keyIdBySocket.get(ws);
  if (!keyId) return;
  keyIdBySocket.delete(ws);
  const set = socketsByKeyId.get(keyId);
  if (!set) return;
  set.delete(ws);
  if (set.size === 0) socketsByKeyId.delete(keyId);
}

/** Immediately abort and close active WebSockets authenticated with a revoked API key. */
export function closeRevokedKeyWebSockets(keyId: string): void {
  const set = socketsByKeyId.get(keyId);
  if (!set) return;
  const targets = [...set];
  socketsByKeyId.delete(keyId);
  for (const ws of targets) {
    keyIdBySocket.delete(ws);
    try { ws.data.cancel?.(); } catch {}
    try { ws.close(4001, "API key revoked"); } catch {}
  }
}

/** True when admission stays valid against live configured API keys. */
export function isAdmissionStillActive(
  config: Pick<OcxConfig, "apiKeys">,
  admission: DataPlaneAdmission | undefined,
): boolean {
  if (admission?.kind !== "configured") return true;
  return (config.apiKeys ?? []).some(entry => entry.id === admission.keyId);
}
