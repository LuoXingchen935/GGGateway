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
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { isObject, long, takeUtf16Safe, text, type JsonValue } from '../core/json.js';
import { DiagnosticRedaction } from '../core/redaction.js';
import type { GatewayConfig } from '../core/state.js';
import type { LogLaunch, LogLevel, RuntimeLog } from './types.js';

const MEBIBYTE = 1024 * 1024;
const STATS_FILE = 'line-counts.tsv';
const LOG_PATTERN = /^([0-9]+)-([0-9]+)\.jsonl$/;

interface LogSegmentStats {
  bytes: number;
  modified: number;
  count: number;
}

interface InterruptedLogAppend {
  file: string;
  initialSize: number;
}

/** 尝试删除文件；文件不存在或删除失败都返回 false（对应 Kotlin 的 File.delete）。 */
function tryDelete(file: string): boolean {
  try {
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** 与 Kotlin 的 String.toLongOrNull 对齐的严格整数解析。 */
function parseLong(raw: string): number | null {
  if (!/^[+-]?\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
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

/** 读取整段文件的行（对应 Kotlin 的 useLines）。 */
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
        // 截断失败时保留原状，交给上层按中断追加处理。
      }
      throw error;
    }
  } finally {
    closeSync(handle);
  }
}

/** 反序列化一条日志；未知枚举值按 StoredEnumSerializer 回退到 INFO。 */
function decodeLog(line: string): RuntimeLog | null {
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(line) as JsonValue;
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const id = parsed['id'];
  if (id !== undefined && id !== null && long(id) === null) return null;
  const timestamp = parsed['timestamp'];
  if (timestamp !== undefined && timestamp !== null && text(timestamp) === null) return null;
  const category = parsed['category'];
  if (category !== undefined && category !== null && text(category) === null) return null;
  const message = parsed['message'];
  if (message !== undefined && message !== null && text(message) === null) return null;
  const level = parsed['level'];
  let resolvedLevel: LogLevel = 'INFO';
  if (level !== undefined && level !== null) {
    if (typeof level !== 'string') return null;
    if (level === 'DEBUG' || level === 'INFO' || level === 'WARN' || level === 'ERROR') resolvedLevel = level;
  }
  return {
    id: id === undefined || id === null ? 0 : (long(id) as number),
    timestamp: timestamp === undefined || timestamp === null ? '' : (text(timestamp) as string),
    level: resolvedLevel,
    category: category === undefined || category === null ? '' : (text(category) as string),
    message: message === undefined || message === null ? '' : (text(message) as string),
  };
}

export class RuntimeLogStore {
  private readonly dir: string;
  private readonly config: () => GatewayConfig;
  private readonly clockStart = Date.now();
  private readonly segmentStats = new Map<string, LogSegmentStats>();
  private interruptedAppend: InterruptedLogAppend | null = null;
  private sequence = 0;
  private pending: RuntimeLog[] = [];
  private entries: RuntimeLog[] = [];
  private storage = 0;
  private storedCount = 0;
  private timer: NodeJS.Timeout | null = null;
  readonly launchId: number;

  constructor(dir: string, config: () => GatewayConfig) {
    this.dir = dir;
    this.config = config;
    this.launchId = this.pickLaunchId();
    try {
      this.loadStatsLocked();
      this.pruneLocked();
    } catch {
      // 启动阶段的磁盘异常不应阻止后续日志写入。
    }
  }

  get savedBytes(): number {
    return this.storage;
  }

  get savedCount(): number {
    return this.storedCount;
  }

  /** 同步写内存并入队刷盘；任何磁盘异常都不得向外抛出。 */
  log(category: string, message: string, level: LogLevel = 'INFO'): void {
    try {
      const sanitized = takeUtf16Safe(DiagnosticRedaction.sanitize(takeUtf16Safe(message, 32_768)), 8192);
      this.sequence += 1;
      const entry: RuntimeLog = {
        id: this.sequence,
        timestamp: new Date().toISOString(),
        level,
        category: takeUtf16Safe(category, 128),
        message: sanitized,
      };
      this.entries = [...this.entries, entry].slice(-600);
      if (this.config().retainLogs) {
        if (this.pending.length === 2048) this.pending.shift();
        this.pending.push(entry);
        this.requestFlush();
      }
    } catch {
      // 日志失败不得影响请求处理。
    }
  }

  /** 内存中最近 600 条，按 id 升序。 */
  latest(): RuntimeLog[] {
    return [...this.entries];
  }

  async launches(): Promise<LogLaunch[]> {
    const taken = new Set<number>();
    for (const name of this.files()) {
      const id = parseLong(name.substring(0, name.indexOf('-')));
      if (id !== null) taken.add(id);
    }
    return [...taken]
      .filter((id) => id !== this.launchId)
      .sort((a, b) => b - a)
      .map((id) => ({ id, started: id }));
  }

