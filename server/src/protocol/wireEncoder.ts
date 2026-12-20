import { GatewayFailure } from '../core/errors.js';
import {
  at,
  boolean,
  fields,
  get,
  isArray,
  isObject,
  isValidStrictJsonNumber,
  items,
  long,
  number as numberOf,
  present,
  shaHex,
  takeUtf16Safe,
  text,
  value,
  wholeInt,
  wire,
  wireList,
  type Json,
  type JsonValue,
} from '../core/json.js';
import { cleanSchema } from './toolSchema.js';

type JsonObject = { [key: string]: JsonValue };

const RequestSlot = {
  MODEL: 0,
  CONTENTS: 1,
  SAFETY: 2,
  CONFIG: 3,
  PROOF: 4,
  SYSTEM: 5,
  TOOLS: 6,
  REQUEST_FLAG: 10,
  CHECKPOINT: 16,
} as const;

const ConfigSlot = {
  STOP: 1,
  MAX_TOKENS: 3,
  TEMPERATURE: 4,
  TOP_P: 5,
  TOP_K: 6,
  RESPONSE_MIME_TYPE: 7,
  RESPONSE_SCHEMA: 8,
  PRESENCE_PENALTY: 9,
  FREQUENCY_PENALTY: 10,
  IMAGE_OUTPUT: 14,
  THINKING: 16,
  MEDIA_RESOLUTION: 17,
  CONTINUE_OUTPUT: 45,
} as const;

const PartSlot = {
  TEXT: 1,
  INLINE_DATA: 2,
  FILE_DATA: 5,
  EXECUTABLE_CODE: 8,
  CODE_RESULT: 9,
  FUNCTION_CALL: 10,
  FUNCTION_RESPONSE: 11,
  THOUGHT: 12,
  THOUGHT_SIGNATURE: 14,
} as const;

const SchemaSlot = {
  TYPE: 0,
  FORMAT: 1,
  DESCRIPTION: 2,
  NULLABLE: 3,
  ENUM_VALUES: 4,
  ITEMS: 5,
  PROPERTIES: 6,
  REQUIRED: 7,
  MIN_PROPERTIES: 8,
  MAX_PROPERTIES: 9,
  MINIMUM: 10,
  MAXIMUM: 11,
  MIN_LENGTH: 12,
  MAX_LENGTH: 13,
  PATTERN: 14,
  EXAMPLE: 15,
  ANY_OF: 17,
  MAX_ITEMS: 20,
  MIN_ITEMS: 21,
  PROPERTY_ORDERING: 22,
} as const;

export const WIRE_SLOT = {
  CONFIG: RequestSlot.CONFIG,
  PROOF: RequestSlot.PROOF,
  REQUEST_FLAG: RequestSlot.REQUEST_FLAG,
  CHECKPOINT: RequestSlot.CHECKPOINT,
  MAX_TOKENS: ConfigSlot.MAX_TOKENS,
  CONTINUE_OUTPUT: ConfigSlot.CONTINUE_OUTPUT,
} as const;

function nonEmpty(raw: string | null): string | null {
  return raw !== null && raw.length > 0 ? raw : null;
}

/** 只接受原始数值（字符串不算）：对应 Kotlin 的 `(node as? JsonPrimitive)?.takeIf(::isValidStrictJsonNumber)`。 */
function number(node: Json): JsonValue | undefined {
  return typeof node === 'number' && isValidStrictJsonNumber(node) ? node : undefined;
}

/** 对应 Kotlin JsonElement.toString()，用于 enum 的兜底字符串化。 */
function jsonToString(node: JsonValue): string {
  if (typeof node === 'string') return node;
  if (node === null) return 'null';
  if (typeof node === 'boolean') return node ? 'true' : 'false';
  if (typeof node === 'number') return String(node);
  return JSON.stringify(node);
}

export function encodeWire(body: { [key: string]: JsonValue }, model: string): JsonValue[] {
  const settings: JsonValue[][] = [];
  for (const node of items(get(body, 'safetySettings'))) {
    const entry = safety(node);
    if (entry !== null) settings.push(entry);
  }
  const tools = encodeTools(items(get(body, 'tools')), get(body, 'toolConfig'));
  const contents: JsonValue[] = [];
  for (const node of items(get(body, 'contents'))) {
    const entry = content(node);
    if (entry !== null) contents.push(entry);
  }
  return wire(
    [RequestSlot.MODEL, value(`models/${model}`)],
    [RequestSlot.CONTENTS, contents],
    [RequestSlot.SAFETY, settings.length > 0 ? settings : undefined],
    [RequestSlot.CONFIG, config(get(body, 'generationConfig'))],
    [RequestSlot.SYSTEM, content(get(body, 'systemInstruction'))],
    [RequestSlot.TOOLS, tools.length > 0 ? tools : undefined],
    [RequestSlot.REQUEST_FLAG, value(1)],
  );
}

