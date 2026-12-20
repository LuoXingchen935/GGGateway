import { at, get, isArray, isObject, items, text, type Json, type JsonValue } from '../core/json.js';

type JsonObject = { [key: string]: JsonValue };

const SCHEMA_FIELDS = new Set([
  'type',
  'format',
  'description',
  'nullable',
  'enum',
  'items',
  'properties',
  'required',
  'minProperties',
  'maxProperties',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'pattern',
  'example',
  'anyOf',
  'oneOf',
  'allOf',
  'propertyOrdering',
]);

function fromMap(map: Map<string, JsonValue>): JsonObject {
  const result: JsonObject = {};
  for (const [key, field] of map) result[key] = field;
  return result;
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

function distinctElements(list: JsonValue[]): JsonValue[] {
  const seen = new Set<string>();
  const result: JsonValue[] = [];
  for (const item of list) {
    const key = canonicalKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

/** 对应 Kotlin 的 String.toIntOrNull：超出 Int 范围视为无法解析。 */
function toIntOrNull(raw: string): number | null {
  if (!/^[+-]?\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= -2147483648 && parsed <= 2147483647 ? parsed : null;
}

function filterRequired(schema: JsonObject): JsonObject {
  const result = new Map<string, JsonValue>(Object.entries(schema));
  const rawProperties = schema['properties'];
  const properties = isObject(rawProperties) ? rawProperties : null;
  if (properties !== null) {
    const mapped = new Map<string, JsonValue>();
    for (const [name, property] of Object.entries(properties)) {
      mapped.set(name, filterRequired(property as JsonObject));
    }
    result.set('properties', fromMap(mapped));
  }
  const required = distinctElements(
    items(schema['required']).filter((item) => {
      const name = text(item);
      return name !== null && properties !== null && Object.prototype.hasOwnProperty.call(properties, name);
    }),
  );
  if (required.length === 0) result.delete('required');
  else result.set('required', required);
  const rawItems = schema['items'];
  if (isObject(rawItems)) result.set('items', filterRequired(rawItems));
  const rawAnyOf = schema['anyOf'];
  if (isArray(rawAnyOf)) result.set('anyOf', rawAnyOf.map((branch) => filterRequired(branch as JsonObject)));
  return fromMap(result);
}

class Resolver {
  private remaining = 4096;

  constructor(private readonly root: JsonObject) {}

  clean(node: JsonObject, depth: number, references: Set<string>): JsonObject {
    if (depth >= 24 || this.remaining-- <= 0) return {};
    const ref = text(node['$ref']);
    const refTarget = ref !== null && ref.startsWith('#/') && !references.has(ref) ? this.resolve(ref) : null;
    const branchRefs = refTarget !== null ? new Set<string>([...references, ref as string]) : references;
    const result = new Map<string, JsonValue>();
    for (const [key, field] of Object.entries(node)) {
      if (SCHEMA_FIELDS.has(key)) result.set(key, field);
    }

    const rawProperties = result.get('properties');
    result.delete('properties');
    if (isObject(rawProperties)) {
      const cleaned = new Map<string, JsonValue>();
      for (const [name, property] of Object.entries(rawProperties)) {
        if (this.remaining <= 0) break;
        if (isObject(property)) cleaned.set(name, this.clean(property, depth + 1, references));
      }
      result.set('properties', fromMap(cleaned));
    }

    const nodeItems = node['items'];
    if (isObject(nodeItems)) result.set('items', this.clean(nodeItems, depth + 1, references));
    else result.delete('items');

    const anyOf = result.get('anyOf');
    result.delete('anyOf');
    const oneOf = result.get('oneOf');
    result.delete('oneOf');
    const union = items(oneOf !== undefined && oneOf !== null ? oneOf : anyOf);
    const branches: JsonObject[] = [];
    for (const option of union) {
      if (this.remaining <= 0) break;
      if (isObject(option)) branches.push(this.clean(option, depth + 1, references));
    }

    const types: string[] = [];
    for (const entry of items(result.get('type'))) {
      const name = text(entry);
      if (name !== null) types.push(name.toUpperCase());
    }
    if (types.length > 0) {
      const concrete: string[] = [];
      for (const name of types) {
        if (name !== 'NULL' && !concrete.includes(name)) concrete.push(name);
      }
      if (types.includes('NULL') && concrete.length > 0) result.set('nullable', true);
      if (concrete.length === 0) {
        result.set('type', 'NULL');
      } else if (concrete.length === 1) {
        result.set('type', concrete[0] as string);
      } else {
        result.delete('type');
        result.set(
          'anyOf',
          concrete.map((name) => ({ type: name })),
        );
      }
    } else {
      const single = text(result.get('type'));
      if (single !== null) result.set('type', single.toUpperCase());
    }

    if (branches.length > 0) {
      const concrete = branches.filter((branch) => text(branch['type']) !== 'NULL');
      if (concrete.length < branches.length && concrete.length > 0) result.set('nullable', true);
      if (concrete.length === 0) {
        if (!result.has('type')) result.set('type', 'NULL');
      } else if (concrete.length === 1) {
        this.merge(result, concrete[0] as JsonObject);
      } else {
        result.set('anyOf', concrete);
      }
    }

    // result.values.removeAll { it == JsonNull }
    for (const [key, field] of [...result]) {
      if (field === null) result.delete(key);
    }

    if (refTarget !== null && this.remaining > 0) this.merge(result, this.clean(refTarget, depth + 1, branchRefs));
    const allOf = result.get('allOf');
    result.delete('allOf');
    for (const option of items(allOf)) {
      if (this.remaining <= 0) break;
      if (isObject(option)) this.merge(result, this.clean(option, depth + 1, references));
    }
    return fromMap(result);
  }

  private resolve(pointer: string): JsonObject | null {
    let parent: Json = this.root;
    for (const component of pointer.slice(2).split('/')) {
      const key = component.split('~1').join('/').split('~0').join('~');
      if (isArray(parent)) {
        const index = toIntOrNull(key);
        parent = index === null ? undefined : at(parent, index);
      } else {
        parent = get(parent, key);
      }
    }
    return isObject(parent) ? parent : null;
  }

  private merge(target: Map<string, JsonValue>, branch: JsonObject): void {
    for (const [key, field] of Object.entries(branch)) {
      if (key === 'properties') {
        const properties = new Map<string, JsonValue>(Object.entries(fieldsOf(target.get(key))));
        for (const [name, property] of Object.entries(fieldsOf(field))) {
          const current = properties.get(name);
          if (!isObject(current)) {
            properties.set(name, property);
          } else {
            const merged = new Map<string, JsonValue>(Object.entries(current));
            this.merge(merged, property as JsonObject);
            properties.set(name, fromMap(merged));
          }
        }
        target.set(key, fromMap(properties));
      } else if (key === 'items') {
        const current = target.get(key);
        if (!isObject(current)) {
          target.set(key, field);
        } else {
          const merged = new Map<string, JsonValue>(Object.entries(current));
          this.merge(merged, field as JsonObject);
          target.set(key, fromMap(merged));
        }
      } else if (key === 'required') {
        target.set(key, distinctElements([...items(target.get(key)), ...items(field)]));
      } else if (!target.has(key)) {
        target.set(key, field);
      }
    }
  }
}

function fieldsOf(value: Json): JsonObject {
  return isObject(value) ? value : {};
}

export function cleanSchema(root: { [key: string]: JsonValue }): { [key: string]: JsonValue } {
  return filterRequired(new Resolver(root).clean(root, 0, new Set<string>()));
}
