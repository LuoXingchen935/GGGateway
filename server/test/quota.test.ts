/**
 * ModelQuotaStoreTest（Kotlin，597 行）的 Node.js 移植，验证 src/store/quota.ts。
 *
 * 移植说明：
 * - 没有需要跳过的用例或断言：Kotlin 测试引用的 ModelQuotaStore / Catalog / InvocationStore / InvocationTrace /
 *   GatewayState / QuotaDay / GenerationChunk 等符号在 TS 中都有对应实现。
 * - Kotlin `Long` ⇔ JS number；`Long.MAX_VALUE` 用 `Number.MAX_SAFE_INTEGER` 表示。
 * - 行统计上的派生属性在 TS 中是导出函数：isRestricted → rowIsRestricted()、urgency → rowUrgency()、
 *   effectiveTokenRatio → rowEffectiveTokenRatio()；账号统计的 isRestricted 用 `restriction !== 'NONE'`。
 * - `ModelQuotaStore()` 无参构造 ⇔ `new ModelQuotaStore(null)`；`accountStat(...)` 位置参数 ⇔ 具名参数对象。
 * - TS 的 `newInvocationRecord()` 默认 id 为空串（Kotlin 默认随机 UUID），落盘场景显式传入唯一 id。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { objectOf, value } from '../src/core/json.js';
import { defaultConfig, GatewayState, newAccount, QuotaDay, type Account } from '../src/core/state.js';
import { AccountTier, RoutingStrategy } from '../src/core/types.js';
import { Catalog, type CatalogModel } from '../src/protocol/catalog.js';
import type { GenerationChunk, Usage } from '../src/protocol/wireDecoder.js';
import { InvocationStore, InvocationTrace } from '../src/store/invocations.js';
import {
  ModelQuotaCap,
  ModelQuotaStore,
  rowEffectiveTokenRatio,
  rowIsRestricted,
  rowUrgency,
  type ModelCycleUsage,
  type ModelQuotaRowStat,
} from '../src/store/quota.js';
import { newInvocationRecord, type QuotaAttempt } from '../src/store/types.js';

type UsageByAccount = Record<string, Record<string, ModelCycleUsage>>;

/** 按 Kotlin Account 的默认参数构造账号。 */
function account(id: string, overrides: Partial<Account> = {}): Account {
  return { ...newAccount(id, []), id, label: '账号', enabled: true, signedIn: false, ...overrides };
}

/** 按 Kotlin CatalogModel 的默认参数构造目录模型。 */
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

/** 按 Kotlin ModelCycleUsage 的默认参数构造周期用量。 */
function cycleUsage(overrides: Partial<ModelCycleUsage> = {}): ModelCycleUsage {
  return {
    calls: 0,
    tokens: 0,
    hitRequestLimit: false,
    hitTokenLimit: false,
    lastSuccessAt: null,
    lastRequestLimitAt: null,
    lastTokenLimitAt: null,
    lastKnownLabel: '',
    lastKnownTier: AccountTier.UNKNOWN,
    lastTierAt: null,
    ...overrides,
  };
}

/** 按 Kotlin QuotaAttempt 的默认参数构造配额尝试。 */
function attempt(accountId: string, upstreamModel: string, overrides: Partial<QuotaAttempt> = {}): QuotaAttempt {
  return {
    accountId,
    upstreamModel,
    accountLabel: '',
    tier: AccountTier.UNKNOWN,
    startedAt: null,
    countedCall: false,
    tokens: 0,
    hitRequestLimit: false,
    hitTokenLimit: false,
    ...overrides,
  };
}

function cooldown(until: number, reason: string): { until: number; reason: string } {
  return { until, reason };
}

function quotaCap(maxRequests: number, maxTokens: number): ModelQuotaCap {
  return { maxRequests, maxTokens };
}

/** 对应 Kotlin 的 `rows.single()`。 */
function singleRow(rows: ModelQuotaRowStat[]): ModelQuotaRowStat {
  assert.equal(rows.length, 1);
  return rows[0];
}

