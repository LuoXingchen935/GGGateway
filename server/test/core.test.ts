import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountCooldownFailure, classifyUpstreamTransportFailure, UpstreamFailure } from '../src/core/errors.js';
import { DiagnosticRedaction } from '../src/core/redaction.js';
import { defaultConfig, GatewayState, LocalApiKey, newAccount, type Account, type GatewayPreferences } from '../src/core/state.js';
import { ACCOUNT_TIER_LABEL, AccountTier, mergingHeaderTier, parseBenefitTier, tierHeaderValue } from '../src/core/types.js';
import { canonicalPath, parseGeminiAction } from '../src/http/routes.js';
import { availableTo, Catalog, effectiveRequiresPaidPlan, parseCatalog, type CatalogModel } from '../src/protocol/catalog.js';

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

function account(id: string, overrides: Partial<Account> = {}): Account {
  return { ...newAccount(id, []), id, label: id, enabled: true, signedIn: true, ...overrides };
}

function preferences(accounts: Account[]): GatewayPreferences {
  return { config: defaultConfig(), accounts, regionPause: null };
}

function listModelsRow(name: string, modes: number[] | null, paidOnly: boolean): string {
  const cells = new Array<string>(96).fill('null');
  cells[0] = `"models/${name}"`;
  cells[3] = `"${name}"`;
  cells[7] = '["generateContent"]';
  cells[64] = '[1]';
  if (modes !== null) cells[82] = `[${modes.join(',')}]`;
  if (paidOnly) cells[95] = '1';
  return `[${cells.join(',')}]`;
}

test('冷却提示仅对显示的分钟数向上取整', () => {
  const cases: Array<[number, string]> = [
    [1, '1 秒'],
    [59, '59 秒'],
    [60, '1 分钟'],
    [90, '1 分钟 30 秒'],
    [3_599, '59 分钟 59 秒'],
    [3_600, '1 小时'],
    [3_601, '1 小时 1 分钟'],
    [7_199, '2 小时'],
    [38_880, '10 小时 48 分钟'],
  ];
  for (const [seconds, duration] of cases) {
    const error = accountCooldownFailure(seconds);
    assert.equal(error.status, 429);
    assert.equal(error.message, `所有可用账号都在冷却中，请在 ${duration}后重试，或在「账号」页清除冷却。`);
    assert.equal(error.retryAfter, seconds);
  }
});

test('部分目录兜底尊重显式等级并优先已列出账号', () => {
  const other = [model('gemini-4-argon')];
  const free = account('free', { tier: AccountTier.FREE, models: other });
  const missing = account('missing', { tier: AccountTier.PRO });
  const stale = account('stale', { tier: AccountTier.PRO, models: other });
  const listed = account('listed', { tier: AccountTier.ULTRA, models: [model('gemini-4-neon', { minimumTier: AccountTier.PRO })] });
  const accounts = [free, stale, missing, listed];
  const state = new GatewayState(preferences(accounts), () => undefined);
  const partial = Catalog.merge(accounts.slice(0, -1));
  assert.notEqual(partial.resolve('pg-gemini-4-neon-xhigh'), null);
  assert.equal(partial.resolve('pg-gemini-4-carbon-minimal'), null);
  assert.equal(partial.resolve('pg-gemini-fake'), null);
  assert.deepEqual(
    state.candidates(Catalog.merge(accounts), 'gemini-4-neon').map((candidate) => candidate.id),
    ['listed', 'missing', 'stale'],
  );
  assert.deepEqual(
    state.candidates(Catalog.merge(accounts), 'gemini-4-carbon').map((candidate) => candidate.id),
    ['listed'],
  );
});