export function contentDigest(request: JsonValue[]): string {
  const fragments: string[] = [];
  for (const turn of items(at(request, RequestSlot.CONTENTS))) {
    for (const part of items(at(turn, 0))) {
      fragments.push(digestFragment(part));
    }
  }
  return shaHex('SHA-256', fragments.join(' '));
}

function digestFragment(part: Json): string {
  const textPart = text(at(part, PartSlot.TEXT));
  if (textPart !== null) return textPart;
  const inlineData = at(part, PartSlot.INLINE_DATA);
  if (isArray(inlineData)) return text(at(inlineData, 1)) ?? '';
  const fileData = at(part, PartSlot.FILE_DATA);
  if (isArray(fileData)) return text(at(fileData, 0)) ?? '';
  return '';
}

export function promptSample(request: JsonValue[]): string {
  const turns = items(at(request, RequestSlot.CONTENTS));
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    const role = text(at(turn, 1))?.trim().toLowerCase() ?? 'user';
    if (role !== 'user') continue;
    const parts = items(at(turn, 0));
    for (let position = parts.length - 1; position >= 0; position--) {
      const raw = text(at(parts[position], PartSlot.TEXT))?.trim();
      if (raw !== undefined && raw.length > 0) return takeUtf16Safe(raw, 256);
    }
  }
  return '';
}

function content(node: Json): JsonValue[] | null {
  const parts: JsonValue[] = [];
  for (const entry of items(get(node, 'parts'))) {
    const encoded = part(entry);
    if (encoded !== null) parts.push(encoded);
  }
  if (parts.length === 0) return null;
  const role = text(get(node, 'role'))?.trim();
  return wireList(parts, value(role !== undefined && role.length > 0 ? role : 'user'));
}

function part(node: Json): JsonValue[] | null {
  const signature = value(nonEmpty(text(get(node, 'thoughtSignature'))));

  const inlineData = get(node, 'inlineData');
  if (isObject(inlineData)) {
    return wire([PartSlot.INLINE_DATA, inline(inlineData)], [PartSlot.THOUGHT_SIGNATURE, signature]);
  }

  const fileData = get(node, 'fileData');
  if (isObject(fileData)) {
    return wire(
      [PartSlot.FILE_DATA, wireList(value(text(get(fileData, 'mimeType')) ?? ''), value(text(get(fileData, 'fileUri')) ?? ''))],
      [PartSlot.THOUGHT_SIGNATURE, signature],
    );
  }

  const functionCall = get(node, 'functionCall');
  if (isObject(functionCall)) {
    return wire(
      [
        PartSlot.FUNCTION_CALL,
        wire(
          [0, value(text(get(functionCall, 'name')) ?? '')],
          [1, struct(get(functionCall, 'args'))],
          [2, value(nonEmpty(text(get(functionCall, 'id'))))],
        ),
      ],
      [PartSlot.THOUGHT_SIGNATURE, signature],
    );
  }

  const functionResponse = get(node, 'functionResponse');
  if (isObject(functionResponse)) {
    const parts: JsonValue[] = [];
    for (const entry of items(get(functionResponse, 'parts'))) {
      const data = get(entry, 'inlineData');
      if (isObject(data)) parts.push(wireList(inline(data)));
    }
    return wire(
      [
        PartSlot.FUNCTION_RESPONSE,
        wire(
          [0, value(text(get(functionResponse, 'name')) ?? '')],
          [1, struct(get(functionResponse, 'response'))],
          [2, value(nonEmpty(text(get(functionResponse, 'id'))))],
          [7, parts.length > 0 ? parts : undefined],
        ),
      ],
      [PartSlot.THOUGHT_SIGNATURE, signature],
    );
  }

  const executableCode = get(node, 'executableCode');
  if (isObject(executableCode)) {
    const language = text(get(executableCode, 'language'));
    return wire(
      [
        PartSlot.EXECUTABLE_CODE,
        wireList(
          value(language !== null && language.toUpperCase() === 'PYTHON' ? 1 : 0),
          value(text(get(executableCode, 'code')) ?? ''),
        ),
      ],
      [PartSlot.THOUGHT_SIGNATURE, signature],
    );
  }

  const codeExecutionResult = get(node, 'codeExecutionResult');
  if (isObject(codeExecutionResult)) {
    const raw = text(get(codeExecutionResult, 'outcome'))?.toUpperCase();
    const outcome = raw === 'OUTCOME_FAILED' ? 2 : raw === 'OUTCOME_DEADLINE_EXCEEDED' ? 3 : 1;
    return wire(
      [PartSlot.CODE_RESULT, wireList(value(outcome), value(text(get(codeExecutionResult, 'output')) ?? ''))],
      [PartSlot.THOUGHT_SIGNATURE, signature],
    );
  }

  const thought = boolean(get(node, 'thought')) === true;
  const textValue = text(get(node, 'text'));
  if (textValue === null && signature === undefined && !thought) return null;
  return wire(
    [PartSlot.TEXT, value(textValue ?? '')],
    [PartSlot.THOUGHT, value(thought ? 1 : undefined)],
    [PartSlot.THOUGHT_SIGNATURE, signature],
  );
}

