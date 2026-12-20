import { GatewayFailure, UpstreamFailure } from '../core/errors.js';
import {
  at,
  boolean,
  get,
  integer,
  isArray,
  isObject,
  items,
  long,
  objectOf,
  parseJson,
  present,
  saturatingAdd,
  text,
  value,
  wireList,
  type Json,
  type JsonValue,
} from '../core/json.js';

type JsonObject = { [key: string]: JsonValue };

export interface Usage {
  input: number;
  output: number;
  cached: number;
  thoughts: number;
  tools: number;
  total: number;
}

export function mergeUsage(a: Usage, b: Usage): Usage {
  return {
    input: Math.max(a.input, b.input),
    output: Math.max(a.output, b.output),
    cached: Math.max(a.cached, b.cached),
    thoughts: Math.max(a.thoughts, b.thoughts),
    tools: Math.max(a.tools, b.tools),
    total: Math.max(a.total, b.total),
  };
}

export function appendRoundUsage(base: Usage, round: Usage): Usage {
  return {
    input: base.input,
    output: saturatingAdd(base.output, round.output),
    cached: base.cached,
    thoughts: saturatingAdd(base.thoughts, round.thoughts),
    tools: saturatingAdd(base.tools, round.tools),
    total: saturatingAdd(saturatingAdd(saturatingAdd(base.total, round.output), round.thoughts), round.tools),
  };
}

export function usageJson(usage: Usage): { [key: string]: JsonValue } {
  return objectOf([
    ['promptTokenCount', value(usage.input)],
    ['candidatesTokenCount', value(usage.output)],
    ['totalTokenCount', value(usage.total)],
    ['cachedContentTokenCount', value(usage.cached > 0 ? usage.cached : undefined)],
    ['thoughtsTokenCount', value(usage.thoughts > 0 ? usage.thoughts : undefined)],
    ['toolUsePromptTokenCount', value(usage.tools > 0 ? usage.tools : undefined)],
  ]);
}

export function decodeUsage(raw: Json): Usage | null {
  if (!isArray(raw)) return null;
  const read = (index: number): number => {
    const parsed = long(at(raw, index));
    return parsed === null ? 0 : Math.max(parsed, 0);
  };
  if (![0, 1, 2, 3, 7, 9].some((index) => long(at(raw, index)) !== null)) return null;
  const input = read(0);
  const output = read(1);
  const tools = read(7);
  const thoughts = read(9);
  const rawTotal = read(2);
  const total = rawTotal > 0 ? rawTotal : saturatingAdd(saturatingAdd(saturatingAdd(input, output), thoughts), tools);
  return { input, output, cached: read(3), thoughts, tools, total };
}

export interface GenerationChunk {
  parts: Array<{ [key: string]: JsonValue }>;
  finish: string | null;
  finishMessage: string | null;
  feedback: { [key: string]: JsonValue } | null;
  usage: Usage | null;
  responseId: string | null;
  grounding: JsonValue[] | null;
  checkpoint: string | null;
}

export function chunkPromptBlocked(chunk: GenerationChunk): boolean {
  const reason = chunk.feedback === null ? null : text(get(chunk.feedback, 'blockReason'));
  return reason !== null && reason !== 'BLOCK_REASON_UNSPECIFIED';
}

export function chunkHasOutput(chunk: GenerationChunk): boolean {
  return chunk.parts.length > 0 || chunk.finish !== null || chunkPromptBlocked(chunk);
}

export function chunkGemini(
  chunk: GenerationChunk,
  groundingJson: { [key: string]: JsonValue } | null = null,
): { [key: string]: JsonValue } {
  const candidate =
    chunk.parts.length > 0 || chunk.finish !== null || groundingJson !== null
      ? objectOf([
          [
            'content',
            chunk.parts.length > 0 ? objectOf([['role', value('model')], ['parts', chunk.parts]]) : undefined,
          ],
          ['finishReason', value(chunk.finish)],
          ['finishMessage', value(chunk.finishMessage)],
          ['index', value(0)],
          ['groundingMetadata', groundingJson ?? undefined],
        ])
      : null;
  return objectOf([
    ['candidates', candidate === null ? undefined : wireList(candidate)],
    ['promptFeedback', chunk.feedback ?? undefined],
    ['usageMetadata', chunk.usage === null ? undefined : usageJson(chunk.usage)],
    ['responseId', value(chunk.responseId)],
  ]);
}

const SAFETY_FINISHES = new Set([
  'SAFETY',
  'RECITATION',
  'LANGUAGE',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
  'ESCALATION',
  'MODEL_ARMOR',
]);

export function isSafetyFinish(reason: string | null): boolean {
  return reason !== null && SAFETY_FINISHES.has(reason);
}

