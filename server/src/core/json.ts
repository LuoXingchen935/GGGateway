import { createHash } from 'node:crypto';

/** 与 Kotlin 侧 JsonElement 对齐的 JSON 值模型：null 表示 JsonNull。 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type Json = JsonValue | undefined;

export const MAX_JSON_NESTING_DEPTH = 256;

export class ArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArgumentError';
  }
}

export function isObject(value: Json): value is { [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isArray(value: Json): value is JsonValue[] {
  return Array.isArray(value);
}

export function isPrimitive(value: Json): value is null | boolean | number | string {
  return value === null || value === undefined || typeof value !== 'object';
}

function primitiveContent(value: Json): string | null {
  if (value === null || value === undefined || typeof value === 'object') return null;
  return typeof value === 'string' ? value : String(value);
}

export function text(value: Json): string | null {
  return typeof value === 'string' ? value : null;
}

const INT_PATTERN = /^[+-]?\d+$/;

export function integer(value: Json): number | null {
  const content = primitiveContent(value);
  if (content === null || !INT_PATTERN.test(content)) return null;
  const parsed = Number.parseInt(content, 10);
  if (!Number.isSafeInteger(parsed) || parsed < -2147483648 || parsed > 2147483647) return null;
  return parsed;
}

export function long(value: Json): number | null {
  const content = primitiveContent(value);
  if (content === null || !INT_PATTERN.test(content)) return null;
  const parsed = Number.parseInt(content, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function number(value: Json): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const content = primitiveContent(value);
  if (content === null || content.trim().length === 0) return null;
  const parsed = Number(content);
  return Number.isFinite(parsed) ? parsed : null;
}

export function boolean(value: Json): boolean | null {
  const content = primitiveContent(value);
  if (content === 'true') return true;
  if (content === 'false') return false;
  return null;
}

const STRICT_NUMBER_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** 要求内容本身是严格 JSON 数字且为整数（1.0 也视为整数）。 */
export function wholeInt(value: Json): number | null {
  const content = primitiveContent(value);
  if (content === null) return null;
  const trimmed = content.trim();
  if (trimmed.length === 0 || !STRICT_NUMBER_PATTERN.test(trimmed)) return null;
  if (INT_PATTERN.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(parsed) && parsed >= -2147483648 && parsed <= 2147483647) return parsed;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed % 1 !== 0 || parsed < -2147483648 || parsed > 2147483647) return null;
  return parsed;
}

/** JSON.parse 产出的数值本身就是合法 JSON 数字；字符串与布尔值不算。 */
export function isValidStrictJsonNumber(value: Json): boolean {
  return typeof value === 'number' && Number.isFinite(value);
}

export function fields(value: Json): { [key: string]: JsonValue } {
  return isObject(value) ? value : {};
}

export function items(value: Json): JsonValue[] {
  return Array.isArray(value) ? value : [];
}

export function present(value: Json): JsonValue | undefined {
  return value === null || value === undefined ? undefined : value;
}

export function get(value: Json, key: string): JsonValue | undefined {
  return isObject(value) ? value[key] : undefined;
}

export function at(value: Json, index: number): JsonValue | undefined {
  return Array.isArray(value) ? value[index] : undefined;
}

export function value(source: string | number | boolean | null | undefined): JsonValue | undefined {
  return source === null || source === undefined ? undefined : source;
}

/** 丢弃缺省字段（undefined），保留显式 JsonNull（JS null）。 */
export function objectOf(entries: Array<[string, Json]>): { [key: string]: JsonValue } {
  const result: { [key: string]: JsonValue } = {};
  for (const [key, field] of entries) {
    if (field !== undefined) result[key] = field;
  }
  return result;
}

/** JSPB 稀疏数组：填充到最后一个非空槽位。 */
export function wire(...slots: Array<[number, Json]>): JsonValue[] {
  let last = -1;
  for (const [index, field] of slots) {
    if (present(field) !== undefined && index > last) last = index;
  }
  const result: JsonValue[] = new Array<JsonValue>(Math.max(last + 1, 0)).fill(null);
  for (const [index, field] of slots) {
    if (index <= last && field !== null && field !== undefined) result[index] = field;
  }
  return result;
}

export function wireList(...values: Json[]): JsonValue[] {
  return values.map((entry) => (entry === null || entry === undefined ? null : entry));
}

export function setSlot(list: JsonValue[], slot: number, entry: JsonValue): void {
  while (list.length <= slot) list.push(null);
  list[slot] = entry;
}

