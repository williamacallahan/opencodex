import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestLogEntry } from "./request-log";

type Wire = "http" | "websocket";
interface SendObservation {
  wire: Wire;
  attemptStartMs?: number;
  physicalSendMs: number;
  upstreamHeadersMs?: number;
  firstUpstreamEventMs?: number;
  firstUpstreamContentMs?: number;
}

// Keep late enqueue observations on the existing live log row, not in a second request index
// or the durable usage ledger. The provider terminal can finalize the row before translation.
export const TRANSLATED_MESSAGES_TIMING = Symbol("translated-messages-timing");
type TimedLogEntry = RequestLogEntry & { [TRANSLATED_MESSAGES_TIMING]?: TranslatedMessagesTiming };

export function translatedMessagesTimingFields(entry: TimedLogEntry) {
  return entry[TRANSLATED_MESSAGES_TIMING]?.fields(entry);
}

export const translatedMessagesTiming = new AsyncLocalStorage<TranslatedMessagesTiming | undefined>();
const httpObservations = new WeakMap<Response, { timing: TranslatedMessagesTiming; send: SendObservation }>();

/** The pacing wrapper owns the same upstream bytes; it changes only the lease lifetime. */
export function carryTranslatedMessagesHttpObservation(source: Response, paced: Response): Response {
  const observation = httpObservations.get(source);
  if (observation && source !== paced) httpObservations.set(paced, observation);
  return paced;
}

export class TranslatedMessagesTiming {
  private readonly clockStart = performance.now();
  private readonly offset: number;
  private firstSend?: SendObservation;
  private repeated = false;
  private firstVisibleOutputMs?: number;

  constructor(private readonly requestStartedAt: number) {
    // Align once with the existing request's wall-clock origin. Subsequent waits use a single
    // monotonic proxy clock; an invalid origin never becomes a zero-valued sample.
    this.offset = Date.now() - requestStartedAt;
  }

  private elapsed(): number | undefined {
    if (!Number.isFinite(this.offset) || this.offset < 0) return;
    return this.offset + performance.now() - this.clockStart;
  }

  send(wire: Wire): SendObservation | undefined {
    if (this.firstSend) {
      this.repeated = true;
      return;
    }
    const physicalSendMs = this.elapsed();
    if (physicalSendMs === undefined) return;
    return this.firstSend = { wire, physicalSendMs };
  }

  attemptStarted(at: number | undefined): void {
    if (!this.firstSend || this.repeated || at === undefined) return;
    const attemptStartMs = at - this.requestStartedAt;
    if (attemptStartMs >= 0 && attemptStartMs <= this.firstSend.physicalSendMs) {
      this.firstSend.attemptStartMs = attemptStartMs;
    }
  }

  httpHeaders(response: Response, send: SendObservation): void {
    send.upstreamHeadersMs = this.elapsed();
    if (response.ok && response.body && send.upstreamHeadersMs !== undefined) {
      httpObservations.set(response, { timing: this, send });
    }
  }

  /** Stop inspecting once the physical stream offers text or a tool, before any downstream filtering. */
  event(send: SendObservation, payload: unknown, eventName?: string): boolean {
    if (this.repeated || send.firstUpstreamContentMs !== undefined) return true;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    const type = eventName?.trim() || ("type" in payload ? payload.type : undefined);
    if (typeof type !== "string" || (!type.startsWith("response.") && type !== "error") || type === "response.heartbeat") return false;
    send.firstUpstreamEventMs ??= this.elapsed();
    if (type === "response.output_text.delta") {
      if (!("delta" in payload) || typeof payload.delta !== "string" || !payload.delta) return false;
    } else {
      if (!("item" in payload) || !payload.item || typeof payload.item !== "object" || !("type" in payload.item)) return false;
      if (!(type === "response.output_item.added" && payload.item.type === "function_call")
        && !(type === "response.output_item.done" && payload.item.type === "web_search_call")) return false;
    }
    send.firstUpstreamContentMs = this.elapsed();
    return true;
  }

  readonly visible = (): void => {
    this.firstVisibleOutputMs ??= this.elapsed();
  };

  fields(entry: Pick<RequestLogEntry, "attempts">) {
    const firstVisibleOutput = this.firstVisibleOutputMs;
    const comparable = !this.repeated && entry.attempts?.length === 1
      && entry.attempts[0]?.sendCount === 1 && entry.attempts[0].adapter === "openai-responses";
    const send = comparable ? this.firstSend : undefined;
    return send || firstVisibleOutput !== undefined ? { translatedMessagesTiming: {
      ...send,
      ...(firstVisibleOutput === undefined ? {} : { firstVisibleOutputMs: firstVisibleOutput }),
    } } : {};
  }
}

/** Only inspect already parsed provider events, and only for the matching physical HTTP response. */
export function translatedMessagesHttpEventObserver(response: Response): ((payload: unknown, eventName?: string) => void) | undefined {
  let observation = httpObservations.get(response);
  if (!observation) return;
  return (payload, eventName) => {
    if (observation?.timing.event(observation.send, payload, eventName)) {
      httpObservations.delete(response);
      observation = undefined;
    }
  };
}