const BLOCK_REASONS = new Map<number, string>([
  [0, 'BLOCK_REASON_UNSPECIFIED'],
  [1, 'SAFETY'],
  [2, 'OTHER'],
  [3, 'BLOCKLIST'],
  [4, 'PROHIBITED_CONTENT'],
  [5, 'IMAGE_SAFETY'],
]);

const FINISH_REASONS = new Map<number, string>([
  [1, 'STOP'],
  [2, 'MAX_TOKENS'],
  [3, 'SAFETY'],
  [4, 'RECITATION'],
  [5, 'LANGUAGE'],
  [6, 'OTHER'],
  [7, 'BLOCKLIST'],
  [8, 'PROHIBITED_CONTENT'],
  [9, 'SPII'],
  [10, 'MALFORMED_FUNCTION_CALL'],
  [11, 'IMAGE_SAFETY'],
  [12, 'UNEXPECTED_TOOL_CALL'],
  [13, 'TOO_MANY_TOOL_CALLS'],
  [14, 'IMAGE_PROHIBITED_CONTENT'],
  [15, 'NO_IMAGE'],
  [16, 'IMAGE_RECITATION'],
  [17, 'IMAGE_OTHER'],
  [22, 'CONTINUATION'],
]);

function nonEmpty(raw: string | null): string | null {
  return raw !== null && raw.length > 0 ? raw : null;
}

function decodeStruct(data: Json): JsonObject {
  if (isObject(data)) return data;
  const result: JsonObject = {};
  for (const entry of items(at(data, 0))) {
    const key = text(at(entry, 0));
    if (key !== null) result[key] = decodeScalar(at(entry, 1));
  }
  return result;
}

function decodeScalar(data: Json): JsonValue {
  if (!isArray(data)) return data ?? null;
  const slot = at(data, 3);
  const slotInteger = integer(slot);
  const flag = boolean(slot) ?? (slotInteger === 0 || slotInteger === 1 ? slotInteger === 1 : null);
  const flagged = value(flag);
  if (flagged !== undefined) return flagged;
  const first = present(at(data, 1));
  if (first !== undefined) return first;
  const second = value(text(at(data, 2)));
  if (second !== undefined) return second;
  const fourth = present(at(data, 4));
  if (fourth !== undefined) return decodeStruct(fourth);
  const fifth = at(data, 5);
  if (isArray(fifth)) return items(at(fifth, 0)).map((entry) => decodeScalar(entry));
  return null;
}

function decodePart(part: Json): JsonObject | null {
  if (!isArray(part) || part.length === 0 || (part.length === 2 && isArray(at(part, 0)) && text(at(part, 1)) !== null)) {
    return null;
  }
  const thoughtSlot = at(part, 12);
  const headSlot = at(part, 0);
  const thought =
    integer(thoughtSlot) === 1 || boolean(thoughtSlot) === true || integer(headSlot) === 1 || boolean(headSlot) === true;
  const signature = value(nonEmpty(text(at(part, 14))));
  const objectPart = (name: string, detail: JsonObject): JsonObject =>
    objectOf([
      [name, detail],
      ['thoughtSignature', signature],
      ['thought', value(thought ? true : undefined)],
    ]);

  const inlineData = at(part, 2);
  if (isArray(inlineData) && inlineData.length >= 2) {
    return objectPart(
      'inlineData',
      objectOf([
        ['mimeType', value(text(at(inlineData, 0)) ?? '')],
        ['data', value(text(at(inlineData, 1)) ?? '')],
      ]),
    );
  }

  const rawCall = at(part, 10);
  const rawCallFallback = at(part, 3);
  const call = isArray(rawCall) ? rawCall : isArray(rawCallFallback) ? rawCallFallback : null;
  if (call !== null) {
    const name = nonEmpty(text(at(call, 0)));
    if (name !== null) {
      return objectPart(
        'functionCall',
        objectOf([
          ['name', value(name)],
          ['args', decodeStruct(at(call, 1))],
          ['id', value(text(at(call, 2)))],
        ]),
      );
    }
  }

  const rawResponse = at(part, 11);
  const rawResponseFallback = at(part, 4);
  const response = isArray(rawResponse) ? rawResponse : isArray(rawResponseFallback) ? rawResponseFallback : null;
  if (response !== null) {
    const name = text(at(response, 0));
    if (name !== null) {
      const inlineParts: JsonObject[] = [];
      for (const item of items(at(response, 7))) {
        const head = at(item, 0);
        const mime = text(at(head, 0));
        if (mime === null) continue;
        inlineParts.push(
          objectOf([
            ['inlineData', objectOf([['mimeType', value(mime)], ['data', value(text(at(head, 1)) ?? '')]])],
          ]),
        );
      }
      return objectPart(
        'functionResponse',
        objectOf([
          ['name', value(name)],
          ['response', decodeStruct(at(response, 1))],
          ['id', value(text(at(response, 2)))],
          ['parts', inlineParts.length > 0 ? inlineParts : undefined],
        ]),
      );
    }
  }

  const fileSlot = at(part, 5);
  const uri = text(at(fileSlot, 1));
  if (uri !== null) {
    return objectPart(
      'fileData',
      objectOf([
        ['mimeType', value(text(at(fileSlot, 0)) ?? '')],
        ['fileUri', value(uri)],
      ]),
    );
  }

  const codeSlot = at(part, 8);
  const code = text(at(codeSlot, 1));
  if (code !== null) {
    return objectPart(
      'executableCode',
      objectOf([
        ['language', value(integer(at(codeSlot, 0)) === 1 ? 'PYTHON' : 'LANGUAGE_UNSPECIFIED')],
        ['code', value(code)],
      ]),
    );
  }

  const resultSlot = at(part, 9);
  const output = text(at(resultSlot, 1));
  if (output !== null) {
    const raw = integer(at(resultSlot, 0));
    const outcome = raw === 2 ? 'OUTCOME_FAILED' : raw === 3 ? 'OUTCOME_DEADLINE_EXCEEDED' : 'OUTCOME_OK';
    return objectPart(
      'codeExecutionResult',
      objectOf([
        ['outcome', value(outcome)],
        ['output', value(output)],
      ]),
    );
  }

  const textValue = text(at(part, 1)) ?? '';
  if (textValue.length === 0 && signature === undefined && !thought) return null;
  return objectOf([
    ['text', value(textValue)],
    ['thought', value(thought ? true : undefined)],
    ['thoughtSignature', signature],
  ]);
}

