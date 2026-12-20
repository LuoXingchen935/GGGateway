import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { ArgumentError, boolean, integer, isArray, isObject, long, takeUtf16Safe, text, type Json, type JsonValue } from '../core/json.js';
import { DiagnosticRedaction } from '../core/redaction.js';
import type { GatewayConfig } from '../core/state.js';
import { WIRE_SLOT } from '../protocol/wireEncoder.js';
import {
  CAPTURE_CATEGORY_DISK_NAME,
  CAPTURE_CHUNK_COUNT,
  CAPTURE_CHUNK_LIMIT,
  CAPTURE_FIELD_LIMIT,
  TRUNCATION,
  type CaptureCategory,
  type CaptureRound,
  type CaptureSummary,
  type CapturedTraffic,
} from './types.js';

// 调用方直接从本模块引用报文类型。
export type { CapturedTraffic } from './types.js';

const MEBIBYTE = 1024 * 1024;
const TRUNCATION_BYTES = Buffer.byteLength(TRUNCATION, 'utf8');
const FRAGMENT_LIMIT_NOTICE = TRUNCATION.trim();
const FRAGMENT_LIMIT_NOTICE_BYTES = Buffer.byteLength(FRAGMENT_LIMIT_NOTICE, 'utf8');
const MAX_CAPTURE_DEPTH = 128;
const STRING_SLICE = 2048;
const RETAINED_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ROUNDS = 16;
const WRITE_BUFFER_CHARS = 65_536;
const SUMMARY_PREFIX = /^\s*\{\s*"summary"\s*:\s*(?=\{)/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** 嵌套深度超过上限（对应 Kotlin 的 CaptureDepthExceeded）。 */
class CaptureDepthExceeded extends Error {}

/** 写出量超过存储配额（对应 Kotlin 的 IOException("Capture exceeds storage quota")）。 */
class CaptureQuotaExceeded extends Error {
  constructor() {
    super('Capture exceeds storage quota');
  }
}

/** 反序列化时字段类型不匹配（对应 Kotlin 解码抛错，整份报文丢弃）。 */
class DecodeError extends Error {}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** 与 kotlinx 的 JsonPrimitive.toString() 转义规则一致（不含首尾引号）。 */
function escapeJsonString(text: string): string {
  let out = '';
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += '\\\\';
    else if (code < 0x20) {
      if (code === 0x08) out += '\\b';
      else if (code === 0x09) out += '\\t';
      else if (code === 0x0a) out += '\\n';
      else if (code === 0x0c) out += '\\f';
      else if (code === 0x0d) out += '\\r';
      else out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else out += text[index];
  }
  return out;
}

/**
 * 把已经构造好的 JSON 逐段写出。字符串分片转义，避免一次性展开超大字符串；
 * clientRequestBody 与 wire 报文按需内嵌原始内容。
 */
export function writeCaptureJson(
  json: JsonValue,
  write: (text: string) => void,
  options: { requestBody?: string | null; wireBodies?: JsonValue[][]; canWrite?: () => boolean } = {},
): void {
  const requestBody = options.requestBody ?? null;
  const wireBodies = options.wireBodies ?? [];
  const canWrite = options.canWrite ?? (() => true);
  let roundIndex = 0;

  // 转义后直接写进外层输出；wire 内嵌时递归调用也复用它。
  function escapedSlice(text: string): void {
    write(escapeJsonString(text));
  }

  function quoted(text: string): void {
    write('"');
    let offset = 0;
    // 分片转义：单个 JSON 字符串里可能塞着整张图片。
    while (offset < text.length && canWrite()) {
      let end = Math.min(offset + STRING_SLICE, text.length);
      if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) end--;
      escapedSlice(text.slice(offset, end));
      offset = end;
    }
    if (canWrite()) write('"');
  }

  // 已脱敏的不可变 wire 直接编码进外层 JSON 字符串，大图与请求共享同一份内容。
  function quotedWire(wire: JsonValue[]): void {
    write('"');
    writeCaptureJson(wire, escapedSlice, { canWrite });
    write('"');
  }

  function emit(node: JsonValue, depth: number): void {
    if (!canWrite()) return;
    if (depth >= MAX_CAPTURE_DEPTH) throw new CaptureDepthExceeded();
    if (isObject(node)) {
      write('{');
      let index = 0;
      for (const [key, value] of Object.entries(node)) {
        if (!canWrite()) return;
        if (index > 0) write(',');
        index += 1;
        quoted(key);
        write(':');
        if (depth === 0 && key === 'clientRequestBody' && requestBody !== null) {
          quoted(requestBody);
        } else if (depth === 0 && key === 'upstreamWireBody' && wireBodies.length === 1) {
          quotedWire(wireBodies[0]!);
        } else if (depth === 2 && key === 'wireBody' && wireBodies.length > 1) {
          if (roundIndex >= wireBodies.length) throw new RangeError('wireBodies index out of range');
          quotedWire(wireBodies[roundIndex]!);
          roundIndex += 1;
        } else {
          emit(value, depth + 1);
        }
      }
      write('}');
    } else if (isArray(node)) {
      write('[');
      for (let index = 0; index < node.length; index++) {
        if (!canWrite()) return;
        if (index > 0) write(',');
        emit(node[index]!, depth + 1);
      }
      write(']');
    } else if (typeof node === 'string') {
      quoted(node);
    } else if (node === null) {
      write('null');
    } else {
      write(String(node));
    }
  }

  emit(json, 0);
}

/** 定长字节缓冲：超出上限即截断，并保证不切断 UTF-8 序列。 */
export class CaptureBuffer {
  private readonly limit: number;
  private readonly chunks: Buffer[] = [];
  private length = 0;
  private truncated = false;

  constructor(limit: number = CAPTURE_FIELD_LIMIT) {
    this.limit = limit;
  }

  get size(): number {
    return this.length;
  }

  append(bytes: Uint8Array, offset?: number, length?: number): void;
  append(text: string): void;
  append(source: Uint8Array | string, offset: number = 0, length?: number): void {
    if (typeof source === 'string') {
      this.appendText(source);
      return;
    }
    const total = length ?? source.length;
    const keep = Math.min(total, this.limit - this.length);
    if (keep > 0) {
      this.chunks.push(Buffer.from(source.subarray(offset, offset + keep)));
      this.length += keep;
    }
    if (keep < total) this.truncated = true;
  }

  appendJson(json: JsonValue): void {
    try {
      writeCaptureJson(json, (text) => this.append(text), { canWrite: () => !this.truncated });
    } catch (error) {
      if (error instanceof CaptureDepthExceeded) {
        this.truncated = true;
        return;
      }
      throw error;
    }
  }

  text(): string {
    const bytes = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.length);
    const suffix = this.truncated && this.limit >= TRUNCATION_BYTES ? TRUNCATION : '';
    let end = Math.min(bytes.length, this.limit - (suffix.length === 0 ? 0 : TRUNCATION_BYTES));
    if (this.truncated && end > 0) {
      let start = end - 1;
      while (start >= 0 && (bytes[start]! & 0xc0) === 0x80) start--;
      if (start >= 0) {
        const lead = bytes[start]! & 0xff;
        const count =
          lead <= 0x7f ? 1 : lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 1;
        if (start + count > end) end = start;
      } else {
        end = 0;
      }
    }
    return bytes.toString('utf8', 0, end) + suffix;
  }

  /** 边读边抄录：逐块原样透传，同时写入缓冲。 */
  async *wrap(source: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
    for await (const chunk of source) {
      this.append(chunk);
      yield chunk;
    }
  }

  private appendText(text: string): void {
    if (text.length === 0) return;
    let end = Math.min(text.length, this.limit - this.length);
    if (end < text.length && end > 0 && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) end--;
    if (end > 0) this.append(Buffer.from(text.slice(0, end), 'utf8'));
    if (end !== text.length) this.truncated = true;
  }
}

