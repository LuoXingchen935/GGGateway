import { randomUUID } from 'node:crypto';
import {
  boolean,
  fields,
  get,
  isArray,
  isObject,
  items,
  objectOf,
  parseStrictJsonOrNull,
  present,
  text,
  value,
  wholeInt,
  wireList,
  type Json,
  type JsonValue,
} from '../core/json.js';
import { GatewayFailure } from '../core/errors.js';
import { ApiProtocol } from '../core/types.js';
import {
  clampThinkingLevel,
  effectiveThinkingLevels,
  supportsThinkingLevelControl,
  supportsThinkingVariant,
  type CatalogModel,
  type ModelSpec,
} from './catalog.js';

type Part = { [key: string]: JsonValue };

const UNSUPPORTED_FILE_URI_MESSAGE = '不支持通过 file_data 传入外部链接或文件 URI，请改用 inline_data（Base64）传入';
const FALLBACK_SIGNATURE = 'context_engineering_is_the_way_to_go';

/** 思考签名缓存：按（模型，调用 id）保存上游返回的 thought_signature。 */
export class ThoughtSignatures {
  private readonly entries = new Map<string, { signature: string; expiration: number }>();

  put(model: string, id: string, signature: string | null): void {
    if (id.trim().length === 0 || signature === null || signature.trim().length === 0 || signature.length > 65_536) return;
    const key = model + '\u0000' + id;
    // 重新写入即视为最近使用，保证淘汰顺序与 Kotlin 的 accessOrder 一致。
    this.entries.delete(key);
    this.entries.set(key, { signature, expiration: Date.now() + 7_200_000 });
    while (this.entries.size > 512) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }

  get(model: string, id: string): string | null {
    const key = model + '\u0000' + id;
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    if (entry.expiration > Date.now()) {
      this.entries.delete(key);
      this.entries.set(key, entry);
      return entry.signature;
    }
    this.entries.delete(key);
    return null;
  }
}

/** 客户端请求 → 上游 Gemini 请求体。 */
export function convertRequest(protocol: ApiProtocol, raw: Part, spec: ModelSpec, signatures: ThoughtSignatures): Part {
  const converted = protocol === ApiProtocol.GEMINI ? normalize(raw, 'REQUEST') : messages(raw, spec);
  const contents = items(get(converted, 'contents'));
  if (contents.length === 0) throw new GatewayFailure(400, 'No valid conversation messages found');
  if (protocol === ApiProtocol.GEMINI) validateGeminiMedia(contents, get(converted, 'systemInstruction'));

  const config: Part = { ...fields(get(converted, 'generationConfig')) };
  delete config['presencePenalty'];
  delete config['frequencyPenalty'];
  let thinkingSource: Json = present(config['thinkingConfig']);
  delete config['thinkingConfig'];
  if (thinkingSource === undefined) {
    thinkingSource = present(config['thinking_config']);
    delete config['thinking_config'];
  }
  const thinking: Part = { ...fields(thinkingSource) };
  if (boolean(get(thinking, 'includeThoughts')) === null) thinking['includeThoughts'] = true;

  let requestedLevel = text(thinking['thinkingLevel']);
  delete thinking['thinkingLevel'];
  if (requestedLevel === null) {
    requestedLevel = text(thinking['thinking_level']);
    delete thinking['thinking_level'];
  }
  if (requestedLevel !== null) requestedLevel = requestedLevel.trim().toUpperCase();

  const aliasBudget = wholeInt(thinking['thinking_budget']);
  delete thinking['thinking_budget'];
  const budget = wholeInt(get(thinking, 'thinkingBudget')) ?? aliasBudget;
  if (budget !== null) thinking['thinkingBudget'] = budget;

  const suffixLevel = spec.thinking;
  const explicitlyDisabled = requestedLevel === 'NONE' || budget === 0;
  if (suffixLevel !== null) {
    if (supportsThinkingLevelControl(spec.model)) {
      const resolved = clampThinkingLevel(spec.model, suffixLevel) ?? suffixLevel;
      thinking['thinkingLevel'] = resolved;
      delete thinking['thinkingBudget'];
    } else {
      const legacy = legacyThinkingBudget(suffixLevel);
      if (legacy !== null) thinking['thinkingBudget'] = legacy;
    }
  } else if (explicitlyDisabled) {
    const lowestLevel = effectiveThinkingLevels(spec.model)[0] ?? null;
    if (lowestLevel !== null) {
      thinking['thinkingLevel'] = lowestLevel;
      delete thinking['thinkingBudget'];
    } else {
      thinking['includeThoughts'] = false;
      thinking['thinkingBudget'] = 0;
    }
  } else if (supportsThinkingLevelControl(spec.model)) {
    const resolved = requestedLevel !== null ? clampThinkingLevel(spec.model, requestedLevel) : null;
    if (resolved !== null) {
      thinking['thinkingLevel'] = resolved;
      delete thinking['thinkingBudget'];
    }
  } else if (requestedLevel !== null && budget === null) {
    const legacy = legacyThinkingBudget(requestedLevel);
    if (legacy !== null) thinking['thinkingBudget'] = legacy;
  }
  config['thinkingConfig'] = thinking;
  return { ...converted, contents: inject(contents, spec.model, signatures), generationConfig: config };
}