function inline(data: JsonObject): JsonValue[] {
  return wireList(
    value(text(get(data, 'mimeType')) ?? text(get(data, 'mime_type')) ?? ''),
    value(text(get(data, 'data')) ?? ''),
  );
}

function struct(data: Json, depth: number = 0): JsonValue[] {
  const entries = fields(data);
  return wireList(
    Object.keys(entries)
      .sort()
      .map((key) => wireList(value(key), scalar(entries[key], depth + 1))),
  );
}

function scalar(node: JsonValue, depth: number = 0): JsonValue[] {
  if (depth >= 64) throw new GatewayFailure(400, 'Tool data is nested too deeply');
  if (node === null) return wireList(value(0));
  if (isObject(node)) return wire([4, struct(node, depth)]);
  if (isArray(node)) return wire([5, wireList(node.map((entry) => scalar(entry, depth + 1)))]);
  if (typeof node === 'string') return wire([2, node]);
  if (typeof node === 'boolean') return wire([3, node]);
  if (isValidStrictJsonNumber(node)) return wire([1, node]);
  return wire([2, String(node)]);
}

const CATEGORIES = ['HARASSMENT', 'HATE_SPEECH', 'SEXUALLY_EXPLICIT', 'DANGEROUS_CONTENT'];
const THRESHOLDS = ['BLOCK_LOW_AND_ABOVE', 'BLOCK_MEDIUM_AND_ABOVE', 'BLOCK_ONLY_HIGH', 'BLOCK_NONE', 'OFF'];

function safety(node: Json): JsonValue[] | null {
  const rawCategory = text(get(node, 'category'));
  const categoryName =
    rawCategory === null ? null : rawCategory.trim().toUpperCase().replace(/^HARM_CATEGORY_/, '');
  const category = categoryName === null ? -1 : CATEGORIES.indexOf(categoryName);
  const rawThreshold = text(get(node, 'threshold'));
  const thresholdName = rawThreshold === null ? null : rawThreshold.trim().toUpperCase();
  const threshold = thresholdName === null ? -1 : THRESHOLDS.indexOf(thresholdName);
  if (category < 0 || threshold < 0) return null;
  return wire([2, value(category + 7)], [3, value(threshold + 1)]);
}

function config(node: Json): JsonValue[] | null {
  const stop = items(get(node, 'stopSequences')).filter((item) => {
    const raw = text(item);
    return raw !== null && raw.length > 0;
  });
  const rawSchema = get(node, 'responseSchema');
  const rawJsonSchema = get(node, 'responseJsonSchema');
  const schemaNode = isObject(rawSchema) ? rawSchema : isObject(rawJsonSchema) ? rawJsonSchema : null;
  const modalities: string[] = [];
  for (const item of items(get(node, 'responseModalities'))) {
    const raw = text(item);
    if (raw !== null) modalities.push(raw.toUpperCase());
  }
  const image = modalities.includes('IMAGE') ? wire([0, value(1)], [1, value(modalities.includes('TEXT') ? 1 : undefined)]) : undefined;
  const encoded = wire(
    [ConfigSlot.STOP, stop.length > 0 ? stop : undefined],
    [ConfigSlot.MAX_TOKENS, number(get(node, 'maxOutputTokens'))],
    [ConfigSlot.TEMPERATURE, number(get(node, 'temperature'))],
    [ConfigSlot.TOP_P, number(get(node, 'topP'))],
    [ConfigSlot.TOP_K, number(get(node, 'topK'))],
    [ConfigSlot.RESPONSE_MIME_TYPE, value(nonEmpty(text(get(node, 'responseMimeType'))))],
    [
      ConfigSlot.RESPONSE_SCHEMA,
      schemaNode !== null && Object.keys(schemaNode).length > 0 ? schema(cleanSchema(schemaNode)) : undefined,
    ],
    [ConfigSlot.PRESENCE_PENALTY, number(get(node, 'presencePenalty'))],
    [ConfigSlot.FREQUENCY_PENALTY, number(get(node, 'frequencyPenalty'))],
    [ConfigSlot.IMAGE_OUTPUT, image],
    [ConfigSlot.THINKING, thinking(present(get(node, 'thinkingConfig')) ?? get(node, 'thinking_config'))],
    [ConfigSlot.MEDIA_RESOLUTION, mediaResolution(get(node, 'mediaResolution'))],
  );
  return encoded.length > 0 ? encoded : null;
}