export function capturedJson(json: Json | null | undefined): string {
  if (json === undefined) return '';
  const buffer = new CaptureBuffer();
  buffer.appendJson(json);
  return buffer.text();
}

/** 分片收集器：条数与总字节数双上限，超限后只留一条提示。 */
class Fragments {
  private bytes = 0;
  private limitReached = false;
  readonly items: string[] = [];

  append(write: (buffer: CaptureBuffer) => void): void {
    if (this.limitReached) return;
    const remaining = CAPTURE_FIELD_LIMIT - this.bytes - FRAGMENT_LIMIT_NOTICE_BYTES;
    if (this.items.length === CAPTURE_CHUNK_COUNT - 1 || remaining < TRUNCATION_BYTES) {
      this.items.push(FRAGMENT_LIMIT_NOTICE);
      this.limitReached = true;
      return;
    }
    const fragment = new CaptureBuffer(Math.min(CAPTURE_CHUNK_LIMIT, remaining));
    write(fragment);
    this.items.push(fragment.text());
    this.bytes += fragment.size;
  }
}

interface SavedRound {
  value: CaptureRound;
  wire: JsonValue[];
  bytes: number;
}

export class RequestCapture {
  readonly headers: string;
  readonly clientRaw: CaptureBuffer = new CaptureBuffer();
  private readonly rounds: SavedRound[] = [];
  private readonly clientFragments = new Fragments();
  private readonly upstreamFragments = new Fragments();
  private retainedResponseBytes = 0;