  async page(launch: number | null = null, before: number | null = null, limit: number = 600): Promise<RuntimeLog[]> {
    const target = launch ?? this.launchId;
    const merged = new Map<number, RuntimeLog>();
    if (target === this.launchId) {
      try {
        this.flushLocked();
      } catch {
        // 刷盘失败时仍可返回内存中的日志。
      }
      for (const entry of [...this.pending, ...this.entries]) {
        if (before === null || entry.id < before) merged.set(entry.id, entry);
      }
    }
    for (const name of [...this.files()].reverse()) {
      if (merged.size >= limit) break;
      if (!name.startsWith(`${target}-`)) continue;
      for (const line of readLines(join(this.dir, name))) {
        const entry = decodeLog(line);
        if (entry !== null && (before === null || entry.id < before) && !merged.has(entry.id)) merged.set(entry.id, entry);
      }
    }
    return [...merged.values()].sort((a, b) => b.id - a.id).slice(0, limit);
  }

  async clear(launch: number | null = null, all: boolean = false): Promise<void> {
    const target = launch ?? this.launchId;
    if (all || target === this.launchId) {
      this.pending = [];
      this.entries = [];
    }
    for (const name of this.files()) {
      if ((all || name.startsWith(`${target}-`)) && tryDelete(join(this.dir, name))) this.segmentStats.delete(name);
    }
    if (all) tryDelete(join(this.dir, STATS_FILE));
    const remaining = this.files();
    this.storage = remaining.reduce((total, name) => total + sizeOf(join(this.dir, name)), 0);
    this.storedCount = remaining.reduce((total, name) => total + this.countForLocked(join(this.dir, name)), 0);
    this.saveStatsLocked();
  }

  async prune(): Promise<void> {
    this.pruneLocked();
  }

  /** 取当前毫秒时间戳作为启动 id，且不与已有段文件冲突。 */
  private pickLaunchId(): number {
    const taken = new Set<number>();
    for (const name of this.files()) {
      const id = parseLong(name.substring(0, name.indexOf('-')));
      if (id !== null) taken.add(id);
    }
    let candidate = this.clockStart;
    while (taken.has(candidate)) candidate += 1;
    return candidate;
  }