/** 对应 Kotlin 的 `rows.first { it.upstreamModel == ... }`。 */
function rowOf(rows: ModelQuotaRowStat[], upstreamModel: string): ModelQuotaRowStat {
  const index = rows.findIndex((row) => row.upstreamModel === upstreamModel);
  assert.notEqual(index, -1);
  return rows[index];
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

function wireUsage(total: number): Usage {
  return { input: 0, output: 0, cached: 0, thoughts: 0, tools: 0, total };
}

test('提前 429、跨指标 429 与超预设未 429 之间的配额守恒', () => {
  const store = new ModelQuotaStore(null);
  const now = 1_796_150_000_000;
  const until = now + 3_600_000;

  const accEarly429 = account('a1', {
    label: '提前429',
    signedIn: true,
    tier: AccountTier.PRO,
    cooldowns: { 'gemini-4-neon': cooldown(until, '日请求额度已用尽') },
  });
  const accTok429 = account('a2', {
    label: 'Token429',
    signedIn: true,
    tier: AccountTier.PRO,
    cooldowns: { 'gemini-4-neon': cooldown(until, '日 token 额度已用尽') },
  });
  const accOverCap = account('a3', { label: '超预设未429', signedIn: true, tier: AccountTier.PRO });
  const accHealthy = account('a4', { label: '正常账号', signedIn: true, tier: AccountTier.PRO });

  const usageByAccount = {
    [accEarly429.id]: { 'gemini-4-neon': cycleUsage({ calls: 12, tokens: 900_000 }) },
    [accTok429.id]: { 'gemini-4-neon': cycleUsage({ calls: 19, tokens: 15_000_000 }) },
    [accOverCap.id]: { 'gemini-4-neon': cycleUsage({ calls: 68, tokens: 2_800_000 }) },
    [accHealthy.id]: { 'gemini-4-neon': cycleUsage({ calls: 20, tokens: 1_200_000 }) },
  };

  const accounts = [accEarly429, accTok429, accOverCap, accHealthy];
  const { used } = store.computeModelStats({
    models: ['gemini-4-neon'],
    accounts,
    usageByAccount,
    period: 'CURRENT',
    scopedAccountId: null,
    now,
  });
  const poolRow = singleRow(used);
  assert.equal(poolRow.capRequests, 200);
  assert.equal(poolRow.remainingRequests, 30);
  assert.equal(poolRow.capRequests, poolRow.solidRequests + poolRow.lockedRequests + poolRow.remainingRequests);
  assert.equal(rowIsRestricted(poolRow), false);

  const overSingle = store.accountStat({
    account: accOverCap,
    upstreamModel: 'gemini-4-neon',
    usage: usageByAccount[accOverCap.id]?.['gemini-4-neon'],
    period: 'CURRENT',
    now,
  });
  assert.equal(overSingle.restriction !== 'NONE', false);
  assert.ok(overSingle.overCapWithoutRestriction);
  assert.equal(overSingle.remainingRequests, 0);
  assert.equal(overSingle.lockedRequests, 0);
  assert.equal(overSingle.solidRequests, 50);
});

test('导入预览、应用覆盖与磁盘持久化', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-quota-'));
  try {
    const file = join(dir, 'model-quotas.json');
    const store = new ModelQuotaStore(file);
    assert.equal(store.sourceLabel, '默认');

    const json = `{
                  "version": 1,
                  "tiers": {
                    "Pro": {
                      "pg-gemini-4-neon": { "maxRequests": 220, "maxTokens": 6000000 }
                    }
                  }
                }`;
    const preview = store.previewImport(json);
    assert.equal(preview.changes.length, 2);
    store.applyImport(preview);
    assert.equal(store.sourceLabel, '自定义');
    assert.ok(store.isModified('gemini-4-neon', AccountTier.PRO));
    assert.deepEqual(store.cap('pg-gemini-4-neon-xhigh', AccountTier.PRO), quotaCap(220, 6_000_000));

    store.setCap(quotaCap(250, 6_000_000), 'gemini-4-neon', AccountTier.PRO);
    assert.ok(store.isModified('gemini-4-neon', AccountTier.PRO));
    assert.equal(store.sourceLabel, '自定义');

    const reloaded = new ModelQuotaStore(file);
    assert.equal(reloaded.cap('gemini-4-neon', AccountTier.PRO).maxRequests, 250);

    reloaded.restoreDefault('gemini-4-neon', AccountTier.PRO);
    assert.equal(reloaded.isModified('gemini-4-neon', AccountTier.PRO), false);
    assert.deepEqual(reloaded.cap('gemini-4-neon', AccountTier.PRO), quotaCap(50, 15_000_000));
    assert.deepEqual(reloaded.cap('pg-gemini-4-neon-xhigh', AccountTier.ULTRA), quotaCap(100, 15_000_000));
    assert.deepEqual(reloaded.cap('gemini-4-carbon', AccountTier.ULTRA), quotaCap(150, 20_000_000));
    assert.deepEqual(reloaded.cap('gemini-4-argon', AccountTier.ULTRA), ModelQuotaCap.UNKNOWN);
    assert.deepEqual(reloaded.cap('gemini-4-neon', AccountTier.FREE), quotaCap(0, 0));
    assert.deepEqual(reloaded.cap('gemini-4-carbon', AccountTier.PRO), quotaCap(0, 0));
    assert.equal(reloaded.sourceLabel, '默认');

    reloaded.restoreAllDefaults();
    assert.equal(reloaded.sourceLabel, '默认');
    assert.equal(reloaded.cap('gemini-4-neon', AccountTier.PRO).maxRequests, 50);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('停用与不可用账号不计入本周期，同时保留上一周期', () => {
  const store = new ModelQuotaStore(null);
  const disabledFree = account('f1', { label: '停用Free', enabled: false, signedIn: true, tier: AccountTier.FREE });
  const activeFree = account('f2', {
    label: '正常Free',
    enabled: true,
    signedIn: true,
    tier: AccountTier.FREE,
    models: [model('gemini-4-neon', { minimumTier: AccountTier.PRO })],
  });
  const catalog = Catalog.merge([activeFree]);

  const { unused: unusedAllDisabled } = store.computeModelStats({
    models: ['gemini-4-neon'],
    accounts: [disabledFree],
    usageByAccount: {},
    period: 'CURRENT',
    scopedAccountId: null,
  });
  assert.equal(rowOf(unusedAllDisabled, 'gemini-4-neon').remainingRequests, 0);

  const { unused: unusedIneligible } = store.computeModelStats({
    models: ['gemini-4-neon'],
    catalog,
    accounts: [activeFree],
    usageByAccount: {},
    period: 'CURRENT',
    scopedAccountId: null,
  });
  assert.equal(rowOf(unusedIneligible, 'gemini-4-neon').remainingRequests, 0);

  const prevUsage = {
    [disabledFree.id]: { 'gemini-4-neon': cycleUsage({ calls: 7, tokens: 10_000 }) },
    [activeFree.id]: { 'gemini-4-neon': cycleUsage({ calls: 3, tokens: 5_000 }) },
  };
  const { used: prevUsed } = store.computeModelStats({
    models: ['gemini-4-neon'],
    accounts: [disabledFree, activeFree],
    usageByAccount: prevUsage,
    period: 'PREVIOUS',
    scopedAccountId: null,
  });
  assert.equal(singleRow(prevUsed).calls, 10);
});

test('临时 500 冷却、故障转移尝试、未知模型、导出与写盘失败回滚', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-quota-'));
  try {
    const now = 1_796_150_000_000;
    const store = new ModelQuotaStore(null);
    const acc500 = account('a500', {
      label: '500临时',
      enabled: true,
      signedIn: true,
      tier: AccountTier.FREE,
      cooldowns: { 'gemini-4-hydrogen': cooldown(now + 15_000, '上游服务异常 (HTTP 500)') },
    });
    const stat500 = store.accountStat({ account: acc500, upstreamModel: 'gemini-4-hydrogen', usage: null, period: 'CURRENT', now });
    assert.equal(stat500.restriction !== 'NONE', false);
    assert.equal(stat500.remainingRequests, 50);
    assert.equal(
      store.accountStat({ account: acc500, upstreamModel: 'gemini-4-neon', usage: null, period: 'CURRENT', now }).remainingRequests,
      0,
    );

    const preview = store.previewImport('{"tiers":{"Free":{"pg-gemini-future-x":{"maxRequests":12345,"maxTokens":999999}}}}');
    store.applyImport(preview);
    const exported = store.exportJson(['gemini-4-neon']);
    assert.ok(exported.includes('pg-gemini-future-x'));
    assert.ok(exported.includes('12345'));

    const failoverRecord = newInvocationRecord({
      accountId: 'accB',
      model: 'pg-gemini-4-neon',
      upstreamModel: 'gemini-4-neon',
      status: 'SUCCESS',
      httpStatus: 200,
      quotaAttempts: [
        attempt('accA', 'gemini-4-neon', { countedCall: false, tokens: 0, hitRequestLimit: true }),
        attempt('accB', 'gemini-4-neon', { countedCall: true, tokens: 550 }),
      ],
    });
    const local502Record = newInvocationRecord({
      accountId: 'accB',
      model: 'pg-gemini-4-neon',
      upstreamModel: 'gemini-4-neon',
      status: 'ERROR',
      httpStatus: 502,
      quotaAttempts: [],
    });
    const aggregated = ModelQuotaStore.aggregateUsage([failoverRecord, local502Record]);
    assert.equal(aggregated['accA']?.['gemini-4-neon']?.calls, 0);
    assert.equal(aggregated['accA']?.['gemini-4-neon']?.hitRequestLimit, true);
    assert.equal(aggregated['accB']?.['gemini-4-neon']?.calls, 1);
    assert.equal(aggregated['accB']?.['gemini-4-neon']?.tokens, 550);

    // 把存储指向一个已存在的目录会让写盘失败，内存状态保持不变。
    const directoryAsFile = join(dir, 'unwritable-dir');
    mkdirSync(directoryAsFile);
    const failingStore = new ModelQuotaStore(directoryAsFile);
    assert.throws(() => failingStore.setCap(quotaCap(452, 4_000_000), 'gemini-4-neon', AccountTier.PRO));
    assert.equal(failingStore.cap('gemini-4-neon', AccountTier.PRO).maxRequests, 50);

    // 1. 导入的未知模型 `pg-gemini-future-x` 不会在配额列表里报出 12,345 次可用调用。
    const { unused: unusedWithUnknown } = store.computeModelStats({
      models: ['gemini-4-neon'],
      catalog: Catalog.merge([acc500]),
      accounts: [acc500],
      usageByAccount: {},
      period: 'CURRENT',
      scopedAccountId: null,
      now,
    });
    assert.equal(
      unusedWithUnknown.some((row) => row.upstreamModel === 'gemini-future-x'),
      false,
    );
    assert.equal(
      store.accountStat({ account: acc500, upstreamModel: 'gemini-future-x', usage: null, period: 'CURRENT', now }).remainingRequests,
      0,
    );

    // 2. 删除账号 A 之后本周期调用数仍然保留（7 + 3 = 10），即使账号列表被清空。
    const curUsage = {
      deletedA: { 'gemini-4-neon': cycleUsage({ calls: 7, tokens: 700 }) },
      [acc500.id]: { 'gemini-4-neon': cycleUsage({ calls: 3, tokens: 300 }) },
    };
    const { used: curUsedAfterDelete } = store.computeModelStats({
      models: ['gemini-4-neon'],
      accounts: [acc500],
      usageByAccount: curUsage,
      period: 'CURRENT',
      scopedAccountId: null,
      now,
    });
    assert.equal(singleRow(curUsedAfterDelete).calls, 10);
    const { used: curUsedWhenEmptyAccounts } = store.computeModelStats({
      models: ['gemini-4-neon'],
      accounts: [],
      usageByAccount: curUsage,
      period: 'CURRENT',
      scopedAccountId: null,
      now,
    });
    assert.equal(singleRow(curUsedWhenEmptyAccounts).calls, 10);

    // 3. 请求 + token 双冷却在本周期同时标记，两个 Long.MAX_VALUE 账号折算下来约为 50%（0.5）。
    store.setCap(quotaCap(100, Number.MAX_SAFE_INTEGER), 'gemini-4-hydrogen', AccountTier.FREE);
    const accDualMax = account('aMax', {
      label: '双限极值',
      enabled: true,
      signedIn: true,
      tier: AccountTier.FREE,
      cooldowns: { 'gemini-4-hydrogen': cooldown(now + 3_600_000, '日请求额度已用尽 · 日 token 额度已用尽') },
    });
    assert.equal(
      store.accountStat({ account: accDualMax, upstreamModel: 'gemini-4-hydrogen', usage: null, period: 'CURRENT', now }).restriction,
      'BOTH',
    );
    const { used: hugeRows } = store.computeModelStats({
      models: ['gemini-4-hydrogen'],
      accounts: [accDualMax, acc500],
      usageByAccount: { [acc500.id]: { 'gemini-4-hydrogen': cycleUsage({ calls: 1, tokens: 30 }) } },
      period: 'CURRENT',
      scopedAccountId: null,
      now,
    });
    assert.ok(Math.abs(rowEffectiveTokenRatio(singleRow(hugeRows)) - 0.5) <= 0.001);

    // 4. 已删除的 Ultra 账号在上一周期保留 Ultra 上限（氢模型 150 + 50 = 200），并且支持单账号视图。
    store.restoreDefault('gemini-4-hydrogen', AccountTier.FREE);
    const prevDeletedUsage = {
      deletedUltra: {
        'gemini-4-hydrogen': cycleUsage({ calls: 7, tokens: 1_000, lastKnownLabel: '已删Ultra', lastKnownTier: AccountTier.ULTRA }),
      },
      [acc500.id]: {
        'gemini-4-hydrogen': cycleUsage({ calls: 3, tokens: 500, lastKnownLabel: '正常Free', lastKnownTier: AccountTier.FREE }),
      },
    };
    const { used: prevPool } = store.computeModelStats({
      models: ['gemini-4-hydrogen'],
      accounts: [acc500],
      usageByAccount: prevDeletedUsage,
      period: 'PREVIOUS',
      scopedAccountId: null,
      now,
    });
    assert.equal(singleRow(prevPool).calls, 10);
    assert.equal(singleRow(prevPool).capRequests, 200);
    const { used: prevSingleDeleted } = store.computeModelStats({
      models: ['gemini-4-hydrogen'],
      accounts: [acc500],
      usageByAccount: prevDeletedUsage,
      period: 'PREVIOUS',
      scopedAccountId: 'deletedUltra',
      now,
    });
    assert.ok(singleRow(prevSingleDeleted).isSingleAccount);
    assert.equal(singleRow(prevSingleDeleted).calls, 7);
    assert.equal(singleRow(prevSingleDeleted).capRequests, 150);

    // A 今天从 ULTRA 降级到 FREE，上一周期仍然保留 150 + 50 = 200。
    const downgradedA = account('deletedUltra', { label: '降级A', enabled: true, signedIn: true, tier: AccountTier.FREE });
    const { used: prevAfterDowngrade } = store.computeModelStats({
      models: ['gemini-4-hydrogen'],
      accounts: [downgradedA, acc500],
      usageByAccount: prevDeletedUsage,
      period: 'PREVIOUS',
      scopedAccountId: null,
      now,
    });
    assert.equal(singleRow(prevAfterDowngrade).calls, 10);
    assert.equal(singleRow(prevAfterDowngrade).capRequests, 200);

    // 没有重置时间的日 429 在 t + 61s 仍然受限且 retryableAfterLimit == true，直到被清除或成功。
    const unrecUsage = cycleUsage({ calls: 0, tokens: 0, hitRequestLimit: true, lastRequestLimitAt: now });
    const stat61s = store.accountStat({
      account: acc500,
      upstreamModel: 'gemini-4-hydrogen',
      usage: unrecUsage,
      period: 'CURRENT',
      now: now + 61_000,
    });
    assert.equal(stat61s.remainingRequests, 0);
    assert.equal(stat61s.restriction, 'REQUESTS');
    assert.ok(stat61s.retryableAfterLimit);
    const statCleared = store.accountStat({
      account: { ...acc500, cooldownClearedAt: now + 65_000 },
      upstreamModel: 'gemini-4-hydrogen',
      usage: unrecUsage,
      period: 'CURRENT',
      now: now + 66_000,
    });
    assert.equal(statCleared.remainingRequests, 50);
    assert.equal(statCleared.retryableAfterLimit, false);

    // 乱序并发：较晚发起的请求上记录的较早 429 不会覆盖更新的 200 成功。
    const recSuccessStartedEarlier = newInvocationRecord({
      id: 'conc-ok',
      startedAt: now + 10_000,
      accountId: acc500.id,
      model: 'pg-gemini-4-hydrogen',
      upstreamModel: 'gemini-4-hydrogen',
      status: 'SUCCESS',
      httpStatus: 200,
      quotaAttempts: [attempt(acc500.id, 'gemini-4-hydrogen', { startedAt: now + 120_000, countedCall: true, tokens: 100 })],
    });
    const rec429StartedLater = newInvocationRecord({
      id: 'conc-429',
      startedAt: now + 20_000,
      accountId: acc500.id,
      model: 'pg-gemini-4-hydrogen',
      upstreamModel: 'gemini-4-hydrogen',
      status: 'ERROR',
      httpStatus: 429,
      quotaAttempts: [attempt(acc500.id, 'gemini-4-hydrogen', { startedAt: now + 25_000, countedCall: false, hitRequestLimit: true })],
    });
    const concUsage = ModelQuotaStore.aggregateUsage([recSuccessStartedEarlier, rec429StartedLater]);
    const concStat = store.accountStat({
      account: acc500,
      upstreamModel: 'gemini-4-hydrogen',
      usage: concUsage[acc500.id]?.['gemini-4-hydrogen'],
      period: 'CURRENT',
      now: now + 130_000,
    });
    assert.equal(concStat.calls, 1);
    assert.equal(concStat.remainingRequests, 49);

    // 跨模型历史等级：A 昨天以 ULTRA 用了 Flash，今天降级为 FREE -> 昨天氢模型上限仍是 200。
    const crossModelPrevUsage: UsageByAccount = {
      [downgradedA.id]: {
        'gemini-3.8-flash': cycleUsage({ calls: 2, tokens: 100, lastKnownLabel: '降级A', lastKnownTier: AccountTier.ULTRA }),
      },
      [acc500.id]: {
        'gemini-4-hydrogen': cycleUsage({ calls: 10, tokens: 500, lastKnownLabel: '正常Free', lastKnownTier: AccountTier.FREE }),
      },
    };
    const { used: crossModelPrevRows } = store.computeModelStats({
      models: ['gemini-4-hydrogen'],
      accounts: [downgradedA, acc500],
      usageByAccount: crossModelPrevUsage,
      period: 'PREVIOUS',
      scopedAccountId: null,
      now,
    });
    assert.equal(rowOf(crossModelPrevRows, 'gemini-4-hydrogen').capRequests, 200);

    // 同周期内中途升级：A 先以 FREE 调 Flash，随后升级为 ULTRA 调 Carbon -> 未使用的氢模型按 ULTRA 算（150 + 50 = 200）。
    const midCycleUpgradeRecords = [
      newInvocationRecord({
        id: 'mid-free',
        startedAt: now + 10_000,
        accountId: downgradedA.id,
        tier: AccountTier.FREE,
        model: 'pg-gemini-3.8-flash',
        upstreamModel: 'gemini-3.8-flash',
        status: 'SUCCESS',
        httpStatus: 200,
        quotaAttempts: [
          attempt(downgradedA.id, 'gemini-3.8-flash', { tier: AccountTier.FREE, startedAt: now + 10_000, countedCall: true, tokens: 50 }),
        ],
      }),
      newInvocationRecord({
        id: 'mid-ultra',
        startedAt: now + 60_000,
        accountId: downgradedA.id,
        tier: AccountTier.ULTRA,
        model: 'pg-gemini-4-carbon',
        upstreamModel: 'gemini-4-carbon',
        status: 'SUCCESS',
        httpStatus: 200,
        quotaAttempts: [
          attempt(downgradedA.id, 'gemini-4-carbon', { tier: AccountTier.ULTRA, startedAt: now + 60_000, countedCall: true, tokens: 80 }),
        ],
      }),
    ];
    const midCycleUsage = ModelQuotaStore.aggregateUsage(midCycleUpgradeRecords);
    const { unused: midCycleUnusedRows } = store.computeModelStats({
      models: ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-4-carbon'],
      accounts: [downgradedA, acc500],
      usageByAccount: midCycleUsage,
      period: 'PREVIOUS',
      scopedAccountId: null,
      now: now + 120_000,
    });
    assert.equal(rowOf(midCycleUnusedRows, 'gemini-4-hydrogen').capRequests, 200);

    // 5. 1 天保留期与跨天（121 分钟）请求在磁盘清理后仍存在，并且与按尝试的 queryRange 一致。
    const resetMs = QuotaDay.start(Date.now());
    const prevResetMs = QuotaDay.previousStart(Date.now());
    const storeDir = join(dir, 'inv-trace');
    const invStore = new InvocationStore(storeDir, () => ({ ...defaultConfig(), retainInvocations: true, invocationDays: 1 }));
    let wall = resetMs - 121 * 60_000;
    const trace = new InvocationTrace(
      invStore,
      newInvocationRecord({
        id: 'inv-cross-boundary',
        startedAt: wall,
        model: 'pg-gemini-4-neon',
        upstreamModel: 'gemini-4-neon',
        status: 'ACTIVE',
      }),
    );
    trace.wallClockMs = () => wall;
    trace.enableQuotaTracking();
    trace.select(account('accA', { label: 'A', tier: AccountTier.ULTRA }), RoutingStrategy.STICKY);
    trace.recordDailyQuotaHit({
      accountId: 'accA',
      upstreamModel: 'gemini-4-neon',
      hitRequests: true,
      hitTokens: false,
      accountLabel: 'A',
      tier: AccountTier.ULTRA,
    });
    wall = resetMs + 2_000;
    trace.select(account('accB', { label: 'B', tier: AccountTier.FREE }), RoutingStrategy.STICKY);
    trace.recordUpstreamCallAccepted('accB', 'gemini-4-neon', 'B', AccountTier.FREE);
    trace.observe(chunk({ parts: [objectOf([['text', value('ok')]])], finish: 'STOP', usage: wireUsage(550) }));
    await trace.finish('SUCCESS', 200, null, null, 0);

    const savedRec = await invStore.detail(trace.record.id);
    assert.notEqual(savedRec, null);
    const savedId = savedRec!.id;
    const queriedCurrB = await invStore.queryRange(resetMs, Number.MAX_SAFE_INTEGER, 'accB');
    assert.deepEqual(
      queriedCurrB.map((item) => item.id),
      [savedId],
    );
    const queriedPrevA = await invStore.queryRange(prevResetMs, resetMs, 'accA');
    assert.deepEqual(
      queriedPrevA.map((item) => item.id),
      [savedId],
    );
    const queriedPrevB = await invStore.queryRange(prevResetMs, resetMs, 'accB');
    assert.ok(queriedPrevB.length === 0);
    const queriedCurrA = await invStore.queryRange(resetMs, Number.MAX_SAFE_INTEGER, 'accA');
    assert.ok(queriedCurrA.length === 0);

    // 故障转移最终在 B 上以 503 结束：A 撞到日 429 后切到 B，B 以 503 失败 -> queryRange 对 A 和 B 都能查到记录。
    let wall2 = resetMs + 10_000;
    const trace503 = new InvocationTrace(
      invStore,
      newInvocationRecord({
        id: 'inv-failover-503',
        startedAt: wall2,
        model: 'pg-gemini-4-neon',
        upstreamModel: 'gemini-4-neon',
        status: 'ACTIVE',
      }),
    );
    trace503.wallClockMs = () => wall2;
    trace503.enableQuotaTracking();
    trace503.select(account('failA', { label: 'A' }), RoutingStrategy.STICKY);
    trace503.recordDailyQuotaHit({ accountId: 'failA', upstreamModel: 'gemini-4-neon', hitRequests: true, hitTokens: false });
    wall2 = resetMs + 11_000;
    trace503.select(account('failB', { label: 'B' }), RoutingStrategy.STICKY);
    await trace503.finish('ERROR', 503, 'Service Unavailable', null, 0);
    assert.equal((await invStore.queryRange(resetMs, Number.MAX_SAFE_INTEGER, 'failA')).length, 1);
    assert.equal((await invStore.queryRange(resetMs, Number.MAX_SAFE_INTEGER, 'failB')).length, 1);
    const failUsage = ModelQuotaStore.aggregateUsage(await invStore.queryRange(resetMs, Number.MAX_SAFE_INTEGER, 'failB'), resetMs);
    assert.equal(failUsage['failB']?.['gemini-4-neon']?.calls ?? 0, 0);

    const prevWindow = ModelQuotaStore.aggregateUsage(queriedPrevA, prevResetMs, resetMs);
    const currWindow = ModelQuotaStore.aggregateUsage(queriedCurrB, resetMs, Number.MAX_SAFE_INTEGER);
    assert.equal(prevWindow['accA']?.['gemini-4-neon']?.hitRequestLimit, true);
    assert.equal(prevWindow['accA']?.['gemini-4-neon']?.lastKnownTier, AccountTier.ULTRA);
    assert.equal(prevWindow['accB']?.['gemini-4-neon'] ?? null, null);
    assert.equal(currWindow['accB']?.['gemini-4-neon']?.calls, 1);
    assert.equal(currWindow['accB']?.['gemini-4-neon']?.tokens, 550);

    // 6. GatewayState 在 persist == false 时跳过落盘（用于纯成功/失败计数）。
    let persistedWrites = 0;
    const state = new GatewayState(
      { config: defaultConfig(), accounts: [account('p1', { label: 'P', signedIn: true })], regionPause: null },
      () => {
        persistedWrites += 1;
      },
    );
    await state.updateAccount('p1', null, false, (item) => ({ ...item, successes: item.successes + 1 }));
    assert.equal(state.account('p1')?.successes, 1);
    assert.equal(persistedWrites, 0);
    await state.updateAccount('p1', null, true, (item) => ({
      ...item,
      cooldowns: { 'gemini-4-neon': cooldown(now + 60_000, '429') },
    }));
    assert.equal(persistedWrites, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('未知配额聚合、排序、受限与导入导出', () => {
  const store = new ModelQuotaStore(null);
  const now = 1_796_150_000_000;

  for (const modelName of ['gemma-4-26b-a4b-it', 'gemma-4-31b-it', 'gemini-robotics-er-2-preview', 'gemini-5-unmeasured']) {
    for (const tier of [AccountTier.FREE, AccountTier.PRO, AccountTier.ULTRA]) {
      assert.deepEqual(store.cap(modelName, tier), ModelQuotaCap.UNKNOWN);
    }
  }

  const modelsList = [
    model('gemini-robotics-er-2-preview', { displayName: 'Robotics' }),
    model('gemini-3.8-flash', { displayName: 'Flash' }),
  ];
  const accUltra = account('u1', { label: '主力Ultra', enabled: true, signedIn: true, tier: AccountTier.ULTRA, models: modelsList });
  const accFreeRestricted = account('f1', {
    label: '受限Free',
    enabled: true,
    signedIn: true,
    tier: AccountTier.FREE,
    models: modelsList,
    cooldowns: { 'gemini-robotics-er-2-preview': cooldown(now + 3_600_000, '日请求额度已用尽') },
  });
  const accounts = [accUltra, accFreeRestricted];
  const catalog = Catalog.merge(accounts);
  const usageByAccount: UsageByAccount = {
    [accUltra.id]: {
      'gemini-robotics-er-2-preview': cycleUsage({ calls: 3_876, tokens: 52_542_609 }),
      'gemini-3.8-flash': cycleUsage({ calls: 30, tokens: 1_000_000 }),
    },
    [accFreeRestricted.id]: {
      'gemini-robotics-er-2-preview': cycleUsage({ calls: 20, tokens: 410_000 }),
    },
  };

  const { used } = store.computeModelStats({
    models: ['gemini-robotics-er-2-preview', 'gemini-3.8-flash'],
    catalog,
    accounts,
    usageByAccount,
    period: 'CURRENT',
    scopedAccountId: null,
    now,
  });
  assert.deepEqual(
    used.map((row) => row.upstreamModel),
    ['gemini-3.8-flash', 'gemini-robotics-er-2-preview'],
  );

  const robRow = rowOf(used, 'gemini-robotics-er-2-preview');
  assert.equal(rowIsRestricted(robRow), false);
  assert.equal(robRow.calls, 3_896);
  assert.equal(robRow.capRequests, -1);
  assert.equal(robRow.capTokens, -1);
  assert.equal(robRow.remainingRequests, -1);
  assert.equal(rowUrgency(robRow), 0);

  const freeStatIndex = robRow.perAccount.findIndex((item) => item.accountId === accFreeRestricted.id);
  assert.notEqual(freeStatIndex, -1);
  const freeStat = robRow.perAccount[freeStatIndex];
  assert.ok(freeStat.restriction !== 'NONE');
  assert.equal(freeStat.remainingRequests, 0);
  assert.equal(freeStat.capRequests, -1);

  // 全部受限 -> 排在最前，remaining = 0 且 capRequests = -1。
  const onlyRestrictedCatalog = Catalog.merge([accFreeRestricted]);
  const { used: allRestrUsed } = store.computeModelStats({
    models: ['gemini-robotics-er-2-preview', 'gemini-3.8-flash'],
    catalog: onlyRestrictedCatalog,
    accounts: [accFreeRestricted],
    usageByAccount,
    period: 'CURRENT',
    scopedAccountId: null,
    now,
  });
  assert.ok(allRestrUsed.length > 0);
  const firstRestr = allRestrUsed[0];
  assert.equal(firstRestr.upstreamModel, 'gemini-robotics-er-2-preview');
  assert.ok(rowIsRestricted(firstRestr));
  assert.equal(firstRestr.remainingRequests, 0);
  assert.equal(firstRestr.capRequests, -1);

  store.setCap(quotaCap(500, 10_000_000), 'gemini-robotics-er-2-preview', AccountTier.ULTRA);
  assert.ok(store.isModified('gemini-robotics-er-2-preview', AccountTier.ULTRA));

  const preview = store.previewImport('{"tiers":{"Ultra":{"pg-gemini-robotics-er-2-preview":{"maxRequests":null,"maxTokens":-1}}}}');
  assert.equal(preview.changes.length, 2);
  store.applyImport(preview);
  assert.equal(store.isModified('gemini-robotics-er-2-preview', AccountTier.ULTRA), false);
  assert.deepEqual(store.cap('gemini-robotics-er-2-preview', AccountTier.ULTRA), ModelQuotaCap.UNKNOWN);

  // 1. 健康的 accUltra 单账号视图不会把只在别的账号上受限的零调用模型拉进已用列表。
  const zeroCallRestrictedFree = account('f-zero', {
    label: '零调用受限Free',
    enabled: true,
    signedIn: true,
    tier: AccountTier.FREE,
    models: [model('gemini-robotics-er-2-preview', { displayName: 'Robotics' })],
    cooldowns: { 'gemini-robotics-er-2-preview': cooldown(now + 3_600_000, '日请求额度已用尽') },
  });
  const { used: singleUsed, unused: singleUnused } = store.computeModelStats({
    models: ['gemini-robotics-er-2-preview'],
    catalog: Catalog.merge([accUltra, zeroCallRestrictedFree]),
    accounts: [accUltra, zeroCallRestrictedFree],
    usageByAccount: {},
    period: 'CURRENT',
    scopedAccountId: accUltra.id,
    now,
  });
  assert.ok(singleUsed.length === 0);
  assert.ok(singleUnused.some((row) => row.upstreamModel === 'gemini-robotics-er-2-preview'));

  // 2. 未知上限的停用账号带 3 次已完成调用，不会把已知上限的活跃池变成未知。
  store.setCap(quotaCap(100, 5_000_000), 'gemini-robotics-er-2-preview', AccountTier.FREE);
  const activeKnownFree = account('f-known', { label: '正常已知Free', enabled: true, signedIn: true, tier: AccountTier.FREE, models: modelsList });
  const disabledUnknownUltra = account('u-dis', {
    label: '停用未知Ultra',
    enabled: false,
    signedIn: true,
    tier: AccountTier.ULTRA,
    models: modelsList,
  });
  const mixedUsage: UsageByAccount = {
    [activeKnownFree.id]: { 'gemini-robotics-er-2-preview': cycleUsage({ calls: 10, tokens: 1_000 }) },
    [disabledUnknownUltra.id]: { 'gemini-robotics-er-2-preview': cycleUsage({ calls: 3, tokens: 500 }) },
  };
  const { used: mixedUsed } = store.computeModelStats({
    models: ['gemini-robotics-er-2-preview'],
    catalog: Catalog.merge([activeKnownFree, disabledUnknownUltra]),
    accounts: [activeKnownFree, disabledUnknownUltra],
    usageByAccount: mixedUsage,
    period: 'CURRENT',
    scopedAccountId: null,
    now,
  });
  assert.equal(singleRow(mixedUsed).calls, 13);
  assert.equal(singleRow(mixedUsed).capRequests, 103);
  assert.equal(singleRow(mixedUsed).remainingRequests, 90);

  // 3. 半未知与小数导入（数字与字符串都接受）按远离零取整（2.5 -> 3），负数映射为 -1（-0.2 -> -1）。
  const fracPreview = store.previewImport(
    '{"tiers":{"Free":{"pg-gemini-robotics-er-2-preview":{"maxRequests":2.5,"maxTokens":-0.2},"pg-gemma-4-26b-a4b-it":{"maxRequests":"2.5","maxTokens":"2,500.5"}}}}',
  );
  store.applyImport(fracPreview);
  assert.deepEqual(store.cap('gemini-robotics-er-2-preview', AccountTier.FREE), quotaCap(3, -1));
  assert.deepEqual(store.cap('gemma-4-26b-a4b-it', AccountTier.FREE), quotaCap(3, 2_501));

  // 4. -latest 别名在导入导出中被忽略，也不会经由冷却或旧用量复活成配额行。
  const aliasPreview = store.previewImport(
    '{"tiers":{"Pro":{"pg-gemini-flash-latest":{"maxRequests":999,"maxTokens":999999},"pg-gemini-4-neon":{"maxRequests":77,"maxTokens":15000000}}}}',
  );
  assert.deepEqual(
    aliasPreview.changes.map((change) => change.upstreamModel),
    ['gemini-4-neon'],
  );
  store.applyImport(aliasPreview);
  assert.equal(store.exportJson(['gemini-4-neon', 'gemini-flash-latest']).includes('latest'), false);

  const accStaleAliasCd = account('u-alias', {
    label: '旧别名冷却',
    enabled: true,
    signedIn: true,
    tier: AccountTier.ULTRA,
    cooldowns: { 'gemini-flash-latest': cooldown(now + 3_600_000, '日请求额度已用尽') },
  });
  const { used: aliasUsed, unused: aliasUnused } = store.computeModelStats({
    models: ['gemini-flash-latest'],
    accounts: [accStaleAliasCd],
    usageByAccount: { [accStaleAliasCd.id]: { 'gemini-pro-latest': cycleUsage({ calls: 5, tokens: 100 }) } },
    period: 'CURRENT',
    scopedAccountId: null,
    now,
  });
  assert.equal(
    [...aliasUsed, ...aliasUnused].some((row) => row.upstreamModel.endsWith('-latest')),
    false,
  );
});