  constructor(headers: string) {
    this.headers = headers;
  }

  get clientChunks(): string[] {
    return this.clientFragments.items;
  }

  get upstreamChunks(): string[] {
    return this.upstreamFragments.items;
  }

  get lastRound(): CaptureRound | null {
    const last = this.rounds[this.rounds.length - 1];
    return last === undefined ? null : last.value;
  }

  get wireBodies(): JsonValue[][] {
    return this.rounds.map((round) => round.wire);
  }

  get allRounds(): CaptureRound[] {
    return this.rounds.length > 1 ? this.rounds.map((round) => round.value) : [];
  }

  round(number: number, wire: JsonValue[], raw: CaptureBuffer): void {
    const redacted = [...wire];
    if (redacted.length > WIRE_SLOT.PROOF) redacted[WIRE_SLOT.PROOF] = '<redacted_signature>';
    if (redacted.length > WIRE_SLOT.CHECKPOINT) redacted[WIRE_SLOT.CHECKPOINT] = '<redacted_continuation_token>';
    if (number === 1) {
      this.rounds.length = 0;
      this.retainedResponseBytes = 0;
    } else {
      const last = this.rounds[this.rounds.length - 1];
      if (last !== undefined && last.value.number === number) {
        this.retainedResponseBytes -= this.rounds.pop()!.bytes;
      }
    }
    // 保留最初的请求与前几次续写，以及最新一轮。
    if (this.rounds.length === MAX_ROUNDS) this.retainedResponseBytes -= this.rounds.pop()!.bytes;
    // 先丢弃旧的响应预览，再考虑丢请求：各轮 wire 共享同一份不可变内容，
    // 一张大图不至于把其他轮次挤掉。
    for (let index = 0; index < this.rounds.length; index++) {
      if (this.retainedResponseBytes + raw.size <= RETAINED_RESPONSE_BYTES) break;
      const old = this.rounds[index]!;
      if (old.bytes > 0) {
        this.retainedResponseBytes -= old.bytes;
        this.rounds[index] = { value: { ...old.value, rawResponse: TRUNCATION }, wire: old.wire, bytes: 0 };
      }
    }
    this.rounds.push({ value: { number, wireBody: '', rawResponse: raw.text() }, wire: redacted, bytes: raw.size });
    this.retainedResponseBytes += raw.size;
  }

  clientChunk(payload: string, json: string): void {
    this.clientRaw.append(payload);
    this.clientFragments.append((buffer) => buffer.append(json));
  }

  upstreamChunk(decoded: JsonValue): void {
    this.upstreamFragments.append((buffer) => buffer.appendJson(decoded));
  }
}

function tryDelete(file: string): boolean {
  try {
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** 对应 Kotlin 的 File.length / lastModified：文件不存在或读取失败时返回 0。 */
function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function modifiedOf(file: string): number {
  try {
    return Math.floor(statSync(file).mtimeMs);
  } catch {
    return 0;
  }
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1);
}

function nameWithoutExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? name : name.slice(0, dot);
}