function mediaResolution(node: Json): Json {
  const numeric = number(node);
  if (numeric !== undefined) return numeric;
  switch (text(node)?.trim().toUpperCase()) {
    case 'MEDIA_RESOLUTION_UNSPECIFIED':
      return value(0);
    case 'MEDIA_RESOLUTION_LOW':
      return value(1);
    case 'MEDIA_RESOLUTION_MEDIUM':
      return value(2);
    case 'MEDIA_RESOLUTION_HIGH':
      return value(3);
    default:
      return undefined;
  }
}

const THINKING_LEVELS = new Map<string, number>([
  ['LOW', 1],
  ['MEDIUM', 2],
  ['HIGH', 3],
  ['MINIMAL', 4],
  ['XHIGH', 6],
]);

function thinking(node: Json): JsonValue[] | null {
  const levelName = text(get(node, 'thinkingLevel'))?.trim().toUpperCase() ?? text(get(node, 'thinking_level'))?.trim().toUpperCase() ?? null;
  const level = levelName === null ? null : (THINKING_LEVELS.get(levelName) ?? null);
  const budget = wholeInt(get(node, 'thinkingBudget')) ?? wholeInt(get(node, 'thinking_budget'));
  const include = boolean(get(node, 'includeThoughts')) ?? boolean(get(node, 'include_thoughts'));
  const mode = include === null ? null : include && (level !== null || budget !== 0) ? 1 : 0;
  const encoded = wire(
    [0, value(mode)],
    [1, value(budget !== null && level === null && budget >= -1 ? budget : undefined)],
    [3, value(level)],
  );
  return encoded.length > 0 ? encoded : null;
}

function encodeTools(tools: JsonValue[], configuration: Json): JsonValue[] {
  const result: JsonValue[] = [];
  const builtin: JsonValue[] = [];
  const functions: JsonValue[][] = [];
  for (const tool of tools) {
    if (present(get(tool, 'codeExecution')) !== undefined) result.push(wire([0, builtin]));
    if (present(get(tool, 'googleSearch')) !== undefined) result.push(wire([3, wire([1, wireList(builtin)])]));
    if (present(get(tool, 'googleMaps')) !== undefined) result.push(wire([10, builtin]));
    if (present(get(tool, 'urlContext')) !== undefined) result.push(wire([7, builtin]));
    const rawDeclarations = get(tool, 'functionDeclarations');
    const rawSnakeDeclarations = get(tool, 'function_declarations');
    const declarations = isArray(rawDeclarations) ? rawDeclarations : isArray(rawSnakeDeclarations) ? rawSnakeDeclarations : null;
    if (declarations !== null) {
      for (const declaration of declarations) {
        const name = text(get(declaration, 'name'))?.trim();
        if (name === undefined || name.length === 0) continue;
        let parameters: JsonObject | null = null;
        for (const key of ['parameters', 'parametersJsonSchema', 'parameters_json_schema']) {
          const candidate = get(declaration, key);
          if (isObject(candidate)) {
            parameters = candidate;
            break;
          }
        }
        functions.push(
          wire(
            [0, value(name)],
            [1, value(nonEmpty(text(get(declaration, 'description'))))],
            [
              2,
              parameters !== null && Object.keys(parameters).length > 0 ? schema(cleanSchema(parameters)) : undefined,
            ],
          ),
        );
      }
    }
  }
  const rawCallConfig = get(configuration, 'functionCallingConfig');
  const callConfig = present(rawCallConfig) !== undefined ? rawCallConfig : get(configuration, 'function_calling_config');
  const rawAllowed = get(callConfig, 'allowedFunctionNames');
  const allowedSource = isArray(rawAllowed) ? rawAllowed : get(callConfig, 'allowed_function_names');
  const allowed = new Set<string>();
  for (const entry of items(allowedSource)) {
    const name = text(entry)?.trim();
    if (name !== undefined) allowed.add(name);
  }
  const filtered =
    allowed.size === 0
      ? functions
      : functions.filter((entry) => {
          const name = text(at(entry, 0));
          return name !== null && allowed.has(name);
        });
  const mode = text(get(callConfig, 'mode'));
  if (!(mode !== null && mode.toUpperCase() === 'NONE') && filtered.length > 0) result.push(wire([1, filtered]));
  return result;
}