test('账号等级区分试用与付费，并拦截仅付费模型', () => {
  assert.equal(parseBenefitTier('[1,null,0]'), AccountTier.PRO_TRIAL);
  assert.equal(parseBenefitTier('[1,null,1]'), AccountTier.PRO);
  assert.equal(parseBenefitTier('[2,null,0]'), AccountTier.ULTRA_TRIAL);
  assert.equal(parseBenefitTier('[2,null,1]'), AccountTier.ULTRA);
  assert.equal(parseBenefitTier('[1]'), AccountTier.PRO);
  assert.equal(parseBenefitTier('[2]'), AccountTier.ULTRA);
  assert.equal(ACCOUNT_TIER_LABEL.PRO_TRIAL, 'ProTrial');
  assert.equal(ACCOUNT_TIER_LABEL.ULTRA_TRIAL, 'UltraTrial');
  assert.equal(tierHeaderValue(AccountTier.PRO_TRIAL), 'TIER1');
  assert.equal(tierHeaderValue(AccountTier.ULTRA_TRIAL), 'TIER2');
  assert.equal(mergingHeaderTier(AccountTier.PRO_TRIAL, AccountTier.PRO), AccountTier.PRO_TRIAL);
  assert.equal(mergingHeaderTier(AccountTier.ULTRA_TRIAL, AccountTier.ULTRA), AccountTier.ULTRA_TRIAL);
  assert.equal(mergingHeaderTier(AccountTier.PRO_TRIAL, AccountTier.ULTRA), AccountTier.ULTRA);

  const parsed = parseCatalog(
    `[[${listModelsRow('gemini-4-neon', [1, 3], true)},${listModelsRow('gemini-3.1-pro-preview', [1, 3], false)},${listModelsRow('gemini-4-carbon', [1, 4], true)},${listModelsRow('gemini-4-hydrogen', null, false)}]]`,
  );
  const byName = new Map(parsed.map((entry) => [entry.name, entry]));
  assert.equal(byName.get('gemini-4-neon')?.requiresPaidPlan, true);
  assert.equal(effectiveRequiresPaidPlan(byName.get('gemini-4-neon')!), true);
  assert.equal(byName.get('gemini-3.1-pro-preview')?.requiresPaidPlan, false);
  assert.equal(effectiveRequiresPaidPlan(byName.get('gemini-3.1-pro-preview')!), false);
  assert.equal(byName.get('gemini-4-carbon')?.requiresPaidPlan, true);

  const legacyNeon = model('gemini-4-neon', { minimumTier: AccountTier.PRO });
  assert.equal(legacyNeon.requiresPaidPlan, null);
  assert.equal(effectiveRequiresPaidPlan(legacyNeon), true);
  assert.equal(availableTo(legacyNeon, AccountTier.PRO_TRIAL), false);

  const liveUnlockedNeon = model('gemini-4-neon', { minimumTier: AccountTier.PRO, requiresPaidPlan: false });
  assert.equal(effectiveRequiresPaidPlan(liveUnlockedNeon), false);
  assert.equal(availableTo(liveUnlockedNeon, AccountTier.PRO_TRIAL), true);

  assert.equal(availableTo(byName.get('gemini-4-neon')!, AccountTier.PRO_TRIAL), false);
  assert.equal(availableTo(byName.get('gemini-4-neon')!, AccountTier.ULTRA_TRIAL), false);
  assert.equal(availableTo(byName.get('gemini-4-neon')!, AccountTier.PRO), true);
  assert.equal(availableTo(byName.get('gemini-4-neon')!, AccountTier.ULTRA), true);
  assert.equal(availableTo(byName.get('gemini-3.1-pro-preview')!, AccountTier.PRO_TRIAL), true);
  assert.equal(availableTo(byName.get('gemini-3.1-pro-preview')!, AccountTier.ULTRA_TRIAL), true);
  assert.equal(availableTo(byName.get('gemini-3.1-pro-preview')!, AccountTier.FREE), false);
  assert.equal(availableTo(byName.get('gemini-4-carbon')!, AccountTier.ULTRA_TRIAL), false);
  assert.equal(availableTo(byName.get('gemini-4-carbon')!, AccountTier.ULTRA), true);
  assert.equal(availableTo(byName.get('gemini-4-hydrogen')!, AccountTier.PRO_TRIAL), true);

  const proTrial = account('trial', { tier: AccountTier.PRO_TRIAL, models: parsed });
  const paidPro = account('paid', { tier: AccountTier.PRO, models: parsed });
  const merged = Catalog.merge([proTrial, paidPro]);
  assert.deepEqual([...merged.entries.find((entry) => entry.model.name === 'gemini-4-neon')!.accountIds], ['paid']);
  assert.deepEqual([...merged.entries.find((entry) => entry.model.name === 'gemini-3.1-pro-preview')!.accountIds].sort(), ['paid', 'trial']);
});

test('API Key 归一化失败即拒绝，冷却清理只在有变化时落盘', async () => {
  assert.equal(LocalApiKey.matches(' gemini-fixture ', 'gemini-\tfixture'), true);
  assert.equal(LocalApiKey.matches('', ''), false);
  const accountWithCooldowns = account('cooldown', {
    cooldowns: { expired: { until: 9, reason: '' }, active: { until: 11, reason: '' } },
  });
  const saved: GatewayPreferences[] = [];
  const state = new GatewayState(preferences([accountWithCooldowns]), (next) => {
    saved.push(next);
  });
  await state.pruneExpiredCooldowns(10);
  await state.pruneExpiredCooldowns(10);
  assert.deepEqual(Object.keys(state.account(accountWithCooldowns.id)?.cooldowns ?? {}), ['active']);
  assert.equal(saved.length, 1);
});

test('兼容路由归一化与 Gemini 动作解析', () => {
  assert.equal(canonicalPath('/v1/chat/completions/', true), '/v1/chat/completions');
  assert.equal(canonicalPath('//v1beta//models/', true), '/v1beta/models');
  assert.equal(canonicalPath('/v1/models/', true), '/v1/models');
  assert.equal(canonicalPath('/v1/models/gemini-3.8-flash:streamGenerateContent', true), '/v1/models/gemini-3.8-flash:streamGenerateContent');
  assert.equal(canonicalPath('/models/gemini:generateContent', true), '/v1beta/models/gemini:generateContent');
  assert.equal(canonicalPath('/v1/chat/completions', false), '/v1/chat/completions');
  assert.deepEqual(parseGeminiAction('/v1beta/models/pg-gemini-3.8-flash:streamGenerateContent'), {
    model: 'pg-gemini-3.8-flash',
    action: 'streamGenerateContent',
  });
  assert.equal(parseGeminiAction('/v1/chat/completions'), null);
});