/** 对应 Kotlin 的 Instant.parse：只接受 ISO-8601 时间点。 */
function parseInstant(raw: string): number | null {
  if (!INSTANT_PATTERN.test(raw)) return null;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? null : parsed;
}

function stringField(source: { [key: string]: JsonValue }, key: string, fallback: string): string {
  const value: Json = source[key];
  if (value === undefined || value === null) return fallback;
  const parsed = text(value);
  if (parsed === null) throw new DecodeError(key);
  return parsed;
}

function optionalString(source: { [key: string]: JsonValue }, key: string): string | null {
  const value: Json = source[key];
  if (value === undefined || value === null) return null;
  const parsed = text(value);
  if (parsed === null) throw new DecodeError(key);
  return parsed;
}

function longField(source: { [key: string]: JsonValue }, key: string, fallback: number): number {
  const value: Json = source[key];
  if (value === undefined || value === null) return fallback;
  const parsed = long(value);
  if (parsed === null) throw new DecodeError(key);
  return parsed;
}

function intField(source: { [key: string]: JsonValue }, key: string, fallback: number): number {
  const value: Json = source[key];
  if (value === undefined || value === null) return fallback;
  const parsed = integer(value);
  if (parsed === null) throw new DecodeError(key);
  return parsed;
}

function booleanField(source: { [key: string]: JsonValue }, key: string, fallback: boolean): boolean {
  const value: Json = source[key];
  if (value === undefined || value === null) return fallback;
  const parsed = boolean(value);
  if (parsed === null) throw new DecodeError(key);
  return parsed;
}

function defaultSummary(): CaptureSummary {
  return {
    id: '',
    invocationId: null,
    createdAt: '',
    category: 'CONTROL',
    method: '',
    clientPath: '',
    protocolKind: '',
    model: '',
    accountLabel: '',
    stream: false,
    httpStatus: 0,
    durationMs: 0,
    byteSize: 0,
    errorMessage: null,
  };
}

/** 未知分类名按 CaptureCategorySerializer 回退到 CONTROL。 */
function decodeCategory(value: Json): CaptureCategory {
  if (value === undefined || value === null) return 'CONTROL';
  if (typeof value !== 'string') throw new DecodeError('category');
  return value === CAPTURE_CATEGORY_DISK_NAME.CHAT ? 'CHAT' : 'CONTROL';
}

function decodeSummary(value: Json): CaptureSummary {
  if (!isObject(value)) throw new DecodeError('summary');
  return {
    id: stringField(value, 'id', ''),
    invocationId: optionalString(value, 'invocationID'),
    createdAt: stringField(value, 'createdAt', ''),
    category: decodeCategory(value['category']),
    method: stringField(value, 'method', ''),
    clientPath: stringField(value, 'clientPath', ''),
    protocolKind: stringField(value, 'protocolKind', ''),
    model: stringField(value, 'model', ''),
    accountLabel: stringField(value, 'accountLabel', ''),
    stream: booleanField(value, 'stream', false),
    httpStatus: intField(value, 'httpStatus', 0),
    durationMs: longField(value, 'durationMs', 0),
    byteSize: longField(value, 'byteSize', 0),
    errorMessage: optionalString(value, 'errorMessage'),
  };
}

function decodeStringList(value: Json, key: string): string[] {
  if (value === undefined || value === null) return [];
  if (!isArray(value)) throw new DecodeError(key);
  return value.map((entry) => {
    const parsed = text(entry);
    if (parsed === null) throw new DecodeError(key);
    return parsed;
  });
}

function decodeRounds(value: Json): CaptureRound[] {
  if (value === undefined || value === null) return [];
  if (!isArray(value)) throw new DecodeError('upstreamRounds');
  return value.map((entry) => {
    if (!isObject(entry)) throw new DecodeError('upstreamRounds');
    return {
      number: intField(entry, 'number', 1),
      wireBody: stringField(entry, 'wireBody', ''),
      rawResponse: stringField(entry, 'rawResponse', ''),
    };
  });
}

