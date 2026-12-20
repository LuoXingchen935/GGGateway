// 移植自 Android 版 ProtocolTest.kt，验证已移植的 TypeScript 实现。
//
// 相对 Kotlin 源测试的差异（TS 侧不存在对应符号的断言已跳过）：
// 1. upstreamTransportFailuresClassifyClearly：okhttp 的 StreamResetException(CANCEL) 属于 Android 专有类型，
//    TS 侧 classifyUpstreamTransportFailure 没有 HTTP/2 流重置分类，因此只断言状态码 502，
//    跳过「Google 上游主动取消了本次请求」「生成中途重置了响应流」两条文案断言；
//    其余异常按 Node/undici 的错误形态（name/code/message/cause）构造。
// 2. browserUserAgentAlignsWebViewClientHintBrandsToChrome：TS 侧 BrowserUserAgent 只有 FALLBACK 与 fromWebView，
//    没有 ClientHintBrand / alignClientHintBrands，跳过 Client Hints 相关断言。
// 3. benefitTierDecodingTreatsOmittedDefaultEnumAndLegacyTierZeroAsFree：TS 没有 kotlinx 的 Account 反序列化，
//    改用 parseAccountTier('PLUS') 验证历史别名迁移。
// 4. traceTracksStreamTtftAndDeduplicatedToolCountsAndEvents：TS 的 InvocationTrace 使用固定单调时钟，
//    不支持注入时钟，因此只断言 ttftMs 由 null 变为非 null，跳过「ttftMs == 50」的精确值断言。
// 5. TS 中 null 表示 JsonNull、undefined 表示缺省：Kotlin 的 assertNull(x.present) 统一用 assertMissing 断言。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MAX_JSON_NESTING_DEPTH,
  at,
  boolean,
  exceedsJsonNestingDepth,
  get,
  integer,
  isObject,
  items,
  long,
  number,
  parseJson,
  parseStrictJsonOrNull,
  present,
  sanitizeJsonLoneSurrogates,
  shaHex,
  text,
  wholeInt,
  wire,
  wireList,
  type Json,
  type JsonValue,
} from '../src/core/json.js';
import { GatewayFailure, UpstreamFailure, classifyUpstreamTransportFailure, clientError } from '../src/core/errors.js';
import { DiagnosticRedaction } from '../src/core/redaction.js';
import { GatewayState, QuotaDay, defaultConfig, newAccount, type Account } from '../src/core/state.js';
import { AccountTier, ApiProtocol, parseAccountTier, parseBenefitTier, tierFromHeader } from '../src/core/types.js';
import {
  Catalog,
  clampThinkingLevel,
  modelId,
  supportedThinkingVariants,
  supportsThinkingVariant,
  type CatalogModel,
  type ModelSpec,
} from '../src/protocol/catalog.js';
import { cleanSchema } from '../src/protocol/toolSchema.js';
import { Grounding } from '../src/protocol/grounding.js';
import { WIRE_SLOT, contentDigest, encodeWire } from '../src/protocol/wireEncoder.js';
import {
  WireDecoder,
  chunkPromptBlocked,
  decodeUsage,
  type GenerationChunk,
  type Usage,
} from '../src/protocol/wireDecoder.js';
import { OutputContinuation, OutputRound } from '../src/protocol/continuation.js';
import { ThoughtSignatures, convertRequest } from '../src/protocol/request.js';
import { DELIVERY_LABEL, ResponseConversion } from '../src/protocol/response.js';
import { BrowserUserAgent, CookieImport, SessionMaterial, cookieSetCookieHeader } from '../src/auth/cookies.js';
import { InvocationStore, InvocationTrace } from '../src/store/invocations.js';
import { InvocationStatus, newInvocationRecord } from '../src/store/types.js';

type Obj = { [key: string]: JsonValue };

/** 对应 Kotlin 的 CatalogModel(name) 全默认构造。 */
function catalogModel(name: string, overrides: Partial<CatalogModel> = {}): CatalogModel {
  return {
    name,
    displayName: name,
    version: null,
    description: null,
    inputLimit: null,
    outputLimit: null,
    continuationLimit: null,
    minimumTier: null,
    thinkingLevels: null,
    requiresPaidPlan: null,
    ...overrides,
  };
}

/** 对应 Kotlin 测试私有的 model(name, continuationLimit)。 */
function model(name: string, continuationLimit: number | null = null): CatalogModel {
  return catalogModel(name, { outputLimit: 32_768, continuationLimit });
}

function spec(requestId: string, entry: CatalogModel, thinking: string | null = null): ModelSpec {
  return { requestId, model: entry, thinking };
}

function account(overrides: Partial<Account> = {}): Account {
  return { ...newAccount('账号', []), ...overrides };
}

function usage(input: number = 0, output: number = 0, cached: number = 0, thoughts: number = 0, tools: number = 0, total: number = 0): Usage {
  return { input, output, cached, thoughts, tools, total };
}

function chunk(overrides: Partial<GenerationChunk> = {}): GenerationChunk {
  return {
    parts: [],
    finish: null,
    finishMessage: null,
    feedback: null,
    usage: null,
    responseId: null,
    grounding: null,
    checkpoint: null,
    ...overrides,
  };
}

function asObject(value: Json): Obj {
  assert.ok(isObject(value));
  return value as Obj;
}

/** 按路径取值：数字键走数组下标，字符串键走对象字段。 */
function pick(root: Json, ...keys: Array<string | number>): Json {
  let current: Json = root;
  for (const key of keys) {
    current = typeof key === 'number' ? at(current, key) : get(current, key);
  }
  return current;
}

/** 对应 Kotlin 的 assertNull(x.present)：TS 中缺省是 undefined，JsonNull 是 null，两者都算「无值」。 */
function assertMissing(value: Json): void {
  assert.ok(value === undefined || value === null, `期望缺省，实际为 ${JSON.stringify(value ?? null)}`);
}

function notNull<T>(value: T | null | undefined): T {
  assert.notEqual(value ?? null, null);
  return value as T;
}

function parse(source: string): Obj {
  return asObject(parseJson(source));
}

/** 对应 Kotlin 测试文件里的 frame(...) 辅助函数。 */
function frame(
  textValue: string | null,
  finish: number | null,
  usageValue: Usage | null = null,
  checkpoint: string | null = null,
  generation: number = 1,
): JsonValue[] {
  const content = textValue === null ? undefined : wireList(wireList(wire([1, textValue])), 'model');
  return wire(
    [0, wireList(wire([0, content], [1, finish], [8, checkpoint]))],
    [
      2,
      usageValue === null
        ? undefined
        : wire(
            [0, usageValue.input],
            [1, usageValue.output],
            [2, usageValue.total],
            [3, usageValue.cached],
            [7, usageValue.tools],
            [9, usageValue.thoughts],
          ),
    ],
    [4, wire([1, generation])],
    [7, 'fixture-response'],
  );
}

/** 对应 Kotlin 测试文件里的 batch(...) 辅助函数：外层数组里再包一层「帧数组」。 */
function batch(...frames: JsonValue[][]): string {
  return ")]}'\n" + JSON.stringify(wireList(wireList(...frames)));
}

async function* bytes(source: string): AsyncGenerator<Uint8Array> {
  yield new Uint8Array(Buffer.from(source, 'utf8'));
}

async function decodeAll(payload: string): Promise<GenerationChunk[]> {
  const seen: GenerationChunk[] = [];
  await new WireDecoder().consume(bytes(payload), (entry) => {
    seen.push(entry);
  });
  return seen;
}

test('原生 snake_case 别名不改写工具业务字段', () => {
  const body = parse(`{
    "contents":[{"role":"model","parts":[{"function_call":{"name":"query","args":{"top_k":3,"mime_type":"custom"}}}]}],
    "tools":[{"function_declarations":[{"name":"query","parameters":{"type":"object","properties":{"top_k":{"type":"integer"},"mime_type":{"type":"string"}},"required":["top_k","missing"]}}]}],
    "generationConfig": null,
    "generation_config":{"thinking_config":{"thinking_level":"xhigh"}}
  }`);
  const entry = spec('pg-gemini-4-neon-xhigh', catalogModel('gemini-4-neon'), 'XHIGH');
  const gemini = convertRequest(ApiProtocol.GEMINI, body, entry, new ThoughtSignatures());
  assert.equal(integer(pick(gemini, 'contents', 0, 'parts', 0, 'functionCall', 'args', 'top_k')), 3);
  const request = encodeWire(gemini, entry.model.name);
  assert.equal(integer(pick(request, 3, 16, 3)), 6);
  const schema = pick(request, 6, 0, 1, 0, 2);
  assert.deepEqual(items(at(schema, 7)).map((item) => text(item)), ['top_k']);
  assert.deepEqual(new Set(items(at(schema, 6)).map((item) => text(at(item, 0)))), new Set(['top_k', 'mime_type']));
  assert.notEqual(text(pick(request, 1, 0, 0, 0, 14)), null);
});

test('可空联合与 allOf 保留属性且引用保持有界', () => {
  const schema = parse(`{
    "allOf": [
      {"required":["one","two","missing"],"properties":{"one":{"anyOf":[{"type":"string"},{"type":"null"}]}}},
      {"properties":{"two":{"type":["integer","null"]},"node":{"$ref":"#/$defs/Node"}}}
    ],
    "$defs":{"Node":{"type":"object","properties":{"left":{"$ref":"#/$defs/Node"},"right":{"$ref":"#/$defs/Node"}}}}
  }`);
  const cleaned = cleanSchema(schema);
  assert.deepEqual(new Set(items(get(cleaned, 'required')).map((item) => text(item))), new Set(['one', 'two']));
  assert.equal(boolean(pick(cleaned, 'properties', 'one', 'nullable')), true);
  assert.equal(text(pick(cleaned, 'properties', 'two', 'type')), 'INTEGER');
  assert.ok(JSON.stringify(cleaned).length < 2000);
});

test('嵌套 allOf 与引用到的 null 在 required 过滤前先解析', () => {
  const schema = parse(`{
    "allOf":[
      {"properties":{"params":{"required":["host","port","missing"],"properties":{
        "host":{"anyOf":[{"type":"string"},{"$ref":"#/$defs/nothing"}]}
      }}}},
      {"properties":{"params":{"type":"object","properties":{"port":{"type":"integer"}}}}}
    ],
    "$defs":{"nothing":{"type":"null"}}
  }`);
  const fields = pick(cleanSchema(schema), 'properties', 'params');
  assert.deepEqual(items(get(fields, 'required')).map((item) => text(item)), ['host', 'port']);
  assert.deepEqual(new Set(Object.keys(asObject(get(fields, 'properties')))), new Set(['host', 'port']));
  assert.equal(text(pick(fields, 'properties', 'host', 'type')), 'STRING');
  assert.equal(boolean(pick(fields, 'properties', 'host', 'nullable')), true);
});

