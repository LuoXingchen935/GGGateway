import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { boolean, integer, isArray, isObject, long, parseJson, saturatingAdd, type Json, type JsonValue } from '../core/json.js';
import { canonicalDisplayModel, canonicalUpstreamModel, isExcludedAlias } from '../core/modelNames.js';
import { accountAvailable, type Account } from '../core/state.js';
import {
  ACCOUNT_TIER_ENTRIES,
  ACCOUNT_TIER_LABEL,
  AccountTier,
  QUOTA_TIERS,
  quotaTier,
  tierFromRawOrLegacy,
  type AccountTier as Tier,
} from '../core/types.js';
import { availableTo, builtInTierAllows, defaultUpstreamModels, isKnownBuiltInModel, type Catalog } from '../protocol/catalog.js';
import { effectiveQuotaTokens, inputTotal, outputTotal, type InvocationRecord } from './types.js';

export interface ModelQuotaCap {
  maxRequests: number;
  maxTokens: number;
}

export const ModelQuotaCap: { UNKNOWN: ModelQuotaCap; UNAVAILABLE: ModelQuotaCap } = {
  UNKNOWN: { maxRequests: -1, maxTokens: -1 },
  UNAVAILABLE: { maxRequests: 0, maxTokens: 0 },
};

export function normalizeCap(cap: ModelQuotaCap): ModelQuotaCap {
  return {
    maxRequests: cap.maxRequests < 0 ? -1 : cap.maxRequests,
    maxTokens: cap.maxTokens < 0 ? -1 : cap.maxTokens,
  };
}

export function capIsUnknown(cap: ModelQuotaCap): boolean {
  return cap.maxRequests < 0 && cap.maxTokens < 0;
}

export function capIsUnavailable(cap: ModelQuotaCap): boolean {
  return cap.maxRequests === 0 && cap.maxTokens === 0;
}

export type QuotaPeriod = 'CURRENT' | 'PREVIOUS';

export type QuotaRestrictionKind = 'NONE' | 'REQUESTS' | 'TOKENS' | 'BOTH';

export interface QuotaImportDiffItem {
  tier: Tier;
  upstreamModel: string;
  displayModel: string;
  metricLabel: string;
  isTokenMetric: boolean;
  oldValue: number;
  newValue: number;
}

export interface QuotaImportPreview {
  parsedTiers: Record<string, Record<string, ModelQuotaCap>>;
  changes: QuotaImportDiffItem[];
}

export interface ModelCycleUsage {
  calls: number;
  tokens: number;
  hitRequestLimit: boolean;
  hitTokenLimit: boolean;
  lastSuccessAt: number | null;
  lastRequestLimitAt: number | null;
  lastTokenLimitAt: number | null;
  lastKnownLabel: string;
  lastKnownTier: Tier;
  lastTierAt: number | null;
}

export interface AccountModelQuotaStat {
  accountId: string;
  accountLabel: string;
  accountTier: Tier;
  isSchedulable: boolean;
  isEligible: boolean;
  calls: number;
  tokens: number;
  capRequests: number;
  capTokens: number;
  solidRequests: number;
  lockedRequests: number;
  solidTokens: number;
  lockedTokens: number;
  remainingRequests: number;
  restriction: QuotaRestrictionKind;
  overCapWithoutRestriction: boolean;
  retryableAfterLimit: boolean;
}

export interface ModelQuotaRowStat {
  upstreamModel: string;
  displayModel: string;
  isSingleAccount: boolean;
  calls: number;
  tokens: number;
  capRequests: number;
  capTokens: number;
  solidRequests: number;
  lockedRequests: number;
  solidTokens: number;
  lockedTokens: number;
  exactCalls: number;
  exactTokens: number;
  exactCapRequests: number;
  exactCapTokens: number;
  exactSolidRequests: number;
  exactLockedRequests: number;
  exactSolidTokens: number;
  exactLockedTokens: number;
  remainingRequests: number;
  restriction: QuotaRestrictionKind;
  overCapWithoutRestriction: boolean;
  perAccount: AccountModelQuotaStat[];
  retryableAfterLimit: boolean;
  hasRestrictedScopedAccount: boolean;
}

export interface PersistedState {
  isImported: boolean;
  importedBaseline: Record<string, Record<string, ModelQuotaCap>>;
  overrides: Record<string, Record<string, ModelQuotaCap>>;
}

/** 反序列化时字段类型不匹配（对应 Kotlin 解码抛错，整份状态回退默认值）。 */
class DecodeError extends Error {}

function capEquals(left: ModelQuotaCap, right: ModelQuotaCap): boolean {
  return left.maxRequests === right.maxRequests && left.maxTokens === right.maxTokens;
}

function emptyUsage(): ModelCycleUsage {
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
  };
}

function tierRank(tier: Tier): number {
  switch (tier) {
    case 'ULTRA':
      return 5;
    case 'ULTRA_TRIAL':
      return 4;
    case 'PRO':
      return 3;
    case 'PRO_TRIAL':
      return 2;
    case 'FREE':
      return 1;
    default:
      return 0;
  }
}

export function hasUnrecoveredRequestLimit(usage: ModelCycleUsage, afterClearedAt: number): boolean {
  const limitAt = usage.lastRequestLimitAt;
  if (limitAt === null) return false;
  if (limitAt <= afterClearedAt) return false;
  const successAt = usage.lastSuccessAt;
  return successAt === null || limitAt > successAt;
}

export function hasUnrecoveredTokenLimit(usage: ModelCycleUsage, afterClearedAt: number): boolean {
  const limitAt = usage.lastTokenLimitAt;
  if (limitAt === null) return false;
  if (limitAt <= afterClearedAt) return false;
  const successAt = usage.lastSuccessAt;
  return successAt === null || limitAt > successAt;
}

/** 没有配额尝试记录的历史调用：按 429 文案推断是否撞到日额度。 */
export function recordLegacyUsage(usage: ModelCycleUsage, item: InvocationRecord): ModelCycleUsage {
  const nextLabel = item.accountLabel.length > 0 ? item.accountLabel : usage.lastKnownLabel;
  const updateTier = item.tier !== AccountTier.UNKNOWN && (usage.lastTierAt === null || item.startedAt >= usage.lastTierAt);
  const nextTier = updateTier ? item.tier : usage.lastKnownTier;
  const nextTierAt = updateTier ? item.startedAt : usage.lastTierAt;
  const tail = { lastKnownLabel: nextLabel, lastKnownTier: nextTier, lastTierAt: nextTierAt };
  if (item.httpStatus === 429) {
    const msg = (item.error ?? '').toLowerCase();
    if (msg.includes('per minute')) return { ...usage, ...tail };
    if (msg.includes('日 token') || (msg.includes('per day') && msg.includes('token'))) {
      return {
        ...usage,
        hitTokenLimit: true,
        lastTokenLimitAt: Math.max(usage.lastTokenLimitAt ?? Number.MIN_SAFE_INTEGER, item.startedAt),
        ...tail,
      };
    }
    if (msg.includes('日请求') || (msg.includes('per day') && !msg.includes('token'))) {
      return {
        ...usage,
        hitRequestLimit: true,
        lastRequestLimitAt: Math.max(usage.lastRequestLimitAt ?? Number.MIN_SAFE_INTEGER, item.startedAt),
        ...tail,
      };
    }
    return { ...usage, ...tail };
  }
  if (item.status !== 'SUCCESS' && inputTotal(item) === null && outputTotal(item) === null && item.totalTokens === null) {
    return { ...usage, ...tail };
  }
  return {
    ...usage,
    calls: saturatingAdd(usage.calls, 1),
    tokens: saturatingAdd(usage.tokens, effectiveQuotaTokens(item)),
    lastSuccessAt: Math.max(usage.lastSuccessAt ?? Number.MIN_SAFE_INTEGER, item.startedAt),
    ...tail,
  };
}