function decodeTraffic(value: Json): CapturedTraffic {
  if (!isObject(value)) throw new DecodeError('traffic');
  const summary: Json = value['summary'];
  return {
    summary: summary === undefined || summary === null ? defaultSummary() : decodeSummary(summary),
    clientRequestHeaders: stringField(value, 'clientRequestHeaders', ''),
    clientRequestBody: stringField(value, 'clientRequestBody', ''),
    upstreamWireBody: stringField(value, 'upstreamWireBody', ''),
    upstreamRawResponse: stringField(value, 'upstreamRawResponse', ''),
    upstreamRounds: decodeRounds(value['upstreamRounds']),
    upstreamChunks: decodeStringList(value['upstreamChunks'], 'upstreamChunks'),
    upstreamMergedResponse: stringField(value, 'upstreamMergedResponse', ''),
    clientRawResponse: stringField(value, 'clientRawResponse', ''),
    clientChunks: decodeStringList(value['clientChunks'], 'clientChunks'),
    clientMergedResponse: stringField(value, 'clientMergedResponse', ''),
  };
}

/** 落盘用的摘要：字段顺序与 kotlinx 序列化一致，分类写盘面名。 */
function summaryJson(summary: CaptureSummary): { [key: string]: JsonValue } {
  return {
    id: summary.id,
    invocationID: summary.invocationId,
    createdAt: summary.createdAt,
    category: CAPTURE_CATEGORY_DISK_NAME[summary.category],
    method: summary.method,
    clientPath: summary.clientPath,
    protocolKind: summary.protocolKind,
    model: summary.model,
    accountLabel: summary.accountLabel,
    stream: summary.stream,
    httpStatus: summary.httpStatus,
    durationMs: summary.durationMs,
    byteSize: summary.byteSize,
    errorMessage: summary.errorMessage,
  };
}

function trafficJson(entry: CapturedTraffic): { [key: string]: JsonValue } {
  return {
    summary: summaryJson(entry.summary),
    clientRequestHeaders: entry.clientRequestHeaders,
    clientRequestBody: entry.clientRequestBody,
    upstreamWireBody: entry.upstreamWireBody,
    upstreamRawResponse: entry.upstreamRawResponse,
    upstreamRounds: entry.upstreamRounds.map((round) => ({ number: round.number, wireBody: round.wireBody, rawResponse: round.rawResponse })),
    upstreamChunks: [...entry.upstreamChunks],
    upstreamMergedResponse: entry.upstreamMergedResponse,
    clientRawResponse: entry.clientRawResponse,
    clientChunks: [...entry.clientChunks],
    clientMergedResponse: entry.clientMergedResponse,
  };
}

/** 按 createdAt 再按 id 降序（对应 Kotlin 的 newestFirst）。 */
function newestFirst(left: CaptureSummary, right: CaptureSummary): number {
  const leftAt = parseInstant(left.createdAt) ?? 0;
  const rightAt = parseInstant(right.createdAt) ?? 0;
  if (leftAt !== rightAt) return rightAt - leftAt;
  if (left.id === right.id) return 0;
  return left.id < right.id ? 1 : -1;
}

/** 对应 Kotlin 的 IOException：配额超限与文件系统错误都算落盘失败。 */
function isIoFailure(error: unknown): boolean {
  if (error instanceof CaptureQuotaExceeded) return true;
  return error instanceof Error && 'code' in error;
}

export class RawTrafficStore {
  private readonly dir: string;
  private readonly config: () => GatewayConfig;
  private records: CaptureSummary[] = [];

  constructor(dir: string, config: () => GatewayConfig) {
    this.dir = dir;
    this.config = config;
  }

  summaries(): CaptureSummary[] {
    return [...this.records];
  }

