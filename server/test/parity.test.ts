/**
 * 双端一致性回归测试（移植自 Android 版 ParityRegressionTest.kt）。
 *
 * 相对 Kotlin 版跳过的内容：
 * - visitingLogsExportsAStableCompleteBatchDuringConcurrentWrites：TS 版 RuntimeLogStore 没有
 *   visit（边遍历边导出的稳定批次），整条用例跳过。
 * - visitingArchivedLogsSkipsTornAndRepeatedLines：同样依赖 visit，这里改用等价的 page(launch)
 *   断言“跳过残缺行与重复行”，返回顺序按 TS 实现为 id 降序。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GatewayFailure } from '../src/core/errors.js';
import { at, get, integer, long, objectOf, parseJson, text, value, type JsonValue } from '../src/core/json.js';
import { defaultConfig, GatewayState, QuotaDay, type GatewayConfig, type GatewayPreferences } from '../src/core/state.js';
import { ApiProtocol } from '../src/core/types.js';
import type { CatalogModel, ModelSpec } from '../src/protocol/catalog.js';
import { OutputContinuation, OutputRound } from '../src/protocol/continuation.js';
import { convertRequest, ThoughtSignatures } from '../src/protocol/request.js';
import { ResponseConversion, type OutputEvent } from '../src/protocol/response.js';
import type { GenerationChunk } from '../src/protocol/wireDecoder.js';
import { encodeWire, WIRE_SLOT } from '../src/protocol/wireEncoder.js';
import { RawTrafficStore } from '../src/store/captures.js';
import { InvocationStore } from '../src/store/invocations.js';
import { RuntimeLogStore } from '../src/store/logs.js';
import { newInvocationRecord, type CaptureSummary, type CapturedTraffic, type InvocationRecord } from '../src/store/types.js';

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

function model(name: string, overrides: Partial<CatalogModel> = {}): CatalogModel {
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

function spec(entry: CatalogModel): ModelSpec {
  return { requestId: entry.name, model: entry, thinking: null };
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

test('全部历史包含前一个额度日并可按账号过滤', async () => {
  const dir = tempDir();
  try {
    const settings = config({ invocationDays: 7 });
    const store = new InvocationStore(dir, () => settings);
    const now = Date.now();
    const previousDay = QuotaDay.start(now) - 1;
    const earlier = record({ startedAt: previousDay, accountId: 'a', status: 'ERROR' });
    const today = record({ startedAt: now, accountId: 'b', status: 'SUCCESS' });
    await store.finish(earlier);
    await store.finish(today);

    const reopened = new InvocationStore(dir, () => settings);
    await reopened.prune();
    assert.deepEqual(
      (await reopened.query(0)).map((entry) => entry.id),
      [today.id, earlier.id],
    );
    assert.equal((await reopened.query(0, 'a'))[0]!.id, earlier.id);
    assert.equal((await reopened.query(0, 'a')).length, 1);
    assert.equal((await reopened.query(QuotaDay.start(now)))[0]!.id, today.id);
    assert.equal((await reopened.query(QuotaDay.start(now))).length, 1);
    assert.ok(reopened.savedBytes > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('清除已完成历史后进行中的调用仍可稍后完成', async () => {
  const dir = tempDir();
  try {
    const settings = config();
    const store = new InvocationStore(dir, () => settings);
    const completed = record({ status: 'SUCCESS' });
    const active = record({ status: 'ACTIVE' });
    await store.finish(completed);
    store.publish(active);

    let allowFinish!: () => void;
    const gate = new Promise<void>((resolve) => {
      allowFinish = resolve;
    });
    const pendingFinish = (async () => {
      await gate;
      await store.finish({ ...active, status: 'SUCCESS', outputTokens: 10 });
    })();

    await store.clearCompleted();
    assert.equal(store.savedBytes, 0);
    assert.deepEqual(
      (await store.query(0)).map((entry) => entry.id),
      [active.id],
    );
    assert.equal(await store.detail(completed.id), null);

    allowFinish();
    await pendingFinish;
    assert.equal((await store.recent())[0]!.id, active.id);
    assert.equal((await store.recent()).length, 1);
    assert.equal((await new InvocationStore(dir, () => settings).detail(active.id))?.outputTokens, 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('关闭调用记录保留时只保留内存中的记录', async () => {
  const dir = tempDir();
  try {
    const settings = config({ retainInvocations: false });
    const store = new InvocationStore(dir, () => settings);
    const row = record({ status: 'SUCCESS' });
    await store.finish(row);
    assert.equal((await store.query(0))[0]!.id, row.id);
    assert.equal((await store.query(0)).length, 1);
    assert.equal(store.savedBytes, 0);
    assert.equal((await new InvocationStore(dir, () => settings).query(0)).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('设置重载与重叠编辑被串行化', async () => {
  const existing: GatewayPreferences = { config: config({ apiKey: 'existing-fixture' }), accounts: [], regionPause: null };
  const recovered: GatewayPreferences = { ...existing, config: { ...existing.config, apiKey: 'recovered-fixture' } };
  const written: GatewayPreferences[] = [];
  const state = new GatewayState(existing, (next) => {
    written.push(next);
  });
  let markReading!: () => void;
  const reading = new Promise<void>((resolve) => {
    markReading = resolve;
  });
  let finishReading!: (value: GatewayPreferences) => void;
  const pending = new Promise<GatewayPreferences>((resolve) => {
    finishReading = resolve;
  });
  const reload = state.reload(async () => {
    markReading();
    return pending;
  });
  try {
    await reading;
    let editCompleted = false;
    const edit = state
      .update(true, (current) => ({ ...current, config: { ...current.config, port: 19081 } }))
      .then(() => {
        editCompleted = true;
      });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(editCompleted, false);
    assert.equal(state.snapshot, existing);

    finishReading(recovered);
    await reload;
    await edit;
    assert.equal(state.snapshot.config.apiKey, 'recovered-fixture');
    assert.equal(state.snapshot.config.port, 19081);
    assert.deepEqual(written, [state.snapshot]);
  } finally {
    finishReading(recovered);
  }
});

test('设置重载失败后旧状态仍可写', async () => {
  const initial: GatewayPreferences = { config: config({ apiKey: 'fixture' }), accounts: [], regionPause: null };
  const state = new GatewayState(initial, () => undefined);
  await assert.rejects(async () => {
    await state.reload(() => {
      throw new Error('unavailable');
    });
  });
  assert.equal(state.snapshot, initial);
  await state.update(true, (current) => ({ ...current, config: { ...current.config, port: 19080 } }));
  assert.equal(state.snapshot.config.port, 19080);
  assert.equal(state.snapshot.config.apiKey, 'fixture');
});

test('归档日志分页跳过残缺与重复行', async () => {
  const dir = tempDir();
  try {
    const archivedLaunch = Date.now() - 60_000;
    const first = { id: 1, timestamp: new Date().toISOString(), level: 'INFO', category: 'History', message: 'first' };
    const second = { ...first, id: 2, message: 'second' };
    const third = { ...first, id: 3, message: 'third' };
    writeFileSync(
      join(dir, `${archivedLaunch}-000000000001.jsonl`),
      [JSON.stringify(second), '{torn', JSON.stringify(first), ''].join('\n'),
    );
    writeFileSync(
      join(dir, `${archivedLaunch}-000000000002.jsonl`),
      [JSON.stringify(second), JSON.stringify(third)].join('\n') + '\n',
    );

    const settings = config();
    const store = new RuntimeLogStore(dir, () => settings);
    store.log('Current', 'separate launch');
    const rows = await store.page(archivedLaunch);
    assert.deepEqual(
      rows.map((entry) => entry.id),
      [3, 2, 1],
    );
    assert.deepEqual(
      rows.map((entry) => entry.message),
      ['third', 'second', 'first'],
    );

    await store.clear(archivedLaunch);
    assert.equal(
      (await store.launches()).some((launch) => launch.id === archivedLaunch),
      false,
    );
    const current = await store.page(null);
    assert.equal(current.length, 1);
    assert.equal(current[0]!.message, 'separate launch');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('超大报文不会挤掉已有请求', async () => {
  const dir = tempDir();
  try {
    const settings = config({ saveCaptures: true, captureLimitMB: 1 });
    const store = new RawTrafficStore(dir, () => settings);
    const id = randomUUID();
    const capture = traffic(summary(id, { createdAt: new Date().toISOString() }), { clientRequestBody: 'saved' });
    assert.equal(await store.save(capture), id);

    const tooLarge = traffic(summary(randomUUID()), { clientRequestBody: 'x'.repeat(1024 * 1024) });
    assert.equal(await store.save(tooLarge), null);
    assert.equal((await store.detail(id))?.clientRequestBody, 'saved');
    assert.deepEqual(
      store.summaries().map((entry) => entry.id),
      [id],
    );

    await store.clear();
    assert.equal(await store.detail(id), null);
    assert.equal(readdirSync(dir).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('缺少续写 token 仍视为错误', () => {
  const entry = model('gemini-4-neon', { outputLimit: 65_536, continuationLimit: 1_048_576 });
  const continuation = OutputContinuation.create(entry, []);
  assert.notEqual(continuation, null);
  const round = new OutputRound(continuation, null);
  const processed = round.process(chunk({ finish: 'CONTINUATION' }));
  assert.equal(processed.finish, null);
  assert.throws(
    () => round.next(),
    (error: unknown) => {
      assert.ok(error instanceof GatewayFailure);
      assert.equal(error.status, 502);
      return true;
    },
  );

  continuation!.advance('fixture-checkpoint', { input: 0, output: 500, cached: 0, thoughts: 0, tools: 0, total: 0 });
  const next = continuation!.request([]);
  const nextConfig = at(next, WIRE_SLOT.CONFIG);
  assert.equal(long(at(nextConfig, WIRE_SLOT.MAX_TOKENS)), 65_536);
  assert.equal(text(at(next, WIRE_SLOT.CHECKPOINT)), 'fixture-checkpoint');
  assert.equal(integer(at(nextConfig, WIRE_SLOT.CONTINUE_OUTPUT)), 1);
});

test('OpenAI 空 max_completion_tokens 回退到旧上限', () => {
  const entry = model('gemini-4-neon');
  const request = parseJson(
    '{"messages":[{"role":"user","content":"test"}],"max_completion_tokens":null,"max_tokens":8192}',
  ) as { [key: string]: JsonValue };
  const output = convertRequest(ApiProtocol.OPENAI, request, spec(entry), new ThoughtSignatures());
  const encoded = encodeWire(output, entry.name);
  assert.equal(integer(at(at(encoded, WIRE_SLOT.CONFIG), WIRE_SLOT.MAX_TOKENS)), 8192);
});

test('无显式 finish 的 OpenAI 工具调用保留其签名', async () => {
  const entry = model('gemini-4-neon');
  const cache = new ThoughtSignatures();
  const conversion = new ResponseConversion(ApiProtocol.OPENAI, spec(entry), true, false, false, false, cache);
  const call = objectOf([
    ['name', value('lookup')],
    ['id', value('call_fixture')],
    ['args', objectOf([['term', value('fixture')]])],
  ]);
  const frames: OutputEvent[] = [];
  const emit = (event: OutputEvent): void => {
    frames.push(event);
  };
  await conversion.accept(
    chunk({ parts: [objectOf([['functionCall', call], ['thoughtSignature', value('fixture-signature')]])] }),
    emit,
  );
  await conversion.finish(emit);

  const finishReasons = frames
    .map((event) => text(get(at(get(event.body, 'choices'), 0), 'finish_reason')))
    .filter((reason): reason is string => reason !== null);
  assert.deepEqual(finishReasons, ['tool_calls']);
  assert.equal(cache.get(entry.name, 'call_fixture'), null);
  conversion.commitSignatures();
  assert.equal(cache.get(entry.name, 'call_fixture'), 'fixture-signature');
  assert.equal(cache.get('gemini-4-carbon', 'call_fixture'), null);
});