test('旧版思考后缀在线路上使用预算', () => {
  const defaultCatalog = Catalog.merge([]);
  assert.equal(defaultCatalog.resolve('pg-gemini-2.5-flash-low'), null);
  assert.equal(defaultCatalog.resolve('pg-gemini-2.5-flash-nothinking'), null);
  assert.equal(defaultCatalog.resolve('pg-gemini-2.5-flash-lite-nothinking'), null);
  assert.equal(defaultCatalog.resolve('pg-gemini-2.5-pro-nothinking'), null);
  assert.equal(defaultCatalog.resolve('pg-gemini-4-neon-nothinking'), null);
  const entry = spec('pg-gemini-2.5-flash-low', catalogModel('gemini-2.5-flash'), 'LOW');
  const request = parse('{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{"thinkingLevel":"HIGH","thinkingBudget":3000}}}');
  const gemini = convertRequest(ApiProtocol.GEMINI, request, entry, new ThoughtSignatures());
  const thinking = pick(encodeWire(gemini, entry.model.name), 3, 16);
  assert.equal(integer(at(thinking, 1)), 1024);
  assertMissing(present(at(thinking, 3)));
});

test('原生旧版思考等级使用预算并保留显式预算', () => {
  assert.equal(Catalog.merge([]).resolve('pg-gemini-2.5-pro'), null);
  assert.equal(Catalog.merge([]).resolve('pg-gemini-2.5-flash'), null);
  assert.equal(Catalog.merge([]).resolve('pg-gemini-2.5-flash-lite'), null);
  const entry = spec('pg-gemma-4-31b-it', catalogModel('gemma-4-31b-it', { thinkingLevels: [] }));
  const cases: Array<[string, number]> = [
    ['"thinkingLevel":"LOW"', 1024],
    ['"thinkingLevel":"HIGH","thinkingBudget":3000', 3000],
  ];
  for (const [fields, expected] of cases) {
    const body = parse(`{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{${fields}}}}`);
    const converted = convertRequest(ApiProtocol.GEMINI, body, entry, new ThoughtSignatures());
    const thinking = pick(encodeWire(converted, entry.model.name), 3, 16);
    assert.equal(integer(at(thinking, 1)), expected);
    assertMissing(present(at(thinking, 3)));
  }
});

test('思考后缀覆盖显式关闭思考，等级模型把关闭钳制到最低等级', () => {
  const suffixed = notNull(Catalog.merge([]).resolve('pg-gemini-4-neon-high'));
  const suffixedCases: Array<[ApiProtocol, string]> = [
    [ApiProtocol.OPENAI, '{"messages":[{"role":"user","content":"test"}],"reasoning_effort":"none"}'],
    [ApiProtocol.GEMINI, '{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{"thinkingBudget":0}}}'],
  ];
  for (const [protocol, raw] of suffixedCases) {
    const gemini = convertRequest(protocol, parse(raw), suffixed, new ThoughtSignatures());
    const thinkingConfig = pick(gemini, 'generationConfig', 'thinkingConfig');
    assert.equal(boolean(get(thinkingConfig, 'includeThoughts')), true);
    assert.equal(text(get(thinkingConfig, 'thinkingLevel')), 'HIGH');
    assertMissing(get(thinkingConfig, 'thinkingBudget'));
    const wireThinking = pick(encodeWire(gemini, suffixed.model.name), 3, 16);
    assert.equal(integer(at(wireThinking, 0)), 1);
    assertMissing(present(at(wireThinking, 1)));
    assert.equal(integer(at(wireThinking, 3)), 3);
  }

  const nativeNoneWithSuffix = convertRequest(
    ApiProtocol.GEMINI,
    parse('{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{"thinkingLevel":"NONE"}}}'),
    suffixed,
    new ThoughtSignatures(),
  );
  assert.equal(boolean(pick(nativeNoneWithSuffix, 'generationConfig', 'thinkingConfig', 'includeThoughts')), true);
  assert.equal(text(pick(nativeNoneWithSuffix, 'generationConfig', 'thinkingConfig', 'thinkingLevel')), 'HIGH');

  const explicitHideOpenAI = convertRequest(
    ApiProtocol.OPENAI,
    parse('{"messages":[{"role":"user","content":"test"}],"reasoning_effort":"none","include_thoughts":false}'),
    suffixed,
    new ThoughtSignatures(),
  );
  assert.equal(boolean(pick(explicitHideOpenAI, 'generationConfig', 'thinkingConfig', 'includeThoughts')), false);
  assert.equal(text(pick(explicitHideOpenAI, 'generationConfig', 'thinkingConfig', 'thinkingLevel')), 'HIGH');

  const explicitHideGemini = convertRequest(
    ApiProtocol.GEMINI,
    parse('{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{"thinkingBudget":0,"includeThoughts":false}}}'),
    suffixed,
    new ThoughtSignatures(),
  );
  assert.equal(boolean(pick(explicitHideGemini, 'generationConfig', 'thinkingConfig', 'includeThoughts')), false);
  assert.equal(text(pick(explicitHideGemini, 'generationConfig', 'thinkingConfig', 'thinkingLevel')), 'HIGH');

  const base = notNull(Catalog.merge([]).resolve('pg-gemini-4-neon'));
  const baseCases: Array<[ApiProtocol, string]> = [
    [ApiProtocol.OPENAI, '{"messages":[{"role":"user","content":"test"}],"reasoning_effort":"none"}'],
    [ApiProtocol.OPENAI, '{"messages":[{"role":"user","content":"test"}],"thinking_budget":0.0}'],
    [ApiProtocol.OPENAI, '{"messages":[{"role":"user","content":"test"}],"thinking_budget":"0"}'],
    [ApiProtocol.GEMINI, '{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{"thinkingBudget":0}}}'],
    [ApiProtocol.GEMINI, '{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{"thinkingBudget":0.0}}}'],
    [ApiProtocol.GEMINI, '{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{"thinkingBudget":"0"}}}'],
  ];
  for (const [protocol, raw] of baseCases) {
    const gemini = convertRequest(protocol, parse(raw), base, new ThoughtSignatures());
    const thinkingConfig = pick(gemini, 'generationConfig', 'thinkingConfig');
    assert.equal(boolean(get(thinkingConfig, 'includeThoughts')), true);
    assert.equal(text(get(thinkingConfig, 'thinkingLevel')), 'LOW');
    assertMissing(get(thinkingConfig, 'thinkingBudget'));
    const wireThinking = pick(encodeWire(gemini, base.model.name), 3, 16);
    assert.equal(integer(at(wireThinking, 0)), 1);
    assertMissing(present(at(wireThinking, 1)));
    assert.equal(integer(at(wireThinking, 3)), 1);
  }
  assert.equal(wholeInt('1024'), 1024);
  assert.equal(wholeInt('0.5'), null);

  const clampedExplicitHide = convertRequest(
    ApiProtocol.OPENAI,
    parse('{"messages":[{"role":"user","content":"test"}],"reasoning_effort":"none","include_thoughts":false}'),
    base,
    new ThoughtSignatures(),
  );
  assert.equal(boolean(pick(clampedExplicitHide, 'generationConfig', 'thinkingConfig', 'includeThoughts')), false);
  assert.equal(text(pick(clampedExplicitHide, 'generationConfig', 'thinkingConfig', 'thinkingLevel')), 'LOW');
  const clampedHideWire = pick(encodeWire(clampedExplicitHide, base.model.name), 3, 16);
  assert.equal(integer(at(clampedHideWire, 0)), 0);
  assert.equal(integer(at(clampedHideWire, 3)), 1);

  const flashBase = notNull(Catalog.merge([]).resolve('pg-gemini-3-flash-preview'));
  const flashCases: Array<[ApiProtocol, string]> = [
    [ApiProtocol.OPENAI, '{"messages":[{"role":"user","content":"test"}],"thinking":{"type":"disabled"}}'],
    [ApiProtocol.GEMINI, '{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{"thinkingLevel":"NONE"}}}'],
  ];
  for (const [protocol, raw] of flashCases) {
    const gemini = convertRequest(protocol, parse(raw), flashBase, new ThoughtSignatures());
    const thinkingConfig = pick(gemini, 'generationConfig', 'thinkingConfig');
    assert.equal(boolean(get(thinkingConfig, 'includeThoughts')), true);
    assert.equal(text(get(thinkingConfig, 'thinkingLevel')), 'MINIMAL');
    assertMissing(get(thinkingConfig, 'thinkingBudget'));
    const wireThinking = pick(encodeWire(gemini, flashBase.model.name), 3, 16);
    assert.equal(integer(at(wireThinking, 0)), 1);
    assertMissing(present(at(wireThinking, 1)));
    assert.equal(integer(at(wireThinking, 3)), 4);
  }

  const legacyBase = spec('pg-gemini-2.5-flash', catalogModel('gemini-2.5-flash', { thinkingLevels: [] }));
  const legacyCases: Array<[ApiProtocol, string]> = [
    [ApiProtocol.OPENAI, '{"messages":[{"role":"user","content":"test"}],"reasoning_effort":"none"}'],
    [ApiProtocol.GEMINI, '{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{"thinkingBudget":0.0}}}'],
    [ApiProtocol.GEMINI, '{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{"thinkingBudget":"0"}}}'],
  ];
  for (const [protocol, raw] of legacyCases) {
    const legacyDisabled = convertRequest(protocol, parse(raw), legacyBase, new ThoughtSignatures());
    const legacyWire = pick(encodeWire(legacyDisabled, legacyBase.model.name), 3, 16);
    assert.equal(integer(at(legacyWire, 0)), 0);
    assert.equal(integer(at(legacyWire, 1)), 0);
    assertMissing(present(at(legacyWire, 3)));
  }
});