  async load(): Promise<void> {
    mkdirSync(this.dir, { recursive: true });
    const files = this.files();
    const summaries: CaptureSummary[] = [];
    for (const name of files.filter((candidate) => extensionOf(candidate) === 'json')) {
      const id = nameWithoutExtension(name);
      if (this.file(id) === null) continue;
      const source = join(this.dir, name);
      const sidecar = join(this.dir, `${id}.summary`);
      const candidate = this.readSummary(sidecar);
      const indexed =
        candidate !== null &&
        candidate.id === id &&
        candidate.byteSize === sizeOf(source) &&
        modifiedOf(sidecar) >= modifiedOf(source)
          ? candidate
          : null;
      let summary: CaptureSummary;
      if (indexed !== null) {
        summary = indexed;
      } else {
        const extracted = this.extractSummary(source);
        summary = extracted !== null && (extracted.id.length === 0 || extracted.id === id) ? extracted : defaultSummary();
      }
      const normalized = this.normalize(summary, id, source);
      if (indexed === null) {
        try {
          this.writeSummary(normalized);
        } catch {
          // 侧车写失败不影响主文件，下次启动会重新提取。
        }
      }
      summaries.push(normalized);
    }
    for (const name of files) {
      const extension = extensionOf(name);
      if (extension === 'tmp' || extension === 'request') {
        tryDelete(join(this.dir, name));
      } else if (extension === 'summary') {
        const detail = this.file(nameWithoutExtension(name));
        if (detail === null || !isFile(detail)) tryDelete(join(this.dir, name));
      }
    }
    this.records = summaries.sort(newestFirst);
    this.pruneLocked();
  }

  async stageRequest(id: string, body: Uint8Array): Promise<void> {
    const staged = this.stagedRequest(id);
    if (staged === null) throw new ArgumentError('无效的报文 id');
    mkdirSync(this.dir, { recursive: true });
    try {
      writeFileSync(staged, body);
    } catch (error) {
      tryDelete(staged);
      throw error;
    }
  }

  save(entry: CapturedTraffic): Promise<string | null> {
    return this.saveInternal(entry, null, []);
  }

  saveStaged(entry: CapturedTraffic, wireBodies: JsonValue[][] = []): Promise<string | null> {
    return this.saveInternal(entry, this.stagedRequest(entry.summary.id), wireBodies);
  }

  async detail(id: string): Promise<CapturedTraffic | null> {
    const source = this.file(id);
    if (source === null || !isFile(source)) return null;
    try {
      const traffic = decodeTraffic(JSON.parse(readFileSync(source, 'utf8')) as JsonValue);
      return { ...traffic, summary: this.normalize(traffic.summary, id, source) };
    } catch {
      return null;
    }
  }

  async clear(): Promise<void> {
    for (const name of this.files()) {
      const extension = extensionOf(name);
      if (extension === 'json' || extension === 'summary' || extension === 'tmp') tryDelete(join(this.dir, name));
    }
    this.records = [];
  }

  async prune(): Promise<void> {
    this.pruneLocked();
  }

  private async saveInternal(entry: CapturedTraffic, staged: string | null, wireBodies: JsonValue[][]): Promise<string | null> {
    try {
      const settings = this.config();
      if (!settings.saveCaptures) return null;
      const budget = settings.captureLimitMB * MEBIBYTE;
      if ((staged === null ? 0 : sizeOf(staged)) > budget) return null;
      const detail = this.file(entry.summary.id);
      if (detail === null) return null;
      mkdirSync(this.dir, { recursive: true });
      const temp = join(this.dir, `${entry.summary.id}.tmp`);
      try {
        const initialSummary = this.normalize(entry.summary, entry.summary.id, temp, Date.now());
        const json = trafficJson({ ...entry, summary: initialSummary });
        const requestBody = staged !== null && isFile(staged) ? readFileSync(staged, 'utf8') : null;
        this.writeWithQuota(temp, budget, (write) => writeCaptureJson(json, write, { requestBody, wireBodies }));
        const bytes = sizeOf(temp);
        const summary: CaptureSummary = { ...initialSummary, byteSize: bytes };
        renameSync(temp, detail);
        try {
          this.writeSummary(summary);
        } catch {
          // 侧车写失败不影响已落盘的报文。
        }
        this.records = [summary, ...this.records.filter((candidate) => candidate.id !== summary.id)].sort(newestFirst);
        this.pruneLocked();
        return isFile(detail) ? summary.id : null;
      } catch (error) {
        if (isIoFailure(error)) return null;
        throw error;
      } finally {
        tryDelete(temp);
      }
    } finally {
      if (staged !== null) tryDelete(staged);
    }
  }

