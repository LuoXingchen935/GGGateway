import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  at,
  boolean,
  get,
  integer,
  isArray,
  isObject,
  items,
  long,
  present,
  saturatingAdd,
  takeUtf16Safe,
  text,
  type Json,
  type JsonValue,
} from '../core/json.js';
import { DiagnosticRedaction } from '../core/redaction.js';
import { QuotaDay, type Account, type GatewayConfig } from '../core/state.js';
import {
  AccountTier,
  parseAccountTier,
  ROUTING_STRATEGY_LABEL,
  type AccountTier as Tier,
  type ApiProtocol,
  type RoutingStrategy,
} from '../core/types.js';
import { chunkPromptBlocked, isSafetyFinish, type GenerationChunk } from '../protocol/wireDecoder.js';
import {
  effectiveQuotaTokens,
  isStreamRecord,
  latestActivityAt,
  matchesScope,
  newInvocationRecord,
  outputTotal,
  parseInvocationStatus,
  withNewestRecord,
  type HistoricalFilterOptions,
  type InvocationEvent,
  type InvocationRecord,
  type InvocationStatus,
  type QuotaAttempt,
} from './types.js';

const MEBIBYTE = 1024 * 1024;
const SEGMENT_PATTERN = /^([0-9]{4}-[0-9]{2}-[0-9]{2})-([0-9]{5})\.jsonl$/;

interface SegmentCache {
  bytes: number;
  modified: number;
  summaries: InvocationRecord[];
}

/** 反序列化时字段类型不匹配（对应 Kotlin 解码抛错，整行丢弃）。 */
class DecodeError extends Error {}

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

function readLines(file: string): string[] {
  return readFileSync(file, 'utf8').split(/\r\n|\n|\r/);
}

/** 追加 JSON 行；写入前保证文件以换行结尾，失败时截回原长度（对应 Kotlin 的 File.appendJsonLines）。 */
function appendJsonLines(file: string, lines: string[]): void {
  const payload = Buffer.concat(lines.map((line) => Buffer.from(`${line}\n`, 'utf8')));
  if (payload.length === 0) return;
  const handle = openSync(file, constants.O_RDWR | constants.O_CREAT, 0o666);
  try {
    const end = fstatSync(handle).size;
    try {
      let offset = end;
      if (end > 0) {
        const tail = Buffer.alloc(1);
        readSync(handle, tail, 0, 1, end - 1);
        if (tail[0] !== 0x0a) {
          writeSync(handle, Buffer.from([0x0a]), 0, 1, end);
          offset = end + 1;
        }
      }
      writeSync(handle, payload, 0, payload.length, offset);
    } catch (error) {
      try {
        ftruncateSync(handle, end);
      } catch {
        // 截断失败时保留原状，由上层按整段重读处理。
      }
      throw error;
    }
  } finally {
    closeSync(handle);
  }
}