test('上游传输失败分类清晰', () => {
  // okhttp 的 StreamResetException(CANCEL) 在 TS 侧没有对应分类，只断言状态码。
  const streamReset = (): Error => Object.assign(new Error('stream was reset: CANCEL'), { name: 'StreamResetException' });
  assert.equal(classifyUpstreamTransportFailure(streamReset(), false).status, 502);
  assert.equal(classifyUpstreamTransportFailure(streamReset(), true).status, 502);

  const fakeIp = classifyUpstreamTransportFailure(
    Object.assign(new Error('Failed to connect to alkalimakersuite-pa.clients6.google.com/198.18.0.22:443'), {
      name: 'ConnectException',
      code: 'ECONNREFUSED',
    }),
  );
  assert.equal(fakeIp.status, 502);
  assert.ok(fakeIp.message.includes('Fake-IP'));
  assert.ok(fakeIp.message.includes('198.18.0.22'));

  const timeout = classifyUpstreamTransportFailure(Object.assign(new Error('timeout'), { name: 'SocketTimeoutException' }));
  assert.equal(timeout.status, 504);
  assert.ok(timeout.message.includes('超时'));

  const wrapped = Object.assign(new Error('timeout'), { name: 'InterruptedIOException' });
  wrapped.cause = streamReset();
  const wrappedCallTimeout = classifyUpstreamTransportFailure(wrapped);
  assert.equal(wrappedCallTimeout.status, 504);
  assert.ok(wrappedCallTimeout.message.includes('超时'));

  const dns = classifyUpstreamTransportFailure(
    Object.assign(new Error('Unable to resolve host "alkalimakersuite-pa.clients6.google.com"'), {
      name: 'UnknownHostException',
      code: 'ENOTFOUND',
    }),
  );
  assert.equal(dns.status, 502);
  assert.ok(dns.message.includes('无法解析上游域名'));

  const abort = classifyUpstreamTransportFailure(
    Object.assign(new Error('Software caused connection abort'), { name: 'SocketException' }),
  );
  assert.equal(abort.status, 502);
  assert.ok(abort.message.includes('本机网络中断'));

  const eofMid = classifyUpstreamTransportFailure(
    Object.assign(new Error('unexpected end of stream'), { name: 'EOFException' }),
    true,
  );
  assert.equal(eofMid.status, 502);
  assert.ok(eofMid.message.includes('生成中途意外断开连接'));
});

test('媒体分辨率与 schema 排序被编码进线路', () => {
  const body = parse(`{
    "contents":[{"parts":[{"text":"test"}]}],"generationConfig":{
      "mediaResolution":"MEDIA_RESOLUTION_HIGH",
      "responseSchema":{"type":"object","properties":{"a":{"type":"string"},"b":{"type":"integer"}},
        "propertyOrdering":["b","unknown","b",null,1]}
    }
  }`);
  const config = at(encodeWire(body, 'gemini-4-neon'), WIRE_SLOT.CONFIG);
  assert.equal(integer(at(config, 17)), 3);
  assert.deepEqual(items(pick(config, 8, 6)).map((item) => text(at(item, 0))), ['b', 'a']);
  assert.deepEqual(items(pick(config, 8, 22)).map((item) => text(item)), ['b']);
});

test('整数小数的 token 上限仍然允许续写', () => {
  const request = (limit: number): JsonValue[] => wire([WIRE_SLOT.CONFIG, wire([WIRE_SLOT.MAX_TOKENS, limit])]);
  const entry = model('gemini-4-neon', 1_048_576);
  const plan = notNull(OutputContinuation.create(entry, request(65_536.0)));
  assert.equal(plan.totalLimit, 65_536);
  assert.equal(long(pick(plan.request(request(65_536.0)), WIRE_SLOT.CONFIG, WIRE_SLOT.MAX_TOKENS)), 32_768);
  assert.equal(OutputContinuation.create(entry, request(65_536.5)), null);
});

test('schema 的 null oneOf 与同级引用保留各自类型', () => {
  const schema = parse(`{
    "$ref":"#/$defs/Field","properties":{
      "related":{"$ref":"#/$defs/Field"},
      "optional":{"oneOf":null,"anyOf":[{"type":"string"},{"type":"null"}]}
    },"$defs":{"Field":{"type":"object","properties":{"name":{"type":"string"}}}}
  }`);
  const fields = get(cleanSchema(schema), 'properties');
  assert.equal(text(pick(fields, 'related', 'properties', 'name', 'type')), 'STRING');
  assert.equal(text(pick(fields, 'optional', 'type')), 'STRING');
  assert.equal(boolean(pick(fields, 'optional', 'nullable')), true);
});

test('缓冲的 OpenAI 响应尊重 grounding，纯工具内容保持为空', async () => {
  const entry = spec('gemini-4-neon', catalogModel('gemini-4-neon'));
  const sources = wireList(wireList(wireList('https://example.com/a', 'a')));
  const segment = wireList(0, 0, 3, 'abc');
  const grounding = wire([1, sources], [2, wireList(wireList(segment, wireList(0)))]);
  for (const include of [true, false]) {
    const response = new ResponseConversion(ApiProtocol.OPENAI, entry, false, false, include, false, new ThoughtSignatures());
    await response.accept(chunk({ parts: [{ text: 'abc' }], grounding }), () => undefined);
    const annotations = items(pick(response.clientResponse(), 'choices', 0, 'message', 'annotations'));
    assert.equal(annotations.length, include ? 1 : 0);
  }

  const response = new ResponseConversion(ApiProtocol.OPENAI, entry, false, false, false, false, new ThoughtSignatures());
  const tool = { functionCall: { name: 'test', args: {} } };
  await response.accept(chunk({ parts: [tool], finish: 'STOP', finishMessage: 'upstream diagnostic' }), () => undefined);
  const choice = pick(response.clientResponse(), 'choices', 0);
  assert.equal(text(get(choice, 'finish_reason')), 'tool_calls');
  assert.equal(text(pick(choice, 'message', 'content')), '');
  assert.equal(items(pick(choice, 'message', 'tool_calls')).length, 1);
});

test('从 allOf 继承的联合保留最深分支', () => {
  let schema: Obj = { type: 'string', description: 'deepest branch' };
  for (let index = 0; index < 10; index++) {
    schema = { allOf: wireList({ anyOf: wireList(schema, { type: 'integer' }) }) };
  }
  let normalized: Json = cleanSchema(schema);
  for (let index = 0; index < 10; index++) {
    normalized = items(get(normalized, 'anyOf'))[0];
  }
  assert.equal(text(get(normalized, 'description')), 'deepest branch');
});

test('自适应与显式思考等级使用可用控制项', () => {
  const base = parse('{"messages":[{"role":"user","content":"test"}],"thinking":{"type":"adaptive"}}');
  const config = (name: string, effort: string): Json => {
    const request = { ...base, reasoning_effort: effort };
    const converted = convertRequest(ApiProtocol.OPENAI, request, spec(name, catalogModel(name)), new ThoughtSignatures());
    return pick(converted, 'generationConfig', 'thinkingConfig');
  };
  assert.equal(text(get(config('gemini-4-neon', 'xhigh'), 'thinkingLevel')), 'XHIGH');
  assert.equal(text(get(config('gemini-4-carbon', 'xhigh'), 'thinkingLevel')), 'HIGH');
  assert.equal(text(get(config('gemini-4-neon', 'max'), 'thinkingLevel')), 'XHIGH');
  assert.equal(text(get(config('gemini-4-argon', 'max'), 'thinkingLevel')), 'HIGH');
  assert.equal(text(get(config('gemini-4-argon', 'minimal'), 'thinkingLevel')), 'LOW');
  assert.equal(text(get(config('gemini-4-hydrogen', 'minimal'), 'thinkingLevel')), 'LOW');
  assert.equal(text(get(config('gemini-4-hydrogen', 'max'), 'thinkingLevel')), 'XHIGH');
  assert.equal(text(get(config('gemini-3-flash-preview', 'minimal'), 'thinkingLevel')), 'MINIMAL');
  assert.equal(text(get(config('gemini-3-flash-preview', 'xhigh'), 'thinkingLevel')), 'HIGH');
  assert.equal(text(get(config('gemini-3.8-flash', 'minimal'), 'thinkingLevel')), 'LOW');
  assert.equal(text(get(config('gemini-4-argon', 'turbo'), 'thinkingLevel')), null);
  assert.equal(integer(get(config('gemini-2.5-flash', 'xhigh'), 'thinkingBudget')), 32_000);
  const disabled = config('gemini-4-neon', ' none ');
  assert.equal(boolean(get(disabled, 'includeThoughts')), true);
  assert.equal(text(get(disabled, 'thinkingLevel')), 'LOW');
  assertMissing(get(disabled, 'thinkingBudget'));
  const disabledLegacy = config('gemini-2.5-flash', ' none ');
  assert.equal(boolean(get(disabledLegacy, 'includeThoughts')), false);
  assert.equal(integer(get(disabledLegacy, 'thinkingBudget')), 0);
  assert.equal(text(get(disabledLegacy, 'thinkingLevel')), null);

  const explicit = parse('{"messages":[{"role":"user","content":"test"}],"thinking_level":"MAX"}');
  const entry = spec('gemini-4-neon', catalogModel('gemini-4-neon'));
  const converted = convertRequest(ApiProtocol.OPENAI, explicit, entry, new ThoughtSignatures());
  assert.equal(text(pick(converted, 'generationConfig', 'thinkingConfig', 'thinkingLevel')), 'XHIGH');

  const nativeArgonMinimal = convertRequest(
    ApiProtocol.GEMINI,
    parse('{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{"thinkingLevel":"MINIMAL"}}}'),
    spec('pg-gemini-4-argon', catalogModel('gemini-4-argon')),
    new ThoughtSignatures(),
  );
  assert.equal(text(pick(nativeArgonMinimal, 'generationConfig', 'thinkingConfig', 'thinkingLevel')), 'LOW');

  const nativeHydrogenMax = convertRequest(
    ApiProtocol.GEMINI,
    parse('{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{"thinkingLevel":"MAX"}}}'),
    spec('pg-gemini-4-hydrogen', catalogModel('gemini-4-hydrogen')),
    new ThoughtSignatures(),
  );
  assert.equal(text(pick(nativeHydrogenMax, 'generationConfig', 'thinkingConfig', 'thinkingLevel')), 'XHIGH');

  const gapModel = catalogModel('gemini-gap-test', { thinkingLevels: ['MINIMAL', 'HIGH'] });
  assert.equal(clampThinkingLevel(gapModel, 'low'), 'MINIMAL');
  assert.equal(clampThinkingLevel(gapModel, 'medium'), 'HIGH');
  assert.equal(clampThinkingLevel(gapModel, 'max'), 'HIGH');
});