  /** 带配额计数的写出：累计字节数一旦超过预算即失败。 */
  private writeWithQuota(destination: string, budget: number, produce: (write: (text: string) => void) => void): void {
    const handle = openSync(destination, 'w');
    try {
      let remaining = budget;
      let pending = '';
      const flush = (): void => {
        if (pending.length === 0) return;
        const bytes = Buffer.byteLength(pending, 'utf8');
        if (bytes > remaining) throw new CaptureQuotaExceeded();
        remaining -= bytes;
        writeSync(handle, pending);
        pending = '';
      };
      produce((text) => {
        pending += text;
        if (pending.length >= WRITE_BUFFER_CHARS) flush();
      });
      flush();
    } finally {
      closeSync(handle);
    }
  }

  private files(): string[] {
    try {
      return readdirSync(this.dir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  private file(id: string): string | null {
    return id.length === 36 && UUID_PATTERN.test(id) ? join(this.dir, `${id}.json`) : null;
  }

  private stagedRequest(id: string): string | null {
    return this.file(id) === null ? null : join(this.dir, `${id}.request`);
  }

  private normalize(summary: CaptureSummary, id: string, source: string, fallback: number = modifiedOf(source)): CaptureSummary {
    const parsed = parseInstant(summary.createdAt);
    const timestamp = parsed === null ? fallback : parsed;
    const error = summary.errorMessage === null ? null : takeUtf16Safe(DiagnosticRedaction.sanitize(summary.errorMessage), 2048);
    return { ...summary, id, createdAt: new Date(timestamp).toISOString(), byteSize: sizeOf(source), errorMessage: error };
  }

  private readSummary(source: string): CaptureSummary | null {
    const size = sizeOf(source);
    if (size < 1 || size > 65_536) return null;
    try {
      return decodeSummary(JSON.parse(readFileSync(source, 'utf8')) as JsonValue);
    } catch {
      return null;
    }
  }

  private writeSummary(summary: CaptureSummary): void {
    const temp = join(this.dir, `${summary.id}.summary.tmp`);
    try {
      writeFileSync(temp, JSON.stringify(summaryJson(summary)), 'utf8');
      renameSync(temp, join(this.dir, `${summary.id}.summary`));
    } finally {
      tryDelete(temp);
    }
  }

  /** 报文以摘要对象开头：只读前缀，定位到摘要对象闭合为止。 */
  private extractSummary(source: string): CaptureSummary | null {
    try {
      const handle = openSync(source, 'r');
      try {
        const buffer = Buffer.alloc(65_536);
        const length = readSync(handle, buffer, 0, buffer.length, 0);
        if (length <= 0) return null;
        const prefix = buffer.toString('latin1', 0, length);
        const match = SUMMARY_PREFIX.exec(prefix);
        if (match === null) return null;
        const start = match.index + match[0].length;
        let depth = 0;
        let quoted = false;
        let escaped = false;
        for (let index = start; index < prefix.length; index++) {
          const char = prefix[index]!;
          if (quoted) {
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') quoted = false;
          } else if (char === '"') {
            quoted = true;
          } else if (char === '{') {
            depth += 1;
          } else if (char === '}') {
            depth -= 1;
            if (depth === 0) {
              return decodeSummary(JSON.parse(buffer.toString('utf8', start, index + 1)) as JsonValue);
            }
          }
        }
        return null;
      } finally {
        closeSync(handle);
      }
    } catch {
      return null;
    }
  }

  private delete(id: string): boolean {
    const detail = this.file(id);
    if (detail === null) return false;
    if (existsSync(detail) && !tryDelete(detail)) return false;
    tryDelete(join(this.dir, `${id}.summary`));
    return true;
  }

  private pruneLocked(): void {
    const settings = this.config();
    const cutoff = Date.now() - settings.captureHours * 3_600_000;
    const budget = settings.captureLimitMB * MEBIBYTE;
    let remaining = budget;
    const next = this.records.filter((entry) => {
      const current = (parseInstant(entry.createdAt) ?? 0) >= cutoff;
      if (current && entry.byteSize <= remaining) {
        remaining -= entry.byteSize;
        return true;
      }
      // 整份配额都装不下的大文件不可能挤掉邻居。
      if (current && entry.byteSize <= budget) remaining = 0;
      if (this.delete(entry.id)) return false;
      remaining = Math.max(remaining - entry.byteSize, 0);
      return true;
    });
    if (next.length !== this.records.length) this.records = next;
  }
}