function messages(request: Part, spec: ModelSpec): Part {
  const list = items(get(request, 'messages'));
  if (list.length === 0) throw new GatewayFailure(400, 'messages must be a non-empty array');
  const system: string[] = [];
  const contents: Part[] = [];
  const namesById = new Map<string, string>();
  const onlySystem = list.every((message) => {
    const role = text(get(message, 'role'));
    return role !== null && (role.toLowerCase() === 'system' || role.toLowerCase() === 'developer');
  });
  let collectingSystem = true;
  for (const message of list) {
    const role = (text(get(message, 'role')) ?? '').trim().toLowerCase();
    if (collectingSystem && !onlySystem && (role === 'system' || role === 'developer')) {
      system.push(...textParts(get(message, 'content')));
      continue;
    }
    collectingSystem = false;
    const body = get(message, 'content');
    if (role === 'tool') {
      const id = text(get(message, 'tool_call_id')) ?? '';
      const rawName = text(get(message, 'name'));
      const name = rawName !== null && rawName.trim().length > 0 ? rawName : (namesById.get(id) ?? 'tool');
      const parts = toolResult(id, name, body);
      const last = contents.length > 0 ? contents[contents.length - 1]! : null;
      const lastParts = last !== null ? items(get(last, 'parts')) : [];
      const first = lastParts.length > 0 ? lastParts[0] : undefined;
      if (last !== null && text(get(last, 'role')) === 'user' && first !== undefined && get(first, 'functionResponse') !== undefined) {
        contents[contents.length - 1] = content('user', [...lastParts, ...parts]);
      } else {
        contents.push(content('user', parts));
      }
      continue;
    }
    const parts = openAIContent(body);
    for (const tool of items(get(message, 'tool_calls'))) {
      const rawName = text(get(get(tool, 'function'), 'name'));
      const trimmed = rawName?.trim() ?? '';
      if (trimmed.length === 0) continue;
      const id = text(get(tool, 'id')) ?? '';
      if (id.length > 0) namesById.set(id, trimmed);
      const args = get(get(tool, 'function'), 'arguments');
      const parsed = isObject(args) ? args : (() => {
        const raw = text(args);
        if (raw === null) return null;
        const strict = parseStrictJsonOrNull(raw);
        return isObject(strict) ? strict : null;
      })();
      const extraGoogle = present(get(get(tool, 'extra_content'), 'google')) ?? get(get(tool, 'extraContent'), 'google');
      const signature = text(get(extraGoogle, 'thought_signature'))
        ?? text(get(extraGoogle, 'thoughtSignature'))
        ?? text(get(tool, 'thought_signature'))
        ?? text(get(tool, 'thoughtSignature'));
      const trimmedSignature = signature?.trim() ?? '';
      parts.push(functionCall(trimmed, id, parsed, trimmedSignature.length > 0 ? trimmedSignature : null));
    }
    if (parts.length === 0) continue;
    contents.push(content(role === 'assistant' || role === 'model' ? 'model' : 'user', parts));
  }

  const declarations = tools(request);
  const format = get(request, 'response_format');
  const stop = get(request, 'stop');
  const stopText = text(stop);
  const stops: JsonValue[] =
    stopText !== null
      ? stopText.length > 0
        ? [stopText]
        : []
      : items(stop).filter((entry) => {
          const entryText = text(entry);
          return entryText !== null && entryText.length > 0;
        });
  const formatType = text(get(format, 'type'));
  const config = objectOf([
    ['temperature', present(get(request, 'temperature'))],
    ['topP', present(get(request, 'top_p'))],
    ['topK', present(get(request, 'top_k'))],
    ['maxOutputTokens', present(get(request, 'max_completion_tokens')) ?? present(get(request, 'max_tokens'))],
    ['stopSequences', stops.length > 0 ? stops : undefined],
    ['responseMimeType', value(formatType === 'json_object' || formatType === 'json_schema' ? 'application/json' : undefined)],
    ['responseSchema', present(get(get(format, 'json_schema'), 'schema'))],
    ['thinkingConfig', thinking(request, spec)],
  ]);
  return objectOf([
    ['contents', contents],
    ['generationConfig', config],
    ['systemInstruction', system.length > 0 ? content('user', [textPart(system.join('\n\n'))]) : undefined],
    ['tools', declarations.length > 0 ? declarations : undefined],
    ['toolConfig', toolChoice(get(request, 'tool_choice'))],
  ]);
}