export function exceedsJsonNestingDepth(source: string | Uint8Array, maxDepth: number = MAX_JSON_NESTING_DEPTH): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  const length = source.length;
  for (let i = 0; i < length; i++) {
    const code = typeof source === 'string' ? source.charCodeAt(i) : (source[i] as number) & 0xff;
    if (inString) {
      if (escaped) escaped = false;
      else if (code === 0x5c) escaped = true;
      else if (code === 0x22) inString = false;
      continue;
    }
    if (code === 0x22) inString = true;
    else if (code === 0x7b || code === 0x5b) {
      depth++;
      if (depth > maxDepth) return true;
    } else if (code === 0x7d || code === 0x5d) {
      if (depth > 0) depth--;
    }
  }
  return false;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function sanitizeLoneSurrogates(source: string): string {
  let out: string | null = null;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 < source.length && isLowSurrogate(source.charCodeAt(i + 1))) {
        if (out !== null) out += source[i]! + source[i + 1]!;
        i += 1;
        continue;
      }
      out = (out ?? source.slice(0, i)) + '\uFFFD';
    } else if (isLowSurrogate(code)) {
      out = (out ?? source.slice(0, i)) + '\uFFFD';
    } else if (out !== null) {
      out += source[i]!;
    }
  }
  return out ?? source;
}

/** 迭代实现（显式栈），避免深层嵌套时爆栈；键与字符串值中的孤立代理项都替换为 U+FFFD。 */
export function sanitizeJsonLoneSurrogates<T extends JsonValue>(element: T): T {
  if (typeof element === 'string') return sanitizeLoneSurrogates(element) as T;
  if (!Array.isArray(element) && !isObject(element)) return element;

  const root: JsonValue = Array.isArray(element) ? [] : {};
  const stack: Array<[JsonValue, JsonValue]> = [[element, root]];
  while (stack.length > 0) {
    const [source, target] = stack.pop()!;
    if (Array.isArray(source)) {
      const out = target as JsonValue[];
      for (const child of source) {
        if (typeof child === 'string') {
          out.push(sanitizeLoneSurrogates(child));
        } else if (Array.isArray(child)) {
          const next: JsonValue[] = [];
          out.push(next);
          stack.push([child, next]);
        } else if (isObject(child)) {
          const next: { [key: string]: JsonValue } = {};
          out.push(next);
          stack.push([child, next]);
        } else {
          out.push(child);
        }
      }
      continue;
    }
    const out = target as { [key: string]: JsonValue };
    for (const [key, child] of Object.entries(source as { [key: string]: JsonValue })) {
      const sanitizedKey = sanitizeLoneSurrogates(key);
      if (typeof child === 'string') {
        out[sanitizedKey] = sanitizeLoneSurrogates(child);
      } else if (Array.isArray(child)) {
        const next: JsonValue[] = [];
        out[sanitizedKey] = next;
        stack.push([child, next]);
      } else if (isObject(child)) {
        const next: { [key: string]: JsonValue } = {};
        out[sanitizedKey] = next;
        stack.push([child, next]);
      } else {
        out[sanitizedKey] = child;
      }
    }
  }
  return root as T;
}

function stripXssiPrefix(body: string): string {
  const trimmed = body.trim();
  return trimmed.startsWith(")]}'") ? trimmed.slice(4).trim() : trimmed;
}

export function parseJson(body: string): JsonValue {
  const cleaned = stripXssiPrefix(body).trimStart();
  if (exceedsJsonNestingDepth(cleaned)) throw new ArgumentError('JSON nesting depth exceeds limit');
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(cleaned) as JsonValue;
  } catch {
    throw new ArgumentError('Invalid JSON');
  }
  return sanitizeJsonLoneSurrogates(parsed);
}

function isValidStrictJson(root: JsonValue): boolean {
  const stack: JsonValue[] = [root];
  while (stack.length > 0) {
    const element = stack.pop() as JsonValue;
    if (element === null) continue;
    if (typeof element === 'number') {
      if (!isValidStrictJsonNumber(element)) return false;
    } else if (Array.isArray(element)) {
      for (const item of element) stack.push(item);
    } else if (typeof element === 'object') {
      for (const field of Object.values(element)) stack.push(field);
    }
  }
  return true;
}

export function parseStrictJsonOrNull(body: string): JsonValue | null {
  const trimmed = body.trim();
  if (trimmed.length === 0 || exceedsJsonNestingDepth(trimmed)) return null;
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(trimmed) as JsonValue;
  } catch {
    return null;
  }
  return isValidStrictJson(parsed) ? sanitizeJsonLoneSurrogates(parsed) : null;
}

export function takeUtf16Safe(source: string, limit: number): string {
  if (source.length <= limit) return source;
  let end = limit;
  if (limit > 0 && isHighSurrogate(source.charCodeAt(limit - 1)) && isLowSurrogate(source.charCodeAt(limit))) end = limit - 1;
  return source.slice(0, Math.max(end, 0));
}

export function shaHex(algorithm: string, source: string): string {
  return createHash(algorithm).update(source, 'utf8').digest('hex');
}

/** 饱和加法（对应 Kotlin 的 Usage.count）：超出安全整数范围时钳制。 */
export function saturatingAdd(a: number, b: number): number {
  const sum = a + b;
  if (sum >= Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER;
  if (sum <= Number.MIN_SAFE_INTEGER) return Number.MIN_SAFE_INTEGER;
  return sum;
}

/** Kotlin 的 codePointCount：按码点计数。 */
export function codePointCount(source: string): number {
  let count = 0;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (isHighSurrogate(code) && i + 1 < source.length && isLowSurrogate(source.charCodeAt(i + 1))) i++;
    count++;
  }
  return count;
}
