import { Agent, request } from "node:http";
import { Readable } from "node:stream";
import { ADMISSION, HOST, MAX_IN_FLIGHT, PATHS, TURN_ID_HEADER, type Payload, type Scenario } from "./turn-capacity-workload";

// A private agent avoids Bun fetch's process-wide concurrency queue becoming the
// benchmark. It never follows redirects or uses an ambient HTTP proxy.
export function startClient(port: number) {
  const agent = new Agent({ keepAlive: true, maxSockets: MAX_IN_FLIGHT, maxTotalSockets: MAX_IN_FLIGHT, maxFreeSockets: 64 });
  return {
    send(turnId: string, scenario: Scenario, payload: Payload, signal: AbortSignal, uploadGapMs: number, onSocket: () => void): Promise<Response> {
      return new Promise((resolve, reject) => {
        let pace: ReturnType<typeof setTimeout> | undefined;
        const turn = request({
          hostname: HOST, port, method: "POST", path: PATHS[scenario.route], agent, signal,
          headers: {
            "content-type": "application/json",
            "content-length": payload.bytes.byteLength,
            "accept-encoding": "identity",
            ...(scenario.encoding !== "identity" ? { "content-encoding": scenario.encoding } : {}),
            "x-opencodex-api-key": ADMISSION,
            [TURN_ID_HEADER]: turnId,
            "anthropic-version": "2023-06-01",
          },
        }, incoming => {
          clearTimeout(connect);
          const status = incoming.statusCode;
          if (!status || status < 200 || status > 599) {
            incoming.destroy();
            reject(new Error("Invalid HTTP response status"));
            return;
          }
          const contentType = incoming.headers["content-type"];
          const headers = typeof contentType === "string" ? { "content-type": contentType } : undefined;
          if (status === 204 || status === 205 || status === 304) {
            incoming.resume();
            resolve(new Response(null, { status, headers }));
            return;
          }
          // IncomingMessage emits byte chunks unless setEncoding was called.
          const body = Readable.toWeb(incoming);
          if (!(body instanceof ReadableStream)) {
            incoming.destroy();
            reject(new Error("The fixture client requires a Web response stream"));
            return;
          }
          resolve(new Response(body, { status, headers }));
        });
        const connect = setTimeout(() => turn.destroy(new Error("Local socket connection deadline")), 2000);
        turn.on("error", reject);
        turn.once("close", () => { clearTimeout(connect); clearTimeout(pace); });
        turn.once("socket", socket => {
          const connected = () => {
            clearTimeout(connect);
            onSocket();
          };
          if (socket.connecting) socket.once("connect", connected);
          else connected();
        });
        if (!scenario.slowUpload) {
          turn.end(payload.bytes);
          return;
        }
        const middle = Math.floor(payload.bytes.byteLength / 2);
        turn.write(payload.bytes.subarray(0, middle));
        pace = setTimeout(() => turn.end(payload.bytes.subarray(middle)), uploadGapMs);
      });
    },
    stop: () => agent.destroy(),
  };
}
