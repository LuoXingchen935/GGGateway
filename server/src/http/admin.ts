import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { CookieImport } from '../auth/cookies.js';
import { GatewayFailure } from '../core/errors.js';
import { isObject, parseJson, type Json, type JsonValue } from '../core/json.js';
import { DiagnosticRedaction } from '../core/redaction.js';
import {
  LocalApiKey,
  maskedEmail,
  newAccount,
  normalizeConfig,
  QuotaDay,
  replaceLogin,
  type Account,
  type GatewayConfig,
} from '../core/state.js';
import { ACCOUNT_TIER_LABEL, parseAccountTier, parseRoutingStrategy, type AccountTier } from '../core/types.js';
import { modelId } from '../protocol/catalog.js';
import {
  accountEffectiveRequestRatio,
  accountEffectiveTokenRatio,
  accountRawRequestRatio,
  accountRawTokenRatio,
  ModelQuotaStore,
  normalizeCap,
  QuotaImportException,
  rowEffectiveRequestRatio,
  rowEffectiveTokenRatio,
  rowRawRequestRatio,
  rowRawTokenRatio,
  rowUrgency,
  type AccountModelQuotaStat,
  type ModelQuotaRowStat,
  type QuotaPeriod,
} from '../store/quota.js';
import { calculateInvocationCounts, LogLevel } from '../store/types.js';
import type { GatewayDeps, GatewayHttpServer } from './server.js';

const ADMIN_BODY_LIMIT = 1024 * 1024;
const PANEL_FILE = new URL('../public/admin/index.html', import.meta.url);