function content(role: string, parts: JsonValue[]): Part {
  return objectOf([
    ['role', value(role)],
    ['parts', parts],
  ]);
}

function textPart(body: string): Part {
  return objectOf([['text', value(body)]]);
}

function inlinePart(mime: string, data: string): Part {
  return objectOf([['inlineData', objectOf([['mimeType', value(mime)], ['data', value(data)]])]]);
}

function textParts(body: Json): string[] {
  const direct = text(body);
  if (direct !== null) return direct.trim().length > 0 ? [direct] : [];
  const collected: string[] = [];
  for (const item of items(body)) {
    const itemText = text(get(item, 'text'));
    if (itemText !== null && itemText.trim().length > 0) collected.push(itemText);
  }
  return collected;
}

function openAIContent(body: Json): Part[] {
  const simple = text(body) ?? text(get(body, 'text'));
  if (simple !== null) return simple.length > 0 ? [textPart(simple)] : [];
  const parts: Part[] = [];
  for (const block of items(body)) {
    const type = text(get(block, 'type'));
    if (type === 'text' || type === 'input_text') {
      const blockText = text(get(block, 'text'));
      if (blockText !== null && blockText.length > 0) parts.push(textPart(blockText));
    } else if (type === 'image_url' || type === 'input_image') {
      const imageUrl = get(block, 'image_url');
      const parsed = dataUri(text(get(imageUrl, 'url')) ?? text(imageUrl));
      if (parsed === null) throw new GatewayFailure(400, '请使用 Base64 data URL 传入图片');
      parts.push(parsed);
    } else if (type === 'input_audio') {
      const audio = get(block, 'input_audio');
      const raw = text(get(audio, 'data'));
      const data = raw !== null && raw.trim().length > 0 ? raw.trim() : null;
      if (data === null) continue;
      const parsed = dataUri(data);
      if (parsed !== null) {
        parts.push(parsed);
      } else {
        const mime = text(get(audio, 'mime_type')) ?? text(get(audio, 'mimeType')) ?? `audio/${text(get(audio, 'format')) ?? 'wav'}`;
        parts.push(inlinePart(mime, data));
      }
    }
  }
  return parts;
}