function parseLong(raw: string): number | null {
  if (!/^[+-]?\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function stringField(source: { [key: string]: JsonValue }, key: string, fallback: string): string {
  const value = source[key];
  if (value === undefined || value === null) return fallback;
  const parsed = text(value);
  if (parsed === null) throw new DecodeError(key);
  return parsed;
}

function optionalString(source: { [key: string]: JsonValue }, key: string): string | null {
  const value = source[key];
  if (value === undefined || value === null) return null;
  const parsed = text(value);
  if (parsed === null) throw new DecodeError(key);
  return parsed;
}

function longField(source: { [key: string]: JsonValue }, key: string, fallback: number): number {
  const value = source[key];
  if (value === undefined || value === null) return fallback;
  const parsed = long(value);
  if (parsed === null) throw new DecodeError(key);
  return parsed;
}

function optionalLong(source: { [key: string]: JsonValue }, key: string): number | null {
  const value = source[key];
  if (value === undefined || value === null) return null;
  const parsed = long(value);
  if (parsed === null) throw new DecodeError(key);
  return parsed;
}

function intField(source: { [key: string]: JsonValue }, key: string, fallback: number): number {
  const value = source[key];
  if (value === undefined || value === null) return fallback;
  const parsed = integer(value);
  if (parsed === null) throw new DecodeError(key);
  return parsed;
}

function optionalInt(source: { [key: string]: JsonValue }, key: string): number | null {
  const value = source[key];
  if (value === undefined || value === null) return null;
  const parsed = integer(value);
  if (parsed === null) throw new DecodeError(key);
  return parsed;
}

function booleanField(source: { [key: string]: JsonValue }, key: string, fallback: boolean): boolean {
  const value = source[key];
  if (value === undefined || value === null) return fallback;
  const parsed = boolean(value);
  if (parsed === null) throw new DecodeError(key);
  return parsed;
}

function enumField(source: { [key: string]: JsonValue }, key: string): string | null {
  const value = source[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new DecodeError(key);
  return value;
}

function decodeTier(raw: string | null): Tier {
  return raw === null ? AccountTier.UNKNOWN : parseAccountTier(raw);
}

/** 未知协议名按 StoredEnumSerializer 回退到 DEBUG。 */
function decodeProtocol(raw: string | null, fallback: ApiProtocol): ApiProtocol {
  if (raw === null) return fallback;
  return raw === 'OPENAI' || raw === 'GEMINI' || raw === 'DEBUG' ? raw : 'DEBUG';
}

function decodeEvent(value: JsonValue): InvocationEvent {
  if (!isObject(value)) throw new DecodeError('events');
  return {
    offsetMs: longField(value, 'offsetMs', 0),
    title: stringField(value, 'title', ''),
    detail: stringField(value, 'detail', ''),
  };
}

function decodeQuotaAttempt(value: JsonValue): QuotaAttempt {
  if (!isObject(value)) throw new DecodeError('quotaAttempts');
  return {
    accountId: stringField(value, 'accountId', ''),
    upstreamModel: stringField(value, 'upstreamModel', ''),
    accountLabel: stringField(value, 'accountLabel', ''),
    tier: decodeTier(enumField(value, 'tier')),
    startedAt: optionalLong(value, 'startedAt'),
    countedCall: booleanField(value, 'countedCall', false),
    tokens: longField(value, 'tokens', 0),
    hitRequestLimit: booleanField(value, 'hitRequestLimit', false),
    hitTokenLimit: booleanField(value, 'hitTokenLimit', false),
  };
}

function decodeTools(source: { [key: string]: JsonValue }): string[] {
  const value = source['tools'];
  if (value === undefined || value === null) return [];
  if (!isArray(value)) throw new DecodeError('tools');
  return value.map((entry) => {
    const parsed = text(entry);
    if (parsed === null) throw new DecodeError('tools');
    return parsed;
  });
}

function decodeEvents(source: { [key: string]: JsonValue }): InvocationEvent[] {
  const value = source['events'];
  if (value === undefined || value === null) return [];
  if (!isArray(value)) throw new DecodeError('events');
  return value.map(decodeEvent);
}

function decodeQuotaAttempts(source: { [key: string]: JsonValue }): QuotaAttempt[] | null {
  const value = source['quotaAttempts'];
  if (value === undefined || value === null) return null;
  if (!isArray(value)) throw new DecodeError('quotaAttempts');
  return value.map(decodeQuotaAttempt);
}

/** 反序列化一条调用记录：缺失字段用默认值兜底，未知枚举按 StoredEnumSerializer 回退。 */
function decodeRecord(line: string): InvocationRecord | null {
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(line) as JsonValue;
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  try {
    const base = newInvocationRecord();
    const status = enumField(parsed, 'status');
    return {
      id: stringField(parsed, 'id', base.id),
      startedAt: longField(parsed, 'startedAt', base.startedAt),
      method: stringField(parsed, 'method', base.method),
      path: stringField(parsed, 'path', base.path),
      protocol: decodeProtocol(enumField(parsed, 'protocol'), base.protocol),
      model: stringField(parsed, 'model', base.model),
      upstreamModel: stringField(parsed, 'upstreamModel', base.upstreamModel),
      delivery: stringField(parsed, 'delivery', base.delivery),
      status: status === null ? base.status : parseInvocationStatus(status),
      accountId: optionalString(parsed, 'accountId'),
      accountLabel: stringField(parsed, 'accountLabel', base.accountLabel),
      tier: decodeTier(enumField(parsed, 'tier')),
      httpStatus: optionalInt(parsed, 'httpStatus'),
      error: optionalString(parsed, 'error'),
      retryCount: intField(parsed, 'retryCount', base.retryCount),
      switchCount: intField(parsed, 'switchCount', base.switchCount),
      continued: intField(parsed, 'continued', base.continued),
      durationMs: optionalLong(parsed, 'durationMs'),
      ttftMs: optionalLong(parsed, 'ttftMs'),
      signingMs: optionalLong(parsed, 'signingMs'),
      generationStartMs: optionalLong(parsed, 'generationStartMs'),
      generationStartTokens: optionalLong(parsed, 'generationStartTokens'),
      generationEndMs: optionalLong(parsed, 'generationEndMs'),
      inputTokens: optionalLong(parsed, 'inputTokens'),
      toolInputTokens: longField(parsed, 'toolInputTokens', base.toolInputTokens),
      cacheTokens: longField(parsed, 'cacheTokens', base.cacheTokens),
      outputTokens: optionalLong(parsed, 'outputTokens'),
      thinkingTokens: longField(parsed, 'thinkingTokens', base.thinkingTokens),
      totalTokens: optionalLong(parsed, 'totalTokens'),
      finishReason: optionalString(parsed, 'finishReason'),
      tools: decodeTools(parsed),
      toolCallCount: optionalInt(parsed, 'toolCallCount'),
      groundingSources: intField(parsed, 'groundingSources', base.groundingSources),
      blocked: booleanField(parsed, 'blocked', base.blocked),
      imageInput: booleanField(parsed, 'imageInput', base.imageInput),
      captureId: optionalString(parsed, 'captureId'),
      thinking: optionalString(parsed, 'thinking'),
      quotaAttempts: decodeQuotaAttempts(parsed),
      events: decodeEvents(parsed),
      clientFinishReason: optionalString(parsed, 'clientFinishReason'),
      errorStatus: optionalString(parsed, 'errorStatus'),
    };
  } catch {
    return null;
  }
}

/** 读取一行落盘记录；落盘时仍是进行中的记录视为失败。 */
function readRecord(line: string): InvocationRecord | null {
  const record = decodeRecord(line);
  if (record === null) return null;
  return record.status === 'ACTIVE' ? { ...record, status: 'ERROR' } : record;
}

/** 按 startedAt 再按 id 排序（对应 Kotlin 的 recentOrder）。 */
function compareRecent(a: InvocationRecord, b: InvocationRecord): number {
  if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

function clampMegabytes(value: number): number {
  return Math.min(Math.max(value, 1), 1024);
}

export class InvocationStore {
  private readonly dir: string;
  private readonly config: () => GatewayConfig;
  private memory: InvocationRecord[] = [];
  private readonly checkedSegments = new Map<string, SegmentCache>();
  private diskRecent: InvocationRecord[] | null = null;
  private diskRecentLimit = 0;
  private cachedFilterOptions: HistoricalFilterOptions | null = null;
  private recording = new Map<string, InvocationRecord>();
  private storage = 0;
  private storedCount = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dir: string, config: () => GatewayConfig) {
    this.dir = dir;
    this.config = config;
  }

  get savedBytes(): number {
    return this.storage;
  }

  get savedCount(): number {
    return this.storedCount;
  }

  /** 当前发布中的记录（活跃 + 最近完成）。 */
  visible(): InvocationRecord[] {
    return [...this.recording.values()];
  }

  publish(record: InvocationRecord): void {
    this.recording.set(record.id, record);
  }

  finish(record: InvocationRecord): Promise<void> {
    return this.serialize(() => {
      const settings = this.config();
      const cutoff = QuotaDay.retentionStart(Date.now(), settings.invocationDays);
      const cutoffTime = cutoff;
      let retainedRecord = latestActivityAt(record) >= cutoffTime;
      if (retainedRecord) this.memory.unshift(record);
      const expiredInMemory = this.removeFromMemory((entry) => latestActivityAt(entry) < cutoffTime);
      let evictedInMemory = false;
      while (this.memory.length > 2048) {
        this.memory.pop();
        evictedInMemory = true;
      }
      if (!settings.retainInvocations && (expiredInMemory || evictedInMemory)) this.cachedFilterOptions = null;
      const current = [...this.recording.values()];
      const active = current.filter((entry) => entry.status === 'ACTIVE' && entry.id !== record.id);
      const completed = [record, ...current.filter((entry) => entry.status !== 'ACTIVE' && entry.id !== record.id)]
        .filter((entry) => latestActivityAt(entry) >= cutoffTime)
        .slice(0, 128);
      const rows = new Map<string, InvocationRecord>();
      for (const entry of [...active, ...completed]) rows.set(entry.id, entry);
      this.recording = rows;
      if (settings.retainInvocations) {
        try {
          const budgetBytes = clampMegabytes(settings.invocationLimitMB) * MEBIBYTE;
          if (retainedRecord) {
            const line = JSON.stringify(record);
            if (Buffer.byteLength(line, 'utf8') + 1 <= budgetBytes) {
              this.appendEncoded(record, line);
            } else {
              retainedRecord = false;
              this.memory = this.memory.filter((entry) => entry.id !== record.id);
              this.recording.delete(record.id);
            }
          }
          this.pruneDiskLocked(QuotaDay.key(cutoff));
        } catch {
          // 磁盘异常不影响内存态与发布表。
        }
      }
      if (retainedRecord && this.cachedFilterOptions !== null) {
        this.cachedFilterOptions = withNewestRecord(this.cachedFilterOptions, record);
      }
    });
  }

  query(since: number, accountId: string | null = null): Promise<InvocationRecord[]> {
    return this.queryRange(since, Number.MAX_SAFE_INTEGER, accountId);
  }

  queryRange(
    since: number,
    untilExclusive: number = Number.MAX_SAFE_INTEGER,
    accountId: string | null = null,
  ): Promise<InvocationRecord[]> {
    return this.serialize(() => {
      if (untilExclusive <= since) return [];
      const startDay = QuotaDay.key(Math.max(since, 0));
      const found = new Map<string, InvocationRecord>();
      for (const name of [...this.segments()].reverse()) {
        if (name.slice(0, 10) < startDay) continue;
        const cache = this.segmentCache(name);
        if (cache === null) continue;
        for (const record of cache.summaries) {
          if (matchesScope(record, since, untilExclusive, accountId)) found.set(record.id, record);
        }
      }
      for (const record of [...this.memory, ...this.recording.values()]) {
        if (matchesScope(record, since, untilExclusive, accountId)) found.set(record.id, record);
      }
      return [...found.values()].sort((a, b) => b.startedAt - a.startedAt);
    });
  }

  historicalFilterOptions(): Promise<HistoricalFilterOptions> {
    return this.serialize(() => {
      if (this.cachedFilterOptions !== null) return this.cachedFilterOptions;
      const labels = new Map<string, string>();
      const models: string[] = [];
      const collect = (record: InvocationRecord): void => {
        if (record.accountId !== null && record.accountId.trim().length > 0) {
          if (!labels.has(record.accountId)) {
            labels.set(record.accountId, record.accountLabel.trim().length > 0 ? record.accountLabel : '历史账号');
          }
        }
        const model = record.upstreamModel.trim().length > 0 ? record.upstreamModel : record.model;
        if (model.trim().length > 0 && !models.includes(model)) models.push(model);
        for (const attempt of record.quotaAttempts ?? []) {
          if (attempt.accountId.trim().length > 0 && !labels.has(attempt.accountId)) {
            labels.set(attempt.accountId, attempt.accountLabel.trim().length > 0 ? attempt.accountLabel : '历史账号');
          }
          if (attempt.upstreamModel.trim().length > 0 && !models.includes(attempt.upstreamModel)) {
            models.push(attempt.upstreamModel);
          }
        }
      };
      for (const record of this.memory) collect(record);
      for (const name of [...this.segments()].reverse()) {
        const cache = this.segmentCache(name);
        if (cache === null) continue;
        for (const record of [...cache.summaries].reverse()) collect(record);
      }
      const options: HistoricalFilterOptions = { accountLabels: Object.fromEntries(labels), models };
      this.cachedFilterOptions = options;
      return options;
    });
  }

  prune(at: number = Date.now()): Promise<void> {
    return this.serialize(() => {
      const cutoff = QuotaDay.retentionStart(at, this.config().invocationDays);
      const cutoffTime = cutoff;
      this.pruneDiskLocked(QuotaDay.key(cutoff));
      if (this.removeFromMemory((entry) => latestActivityAt(entry) < cutoffTime)) this.cachedFilterOptions = null;
      const rows = new Map<string, InvocationRecord>();
      for (const [id, entry] of this.recording) {
        if (entry.status === 'ACTIVE' || latestActivityAt(entry) >= cutoffTime) rows.set(id, entry);
      }
      this.recording = rows;
    });
  }

  clearCompleted(): Promise<void> {
    return this.serialize(() => {
      const remaining = this.segments().filter((name) => !tryDelete(join(this.dir, name)) && existsSync(join(this.dir, name)));
      this.memory = [];
      this.checkedSegments.clear();
      this.diskRecent = null;
      this.cachedFilterOptions = null;
      this.storage = remaining.reduce((total, name) => total + sizeOf(join(this.dir, name)), 0);
      this.storedCount = remaining.reduce((total, name) => total + (this.segmentCache(name)?.summaries.length ?? 0), 0);
      const rows = new Map<string, InvocationRecord>();
      for (const [id, entry] of this.recording) {
        if (entry.status === 'ACTIVE') rows.set(id, entry);
      }
      this.recording = rows;
      if (remaining.length > 0) throw new Error('有部分调用记录无法删除。');
    });
  }

  recent(limit: number = 5): Promise<InvocationRecord[]> {
    return this.serialize(() => {
      if (limit <= 0) return [];
      let saved: InvocationRecord[];
      if (this.diskRecent !== null && this.diskRecentLimit >= limit) {
        saved = this.diskRecent;
      } else {
        saved = this.readRecent(limit);
        this.diskRecent = saved;
        this.diskRecentLimit = limit;
      }
      const merged = new Map<string, InvocationRecord>();
      for (const record of [...this.recording.values(), ...this.memory, ...saved]) {
        if (!merged.has(record.id)) merged.set(record.id, record);
      }
      return [...merged.values()].sort((a, b) => compareRecent(b, a)).slice(0, limit);
    });
  }

  detail(id: string): Promise<InvocationRecord | null> {
    return this.serialize(() => {
      const published = this.recording.get(id);
      if (published !== undefined) return published;
      const inMemory = this.memory.find((entry) => entry.id === id);
      if (inMemory !== undefined) return inMemory;
      const marker = `"id":"${id}"`;
      for (const name of [...this.segments()].reverse()) {
        for (const line of readLines(join(this.dir, name))) {
          if (!line.includes(marker)) continue;
          const record = readRecord(line);
          if (record !== null && record.id === id) return record;
        }
      }
      return null;
    });
  }

  /** 用内部 Promise 队列串行化所有磁盘操作（对应 Kotlin 的 synchronized(lock)）。 */
  private serialize<T>(task: () => T): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private removeFromMemory(predicate: (record: InvocationRecord) => boolean): boolean {
    const kept = this.memory.filter((entry) => !predicate(entry));
    const changed = kept.length !== this.memory.length;
    this.memory = kept;
    return changed;
  }

  private segments(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.dir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
    return names.filter((name) => SEGMENT_PATTERN.test(name)).sort();
  }

  private readRecent(limit: number): InvocationRecord[] {
    const latest: InvocationRecord[] = [];
    for (const name of [...this.segments()].reverse()) {
      const oldest = this.smallestRecent(latest);
      if (latest.length >= limit && oldest !== null && name.slice(0, 10) < QuotaDay.key(oldest.startedAt)) break;
      const cache = this.segmentCache(name);
      if (cache === null) continue;
      for (const record of cache.summaries) {
        if (latest.some((entry) => entry.id === record.id)) continue;
        if (latest.length === limit) {
          const head = this.smallestRecent(latest);
          if (head === null || compareRecent(record, head) <= 0) continue;
          latest.splice(latest.indexOf(head), 1);
        }
        latest.push(record);
      }
    }
    return latest.sort((a, b) => compareRecent(b, a));
  }

  private smallestRecent(records: InvocationRecord[]): InvocationRecord | null {
    let smallest: InvocationRecord | null = null;
    for (const record of records) {
      if (smallest === null || compareRecent(record, smallest) < 0) smallest = record;
    }
    return smallest;
  }

  private appendEncoded(record: InvocationRecord, encodedLine: string): void {
    mkdirSync(this.dir, { recursive: true });
    const day = QuotaDay.key(latestActivityAt(record));
    const sameDay = this.segments().filter((name) => name.startsWith(day));
    const existing = sameDay.length > 0 ? sameDay[sameDay.length - 1]! : null;
    let segment: string;
    if (existing !== null && sizeOf(join(this.dir, existing)) < MEBIBYTE) {
      segment = existing;
    } else {
      const tail = existing === null ? null : existing.slice(existing.lastIndexOf('-') + 1, existing.indexOf('.'));
      const number = tail === null ? 0 : (parseLong(tail) ?? 0);
      segment = `${day}-${(number + 1).toString().padStart(5, '0')}.jsonl`;
    }
    const file = join(this.dir, segment);
    const previous: SegmentCache | null = existsSync(file) ? this.segmentCache(segment) : { bytes: 0, modified: 0, summaries: [] };
    const summary: InvocationRecord = { ...record, events: [] };
    appendJsonLines(file, [encodedLine]);
    if (previous !== null) {
      this.checkedSegments.set(segment, {
        bytes: sizeOf(file),
        modified: modifiedOf(file),
        summaries: [...previous.summaries, summary],
      });
    }
    if (this.diskRecent !== null) {
      this.diskRecent = [summary, ...this.diskRecent.filter((entry) => entry.id !== record.id)]
        .sort((a, b) => compareRecent(b, a))
        .slice(0, this.diskRecentLimit);
    }
  }

  /** 按 size + mtime 缓存段摘要，摘要不含事件。 */
  private segmentCache(segment: string): SegmentCache | null {
    const file = join(this.dir, segment);
    const size = sizeOf(file);
    const modified = modifiedOf(file);
    const cached = this.checkedSegments.get(segment);
    if (cached !== undefined && cached.bytes === size && cached.modified === modified) return cached;
    try {
      const summaries: InvocationRecord[] = [];
      for (const line of readLines(file)) {
        const record = readRecord(line);
        if (record === null) continue;
        summaries.push({ ...record, events: [] });
      }
      const entry: SegmentCache = { bytes: size, modified, summaries };
      this.checkedSegments.set(segment, entry);
      return entry;
    } catch {
      return null;
    }
  }

  private pruneDiskLocked(cutoffDay: string): void {
    let budget = clampMegabytes(this.config().invocationLimitMB) * MEBIBYTE;
    let retainedBytes = 0;
    let retainedCount = 0;
    const needEvictedIds = this.memory.length > 0 || [...this.recording.values()].some((entry) => entry.status !== 'ACTIVE');
    const evictedIds = new Set<string>();
    const segments = this.segments();
    const present = new Set(segments);
    for (const key of [...this.checkedSegments.keys()]) {
      if (!present.has(key)) this.checkedSegments.delete(key);
    }
    for (const segment of [...segments].reverse()) {
      const file = join(this.dir, segment);
      const size = sizeOf(file);
      const expired = segment.slice(0, 10) < cutoffDay;
      const stats = !expired && size > 0 && budget > 0 ? this.segmentCache(segment) : null;
      const corrupt = stats !== null && stats.summaries.length === 0;
      if (expired || size === 0 || corrupt || size > budget) {
        if (!expired && !corrupt && size > budget) budget = 0;
        let cachedSummaries: InvocationRecord[] | null = null;
        if (needEvictedIds) {
          const source = stats ?? this.checkedSegments.get(segment) ?? (size > 0 ? this.segmentCache(segment) : null);
          cachedSummaries = source === null ? null : source.summaries;
        }
        if (tryDelete(file)) {
          for (const summary of cachedSummaries ?? []) evictedIds.add(summary.id);
          this.checkedSegments.delete(segment);
          this.diskRecent = null;
          this.cachedFilterOptions = null;
        } else if (existsSync(file)) {
          retainedBytes += size;
          retainedCount += (stats ?? this.segmentCache(segment))?.summaries.length ?? 0;
          budget = Math.max(budget - size, 0);
        }
      } else {
        budget -= size;
        retainedBytes += size;
        retainedCount += stats?.summaries.length ?? 0;
      }
    }
    if (evictedIds.size > 0) {
      this.memory = this.memory.filter((entry) => !evictedIds.has(entry.id));
      const rows = new Map<string, InvocationRecord>();
      for (const [id, entry] of this.recording) {
        if (entry.status === 'ACTIVE' || !evictedIds.has(id)) rows.set(id, entry);
      }
      this.recording = rows;
    }
    this.storage = retainedBytes;
    this.storedCount = retainedCount;
  }
}

function monotonicClock(): () => number {
  const started = process.hrtime.bigint();
  return () => Number((process.hrtime.bigint() - started) / 1_000_000n);
}

export class InvocationTrace {
  private readonly store: InvocationStore;
  private readonly clock: () => number = monotonicClock();
  private lastPublished = 0;
  private readonly protocol: ApiProtocol;
  private clientFinishReason: string | null = null;
  private errorStatus: string | null = null;
  private readonly seenToolCallIds = new Set<string>();
  private readonly seenGroundingUrls = new Set<string>();
  private current: InvocationRecord;
  /** 可替换的墙上时钟，默认 Date.now。 */
  wallClockMs: () => number = () => Date.now();

  constructor(store: InvocationStore, initial: InvocationRecord) {
    this.store = store;
    this.current = initial;
    this.protocol = initial.protocol;
    this.event('收到请求', initial.path.trim().length > 0 ? `POST ${initial.path}` : '');
  }

  get record(): InvocationRecord {
    return this.current;
  }

  /** 单调时钟：自构造起的毫秒数。 */
  get durationMs(): number {
    return this.clock();
  }

  update(change: (record: InvocationRecord) => InvocationRecord): void {
    this.current = change(this.current);
    this.lastPublished = this.durationMs;
    this.store.publish(this.current);
  }

  event(title: string, detail: string = ''): void {
    this.update((current) => {
      const next: InvocationEvent = {
        offsetMs: this.durationMs,
        title,
        detail: takeUtf16Safe(DiagnosticRedaction.sanitize(detail), 512),
      };
      return { ...current, events: this.appendEvent(current.events, next) };
    });
  }

  /** 事件上限 128 条：保留开头 96 条与最新事件，丢弃第 97 条起的旧事件。 */
  private appendEvent(existing: InvocationEvent[], next: InvocationEvent): InvocationEvent[] {
    if (existing.length < 128) return [...existing, next];
    return [...existing.slice(0, 96), ...existing.slice(97), next];
  }

  enableQuotaTracking(): void {
    if (this.current.quotaAttempts === null) this.update((current) => ({ ...current, quotaAttempts: [] }));
  }

  recordUpstreamCallAccepted(
    accountId: string,
    upstreamModel: string,
    accountLabel: string = '',
    tier: Tier = AccountTier.UNKNOWN,
  ): void {
    const now = this.wallClockMs();
    this.update((current) => {
      const list = [...(current.quotaAttempts ?? [])];
      const resolvedLabel = accountLabel.length > 0 ? accountLabel : current.accountId === accountId ? current.accountLabel : '';
      const resolvedTier =
        tier !== AccountTier.UNKNOWN ? tier : current.accountId === accountId ? current.tier : AccountTier.UNKNOWN;
      let idx = -1;
      for (let index = list.length - 1; index >= 0; index--) {
        const attempt = list[index]!;
        if (attempt.accountId === accountId && attempt.upstreamModel === upstreamModel && attempt.countedCall) {
          idx = index;
          break;
        }
      }
      let stubIdx = -1;
      for (let index = list.length - 1; index >= 0; index--) {
        const attempt = list[index]!;
        if (
          attempt.accountId === accountId &&
          (attempt.upstreamModel === upstreamModel || attempt.upstreamModel.length === 0) &&
          !attempt.countedCall &&
          !attempt.hitRequestLimit &&
          !attempt.hitTokenLimit
        ) {
          stubIdx = index;
          break;
        }
      }
      if (idx >= 0) {
        const prev = list[idx]!;
        list[idx] = {
          ...prev,
          startedAt: prev.startedAt ?? now,
          accountLabel: prev.accountLabel.length > 0 ? prev.accountLabel : resolvedLabel,
          tier: prev.tier !== AccountTier.UNKNOWN ? prev.tier : resolvedTier,
        };
      } else if (stubIdx >= 0) {
        const prev = list[stubIdx]!;
        list[stubIdx] = {
          ...prev,
          upstreamModel,
          startedAt: now,
          countedCall: true,
          accountLabel: resolvedLabel.length > 0 ? resolvedLabel : prev.accountLabel,
          tier: resolvedTier !== AccountTier.UNKNOWN ? resolvedTier : prev.tier,
        };
      } else {
        list.push({
          accountId,
          upstreamModel,
          accountLabel: resolvedLabel,
          tier: resolvedTier,
          startedAt: now,
          countedCall: true,
          tokens: 0,
          hitRequestLimit: false,
          hitTokenLimit: false,
        });
      }
      return { ...current, quotaAttempts: list };
    });
  }

  recordDailyQuotaHit(params: {
    accountId: string;
    upstreamModel: string;
    hitRequests: boolean;
    hitTokens: boolean;
    accountLabel?: string;
    tier?: Tier;
  }): void {
    const { accountId, upstreamModel, hitRequests, hitTokens } = params;
    const accountLabel = params.accountLabel ?? '';
    const tier = params.tier ?? AccountTier.UNKNOWN;
    if (!hitRequests && !hitTokens) return;
    const now = this.wallClockMs();
    this.update((current) => {
      const list = [...(current.quotaAttempts ?? [])];
      const resolvedLabel = accountLabel.length > 0 ? accountLabel : current.accountId === accountId ? current.accountLabel : '';
      const resolvedTier =
        tier !== AccountTier.UNKNOWN ? tier : current.accountId === accountId ? current.tier : AccountTier.UNKNOWN;
      let idx = -1;
      for (let index = list.length - 1; index >= 0; index--) {
        const attempt = list[index]!;
        if (
          attempt.accountId === accountId &&
          (attempt.upstreamModel === upstreamModel || attempt.upstreamModel.length === 0) &&
          !attempt.countedCall
        ) {
          idx = index;
          break;
        }
      }
      if (idx >= 0) {
        const prev = list[idx]!;
        list[idx] = {
          ...prev,
          upstreamModel,
          startedAt: now,
          accountLabel: resolvedLabel.length > 0 ? resolvedLabel : prev.accountLabel,
          tier: resolvedTier !== AccountTier.UNKNOWN ? resolvedTier : prev.tier,
          hitRequestLimit: prev.hitRequestLimit || hitRequests,
          hitTokenLimit: prev.hitTokenLimit || hitTokens,
        };
      } else {
        list.push({
          accountId,
          upstreamModel,
          accountLabel: resolvedLabel,
          tier: resolvedTier,
          startedAt: now,
          countedCall: false,
          tokens: 0,
          hitRequestLimit: hitRequests,
          hitTokenLimit: hitTokens,
        });
      }
      return { ...current, quotaAttempts: list };
    });
  }

  select(account: Account, strategy: RoutingStrategy): void {
    const now = this.wallClockMs();
    const switched = this.current.accountId !== null && this.current.accountId !== account.id;
    this.update((current) => {
      const attempts = current.quotaAttempts;
      let nextAttempts: QuotaAttempt[] | null = null;
      if (attempts !== null) {
        const modelName = current.upstreamModel.trim().length > 0 ? current.upstreamModel : current.model;
        const last = attempts.length > 0 ? attempts[attempts.length - 1]! : null;
        const hasPendingStub =
          last !== null &&
          last.accountId === account.id &&
          !last.countedCall &&
          !last.hitRequestLimit &&
          !last.hitTokenLimit;
        nextAttempts = hasPendingStub
          ? attempts
          : [
              ...attempts,
              {
                accountId: account.id,
                upstreamModel: modelName,
                accountLabel: account.label,
                tier: account.tier,
                startedAt: now,
                countedCall: false,
                tokens: 0,
                hitRequestLimit: false,
                hitTokenLimit: false,
              },
            ];
      }
      return {
        ...current,
        accountId: account.id,
        accountLabel: account.label,
        tier: account.tier,
        switchCount: current.switchCount + (switched ? 1 : 0),
        quotaAttempts: nextAttempts,
      };
    });
    this.event(switched ? '切换账号' : '选中账号', `${ROUTING_STRATEGY_LABEL[strategy]} · ${account.label}`);
  }

  resolved(
    requestedModel: string,
    upstreamModel: string,
    thinkingLevel: string | null = null,
    thinkingDisabled: boolean = false,
  ): void {
    const thought =
      thinkingLevel !== null && thinkingLevel.trim().length > 0
        ? ` · 思考 ${thinkingLevel}`
        : thinkingDisabled
          ? ' · 关闭思考'
          : '';
    this.event('解析模型', `${requestedModel} → ${upstreamModel}${thought}`);
  }

  skipped(accountLabel: string, reason: string): void {
    this.event('跳过账号', `${accountLabel} · ${reason}`);
  }

  attemptFailed(accountLabel: string, message: string): void {
    this.event('上游尝试失败', `${accountLabel} · ${message}`);
  }

  cooledDown(accountLabel: string, model: string, recoveryTime: string): void {
    this.event('模型冷却', `${accountLabel} · ${model} · ${recoveryTime} 恢复`);
  }

  retry(reason: string): void {
    this.update((current) => ({ ...current, retryCount: current.retryCount + 1 }));
    this.event('重试', reason);
  }

  continued(number: number, ceiling: number): void {
    if (this.current.continued >= number - 1) return;
    this.update((current) => ({ ...current, continued: number - 1 }));
    this.event('长输出续写', `第 ${number} 轮 · 输出上限 ${ceiling} tokens`);
  }

  signed(duration: number): void {
    this.update((current) => ({ ...current, signingMs: (current.signingMs ?? 0) + duration }));
    const formatted = duration < 1000 ? `${duration} ms` : `${(duration / 1000).toFixed(2)} s`;
    this.event('签名完成', formatted);
  }

  observe(chunk: GenerationChunk): void {
    const hasRenderablePart = chunk.parts.some((part: { [key: string]: JsonValue }) => {
      const partText = text(part['text']);
      return (
        (partText !== null && partText.length > 0) ||
        present(part['inlineData']) !== undefined ||
        present(part['fileData']) !== undefined ||
        present(part['executableCode']) !== undefined ||
        present(part['codeExecutionResult']) !== undefined ||
        (text(get(part['functionCall'], 'name'))?.trim() ?? '').length > 0
      );
    });
    if (this.current.ttftMs === null && (!isStreamRecord(this.current) || hasRenderablePart)) {
      this.firstContent(isStreamRecord(this.current) ? '收到首包' : '收到上游首段响应');
    }
    let addedTools = 0;
    const newToolNames: string[] = [];
    for (const part of chunk.parts) {
      const fn = part['functionCall'];
      const rawName = text(get(fn, 'name'))?.trim() ?? '';
      if (rawName.length === 0) continue;
      const callId = text(get(fn, 'id'))?.trim() ?? '';
      if (callId.length > 0) {
        const safeCallId = takeUtf16Safe(callId, 256);
        if (this.seenToolCallIds.size >= 256 || this.seenToolCallIds.has(safeCallId)) continue;
        this.seenToolCallIds.add(safeCallId);
      }
      addedTools += 1;
      newToolNames.push(takeUtf16Safe(DiagnosticRedaction.sanitize(rawName), 128));
    }
    const previousGroundingCount = this.seenGroundingUrls.size;
    const grounding: Json = chunk.grounding as Json;
    if (grounding !== null && grounding !== undefined && this.seenGroundingUrls.size < 256) {
      for (const raw of items(at(grounding, 1))) {
        const uri = text(at(at(raw, 0), 0))?.trim() ?? '';
        if (uri.length === 0) continue;
        this.seenGroundingUrls.add(takeUtf16Safe(uri, 2048));
        if (this.seenGroundingUrls.size >= 256) break;
      }
    }
    const usage = chunk.usage ?? null;
    const previousGenerated = outputTotal(this.current) ?? 0;
    const nextOutput = usage !== null ? Math.max(this.current.outputTokens ?? 0, usage.output) : this.current.outputTokens;
    const nextThinking = usage !== null ? Math.max(this.current.thinkingTokens, usage.thoughts) : this.current.thinkingTokens;
    const nextGenerated = nextOutput !== null ? saturatingAdd(nextOutput, nextThinking) : 0;
    let startMs = this.current.generationStartMs;
    let startTokens = this.current.generationStartTokens;
    let endMs = this.current.generationEndMs;
    if (usage !== null && nextGenerated > 0) {
      const nowMs = this.durationMs;
      if (startMs === null) {
        startMs = nowMs;
        startTokens = nextGenerated;
        endMs = nowMs;
      } else if (nextGenerated > previousGenerated) {
        endMs = nowMs;
      }
    }
    const nextToolCount = addedTools > 0 ? (this.current.toolCallCount ?? 0) + addedTools : this.current.toolCallCount;
    let updated: InvocationRecord = {
      ...this.current,
      finishReason: chunk.finish ?? this.current.finishReason,
      blocked: this.current.blocked || chunkPromptBlocked(chunk) || isSafetyFinish(chunk.finish ?? null),
      tools: [...this.current.tools, ...newToolNames].filter((name, index, all) => all.indexOf(name) === index).slice(0, 32),
      toolCallCount: nextToolCount,
      groundingSources: Math.max(this.current.groundingSources, this.seenGroundingUrls.size),
      inputTokens: usage !== null ? Math.max(this.current.inputTokens ?? 0, usage.input) : this.current.inputTokens,
      toolInputTokens: usage !== null ? Math.max(this.current.toolInputTokens, usage.tools) : this.current.toolInputTokens,
      cacheTokens: usage !== null ? Math.max(this.current.cacheTokens, usage.cached) : this.current.cacheTokens,
      outputTokens: nextOutput,
      thinkingTokens: nextThinking,
      totalTokens: usage !== null ? Math.max(this.current.totalTokens ?? 0, usage.total) : this.current.totalTokens,
      generationStartMs: startMs,
      generationStartTokens: startTokens,
      generationEndMs: endMs,
    };
    const attempts = updated.quotaAttempts;
    const accId = updated.accountId;
    if (attempts !== null && accId !== null) {
      let idx = -1;
      for (let index = attempts.length - 1; index >= 0; index--) {
        if (attempts[index]!.countedCall && attempts[index]!.accountId === accId) {
          idx = index;
          break;
        }
      }
      if (idx >= 0) {
        const copyList = [...attempts];
        copyList[idx] = { ...copyList[idx]!, tokens: effectiveQuotaTokens(updated) };
        updated = { ...updated, quotaAttempts: copyList };
      }
    }
    this.current = updated;
    for (const name of newToolNames) this.event('工具调用', name);
    if (previousGroundingCount === 0 && this.seenGroundingUrls.size > 0) this.event('搜索来源', '收到搜索来源');
    if (this.durationMs - this.lastPublished > 250) this.update((current) => current);
  }

  returningBufferedResponse(): void {
    if (!isStreamRecord(this.current)) this.firstContent('收到上游首段响应');
  }

  observeClientResponse(body: Json): void {
    const finish =
      this.protocol === 'GEMINI'
        ? (text(get(at(get(body, 'candidates'), 0), 'finishReason')) ??
          text(get(get(body, 'promptFeedback'), 'blockReason')))
        : text(get(at(get(body, 'choices'), 0), 'finish_reason'));
    const error = get(body, 'error');
    const kind = text(get(error, 'status')) ?? text(get(error, 'type'));
    if (finish !== null && finish.trim().length > 0) {
      this.clientFinishReason = takeUtf16Safe(DiagnosticRedaction.sanitize(finish), 128);
    }
    if (kind !== null && kind.trim().length > 0) {
      this.errorStatus = takeUtf16Safe(DiagnosticRedaction.sanitize(kind), 128);
    }
  }

  private firstContent(title: string = '收到首包'): void {
    if (this.current.ttftMs !== null) return;
    this.update((current) => ({ ...current, ttftMs: this.durationMs }));
    this.event(title);
  }

  async finish(
    status: InvocationStatus,
    httpStatus: number,
    error: string | null,
    captureId: string | null,
    grounding: number,
  ): Promise<void> {
    const label = status === 'SUCCESS' ? '请求完成' : status === 'CANCELLED' ? '请求取消' : '请求失败';
    const sanitized = error !== null ? takeUtf16Safe(DiagnosticRedaction.sanitize(error), 4096) : null;
    const completed: InvocationRecord = {
      ...this.current,
      status,
      httpStatus,
      error: sanitized,
      durationMs: this.durationMs,
      clientFinishReason: this.clientFinishReason,
      errorStatus: this.errorStatus,
      captureId,
      groundingSources: grounding,
      events: this.appendEvent(this.current.events, {
        offsetMs: this.durationMs,
        title: label,
        detail: sanitized !== null ? takeUtf16Safe(sanitized, 512) : `HTTP ${httpStatus}`,
      }),
    };
    await this.store.finish(completed);
  }
}