test('上游错误分类与冷却', () => {
  const now = 1_700_000_000_000;
  const region = new UpstreamFailure(403, ")]}'\n" + JSON.stringify({ error: { code: 403, message: 'Region not supported', status: 'PERMISSION_DENIED' } }));
  assert.equal(region.kind, 'REGION');
  assert.equal(region.rpcStatus, 'PERMISSION_DENIED');

  assert.equal(new UpstreamFailure(403, '{"error":{"message":"Your account must be verified before it can continue using the Gemini API."}}').kind, 'VERIFICATION');
  assert.equal(new UpstreamFailure(401, '{"error":{"message":"Request had invalid authentication credentials."}}').kind, 'AUTH');
  assert.equal(new UpstreamFailure(503, '{"error":{"message":"This model is currently experiencing high demand."}}').kind, 'HIGH_DEMAND');
  assert.equal(new UpstreamFailure(429, '{"error":{"message":"You have reached your usage limit for this model."}}').kind, 'TEMPORARY_LIMIT');
  assert.equal(new UpstreamFailure(400, '{"error":{"message":"Request contains an invalid argument."}}').kind, 'OTHER');

  const violation = [null, 'Requests per day', null, 'GENERATE_REQUESTS_PER_MODEL_PER_USER', 'GenerateRequestsPerProjectPerUserPerModelPerDay', [['model', 'gemini-3.8-flash']], 100];
  const slots = new Array<unknown>(40).fill(null);
  slots[28] = [[violation]];
  slots[32] = [Math.floor(now / 1000) + 3_600];
  const daily = new UpstreamFailure(429, JSON.stringify([[8, 'Resource has been exhausted (e.g. check quota).', [['type.googleapis.com/google.internal.alkali.applications.makersuite.v1.GeminiApiErrorDetails', slots]]]]));
  assert.equal(daily.kind, 'DAILY_LIMIT');
  assert.equal(daily.hitsDailyRequestLimit('gemini-3.8-flash'), true);
  assert.equal(daily.hitsDailyTokenLimit('gemini-3.8-flash'), false);
  const cooldown = daily.cooldown('pg-gemini-3.8-flash', now);
  assert.equal(cooldown?.until, now + 3_600_000);
  assert.equal(cooldown?.reason, '日请求额度已用尽（100）');
  const other = daily.cooldown('gemini-4-hydrogen', now);
  assert.equal(other?.until, now + 60_000);
  assert.equal(other?.reason, '配额或速率受限 (HTTP 429)');
  assert.equal(new UpstreamFailure(500, 'boom').cooldown('gemini-3.8-flash', now)?.until, now + 15_000);
});

test('上游传输异常分类', () => {
  const dns = Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND alkalimakersuite-pa.clients6.google.com'), { code: 'ENOTFOUND' }) });
  assert.equal(classifyUpstreamTransportFailure(dns).status, 502);
  assert.match(classifyUpstreamTransportFailure(dns).message, /无法解析上游域名/);
  assert.equal(classifyUpstreamTransportFailure(new DOMException('Upstream timeout', 'TimeoutError')).status, 504);
  const reset = Object.assign(new Error('terminated'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
  assert.match(classifyUpstreamTransportFailure(reset, true).message, /生成中途意外断开/);
  assert.match(
    classifyUpstreamTransportFailure(Object.assign(new Error('connect ECONNREFUSED 198.18.0.1:443'), { code: 'ECONNREFUSED' })).message,
    /Fake-IP/,
  );
});

test('诊断文本脱敏', () => {
  assert.equal(DiagnosticRedaction.sanitize('{"Cookie":"SID=abc; SAPISID=xyz"}'), '{"Cookie":"<redacted>"}');
  assert.equal(DiagnosticRedaction.sanitize('authorization: Bearer secret-token'), 'authorization: <redacted>');
  assert.equal(DiagnosticRedaction.sanitize('{"x-goog-api-key": "AIzaSecret"}'), '{"x-goog-api-key": "<redacted>"}');
  assert.equal(DiagnosticRedaction.sanitize('https://host/?key=private-value&x=1'), 'https://host/?key=<redacted>&x=1');
  assert.equal(DiagnosticRedaction.sanitize('Cookie: SAPISID=fixture; SID=second'), 'Cookie: <redacted>');
  assert.equal(DiagnosticRedaction.sanitize('{"name":"SAPISID","value":"secret","domain":".google.com"}'), '{"name":"SAPISID","value":"<redacted>","domain":".google.com"}');
  assert.equal(DiagnosticRedaction.looksLikeCookie('SAPISID=fixture'), true);
  assert.equal(DiagnosticRedaction.looksLikeCookie('hello world'), false);
  assert.equal(DiagnosticRedaction.sanitizeAccountLabel('  a\nb\tc  '), 'a b c');
});