test('原生 null includeThoughts 默认视为 true', () => {
  const entry = spec('gemini-4-neon', catalogModel('gemini-4-neon'));
  const native = parse('{"contents":[{"parts":[{"text":"test"}]}],"generationConfig":{"thinkingConfig":{"includeThoughts":null}}}');
  const nativeConverted = convertRequest(ApiProtocol.GEMINI, native, entry, new ThoughtSignatures());
  assert.equal(boolean(pick(nativeConverted, 'generationConfig', 'thinkingConfig', 'includeThoughts')), true);
});

test('原生用量留在自身分片，空 grounding 不产生输出', async () => {
  const entry = spec('gemini-4-neon', catalogModel('gemini-4-neon'));
  const conversion = new ResponseConversion(ApiProtocol.GEMINI, entry, true, true, false, false, new ThoughtSignatures());
  const events: Array<{ body: JsonValue }> = [];
  await conversion.accept(chunk({ grounding: wire([0, wireList('', '')]), usage: usage(2) }), (event) => {
    events.push(event);
  });
  assert.equal(events.length, 0);
  await conversion.accept(chunk({ parts: [{ text: 'answer' }], usage: usage(2, 6) }), (event) => {
    events.push(event);
  });
  await conversion.accept(chunk({ finish: 'STOP', usage: usage(2, 9) }), (event) => {
    events.push(event);
  });
  await conversion.finish((event) => {
    events.push(event);
  });
  assert.equal(events.length, 2);
  assert.equal(long(pick(events[0]!.body, 'usageMetadata', 'candidatesTokenCount')), 6);
  assert.equal(long(pick(events[1]!.body, 'usageMetadata', 'candidatesTokenCount')), 9);
  assert.equal(text(pick(events[1]!.body, 'candidates', 0, 'finishReason')), 'STOP');
});

test('OpenAI 解释被锁存的提示拦截并报告模型不存在', async () => {
  const entry = spec('gemini-4-neon', catalogModel('gemini-4-neon'));
  const conversion = new ResponseConversion(ApiProtocol.OPENAI, entry, false, false, false, false, new ThoughtSignatures());
  const block = { blockReason: 'SAFETY', blockReasonMessage: 'The original block message.' };
  await conversion.accept(chunk({ feedback: block, finish: 'SAFETY' }), () => undefined);
  await conversion.accept(chunk({ feedback: { blockReason: 'BLOCK_REASON_UNSPECIFIED' }, finish: 'STOP' }), () => undefined);
  const payload = notNull(conversion.clientResponse());
  assert.equal(text(pick(payload, 'choices', 0, 'finish_reason')), 'content_filter');
  assert.equal(text(pick(payload, 'choices', 0, 'message', 'content')), 'The original block message.');
  assert.equal(text(pick(clientError(ApiProtocol.OPENAI, new GatewayFailure(404, 'Model not found')), 'error', 'code')), 'model_not_found');
});

test('grounding 只输出新解析出的来源下标', () => {
  const grounding = new Grounding();
  const segment = wireList(0, 0, 3, 'abc');
  const support = wireList(segment, wireList(0, 1), wireList(0.9, 0.8));
  const sources = (path: string): JsonValue[] =>
    wire([1, wireList(wireList(wireList(`https://example.com/${path}`, path)))]);
  assert.equal(grounding.add(wire([2, wireList(support)])), null);
  assert.deepEqual(items(pick(grounding.add(sources('one')), 'groundingSupports', 0, 'groundingChunkIndices')).map((item) => integer(item)), [0]);
  assert.deepEqual(items(pick(grounding.add(sources('two')), 'groundingSupports', 0, 'groundingChunkIndices')).map((item) => integer(item)), [1]);
  const merged = items(pick(grounding.json(), 'groundingSupports'))[0];
  assert.deepEqual(items(get(merged, 'groundingChunkIndices')).map((item) => integer(item)), [0, 1]);
  assert.deepEqual(items(get(merged, 'confidenceScores')).map((item) => number(item)), [0.9, 0.8]);
});

test('重复的游离 grounding support 保留原始来源', () => {
  const grounding = new Grounding();
  const segment = wireList(0, 0, 3, 'abc');
  const support = wireList(segment, wireList(0), wireList(0.9));
  const source = (path: string): JsonValue[] => wireList(wireList(wireList(`https://example.com/${path}`, path)));
  assert.equal(grounding.add(wire([2, wireList(support)])), null);
  assert.deepEqual(items(pick(grounding.add(wire([1, source('first')])), 'groundingSupports', 0, 'groundingChunkIndices')).map((item) => integer(item)), [0]);
  const next = grounding.add(wire([1, source('second')], [2, wireList(support)]));
  assert.equal(items(get(next, 'groundingSupports')).length, 0);
  assert.deepEqual(items(pick(grounding.json(), 'groundingSupports', 0, 'groundingChunkIndices')).map((item) => integer(item)), [0]);
});

test('增量 grounding 针对累积的来源槽位解析全部 support', () => {
  const grounding = new Grounding();
  const source = (path: string): JsonValue[] => wireList(wireList(wireList(`https://example.com/${path}`, path)));
  const support = (body: string, ...indices: number[]): JsonValue[] =>
    wireList(wireList(0, 0, body.length, body), wireList(...indices));
  grounding.add(wire([1, source('first')]));
  const delta = grounding.add(wire([1, source('second')], [2, wireList(support('both', 0, 1), support('earlier', 0))]));
  assert.deepEqual(
    items(get(delta, 'groundingSupports')).map((entry) => items(get(entry, 'groundingChunkIndices')).map((item) => integer(item))),
    [[0, 1], [0]],
  );
  assert.deepEqual(items(pick(grounding.json(), 'groundingChunks')).map((entry) => text(pick(entry, 'web', 'title'))), ['first', 'second']);
});

test('空动态目录使用确定性兜底，零输出上限仍保持正值', () => {
  const first = account({ signedIn: true, models: [] });
  const fallback = Catalog.merge([first]);
  assert.equal(fallback.usesDefaults, true);
  assert.deepEqual(fallback.entries.find((entry) => entry.model.name === 'gemini-4-neon')?.accountIds, new Set([first.id]));
  const models = [model('gemini-4-neon'), model('gemini-4-carbon'), model('gemini-3-flash-preview')];
  assert.deepEqual(
    Catalog.merge([{ ...first, models }]).models.map((entry) => entry.name),
    models.map((entry) => entry.name).sort(),
  );
  const zeroLimit = catalogModel('gemini-4-neon', { outputLimit: 0, continuationLimit: 65_536 });
  const continuation = notNull(OutputContinuation.create(zeroLimit, []));
  assert.equal(continuation.roundLimit, 32_768);
});

test('尾部元数据与续写限定在选中的生成上', async () => {
  const base = frame('first', 22, usage(13, 4, 2, 1, 0, 18), null, 3);
  const noise = frame('other', 1, null, null, 4);
  const tail = frame(null, null, null, 'checkpoint', 3);
  const entry = model('gemini-4-carbon', 1_048_576);
  const requested = wire([3, wire([3, 100_000])]);
  const continuation = notNull(OutputContinuation.create(entry, requested));
  const round = new OutputRound(continuation, null);
  const seen: GenerationChunk[] = [];
  await new WireDecoder().consume(bytes(batch(base, noise, tail)), (entry2) => {
    seen.push(round.process(entry2));
  });
  assert.deepEqual(seen.flatMap((entry2) => entry2.parts).map((part) => text(get(part, 'text'))), ['first']);
  assert.ok(seen.every((entry2) => entry2.finish === null));
  assert.equal(round.next(), 'checkpoint');
  continuation.advance(notNull(round.next()), round.cumulativeUsage);
  assert.equal(continuation.roundLimit, 65_536);
  assert.equal(text(at(continuation.request([]), 16)), 'checkpoint');
  const next = new OutputRound(continuation, round.responseId);
  const final = next.process(chunk({ finish: 'STOP', usage: usage(900, 3, 800, 2, 1, 906) }));
  assert.equal(final.usage?.input, 13);
  assert.equal(final.usage?.output, 7);
  assert.equal(final.usage?.total, 24);
});

test('被拦截的提示可以选择生成并拿到其用量', async () => {
  const prompt = wire([1, wire([0, 1])], [4, wire([1, 2])]);
  const metadata = wire([2, wire([0, 7])], [4, wire([1, 2])]);
  const seen = await decodeAll(batch(prompt, metadata));
  assert.equal(chunkPromptBlocked(seen[0]!), true);
  assert.equal(seen[seen.length - 1]!.usage?.input, 7);
});

test('临时限额与地区限制保持区分', () => {
  const temporary = new UpstreamFailure(429, "You've reached your usage limit for this model (resets in 10 hours, 48 minutes).");
  assert.equal(temporary.kind, 'TEMPORARY_LIMIT');
  assert.equal(temporary.cooldown('gemini-4-neon'), null);
  const region = new UpstreamFailure(403, 'Region not supported.');
  assert.equal(region.kind, 'REGION');
  const topLevelRpcRegion = new UpstreamFailure(403, '[7,"Region not supported."]');
  assert.equal(topLevelRpcRegion.kind, 'REGION');
  assert.equal(topLevelRpcRegion.message, 'Region not supported.');
  const xssiTopLevelRegion = new UpstreamFailure(400, ")]}'\n[9,\"User location is not supported for the API use.\"]");
  assert.equal(xssiTopLevelRegion.kind, 'REGION');
  assert.equal(new UpstreamFailure(403, 'The caller does not have permission').kind, 'AUTH');
});

test('登录态材料在不同模式下归一 G1 等级', () => {
  const withCapturedUltra = new SessionMaterial('SAPISID=fixture', 'SAPISID=fixture', 0, BrowserUserAgent.FALLBACK, 'fixture-key', {
    'X-AIStudio-G1-Tier': 'tier2',
  });
  assert.equal(withCapturedUltra.headers(0, AccountTier.UNKNOWN).get('x-aistudio-g1-tier'), 'TIER2');
  assert.equal(withCapturedUltra.headers(0, AccountTier.PRO).get('x-aistudio-g1-tier'), 'TIER1');
  assert.equal(withCapturedUltra.headers(0, AccountTier.FREE).get('x-aistudio-g1-tier') ?? null, null);
  assert.equal(withCapturedUltra.headers(0, AccountTier.ULTRA, false).get('x-aistudio-g1-tier') ?? null, null);

  const withCapturedTier0 = new SessionMaterial('SAPISID=fixture', 'SAPISID=fixture', 0, BrowserUserAgent.FALLBACK, 'fixture-key', {
    'X-AIStudio-G1-Tier': 'TIER0',
  });
  assert.equal(withCapturedTier0.headers(0, AccountTier.UNKNOWN).get('x-aistudio-g1-tier') ?? null, null);
});