function isDigitOrMinus(byte: number): boolean {
  return (byte >= 0x30 && byte <= 0x39) || byte === 0x2d;
}

/** 带缓冲的字节读取器：对应 Kotlin 侧的 BufferedInputStream.read()。 */
class ByteReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private buffer: Uint8Array | null = null;
  private position = 0;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  async read(): Promise<number> {
    for (;;) {
      const current = this.buffer;
      if (current !== null && this.position < current.length) {
        const byte = current[this.position] as number;
        this.position += 1;
        return byte;
      }
      const next = await this.iterator.next();
      if (next.done === true) return -1;
      this.buffer = next.value;
      this.position = 0;
    }
  }
}

export class WireDecoder {
  private generation: number | null = null;
  private sawTerminal = false;
  private chunks = 0;

  decode(frame: JsonValue[]): GenerationChunk | null {
    const generationSlot = at(frame, 4);
    const generationId = isArray(generationSlot) ? (integer(at(generationSlot, 1)) ?? 0) : null;
    const candidate = at(at(frame, 0), 0);
    const parts: JsonObject[] = [];
    for (const part of items(at(at(candidate, 0), 0))) {
      const decoded = decodePart(part);
      if (decoded !== null) parts.push(decoded);
    }
    const reasonIndex = integer(at(candidate, 1));
    const reason =
      reasonIndex !== null && reasonIndex > 0 ? (FINISH_REASONS.get(reasonIndex) ?? `UNKNOWN_FINISH_REASON_${reasonIndex}`) : null;
    const feedbackSlot = at(frame, 1);
    const feedbackIndex = integer(at(feedbackSlot, 0));
    const feedback =
      feedbackIndex !== null && feedbackIndex >= 0
        ? objectOf([
            ['blockReason', value(BLOCK_REASONS.get(feedbackIndex) ?? `UNKNOWN_BLOCK_REASON_${feedbackIndex}`)],
            ['blockReasonMessage', value(nonEmpty(text(at(feedbackSlot, 2))))],
          ])
        : null;
    if (generationId !== null && this.generation !== null && generationId !== this.generation) return null;
    const rawGrounding = at(candidate, 7);
    const chunk: GenerationChunk = {
      parts,
      finish: reason,
      finishMessage: nonEmpty(text(at(candidate, 3))),
      feedback,
      usage: decodeUsage(at(frame, 2)),
      responseId: nonEmpty(text(at(frame, 7))),
      grounding: isArray(rawGrounding) ? rawGrounding : null,
      checkpoint: nonEmpty(text(at(candidate, 8))),
    };
    if (generationId !== null && this.generation === null) {
      if (!chunkHasOutput(chunk)) return null;
      this.generation = generationId;
    }
    return chunkHasOutput(chunk) ||
      chunk.usage !== null ||
      feedback !== null ||
      chunk.grounding !== null ||
      chunk.checkpoint !== null ||
      chunk.responseId !== null
      ? chunk
      : null;
  }

