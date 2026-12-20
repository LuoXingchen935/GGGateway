/**
 * 存储层磁盘格式与读取兼容测试（移植自 Android 版 StorageCompatibilityTest.kt）。
 *
 * 相对 Kotlin 版跳过的内容：
 * - largeCapturePreviewPreservesUnicodeAndExportsOriginalFromReorderedRecord：TS 版 RawTrafficStore
 *   没有 preview / exportClientRequest（预览流式读取与导出），整条用例跳过。
 * - largeWireRoundsAreStreamedRedactedAndExportable：只保留“脱敏后落盘并能完整读回”的断言，
 *   依赖 preview / exportWireRequest 的截断与导出断言跳过。
 * - interruptedLogAppendIsRecoveredBeforeRollingSegment：TS 版 RuntimeLogStore 构造函数没有
 *   写入器注入参数，无法模拟“追加一半后失败”，整条用例跳过。
 * - boundedReadDistinguishesExactLimitAndOverrunWithoutCuttingEmoji：TS 未导出 readBounded，
 *   改为直接断言其底层等价的 CaptureBuffer(cap) + append + text()。
 * - bufferedTrace / decodeSpeed：TS 版 InvocationTrace 使用内部单调时钟，无法注入固定时钟，
 *   绝对时间断言改为“已记录 / 未被覆盖 / 满足换算关系”的相对断言。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { at, integer, objectOf, text, value, wire, wireList, type Json, type JsonValue } from '../src/core/json.js';
import { DEFAULT_PORT, defaultConfig, normalizeConfig, QuotaDay, type GatewayConfig } from '../src/core/state.js';
import { AccountTier } from '../src/core/types.js';
import { availableTo, Catalog, effectiveThinkingLevels, entryRequiresTier, supportedThinkingVariants } from '../src/protocol/catalog.js';
import { DELIVERY_LABEL } from '../src/protocol/response.js';
import type { GenerationChunk, Usage } from '../src/protocol/wireDecoder.js';
import { WIRE_SLOT } from '../src/protocol/wireEncoder.js';
import { CaptureBuffer, RawTrafficStore, RequestCapture } from '../src/store/captures.js';
import { InvocationStore, InvocationTrace } from '../src/store/invocations.js';
import { RuntimeLogStore } from '../src/store/logs.js';
import { parsePreferences } from '../src/store/stateFile.js';
import {
  calculateInvocationCounts,
  CAPTURE_CHUNK_COUNT,
  CAPTURE_CHUNK_LIMIT,
  CAPTURE_FIELD_LIMIT,
  DELIVERY_ONE_LABEL,
  newInvocationRecord,
  speedSample,
  tokensPerSecond,
  TRUNCATION,
  type CaptureSummary,
  type CapturedTraffic,
  type InvocationRecord,
  type RuntimeLog,
} from '../src/store/types.js';

/** 临时目录：统一前缀，结束后递归删除。 */
function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'gateway-store-'));
}

function config(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return { ...defaultConfig(), ...overrides };
}

/** 对应 Kotlin 的 InvocationRecord 默认随机 id。 */
function record(overrides: Partial<InvocationRecord> = {}): InvocationRecord {
  return newInvocationRecord({ id: randomUUID(), ...overrides });
}

function summary(id: string, overrides: Partial<CaptureSummary> = {}): CaptureSummary {
  return {
    id,
    invocationId: null,
    createdAt: new Date().toISOString(),
    category: 'CONTROL',
    method: 'POST',
    clientPath: '',
    protocolKind: '',
    model: '',
    accountLabel: '',
    stream: false,
    httpStatus: 200,
    durationMs: 0,
    byteSize: 0,
    errorMessage: null,
    ...overrides,
  };
}