function isSupportedFileUri(raw: string | null): boolean {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  // toHttpUrlOrNull 只接受 http/https。
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username.length > 0 || parsed.password.length > 0) return false;
  switch (parsed.hostname.toLowerCase()) {
    case 'youtube.com':
    case 'www.youtube.com':
    case 'm.youtube.com':
    case 'youtu.be':
      return parsed.pathname.length > 0 && parsed.pathname !== '/';
    default:
      return false;
  }
}

function validateGeminiParts(parts: JsonValue[]): void {
  for (const part of parts) {
    const fileData = get(part, 'fileData');
    if (present(fileData) !== undefined) {
      if (!isObject(fileData)) throw new GatewayFailure(400, UNSUPPORTED_FILE_URI_MESSAGE);
      if (!isSupportedFileUri(text(get(fileData, 'fileUri')))) throw new GatewayFailure(400, UNSUPPORTED_FILE_URI_MESSAGE);
    }
    const nested = items(get(get(part, 'functionResponse'), 'parts'));
    if (nested.length > 0) validateGeminiParts(nested);
  }
}

function validateGeminiMedia(contents: JsonValue[], systemInstruction: Json): void {
  for (const entry of contents) validateGeminiParts(items(get(entry, 'parts')));
  if (systemInstruction != null) validateGeminiParts(items(get(systemInstruction, 'parts')));
}

function dataUri(url: string | null): Part | null {
  if (url === null || !url.startsWith('data:')) return null;
  const comma = url.indexOf(',');
  if (comma < 12 || comma === url.length - 1) return null;
  const header = url.slice(5, comma);
  if (!header.endsWith(';base64')) return null;
  const mime = header.slice(0, header.length - ';base64'.length);
  return inlinePart(mime.trim().length === 0 ? 'application/octet-stream' : mime, url.slice(comma + 1));
}

function functionCall(name: string, id: string, args: Part | null, thoughtSignature: string | null = null): Part {
  return objectOf([
    [
      'functionCall',
      objectOf([
        ['name', value(name)],
        ['id', value(id.length > 0 ? id : undefined)],
        ['args', args ?? {}],
      ]),
    ],
    ['thoughtSignature', value(thoughtSignature)],
  ]);
}

function toolResult(id: string, name: string, body: Json): Part[] {
  const input: Json = isArray(body) ? textParts(body).join('\n') : present(body);
  const string = text(input);
  const strict = string !== null && string.trim().length > 0 ? parseStrictJsonOrNull(string) : null;
  const parsed: Json = strict ?? input;
  const response = isObject(parsed) ? parsed : objectOf([['result', parsed === undefined ? '' : parsed]]);
  const media = openAIContent(body).filter((part) => get(part, 'inlineData') !== undefined);
  return [
    objectOf([
      [
        'functionResponse',
        objectOf([
          ['name', value(name)],
          ['id', value(id.length > 0 ? id : undefined)],
          ['response', response],
        ]),
      ],
    ]),
    ...media,
  ];
}

function firstNotNull<T>(candidates: Json[], read: (candidate: Json) => T | null): T | null {
  for (const candidate of candidates) {
    const result = read(candidate);
    if (result !== null) return result;
  }
  return null;
}