test('模型列表共用同一目录并拒绝不支持的后缀', () => {
  const first = account({ label: '测试', signedIn: true, models: [model('gemini-4-carbon'), model('gemini-4-neon')] });
  const catalog = Catalog.merge([first]);
  assert.notEqual(catalog.resolve('pg-gemini-4-neon-xhigh'), null);
  assert.equal(catalog.resolve('pg-gemini-4-neon-nothinking'), null);
  assert.equal(catalog.resolve('pg-gemini-4-carbon-minimal'), null);
  assert.equal(catalog.resolve('pg-gemini-4-carbon-nothinking'), null);
  const page = catalog.list(ApiProtocol.GEMINI, { pageSize: '1' });
  assert.equal(text(get(page, 'nextPageToken')), 'pg-gemini-4-carbon');
  const nextPage = catalog.list(ApiProtocol.GEMINI, { pageToken: notNull(text(get(page, 'nextPageToken'))) });
  assert.equal(text(pick(nextPage, 'models', 0, 'name')), 'models/pg-gemini-4-neon');
  assert.equal(text(pick(catalog.list(ApiProtocol.OPENAI, {}), 'data', 0, 'id')), 'pg-gemini-4-carbon');
});

test('ListModels 解析思考等级并拒绝 nothinking 后缀', () => {
  const row = (
    id: string,
    capabilities: number[],
    thinkingConfig: JsonValue[] | null = null,
    interactions: JsonValue[] | null = null,
    videoConfig: JsonValue[] | null = null,
  ): JsonValue[] =>
    wire(
      [0, `models/${id}`],
      [3, id],
      [7, wireList('generateContent')],
      [64, capabilities],
      [70, videoConfig],
      [71, thinkingConfig],
      [78, interactions],
    );

  const rows = [
    // 等级模型：无序且重复的等级码，含 XHIGH(5)；Interactions 双模式（row[78][3] = 2）。
    row(
      'gemini-4-neon',
      [1, 25, 52],
      wire([5, 3], [6, wireList(5, 3, 1, 4, 2, 3)]),
      wire([2, 1], [3, 2]),
    ),
    // 仅 Interactions/Agent 的模型（row[78][3] = 1）必须被排除。
    row('deep-research-preview', [1, 25], null, wire([2, 1], [3, 1])),
    // 视频模型：Interactions 双模式（row[78][3] = 2）但 row[70] 非空，必须被排除。
    row('gemini-omni-1.2-flash', [1, 25], null, wire([3, 2]), wireList(1)),
    // 等级模型：只含部分等级（即使 row[71][3] = 1）。
    row('gemini-3-flash-preview', [1, 25, 52], wire([3, 1], [5, 2], [6, wireList(1, 2, 3)])),
    // 没有能力码 52 的模型（即使有 35 且 row[71][3] = 1）没有思考变体。
    row('gemini-2.5-flash', [1, 25, 35], wire([0, 0], [1, 24_576], [2, 0], [3, 1])),
    // 未知模型：有能力码 52 但 row[71][6] 为空，使用安全兜底等级。
    row('gemini-5-preview', [1, 25, 52], wire([5, 2], [6, []])),
    // 非思考模型：思考等级与变体均为空。
    row('gemma-3-27b-it', [1], wire([3, 1])),
    // -latest 滚动别名不进入 ListModels 与目录合并。
    row('gemini-flash-latest', [1, 25, 52], wire([5, 2], [6, wireList(1, 2, 3)])),
  ];
  const parsed = new Map<string, CatalogModel>();
  for (const entry of Catalog.parse(")]}'\n" + JSON.stringify(wireList(wireList(...rows))))) parsed.set(entry.name, entry);
  assert.equal(parsed.get('gemini-flash-latest'), undefined);
  assert.equal(parsed.get('deep-research-preview'), undefined);
  assert.equal(parsed.get('gemini-omni-1.2-flash'), undefined);

  const neon = notNull(parsed.get('gemini-4-neon'));
  assert.deepEqual(neon.thinkingLevels, ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH']);
  assert.deepEqual(supportedThinkingVariants(neon).map(([suffix]) => suffix), ['-minimal', '-low', '-medium', '-high', '-xhigh']);
  assert.equal(supportsThinkingVariant(neon, 'XHIGH'), true);

  const flash3 = notNull(parsed.get('gemini-3-flash-preview'));
  assert.deepEqual(flash3.thinkingLevels, ['LOW', 'MEDIUM', 'HIGH']);
  assert.deepEqual(supportedThinkingVariants(flash3).map(([suffix]) => suffix), ['-low', '-medium', '-high']);
  assert.equal(supportsThinkingVariant(flash3, 'MINIMAL'), false);

  const flash25 = notNull(parsed.get('gemini-2.5-flash'));
  assert.deepEqual(flash25.thinkingLevels, []);
  assert.equal(supportedThinkingVariants(flash25).length, 0);
  assert.equal(supportsThinkingVariant(flash25, 'LOW'), false);

  const fallback = notNull(parsed.get('gemini-5-preview'));
  assert.deepEqual(fallback.thinkingLevels, ['LOW', 'MEDIUM', 'HIGH']);

  const gemma = notNull(parsed.get('gemma-3-27b-it'));
  assert.deepEqual(gemma.thinkingLevels, []);
  assert.equal(supportedThinkingVariants(gemma).length, 0);

  const catalog = Catalog.merge([account({ signedIn: true, models: [...parsed.values()] })]);
  assert.notEqual(catalog.resolve('pg-gemini-4-neon-xhigh'), null);
  assert.equal(catalog.resolve('pg-gemini-4-neon-nothinking'), null);
  assert.equal(catalog.resolve('pg-gemini-3-flash-preview-minimal'), null);
  assert.equal(catalog.resolve('pg-gemini-3-flash-preview-nothinking'), null);
  assert.equal(catalog.resolve('pg-gemini-2.5-flash-nothinking'), null);
  assert.equal(catalog.resolve('pg-gemini-2.5-flash-low'), null);
  assert.equal(catalog.resolve('pg-gemma-3-27b-it-nothinking'), null);

  const staleAccount = account({
    id: 'stale-acc',
    enabled: true,
    signedIn: true,
    tier: AccountTier.FREE,
    models: [catalogModel('gemini-pro-latest')],
  });
  const staleLatestCatalog = Catalog.merge([staleAccount]);
  assert.equal(staleLatestCatalog.usesDefaults, true);
  assert.equal(staleLatestCatalog.resolve('pg-gemini-pro-latest'), null);
  assert.notEqual(staleLatestCatalog.resolve('pg-gemini-3.8-flash'), null);
  const staleState = new GatewayState({ config: defaultConfig(), accounts: [staleAccount], regionPause: null }, () => undefined);
  assert.deepEqual(staleState.candidates(staleLatestCatalog, 'gemini-3.8-flash').map((entry) => entry.id), ['stale-acc']);
});

test('请求转换对未知与受限模型使用真实目录的思考等级', () => {
  const nova = catalogModel('gemini-5-nova', { thinkingLevels: ['LOW', 'HIGH', 'XHIGH'] });
  const restrictedNeon = catalogModel('gemini-4-neon', { thinkingLevels: ['LOW', 'MEDIUM', 'HIGH'] });
  const catalog = Catalog.merge([account({ signedIn: true, models: [nova, restrictedNeon] })]);

  assert.equal(catalog.resolve('pg-gemini-5-nova-minimal'), null);
  assert.equal(catalog.resolve('pg-gemini-5-nova-nothinking'), null);
  const novaBase = notNull(catalog.resolve('pg-gemini-5-nova'));
  const novaXHigh = notNull(catalog.resolve('pg-gemini-5-nova-xhigh'));
  assert.equal(novaXHigh.thinking, 'XHIGH');

  const request = parse('{"messages":[{"role":"user","content":"test"}],"reasoning_effort":"xhigh"}');
  const novaGemini = convertRequest(ApiProtocol.OPENAI, request, novaBase, new ThoughtSignatures());
  assert.equal(text(pick(novaGemini, 'generationConfig', 'thinkingConfig', 'thinkingLevel')), 'XHIGH');
  assert.equal(integer(pick(encodeWire(novaGemini, novaBase.model.name), 3, 16, 3)), 6);

  assert.equal(catalog.resolve('pg-gemini-4-neon-xhigh'), null);
  assert.equal(catalog.resolve('pg-gemini-4-neon-minimal'), null);
  const neonBase = notNull(catalog.resolve('pg-gemini-4-neon'));
  const neonGemini = convertRequest(ApiProtocol.OPENAI, request, neonBase, new ThoughtSignatures());
  assert.equal(text(pick(neonGemini, 'generationConfig', 'thinkingConfig', 'thinkingLevel')), 'HIGH');
});

test('Cookie 导入保留作用域并过滤过期值', () => {
  const cookies = CookieImport.parse(
    JSON.stringify({
      cookies: [
        { name: 'SAPISID', value: 'fixture-live', domain: '.google.com', httpOnly: true, expires: -1 },
        { name: 'SID', value: 'expired', domain: '.google.com', expires: 0 },
        { name: 'HSID', value: 'unrelated', domain: '.notgoogle.com' },
        { name: 'SSID', value: '', domain: '.google.com' },
      ],
    }),
    1000,
  );
  assert.deepEqual(cookies.map((cookie) => cookie.name), ['SAPISID']);
  const header = cookieSetCookieHeader(cookies[0]!);
  assert.ok(header.includes('HttpOnly'));
  assert.ok(header.includes('Domain=.google.com'));
  assert.throws(() => CookieImport.parse('SID=expired'));
});

test('密钥脱敏覆盖重复凭据与 JSON 头', () => {
  const input = 'SAPISID=fixtureA; SID=fixtureB; SID=fixtureC\n{"authorization":"Bearer fixtureD"} https://example.com?key=fixtureE';
  const output = DiagnosticRedaction.sanitize(input);
  assert.equal(output.includes('fixture'), false);
  assert.equal(output.split('<redacted>').length - 1, 5);

  const truncatedCookieJson = '[\n    {\n        "name": "SAPISID",\n        "value": "Ywib6G09wKgsuOaT/AEkL0kk2J1] 检测到等级：Pro';
  const sanitizedJson = DiagnosticRedaction.sanitize(truncatedCookieJson);
  assert.equal(sanitizedJson.includes('Ywib6G09wKgsuOaT'), false);
  assert.equal(DiagnosticRedaction.sanitize(sanitizedJson), sanitizedJson);

  const reversedCookieJson = '{"value":"secret]with}brackets","name":"__Secure-1PSIDRTS"}';
  const sanitizedReversed = DiagnosticRedaction.sanitize(reversedCookieJson);
  assert.equal(sanitizedReversed, '{"value":"<redacted>","name":"__Secure-1PSIDRTS"}');
  assert.equal(DiagnosticRedaction.sanitize(sanitizedReversed), sanitizedReversed);

  const rtsForwardJson = '{"name":"__Secure-3PSIDRTS","value":"a]b}c"}';
  const sanitizedRts = DiagnosticRedaction.sanitize(rtsForwardJson);
  assert.equal(sanitizedRts, '{"name":"__Secure-3PSIDRTS","value":"<redacted>"}');
  assert.equal(DiagnosticRedaction.sanitize(sanitizedRts), sanitizedRts);

  const alphabeticalCookieJson =
    '[{"domain":".google.com","expirationDate":1800000000,"hostOnly":false,"httpOnly":true,"value":"very-long-secret-value","name":"SAPISID"}]';
  assert.equal(DiagnosticRedaction.looksLikeCookie(truncatedCookieJson), true);
  assert.equal(DiagnosticRedaction.looksLikeCookie(alphabeticalCookieJson), true);
  assert.equal(DiagnosticRedaction.looksLikeCookie(alphabeticalCookieJson.slice(0, 80)), true);
  assert.equal(DiagnosticRedaction.looksLikeCookie('__Secure-1PSIDRTS=abc; __Secure-3PSIDRTS=def'), true);
  assert.equal(DiagnosticRedaction.looksLikeCookie('账号 1'), false);
  assert.equal(DiagnosticRedaction.looksLikeCookie('my-pro-account'), false);
});

test('WebView User-Agent 被清洗为普通 Chrome 形态', () => {
  const ua = BrowserUserAgent.fromWebView(
    'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/136.0.7103.60 Mobile Safari/537.36',
  );
  assert.equal(ua.includes('; wv'), false);
  assert.equal(ua.includes('Version/4.0'), false);
});

test('额度日按太平洋夏令时与本地 24 小时制换算', () => {
  const berlin = 'Europe/Berlin';
  assert.equal(QuotaDay.localRefresh(Date.parse('2026-07-02T04:00:00Z'), berlin), '今日 09:00');
  assert.equal(QuotaDay.localRefresh(Date.parse('2026-11-20T04:00:00Z'), berlin), '今日 09:00');
  assert.equal(QuotaDay.localRefresh(Date.parse('2026-07-02T04:00:00Z'), 'Asia/Shanghai'), '今日 15:00');
  assert.equal(QuotaDay.localRefresh(Date.parse('2026-11-20T04:00:00Z'), 'Asia/Shanghai'), '今日 16:00');
  const pitcairn = 'Pacific/Pitcairn';
  assert.equal(QuotaDay.localRefresh(Date.parse('2026-11-01T07:30:00Z'), pitcairn), '后日 00:00');
  assert.equal(QuotaDay.localRefresh(Date.parse('2026-11-01T08:00:00Z'), pitcairn), '明日 00:00');
});

test('权益等级解码把缺省、默认枚举与历史 tier0 视为 Free', () => {
  assert.equal(parseBenefitTier('[]'), AccountTier.FREE);
  assert.equal(parseBenefitTier('[null]'), AccountTier.FREE);
  assert.equal(parseBenefitTier(")]}'\n[]"), AccountTier.FREE);
  assert.equal(parseBenefitTier('[0]'), AccountTier.FREE);
  assert.equal(parseBenefitTier('[1]'), AccountTier.PRO);
  assert.equal(parseBenefitTier('[2]'), AccountTier.ULTRA);
  assert.equal(parseBenefitTier('[3]'), AccountTier.FREE);
  assert.equal(tierFromHeader('TIER0'), AccountTier.FREE);
  assert.equal(tierFromHeader('TIER1'), AccountTier.PRO);
  assert.equal(tierFromHeader('TIER2'), AccountTier.ULTRA);
  assert.equal(parseBenefitTier('[99]'), AccountTier.UNKNOWN);
  assert.equal(parseBenefitTier('{}'), AccountTier.UNKNOWN);
  assert.equal(parseBenefitTier(''), AccountTier.UNKNOWN);
  // 历史别名 PLUS 迁移为 FREE（对应 Kotlin 的 Account 反序列化）。
  assert.equal(parseAccountTier('PLUS'), AccountTier.FREE);
});

test('没有显式数字的日 token 限额同时兼容 0 基与 1 基槽位', () => {
  const sampleZeroBased =
    '[,[8,"You exceeded your current quota.\\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_tokens_per_model_per_user, model: gemini-3.1-flash-lite, description: Generate content tokens per user per day limit exceeded.\\nPlease retry in 11h54m46s.",[["type.googleapis.com/google.internal.alkali.applications.makersuite.v1.GeminiApiErrorDetails",[null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,[[[null,"Generate content tokens per user per day limit exceeded.",null,"generativelanguage.googleapis.com/generate_content_tokens_per_model_per_user","GenerateContentTokensPerProjectPerUserPerModelPerDay",[["model","gemini-3.1-flash-lite"],["location","global"]]]]],null,null,null,["1796198400"]]]]]]';
  const failure0 = new UpstreamFailure(429, sampleZeroBased);
  assert.equal(failure0.kind, 'DAILY_LIMIT');
  const cd0 = notNull(failure0.cooldown('gemini-3.1-flash-lite', 1_796_155_500_000));
  assert.equal(cd0.until, 1_796_198_400_000);
  assert.equal(cd0.reason, '日 token 额度已用尽');

  const sampleOneBased =
    '[,[8,"Quota exceeded",[["type.googleapis.com/google.internal.alkali.applications.makersuite.v1.GeminiApiErrorDetails",[null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,[[[null,"Generate content tokens per user per day limit exceeded.",null,"generativelanguage.googleapis.com/generate_content_tokens_per_model_per_user",null,[["model","gemini-3.1-flash-lite"],["location","global"]]]]],null,null,null,["1796198400"]]]]]]';
  const failure1 = new UpstreamFailure(429, sampleOneBased);
  assert.equal(failure1.kind, 'DAILY_LIMIT');
  const cd1 = notNull(failure1.cooldown('gemini-3.1-flash-lite', 1_796_155_500_000));
  assert.equal(cd1.until, 1_796_198_400_000);
  assert.equal(cd1.reason, '日 token 额度已用尽');

  const structuredMinute =
    '[,[8,"Requests per minute limit exceeded.",[["type.googleapis.com/google.internal.alkali.applications.makersuite.v1.GeminiApiErrorDetails",[null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,[[[null,"Requests per minute limit exceeded.",null,"generativelanguage.googleapis.com/generate_requests_per_model_per_user","GenerateRequestsPerProjectPerUserPerModelPerMinute",[["model","gemini-3.1-flash-lite"]],"15"]]]]]]]]';
  const minuteFailure = new UpstreamFailure(429, structuredMinute);
  assert.equal(minuteFailure.kind, 'TEMPORARY_LIMIT');
  assert.equal(minuteFailure.cooldown('gemini-3.1-flash-lite'), null);

  const dualCarbonOnly =
    '[,[8,"Quota exceeded",[["type.googleapis.com/google.internal.alkali.applications.makersuite.v1.GeminiApiErrorDetails",[null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,[[[null,"Per day limit exceeded.",null,null,"GenerateRequestsPerProjectPerUserPerModelPerDay",[["model","gemini-4-carbon"]]],[null,"Per day limit exceeded.",null,null,"GenerateContentTokensPerProjectPerUserPerModelPerDay",[["model","gemini-4-carbon"]]]]],null,null,null,["1796198400"]]]]]]';
  const dualFailure = new UpstreamFailure(429, dualCarbonOnly);
  assert.equal(dualFailure.hitsDailyRequestLimit('gemini-4-neon'), false);
  assert.equal(dualFailure.hitsDailyTokenLimit('gemini-4-neon'), false);
  assert.equal(dualFailure.hitsDailyRequestLimit('gemini-4-carbon'), true);
  assert.equal(dualFailure.hitsDailyTokenLimit('gemini-4-carbon'), true);
  const dualCd = notNull(dualFailure.cooldown('gemini-4-carbon', 1_796_155_500_000));
  assert.ok(dualCd.reason.includes('日请求') && dualCd.reason.includes('日 token'));

  // 缺少模型名时回退到 60 秒通用冷却而不是 6 小时锁定；缺少重置时间时用 60 秒冷却但保留已确认的日额度原因。
  const nowMs = 1_796_155_500_000;
  const missingModelSample =
    '[,[8,"Quota exceeded",[["type.googleapis.com/google.internal.alkali.applications.makersuite.v1.GeminiApiErrorDetails",[null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,[[[null,"Per day limit exceeded.",null,null,"GenerateRequestsPerProjectPerUserPerModelPerDay",[]]]],null,null,null,["1796177100"]]]]]]';
  const noModelCd = notNull(new UpstreamFailure(429, missingModelSample).cooldown('gemini-4-neon', nowMs));
  assert.equal(noModelCd.until, nowMs + 60_000);
  assert.equal(noModelCd.reason.includes('日请求'), false);

  const missingResetSample =
    '[,[8,"Quota exceeded",[["type.googleapis.com/google.internal.alkali.applications.makersuite.v1.GeminiApiErrorDetails",[null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,[[[null,"Per day limit exceeded.",null,null,"GenerateRequestsPerProjectPerUserPerModelPerDay",[["model","gemini-4-neon"]]]]]]]]]]';
  const noResetCd = notNull(new UpstreamFailure(429, missingResetSample).cooldown('gemini-4-neon', nowMs));
  assert.equal(noResetCd.until, nowMs + 60_000);
  assert.equal(noResetCd.reason.includes('日请求'), true);

  const transientRouting404 = new UpstreamFailure(
    404,
    '{"error":{"code":404,"message":"Ambiguous request for service \'\' and method \'/GenerativeService.StreamGenerateContentPerUserQuota\'.  Please use fully qualified (unique) service and method names to call this method.","status":"NOT_FOUND"}}',
  );
  assert.equal(transientRouting404.kind, 'HIGH_DEMAND');
  assert.equal(transientRouting404.cooldown('gemma-4-26b-a4b-it', nowMs), null);
  const realModel404 = new UpstreamFailure(
    404,
    '{"error":{"code":404,"message":"models/gemini-2.5-flash is not found.","status":"NOT_FOUND"}}',
  );
  assert.equal(realModel404.kind, 'OTHER');
});

test('目录排除需重新登录的账号，未知 thinking.type 不会回落到 reasoning_effort', () => {
  const expiredPro = account({
    id: 'expired',
    signedIn: true,
    loginRequired: true,
    tier: AccountTier.PRO,
    models: [catalogModel('gemini-4-argon', { minimumTier: AccountTier.PRO })],
  });
  const healthyFree = account({
    id: 'free',
    signedIn: true,
    tier: AccountTier.FREE,
    models: [
      catalogModel('gemini-4-argon', { minimumTier: AccountTier.PRO }),
      catalogModel('gemini-4-hydrogen', { thinkingLevels: ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH'] }),
    ],
  });
  const merged = Catalog.merge([expiredPro, healthyFree]);
  assert.deepEqual(merged.models.map((entry) => modelId(entry)), ['pg-gemini-4-hydrogen']);

  // 未知的 thinking.type 不会回落到 reasoning_effort。
  const baseSpec = notNull(merged.resolve('pg-gemini-4-hydrogen'));
  const unknownType = parse('{"messages":[{"role":"user","content":"hi"}],"thinking":{"type":"custom_future"},"reasoning_effort":"low"}');
  const unknownConverted = convertRequest(ApiProtocol.OPENAI, unknownType, baseSpec, new ThoughtSignatures());
  assertMissing(present(pick(unknownConverted, 'generationConfig', 'thinkingConfig', 'thinkingLevel')));
});

test('调用追踪记录流式 TTFT、去重工具计数与事件', async () => {
  const frame1 = wire(
    [1, wireList(wire([0, wireList('https://a.example', 'A')]))],
    [2, wireList(wire([0, wireList(0, 0, 5, 'hello')], [1, wireList(0)]))],
  );
  const dir = mkdtempSync(join(tmpdir(), 'gateway-'));
  try {
    const store = new InvocationStore(dir, () => defaultConfig());
    const trace = new InvocationTrace(store, newInvocationRecord({ delivery: DELIVERY_LABEL.SSE }));
    // 只有签名、没有可见内容的空分片不能提前触发 TTFT。
    trace.observe(chunk({ parts: [{ thoughtSignature: 'sig-1' }] }));
    assert.equal(trace.record.ttftMs, null);

    const toolChunk = chunk({
      parts: [
        { functionCall: { name: 'search', id: 'call-1' } },
        { functionCall: { name: 'search', id: 'call-2' } },
        { functionCall: { name: 'search', id: 'call-1' } },
      ],
      grounding: frame1,
    });
    trace.observe(toolChunk);
    // TS 侧使用固定单调时钟，不支持注入，因此只断言 TTFT 已记录。
    assert.notEqual(trace.record.ttftMs, null);
    assert.deepEqual(trace.record.tools, ['search']);
    assert.equal(trace.record.toolCallCount, 2);
    assert.equal(trace.record.groundingSources, 1);
    assert.ok(trace.record.events.some((event) => event.title === '收到首包'));
    assert.equal(trace.record.events.filter((event) => event.title === '工具调用').length, 2);
    assert.ok(trace.record.events.some((event) => event.title === '搜索来源'));

    // 流式 OpenAI 且 capture=false 时，跨多个可见文本片段保留签名边界。
    const entry = spec('pg-gemini-4-neon', catalogModel('gemini-4-neon'));
    const conversion = new ResponseConversion(ApiProtocol.OPENAI, entry, true, false, true, false, new ThoughtSignatures());
    const emitted: JsonValue[] = [];
    await conversion.accept(
      chunk({ parts: [{ text: 'x'.repeat(3_000_000), thought: true, thoughtSignature: 's'.repeat(50_000) }] }),
      (event) => {
        emitted.push(event.body);
      },
    );
    await conversion.accept(chunk({ parts: [{ text: 'First. ', thoughtSignature: 's'.repeat(50_000) }] }), (event) => {
      emitted.push(event.body);
    });
    const twoPartGrounding = wire(
      [1, wireList(wire([0, wireList('https://cite.example', 'Cite')]))],
      // partIndex = 2：[0]=thought，[1]="First. "，[2]="Second cited."
      [2, wireList(wire([0, wireList(2, 7, 12, 'cited')], [1, wireList(0)]))],
    );
    await conversion.accept(
      chunk({
        parts: [{ text: 'Second cited.', thoughtSignature: 's'.repeat(50_000) }],
        finish: 'STOP',
        grounding: twoPartGrounding,
      }),
      (event) => {
        emitted.push(event.body);
      },
    );
    await conversion.finish((event) => {
      emitted.push(event.body);
    });
    const annotationChunks = emitted
      .map((body) => pick(body, 'choices', 0, 'delta', 'annotations'))
      .filter((value): value is JsonValue[] => Array.isArray(value));
    assert.equal(annotationChunks.length, 1);
    const cite = pick(annotationChunks[0]![0], 'url_citation');
    assert.equal(text(get(cite, 'url')), 'https://cite.example');
    assert.equal(integer(get(cite, 'start_index')), 14);
    assert.equal(integer(get(cite, 'end_index')), 19);

    await store.finish(
      newInvocationRecord({
        id: 'hist-1',
        accountId: 'old-acc',
        accountLabel: '旧账号',
        upstreamModel: 'gemini-custom-old',
        status: InvocationStatus.SUCCESS,
      }),
    );
    const histOpts1 = await store.historicalFilterOptions();
    assert.equal(histOpts1.accountLabels['old-acc'], '旧账号');
    assert.ok(histOpts1.models.includes('gemini-custom-old'));

    // finish() 上的增量 O(1) 缓存更新会刷新账号名并加入新模型，clearCompleted() 重置缓存。
    await store.finish(
      newInvocationRecord({
        id: 'hist-2',
        accountId: 'old-acc',
        accountLabel: '新名称',
        upstreamModel: 'gemini-custom-new',
        status: InvocationStatus.SUCCESS,
      }),
    );
    const histOpts2 = await store.historicalFilterOptions();
    assert.equal(histOpts2.accountLabels['old-acc'], '新名称');
    assert.ok(histOpts2.models.includes('gemini-custom-old'));
    assert.ok(histOpts2.models.includes('gemini-custom-new'));
    await store.clearCompleted();
    assert.equal((await store.historicalFilterOptions()).models.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('裸词工具结果在上游线路负载中保持带引号的字符串', () => {
  const entry = spec('pg-gemini-4-argon-low', model('gemini-4-argon'), 'LOW');
  const signatures = new ThoughtSignatures();
  for (const plain of ['连通成功！', 'OK', 'NaN', 'Infinity', '0123', '[bare]', '{"k":bare}', ")]}'\n{\"a\":1}"]) {
    const raw = parse(`{"model":"pg-gemini-4-argon-low","messages":[
      {"role":"user","content":"hi"},
      {"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"reply","arguments":"{\\"x\\":1}"}}]},
      {"role":"tool","tool_call_id":"call_1","name":"reply","content":${JSON.stringify(plain)}}
    ]}`);
    const gemini = convertRequest(ApiProtocol.OPENAI, raw, entry, signatures);
    const wireText = JSON.stringify(encodeWire(gemini, 'gemini-4-argon'));
    assert.notEqual(parseStrictJsonOrNull(wireText), null, `上游线路负载必须是严格 JSON：${plain}`);
    const resultSlot = pick(gemini, 'contents', 2, 'parts', 0, 'functionResponse', 'response', 'result');
    assert.equal(typeof resultSlot, 'string', `纯文本工具内容必须保持 JSON 字符串：${plain}`);
    assert.equal(resultSlot, plain);
  }

  // 合法的 JSON 对象 / 原始值工具输出仍然按结构解码。
  const structuredRaw = parse(`{"model":"pg-gemini-4-argon-low","messages":[
    {"role":"user","content":"hi"},
    {"role":"assistant","tool_calls":[{"id":"call_2","type":"function","function":{"name":"reply","arguments":"{\\"x\\":1}"}}]},
    {"role":"tool","tool_call_id":"call_2","name":"reply","content":"{\\"status\\":\\"ok\\",\\"count\\":3}"},
    {"role":"tool","tool_call_id":"call_3","name":"reply","content":"42"},
    {"role":"tool","tool_call_id":"call_4","name":"reply","content":"true"}
  ]}`);
  const structuredGemini = convertRequest(ApiProtocol.OPENAI, structuredRaw, entry, signatures);
  const parts = items(pick(structuredGemini, 'contents', 2, 'parts'));
  assert.equal(text(pick(parts[0], 'functionResponse', 'response', 'status')), 'ok');
  assert.equal(integer(pick(parts[0], 'functionResponse', 'response', 'count')), 3);
  assert.equal(integer(pick(parts[1], 'functionResponse', 'response', 'result')), 42);
  assert.equal(boolean(pick(parts[2], 'functionResponse', 'response', 'result')), true);
  assert.notEqual(parseStrictJsonOrNull(JSON.stringify(encodeWire(structuredGemini, 'gemini-4-argon'))), null);
});

test('内容摘要在线路负载上与官方分片选择一致', () => {
  assert.equal(contentDigest([]), shaHex('SHA-256', ''));
  const body = parse(`{"contents":[
    {"role":"user","parts":[
      {"text":"hello"},
      {"inlineData":{"mimeType":"image/png","data":"AQID"}},
      {"fileData":{"mimeType":"drive-doc-id","fileUri":"https://example.invalid/doc"}}
    ]},
    {"role":"model","parts":[
      {"executableCode":{"language":"PYTHON","code":"print(1)"}},
      {"codeExecutionResult":{"outcome":"OUTCOME_OK","output":"1"}},
      {"functionCall":{"name":"ping","args":{}}},
      {"text":"done"}
    ]}
  ]}`);
  const encoded = encodeWire(body, 'gemini-4-neon');
  assert.equal(contentDigest(encoded), shaHex('SHA-256', 'hello AQID drive-doc-id    done'));
});

test('空与短用量数组解码不越界', async () => {
  assert.equal(decodeUsage([]), null);
  assert.equal(decodeUsage(parseJson('[null,null]')), null);
  const partial = notNull(decodeUsage(parseJson('[null,null,null,null,null,null,null,7]')));
  assert.equal(partial.tools, 7);
  assert.equal(partial.total, 7);

  const firstFrame = wire([0, wireList(wire([0, wireList(wireList(wire([1, 'hello'])), 'model')]))], [2, []]);
  const secondFrame = wire(
    [0, wireList(wire([0, wireList(wireList(wire([1, ' world'])), 'model')], [1, 1]))],
    [2, wireList(null, null)],
  );
  const chunks = await decodeAll(batch(firstFrame, secondFrame));
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0]!.usage, null);
  assert.equal(chunks[1]!.usage, null);
  assert.equal(chunks[1]!.finish, 'STOP');
});

test('流中与信封 RPC 状态尾部解码为上游失败', async () => {
  const midStreamPayload =
    '[[[[[[[[null,"**Analyzing User Input**\\n",null,null,null,null,null,null,null,null,null,null,1]],"model"]]],null,[263249,null,263484,null,[[1,263249]],null,null,null,null,235],null,null,null,null,"v1_test"],[[[[[[null,"**Processing**\\n",null,null,null,null,null,null,null,null,null,null,1]],"model"]]],null,[263249,null,263702,null,[[1,263249]],null,null,null,null,453],null,null,null,null,"v1_test"]],[14,"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.",[["type.googleapis.com/google.internal.alkali.applications.makersuite.v1.GeminiApiErrorDetails"]]]]';
  const seen: GenerationChunk[] = [];
  await assert.rejects(
    new WireDecoder().consume(bytes(midStreamPayload), (entry) => {
      seen.push(entry);
    }),
    (error: unknown) => {
      assert.ok(error instanceof UpstreamFailure);
      assert.equal(error.status, 503);
      assert.equal(error.rpcStatus, 'UNAVAILABLE');
      assert.equal(error.kind, 'HIGH_DEMAND');
      assert.equal(error.cooldown('gemini-4-neon'), null);
      assert.ok(error.message.includes('high demand'));
      return true;
    },
  );
  assert.equal(seen.length, 2);

  for (const envelope of [
    '[[],[14,"This model is currently experiencing high demand. Please try again later.",[]]]',
    '[null,[14,"This model is currently experiencing high demand. Please try again later.",[]]]',
    '[,[14,"This model is currently experiencing high demand. Please try again later.",[]]]',
    ")]}'\n[14,\"This model is currently experiencing high demand. Please try again later.\",[]]",
  ]) {
    await assert.rejects(
      new WireDecoder().consume(bytes(envelope), () => undefined),
      (error: unknown) => {
        assert.ok(error instanceof UpstreamFailure);
        assert.equal(error.status, 503);
        assert.equal(error.rpcStatus, 'UNAVAILABLE');
        assert.equal(error.kind, 'HIGH_DEMAND');
        return true;
      },
    );
  }

  await assert.rejects(
    new WireDecoder().consume(bytes('[["not-an-error"]]'), () => undefined),
    (error: unknown) => {
      assert.ok(error instanceof GatewayFailure);
      assert.equal(error.status, 502);
      assert.ok(error.message.includes('无效的 MakerSuite 数据流'));
      return true;
    },
  );
});

test('JSON 字符串中的孤立代理项被净化且不破坏合法对与转义', async () => {
  const raw =
    '{"low":"hi \\ude08","high":"hi \\ud83d","pair":"hi \\ud83d\\ude08","doubleHigh":"a \\ud83d\\ud83d\\ude08","reversed":"\\ude08\\ud83d","escapedBackslash":"\\\\ude08","escapedPlusLone":"\\\\\\ude08","key\\ude08":"ok"}';
  const parsed = asObject(notNull(parseStrictJsonOrNull(raw)));
  assert.equal(text(get(parsed, 'low')), 'hi \uFFFD');
  assert.equal(text(get(parsed, 'high')), 'hi \uFFFD');
  assert.equal(text(get(parsed, 'pair')), 'hi \uD83D\uDE08');
  assert.equal(text(get(parsed, 'doubleHigh')), 'a \uFFFD\uD83D\uDE08');
  assert.equal(text(get(parsed, 'reversed')), '\uFFFD\uFFFD');
  assert.equal(text(get(parsed, 'escapedBackslash')), '\\ude08');
  assert.equal(text(get(parsed, 'escapedPlusLone')), '\\\uFFFD');
  assert.equal(text(get(parsed, 'key\uFFFD')), 'ok');

  // 经过 parseJson() 的上游 MakerSuite 分片同样会净化孤立代理项。
  const upstreamChunk = batch(frame('PLACEHOLDER', 1)).replace('PLACEHOLDER', 'stream \\ude08 ok');
  const upstreamDecoded = await decodeAll(upstreamChunk);
  assert.equal(upstreamDecoded.length, 1);
  assert.equal(text(get(upstreamDecoded[0]!.parts[0], 'text')), 'stream \uFFFD ok');

  // 嵌套深度守卫在递归解析前拦截过深的数组/对象，同时允许字符串内的大量字面括号与 MAX_JSON_NESTING_DEPTH 以内的嵌套。
  const atLimit = '['.repeat(MAX_JSON_NESTING_DEPTH) + '"ok \\ude08"' + ']'.repeat(MAX_JSON_NESTING_DEPTH);
  assert.equal(exceedsJsonNestingDepth(atLimit), false);
  assert.notEqual(parseStrictJsonOrNull(atLimit), null);
  const overLimit = '['.repeat(MAX_JSON_NESTING_DEPTH + 1) + '1' + ']'.repeat(MAX_JSON_NESTING_DEPTH + 1);
  assert.equal(exceedsJsonNestingDepth(overLimit), true);
  assert.equal(parseStrictJsonOrNull(overLimit), null);
  const deepArrRaw = '['.repeat(5_000) + '1' + ']'.repeat(5_000);
  assert.equal(parseStrictJsonOrNull(deepArrRaw), null);
  const bracketsInsideString = '{"s":"' + '['.repeat(1_000) + '\\"[[["}';
  assert.equal(exceedsJsonNestingDepth(bracketsInsideString), false);
  assert.notEqual(parseStrictJsonOrNull(bracketsInsideString), null);

  // 净化器需要处理 5000 层深的对象与数组而不栈溢出。
  const depth = 5_000;
  let deepObj: JsonValue = 'deep \uDE08';
  for (let index = 0; index < depth; index++) deepObj = { a: deepObj };
  let currentObj: Json = sanitizeJsonLoneSurrogates(deepObj);
  for (let index = 0; index < depth; index++) currentObj = get(currentObj, 'a');
  assert.equal(text(currentObj), 'deep \uFFFD');

  let deepArr: JsonValue = 'arr \uDE08';
  for (let index = 0; index < depth; index++) deepArr = [deepArr];
  let currentArr: Json = sanitizeJsonLoneSurrogates(deepArr);
  for (let index = 0; index < depth; index++) currentArr = at(currentArr, 0);
  assert.equal(text(currentArr), 'arr \uFFFD');
});

test('OpenAI thought_signature 透传优先级与响应输出', async () => {
  const entry = spec('pg-gemini-helium', catalogModel('gemini-helium', { thinkingLevels: [] }));
  const signatures = new ThoughtSignatures();
  signatures.put(entry.model.name, 'call_client', 'cached-client');
  signatures.put(entry.model.name, 'call_cached', 'cached-only');
  const request = parse(`{
    "model": "pg-gemini-helium",
    "messages": [
      {"role": "user", "content": "Run tools"},
      {"role": "assistant", "content": null, "tool_calls": [
        {"id": "call_client", "type": "function", "function": {"name": "a", "arguments": "{}"}, "extra_content": {"google": {"thought_signature": "client-sig"}}},
        {"id": "call_cached", "type": "function", "function": {"name": "b", "arguments": "{}"}}
      ]},
      {"role": "tool", "tool_call_id": "call_client", "content": "ok"},
      {"role": "tool", "tool_call_id": "call_cached", "content": "ok"},
      {"role": "assistant", "content": null, "tool_calls": [
        {"id": "call_fallback", "type": "function", "function": {"name": "c", "arguments": "{}"}}
      ]},
      {"role": "tool", "tool_call_id": "call_fallback", "content": "ok"}
    ]
  }`);
  const gemini = convertRequest(ApiProtocol.OPENAI, request, entry, signatures);
  assert.equal(text(pick(gemini, 'contents', 1, 'parts', 0, 'thoughtSignature')), 'client-sig');
  assert.equal(text(pick(gemini, 'contents', 1, 'parts', 1, 'thoughtSignature')), 'cached-only');
  assert.equal(text(pick(gemini, 'contents', 3, 'parts', 0, 'thoughtSignature')), 'context_engineering_is_the_way_to_go');

  const callPart = {
    functionCall: { id: 'call_out', name: 'lookup', args: { q: 'hi' } },
    thoughtSignature: 'upstream-sig',
  };
  const responseChunk = chunk({ parts: [callPart], finish: 'STOP' });

  const streamSignatures = new ThoughtSignatures();
  const streamConv = new ResponseConversion(ApiProtocol.OPENAI, entry, true, false, false, false, streamSignatures);
  const streamEvents: Array<{ body: JsonValue }> = [];
  await streamConv.accept(responseChunk, (event) => {
    streamEvents.push(event);
  });
  await streamConv.finish((event) => {
    streamEvents.push(event);
  });
  streamConv.commitSignatures();
  const toolDelta = streamEvents
    .map((event) => pick(event.body, 'choices', 0, 'delta', 'tool_calls'))
    .filter((value): value is JsonValue[] => Array.isArray(value) && value.length > 0)[0]![0];
  assert.equal(text(pick(toolDelta, 'extra_content', 'google', 'thought_signature')), 'upstream-sig');
  assert.equal(streamSignatures.get(entry.model.name, 'call_out'), 'upstream-sig');

  const syncSignatures = new ThoughtSignatures();
  const syncConv = new ResponseConversion(ApiProtocol.OPENAI, entry, false, false, false, false, syncSignatures);
  await syncConv.accept(responseChunk, () => undefined);
  await syncConv.finish(() => undefined);
  syncConv.commitSignatures();
  const syncTool = pick(notNull(syncConv.clientResponse()), 'choices', 0, 'message', 'tool_calls', 0);
  assert.equal(text(pick(syncTool, 'extra_content', 'google', 'thought_signature')), 'upstream-sig');
  assert.equal(syncSignatures.get(entry.model.name, 'call_out'), 'upstream-sig');
});
