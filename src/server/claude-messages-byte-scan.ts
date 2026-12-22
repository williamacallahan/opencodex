import { sniffImageDimensions } from "../adapters/anthropic-image-guard";
import { isRec } from "../claude/inbound-records";
import { estimateTokensFromCharacterCounts } from "../lib/token-estimate";
import { claudeRequestShapeFromParts, type ClaudeRequestShape } from "./claude-request-shape";
import { DuplicateJsonKeyError } from "./json-body-parse";

const MAX_DEPTH = 1024;
const SUPPLEMENTARY_HAN = /\p{Script=Han}/uy;
// 1 iff byte is an unescaped, printable ASCII JSON string character (0x20..0x7f, excluding '"' and '\\').
const ASCII_SAFE_JSON_STRING = new Uint8Array(256);
for (let b = 0x20; b < 0x80; b += 1) {
  if (b !== 0x22 && b !== 0x5c) ASCII_SAFE_JSON_STRING[b] = 1;
}

export interface StrictMessagesInputEstimateStats {
  partCount: number;
  totalChars: number;
  totalCjk: number;
  attachmentTokens: number;
}

export interface StrictMessagesBodyScan {
  isObject: boolean;
  model?: unknown;
  stream: boolean;
  maxTokens?: number;
  serviceTier?: string;
  metadata?: Record<string, unknown>;
  outputConfig?: Record<string, unknown>;
  thinking?: Record<string, unknown>;
  systemSpan?: [number, number];
  toolsSpan?: [number, number];
  messagesCount: number;
  messagesPrefixSpans: Array<[number, number]>;
  systemRoleMessageSpans: Array<[number, number]>;
  compactBytes: number;
  inputEstimateStats: StrictMessagesInputEstimateStats;
}

interface PendingAttachment {
  hasBackslash: boolean;
  dataStart: number;
  dataEnd: number;
  dataChars: number;
  dataCjk: number;
}

interface BlockTrack {
  kind: "msg-block" | "tool-result-block";
  typeValue?: string;
  source?: SourceTrack;
  pendingNested?: PendingAttachment[];
}

interface SourceTrack {
  typeValue?: string;
  dataStart: number;
  dataEnd: number;
  dataHasBackslash: boolean;
  dataChars: number;
  dataCjk: number;
  dataValid: boolean;
}

const enum ContainerKind {
  OtherObj = 0,
  OtherArr = 1,
  RootObj = 2,
  MessagesArr = 3,
  MessageObj = 4,
  MessageContentArr = 5,
  MsgBlockObj = 6,
  MsgBlockSourceObj = 7,
  ToolResultContentArr = 8,
  ToolResultBlockObj = 9,
  ToolResultSourceObj = 10,
}

const enum Phase {
  First = 0,
  Key = 1,
  Colon = 2,
  Value = 3,
  CommaOrEnd = 4,
}

interface StackFrame {
  kind: ContainerKind;
  phase: Phase;
  key?: string;
  valStart: number;
  /** True while scanning a top-level value that contributes to estimate stats. */
  estPart: 0 | 1 | 2 | 3; // 0=none, 1=system, 2=messages, 3=tools
  /** Message role flag for MessageObj. */
  isSystemRole?: boolean;
  /** Element start index for MessagesArr. */
  elemStart?: number;
  /** Element index for MessagesArr. */
  elemIndex?: number;
  /** Attachment tracking state for block/source objects. */
  block?: BlockTrack;
  /** Direct reference to parent block track (for ToolResultContentArr / SourceObj). */
  parentBlock?: BlockTrack;
  /** Saved source fields for SourceObj. */
  source?: SourceTrack;
  /** True when inside a field whose value is tracked for estimate subtraction (source.data). */
  isSourceData?: boolean;
  /** Remembered pre-key string value metadata for top-level / message / block fields. */
  pendingKey?: string;
}

function isWhitespace(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

function isHexDigit(b: number): boolean {
  return (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);
}

function hexValue(b: number): number {
  if (b <= 0x39) return b - 0x30;
  if (b <= 0x46) return b - 0x37;
  return b - 0x57;
}

function isCjkBmpCodeUnit(c: number): boolean {
  if (c < 0x1100) return false;
  return (c >= 0xac00 && c <= 0xd7a3)
    || c <= 0x11ff
    || (c >= 0x3130 && c <= 0x318f)
    || (c >= 0x4e00 && c <= 0x9fff)
    || (c >= 0x3400 && c <= 0x4dbf)
    || (c >= 0x3040 && c <= 0x30ff);
}

function isSupplementaryHan(codePoint: number): boolean {
  if (codePoint < 0x20000) return false;
  SUPPLEMENTARY_HAN.lastIndex = 0;
  return SUPPLEMENTARY_HAN.test(String.fromCodePoint(codePoint));
}

function parseSlice(bytes: Uint8Array, start: number, end: number): unknown {
  return JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start).toString("utf8"));
}

function decodeStringSlice(bytes: Uint8Array, start: number, end: number, hasBackslash: boolean): string {
  if (hasBackslash) {
    return JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start).toString("utf8")) as string;
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset + start + 1, end - start - 2).toString("utf8");
}