class AdminError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'AdminError';
    this.status = status;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function headerValues(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      total += chunk.length;
      if (total > limit) {
        req.destroy();
        fail(new AdminError(413, '请求体过大。'));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (error: Error): void => fail(new AdminError(400, `读取请求失败：${error.message}`));
    const onClose = (): void => {
      if (!req.complete) fail(new AdminError(499, '客户端已断开。'));
    };
    const timer = setTimeout(() => {
      req.destroy();
      fail(new AdminError(408, '读取请求体超时。'));
    }, 30_000);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

async function readJsonBody(req: IncomingMessage): Promise<{ [key: string]: JsonValue }> {
  const body = await readBody(req, ADMIN_BODY_LIMIT);
  if (body.length === 0) return {};
  let parsed: Json;
  try {
    parsed = parseJson(body.toString('utf8'));
  } catch {
    throw new AdminError(400, '请求体不是合法的 JSON。');
  }
  if (!isObject(parsed)) throw new AdminError(400, '请求体必须是 JSON 对象。');
  return parsed;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

function stringField(body: { [key: string]: JsonValue }, key: string): string | null {
  const value = body[key];
  return typeof value === 'string' ? value : null;
}

function numberField(body: { [key: string]: JsonValue }, key: string): number | null {
  const value = body[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function booleanField(body: { [key: string]: JsonValue }, key: string): boolean | null {
  const value = body[key];
  return typeof value === 'boolean' ? value : null;
}

function accountView(account: Account): JsonValue {
  return {
    id: account.id,
    label: account.label,
    enabled: account.enabled,
    signedIn: account.signedIn,
    email: maskedEmail(account.email),
    authUser: account.authUser,
    tier: account.tier,
    tierLabel: ACCOUNT_TIER_LABEL[account.tier],
    verification: account.verification,
    loginRequired: account.loginRequired,
    successes: account.successes,
    failures: account.failures,
    cooldownClearedAt: account.cooldownClearedAt,
    cooldowns: Object.entries(account.cooldowns).map(([model, cooldown]) => ({ model, until: cooldown.until, reason: cooldown.reason })),
    cookieCount: account.storedCookies.length,
    modelCount: account.models?.length ?? null,
    models: account.models?.map((model) => model.name) ?? null,
  };
}

function configView(config: GatewayConfig): JsonValue {
  return { ...config };
}

function accountStatView(stat: AccountModelQuotaStat): JsonValue {
  return {
    accountId: stat.accountId,
    accountLabel: stat.accountLabel,
    accountTier: stat.accountTier,
    isSchedulable: stat.isSchedulable,
    isEligible: stat.isEligible,
    calls: stat.calls,
    tokens: stat.tokens,
    capRequests: stat.capRequests,
    capTokens: stat.capTokens,
    solidRequests: stat.solidRequests,
    lockedRequests: stat.lockedRequests,
    solidTokens: stat.solidTokens,
    lockedTokens: stat.lockedTokens,
    remainingRequests: stat.remainingRequests,
    restriction: stat.restriction,
    overCapWithoutRestriction: stat.overCapWithoutRestriction,
    retryableAfterLimit: stat.retryableAfterLimit,
    rawRequestRatio: accountRawRequestRatio(stat),
    rawTokenRatio: accountRawTokenRatio(stat),
    effectiveRequestRatio: accountEffectiveRequestRatio(stat),
    effectiveTokenRatio: accountEffectiveTokenRatio(stat),
  };
}

function rowView(row: ModelQuotaRowStat): JsonValue {
  return {
    upstreamModel: row.upstreamModel,
    displayModel: row.displayModel,
    isSingleAccount: row.isSingleAccount,
    calls: row.calls,
    tokens: row.tokens,
    capRequests: row.capRequests,
    capTokens: row.capTokens,
    solidRequests: row.solidRequests,
    lockedRequests: row.lockedRequests,
    solidTokens: row.solidTokens,
    lockedTokens: row.lockedTokens,
    remainingRequests: row.remainingRequests,
    restriction: row.restriction,
    overCapWithoutRestriction: row.overCapWithoutRestriction,
    retryableAfterLimit: row.retryableAfterLimit,
    hasRestrictedScopedAccount: row.hasRestrictedScopedAccount,
    urgency: rowUrgency(row),
    rawRequestRatio: rowRawRequestRatio(row),
    rawTokenRatio: rowRawTokenRatio(row),
    effectiveRequestRatio: rowEffectiveRequestRatio(row),
    effectiveTokenRatio: rowEffectiveTokenRatio(row),
    perAccount: row.perAccount.map(accountStatView),
  };
}

const CONFIG_BOOLEAN_KEYS = ['compatibleRoutes', 'sseKeepalive', 'autoRetry', 'retainInvocations', 'retainLogs', 'saveCaptures'] as const;
const CONFIG_NUMBER_KEYS = ['retryCount', 'retryIntervalMs', 'invocationDays', 'invocationLimitMB', 'logDays', 'logLimitMB', 'captureHours', 'captureLimitMB'] as const;

function patchConfig(current: GatewayConfig, body: { [key: string]: JsonValue }): GatewayConfig {
  const next: GatewayConfig = { ...current };
  for (const key of CONFIG_BOOLEAN_KEYS) {
    const value = booleanField(body, key);
    if (value !== null) next[key] = value;
  }
  for (const key of CONFIG_NUMBER_KEYS) {
    const value = numberField(body, key);
    if (value !== null) next[key] = value;
  }
  const routing = stringField(body, 'routing');
  if (routing !== null) next.routing = parseRoutingStrategy(routing);
  const apiKey = stringField(body, 'apiKey');
  if (apiKey !== null) next.apiKey = apiKey;
  return normalizeConfig(next);
}

function requireAccount(deps: GatewayDeps, id: string): Account {
  const account = deps.state.account(id);
  if (!account) throw new AdminError(404, '账号不存在。');
  return account;
}

function parseCookies(body: { [key: string]: JsonValue }): ReturnType<typeof CookieImport.parse> {
  const raw = stringField(body, 'cookies');
  if (raw === null || raw.trim().length === 0) throw new AdminError(400, '请粘贴 Cookie 内容。');
  let cookies: ReturnType<typeof CookieImport.parse>;
  try {
    cookies = CookieImport.parse(raw, Math.floor(Date.now() / 1000));
  } catch (error) {
    throw new AdminError(400, messageOf(error));
  }
  if (cookies.length === 0) throw new AdminError(400, '未识别到可用的 Cookie。');
  return cookies;
}

export async function handleAdmin(
  deps: GatewayDeps,
  server: GatewayHttpServer,
  req: IncomingMessage,
  res: ServerResponse,
  rawPath: string,
  query: Map<string, string>,
): Promise<void> {
  const { state, upstream, invocations, logs, captures, quota } = deps;
  try {
    const path = rawPath.endsWith('/') && rawPath.length > 1 ? rawPath.slice(0, -1) : rawPath;
    const method = req.method ?? 'GET';

    // 面板页面本身不含敏感信息，浏览器直接导航即可获取；令牌只用于 /admin/api。
    if (method === 'GET' && (path === '/admin' || path === '/admin/index.html')) {
      const html = await readFile(PANEL_FILE, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(html);
      return;
    }

    const config = state.snapshot.config;
    const authorized = (token: string | undefined): boolean => {
      if (token === undefined || token.length === 0) return false;
      const candidates = [deps.adminToken, config.apiKey].filter((value): value is string => value !== null && value.length > 0);
      return candidates.some((candidate) => LocalApiKey.matches(candidate, token));
    };
    const bearer = headerValues(req.headers.authorization)
      .filter((header) => header.toLowerCase().startsWith('bearer '))
      .map((header) => header.slice(7));
    const token = bearer[0] ?? headerValues(req.headers['x-admin-token'])[0];
    if (!authorized(token)) throw new AdminError(401, '需要管理令牌（ADMIN_TOKEN 或网关 API Key）。');

    const segments = path.split('/').filter((segment) => segment.length > 0); // ['admin', 'api', ...]
    if (segments[1] !== 'api') throw new AdminError(404, 'Not found');
    const route = segments.slice(2);
    const head = route[0] ?? '';
    const id = route[1] ?? '';
    const action = route[2] ?? '';

    if (method === 'GET' && head === 'overview' && route.length === 1) {
      const catalog = upstream.catalog();
      const recent = await invocations.recent(200);
      sendJson(res, 200, {
        phase: server.phase,
        regionPause: state.snapshot.regionPause,
        config: configView(config),
        accounts: state.snapshot.accounts.map(accountView),
        models: catalog.models.map((model) => ({ id: modelId(model), name: model.name, displayName: model.displayName })),
        counts: calculateInvocationCounts(recent),
        storage: {
          invocations: { bytes: invocations.savedBytes, count: invocations.savedCount },
          logs: { bytes: logs.savedBytes, count: logs.savedCount },
          captures: { count: captures.summaries().length },
        },
      });
      return;
    }

    if (method === 'POST' && head === 'config' && route.length === 1) {
      const body = await readJsonBody(req);
      const next = patchConfig(config, body);
      await state.update(true, (current) => ({ ...current, config: next }));
      logs.log('Config', '已更新网关配置');
      sendJson(res, 200, configView(state.snapshot.config));
      return;
    }

    if (method === 'POST' && head === 'api-key' && id === 'regenerate') {
      const next = { ...config, apiKey: LocalApiKey.generate() };
      await state.update(true, (current) => ({ ...current, config: next }));
      logs.log('Config', '已重新生成网关 API Key', LogLevel.WARN);
      sendJson(res, 200, configView(state.snapshot.config));
      return;
    }

    if (method === 'POST' && head === 'region' && id === 'resume') {
      await state.update(true, (current) => ({ ...current, regionPause: null }));
      logs.log('Upstream', '已恢复上游调用');
      sendJson(res, 200, { regionPause: state.snapshot.regionPause });
      return;
    }

    if (method === 'POST' && head === 'accounts' && route.length === 1) {
      const body = await readJsonBody(req);
      const cookies = parseCookies(body);
      const label = DiagnosticRedaction.sanitizeAccountLabel(stringField(body, 'label') ?? '');
      const account = newAccount(label.length > 0 ? label : `账号 ${state.snapshot.accounts.length + 1}`, cookies);
      await state.update(true, (current) => ({ ...current, accounts: [...current.accounts, account] }));
      logs.log('Account', `已添加账号「${account.label}」（${cookies.length} 条 Cookie）`);
      await upstream.refresh(account.id, true).catch(() => false);
      sendJson(res, 201, accountView(requireAccount(deps, account.id)));
      return;
    }

    if (method === 'POST' && head === 'accounts' && id === 'reorder' && route.length === 2) {
      const body = await readJsonBody(req);
      const accountId = stringField(body, 'id');
      const index = numberField(body, 'index');
      if (accountId === null || index === null) throw new AdminError(400, '缺少 id 或 index。');
      await state.reorder(accountId, Math.trunc(index));
      sendJson(res, 200, { accounts: state.snapshot.accounts.map(accountView) });
      return;
    }

    if (id.length > 0 && head === 'accounts' && route.length >= 2) {
      const account = requireAccount(deps, id);
      if (method === 'PUT' && route.length === 2) {
        const body = await readJsonBody(req);
        const label = stringField(body, 'label');
        const enabled = booleanField(body, 'enabled');
        if (label !== null) {
          const clean = DiagnosticRedaction.sanitizeAccountLabel(label);
          if (clean.length === 0) throw new AdminError(400, '账号名称不能为空。');
        }
        await state.updateAccount(id, null, true, (current) => ({
          ...current,
          label: label !== null ? DiagnosticRedaction.sanitizeAccountLabel(label) : current.label,
          enabled: enabled ?? current.enabled,
        }));
        if (enabled === false) upstream.cancelAccount(id);
        sendJson(res, 200, accountView(requireAccount(deps, id)));
        return;
      }
      if (method === 'DELETE' && route.length === 2) {
        await state.update(true, (current) => ({ ...current, accounts: current.accounts.filter((candidate) => candidate.id !== id) }));
        upstream.cancelAccount(id);
        deps.forgetAccount(id);
        logs.log('Account', `已删除账号「${account.label}」`, LogLevel.WARN);
        sendJson(res, 200, { deleted: id });
        return;
      }
      if (method === 'POST' && action === 'cookies' && route.length === 3) {
        const body = await readJsonBody(req);
        const cookies = parseCookies(body);
        await state.updateAccount(id, null, true, (current) => ({ ...replaceLogin(current, true), storedCookies: cookies }));
        deps.forgetAccount(id);
        logs.log('Account', `已重新导入账号「${account.label}」的 Cookie（${cookies.length} 条）`);
        await upstream.refresh(id, true).catch(() => false);
        sendJson(res, 200, accountView(requireAccount(deps, id)));
        return;
      }
      if (method === 'POST' && action === 'refresh' && route.length === 3) {
        const ok = await upstream.refresh(id, true).catch(() => false);
        sendJson(res, 200, { refreshed: ok, account: accountView(requireAccount(deps, id)) });
        return;
      }
      if (method === 'POST' && action === 'probe-tier' && route.length === 3) {
        const tier = await upstream.probeTier(id).catch(() => 'UNKNOWN' as AccountTier);
        sendJson(res, 200, { tier, account: accountView(requireAccount(deps, id)) });
        return;
      }
      if (method === 'POST' && action === 'cooldown' && route[3] === 'clear' && route.length === 4) {
        await state.updateAccount(id, null, true, (current) => ({ ...current, cooldowns: {}, cooldownClearedAt: Date.now() }));
        logs.log('Account', `已清除账号「${account.label}」的冷却`);
        sendJson(res, 200, accountView(requireAccount(deps, id)));
        return;
      }
    }

    if (method === 'GET' && head === 'logs' && route.length === 1) {
      const launch = query.has('launch') ? Number(query.get('launch')) : null;
      const before = query.has('before') ? Number(query.get('before')) : null;
      const limit = query.has('limit') ? Number(query.get('limit')) : 600;
      sendJson(res, 200, {
        launchId: logs.launchId,
        launches: await logs.launches(),
        logs: await logs.page(Number.isFinite(launch) ? launch : null, Number.isFinite(before) ? before : null, Number.isFinite(limit) ? Math.max(1, Math.min(limit, 5000)) : 600),
      });
      return;
    }
    if (method === 'DELETE' && head === 'logs' && route.length === 1) {
      const all = query.get('all') === 'true';
      const launch = query.has('launch') ? Number(query.get('launch')) : null;
      await logs.clear(Number.isFinite(launch) ? launch : null, all);
      sendJson(res, 200, { cleared: true });
      return;
    }

    if (method === 'GET' && head === 'invocations' && route.length === 1) {
      const since = query.has('since') ? Number(query.get('since')) : null;
      const until = query.has('until') ? Number(query.get('until')) : null;
      const accountId = query.get('accountId') ?? null;
      const records =
        since !== null && Number.isFinite(since)
          ? await invocations.queryRange(since, until !== null && Number.isFinite(until) ? until : Number.MAX_SAFE_INTEGER, accountId)
          : await invocations.recent(query.has('limit') ? Math.max(1, Math.min(Number(query.get('limit')) || 50, 2000)) : 50);
      sendJson(res, 200, { records, counts: calculateInvocationCounts(records) });
      return;
    }
    if (method === 'GET' && head === 'invocations' && route.length === 2) {
      const record = await invocations.detail(id);
      if (!record) throw new AdminError(404, '调用记录不存在。');
      sendJson(res, 200, record as unknown as JsonValue);
      return;
    }
    if (method === 'DELETE' && head === 'invocations' && route.length === 1) {
      await invocations.clearCompleted();
      sendJson(res, 200, { cleared: true });
      return;
    }

    if (method === 'GET' && head === 'quota' && route.length === 1) {
      const now = Date.now();
      const period: QuotaPeriod = query.get('period') === 'previous' ? 'PREVIOUS' : 'CURRENT';
      const scopedAccountId = query.get('accountId') && query.get('accountId')!.length > 0 ? query.get('accountId')! : null;
      const since = period === 'PREVIOUS' ? QuotaDay.previousStart(now) : QuotaDay.start(now);
      const until = period === 'PREVIOUS' ? QuotaDay.start(now) : Number.MAX_SAFE_INTEGER;
      const records = await invocations.queryRange(since, until, scopedAccountId);
      const usageByAccount = ModelQuotaStore.aggregateUsage(records, since, until);
      const options = await invocations.historicalFilterOptions();
      const accounts = state.snapshot.accounts;
      const accountTiers: Record<string, AccountTier> = {};
      for (const account of accounts) accountTiers[account.id] = account.tier;
      const unsupported = new Set(accounts.filter((account) => account.storedCookies.length === 0).map((account) => account.id));
      const stats = quota.computeModelStats({
        models: [],
        catalog: upstream.catalog(),
        accounts,
        unsupportedAccountIds: unsupported,
        accountLabels: options.accountLabels,
        accountTiers,
        usageByAccount,
        period,
        scopedAccountId,
        now,
      });
      sendJson(res, 200, {
        period,
        rangeText: QuotaDay.cycleRangeText(period === 'PREVIOUS', now),
        refreshText: QuotaDay.localRefresh(now),
        sourceLabel: quota.sourceLabel,
        canRestoreAll: quota.canRestoreAll,
        hasCustomizations: quota.hasCustomizations(),
        used: stats.used.map(rowView),
        unused: stats.unused.map(rowView),
      });
      return;
    }
    if (method === 'GET' && head === 'quota' && id === 'export') {
      const models = (query.get('models') ?? '')
        .split(',')
        .map((model) => model.trim())
        .filter((model) => model.length > 0);
      sendJson(res, 200, { json: quota.exportJson(models) });
      return;
    }
    if (method === 'POST' && head === 'quota' && id === 'import') {
      const body = await readJsonBody(req);
      const json = stringField(body, 'json');
      if (json === null) throw new AdminError(400, '缺少 json 字段。');
      let preview;
      try {
        preview = quota.previewImport(json);
      } catch (error) {
        if (error instanceof QuotaImportException) throw new AdminError(400, error.message);
        throw error;
      }
      if (booleanField(body, 'apply') === true) quota.applyImport(preview);
      sendJson(res, 200, { applied: booleanField(body, 'apply') === true, changes: preview.changes });
      return;
    }
    if (method === 'POST' && head === 'quota' && id === 'cap') {
      const body = await readJsonBody(req);
      const tier = parseAccountTier(stringField(body, 'tier') ?? '');
      const model = stringField(body, 'model');
      const maxRequests = numberField(body, 'maxRequests');
      const maxTokens = numberField(body, 'maxTokens');
      if (tier === 'UNKNOWN' || model === null || maxRequests === null || maxTokens === null) throw new AdminError(400, '缺少 tier、model、maxRequests 或 maxTokens。');
      quota.setCap(normalizeCap({ maxRequests: Math.trunc(maxRequests), maxTokens: Math.trunc(maxTokens) }), model, tier);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === 'POST' && head === 'quota' && id === 'restore') {
      const body = await readJsonBody(req);
      if (booleanField(body, 'all') === true) {
        quota.restoreAllDefaults();
      } else {
        const tier = parseAccountTier(stringField(body, 'tier') ?? '');
        const model = stringField(body, 'model');
        if (tier === 'UNKNOWN' || model === null) throw new AdminError(400, '缺少 tier 或 model。');
        quota.restoreDefault(model, tier);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && head === 'captures' && route.length === 1) {
      sendJson(res, 200, { summaries: captures.summaries() });
      return;
    }
    if (method === 'GET' && head === 'captures' && route.length === 2) {
      const detail = await captures.detail(id);
      if (!detail) throw new AdminError(404, '报文不存在。');
      sendJson(res, 200, detail as unknown as JsonValue);
      return;
    }
    if (method === 'DELETE' && head === 'captures' && route.length === 1) {
      await captures.clear();
      sendJson(res, 200, { cleared: true });
      return;
    }

    throw new AdminError(404, `Unknown admin route: ${method} ${DiagnosticRedaction.sanitize(rawPath)}`);
  } catch (error) {
    const status = error instanceof AdminError ? error.status : error instanceof GatewayFailure ? error.status : 500;
    const message = error instanceof AdminError || error instanceof GatewayFailure ? error.message : '管理接口内部错误';
    if (!(error instanceof AdminError) && !(error instanceof GatewayFailure)) {
      deps.logs.log('Admin', `管理接口异常：${messageOf(error)}`, LogLevel.ERROR);
    }
    sendJson(res, status, { error: { message } });
  }
}
