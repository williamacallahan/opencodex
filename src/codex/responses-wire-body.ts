/** Up to three WS-only edits split the compact HTTP object into at most four unchanged spans. */
type Field = "stream" | "type" | "client_metadata";
interface Span { field?: Field; start: number; end: number }

/** Per build, never per conversation: the offsets refer only to this exact serialized HTTP body. */
export class ResponsesWireBody {
  readonly text: string;
  private readonly spans: Span[] = [];

  constructor(record: Record<string, unknown>) {
    // Serialize groups as objects, not values: JSON omission and the key passed to a nested toJSON
    // must be the same as in JSON.stringify(record). Only plain, transport-built roots use this path.
    let group: Record<string, unknown> = Object.create(null);
    let text = "{";
    const append = (members: Record<string, unknown>, field?: Field) => {
      const json = JSON.stringify(members);
      if (json.length === 2 && !field) return;
      if (json.length > 2 && text.length > 1) text += ",";
      const start = text.length;
      text += json.slice(1, -1);
      this.spans.push({ field, start, end: text.length });
    };
    for (const key of Object.keys(record)) {
      if (key === "stream" || key === "type" || key === "client_metadata") {
        append(group);
        append({ [key]: record[key] }, key);
        group = Object.create(null);
      } else group[key] = record[key];
    }
    append(group);
    this.text = text + "}";
  }

  /** `applyLiteMetadata` may add metadata before `type`, or replace it in its original slot. */
  createFrame(original: Record<string, unknown>, frame: Record<string, unknown>): string {
    const parts: string[] = [];
    let hadType = false, hadMetadata = false;
    const type = '"type":"response.create"';
    const metadata = () => `"client_metadata":${JSON.stringify(frame.client_metadata)}`;
    for (const { field, start, end } of this.spans) {
      if (field === "stream") continue;
      if (field === "type") { parts.push(type); hadType = true; continue; }
      if (field === "client_metadata") {
        hadMetadata = true;
        if (frame.client_metadata !== original.client_metadata) { parts.push(metadata()); continue; }
      }
      if (end > start) parts.push(this.text.slice(start, end));
    }
    if (!hadMetadata && frame.client_metadata !== undefined) parts.push(metadata());
    if (!hadType) parts.push(type);
    return `{${parts.join(",")}}`;
  }
}
