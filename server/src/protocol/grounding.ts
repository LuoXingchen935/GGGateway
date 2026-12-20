import { at, boolean, codePointCount, get, integer, isObject, items, number, objectOf, text, value, type Json, type JsonValue } from '../core/json.js';

type JsonObject = { [key: string]: JsonValue };

interface Reference {
  slot: number;
  confidence: number | null;
}

interface Support {
  segment: JsonObject | null;
  references: Reference[];
}

/** 结构化相等（对应 Kotlin JsonElement 的 equals）：键顺序无关。 */
function canonicalKey(value: Json): string {
  if (value === undefined) return '\u0000undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalKey(item)).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalKey(value[key])}`)
    .join(',')}}`;
}

const NULL_KEY = '\u0000null';

function segmentKey(segment: JsonObject | null): string {
  return segment === null ? NULL_KEY : canonicalKey(segment);
}

function referenceKey(reference: Reference): string {
  return `${reference.slot}:${reference.confidence === null ? 'null' : String(reference.confidence)}`;
}

function supportKey(support: Support): string {
  return `${segmentKey(support.segment)}\u0001${support.references.map((reference) => referenceKey(reference)).join(',')}`;
}

function distinctReferences(references: Reference[]): Reference[] {
  const seen = new Set<string>();
  const result: Reference[] = [];
  for (const reference of references) {
    const key = referenceKey(reference);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(reference);
  }
  return result;
}

function distinctObjects(list: JsonObject[]): JsonObject[] {
  const seen = new Set<string>();
  const result: JsonObject[] = [];
  for (const item of list) {
    const key = canonicalKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function isNotBlank(raw: string | null): string | null {
  return raw !== null && raw.trim().length > 0 ? raw : null;
}

export class Grounding {
  private readonly slots: Array<number | null> = [];
  private readonly sources: JsonObject[] = [];
  private readonly queries: string[] = [];
  private readonly querySet = new Set<string>();
  private readonly supports: Support[] = [];
  private readonly supportKeys = new Set<string>();
  private readonly emitted = new Map<string, Set<number>>();
  private entryPoint: JsonObject | null = null;

  get sourceCount(): number {
    return this.sources.length;
  }

  add(wire: JsonValue[]): { [key: string]: JsonValue } | null {
    const startingSource = this.sources.length;
    const startingQuery = this.queries.length;
    const entryHead = at(wire, 0);
    const rawEntry = objectOf([
      ['renderedContent', value(isNotBlank(text(at(entryHead, 0))))],
      ['sdkBlob', value(isNotBlank(text(at(entryHead, 1))))],
    ]);
    const entry = Object.keys(rawEntry).length > 0 ? rawEntry : null;
    const newEntry = entry !== null && canonicalKey(entry) !== segmentKey(this.entryPoint) ? entry : null;
    if (entry !== null) this.entryPoint = entry;

    for (const raw of items(at(wire, 1)).slice(0, 4096 - this.slots.length)) {
      const head = at(raw, 0);
      const uri = isNotBlank(text(at(head, 0)));
      if (uri === null) {
        this.slots.push(null);
        continue;
      }
      const source = objectOf([['web', objectOf([['uri', value(uri)], ['title', value(text(at(head, 1)))]])]]);
      const key = canonicalKey(source);
      const previous = this.sources.findIndex((candidate) => canonicalKey(candidate) === key);
      if (previous >= 0) {
        this.slots.push(previous);
      } else {
        this.slots.push(this.sources.length);
        this.sources.push(source);
      }
    }

    for (const raw of items(at(wire, 2)).slice(0, 4096 - this.supports.length)) {
      const head = at(raw, 0);
      const rawSegment = objectOf([
        ['partIndex', value(integer(at(head, 0)))],
        ['startIndex', value(integer(at(head, 1)))],
        ['endIndex', value(integer(at(head, 2)))],
        ['text', value(text(at(head, 3)))],
      ]);
      const segment = Object.keys(rawSegment).length > 0 ? rawSegment : null;
      const references: Reference[] = [];
      const entries = items(at(raw, 1));
      for (let index = 0; index < entries.length; index++) {
        const slot = integer(entries[index]);
        if (slot === null || slot < 0 || slot >= 4096) continue;
        references.push({ slot, confidence: number(at(at(raw, 2), index)) });
      }
      const distinct = distinctReferences(references);
      if (distinct.length === 0) continue;
      const support: Support = { segment, references: distinct };
      const key = supportKey(support);
      if (this.supportKeys.has(key)) continue;
      this.supportKeys.add(key);
      this.supports.push(support);
    }

    for (const query of items(at(wire, 4))) {
      if (this.queries.length >= 1024) break;
      const name = isNotBlank(text(query));
      if (name === null || this.querySet.has(name)) continue;
      this.querySet.add(name);
      this.queries.push(name);
    }

    const ready: JsonObject[] = [];
    for (const resolved of this.resolvedSupports()) {
      let sent = this.emitted.get(resolved.key);
      if (sent === undefined) {
        sent = new Set<number>();
        this.emitted.set(resolved.key, sent);
      }
      const pending = new Map<number, number | null>();
      for (const [index, confidence] of resolved.references) {
        if (sent.has(index)) continue;
        sent.add(index);
        pending.set(index, confidence);
      }
      const json = supportJson(resolved.segment, pending);
      if (json !== null) ready.push(json);
    }
    return payload(newEntry, this.sources.slice(startingSource), ready, this.queries.slice(startingQuery));
  }

  json(): { [key: string]: JsonValue } | null {
    const supports: JsonObject[] = [];
    for (const resolved of this.resolvedSupports()) {
      const json = supportJson(resolved.segment, resolved.references);
      if (json !== null) supports.push(json);
    }
    return payload(this.entryPoint, this.sources, supports, this.queries.slice());
  }

  private resolvedSupports(): Array<{ key: string; segment: JsonObject | null; references: Map<number, number | null> }> {
    const bySegment = new Map<string, { segment: JsonObject | null; references: Map<number, number | null> }>();
    for (const support of this.supports) {
      const key = segmentKey(support.segment);
      let bucket = bySegment.get(key);
      if (bucket === undefined) {
        bucket = { segment: support.segment, references: new Map<number, number | null>() };
        bySegment.set(key, bucket);
      }
      for (const reference of support.references) {
        const index = reference.slot >= 0 && reference.slot < this.slots.length ? this.slots[reference.slot] : null;
        if (index === null || index === undefined) continue;
        const existing = bucket.references.get(index);
        if (existing === undefined || existing === null) bucket.references.set(index, reference.confidence);
      }
    }
    return [...bySegment].map(([key, bucket]) => ({ key, segment: bucket.segment, references: bucket.references }));
  }
}

function supportJson(segment: JsonObject | null, references: Map<number, number | null>): JsonObject | null {
  if (references.size === 0) return null;
  const indices = [...references.keys()];
  const scores = [...references.values()].filter((confidence): confidence is number => confidence !== null);
  return objectOf([
    ['segment', segment ?? undefined],
    ['groundingChunkIndices', indices],
    ['confidenceScores', scores.length === references.size ? scores : undefined],
  ]);
}

function payload(
  entry: JsonObject | null,
  sources: JsonObject[],
  supports: JsonObject[],
  queries: string[],
): JsonObject | null {
  const result = objectOf([
    ['searchEntryPoint', entry ?? undefined],
    ['groundingChunks', sources.length > 0 ? sources : undefined],
    ['groundingSupports', supports.length > 0 ? supports : undefined],
    ['webSearchQueries', queries.length > 0 ? queries : undefined],
  ]);
  return Object.keys(result).length > 0 ? result : null;
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function annotations(grounding: Json, parts: Array<{ [key: string]: JsonValue }>): Array<{ [key: string]: JsonValue }> {
  const sources = items(get(grounding, 'groundingChunks'));
  const supports = items(get(grounding, 'groundingSupports'));
  let offset = 0;
  const visible = parts.map((part) => {
    const raw = text(get(part, 'text'));
    if (raw === null || boolean(get(part, 'thought')) === true) return null;
    const entry = { text: raw, offset };
    offset += codePointCount(raw);
    return entry;
  });

  const results: JsonObject[] = [];
  for (const support of supports) {
    const segment = get(support, 'segment');
    const partIndex = integer(get(segment, 'partIndex')) ?? 0;
    const visibleEntry = partIndex >= 0 && partIndex < visible.length ? visible[partIndex] : null;
    if (visibleEntry === null || visibleEntry === undefined) continue;
    const bytes = Buffer.from(visibleEntry.text, 'utf8');
    const start = integer(get(segment, 'startIndex')) ?? 0;
    const end = integer(get(segment, 'endIndex'));
    if (end === null) continue;
    if (start < 0 || start >= end || end > bytes.length) continue;
    // 严格 UTF-8 边界校验：截断在多字节字符中间时视为无效。
    try {
      STRICT_UTF8.decode(bytes.subarray(0, start));
      STRICT_UTF8.decode(bytes.subarray(start, end));
    } catch {
      continue;
    }
    const prefix = bytes.subarray(0, start).toString('utf8');
    const cited = bytes.subarray(start, end).toString('utf8');
    const segmentText = text(get(segment, 'text'));
    if (segmentText !== null && segmentText.length > 0 && segmentText !== cited) continue;
    const lower = visibleEntry.offset + codePointCount(prefix);
    const upper = lower + codePointCount(cited);
    for (const idx of items(get(support, 'groundingChunkIndices'))) {
      const index = integer(idx) ?? -1;
      const source = index >= 0 && index < sources.length ? sources[index] : undefined;
      const web = get(source, 'web');
      const uri = text(get(web, 'uri'));
      if (uri === null) continue;
      results.push(
        objectOf([
          ['type', value('url_citation')],
          [
            'url_citation',
            objectOf([
              ['url', value(uri)],
              ['title', value(text(get(web, 'title')) ?? '')],
              ['start_index', value(lower)],
              ['end_index', value(upper)],
            ]),
          ],
        ]),
      );
    }
  }
  return distinctObjects(results);
}