function thinking(request: Part, spec: ModelSpec): Part {
  const extra = get(request, 'extra_body');
  const google = present(get(get(extra, 'google'), 'thinking_config')) ?? get(get(extra, 'google'), 'thinkingConfig');
  const candidates: Json[] = [request, extra, google];
  const explicit = present(get(request, 'thinking')) ?? get(extra, 'thinking');
  const rawType = text(get(explicit, 'type'));
  const type = rawType !== null ? rawType.trim().toLowerCase() : null;
  const level = firstNotNull(candidates, (candidate) => text(get(candidate, 'thinking_level')) ?? text(get(candidate, 'thinkingLevel')));
  const budget = firstNotNull(
    candidates,
    (candidate) => wholeInt(get(candidate, 'thinking_budget')) ?? wholeInt(get(candidate, 'thinkingBudget')),
  );
  const include = firstNotNull(
    candidates,
    (candidate) => boolean(get(candidate, 'include_thoughts')) ?? boolean(get(candidate, 'includeThoughts')),
  );
  const effort = firstNotNull(
    candidates,
    (candidate) => text(get(candidate, 'reasoning_effort')) ?? text(get(get(candidate, 'reasoning'), 'effort')),
  );
  if (spec.thinking !== null) return objectOf([['includeThoughts', value(include ?? true)]]);
  const supportsLevels = supportsThinkingLevelControl(spec.model);
  const levels = effectiveThinkingLevels(spec.model);
  const lowestLevel = levels[0] ?? null;

  const control = (raw: string): Part => {
    const normalized = raw.trim().toUpperCase();
    if (normalized === 'NONE') {
      return lowestLevel !== null
        ? objectOf([
            ['includeThoughts', value(include ?? true)],
            ['thinkingLevel', value(lowestLevel)],
          ])
        : objectOf([
            ['includeThoughts', value(false)],
            ['thinkingBudget', value(0)],
          ]);
    }
    if (supportsLevels) {
      const resolvedLevel = clampThinkingLevel(spec.model, normalized);
      return objectOf([
        ['includeThoughts', value(include ?? true)],
        ['thinkingLevel', value(resolvedLevel)],
      ]);
    }
    return objectOf([
      ['includeThoughts', value(include ?? true)],
      ['thinkingBudget', value(legacyThinkingBudget(normalized))],
    ]);
  };

  const hasThinkingObject = isObject(explicit);
  if (type === 'disabled') return control('none');
  if (type === 'enabled') {
    const tokens = wholeInt(get(explicit, 'budget_tokens')) ?? wholeInt(get(explicit, 'budgetTokens'));
    if (tokens === 0 && lowestLevel !== null) {
      return objectOf([
        ['includeThoughts', value(include ?? true)],
        ['thinkingLevel', value(lowestLevel)],
      ]);
    }
    if (tokens === null && supportsLevels) {
      return control(supportsThinkingVariant(spec.model, 'HIGH') ? 'high' : levels[levels.length - 1]!);
    }
    return objectOf([
      ['includeThoughts', value(include ?? (tokens !== 0))],
      ['thinkingBudget', value(tokens ?? 1024)],
    ]);
  }
  if (type === 'adaptive') return control(effort ?? 'high');
  if (hasThinkingObject) return objectOf([['includeThoughts', value(include ?? true)]]);
  if (level !== null) return control(level);
  if (budget !== null) {
    return budget === 0 && lowestLevel !== null
      ? objectOf([
          ['includeThoughts', value(include ?? true)],
          ['thinkingLevel', value(lowestLevel)],
        ])
      : objectOf([
          ['includeThoughts', value(include ?? (budget !== 0))],
          ['thinkingBudget', value(budget)],
        ]);
  }
  if (effort !== null) return control(effort);
  return objectOf([['includeThoughts', value(include ?? true)]]);
}

function legacyThinkingBudget(level: string): number | null {
  switch (level) {
    case 'MINIMAL':
      return 1;
    case 'LOW':
      return 1024;
    case 'MEDIUM':
      return 16_000;
    case 'HIGH':
    case 'XHIGH':
    case 'MAX':
      return 32_000;
    default:
      return null;
  }
}