function compareLatestTier(left: [string, ModelCycleUsage], right: [string, ModelCycleUsage]): number {
  const leftHas = left[1].lastTierAt !== null;
  const rightHas = right[1].lastTierAt !== null;
  if (leftHas !== rightHas) return leftHas ? 1 : -1;
  const leftAt = left[1].lastTierAt ?? Number.MIN_SAFE_INTEGER;
  const rightAt = right[1].lastTierAt ?? Number.MIN_SAFE_INTEGER;
  if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1;
  const leftRank = tierRank(left[1].lastKnownTier);
  const rightRank = tierRank(right[1].lastKnownTier);
  if (leftRank !== rightRank) return leftRank - rightRank;
  // thenByDescending { it.key }
  if (left[0] === right[0]) return 0;
  return left[0] < right[0] ? 1 : -1;
}

/** 该账号全部模型里最近一次已知的等级。 */
export function latestTier(modelMap: Record<string, ModelCycleUsage> | null | undefined): Tier | null {
  if (modelMap === null || modelMap === undefined) return null;
  const entries = Object.entries(modelMap).filter(([, usage]) => usage.lastKnownTier !== AccountTier.UNKNOWN);
  if (entries.length === 0) return null;
  let best = entries[0]!;
  for (const entry of entries) {
    if (compareLatestTier(entry, best) > 0) best = entry;
  }
  return best[1].lastKnownTier;
}

export function rowIsRestricted(row: ModelQuotaRowStat): boolean {
  return row.restriction !== 'NONE';
}

export function rowRawRequestRatio(row: ModelQuotaRowStat): number {
  return row.exactCapRequests > 0 ? row.exactCalls / row.exactCapRequests : 0;
}

export function rowRawTokenRatio(row: ModelQuotaRowStat): number {
  return row.exactCapTokens > 0 ? row.exactTokens / row.exactCapTokens : 0;
}

export function rowEffectiveRequestRatio(row: ModelQuotaRowStat): number {
  return row.exactCapRequests > 0 ? (row.exactSolidRequests + row.exactLockedRequests) / row.exactCapRequests : 0;
}

export function rowEffectiveTokenRatio(row: ModelQuotaRowStat): number {
  return row.exactCapTokens > 0 ? (row.exactSolidTokens + row.exactLockedTokens) / row.exactCapTokens : 0;
}

export function rowUrgency(row: ModelQuotaRowStat): number {
  if (rowIsRestricted(row)) return 2;
  return row.isSingleAccount ? Math.max(rowRawRequestRatio(row), rowRawTokenRatio(row) * 0.85) : rowEffectiveRequestRatio(row);
}

export function accountRawRequestRatio(stat: AccountModelQuotaStat): number {
  return stat.capRequests > 0 ? stat.calls / stat.capRequests : 0;
}

export function accountRawTokenRatio(stat: AccountModelQuotaStat): number {
  return stat.capTokens > 0 ? stat.tokens / stat.capTokens : 0;
}

export function accountEffectiveRequestRatio(stat: AccountModelQuotaStat): number {
  return stat.capRequests > 0 ? (stat.solidRequests + stat.lockedRequests) / stat.capRequests : 0;
}

export function accountEffectiveTokenRatio(stat: AccountModelQuotaStat): number {
  return stat.capTokens > 0 ? (stat.solidTokens + stat.lockedTokens) / stat.capTokens : 0;
}

export const ModelQuotaFormatting = {
  compactTokens(count: number): string {
    const sign = count < 0 ? '-' : '';
    const magnitude = Math.abs(count);
    if (magnitude < 1000) return `${sign}${magnitude}`;
    const units = ['K', 'M', 'B', 'T'];
    let scaled = magnitude / 1000;
    let unitIndex = 0;
    while (scaled >= 999.5 && unitIndex < units.length - 1) {
      scaled /= 1000;
      unitIndex += 1;
    }
    let formatted: string;
    if (scaled >= 100) formatted = scaled.toFixed(0);
    else if (scaled >= 10) formatted = scaled.toFixed(1).replace(/\.0$/, '');
    else formatted = scaled.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
    return `${sign}${formatted}${units[unitIndex]}`;
  },
};

export class QuotaImportException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaImportException';
  }
}

