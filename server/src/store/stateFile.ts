import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseCookieSeed } from '../auth/cookies.js';
import { boolean, get, integer, isArray, isObject, items, long, text, type Json, type JsonValue } from '../core/json.js';
import { defaultConfig, normalizeConfig, type Account, type Cooldown, type GatewayConfig, type GatewayPreferences } from '../core/state.js';
import { parseAccountTier, parseRoutingStrategy } from '../core/types.js';
import { isValidModelId } from '../core/modelNames.js';
import type { CatalogModel } from '../protocol/catalog.js';

export const PREFERENCES_VERSION = 1;

export function defaultPreferences(): GatewayPreferences {
  return { config: defaultConfig(), accounts: [], regionPause: null };
}

function count(raw: Json): number {
  const value = long(raw);
  return value !== null && value >= 0 ? value : 0;
}

function parseModel(raw: Json): CatalogModel | null {
  if (!isObject(raw)) return null;
  const name = text(get(raw, 'name'));
  if (name === null || !isValidModelId(name)) return null;
  const levels = items(get(raw, 'thinkingLevels'))
    .map((level) => text(level))
    .filter((level): level is string => level !== null && level.length > 0);
  const minimumTier = text(get(raw, 'minimumTier'));
  return {
    name,
    displayName: text(get(raw, 'displayName')) ?? name,
    version: text(get(raw, 'version')),
    description: text(get(raw, 'description')),
    inputLimit: long(get(raw, 'inputLimit')),
    outputLimit: long(get(raw, 'outputLimit')),
    continuationLimit: long(get(raw, 'continuationLimit')),
    minimumTier: minimumTier === null ? null : parseAccountTier(minimumTier),
    thinkingLevels: levels.length > 0 ? levels : null,
    requiresPaidPlan: boolean(get(raw, 'requiresPaidPlan')),
  };
}

function parseCooldowns(raw: Json): Record<string, Cooldown> {
  const cooldowns: Record<string, Cooldown> = {};
  if (!isObject(raw)) return cooldowns;
  for (const [model, value] of Object.entries(raw)) {
    if (!isObject(value)) continue;
    const until = long(get(value, 'until'));
    if (until === null) continue;
    cooldowns[model] = { until, reason: text(get(value, 'reason')) ?? '' };
  }
  return cooldowns;
}

function parseAccount(raw: Json): Account | null {
  if (!isObject(raw)) return null;
  const id = text(get(raw, 'id'));
  if (id === null || id.length === 0) return null;
  const modelsRaw = get(raw, 'models');
  const models = isArray(modelsRaw) ? modelsRaw.map(parseModel).filter((model): model is CatalogModel => model !== null) : null;
  const storedCookies = items(get(raw, 'storedCookies'))
    .map(parseCookieSeed)
    .filter((seed): seed is NonNullable<typeof seed> => seed !== null);
  const authUser = integer(get(raw, 'authUser'));
  return {
    id,
    label: text(get(raw, 'label')) ?? id,
    enabled: boolean(get(raw, 'enabled')) ?? true,
    signedIn: boolean(get(raw, 'signedIn')) ?? false,
    email: text(get(raw, 'email')) ?? '',
    authUser: authUser !== null && authUser >= 0 ? authUser : 0,
    tier: parseAccountTier(text(get(raw, 'tier'))),
    revision: text(get(raw, 'revision')) ?? randomUUID(),
    verification: text(get(raw, 'verification')),
    loginRequired: boolean(get(raw, 'loginRequired')) ?? false,
    successes: count(get(raw, 'successes')),
    failures: count(get(raw, 'failures')),
    cooldowns: parseCooldowns(get(raw, 'cooldowns')),
    cooldownClearedAt: count(get(raw, 'cooldownClearedAt')),
    models,
    storedCookies,
  };
}

function parseConfig(raw: Json, fallback: GatewayConfig): GatewayConfig {
  if (!isObject(raw)) return fallback;
  const next: GatewayConfig = { ...fallback };
  for (const key of ['compatibleRoutes', 'sseKeepalive', 'autoRetry', 'retainInvocations', 'retainLogs', 'saveCaptures'] as const) {
    const value = boolean(get(raw, key));
    if (value !== null) next[key] = value;
  }
  for (const key of ['port', 'retryCount', 'retryIntervalMs', 'invocationDays', 'invocationLimitMB', 'logDays', 'logLimitMB', 'captureHours', 'captureLimitMB'] as const) {
    const value = integer(get(raw, key));
    if (value !== null) next[key] = value;
  }
  const routing = text(get(raw, 'routing'));
  if (routing !== null) next.routing = parseRoutingStrategy(routing);
  const apiKey = text(get(raw, 'apiKey'));
  if (apiKey !== null) next.apiKey = apiKey;
  return normalizeConfig(next);
}

/** 容忍缺省字段与未知枚举值；无法识别的账号条目会被丢弃。 */
export function parsePreferences(raw: Json): GatewayPreferences {
  const fallback = defaultPreferences();
  if (!isObject(raw)) return fallback;
  const accounts = items(get(raw, 'accounts'))
    .map(parseAccount)
    .filter((account): account is Account => account !== null);
  return {
    config: parseConfig(get(raw, 'config'), fallback.config),
    accounts,
    regionPause: text(get(raw, 'regionPause')),
  };
}

export function serializePreferences(preferences: GatewayPreferences): string {
  return JSON.stringify({
    version: PREFERENCES_VERSION,
    config: preferences.config,
    accounts: preferences.accounts,
    regionPause: preferences.regionPause,
  });
}

/** 状态文件：临时文件 + rename 原子写入，写入串行化。 */
export class StateFile {
  private readonly file: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(file: string) {
    this.file = file;
  }

  async load(): Promise<GatewayPreferences> {
    let raw: Json;
    try {
      raw = JSON.parse(await readFile(this.file, 'utf8')) as JsonValue;
    } catch {
      return defaultPreferences();
    }
    return parsePreferences(raw);
  }

  save(preferences: GatewayPreferences): Promise<void> {
    const run = this.queue.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const temporary = `${this.file}.tmp`;
      await writeFile(temporary, serializePreferences(preferences), 'utf8');
      await rename(temporary, this.file);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}