function tools(request: Part): Part[] {
  let search = isObject(get(request, 'web_search_options'));
  const declarations: Part[] = [];
  for (const tool of items(get(request, 'tools'))) {
    const type = (text(get(tool, 'type')) ?? '').toLowerCase();
    if (type === 'google_search' || present(get(tool, 'googleSearch')) !== undefined) {
      search = true;
      continue;
    }
    if (type !== 'function') continue;
    const declaration = get(tool, 'function');
    const name = text(get(declaration, 'name'))?.trim() ?? '';
    if (name.length === 0) continue;
    declarations.push(
      objectOf([
        ['name', value(name)],
        ['description', value(text(get(declaration, 'description')))],
        ['parameters', present(get(declaration, 'parameters'))],
      ]),
    );
  }
  const result: Part[] = [];
  if (search) result.push(objectOf([['googleSearch', {}]]));
  if (declarations.length > 0) result.push(objectOf([['functionDeclarations', declarations]]));
  return result;
}

function toolChoice(choice: Json): Part | null {
  if (present(choice) === undefined) return null;
  const instruction = text(choice) ?? text(get(choice, 'type'));
  const name = text(get(get(choice, 'function'), 'name'))?.trim() ?? '';
  const lowered = instruction !== null ? instruction.toLowerCase() : null;
  let mode: string;
  if (lowered === 'none') mode = 'NONE';
  else if (lowered === 'auto') mode = 'AUTO';
  else if (lowered === 'function' || lowered === 'required') mode = 'ANY';
  else mode = 'VALIDATED';
  return objectOf([
    [
      'functionCallingConfig',
      objectOf([
        ['mode', value(mode)],
        ['allowedFunctionNames', name.length > 0 ? wireList(value(name)) : undefined],
      ]),
    ],
  ]);
}

/** 该模型的 functionCall 是否必须携带 thoughtSignature。 */
export function requiresFunctionCallSignature(model: CatalogModel): boolean {
  const lower = model.name.trim().toLowerCase();
  if (!lower.startsWith('gemini-')) return false;
  if (lower.startsWith('gemini-3') || lower.startsWith('gemini-4') || lower === 'gemini-helium' || lower.startsWith('gemini-helium-')) {
    return true;
  }
  if (lower.startsWith('gemini-1') || lower.startsWith('gemini-2') || lower.startsWith('gemini-omni')) return false;
  if (model.thinkingLevels !== null) return model.thinkingLevels.length > 0;
  return true;
}

function inject(contents: JsonValue[], model: CatalogModel, signatures: ThoughtSignatures): JsonValue[] {
  let lastUser = -1;
  contents.forEach((entry, index) => {
    const role = text(get(entry, 'role'));
    const parts = items(get(entry, 'parts'));
    const isLastUser =
      role !== null &&
      role.toLowerCase() === 'user' &&
      parts.length > 0 &&
      !parts.some((part) => isObject(get(part, 'functionResponse')));
    if (isLastUser) lastUser = index;
  });
  const requires = requiresFunctionCallSignature(model);
  return contents.map((entry, index) => {
    if (!isObject(entry)) return entry;
    let first = true;
    const parts = items(get(entry, 'parts')).map((part) => {
      const call = get(part, 'functionCall');
      if (!isObject(call) || !isObject(part)) return part;
      const fallback = first && requires && index > lastUser;
      first = false;
      const existing = text(get(part, 'thoughtSignature'));
      if (existing !== null && existing.trim().length > 0) return part;
      const signature =
        signatures.get(model.name, text(get(call, 'id')) ?? '') ?? (fallback ? FALLBACK_SIGNATURE : null);
      return signature !== null ? { ...part, thoughtSignature: signature } : part;
    });
    return { ...entry, parts };
  });
}

type GeminiContext =
  | 'REQUEST'
  | 'GENERATION'
  | 'THINKING'
  | 'CONTENT'
  | 'RESPONSE'
  | 'PART'
  | 'MEDIA'
  | 'TOOL'
  | 'DECLARATION'
  | 'TOOL_CONFIG'
  | 'FUNCTION_CALLING';