const TYPES = ['', 'STRING', 'NUMBER', 'INTEGER', 'BOOLEAN', 'ARRAY', 'OBJECT', 'NULL'];

function schema(node: JsonObject): JsonValue[] {
  const enums = items(get(node, 'enum'));
  const typeText = text(get(node, 'type'));
  let type: number;
  if (typeText !== null) {
    type = Math.max(TYPES.indexOf(typeText.toUpperCase()), 0);
  } else if (isObject(get(node, 'properties'))) {
    type = 6;
  } else if (isObject(get(node, 'items'))) {
    type = 5;
  } else if (enums.length === 0) {
    type = 0;
  } else if (enums.every((entry) => text(entry) === null && boolean(entry) !== null)) {
    type = 4;
  } else if (enums.every((entry) => text(entry) === null && long(entry) !== null)) {
    type = 3;
  } else if (enums.every((entry) => text(entry) === null && numberOf(entry) !== null)) {
    type = 2;
  } else {
    type = 1;
  }

  const properties = fields(get(node, 'properties'));
  const order: string[] = [];
  for (const entry of items(get(node, 'propertyOrdering'))) {
    const name = text(entry);
    if (name === null) continue;
    if (!Object.prototype.hasOwnProperty.call(properties, name)) continue;
    if (!order.includes(name)) order.push(name);
  }
  const names = [...order, ...Object.keys(properties).filter((name) => !order.includes(name)).sort()];
  const encodedProperties: JsonValue[] = [];
  for (const name of names) {
    const property = properties[name];
    if (isObject(property)) encodedProperties.push(wireList(value(name), schema(property)));
  }
  const rawItems = get(node, 'items');
  const itemsValue = isObject(rawItems) ? schema(rawItems) : type === 5 ? wireList(value(0)) : undefined;
  const alternatives: JsonValue[] = [];
  for (const branch of items(get(node, 'anyOf'))) {
    if (isObject(branch)) alternatives.push(schema(branch));
  }
  const example = present(get(node, 'example'));
  return wire(
    [SchemaSlot.TYPE, value(type)],
    [SchemaSlot.FORMAT, value(text(get(node, 'format')))],
    [SchemaSlot.DESCRIPTION, value(text(get(node, 'description')))],
    [SchemaSlot.NULLABLE, value(boolean(get(node, 'nullable')))],
    [SchemaSlot.ENUM_VALUES, enums.length > 0 ? enums.map((entry) => text(entry) ?? jsonToString(entry)) : undefined],
    [SchemaSlot.ITEMS, itemsValue],
    [SchemaSlot.PROPERTIES, encodedProperties.length > 0 ? encodedProperties : undefined],
    [SchemaSlot.REQUIRED, get(node, 'required')],
    [SchemaSlot.MIN_PROPERTIES, number(get(node, 'minProperties'))],
    [SchemaSlot.MAX_PROPERTIES, number(get(node, 'maxProperties'))],
    [SchemaSlot.MINIMUM, number(get(node, 'minimum'))],
    [SchemaSlot.MAXIMUM, number(get(node, 'maximum'))],
    [SchemaSlot.MIN_LENGTH, number(get(node, 'minLength'))],
    [SchemaSlot.MAX_LENGTH, number(get(node, 'maxLength'))],
    [SchemaSlot.PATTERN, value(text(get(node, 'pattern')))],
    [SchemaSlot.EXAMPLE, example !== undefined ? scalar(example) : undefined],
    [SchemaSlot.ANY_OF, alternatives.length > 0 ? alternatives : undefined],
    [SchemaSlot.MAX_ITEMS, number(get(node, 'maxItems'))],
    [SchemaSlot.MIN_ITEMS, number(get(node, 'minItems'))],
    [SchemaSlot.PROPERTY_ORDERING, order.length > 0 ? order : undefined],
  );
}