function estimateAttachmentTokensFromSlice(bytes: Uint8Array, att: PendingAttachment): number {
  if (!att.hasBackslash && att.dataChars === att.dataEnd - att.dataStart) {
    const innerStart = att.dataStart + 1;
    const innerLen = att.dataEnd - att.dataStart - 2;
    const prefixLen = Math.min(innerLen, 65536);
    const prefix = Buffer.from(bytes.buffer, bytes.byteOffset + innerStart, prefixLen).toString("latin1");
    const dims = sniffImageDimensions(prefix);
    if (dims) return Math.max(256, Math.ceil((dims.width * dims.height) / 750));
    let unpadded = innerLen;
    if (innerLen >= 2 && bytes[att.dataEnd - 2] === 0x3d && bytes[att.dataEnd - 3] === 0x3d) unpadded -= 2;
    else if (innerLen >= 1 && bytes[att.dataEnd - 2] === 0x3d) unpadded -= 1;
    return Math.max(256, Math.ceil(Math.floor((unpadded * 3) / 4) / 512));
  }
  const data = parseSlice(bytes, att.dataStart, att.dataEnd) as string;
  const dims = sniffImageDimensions(data);
  if (dims) return Math.max(256, Math.ceil((dims.width * dims.height) / 750));
  const unpadded = data.endsWith("==") ? data.length - 2 : data.endsWith("=") ? data.length - 1 : data.length;
  return Math.max(256, Math.ceil(Math.floor((unpadded * 3) / 4) / 512));
}

function parseHex4(bytes: Uint8Array, pos: number, len: number): number {
  if (pos + 4 > len) throw new SyntaxError("Invalid unicode escape in JSON");
  const a = bytes[pos]!;
  const b = bytes[pos + 1]!;
  const c = bytes[pos + 2]!;
  const d = bytes[pos + 3]!;
  if (!isHexDigit(a) || !isHexDigit(b) || !isHexDigit(c) || !isHexDigit(d)) {
    throw new SyntaxError("Invalid unicode escape in JSON");
  }
  return (hexValue(a) << 12) | (hexValue(b) << 8) | (hexValue(c) << 4) | hexValue(d);
}

interface StringScanResult {
  end: number;
  hasBackslash: boolean;
  /** Number of UTF-16 code units in `JSON.stringify(decoded)` including quotes. */
  jsonChars: number;
  /** Number of UTF-16 code units in decoded string (no quotes). */
  decodedChars: number;
  cjk: number;
}