  async consume(
    source: AsyncIterable<Uint8Array>,
    emit: (chunk: GenerationChunk) => Promise<void> | void,
    signal?: AbortSignal,
  ): Promise<void> {
    const reader = new ByteReader(source);
    let first = await this.next(reader);
    if (first === 0x29) {
      for (const character of "]}'") this.expect(await reader.read(), character);
      first = await this.next(reader);
    }
    this.expect(first, '[');
    let batch = await this.next(reader);
    if (batch === 0x2c) {
      // 稀疏 JSPB 错误信封：[,[code,"message",...]]
      batch = await this.next(reader);
    }
    if (isDigitOrMinus(batch)) {
      this.handleRpcStatusTrailer(await this.readRawArray(reader, batch));
      throw new GatewayFailure(502, '上游在返回完整生成结果前结束了响应。');
    }
    while (batch !== 0x5d) {
      if (batch === 0x6e) {
        for (const character of 'ull') this.expect(await reader.read(), character);
      } else {
        this.expect(batch, '[');
        let frame = await this.next(reader);
        if (frame !== 0x5d && frame !== 0x5b) {
          if (isDigitOrMinus(frame)) {
            this.handleRpcStatusTrailer(await this.readRawArray(reader, frame));
          } else {
            throw new GatewayFailure(502, '上游返回了无效的 MakerSuite 数据流。');
          }
        } else {
          while (frame !== 0x5d) {
            this.expect(frame, '[');
            if (signal !== undefined && signal.aborted) throw signal.reason;
            const raw = (await this.readRawArray(reader)).array;
            const chunk = this.decode(raw);
            if (chunk !== null) {
              if (chunk.finish !== null || chunkPromptBlocked(chunk)) this.sawTerminal = true;
              await emit(chunk);
            }
            this.chunks += 1;
            const separator = await this.next(reader);
            if (separator === 0x5d) break;
            this.expect(separator, ',');
            frame = await this.next(reader);
            this.expect(frame, '[');
          }
        }
      }
      const separator = await this.next(reader);
      if (separator === 0x5d) break;
      this.expect(separator, ',');
      batch = await this.next(reader);
      if (batch === 0x5d) this.expect(batch, '[');
    }
    if ((await this.next(reader)) !== -1 || this.chunks === 0 || !this.sawTerminal) {
      throw new GatewayFailure(502, '上游在返回完整生成结果前结束了响应。');
    }
  }

  private handleRpcStatusTrailer(raw: { text: string; array: JsonValue[] }): void {
    const code = integer(at(raw.array, 0));
    if (code === null) throw new GatewayFailure(502, '上游返回了无效的 MakerSuite 数据流。');
    if (code !== 0) throw UpstreamFailure.fromRpcStatus(code, raw.text);
  }

  private async next(reader: ByteReader): Promise<number> {
    for (;;) {
      const byte = await reader.read();
      if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d && byte !== 0x0a) return byte;
    }
  }

  private expect(actual: number, expected: string): void {
    if (actual !== expected.charCodeAt(0)) throw new GatewayFailure(502, '上游返回了无效的 MakerSuite 数据流。');
  }

  private async readRawArray(
    reader: ByteReader,
    firstByte: number | null = null,
  ): Promise<{ text: string; array: JsonValue[] }> {
    let buffer = new Uint8Array(65_536);
    let size = 0;
    let depth = 1;
    let quoted = false;
    let escaped = false;
    const consumeByte = (byte: number): void => {
      if (byte === -1 || size >= 16 * 1024 * 1024 || depth > 256) {
        throw new GatewayFailure(502, '上游响应分片不完整或超出处理上限。');
      }
      if (size === buffer.length) {
        const grown = new Uint8Array(buffer.length * 2);
        grown.set(buffer);
        buffer = grown;
      }
      buffer[size] = byte;
      size += 1;
      if (escaped) escaped = false;
      else if (quoted && byte === 0x5c) escaped = true;
      else if (byte === 0x22) quoted = !quoted;
      else if (!quoted && (byte === 0x5b || byte === 0x7b)) depth += 1;
      else if (!quoted && (byte === 0x5d || byte === 0x7d)) depth -= 1;
    };
    buffer[size] = 0x5b;
    size += 1;
    if (firstByte !== null) consumeByte(firstByte);
    while (depth !== 0) {
      consumeByte(await reader.read());
    }
    const rawText = Buffer.from(buffer.subarray(0, size)).toString('utf8');
    let parsed: Json;
    try {
      parsed = parseJson(rawText);
    } catch {
      throw new GatewayFailure(502, '上游返回了无法解析的响应分片。');
    }
    if (!isArray(parsed)) throw new GatewayFailure(502, '上游返回了无法解析的响应分片。');
    return { text: rawText, array: parsed };
  }
}