function traffic(entry: CaptureSummary, overrides: Partial<CapturedTraffic> = {}): CapturedTraffic {
  return {
    summary: entry,
    clientRequestHeaders: '',
    clientRequestBody: '',
    upstreamWireBody: '',
    upstreamRawResponse: '',
    upstreamRounds: [],
    upstreamChunks: [],
    upstreamMergedResponse: '',
    clientRawResponse: '',
    clientChunks: [],
    clientMergedResponse: '',
    ...overrides,
  };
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

function usage(overrides: Partial<Usage> = {}): Usage {
  return { input: 0, output: 0, cached: 0, thoughts: 0, tools: 0, total: 0, ...overrides };
}

/** 与 Kotlin File.readLines() 一致：末尾换行不产生空行。 */
function readLines(file: string): string[] {
  const lines = readFileSync(file, 'utf8').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 轮询等待条件成立（对应 Kotlin 的 withTimeout + flow.first）。 */
async function waitFor(condition: () => boolean, timeoutMs: number = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await sleep(10);
  }
}

/** 把一行 JSON 写进段文件，再用全新的 InvocationStore 读回，用于覆盖解码兜底行为。 */
async function storedRecords(line: string): Promise<InvocationRecord[]> {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, `${QuotaDay.key()}-00001.jsonl`), `${line}\n`);
    return await new InvocationStore(dir, () => config()).query(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 把一行 JSON 写进历史启动段，再用全新的 RuntimeLogStore 读回。 */
async function storedLogs(line: string): Promise<RuntimeLog[]> {
  const dir = tempDir();
  try {
    const launch = Date.now() - 60_000;
    writeFileSync(join(dir, `${launch}-000000000001.jsonl`), `${line}\n`);
    return await new RuntimeLogStore(dir, () => config()).page(launch);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('未知存储枚举与缺失字段保留偏好设置与历史记录', async () => {
  // TS 版 parseAccount 要求账号带 id，缺失的账号条目会被丢弃，这里补上固定 id。
  const state = parsePreferences(
    JSON.parse(`{
      "config":{"apiKey":"gemini-fixture","routing":"NEW","appearance":"NEW","palette":"NEW","port":443},
      "accounts":[{"id":"fixture-account","signedIn":true,"tier":"NEW","cooldowns":{"test":{}},"models":[{"name":"gemini-4-neon","minimumTier":"NEW"}]}]
    }`) as Json,
  );
  assert.equal(normalizeConfig(state.config).apiKey, 'gemini-fixture');
  assert.equal(normalizeConfig(state.config).port, DEFAULT_PORT);
  assert.equal(state.config.compatibleRoutes, true);
  assert.equal(normalizeConfig({ ...state.config, port: 1025 }).port, 1025);
  assert.equal(state.accounts.length, 1);
  assert.equal(state.accounts[0]!.tier, AccountTier.UNKNOWN);
  const model = state.accounts[0]!.models![0]!;
  assert.equal(availableTo(model, AccountTier.ULTRA), false);
  const merged = Catalog.merge(state.accounts);
  assert.equal(merged.entries.length, 1);
  assert.equal(entryRequiresTier(merged.entries[0]!), AccountTier.UNKNOWN);
  assert.equal(merged.models.length, 0);

  const future = await storedRecords('{"status":"FUTURE","protocol":"FUTURE"}');
  assert.equal(future.length, 1);
  assert.equal(future[0]!.status, 'ERROR');
  const legacyRemoved = await storedRecords('{"status":"SUCCESS","protocol":"ANTHROPIC","path":"/v1/messages"}');
  assert.equal(legacyRemoved[0]!.protocol, 'DEBUG');
  assert.equal(legacyRemoved[0]!.status, 'SUCCESS');
  assert.equal(legacyRemoved[0]!.path, '/v1/messages');
  const empty = await storedRecords('{}');
  assert.equal(empty[0]!.status, 'ERROR');

  const logs = await storedLogs('{"id":1,"level":"FUTURE"}');
  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.level, 'INFO');
});

test('旧版缓存目录模型按保守的思考默认值解码', () => {
  const state = parsePreferences(
    JSON.parse(`{
      "accounts":[{"id":"fixture-account","signedIn":true,"models":[
        {"name":"gemini-4-neon","displayName":"Neon"},
        {"name":"gemini-4-carbon","displayName":"Carbon"},
        {"name":"gemini-3-flash-preview","displayName":"Flash 3"},
        {"name":"gemini-2.5-flash","displayName":"Flash 2.5","canDisableThinking":true},
        {"name":"gemini-2.5-pro","displayName":"Pro 2.5"},
        {"name":"gemma-3-27b-it","displayName":"Gemma 3"}
      ]}]
    }`) as Json,
  );
  const byName = new Map(state.accounts[0]!.models!.map((entry) => [entry.name, entry]));

  const neon = byName.get('gemini-4-neon');
  assert.notEqual(neon, null);
  assert.equal(neon!.thinkingLevels, null);
  assert.deepEqual(effectiveThinkingLevels(neon!), ['LOW', 'MEDIUM', 'HIGH', 'XHIGH']);
  assert.deepEqual(
    supportedThinkingVariants(neon!).map((variant) => variant[0]),
    ['-low', '-medium', '-high', '-xhigh'],
  );

  const carbon = byName.get('gemini-4-carbon');
  assert.notEqual(carbon, null);
  assert.deepEqual(effectiveThinkingLevels(carbon!), ['LOW', 'MEDIUM', 'HIGH']);

  const flash3 = byName.get('gemini-3-flash-preview');
  assert.notEqual(flash3, null);
  assert.deepEqual(effectiveThinkingLevels(flash3!), ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH']);

  const flash25 = byName.get('gemini-2.5-flash');
  assert.notEqual(flash25, null);
  assert.deepEqual(effectiveThinkingLevels(flash25!), []);
  assert.equal(supportedThinkingVariants(flash25!).length, 0);

  const pro25 = byName.get('gemini-2.5-pro');
  assert.notEqual(pro25, null);
  assert.equal(supportedThinkingVariants(pro25!).length, 0);

  const gemma = byName.get('gemma-3-27b-it');
  assert.notEqual(gemma, null);
  assert.equal(supportedThinkingVariants(gemma!).length, 0);
});

test('原始报文重建侧车文件且不丢弃已有 UTF-8 请求体', async () => {
  const dir = tempDir();
  try {
    const id = randomUUID();
    const raw = join(dir, `${id}.json`);
    const sidecar = join(dir, `${id}.summary`);
    writeFileSync(raw, '{"summary":{"category":"chat","clientPath":"/v1/messages"},"clientRequestBody":"原始请求🙂"}');
    writeFileSync(sidecar, '{truncated');

    const store = new RawTrafficStore(dir, () => config({ saveCaptures: true }));
    await store.load();
    const summaries = store.summaries();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]!.id, id);
    assert.equal(summaries[0]!.category, 'CHAT');
    assert.ok(readFileSync(sidecar, 'utf8').includes('/v1/messages'));
    assert.equal((await store.detail(id))?.clientRequestBody, '原始请求🙂');

    const largeBody = 'emoji🙂\n""\\'.repeat(60_000);
    assert.equal(await store.save(traffic(summary(id), { clientRequestBody: largeBody })), id);
    assert.equal((await store.detail(id))?.clientRequestBody, largeBody);

    const stagedBody = 'a'.repeat(8191) + '🙂\n引号 " 与反斜杠 \\';
    await store.stageRequest(id, Buffer.from(stagedBody, 'utf8'));
    assert.equal(await store.saveStaged(traffic(summary(id))), id);
    assert.equal((await store.detail(id))?.clientRequestBody, stagedBody);
    assert.equal(existsSync(join(dir, `${id}.request`)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('调用记录追加在残缺行之后仍保留完整行', async () => {
  const dir = tempDir();
  try {
    const time = Date.now();
    const segment = join(dir, `${QuotaDay.key(time)}-00001.jsonl`);
    writeFileSync(segment, '{"id":"partial"');
    const completed = record({ startedAt: time, status: 'SUCCESS' });
    const settings = config();
    const store = new InvocationStore(dir, () => settings);
    await store.finish(completed);
    assert.equal(store.savedCount, 1);

    const reopened = new InvocationStore(dir, () => settings);
    await reopened.prune();
    assert.equal(reopened.savedCount, 1);
    const recovered = await reopened.detail(completed.id);
    assert.notEqual(recovered, null);
    assert.equal(recovered!.status, 'SUCCESS');
    assert.equal(readLines(segment).length, 2);
    await reopened.clearCompleted();
    assert.equal(reopened.savedCount, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('多轮 wire 报文脱敏后落盘并能完整读回', async () => {
  const dir = tempDir();
  try {
    const store = new RawTrafficStore(dir, () => config({ saveCaptures: true }));
    const capture = new RequestCapture('');
    const image = 'a'.repeat(900_000) + '🙂\n"end';
    for (let number = 1; number <= 3; number++) {
      const data = wire(
        [0, value(number)],
        [1, value(image)],
        [WIRE_SLOT.PROOF, value('secret-proof')],
        [WIRE_SLOT.CHECKPOINT, value('secret-checkpoint')],
      );
      const raw = new CaptureBuffer();
      raw.append(`round ${number}`);
      capture.round(number, data, raw);
    }
    const id = randomUUID();
    const entry = traffic(summary(id), { upstreamRounds: capture.allRounds });
    assert.equal(await store.saveStaged(entry, capture.wireBodies), id);

    const detail = await store.detail(id);
    assert.notEqual(detail, null);
    assert.equal(detail!.upstreamRounds.length, 3);
    for (const [index, round] of detail!.upstreamRounds.entries()) {
      assert.equal(round.rawResponse, `round ${index + 1}`);
      const full = JSON.parse(round.wireBody) as JsonValue[];
      assert.equal(integer(at(full, 0)), index + 1);
      assert.equal(text(at(full, 1)), image);
      assert.equal(text(at(full, WIRE_SLOT.PROOF)), '<redacted_signature>');
      assert.equal(text(at(full, WIRE_SLOT.CHECKPOINT)), '<redacted_continuation_token>');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('转义后超出配额的请求体被拒绝写入', async () => {
  const dir = tempDir();
  try {
    const store = new RawTrafficStore(dir, () => config({ saveCaptures: true, captureLimitMB: 1 }));
    const kept = randomUUID();
    const id = randomUUID();
    assert.equal(await store.save(traffic(summary(kept), { clientRequestBody: 'small' })), kept);
    await store.stageRequest(id, Buffer.from('\n'.repeat(570_000), 'utf8'));
    assert.equal(await store.saveStaged(traffic(summary(id))), null);
    assert.equal(existsSync(join(dir, `${id}.tmp`)), false);
    assert.equal(existsSync(join(dir, `${id}.request`)), false);
    assert.deepEqual(
      store.summaries().map((entry) => entry.id),
      [kept],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('时钟回拨后日志预算仍保留当前启动并隔离残缺尾部', async () => {
  const dir = tempDir();
  try {
    const budget = 1024 * 1024;
    const future = join(dir, `${Date.now() + 86_400_000}-000000000001.jsonl`);
    writeFileSync(future, Buffer.alloc(budget));
    const logs = new RuntimeLogStore(dir, () => config({ logLimitMB: 1 }));
    assert.equal(logs.savedBytes, budget);

    const current = join(dir, `${logs.launchId}-000000000001.jsonl`);
    writeFileSync(current, '{"id":');
    logs.log('Fixture', 'new launch');
    await waitFor(() => logs.savedBytes > 0 && logs.savedBytes < budget);
    assert.equal(statSync(current).isFile(), true);
    assert.equal(existsSync(future), false);
    const lines = readLines(current);
    const last = JSON.parse(lines[lines.length - 1]!) as { message: string };
    assert.equal(last.message, 'new launch');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('报文分片各自受限且被淘汰的轮次为最新轮留出空间', () => {
  const capture = new RequestCapture('');
  const huge = '汉🙂'.repeat(CAPTURE_FIELD_LIMIT / 2);
  for (let index = 0; index < 24; index++) {
    capture.clientChunk(huge, huge);
    capture.upstreamChunk(objectOf([['text', value(huge)]]));
  }
  for (const chunks of [capture.clientChunks, capture.upstreamChunks]) {
    assert.ok(chunks.length <= CAPTURE_CHUNK_COUNT);
    assert.ok(chunks.reduce((total, item) => total + Buffer.byteLength(item, 'utf8'), 0) <= CAPTURE_FIELD_LIMIT);
    assert.ok(
      chunks.every((item) => Buffer.byteLength(item, 'utf8') <= CAPTURE_CHUNK_LIMIT && !item.includes('\uFFFD')),
    );
    assert.ok(chunks[0]!.endsWith(TRUNCATION));
    assert.equal(chunks[chunks.length - 1], TRUNCATION.trim());
  }

  const tiny = wireList(value('next'));
  for (let number = 1; number <= 20; number++) {
    const raw = new CaptureBuffer();
    raw.append(number === 1 ? huge : `round ${number}`);
    capture.round(number, tiny, raw);
  }
  assert.equal(capture.clientRaw.size, CAPTURE_FIELD_LIMIT);
  assert.equal(capture.lastRound?.number, 20);
  assert.equal(capture.lastRound?.rawResponse, 'round 20');
  assert.deepEqual(
    capture.allRounds.map((round) => round.number),
    [...Array.from({ length: 15 }, (_, index) => index + 1), 20],
  );
});

test('过期与超限日志段不占用保留预算', async () => {
  const dir = tempDir();
  try {
    const now = Date.now();
    const expired = join(dir, `${now + 60_000}-000000000001.jsonl`);
    writeFileSync(expired, Buffer.alloc(2 * 1024 * 1024));
    const past = (now - 2 * 86_400_000) / 1000;
    utimesSync(expired, past, past);
    const oversized = join(dir, `${now + 120_000}-000000000001.jsonl`);
    writeFileSync(oversized, Buffer.alloc(2 * 1024 * 1024));
    const recent = join(dir, `${now - 60_000}-000000000001.jsonl`);
    writeFileSync(recent, '{"id":1,"message":"retain this launch"}');

    const logs = new RuntimeLogStore(dir, () => config({ logDays: 1, logLimitMB: 1 }));
    await logs.prune();
    assert.equal(existsSync(expired), false);
    assert.equal(existsSync(oversized), false);
    assert.equal(statSync(recent).isFile(), true);
    assert.equal(logs.savedBytes, statSync(recent).size);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('定长读取区分恰好命中上限与超出上限且不切断表情', () => {
  // TS 未导出 readBounded，这里直接断言其底层等价实现 CaptureBuffer(cap)。
  const cap = 64;
  const exact = 'a'.repeat(cap - 4) + '🙂';
  const exactBuffer = new CaptureBuffer(cap);
  exactBuffer.append(Buffer.from(exact, 'utf8'));
  assert.equal(exactBuffer.text(), exact);

  const prefix = 'b'.repeat(cap - Buffer.byteLength(TRUNCATION, 'utf8') - 1);
  const oversized = prefix + '🙂' + 'c'.repeat(cap);
  const overBuffer = new CaptureBuffer(cap);
  overBuffer.append(Buffer.from(oversized, 'utf8'));
  assert.equal(overBuffer.text(), prefix + TRUNCATION);
});

test('调用记录保留按太平洋自然日并清理内存与损坏段', async () => {
  const dir = tempDir();
  try {
    const now = Date.parse('2026-03-09T07:30:00Z');
    const cutoff = Date.parse('2026-03-08T08:00:00Z');
    assert.equal(QuotaDay.retentionStart(now, 2), cutoff);

    const store = new InvocationStore(dir, () => config({ invocationDays: 2 }));
    const expired = record({ startedAt: cutoff - 1, status: 'SUCCESS' });
    const retained = record({ startedAt: cutoff, status: 'SUCCESS' });
    const latest = record({ startedAt: now, status: 'SUCCESS' });
    const active: InvocationRecord = { ...expired, id: randomUUID(), status: 'ACTIVE' };
    store.publish(expired);
    store.publish(active);
    const write = (entry: InvocationRecord): void => {
      writeFileSync(join(dir, `${QuotaDay.key(entry.startedAt)}-00001.jsonl`), `${JSON.stringify(entry)}\n`);
    };
    write(expired);
    write(retained);
    write(latest);
    const broken = join(dir, '2026-03-09-00002.jsonl');
    writeFileSync(broken, '{partial\n');

    await store.prune(now);
    assert.equal(existsSync(broken), false);
    assert.equal(store.savedCount, 2);
    assert.equal(await store.detail(expired.id), null);
    assert.equal(
      store.visible().find((entry) => entry.id === active.id)?.status,
      'ACTIVE',
    );
    assert.deepEqual(
      (await store.recent(2)).map((entry) => entry.id),
      [latest.id, retained.id],
    );
    assert.equal((await store.detail(retained.id))?.id, retained.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('报文按时间点排序且预算裁剪后不保留更早的小条目', async () => {
  const dir = tempDir();
  try {
    let settings = config({ saveCaptures: true, captureLimitMB: 2 });
    const store = new RawTrafficStore(dir, () => settings);
    const at = Math.trunc(Date.now() / 1000) * 1000;
    const save = async (time: number, count: number, error: string | null = null): Promise<string> => {
      const id = randomUUID();
      const entry = summary(id, { createdAt: new Date(time).toISOString(), errorMessage: error });
      assert.equal(await store.save(traffic(entry, { clientRequestBody: 'x'.repeat(count) })), id);
      return id;
    };
    const oldest = await save(at - 100, 4096);
    const middle = await save(at, 650_000);
    const newest = await save(at + 100, 650_000, 'Authorization: Bearer test-secret');
    assert.deepEqual(
      store.summaries().map((entry) => entry.id),
      [newest, middle, oldest],
    );
    assert.equal(readFileSync(join(dir, `${newest}.json`), 'utf8').includes('test-secret'), false);
    assert.equal((await store.detail(newest))?.summary.errorMessage, 'Authorization: <redacted>');

    settings = { ...settings, captureLimitMB: 1 };
    await store.prune();
    assert.deepEqual(
      store.summaries().map((entry) => entry.id),
      [newest],
    );
    assert.equal(existsSync(join(dir, `${middle}.json`)), false);
    assert.equal(existsSync(join(dir, `${oldest}.json`)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('日志分页刷出实时缓冲之外的待写条目并保留 UTF-16 边界', async () => {
  const dir = tempDir();
  try {
    const store = new RuntimeLogStore(dir, () => config());
    const category = 'c'.repeat(127);
    const message = 'x'.repeat(8191);
    store.log(category + '🙂', message + '🙂');
    for (let index = 0; index < 600; index++) store.log('Fixture', `row ${index}`);
    assert.ok(store.latest().every((entry) => entry.id > 1));
    const earlier = await store.page(null, 2);
    assert.equal(earlier.length, 1);
    assert.equal(earlier[0]!.category, category);
    assert.equal(earlier[0]!.message, message);
    assert.ok(store.savedBytes > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('缓冲响应不覆盖首包时间且零 token 流不改变速率', () => {
  const dir = tempDir();
  try {
    const store = new InvocationStore(dir, () => config());
    const trace = new InvocationTrace(store, record({ status: 'ACTIVE' }));
    trace.observe(chunk({ parts: [objectOf([['text', value('upstream fragment')]])] }));
    const firstMs = trace.record.ttftMs;
    assert.notEqual(firstMs, null);
    trace.returningBufferedResponse();
    assert.equal(trace.record.ttftMs, firstMs);

    const successful = record({
      delivery: DELIVERY_LABEL.SSE,
      status: 'SUCCESS',
      durationMs: 1100,
      ttftMs: 100,
      outputTokens: 30,
    });
    const zero: InvocationRecord = { ...successful, outputTokens: 0, durationMs: 50_000 };
    assert.equal(tokensPerSecond(zero), null);
    assert.equal(calculateInvocationCounts([successful, zero]).averageSpeed, 30);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('解码速率排除首包 token 且支持非流式', async () => {
  const dir = tempDir();
  try {
    const store = new InvocationStore(dir, () => config({ retainInvocations: false }));

    const streamTrace = new InvocationTrace(store, record({ delivery: DELIVERY_LABEL.SSE, status: 'ACTIVE' }));
    streamTrace.observe(
      chunk({
        parts: [objectOf([['text', value('thought')], ['thought', value(true)]])],
        usage: usage({ input: 39, output: 0, thoughts: 127, total: 166 }),
      }),
    );
    await sleep(150);
    streamTrace.observe(
      chunk({
        parts: [objectOf([['text', value('answer')]])],
        usage: usage({ input: 39, output: 123, thoughts: 127, total: 289 }),
      }),
    );
    streamTrace.observe(
      chunk({ finish: 'STOP', usage: usage({ input: 39, output: 123, thoughts: 127, total: 289 }) }),
    );
    await streamTrace.finish('SUCCESS', 200, null, null, 0);
    const streamed = await store.detail(streamTrace.record.id);
    assert.notEqual(streamed, null);
    assert.equal(streamed!.generationStartTokens, 127);
    const streamSample = speedSample(streamed!);
    assert.notEqual(streamSample, null);
    assert.equal(streamSample![0], 123);
    assert.equal(streamed!.generationEndMs! - streamed!.generationStartMs!, streamSample![1]);
    assert.equal(tokensPerSecond(streamed!), (123 * 1000) / streamSample![1]);

    const syncTrace = new InvocationTrace(store, record({ delivery: DELIVERY_ONE_LABEL, status: 'ACTIVE' }));
    syncTrace.observe(
      chunk({
        parts: [objectOf([['text', value('thought')], ['thought', value(true)]])],
        usage: usage({ input: 20, output: 0, thoughts: 80, total: 100 }),
      }),
    );
    await sleep(150);
    syncTrace.observe(
      chunk({
        parts: [objectOf([['text', value('reply')]])],
        usage: usage({ input: 20, output: 100, thoughts: 80, total: 200 }),
      }),
    );
    syncTrace.returningBufferedResponse();
    await syncTrace.finish('SUCCESS', 200, null, null, 0);
    const synced = await store.detail(syncTrace.record.id);
    assert.notEqual(synced, null);
    const syncSample = speedSample(synced!);
    assert.notEqual(syncSample, null);
    assert.equal(syncSample![0], 100);
    assert.equal(tokensPerSecond(synced!), (100 * 1000) / syncSample![1]);

    const singleTrace = new InvocationTrace(store, record({ delivery: DELIVERY_LABEL.SSE, status: 'ACTIVE' }));
    singleTrace.observe(
      chunk({
        parts: [objectOf([['text', value('only chunk')]])],
        usage: usage({ input: 10, output: 50, thoughts: 0, total: 60 }),
      }),
    );
    await singleTrace.finish('SUCCESS', 200, null, null, 0);
    const single = await store.detail(singleTrace.record.id);
    assert.notEqual(single, null);
    assert.equal(tokensPerSecond(single!), null);

    const counts = calculateInvocationCounts([streamed!, synced!, single!]);
    assert.equal(speedSample(single!), null);
    const expected = ((streamSample![0] + syncSample![0]) * 1000) / (streamSample![1] + syncSample![1]);
    assert.ok(Math.abs((counts.averageSpeed ?? 0) - expected) < 1e-9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('调用记录存储上限与运行日志计数随裁剪与重开变化', async () => {
  const invDir = tempDir();
  const logDir = tempDir();
  try {
    let invSettings = config({ retainInvocations: true, invocationDays: 30, invocationLimitMB: 10 });
    const invStore = new InvocationStore(invDir, () => invSettings);
    const now = Date.now();
    const older = record({ id: 'older', startedAt: now, status: 'SUCCESS', error: 'a'.repeat(700_000) });
    const newer = record({ id: 'newer', startedAt: now + 86_400_000, status: 'SUCCESS', error: 'b'.repeat(700_000) });
    await invStore.finish(older);
    await invStore.finish(newer);
    assert.equal(invStore.savedCount, 2);

    invSettings = { ...invSettings, invocationLimitMB: 1 };
    await invStore.prune(now + 86_400_000);
    assert.equal(invStore.savedCount, 1);
    assert.equal(await invStore.detail('older'), null);
    assert.notEqual(await invStore.detail('newer'), null);

    // 超过 invocationLimitMB 的记录不得滞留在 visible / detail 中。
    const oversized = record({
      id: 'oversized',
      startedAt: now + 86_400_000 + 1_000,
      status: 'SUCCESS',
      error: 'c'.repeat(1_200_000),
    });
    await invStore.finish(oversized);
    assert.equal(invStore.savedCount, 1);
    assert.equal(await invStore.detail('oversized'), null);
    assert.equal(
      invStore.visible().some((entry) => entry.id === 'oversized'),
      false,
    );

    const logSettings = config({ retainLogs: true, logDays: 7, logLimitMB: 8 });
    const seededLaunch = now - 60_000;
    writeFileSync(
      join(logDir, `${seededLaunch}-000000000001.jsonl`),
      `${JSON.stringify({ id: 1, timestamp: new Date().toISOString(), level: 'INFO', category: 'Seed', message: 'ok' })}\n{"id":2,"torn":\n`,
    );
    const logs = new RuntimeLogStore(logDir, () => logSettings);
    for (let index = 0; index < 15; index++) logs.log('Test', `entry ${index}`);
    await waitFor(() => logs.savedCount === 16);
    assert.ok(logs.savedBytes > 0);

    const reopened = new RuntimeLogStore(logDir, () => logSettings);
    await waitFor(() => reopened.savedCount === 16);
    await reopened.clear(null, true);
    assert.equal(reopened.savedCount, 0);
    assert.equal(reopened.savedBytes, 0);
  } finally {
    rmSync(invDir, { recursive: true, force: true });
    rmSync(logDir, { recursive: true, force: true });
  }
});