function scanJsonString(bytes: Uint8Array, start: number, len: number, measure: boolean): StringScanResult {
  let i = start + 1;
  let hasBackslash = false;
  let jsonChars = 2; // surrounding quotes
  let decodedChars = 0;
  let cjk = 0;
  while (i < len) {
    const b = bytes[i]!;
    if (b === 0x22) { // '"'
      return { end: i + 1, hasBackslash, jsonChars, decodedChars, cjk };
    }
    if (b < 0x20) {
      throw new SyntaxError("Unescaped control character in JSON string");
    }
    if (b === 0x5c) { // '\\'
      hasBackslash = true;
      i += 1;
      if (i >= len) throw new SyntaxError("Unterminated escape in JSON string");
      const esc = bytes[i]!;
      switch (esc) {
        case 0x22: case 0x5c: case 0x62: case 0x66: case 0x6e: case 0x72: case 0x74:
          i += 1;
          if (measure) { jsonChars += 2; decodedChars += 1; }
          break;
        case 0x2f: // '\/' serializes as '/' (1 char) in JSON.stringify
          i += 1;
          if (measure) { jsonChars += 1; decodedChars += 1; }
          break;
        case 0x75: { // '\uXXXX'
          const code = parseHex4(bytes, i + 1, len);
          i += 5;
          if (measure) {
            if (code >= 0xd800 && code <= 0xdbff) {
              // Check for valid following low surrogate escape.
              if (i + 6 <= len && bytes[i] === 0x5c && bytes[i + 1] === 0x75) {
                const next = parseHex4(bytes, i + 2, len);
                if (next >= 0xdc00 && next <= 0xdfff) {
                  i += 6;
                  jsonChars += 2;
                  decodedChars += 2;
                  const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
                  if (isSupplementaryHan(cp)) cjk += 2;
                  break;
                }
              }
              // Unpaired high surrogate serializes as \uXXXX (6 chars)
              jsonChars += 6;
              decodedChars += 1;
            } else if (code >= 0xdc00 && code <= 0xdfff) {
              jsonChars += 6;
              decodedChars += 1;
            } else if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x0c || code === 0x0a || code === 0x0d || code === 0x09) {
              jsonChars += 2;
              decodedChars += 1;
            } else if (code < 0x20) {
              jsonChars += 6;
              decodedChars += 1;
            } else {
              jsonChars += 1;
              decodedChars += 1;
              if (isCjkBmpCodeUnit(code)) cjk += 1;
            }
          }
          break;
        }
        default:
          throw new SyntaxError("Invalid escape character in JSON string");
      }
      continue;
    }
    if (b < 0x80) {
      const runStart = i;
      i += 1;
      while (i < len && ASCII_SAFE_JSON_STRING[bytes[i]!] === 1) i += 1;
      if (measure) {
        const count = i - runStart;
        jsonChars += count;
        decodedChars += count;
      }
      continue;
    }
    // Multi-byte UTF-8 sequence.
    if (b < 0xc2) {
      // Invalid continuation or overlong leading byte; mirror TextDecoder U+FFFD replacement.
      i += 1;
      if (measure) { jsonChars += 1; decodedChars += 1; }
    } else if (b <= 0xdf) {
      const valid = i + 1 < len && (bytes[i + 1]! & 0xc0) === 0x80;
      i += valid ? 2 : 1;
      if (measure) { jsonChars += 1; decodedChars += 1; }
    } else if (b <= 0xef) {
      const b1 = i + 1 < len ? bytes[i + 1]! : 0;
      const b2 = i + 2 < len ? bytes[i + 2]! : 0;
      const validB1 = b === 0xe0 ? b1 >= 0xa0 && b1 <= 0xbf
        : b === 0xed ? b1 >= 0x80 && b1 <= 0x9f
          : (b1 & 0xc0) === 0x80;
      if (i + 2 < len && validB1 && (b2 & 0xc0) === 0x80) {
        if (measure) {
          const cp = ((b & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
          jsonChars += 1;
          decodedChars += 1;
          if (isCjkBmpCodeUnit(cp)) cjk += 1;
        }
        i += 3;
      } else {
        // Maximal subpart of ill-formed UTF-8 sequence emits one U+FFFD.
        i += i + 1 < len && validB1 ? 2 : 1;
        if (measure) { jsonChars += 1; decodedChars += 1; }
      }
    } else if (b <= 0xf4) {
      const b1 = i + 1 < len ? bytes[i + 1]! : 0;
      const b2 = i + 2 < len ? bytes[i + 2]! : 0;
      const b3 = i + 3 < len ? bytes[i + 3]! : 0;
      const validB1 = b === 0xf0 ? b1 >= 0x90 && b1 <= 0xbf
        : b === 0xf4 ? b1 >= 0x80 && b1 <= 0x8f
          : (b1 & 0xc0) === 0x80;
      const validB2 = (b2 & 0xc0) === 0x80;
      const validB3 = (b3 & 0xc0) === 0x80;
      if (i + 3 < len && validB1 && validB2 && validB3) {
        if (measure) {
          const cp = ((b & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
          jsonChars += 2;
          decodedChars += 2;
          if (isSupplementaryHan(cp)) cjk += 2;
        }
        i += 4;
      } else {
        i += validB1 ? (validB2 ? 3 : 2) : 1;
        if (measure) { jsonChars += 1; decodedChars += 1; }
      }
    } else {
      i += 1;
      if (measure) { jsonChars += 1; decodedChars += 1; }
    }
  }
  throw new SyntaxError("Unterminated JSON string");
}

function scanJsonNumber(bytes: Uint8Array, start: number, len: number): number {
  let i = start;
  if (bytes[i] === 0x2d) { // '-'
    i += 1;
    if (i >= len) throw new SyntaxError("Invalid JSON number");
  }
  const first = bytes[i]!;
  if (first === 0x30) {
    i += 1;
  } else if (first >= 0x31 && first <= 0x39) {
    i += 1;
    while (i < len && bytes[i]! >= 0x30 && bytes[i]! <= 0x39) i += 1;
  } else {
    throw new SyntaxError("Invalid JSON number");
  }
  if (i < len && bytes[i] === 0x2e) { // '.'
    i += 1;
    if (i >= len || bytes[i]! < 0x30 || bytes[i]! > 0x39) throw new SyntaxError("Invalid JSON number");
    while (i < len && bytes[i]! >= 0x30 && bytes[i]! <= 0x39) i += 1;
  }
  if (i < len && (bytes[i] === 0x65 || bytes[i] === 0x45)) { // 'e' / 'E'
    i += 1;
    if (i < len && (bytes[i] === 0x2b || bytes[i] === 0x2d)) i += 1;
    if (i >= len || bytes[i]! < 0x30 || bytes[i]! > 0x39) throw new SyntaxError("Invalid JSON number");
    while (i < len && bytes[i]! >= 0x30 && bytes[i]! <= 0x39) i += 1;
  }
  return i;
}

function matchLiteral(bytes: Uint8Array, pos: number, len: number, expected: readonly number[]): number {
  if (pos + expected.length > len) throw new SyntaxError("Unexpected end of JSON input");
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[pos + i] !== expected[i]) throw new SyntaxError("Invalid JSON token");
  }
  return pos + expected.length;
}

const TRUE_BYTES = [0x74, 0x72, 0x75, 0x65] as const;
const FALSE_BYTES = [0x66, 0x61, 0x6c, 0x73, 0x65] as const;
const NULL_BYTES = [0x6e, 0x75, 0x6c, 0x6c] as const;

function canonicalNumberChars(bytes: Uint8Array, start: number, end: number): number {
  // Fast path: most JSON numbers are short canonical integers/decimals.
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start).toString("ascii");
  const num = Number(raw);
  return Number.isFinite(num) ? String(num).length : 4;
}