const GEMINI_ALIASES: Record<GeminiContext, Record<string, string>> = {
  REQUEST: {
    system_instruction: 'systemInstruction',
    safety_settings: 'safetySettings',
    generation_config: 'generationConfig',
    tool_config: 'toolConfig',
  },
  GENERATION: {
    stop_sequences: 'stopSequences',
    max_output_tokens: 'maxOutputTokens',
    top_p: 'topP',
    top_k: 'topK',
    response_mime_type: 'responseMimeType',
    response_schema: 'responseSchema',
    response_json_schema: 'responseJsonSchema',
    response_modalities: 'responseModalities',
    media_resolution: 'mediaResolution',
    thinking_config: 'thinkingConfig',
  },
  THINKING: { include_thoughts: 'includeThoughts', thinking_level: 'thinkingLevel', thinking_budget: 'thinkingBudget' },
  CONTENT: {},
  RESPONSE: {},
  PART: {
    inline_data: 'inlineData',
    file_data: 'fileData',
    function_call: 'functionCall',
    function_response: 'functionResponse',
    executable_code: 'executableCode',
    code_execution_result: 'codeExecutionResult',
    thought_signature: 'thoughtSignature',
  },
  MEDIA: { mime_type: 'mimeType', file_uri: 'fileUri' },
  TOOL: {
    function_declarations: 'functionDeclarations',
    google_search: 'googleSearch',
    code_execution: 'codeExecution',
    google_maps: 'googleMaps',
    url_context: 'urlContext',
  },
  DECLARATION: { parameters_json_schema: 'parametersJsonSchema' },
  TOOL_CONFIG: { function_calling_config: 'functionCallingConfig' },
  FUNCTION_CALLING: { allowed_function_names: 'allowedFunctionNames' },
};

function childContext(context: GeminiContext, key: string): GeminiContext | null {
  switch (context) {
    case 'REQUEST':
      if (key === 'generationConfig') return 'GENERATION';
      if (key === 'contents' || key === 'systemInstruction') return 'CONTENT';
      if (key === 'tools') return 'TOOL';
      if (key === 'toolConfig') return 'TOOL_CONFIG';
      return null;
    case 'GENERATION':
      return key === 'thinkingConfig' ? 'THINKING' : null;
    case 'CONTENT':
    case 'RESPONSE':
      return key === 'parts' ? 'PART' : null;
    case 'PART':
      if (key === 'inlineData' || key === 'fileData') return 'MEDIA';
      if (key === 'functionResponse') return 'RESPONSE';
      return null;
    case 'TOOL':
      return key === 'functionDeclarations' ? 'DECLARATION' : null;
    case 'TOOL_CONFIG':
      return key === 'functionCallingConfig' ? 'FUNCTION_CALLING' : null;
    default:
      return null;
  }
}

/** Gemini 原生请求：把 snake_case 别名归一成 camelCase，并按上下文递归。 */
function normalize(raw: Part, context: GeminiContext): Part {
  const aliases = GEMINI_ALIASES[context];
  const result: Part = {};
  for (const [key, field] of Object.entries(raw)) {
    const canonical = aliases[key] ?? key;
    if (canonical !== key && present(raw[canonical]) !== undefined) continue;
    if (canonical === key && present(field) === undefined) {
      const shadowed = Object.entries(aliases).some(([alias, target]) => target === key && present(raw[alias]) !== undefined);
      if (shadowed) continue;
    }
    const child = childContext(context, canonical);
    if (child === null) {
      result[canonical] = field;
    } else if (isObject(field)) {
      result[canonical] = normalize(field, child);
    } else if (isArray(field)) {
      result[canonical] = field.map((item) => (isObject(item) ? normalize(item, child) : item));
    } else {
      result[canonical] = field;
    }
  }
  return result;
}

export function toolCallId(): string {
  return 'call_' + randomUUID().replace(/-/g, '').slice(0, 24);
}