function tryDelete(file: string): boolean {
  try {
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDirectory(file: string): boolean {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function nonBlank(value: string | undefined): string | null {
  return value !== undefined && value.trim().length > 0 ? value : null;
}

function cloneCapMap(source: Record<string, Record<string, ModelQuotaCap>>): Record<string, Record<string, ModelQuotaCap>> {
  const out: Record<string, Record<string, ModelQuotaCap>> = {};
  for (const [tierKey, models] of Object.entries(source)) out[tierKey] = { ...models };
  return out;
}

function removeCap(map: Record<string, Record<string, ModelQuotaCap>>, tierKey: string, upstreamModel: string): void {
  const models = map[tierKey];
  if (models === undefined) return;
  delete models[upstreamModel];
  if (Object.keys(models).length === 0) delete map[tierKey];
}

function decodeCap(value: Json): ModelQuotaCap {
  if (!isObject(value)) throw new DecodeError('cap');
  const maxRequests = integer(value['maxRequests']);
  const maxTokens = long(value['maxTokens']);
  if (maxRequests === null || maxTokens === null) throw new DecodeError('cap');
  return { maxRequests, maxTokens };
}

function decodeCapMap(value: Json): Record<string, Record<string, ModelQuotaCap>> {
  if (!isObject(value)) throw new DecodeError('tiers');
  const out: Record<string, Record<string, ModelQuotaCap>> = {};
  for (const [tierKey, models] of Object.entries(value)) {
    if (!isObject(models)) throw new DecodeError('tiers');
    const map: Record<string, ModelQuotaCap> = {};
    for (const [model, cap] of Object.entries(models)) map[model] = decodeCap(cap);
    out[tierKey] = map;
  }
  return out;
}

function emptyState(): PersistedState {
  return { isImported: false, importedBaseline: {}, overrides: {} };
}

function decodePersistedState(value: Json): PersistedState {
  if (!isObject(value)) throw new DecodeError('state');
  const imported: Json = value['importedBaseline'];
  const overrides: Json = value['overrides'];
  const flag: Json = value['isImported'];
  let isImported = false;
  if (flag !== undefined && flag !== null) {
    const parsed = boolean(flag);
    if (parsed === null) throw new DecodeError('isImported');
    isImported = parsed;
  }
  return {
    isImported,
    importedBaseline: imported === undefined || imported === null ? {} : decodeCapMap(imported),
    overrides: overrides === undefined || overrides === null ? {} : decodeCapMap(overrides),
  };
}

/** 与 kotlinx prettyPrint 一致：4 空格缩进、空对象写成 {}。 */
function prettyJson(value: JsonValue, depth: number = 0): string {
  const indent = '    '.repeat(depth + 1);
  if (isObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return '{}';
    const body = entries.map(([key, field]) => `${indent}${JSON.stringify(key)}: ${prettyJson(field, depth + 1)}`).join(',\n');
    return `{\n${body}\n${'    '.repeat(depth)}}`;
  }
  if (isArray(value)) {
    if (value.length === 0) return '[]';
    const body = value.map((item) => `${indent}${prettyJson(item, depth + 1)}`).join(',\n');
    return `[\n${body}\n${'    '.repeat(depth)}]`;
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null) return 'null';
  return String(value);
}

function parseStrictLong(raw: string): number | null {
  if (!/^[+-]?\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[fFdD]?$/;

function parseDecimal(raw: string): number | null {
  if (!DECIMAL_PATTERN.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 导入值解析：字符串/数值都接受，负数与未知标记归一为 -1。 */
function importedQuotaValue(element: Json): number | null {
  if (element === undefined) return null;
  if (element === null) return -1;
  if (typeof element !== 'string' && typeof element !== 'number' && typeof element !== 'boolean') return null;
  if (typeof element === 'string') {
    const cleaned = element.replace(/,/g, '').trim().toLowerCase();
    if (cleaned === 'unknown' || cleaned === '未知' || cleaned === '-') return -1;
    return importedQuotaContent(cleaned);
  }
  return importedQuotaContent(String(element));
}

function importedQuotaContent(content: string): number | null {
  const asLong = parseStrictLong(content);
  if (asLong !== null) return asLong < 0 ? -1 : asLong;
  const asDouble = parseDecimal(content);
  if (asDouble !== null) {
    if (asDouble < 0) return -1;
    if (asDouble >= 9_223_372_036_854_775_807.5) return null;
    return Math.round(asDouble);
  }
  return null;
}

/** 取第一个存在的键（JsonNull 算存在，对应 Kotlin 的 ?: 只跳过缺省）。 */
function firstPresent(source: { [key: string]: JsonValue }, keys: string[]): Json {
  for (const key of keys) {
    const field: Json = source[key];
    if (field !== undefined) return field;
  }
  return undefined;
}

function isAccountEligible(account: Account, upstreamModel: string, catalog: Catalog | null): boolean {
  if (isExcludedAlias(upstreamModel)) return false;
  if (catalog !== null) return catalog.accepts(account, upstreamModel);
  const directory = account.models?.filter((model) => !isExcludedAlias(model.name)) ?? null;
  if (directory !== null && directory.length > 0) {
    return directory.some((model) => model.name === upstreamModel && availableTo(model, account.tier));
  }
  return isKnownBuiltInModel(upstreamModel) && builtInTierAllows(upstreamModel, account.tier);
}

function cooldownRestriction(reason: string): QuotaRestrictionKind {
  const lower = reason.toLowerCase();
  const hasTokens = lower.includes('日 token');
  const hasRequests = lower.includes('日请求');
  if (hasRequests && hasTokens) return 'BOTH';
  if (hasTokens) return 'TOKENS';
  if (hasRequests) return 'REQUESTS';
  return 'NONE';
}

function historicalAccount(id: string, label: string, tier: Tier): Account {
  return {
    id,
    label,
    enabled: false,
    signedIn: false,
    email: '',
    authUser: 0,
    tier,
    revision: randomUUID(),
    verification: null,
    loginRequired: false,
    successes: 0,
    failures: 0,
    cooldowns: {},
    cooldownClearedAt: 0,
    models: null,
    storedCookies: [],
  };
}

export class ModelQuotaStore {
  private readonly file: string | null;
  private state: PersistedState;

  constructor(file: string | null) {
    this.file = file;
    this.state = this.loadInitial();
  }

  get snapshot(): PersistedState {
    return this.state;
  }

  get sourceLabel(): string {
    return this.sourceLabelFor(this.state);
  }

  get canRestoreAll(): boolean {
    return this.hasCustomizations(this.state);
  }

  static normalizeTier(tier: Tier): Tier {
    return quotaTier(tier);
  }

  static builtInCap(upstreamModel: string, tier: Tier): ModelQuotaCap {
    const model = canonicalUpstreamModel(upstreamModel).toLowerCase();
    const effective = ModelQuotaStore.normalizeTier(tier);
    const pick = (free: [number, number], pro: [number, number], ultra: [number, number]): ModelQuotaCap => {
      const chosen = effective === 'ULTRA' || effective === 'ULTRA_TRIAL' ? ultra : effective === 'PRO' || effective === 'PRO_TRIAL' ? pro : free;
      return { maxRequests: chosen[0], maxTokens: chosen[1] };
    };
    switch (model) {
      case 'gemini-4-neon':
        return pick([0, 0], [50, 15_000_000], [100, 15_000_000]);
      case 'gemini-4-carbon':
        return pick([0, 0], [0, 0], [150, 20_000_000]);
      case 'gemini-4-hydrogen':
      case 'gemini-helium':
        return pick([50, 10_000_000], [100, 25_000_000], [150, 35_000_000]);
      case 'gemini-3.1-pro-preview':
        return pick([0, 0], [50, 13_000_000], [100, 16_000_000]);
      case 'gemini-3.8-flash':
      case 'gemini-3.6-flash':
        return pick([50, 5_000_000], [100, 25_000_000], [150, 30_000_000]);
      case 'gemini-3-flash-preview':
        return pick([50, 5_000_000], [100, 11_000_000], [150, 15_000_000]);
      case 'gemini-3.5-flash-lite':
        return pick([100, 11_000_000], [100, 25_000_000], [150, 30_000_000]);
      case 'gemini-3.1-flash-lite':
        return pick([100, 5_000_000], [100, 11_000_000], [150, 15_000_000]);
      default:
        return ModelQuotaCap.UNKNOWN;
    }
  }

  /** 按调用记录聚合每个账号、每个模型的周期用量；旧记录没有尝试列表时走 recordLegacy。 */
  static aggregateUsage(
    records: InvocationRecord[],
    since: number = Number.MIN_SAFE_INTEGER,
    untilExclusive: number = Number.MAX_SAFE_INTEGER,
  ): Record<string, Record<string, ModelCycleUsage>> {
    const out = new Map<string, Map<string, ModelCycleUsage>>();
    const sorted = [...records].sort((left, right) => left.startedAt - right.startedAt);
    for (const record of sorted) {
      const attempts = record.quotaAttempts;
      if (attempts !== null) {
        for (const attempt of attempts) {
          const ts = attempt.startedAt ?? record.startedAt;
          if (ts < since || ts >= untilExclusive) continue;
          if (attempt.accountId.trim().length === 0) continue;
          const rawModel =
            attempt.upstreamModel.trim().length > 0
              ? attempt.upstreamModel
              : record.upstreamModel.trim().length > 0
                ? record.upstreamModel
                : record.model;
          const upstream = canonicalUpstreamModel(rawModel);
          if (upstream.length === 0) continue;
          let map = out.get(attempt.accountId);
          if (map === undefined) {
            map = new Map<string, ModelCycleUsage>();
            out.set(attempt.accountId, map);
          }
          const prev = map.get(upstream) ?? emptyUsage();
          const recordLabel = record.accountId === attempt.accountId ? record.accountLabel : '';
          const label =
            attempt.accountLabel.length > 0
              ? attempt.accountLabel
              : recordLabel.length > 0
                ? recordLabel
                : prev.lastKnownLabel;
          const candidateTier =
            attempt.tier !== AccountTier.UNKNOWN
              ? attempt.tier
              : record.accountId === attempt.accountId && record.tier !== AccountTier.UNKNOWN
                ? record.tier
                : AccountTier.UNKNOWN;
          const updateTier = candidateTier !== AccountTier.UNKNOWN && (prev.lastTierAt === null || ts >= prev.lastTierAt);
          const tier = updateTier ? candidateTier : prev.lastKnownTier;
          const nextTierAt = updateTier ? ts : prev.lastTierAt;
          const nextSuccessAt = attempt.countedCall ? Math.max(prev.lastSuccessAt ?? Number.MIN_SAFE_INTEGER, ts) : prev.lastSuccessAt;
          const nextRequestLimitAt = attempt.hitRequestLimit
            ? Math.max(prev.lastRequestLimitAt ?? Number.MIN_SAFE_INTEGER, ts)
            : prev.lastRequestLimitAt;
          const nextTokenLimitAt = attempt.hitTokenLimit
            ? Math.max(prev.lastTokenLimitAt ?? Number.MIN_SAFE_INTEGER, ts)
            : prev.lastTokenLimitAt;
          map.set(upstream, {
            calls: attempt.countedCall ? saturatingAdd(prev.calls, 1) : prev.calls,
            tokens: attempt.countedCall ? saturatingAdd(prev.tokens, Math.max(attempt.tokens, 0)) : prev.tokens,
            hitRequestLimit: prev.hitRequestLimit || attempt.hitRequestLimit,
            hitTokenLimit: prev.hitTokenLimit || attempt.hitTokenLimit,
            lastSuccessAt: nextSuccessAt,
            lastRequestLimitAt: nextRequestLimitAt,
            lastTokenLimitAt: nextTokenLimitAt,
            lastKnownLabel: label,
            lastKnownTier: tier,
            lastTierAt: nextTierAt,
          });
        }
        continue;
      }
      if (record.startedAt < since || record.startedAt >= untilExclusive) continue;
      const accId = record.accountId !== null && record.accountId.trim().length > 0 ? record.accountId : null;
      if (accId === null) continue;
      const rawModel = record.upstreamModel.trim().length > 0 ? record.upstreamModel : record.model;
      const upstream = canonicalUpstreamModel(rawModel);
      if (upstream.length === 0) continue;
      let map = out.get(accId);
      if (map === undefined) {
        map = new Map<string, ModelCycleUsage>();
        out.set(accId, map);
      }
      map.set(upstream, recordLegacyUsage(map.get(upstream) ?? emptyUsage(), record));
    }
    const result: Record<string, Record<string, ModelCycleUsage>> = {};
    for (const [accountId, map] of out) {
      const models: Record<string, ModelCycleUsage> = {};
      for (const [upstream, usage] of map) models[upstream] = usage;
      result[accountId] = models;
    }
    return result;
  }

  /** 目录、内置默认、用量与生效中的冷却共同决定模型顺序，去重且保持首次出现的位置。 */
  static orderedUniqueUpstreamModels(
    catalogModels: string[],
    usageByAccount: Record<string, Record<string, ModelCycleUsage>>,
    accounts: Account[],
    now: number = Date.now(),
    excludeAliases: boolean = true,
  ): string[] {
    const seen = new Set<string>();
    const add = (raw: string): void => {
      const upstream = canonicalUpstreamModel(raw);
      if (upstream.length > 0 && (!excludeAliases || !isExcludedAlias(upstream))) seen.add(upstream);
    };
    for (const model of catalogModels) add(model);
    for (const base of defaultUpstreamModels()) add(base);
    for (const map of Object.values(usageByAccount)) {
      for (const key of Object.keys(map).sort()) add(key);
    }
    for (const account of accounts) {
      for (const [model, cooldown] of Object.entries(account.cooldowns)) {
        if (model.trim().length > 0 && cooldown.until > now) add(model);
      }
    }
    return [...seen];
  }

  hasCustomizations(current: PersistedState = this.state): boolean {
    for (const source of [current.importedBaseline, current.overrides]) {
      for (const [tierKey, map] of Object.entries(source)) {
        const tier = tierFromRawOrLegacy(tierKey);
        for (const [model, cap] of Object.entries(map)) {
          const upstream = canonicalUpstreamModel(model);
          if (upstream.length > 0 && !isExcludedAlias(upstream) && !capEquals(normalizeCap(cap), ModelQuotaStore.builtInCap(upstream, tier))) {
            return true;
          }
        }
      }
    }
    return false;
  }

  configuredUpstreamModels(current: PersistedState = this.state): string[] {
    const set = new Set<string>();
    for (const source of [current.importedBaseline, current.overrides]) {
      for (const map of Object.values(source)) {
        for (const key of Object.keys(map)) {
          const upstream = canonicalUpstreamModel(key);
          if (upstream.length > 0 && !isExcludedAlias(upstream)) set.add(upstream);
        }
      }
    }
    return [...set].sort();
  }

  sourceLabelFor(current: PersistedState = this.state): string {
    return this.hasCustomizations(current) ? '自定义' : '默认';
  }

  baselineCap(upstreamModel: string, tier: Tier, current: PersistedState = this.state): ModelQuotaCap {
    const canonical = canonicalUpstreamModel(upstreamModel);
    const effectiveTier = ModelQuotaStore.normalizeTier(tier);
    return ModelQuotaStore.builtInCap(canonical, effectiveTier);
  }

  cap(upstreamModel: string, tier: Tier, current: PersistedState = this.state): ModelQuotaCap {
    const canonical = canonicalUpstreamModel(upstreamModel);
    const effectiveTier = ModelQuotaStore.normalizeTier(tier);
    const override: ModelQuotaCap | undefined = current.overrides[effectiveTier]?.[canonical];
    if (override !== undefined) return normalizeCap(override);
    const imported: ModelQuotaCap | undefined = current.importedBaseline[effectiveTier]?.[canonical];
    if (imported !== undefined) return normalizeCap(imported);
    return ModelQuotaStore.builtInCap(canonical, effectiveTier);
  }

  isModified(upstreamModel: string, tier: Tier, current: PersistedState = this.state): boolean {
    const canonical = canonicalUpstreamModel(upstreamModel);
    const effectiveTier = ModelQuotaStore.normalizeTier(tier);
    return !capEquals(this.cap(canonical, effectiveTier, current), this.baselineCap(canonical, effectiveTier, current));
  }

  modifiedCount(tier: Tier, models: string[], current: PersistedState = this.state): number {
    return models.filter((model) => this.isModified(model, tier, current)).length;
  }

  setCap(newCap: ModelQuotaCap, upstreamModel: string, tier: Tier): void {
    const canonical = canonicalUpstreamModel(upstreamModel);
    if (canonical.length === 0 || isExcludedAlias(canonical)) return;
    const effectiveTier = ModelQuotaStore.normalizeTier(tier);
    const clamped = normalizeCap(newCap);
    const current = this.state;
    const base = this.baselineCap(canonical, effectiveTier, current);
    const nextImported = cloneCapMap(current.importedBaseline);
    removeCap(nextImported, effectiveTier, canonical);
    const nextOverrides = cloneCapMap(current.overrides);
    if (capEquals(clamped, base)) {
      removeCap(nextOverrides, effectiveTier, canonical);
    } else {
      const map = nextOverrides[effectiveTier] ?? (nextOverrides[effectiveTier] = {});
      map[canonical] = clamped;
    }
    this.saveLocked({
      isImported: Object.keys(nextImported).length > 0,
      importedBaseline: nextImported,
      overrides: nextOverrides,
    });
  }

  restoreDefault(upstreamModel: string, tier: Tier): void {
    const canonical = canonicalUpstreamModel(upstreamModel);
    const effectiveTier = ModelQuotaStore.normalizeTier(tier);
    const current = this.state;
    const nextImported = cloneCapMap(current.importedBaseline);
    removeCap(nextImported, effectiveTier, canonical);
    const nextOverrides = cloneCapMap(current.overrides);
    removeCap(nextOverrides, effectiveTier, canonical);
    this.saveLocked({
      isImported: Object.keys(nextImported).length > 0,
      importedBaseline: nextImported,
      overrides: nextOverrides,
    });
  }

  restoreAllDefaults(): void {
    this.saveLocked(emptyState());
  }

  exportJson(models: string[], current: PersistedState = this.state): string {
    const allModels = [...models, ...this.configuredUpstreamModels(current)];
    const uniqueModels = [...new Set(allModels.map((model) => canonicalUpstreamModel(model)))]
      .filter((model) => model.length > 0 && !isExcludedAlias(model))
      .sort();
    const tiers: { [key: string]: JsonValue } = {};
    for (const tier of QUOTA_TIERS) {
      const modelMap: { [key: string]: JsonValue } = {};
      for (const upstream of uniqueModels) {
        const cap = this.cap(upstream, tier, current);
        modelMap[canonicalDisplayModel(upstream)] = { maxRequests: cap.maxRequests, maxTokens: cap.maxTokens };
      }
      tiers[ACCOUNT_TIER_LABEL[tier]] = modelMap;
    }
    return prettyJson({ version: 1, tiers });
  }

  previewImport(jsonString: string, current: PersistedState = this.state): QuotaImportPreview {
    const trimmed = jsonString.trim();
    if (trimmed.length === 0) throw new QuotaImportException('剪贴板为空');
    let root: JsonValue;
    try {
      root = parseJson(trimmed);
    } catch {
      throw new QuotaImportException('剪贴板内容不是有效的配额 JSON');
    }
    if (!isObject(root)) throw new QuotaImportException('剪贴板内容不是有效的配额 JSON');
    const tiersRaw: Json = root['tiers'];
    const tiersNode = isObject(tiersRaw) ? tiersRaw : root;
    const parsedTiers: Record<string, Record<string, ModelQuotaCap>> = {};
    const diffs: QuotaImportDiffItem[] = [];

    for (const [rawTierName, modelsValue] of Object.entries(tiersNode)) {
      const tier = tierFromRawOrLegacy(rawTierName);
      if (!QUOTA_TIERS.includes(tier)) continue;
      if (!isObject(modelsValue)) continue;
      for (const [rawModelKey, capValue] of Object.entries(modelsValue)) {
        const upstream = canonicalUpstreamModel(rawModelKey);
        if (upstream.length === 0 || isExcludedAlias(upstream)) continue;
        const existing = this.cap(upstream, tier, current);
        let nextReq = existing.maxRequests;
        let nextTok = existing.maxTokens;
        let matched = false;

        if (isObject(capValue)) {
          const reqValue = importedQuotaValue(firstPresent(capValue, ['maxRequests', 'requests', 'rpd']));
          if (reqValue !== null) {
            nextReq = reqValue < 0 ? -1 : Math.min(reqValue, 2_147_483_647);
            matched = true;
          }
          const tokValue = importedQuotaValue(firstPresent(capValue, ['maxTokens', 'tokens', 'tpd']));
          if (tokValue !== null) {
            nextTok = tokValue < 0 ? -1 : tokValue;
            matched = true;
          }
        } else if (isArray(capValue) && capValue.length >= 2) {
          const reqValue = importedQuotaValue(capValue[0]);
          const tokValue = importedQuotaValue(capValue[1]);
          if (reqValue !== null && tokValue !== null) {
            nextReq = reqValue < 0 ? -1 : Math.min(reqValue, 2_147_483_647);
            nextTok = tokValue < 0 ? -1 : tokValue;
            matched = true;
          }
        }
        if (!matched) continue;

        const newCap: ModelQuotaCap = { maxRequests: nextReq, maxTokens: nextTok };
        const models = parsedTiers[tier] ?? (parsedTiers[tier] = {});
        models[upstream] = newCap;
        const display = canonicalDisplayModel(upstream);
        if (nextReq !== existing.maxRequests) {
          diffs.push({
            tier,
            upstreamModel: upstream,
            displayModel: display,
            metricLabel: '次数',
            isTokenMetric: false,
            oldValue: existing.maxRequests,
            newValue: nextReq,
          });
        }
        if (nextTok !== existing.maxTokens) {
          diffs.push({
            tier,
            upstreamModel: upstream,
            displayModel: display,
            metricLabel: 'Token',
            isTokenMetric: true,
            oldValue: existing.maxTokens,
            newValue: nextTok,
          });
        }
      }
    }

    if (Object.keys(parsedTiers).length === 0) throw new QuotaImportException('剪贴板内容不是有效的配额 JSON');
    diffs.sort(
      (left, right) =>
        ACCOUNT_TIER_ENTRIES.indexOf(left.tier) - ACCOUNT_TIER_ENTRIES.indexOf(right.tier) ||
        compareText(left.displayModel, right.displayModel) ||
        compareText(left.metricLabel, right.metricLabel),
    );
    return { parsedTiers, changes: diffs };
  }

  applyImport(preview: QuotaImportPreview): void {
    const current = this.state;
    const nextImported = cloneCapMap(current.importedBaseline);
    const nextOverrides = cloneCapMap(current.overrides);
    for (const [tierKey, modelCaps] of Object.entries(preview.parsedTiers)) {
      const tier = tierFromRawOrLegacy(tierKey);
      for (const [upstream, importedCap] of Object.entries(modelCaps)) {
        if (nextImported[tierKey] !== undefined) delete nextImported[tierKey]![upstream];
        if (capEquals(importedCap, ModelQuotaStore.builtInCap(upstream, tier))) {
          if (nextOverrides[tierKey] !== undefined) delete nextOverrides[tierKey]![upstream];
        } else {
          const map = nextOverrides[tierKey] ?? (nextOverrides[tierKey] = {});
          map[upstream] = importedCap;
        }
      }
      if (nextImported[tierKey] !== undefined && Object.keys(nextImported[tierKey]!).length === 0) delete nextImported[tierKey];
      if (nextOverrides[tierKey] !== undefined && Object.keys(nextOverrides[tierKey]!).length === 0) delete nextOverrides[tierKey];
    }
    this.saveLocked({
      isImported: Object.keys(nextImported).length > 0,
      importedBaseline: nextImported,
      overrides: nextOverrides,
    });
  }

  /** models 为空表示「全部已知模型」：目录、内置默认、用量与生效中的冷却。 */
  computeModelStats(params: {
    models: string[];
    catalog?: Catalog | null;
    accounts: Account[];
    unsupportedAccountIds?: Set<string>;
    accountLabels?: Record<string, string>;
    accountTiers?: Record<string, Tier>;
    usageByAccount: Record<string, Record<string, ModelCycleUsage>>;
    period: QuotaPeriod;
    scopedAccountId: string | null;
    now?: number;
    current?: PersistedState;
  }): { used: ModelQuotaRowStat[]; unused: ModelQuotaRowStat[] } {
    const catalog = params.catalog ?? null;
    const catalogModels = catalog === null ? [] : catalog.entries.map((entry) => entry.model.name);
    const now = params.now ?? Date.now();
    const current = params.current ?? this.state;
    const uniqueModels = ModelQuotaStore.orderedUniqueUpstreamModels(
      [...params.models, ...catalogModels],
      params.usageByAccount,
      params.accounts,
      now,
    );
    const targetAccounts = params.scopedAccountId !== null ? params.accounts.filter((account) => account.id === params.scopedAccountId) : params.accounts;

    const used: ModelQuotaRowStat[] = [];
    const unused: ModelQuotaRowStat[] = [];

    for (const upstream of uniqueModels) {
      const row = this.buildRowStat({
        upstreamModel: upstream,
        targetAccounts,
        allAccounts: params.accounts,
        catalog,
        unsupportedAccountIds: params.unsupportedAccountIds,
        accountLabels: params.accountLabels,
        accountTiers: params.accountTiers,
        usageByAccount: params.usageByAccount,
        period: params.period,
        scopedAccountId: params.scopedAccountId,
        isSingleAccount: params.scopedAccountId !== null,
        now,
        current,
      });
      if (row.calls > 0 || row.tokens > 0 || rowIsRestricted(row) || row.hasRestrictedScopedAccount || row.lockedRequests > 0 || row.lockedTokens > 0) {
        used.push(row);
      } else {
        unused.push(row);
      }
    }

    used.sort((left, right) => {
      const leftRestricted = rowIsRestricted(left);
      const rightRestricted = rowIsRestricted(right);
      if (leftRestricted !== rightRestricted) return leftRestricted ? -1 : 1;
      const urgencyDiff = rowUrgency(right) - rowUrgency(left);
      if (Math.abs(urgencyDiff) > 0.0001) return urgencyDiff > 0 ? 1 : -1;
      if (left.calls !== right.calls) return right.calls - left.calls;
      return compareText(left.displayModel, right.displayModel);
    });
    return { used, unused };
  }

  buildRowStat(params: {
    upstreamModel: string;
    targetAccounts: Account[];
    allAccounts: Account[];
    catalog?: Catalog | null;
    unsupportedAccountIds?: Set<string>;
    accountLabels?: Record<string, string>;
    accountTiers?: Record<string, Tier>;
    usageByAccount: Record<string, Record<string, ModelCycleUsage>>;
    period: QuotaPeriod;
    scopedAccountId?: string | null;
    isSingleAccount: boolean;
    now?: number;
    current?: PersistedState;
  }): ModelQuotaRowStat {
    const { upstreamModel, targetAccounts, allAccounts, usageByAccount, period, isSingleAccount } = params;
    const catalog = params.catalog ?? null;
    const unsupportedAccountIds = params.unsupportedAccountIds ?? new Set<string>();
    const accountLabels = params.accountLabels ?? {};
    const accountTiers = params.accountTiers ?? {};
    const scopedAccountId = params.scopedAccountId ?? null;
    const now = params.now ?? Date.now();
    const current = params.current ?? this.state;

    // 已删除账号按用量记录补全，保证当前周期与上一周期的用量与上限不丢。
    const detailAccounts: Account[] = allAccounts.length > 0 ? [...allAccounts] : [...targetAccounts];
    const historicalIds = new Set<string>();
    const existingIds = new Set(detailAccounts.map((account) => account.id));
    for (const [accountId, modelMap] of Object.entries(usageByAccount)) {
      if (existingIds.has(accountId) || Object.keys(modelMap).length === 0) continue;
      historicalIds.add(accountId);
      const sample: ModelCycleUsage | undefined = modelMap[upstreamModel] ?? Object.values(modelMap)[0];
      const restoredLabel = nonBlank(accountLabels[accountId]) ?? nonBlank(sample?.lastKnownLabel) ?? '历史账号';
      const labelTier = accountTiers[accountId];
      const restoredTier =
        latestTier(modelMap) ?? (labelTier !== undefined && labelTier !== AccountTier.UNKNOWN ? labelTier : AccountTier.UNKNOWN);
      detailAccounts.push(historicalAccount(accountId, restoredLabel, restoredTier));
    }

    const allPerAccount = detailAccounts
      .map((account) => {
        const modelMap: Record<string, ModelCycleUsage> | undefined = usageByAccount[account.id];
        return this.accountStat({
          account,
          upstreamModel,
          usage: modelMap?.[upstreamModel],
          historicalCycleTier: latestTier(modelMap),
          period,
          catalog,
          unsupportedAccountIds,
          now,
          current,
        });
      })
      .sort((left, right) => {
        const leftUrgency = Math.max(accountRawRequestRatio(left), accountRawTokenRatio(left) * 0.85);
        const rightUrgency = Math.max(accountRawRequestRatio(right), accountRawTokenRatio(right) * 0.85);
        const leftRestricted = left.restriction !== 'NONE';
        const rightRestricted = right.restriction !== 'NONE';
        if (leftRestricted !== rightRestricted) return leftRestricted ? -1 : 1;
        if (Math.abs(leftUrgency - rightUrgency) > 0.0001) return rightUrgency - leftUrgency;
        return right.calls - left.calls;
      });

    const displayModel = canonicalDisplayModel(upstreamModel);
    if (isSingleAccount) {
      const singleId = scopedAccountId ?? targetAccounts[0]?.id;
      const single = singleId === undefined ? undefined : allPerAccount.find((item) => item.accountId === singleId);
      if (single !== undefined) {
        return {
          upstreamModel,
          displayModel,
          isSingleAccount: true,
          calls: single.calls,
          tokens: single.tokens,
          capRequests: single.capRequests,
          capTokens: single.capTokens,
          solidRequests: single.solidRequests,
          lockedRequests: single.lockedRequests,
          solidTokens: single.solidTokens,
          lockedTokens: single.lockedTokens,
          exactCalls: single.calls,
          exactTokens: single.tokens,
          exactCapRequests: single.capRequests,
          exactCapTokens: single.capTokens,
          exactSolidRequests: single.solidRequests,
          exactLockedRequests: single.lockedRequests,
          exactSolidTokens: single.solidTokens,
          exactLockedTokens: single.lockedTokens,
          remainingRequests: single.remainingRequests,
          restriction: single.restriction,
          overCapWithoutRestriction: single.overCapWithoutRestriction,
          perAccount: allPerAccount,
          retryableAfterLimit: single.retryableAfterLimit,
          hasRestrictedScopedAccount: single.restriction !== 'NONE',
        };
      }
    }

    const scopedPerAccount =
      period === 'PREVIOUS'
        ? allPerAccount
        : allPerAccount.filter((item) => {
            if (targetAccounts.some((account) => account.id === item.accountId)) return true;
            return historicalIds.has(item.accountId);
          });

    let calls = 0;
    let tokens = 0;
    let capR = 0;
    let capT = 0;
    let solidR = 0;
    let lockedR = 0;
    let solidT = 0;
    let lockedT = 0;
    let exactCalls = 0;
    let exactTokens = 0;
    let exactCapR = 0;
    let exactCapT = 0;
    let exactSolidR = 0;
    let exactLockedR = 0;
    let exactSolidT = 0;
    let exactLockedT = 0;
    let rem = 0;
    let activeEligibleCount = 0;
    let restrictedActiveCount = 0;
    let retryableRestrictedCount = 0;
    let hasUnknownCapReq = false;
    let hasUnknownCapTok = false;
    let hasUnknownRemReq = false;

    for (const item of scopedPerAccount) {
      calls = saturatingAdd(calls, item.calls);
      tokens = saturatingAdd(tokens, item.tokens);
      exactCalls += item.calls;
      exactTokens += item.tokens;
      if (period === 'PREVIOUS') {
        if (item.capRequests < 0) {
          hasUnknownCapReq = true;
        } else {
          capR = saturatingAdd(capR, item.capRequests);
          solidR = saturatingAdd(solidR, item.solidRequests);
          lockedR = saturatingAdd(lockedR, item.lockedRequests);
          exactCapR += item.capRequests;
          exactSolidR += item.solidRequests;
          exactLockedR += item.lockedRequests;
        }
        if (item.capTokens < 0) {
          hasUnknownCapTok = true;
        } else {
          capT = saturatingAdd(capT, item.capTokens);
          solidT = saturatingAdd(solidT, item.solidTokens);
          lockedT = saturatingAdd(lockedT, item.lockedTokens);
          exactCapT += item.capTokens;
          exactSolidT += item.solidTokens;
          exactLockedT += item.lockedTokens;
        }
        if (item.capRequests !== 0 || item.calls > 0 || item.restriction !== 'NONE') {
          activeEligibleCount += 1;
          if (item.restriction !== 'NONE') restrictedActiveCount += 1;
        }
      } else if (item.isSchedulable && item.isEligible) {
        if (item.capRequests < 0) {
          hasUnknownCapReq = true;
          if (item.restriction === 'NONE') hasUnknownRemReq = true;
        } else {
          capR = saturatingAdd(capR, item.capRequests);
          solidR = saturatingAdd(solidR, item.solidRequests);
          lockedR = saturatingAdd(lockedR, item.lockedRequests);
          exactCapR += item.capRequests;
          exactSolidR += item.solidRequests;
          exactLockedR += item.lockedRequests;
          rem = saturatingAdd(rem, item.remainingRequests);
        }
        if (item.capTokens < 0) {
          hasUnknownCapTok = true;
        } else {
          capT = saturatingAdd(capT, item.capTokens);
          solidT = saturatingAdd(solidT, item.solidTokens);
          lockedT = saturatingAdd(lockedT, item.lockedTokens);
          exactCapT += item.capTokens;
          exactSolidT += item.solidTokens;
          exactLockedT += item.lockedTokens;
        }
        activeEligibleCount += 1;
        if (item.restriction !== 'NONE') {
          restrictedActiveCount += 1;
          if (item.retryableAfterLimit) retryableRestrictedCount += 1;
        }
      } else if (item.calls > 0 || item.tokens > 0) {
        capR = saturatingAdd(capR, item.calls);
        capT = saturatingAdd(capT, item.tokens);
        solidR = saturatingAdd(solidR, item.calls);
        solidT = saturatingAdd(solidT, item.tokens);
        exactCapR += item.calls;
        exactCapT += item.tokens;
        exactSolidR += item.calls;
        exactSolidT += item.tokens;
      }
    }

    const allRestricted = activeEligibleCount > 0 && restrictedActiveCount === activeEligibleCount;
    const hasRestrictedInScope = scopedPerAccount.some((item) => item.restriction !== 'NONE');
    const restriction: QuotaRestrictionKind = allRestricted ? 'BOTH' : 'NONE';
    const poolRetryable = allRestricted && retryableRestrictedCount > 0;
    const finalCapR = hasUnknownCapReq ? -1 : capR;
    const finalCapT = hasUnknownCapTok ? -1 : capT;
    const finalExactCapR = hasUnknownCapReq ? -1 : exactCapR;
    const finalExactCapT = hasUnknownCapTok ? -1 : exactCapT;
    const finalRem = period === 'PREVIOUS' || allRestricted ? 0 : hasUnknownRemReq ? -1 : rem;
    const overCap =
      !allRestricted &&
      finalExactCapR > 0 &&
      finalRem === 0 &&
      (exactCalls >= finalExactCapR || (finalExactCapT > 0 && exactTokens >= finalExactCapT));

    return {
      upstreamModel,
      displayModel,
      isSingleAccount: false,
      calls,
      tokens,
      capRequests: finalCapR,
      capTokens: finalCapT,
      solidRequests: solidR,
      lockedRequests: lockedR,
      solidTokens: solidT,
      lockedTokens: lockedT,
      exactCalls,
      exactTokens,
      exactCapRequests: finalExactCapR,
      exactCapTokens: finalExactCapT,
      exactSolidRequests: exactSolidR,
      exactLockedRequests: exactLockedR,
      exactSolidTokens: exactSolidT,
      exactLockedTokens: exactLockedT,
      remainingRequests: finalRem,
      restriction,
      overCapWithoutRestriction: overCap,
      perAccount: allPerAccount,
      retryableAfterLimit: poolRetryable,
      hasRestrictedScopedAccount: hasRestrictedInScope,
    };
  }

  accountStat(params: {
    account: Account;
    upstreamModel: string;
    usage: ModelCycleUsage | null | undefined;
    period: QuotaPeriod;
    catalog?: Catalog | null;
    unsupportedAccountIds?: Set<string>;
    now?: number;
    current?: PersistedState;
    historicalCycleTier?: Tier | null;
  }): AccountModelQuotaStat {
    const { account, upstreamModel, usage, period } = params;
    const catalog = params.catalog ?? null;
    const unsupportedAccountIds = params.unsupportedAccountIds ?? new Set<string>();
    const now = params.now ?? Date.now();
    const current = params.current ?? this.state;
    const historicalCycleTier = params.historicalCycleTier ?? null;

    const canonical = canonicalUpstreamModel(upstreamModel);
    const schedulable = accountAvailable(account) && !unsupportedAccountIds.has(account.id);
    let effectiveTier: Tier;
    if (period === 'PREVIOUS') {
      if (historicalCycleTier !== null && historicalCycleTier !== AccountTier.UNKNOWN) effectiveTier = historicalCycleTier;
      else if (usage !== null && usage !== undefined && usage.lastKnownTier !== AccountTier.UNKNOWN) effectiveTier = usage.lastKnownTier;
      else effectiveTier = account.tier;
    } else {
      effectiveTier = account.tier;
    }
    const tierAdjustedAccount = effectiveTier === account.tier ? account : { ...account, tier: effectiveTier };
    const eligible = isAccountEligible(tierAdjustedAccount, canonical, catalog);
    const calls = usage?.calls ?? 0;
    const tokens = usage?.tokens ?? 0;

    let restriction: QuotaRestrictionKind;
    let retryableAfterLimit: boolean;
    if (period === 'PREVIOUS') {
      if (usage?.hitRequestLimit === true && usage.hitTokenLimit) restriction = 'BOTH';
      else if (usage?.hitTokenLimit === true) restriction = 'TOKENS';
      else if (usage?.hitRequestLimit === true) restriction = 'REQUESTS';
      else restriction = 'NONE';
      retryableAfterLimit = false;
    } else {
      const cooldown = account.cooldowns[canonical];
      const activeCooldown = cooldown !== undefined && cooldown.until > now ? cooldown : null;
      const activeCooldownKind = activeCooldown === null ? 'NONE' : cooldownRestriction(activeCooldown.reason);
      if (activeCooldownKind !== 'NONE') {
        restriction = activeCooldownKind;
        retryableAfterLimit = false;
      } else {
        const clearedCut = account.cooldownClearedAt;
        const unrecoveredRequests = usage !== null && usage !== undefined && hasUnrecoveredRequestLimit(usage, clearedCut);
        const unrecoveredTokens = usage !== null && usage !== undefined && hasUnrecoveredTokenLimit(usage, clearedCut);
        if (unrecoveredRequests && unrecoveredTokens) {
          restriction = 'BOTH';
          retryableAfterLimit = true;
        } else if (unrecoveredTokens) {
          restriction = 'TOKENS';
          retryableAfterLimit = true;
        } else if (unrecoveredRequests) {
          restriction = 'REQUESTS';
          retryableAfterLimit = true;
        } else {
          restriction = 'NONE';
          retryableAfterLimit = false;
        }
      }
    }

    const isRestricted = restriction !== 'NONE';
    if (!eligible && calls === 0 && tokens === 0 && !isRestricted) {
      return {
        accountId: account.id,
        accountLabel: account.label,
        accountTier: effectiveTier,
        isSchedulable: schedulable,
        isEligible: false,
        calls: 0,
        tokens: 0,
        capRequests: 0,
        capTokens: 0,
        solidRequests: 0,
        lockedRequests: 0,
        solidTokens: 0,
        lockedTokens: 0,
        remainingRequests: 0,
        restriction: 'NONE',
        overCapWithoutRestriction: false,
        retryableAfterLimit: false,
      };
    }

    const modelCap = this.cap(canonical, effectiveTier, current);
    const solidR = modelCap.maxRequests < 0 ? 0 : Math.min(modelCap.maxRequests, calls);
    const solidT = modelCap.maxTokens < 0 ? 0 : Math.min(modelCap.maxTokens, tokens);
    const lockedR = isRestricted && modelCap.maxRequests >= 0 ? Math.max(0, modelCap.maxRequests - solidR) : 0;
    const lockedT = isRestricted && modelCap.maxTokens >= 0 ? Math.max(0, modelCap.maxTokens - solidT) : 0;

    if (period !== 'PREVIOUS' && (!schedulable || !eligible)) {
      return {
        accountId: account.id,
        accountLabel: account.label,
        accountTier: effectiveTier,
        isSchedulable: schedulable,
        isEligible: eligible,
        calls,
        tokens,
        capRequests: modelCap.maxRequests,
        capTokens: modelCap.maxTokens,
        solidRequests: solidR,
        lockedRequests: lockedR,
        solidTokens: solidT,
        lockedTokens: lockedT,
        remainingRequests: 0,
        restriction,
        overCapWithoutRestriction: false,
        retryableAfterLimit,
      };
    }

    const rem =
      period === 'PREVIOUS' || isRestricted ? 0 : modelCap.maxRequests < 0 ? -1 : Math.max(0, modelCap.maxRequests - calls);
    const overCap =
      period !== 'PREVIOUS' &&
      !isRestricted &&
      ((modelCap.maxRequests > 0 && calls >= modelCap.maxRequests) || (modelCap.maxTokens > 0 && tokens >= modelCap.maxTokens));

    return {
      accountId: account.id,
      accountLabel: account.label,
      accountTier: effectiveTier,
      isSchedulable: schedulable,
      isEligible: eligible,
      calls,
      tokens,
      capRequests: modelCap.maxRequests,
      capTokens: modelCap.maxTokens,
      solidRequests: solidR,
      lockedRequests: lockedR,
      solidTokens: solidT,
      lockedTokens: lockedT,
      remainingRequests: rem,
      restriction,
      overCapWithoutRestriction: overCap,
      retryableAfterLimit,
    };
  }

  private loadInitial(): PersistedState {
    const source = this.file;
    if (source === null || !isFile(source)) return emptyState();
    try {
      return decodePersistedState(JSON.parse(readFileSync(source, 'utf8')) as JsonValue);
    } catch {
      return emptyState();
    }
  }

  private saveLocked(next: PersistedState): void {
    const destination = this.file;
    if (destination !== null) {
      const parent = dirname(destination);
      if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
      if (isDirectory(destination)) throw new Error('配额存储路径不可写。');
      const temp = join(parent, `${basename(destination)}.tmp`);
      try {
        writeFileSync(temp, JSON.stringify(next), 'utf8');
        renameSync(temp, destination);
      } finally {
        tryDelete(temp);
      }
    }
    this.state = next;
  }
}