  /** 防抖刷盘：80ms 内的多次写入合并成一次。 */
  private requestFlush(): void {
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.flushLocked();
      } catch {
        // 落盘失败时保留 pending，等待下一次写入触发重试。
      }
    }, 80);
    this.timer.unref();
  }

  private files(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.dir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
    return names
      .filter((name) => LOG_PATTERN.test(name))
      .sort((a, b) => {
        const launchDiff = this.launchOf(a) - this.launchOf(b);
        if (launchDiff !== 0) return launchDiff;
        return this.firstIdOf(a) - this.firstIdOf(b);
      });
  }

  private launchOf(name: string): number {
    return parseLong(name.substring(0, name.indexOf('-'))) ?? 0;
  }

  private firstIdOf(name: string): number {
    return parseLong(name.substring(name.indexOf('-') + 1, name.indexOf('.'))) ?? 0;
  }

  private flushLocked(): void {
    if (!this.config().retainLogs) {
      this.pending = [];
      return;
    }
    this.recoverInterruptedAppend();
    const last = this.pending[this.pending.length - 1];
    if (last === undefined) return;
    const through = last.id;
    for (;;) {
      const batch: RuntimeLog[] = [];
      for (const entry of this.pending) {
        if (entry.id > through || batch.length === 64) break;
        batch.push(entry);
      }
      if (batch.length === 0) break;
      this.append(batch);
      const boundary = batch[batch.length - 1]!.id;
      while (this.pending.length > 0 && this.pending[0]!.id <= boundary) this.pending.shift();
    }
    this.pruneLocked();
  }

  private recoverInterruptedAppend(): void {
    const interrupted = this.interruptedAppend;
    if (interrupted === null) return;
    try {
      const handle = openSync(interrupted.file, constants.O_WRONLY);
      try {
        ftruncateSync(handle, interrupted.initialSize);
      } finally {
        closeSync(handle);
      }
    } catch {
      // 段文件可能已被清理或清除。
    }
    this.segmentStats.delete(basename(interrupted.file));
    this.interruptedAppend = null;
  }

  private append(records: RuntimeLog[]): void {
    if (records.length === 0) return;
    mkdirSync(this.dir, { recursive: true });
    const mine = this.files().filter((name) => name.startsWith(`${this.launchId}-`));
    const last = mine.length > 0 ? join(this.dir, mine[mine.length - 1]!) : null;
    const rolling = last === null || sizeOf(last) >= MEBIBYTE / 4;
    const next = rolling
      ? join(this.dir, `${this.launchId}-${records[0]!.id.toString().padStart(12, '0')}.jsonl`)
      : (last as string);
    const initialSize = sizeOf(next);
    const existed = existsSync(next);
    const hadFreshStats = !existed || this.hasFreshStatsLocked(next, initialSize);
    const prevCount = existed && hadFreshStats ? this.countForLocked(next) : 0;
    const previousModification = modifiedOf(next);
    const lines = records.map((record) => JSON.stringify(record));
    try {
      appendJsonLines(next, lines);
    } catch (error) {
      // 重试同一批或滚动到新文件之前，先把这一段恢复到追加前的大小。
      this.interruptedAppend = { file: next, initialSize };
      throw error;
    }
    const latest = Math.max(previousModification, this.clockStart);
    if (modifiedOf(next) < latest) {
      const seconds = latest / 1000;
      utimesSync(next, seconds, seconds);
    }
    const newCount = hadFreshStats
      ? prevCount + new Set(records.map((record) => record.id)).size
      : this.countLines(next);
    this.segmentStats.set(basename(next), {
      bytes: sizeOf(next),
      modified: modifiedOf(next),
      count: newCount,
    });
    if (rolling && last !== null) this.saveStatsLocked();
  }

  private pruneLocked(): void {
    const settings = this.config();
    const cutoff = Date.now() - settings.logDays * 86_400_000;
    const budget = settings.logLimitMB * MEBIBYTE;
    let remaining = budget;
    let bytes = 0;
    let count = 0;
    let statsDirty = false;
    const allFiles = this.files();
    const present = new Set(allFiles);
    for (const name of [...this.segmentStats.keys()]) {
      if (!present.has(name)) {
        this.segmentStats.delete(name);
        statsDirty = true;
      }
    }
    // 当前启动的段优先保留，其次才是历史段。
    const current: string[] = [];
    const archives: string[] = [];
    for (const name of [...allFiles].reverse()) {
      if (name.startsWith(`${this.launchId}-`)) current.push(name);
      else archives.push(name);
    }
    for (const name of [...current, ...archives]) {
      const segment = join(this.dir, name);
      const size = sizeOf(segment);
      const recent = size > 0 && modifiedOf(segment) >= cutoff;
      if (recent && size <= remaining) {
        remaining -= size;
        bytes += size;
        const hadCached = this.hasFreshStatsLocked(segment, size);
        count += this.countForLocked(segment);
        if (!hadCached) statsDirty = true;
      } else {
        if (recent && size <= budget) remaining = 0;
        if (!tryDelete(segment) && existsSync(segment)) {
          const retained = sizeOf(segment);
          remaining = Math.max(remaining - retained, 0);
          bytes += retained;
          count += this.countForLocked(segment);
        } else if (this.segmentStats.delete(name)) {
          statsDirty = true;
        }
      }
    }
    if (statsDirty) this.saveStatsLocked();
    this.storage = bytes;
    this.storedCount = count;
  }

  private hasFreshStatsLocked(segment: string, size: number): boolean {
    const cached = this.segmentStats.get(basename(segment));
    if (cached === undefined) return false;
    return cached.bytes === size && cached.modified === modifiedOf(segment);
  }

  private countForLocked(segment: string): number {
    const size = sizeOf(segment);
    const modified = modifiedOf(segment);
    const name = basename(segment);
    const cached = this.segmentStats.get(name);
    if (cached !== undefined && cached.bytes === size && cached.modified === modified) return cached.count;
    const counted = this.countLines(segment);
    this.segmentStats.set(name, { bytes: size, modified, count: counted });
    return counted;
  }

  private loadStatsLocked(): void {
    const index = join(this.dir, STATS_FILE);
    let lines: string[];
    try {
      if (!statSync(index).isFile()) return;
      lines = readLines(index);
    } catch {
      return;
    }
    for (const line of lines) {
      const cols = line.split('\t');
      if (cols.length !== 3) continue;
      const bytes = parseLong(cols[1]!);
      const separator = cols[2]!.indexOf(':');
      if (bytes === null || separator < 0) continue;
      const modified = parseLong(cols[2]!.slice(0, separator));
      const count = parseLong(cols[2]!.slice(separator + 1));
      if (modified === null || count === null) continue;
      this.segmentStats.set(cols[0]!, { bytes, modified, count });
    }
  }

  private saveStatsLocked(): void {
    const index = join(this.dir, STATS_FILE);
    if (this.segmentStats.size === 0) {
      tryDelete(index);
      return;
    }
    try {
      mkdirSync(this.dir, { recursive: true });
      const temp = join(this.dir, `${STATS_FILE}.tmp`);
      try {
        let out = '';
        for (const [name, stats] of this.segmentStats) out += `${name}\t${stats.bytes}\t${stats.modified}:${stats.count}\n`;
        writeFileSync(temp, out, 'utf8');
        renameSync(temp, index);
      } finally {
        tryDelete(temp);
      }
    } catch {
      // 统计索引写失败时下次按文件重新计数。
    }
  }

  private countLines(file: string): number {
    const ids = new Set<number>();
    try {
      for (const line of readLines(file)) {
        if (line.trim().length === 0) continue;
        const entry = decodeLog(line);
        if (entry === null) continue;
        ids.add(entry.id);
      }
    } catch {
      return 0;
    }
    return ids.size;
  }
}