function skipWs(bytes: Uint8Array, pos: number, len: number): number {
  while (pos < len && isWhitespace(bytes[pos]!)) pos += 1;
  return pos;
}

interface PartEstimate {
  present: boolean;
  chars: number;
  cjk: number;
  attachmentTokens: number;
}

/**
 * Single-pass iterative RFC 8259 JSON byte validator and metadata scanner for strict/hybrid
 * Anthropic Messages ingress. Extracts top-level metadata, byte spans for `system`, `tools`,
 * `messages[0..2]`, and system-role messages, plus `estimateClaudeRequestTokens`-equivalent
 * counters without materializing a full JS AST.
 */
export function scanStrictMessagesJsonBytes(
  decoded: Uint8Array,
  options?: { rejectDuplicateTopLevelKeys?: boolean },
): StrictMessagesBodyScan {
  const len = decoded.byteLength;
  let pos = skipWs(decoded, 0, len);
  if (pos >= len) throw new SyntaxError("Unexpected end of JSON input");

  let model: unknown;
  let stream = false;
  let maxTokens: number | undefined;
  let serviceTier: string | undefined;
  let metadata: Record<string, unknown> | undefined;
  let outputConfig: Record<string, unknown> | undefined;
  let thinking: Record<string, unknown> | undefined;
  let systemSpan: [number, number] | undefined;
  let toolsSpan: [number, number] | undefined;
  let messagesCount = 0;
  const messagesPrefixSpans: Array<[number, number]> = [];
  const systemRoleMessageSpans: Array<[number, number]> = [];
  const seenKeys = options?.rejectDuplicateTopLevelKeys ? new Set<string>() : undefined;
  let compactBytes = 0;

  const partStats: [PartEstimate, PartEstimate, PartEstimate] = [
    { present: false, chars: 0, cjk: 0, attachmentTokens: 0 }, // system
    { present: false, chars: 0, cjk: 0, attachmentTokens: 0 }, // messages
    { present: false, chars: 0, cjk: 0, attachmentTokens: 0 }, // tools
  ];
  let activeEstPart: 0 | 1 | 2 | 3 = 0;

  const addEstChars = (chars: number, cjk = 0): void => {
    if (activeEstPart === 0) return;
    const target = partStats[activeEstPart - 1]!;
    target.chars += chars;
    target.cjk += cjk;
  };

  const resetEstPart = (part: 1 | 2 | 3): void => {
    const target = partStats[part - 1]!;
    target.present = true;
    target.chars = 0;
    target.cjk = 0;
    target.attachmentTokens = 0;
  };

  const applyTopLevelValue = (key: string, start: number, end: number, strRes?: StringScanResult): void => {
    switch (key) {
      case "model":
        model = strRes ? decodeStringSlice(decoded, start, end, strRes.hasBackslash) : parseSlice(decoded, start, end);
        break;
      case "stream":
        stream = parseSlice(decoded, start, end) === true;
        break;
      case "max_tokens": {
        const val = parseSlice(decoded, start, end);
        maxTokens = typeof val === "number" && Number.isFinite(val) && val > 0 ? val : undefined;
        break;
      }
      case "service_tier": {
        const val = strRes ? decodeStringSlice(decoded, start, end, strRes.hasBackslash) : parseSlice(decoded, start, end);
        serviceTier = typeof val === "string" ? val : undefined;
        break;
      }
      case "metadata": {
        const val = parseSlice(decoded, start, end);
        metadata = isRec(val) ? val : undefined;
        break;
      }
      case "output_config": {
        const val = parseSlice(decoded, start, end);
        outputConfig = isRec(val) ? val : undefined;
        break;
      }
      case "thinking": {
        const val = parseSlice(decoded, start, end);
        thinking = isRec(val) ? val : undefined;
        break;
      }
      case "system":
        systemSpan = [start, end];
        if (strRes) {
          // estimateClaudeRequestTokens measures string `system` unquoted (no surrounding quotes).
          partStats[0].chars = strRes.decodedChars;
          partStats[0].cjk = strRes.cjk;
        }
        break;
      case "tools":
        toolsSpan = [start, end];
        break;
      default:
        break;
    }
  };

  const isRootObject = decoded[pos] === 0x7b; // '{'
  const stack: StackFrame[] = [];

  const pushFrame = (frame: StackFrame): void => {
    if (stack.length >= MAX_DEPTH) throw new SyntaxError("JSON nesting too deep");
    stack.push(frame);
  };

  const finalizeClosedContainer = (closed: StackFrame, endPos: number): void => {
    const parent = stack.length > 0 ? stack[stack.length - 1] : undefined;
    if (closed.kind === ContainerKind.MessagesArr) {
      // Closed top-level messages array.
      activeEstPart = 0;
    } else if (closed.kind === ContainerKind.MessageObj && parent?.kind === ContainerKind.MessagesArr) {
      const elemStart = closed.elemStart!;
      const elemIndex = closed.elemIndex!;
      if (elemIndex < 3) messagesPrefixSpans.push([elemStart, endPos]);
      if (closed.isSystemRole) systemRoleMessageSpans.push([elemStart, endPos]);
    } else if (closed.kind === ContainerKind.MsgBlockObj && closed.block) {
      const blk = closed.block;
      if ((blk.typeValue === "image" || blk.typeValue === "document") && blk.source?.typeValue === "base64" && blk.source.dataValid) {
        const att: PendingAttachment = {
          hasBackslash: blk.source.dataHasBackslash,
          dataStart: blk.source.dataStart,
          dataEnd: blk.source.dataEnd,
          dataChars: blk.source.dataChars,
          dataCjk: blk.source.dataCjk,
        };
        partStats[1].attachmentTokens += estimateAttachmentTokensFromSlice(decoded, att);
        partStats[1].chars -= att.dataChars - 2;
        partStats[1].cjk -= att.dataCjk;
      } else if (blk.typeValue === "tool_result" && blk.pendingNested) {
        for (const att of blk.pendingNested) {
          partStats[1].attachmentTokens += estimateAttachmentTokensFromSlice(decoded, att);
          partStats[1].chars -= att.dataChars - 2;
          partStats[1].cjk -= att.dataCjk;
        }
      }
    } else if (closed.kind === ContainerKind.ToolResultBlockObj && closed.block) {
      const blk = closed.block;
      if ((blk.typeValue === "image" || blk.typeValue === "document") && blk.source?.typeValue === "base64" && blk.source.dataValid && closed.parentBlock) {
        (closed.parentBlock.pendingNested ??= []).push({
          hasBackslash: blk.source.dataHasBackslash,
          dataStart: blk.source.dataStart,
          dataEnd: blk.source.dataEnd,
          dataChars: blk.source.dataChars,
          dataCjk: blk.source.dataCjk,
        });
      } else if (blk.typeValue === "tool_result" && blk.pendingNested && closed.parentBlock) {
        (closed.parentBlock.pendingNested ??= []).push(...blk.pendingNested);
      }
    } else if ((closed.kind === ContainerKind.MsgBlockSourceObj || closed.kind === ContainerKind.ToolResultSourceObj) && closed.source && closed.parentBlock) {
      closed.parentBlock.source = closed.source;
    }

    if (parent?.kind === ContainerKind.RootObj && parent.pendingKey !== undefined) {
      applyTopLevelValue(parent.pendingKey, closed.valStart, endPos);
      parent.pendingKey = undefined;
      activeEstPart = 0;
    } else if (parent?.kind === ContainerKind.MessagesArr && closed.kind !== ContainerKind.MessageObj) {
      const elemStart = closed.valStart;
      const elemIndex = closed.elemIndex ?? messagesCount - 1;
      if (elemIndex < 3) messagesPrefixSpans.push([elemStart, endPos]);
    } else if (parent) {
      if (parent.kind === ContainerKind.MessageObj && parent.pendingKey === "role") {
        parent.isSystemRole = false;
      } else if ((parent.kind === ContainerKind.MsgBlockObj || parent.kind === ContainerKind.ToolResultBlockObj) && parent.block) {
        if (parent.pendingKey === "type") parent.block.typeValue = undefined;
        else if (parent.pendingKey === "source" && closed.kind !== ContainerKind.MsgBlockSourceObj && closed.kind !== ContainerKind.ToolResultSourceObj) {
          parent.block.source = undefined;
        } else if (parent.pendingKey === "content" && closed.kind !== ContainerKind.ToolResultContentArr) {
          parent.block.pendingNested = undefined;
        }
      } else if ((parent.kind === ContainerKind.MsgBlockSourceObj || parent.kind === ContainerKind.ToolResultSourceObj) && parent.source) {
        if (parent.pendingKey === "type") parent.source.typeValue = undefined;
        else if (parent.pendingKey === "data") parent.source.dataValid = false;
      }
      parent.pendingKey = undefined;
    }
    if (parent) {
      parent.phase = Phase.CommaOrEnd;
    }
  };

  // Start root value loop.
  let expectingRoot = true;
  while (expectingRoot || stack.length > 0) {
    pos = skipWs(decoded, pos, len);
    if (pos >= len) throw new SyntaxError("Unexpected end of JSON input");

    if (!expectingRoot) {
      const top = stack[stack.length - 1]!;
      const isObj = top.kind === ContainerKind.RootObj
        || top.kind === ContainerKind.MessageObj
        || top.kind === ContainerKind.MsgBlockObj
        || top.kind === ContainerKind.MsgBlockSourceObj
        || top.kind === ContainerKind.ToolResultBlockObj
        || top.kind === ContainerKind.ToolResultSourceObj
        || top.kind === ContainerKind.OtherObj;

      const ch = decoded[pos]!;
      if (isObj) {
        if (top.phase === Phase.First) {
          if (ch === 0x7d) { // '}'
            pos += 1;
            compactBytes += 1;
            addEstChars(1);
            stack.pop();
            finalizeClosedContainer(top, pos);
            continue;
          }
          top.phase = Phase.Key;
        }
        if (top.phase === Phase.Key) {
          if (ch !== 0x22) throw new SyntaxError("Expected string key in JSON object");
          const keyStart = pos;
          const measureKey = activeEstPart !== 0;
          const keyRes = scanJsonString(decoded, pos, len, measureKey);
          pos = keyRes.end;
          compactBytes += pos - keyStart;
          if (measureKey) addEstChars(keyRes.jsonChars, keyRes.cjk);

          if (top.kind === ContainerKind.RootObj) {
            const key = decodeStringSlice(decoded, keyStart, pos, keyRes.hasBackslash);
            if (seenKeys) {
              if (seenKeys.has(key)) throw new DuplicateJsonKeyError(key);
              seenKeys.add(key);
            }
            top.pendingKey = key;
          } else if (
            top.kind === ContainerKind.MessageObj
            || top.kind === ContainerKind.MsgBlockObj
            || top.kind === ContainerKind.MsgBlockSourceObj
            || top.kind === ContainerKind.ToolResultBlockObj
            || top.kind === ContainerKind.ToolResultSourceObj
          ) {
            top.pendingKey = decodeStringSlice(decoded, keyStart, pos, keyRes.hasBackslash);
          } else {
            top.pendingKey = undefined;
          }
          top.phase = Phase.Colon;
          continue;
        }
        if (top.phase === Phase.Colon) {
          if (ch !== 0x3a) throw new SyntaxError("Expected ':' after object key");
          pos += 1;
          compactBytes += 1;
          addEstChars(1);
          top.phase = Phase.Value;
          // Fall through to read value.
          pos = skipWs(decoded, pos, len);
          if (pos >= len) throw new SyntaxError("Unexpected end of JSON input");
        } else if (top.phase === Phase.CommaOrEnd) {
          if (ch === 0x2c) { // ','
            pos += 1;
            compactBytes += 1;
            addEstChars(1);
            top.phase = Phase.Key;
            continue;
          }
          if (ch === 0x7d) { // '}'
            pos += 1;
            compactBytes += 1;
            addEstChars(1);
            stack.pop();
            finalizeClosedContainer(top, pos);
            continue;
          }
          throw new SyntaxError("Expected ',' or '}' in JSON object");
        }
      } else {
        // Array container.
        if (top.phase === Phase.First) {
          if (ch === 0x5d) { // ']'
            pos += 1;
            compactBytes += 1;
            addEstChars(1);
            stack.pop();
            finalizeClosedContainer(top, pos);
            continue;
          }
          top.phase = Phase.Value;
        } else if (top.phase === Phase.CommaOrEnd) {
          if (ch === 0x2c) { // ','
            pos += 1;
            compactBytes += 1;
            addEstChars(1);
            top.phase = Phase.Value;
            pos = skipWs(decoded, pos, len);
            if (pos >= len) throw new SyntaxError("Unexpected end of JSON input");
          } else if (ch === 0x5d) { // ']'
            pos += 1;
            compactBytes += 1;
            addEstChars(1);
            stack.pop();
            finalizeClosedContainer(top, pos);
            continue;
          } else {
            throw new SyntaxError("Expected ',' or ']' in JSON array");
          }
        }
      }
    }

    // Read a JSON value starting at `pos`.
    const parent = expectingRoot ? undefined : stack[stack.length - 1]!;
    expectingRoot = false;
    const valStart = pos;
    const b = decoded[pos]!;

    // Update active estimate part when entering a top-level value.
    let enteredTopEstPart: 0 | 1 | 2 | 3 = 0;
    if (parent?.kind === ContainerKind.RootObj && parent.pendingKey !== undefined) {
      if (parent.pendingKey === "system") { enteredTopEstPart = 1; resetEstPart(1); activeEstPart = 1; }
      else if (parent.pendingKey === "messages") {
        enteredTopEstPart = 2;
        resetEstPart(2);
        activeEstPart = 2;
        messagesCount = 0;
        messagesPrefixSpans.length = 0;
        systemRoleMessageSpans.length = 0;
      }
      else if (parent.pendingKey === "tools") { enteredTopEstPart = 3; resetEstPart(3); activeEstPart = 3; }
    }

    const isMessagesElem = parent?.kind === ContainerKind.MessagesArr;
    const elemIndex = isMessagesElem ? messagesCount : undefined;
    if (isMessagesElem) messagesCount += 1;

    if (b === 0x7b) { // '{'
      pos += 1;
      compactBytes += 1;
      addEstChars(1);
      let kind = ContainerKind.OtherObj;
      let block: BlockTrack | undefined;
      let parentBlock: BlockTrack | undefined;
      let source: SourceTrack | undefined;
      if (isRootObject && stack.length === 0) {
        kind = ContainerKind.RootObj;
      } else if (isMessagesElem) {
        kind = ContainerKind.MessageObj;
      } else if (parent?.kind === ContainerKind.MessageContentArr) {
        kind = ContainerKind.MsgBlockObj;
        block = { kind: "msg-block" };
      } else if (parent?.kind === ContainerKind.ToolResultContentArr) {
        kind = ContainerKind.ToolResultBlockObj;
        block = { kind: "tool-result-block" };
        parentBlock = parent.parentBlock;
      } else if (parent?.kind === ContainerKind.MsgBlockObj && parent.pendingKey === "source" && parent.block) {
        kind = ContainerKind.MsgBlockSourceObj;
        parentBlock = parent.block;
        source = { dataStart: 0, dataEnd: 0, dataHasBackslash: false, dataChars: 0, dataCjk: 0, dataValid: false };
      } else if (parent?.kind === ContainerKind.ToolResultBlockObj && parent.pendingKey === "source" && parent.block) {
        kind = ContainerKind.ToolResultSourceObj;
        parentBlock = parent.block;
        source = { dataStart: 0, dataEnd: 0, dataHasBackslash: false, dataChars: 0, dataCjk: 0, dataValid: false };
      }
      pushFrame({
        kind,
        phase: Phase.First,
        valStart,
        estPart: enteredTopEstPart,
        ...(isMessagesElem ? { elemStart: valStart, elemIndex } : {}),
        ...(block ? { block } : {}),
        ...(parentBlock ? { parentBlock } : {}),
        ...(source ? { source } : {}),
      });
      continue;
    }

    if (b === 0x5b) { // '['
      pos += 1;
      compactBytes += 1;
      addEstChars(1);
      let kind = ContainerKind.OtherArr;
      let parentBlock: BlockTrack | undefined;
      if (parent?.kind === ContainerKind.RootObj && parent.pendingKey === "messages") {
        kind = ContainerKind.MessagesArr;
      } else if (parent?.kind === ContainerKind.MessageObj && parent.pendingKey === "content") {
        kind = ContainerKind.MessageContentArr;
      } else if ((parent?.kind === ContainerKind.MsgBlockObj || parent?.kind === ContainerKind.ToolResultBlockObj) && parent.pendingKey === "content" && parent.block) {
        kind = ContainerKind.ToolResultContentArr;
        parentBlock = parent.block;
        parent.block.pendingNested = undefined;
      }
      pushFrame({
        kind,
        phase: Phase.First,
        valStart,
        estPart: enteredTopEstPart,
        ...(isMessagesElem ? { elemStart: valStart, elemIndex } : {}),
        ...(parentBlock ? { parentBlock } : {}),
      });
      continue;
    }

    // Scalar value.
    let strRes: StringScanResult | undefined;
    if (b === 0x22) { // string
      strRes = scanJsonString(decoded, pos, len, activeEstPart !== 0);
      pos = strRes.end;
      compactBytes += pos - valStart;
      if (activeEstPart !== 0) addEstChars(strRes.jsonChars, strRes.cjk);
    } else if (b === 0x74) { // true
      pos = matchLiteral(decoded, pos, len, TRUE_BYTES);
      compactBytes += 4;
      addEstChars(4);
    } else if (b === 0x66) { // false
      pos = matchLiteral(decoded, pos, len, FALSE_BYTES);
      compactBytes += 5;
      addEstChars(5);
    } else if (b === 0x6e) { // null
      pos = matchLiteral(decoded, pos, len, NULL_BYTES);
      compactBytes += 4;
      addEstChars(4);
    } else if (b === 0x2d || (b >= 0x30 && b <= 0x39)) { // number
      pos = scanJsonNumber(decoded, pos, len);
      compactBytes += pos - valStart;
      if (activeEstPart !== 0) addEstChars(canonicalNumberChars(decoded, valStart, pos));
    } else {
      throw new SyntaxError(`Unexpected byte 0x${b.toString(16)} in JSON`);
    }

    // Record scalar values on enclosing frame.
    if (parent) {
      if (parent.kind === ContainerKind.RootObj && parent.pendingKey !== undefined) {
        // Match estimateClaudeRequestTokens: null system/messages/tools still count as partCount?
        // In estimateClaudeRequestTokens: `if (raw.system !== undefined) measurePart(raw.system)` -> yes, null counts as 4 chars & partCount += 1!
        applyTopLevelValue(parent.pendingKey, valStart, pos, strRes);
        parent.pendingKey = undefined;
        activeEstPart = 0;
      } else if (parent.kind === ContainerKind.MessageObj && parent.pendingKey === "role") {
        parent.isSystemRole = strRes !== undefined && decodeStringSlice(decoded, valStart, pos, strRes.hasBackslash) === "system";
        parent.pendingKey = undefined;
      } else if ((parent.kind === ContainerKind.MsgBlockObj || parent.kind === ContainerKind.ToolResultBlockObj) && parent.block) {
        if (parent.pendingKey === "type") {
          parent.block.typeValue = strRes ? decodeStringSlice(decoded, valStart, pos, strRes.hasBackslash) : undefined;
        } else if (parent.pendingKey === "source") {
          parent.block.source = undefined;
        } else if (parent.pendingKey === "content") {
          parent.block.pendingNested = undefined;
        }
        parent.pendingKey = undefined;
      } else if ((parent.kind === ContainerKind.MsgBlockSourceObj || parent.kind === ContainerKind.ToolResultSourceObj) && parent.source) {
        if (parent.pendingKey === "type") {
          parent.source.typeValue = strRes ? decodeStringSlice(decoded, valStart, pos, strRes.hasBackslash) : undefined;
        } else if (parent.pendingKey === "data") {
          if (strRes) {
            parent.source.dataStart = valStart;
            parent.source.dataEnd = pos;
            parent.source.dataHasBackslash = strRes.hasBackslash;
            parent.source.dataChars = strRes.jsonChars;
            parent.source.dataCjk = strRes.cjk;
            parent.source.dataValid = true;
          } else {
            parent.source.dataValid = false;
          }
        }
        parent.pendingKey = undefined;
      } else if (isMessagesElem && elemIndex !== undefined && elemIndex < 3) {
        messagesPrefixSpans.push([valStart, pos]);
      } else {
        parent.pendingKey = undefined;
      }
      parent.phase = Phase.CommaOrEnd;
    }
  }

  pos = skipWs(decoded, pos, len);
  if (pos !== len) throw new SyntaxError("Unexpected trailing data in JSON");

  if (!isRootObject) {
    return {
      isObject: false,
      stream: false,
      messagesCount: 0,
      messagesPrefixSpans: [],
      systemRoleMessageSpans: [],
      compactBytes,
      inputEstimateStats: { partCount: 0, totalChars: 0, totalCjk: 0, attachmentTokens: 0 },
    };
  }

  let partCount = 0;
  let totalChars = 0;
  let totalCjk = 0;
  let attachmentTokens = 0;
  for (const part of partStats) {
    if (!part.present) continue;
    partCount += 1;
    totalChars += part.chars;
    totalCjk += part.cjk;
    attachmentTokens += part.attachmentTokens;
  }

  return {
    isObject: true,
    model,
    stream,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(outputConfig !== undefined ? { outputConfig } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(systemSpan !== undefined ? { systemSpan } : {}),
    ...(toolsSpan !== undefined ? { toolsSpan } : {}),
    messagesCount,
    messagesPrefixSpans,
    systemRoleMessageSpans,
    compactBytes,
    inputEstimateStats: { partCount, totalChars, totalCjk, attachmentTokens },
  };
}

export function buildStrictMessagesShape(
  headers: Headers,
  decoded: Uint8Array,
  scan: StrictMessagesBodyScan,
): ClaudeRequestShape {
  const system = scan.systemSpan ? parseSlice(decoded, scan.systemSpan[0], scan.systemSpan[1]) : undefined;
  const tools = scan.toolsSpan ? parseSlice(decoded, scan.toolsSpan[0], scan.toolsSpan[1]) : undefined;
  const messagesPrefix = scan.messagesPrefixSpans.map(([s, e]) => parseSlice(decoded, s, e));
  return claudeRequestShapeFromParts(headers, {
    system,
    tools,
    messagesPrefix,
    messageCount: scan.messagesCount,
  });
}

export function buildStrictMessagesToolScopeBody(
  decoded: Uint8Array,
  scan: StrictMessagesBodyScan,
): Record<string, unknown> {
  const tools = scan.toolsSpan ? parseSlice(decoded, scan.toolsSpan[0], scan.toolsSpan[1]) : undefined;
  const messages = scan.systemRoleMessageSpans.map(([s, e]) => parseSlice(decoded, s, e));
  return {
    ...(tools !== undefined ? { tools } : {}),
    ...(messages.length > 0 ? { messages } : {}),
  };
}

export function estimateStrictScanInputTokens(
  scan: StrictMessagesBodyScan,
  modelId: string | undefined,
): number {
  const { partCount, totalChars, totalCjk, attachmentTokens } = scan.inputEstimateStats;
  if (partCount === 0) return Math.max(1, attachmentTokens);
  const chars = totalChars + partCount - 1;
  const textTokens = chars === 0
    ? 0
    : estimateTokensFromCharacterCounts(chars - totalCjk, totalCjk, modelId);
  return Math.max(1, textTokens + attachmentTokens);
}

export function buildStrictMetadataBody(scan: StrictMessagesBodyScan): Record<string, unknown> {
  return {
    model: scan.model,
    stream: scan.stream,
    ...(scan.maxTokens !== undefined ? { max_tokens: scan.maxTokens } : {}),
    ...(scan.serviceTier !== undefined ? { service_tier: scan.serviceTier } : {}),
    ...(scan.metadata !== undefined ? { metadata: scan.metadata } : {}),
    ...(scan.outputConfig !== undefined ? { output_config: scan.outputConfig } : {}),
    ...(scan.thinking !== undefined ? { thinking: scan.thinking } : {}),
  };
}
