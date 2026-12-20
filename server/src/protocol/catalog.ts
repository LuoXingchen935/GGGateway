import { ArgumentError, at, boolean, integer, isArray, items, long, objectOf, parseJson, text, value, wireList, type Json, type JsonValue } from '../core/json.js';
import { THINKING_SUFFIXES, canonicalDisplayModel, canonicalUpstreamModel, isExcludedAlias, isValidModelId } from '../core/modelNames.js';
import { AccountTier, isTrialTier, quotaTier, type AccountTier as Tier, type ApiProtocol } from '../core/types.js';
import type { Account } from '../core/state.js';

export interface CatalogModel {
  name: string;
  displayName: string;
  version: string | null;
  description: string | null;
  inputLimit: number | null;
  outputLimit: number | null;
  continuationLimit: number | null;
  minimumTier: Tier | null;
  thinkingLevels: string[] | null;
  requiresPaidPlan: boolean | null;
}

export interface CatalogEntry {
  model: CatalogModel;
  accountIds: Set<string>;
}

export interface ModelSpec {
  requestId: string;
  model: CatalogModel;
  thinking: string | null;
}

export const CANONICAL_THINKING_LEVELS = ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH'];

export function thinkingLevelRank(level: string): number | null {
  switch (level.trim().toUpperCase()) {
    case 'MINIMAL':
      return 0;
    case 'LOW':
      return 1;
    case 'MEDIUM':
      return 2;
    case 'HIGH':
      return 3;
    case 'XHIGH':
      return 4;
    case 'MAX':
      return 5;
    default:
      return null;
  }
}

export function fallbackThinkingLevels(model: string): string[] {
  const lower = model.trim().toLowerCase();
  if (lower === 'gemini-helium') return ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH'];
  if (lower === 'gemini-4-hydrogen' || lower === 'gemini-4-neon') return ['LOW', 'MEDIUM', 'HIGH', 'XHIGH'];
  if (['gemini-3-flash-preview', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'].includes(lower)) {
    return ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'];
  }
  if (lower.startsWith('gemini-3') || lower.startsWith('gemini-4')) return ['LOW', 'MEDIUM', 'HIGH'];
  return [];
}

export function builtInRequiresPaidPlan(upstreamModel: string): boolean {
  const canonical = canonicalUpstreamModel(upstreamModel);
  return canonical === 'gemini-4-neon' || canonical === 'gemini-4-carbon';
}

export function builtInTierAllows(upstreamModel: string, tier: Tier): boolean {
  if (tier === AccountTier.UNKNOWN) return true;
  switch (canonicalUpstreamModel(upstreamModel)) {
    case 'gemini-4-neon':
      return tier === AccountTier.PRO || tier === AccountTier.ULTRA;
    case 'gemini-3.1-pro-preview':
      return tier === AccountTier.PRO || tier === AccountTier.PRO_TRIAL || tier === AccountTier.ULTRA || tier === AccountTier.ULTRA_TRIAL;
    case 'gemini-4-carbon':
      return tier === AccountTier.ULTRA;
    default:
      return true;
  }
}

export function modelId(model: CatalogModel): string {
  return `pg-${model.name}`;
}

export function totalOutput(model: CatalogModel): number | null {
  return model.continuationLimit ?? model.outputLimit;
}

export function effectiveRequiresPaidPlan(model: CatalogModel): boolean {
  return model.requiresPaidPlan ?? builtInRequiresPaidPlan(model.name);
}

export function effectiveThinkingLevels(model: CatalogModel): string[] {
  const raw = model.thinkingLevels ?? fallbackThinkingLevels(model.name);
  const allowed = new Set(raw.map((level) => level.trim().toUpperCase()));
  return CANONICAL_THINKING_LEVELS.filter((level) => allowed.has(level));
}

export function supportsThinkingLevelControl(model: CatalogModel): boolean {
  return effectiveThinkingLevels(model).length > 0;
}

export function supportedThinkingVariants(model: CatalogModel): Array<[string, string]> {
  return effectiveThinkingLevels(model).map((level) => [`-${level.toLowerCase()}`, level]);
}

export function supportsThinkingVariant(model: CatalogModel, level: string): boolean {
  return effectiveThinkingLevels(model).includes(level.trim().toUpperCase());
}

export function clampThinkingLevel(model: CatalogModel, level: string): string | null {
  const supported = effectiveThinkingLevels(model);
  if (supported.length === 0) return null;
  const normalized = level.trim().toUpperCase();
  if (supported.includes(normalized)) return normalized;
  const rank = thinkingLevelRank(normalized);
  if (rank === null) return null;
  const ranked: Array<[string, number]> = [];
  for (const candidate of supported) {
    const candidateRank = thinkingLevelRank(candidate);
    if (candidateRank !== null) ranked.push([candidate, candidateRank]);
  }
  if (ranked.length === 0) return null;
  const lowest = ranked[0]!;
  const highest = ranked[ranked.length - 1]!;
  if (rank < lowest[1]) return lowest[0];
  if (rank > highest[1]) return highest[0];
  return ranked.reduce((best, current) => (Math.abs(current[1] - rank) < Math.abs(best[1] - rank) ? current : best))[0];
}

export function availableTo(model: CatalogModel, tier: Tier): boolean {
  if (model.minimumTier === AccountTier.UNKNOWN) return false;
  if (tier === AccountTier.UNKNOWN) return true;
  const required = model.minimumTier;
  if (required === null) return !(effectiveRequiresPaidPlan(model) && isTrialTier(tier));
  if (effectiveRequiresPaidPlan(model) && isTrialTier(tier)) return false;
  switch (quotaTier(required)) {
    case AccountTier.ULTRA:
      return tier === AccountTier.ULTRA || tier === AccountTier.ULTRA_TRIAL;
    case AccountTier.PRO:
      return tier === AccountTier.PRO || tier === AccountTier.PRO_TRIAL || tier === AccountTier.ULTRA || tier === AccountTier.ULTRA_TRIAL;
    default:
      return true;
  }
}

export function entryRequiresTier(entry: CatalogEntry): Tier | null {
  return entry.accountIds.size === 0 ? entry.model.minimumTier : null;
}

// 允许部分刷新后仍缺少内置模型，但绝不覆盖已知的等级限制。
export function entryAcceptsRequest(entry: CatalogEntry | null, account: Account, usesDefaults: boolean): boolean {
  if (!entry) return false;
  const own = account.models?.find((model) => model.name === entry.model.name);
  if (own) return availableTo(own, account.tier);
  if (isKnownBuiltInModel(entry.model.name)) {
    return availableTo(entry.model, account.tier) && builtInTierAllows(entry.model.name, account.tier);
  }
  return entryAccepts(entry, account, usesDefaults);
}

export function entryAccepts(entry: CatalogEntry | null, account: Account, usesDefaults: boolean): boolean {
  if (!entry) return true;
  const directory = account.models?.filter((model) => !isExcludedAlias(model.name)) ?? null;
  if (directory && directory.length > 0) {
    return directory.some((model) => model.name === entry.model.name && availableTo(model, account.tier));
  }
  return (directory === null || usesDefaults) && availableTo(entry.model, account.tier);
}

export function isKnownBuiltInModel(upstreamModel: string): boolean {
  return BUILT_IN.some((model) => model.name === canonicalUpstreamModel(upstreamModel));
}

// MakerSuite ListModels 的能力码：1 = 文本输出，19 = 图像生成，20 = 视频生成，21 = 图像输出，
// 22 = 音频/音乐输出，26 = 实时双向，37 = 语音 TTS，53 = 音乐生成。
const CAPABILITY_TEXT_OUTPUT = 1;
const NON_CHAT_CAPABILITIES = new Set([19, 20, 21, 22, 26, 37, 53]);

// ListModels 字段 72[6] 的思考等级枚举码（5 为 EXTRA_HIGH，内部表示为 XHIGH）。
const LIST_MODELS_THINKING_LEVEL_CODES: Record<number, string> = { 1: 'LOW', 2: 'MEDIUM', 3: 'HIGH', 4: 'MINIMAL', 5: 'XHIGH' };

function parseThinkingLevels(node: Json): string[] {
  const codes = items(node).map((item) => integer(item)).filter((code): code is number => code !== null);
  if (codes.length === 0) return [];
  const mapped = new Set(codes.map((code) => LIST_MODELS_THINKING_LEVEL_CODES[code]).filter((level): level is string => level !== undefined));
  return CANONICAL_THINKING_LEVELS.filter((level) => mapped.has(level));
}

export function parseCatalog(body: string): CatalogModel[] {
  const root = parseJson(body);
  const rows = at(root, 0);
  if (!isArray(rows)) throw new Error('ListModels 返回了无法识别的模型目录');
  const recognized = rows.length === 0 || rows.some((row) => text(at(row, 0))?.startsWith('models/') === true && isArray(at(row, 7)));
  if (!recognized) throw new Error('ListModels 返回了无法识别的模型目录');

  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const rawName = text(at(row, 0));
    if (!rawName || !rawName.startsWith('models/')) continue;
    const name = rawName.slice('models/'.length);
    const capabilities = items(at(row, 64)).map((item) => integer(item)).filter((code): code is number => code !== null);
    // row[78]（proto 79）是 Interactions API 配置：类型 1（row[78][3] == 1）仅支持 Interactions/Agent，
    // 类型 2 为双模式（同时支持 GenerateContent 对话与 Interactions）。
    const isInteractionsOnly = integer(at(at(row, 78), 3)) === 1;
    const hasNonChatPayload =
      items(at(row, 66)).length > 0 ||
      items(at(row, 68)).length > 0 ||
      items(at(row, 70)).length > 0 ||
      items(at(row, 75)).length > 0 ||
      items(at(row, 76)).length > 0 ||
      isInteractionsOnly ||
      items(at(row, 89)).length > 0;
    if (
      !isValidModelId(name) ||
      isExcludedAlias(name) ||
      !items(at(row, 7)).some((method) => text(method) === 'generateContent') ||
      !capabilities.includes(CAPABILITY_TEXT_OUTPUT) ||
      capabilities.some((code) => NON_CHAT_CAPABILITIES.has(code)) ||
      hasNonChatPayload
    ) {
      continue;
    }
    const limit = long(at(row, 6));
    const modes = items(at(row, 82)).map((item) => integer(item)).filter((mode): mode is number => mode !== null);
    // 能力码：25 = thinking，52 = thinking_level。
    let thinkingLevels: string[] = [];
    if (capabilities.includes(52)) {
      const parsed = parseThinkingLevels(at(at(row, 71), 6));
      const fallback = fallbackThinkingLevels(name);
      thinkingLevels = parsed.length > 0 ? parsed : fallback.length > 0 ? fallback : ['LOW', 'MEDIUM', 'HIGH'];
    }
    const requiresPaidPlan = boolean(at(row, 95)) === true || integer(at(row, 95)) === 1;
    const continuationCandidates = [long(at(row, 85)), limit].filter((candidate): candidate is number => candidate !== null && candidate > 0);
    const model: CatalogModel = {
      name,
      displayName: text(at(row, 3)) ?? name,
      version: text(at(row, 2)),
      description: text(at(row, 4)),
      inputLimit: long(at(row, 5)),
      outputLimit: limit,
      continuationLimit: capabilities.includes(91) ? (continuationCandidates[0] ?? null) : null,
      minimumTier: modes.includes(3) ? AccountTier.PRO : modes.includes(4) ? AccountTier.ULTRA : null,
      thinkingLevels,
      requiresPaidPlan,
    };
    if (seen.has(model.name)) continue;
    seen.add(model.name);
    models.push(model);
  }
  return models;
}

const BUILT_IN: CatalogModel[] = [
  'gemini-3-flash-preview',
  'gemini-3.1-flash-lite',
  'gemini-3.1-pro-preview',
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-helium',
].map((name) => {
  const limit = name === 'gemini-4-carbon' ? 32_768 : name === 'gemini-4-hydrogen' || name === 'gemini-4-neon' || name === 'gemini-helium' ? 65_536 : null;
  const tier = name === 'gemini-4-neon' || name === 'gemini-3.1-pro-preview' ? AccountTier.PRO : name === 'gemini-4-carbon' ? AccountTier.ULTRA : null;
  return {
    name,
    displayName: name,
    version: null,
    description: null,
    inputLimit: null,
    outputLimit: limit,
    continuationLimit: limit === null ? null : 1_048_576,
    minimumTier: tier,
    thinkingLevels: fallbackThinkingLevels(name),
    requiresPaidPlan: builtInRequiresPaidPlan(name),
  };
});

export function defaultUpstreamModels(): string[] {
  return BUILT_IN.map((model) => model.name);
}

export function catalogDetails(model: CatalogModel, protocol: ApiProtocol): JsonValue {
  if (protocol === 'GEMINI') {
    return objectOf([
      ['name', value(`models/${modelId(model)}`)],
      ['baseModelId', value(model.name)],
      ['displayName', value(model.displayName)],
      ['version', value(model.version)],
      ['description', value(model.description)],
      ['inputTokenLimit', value(model.inputLimit)],
      ['outputTokenLimit', value(totalOutput(model))],
      ['supportedGenerationMethods', wireList(value('generateContent'), value('streamGenerateContent'))],
    ]);
  }
  return objectOf([
    ['id', value(modelId(model))],
    ['object', value('model')],
    ['created', value(1_700_000_000)],
    ['owned_by', value('google-aistudio-playground')],
  ]);
}

export class Catalog {
  readonly entries: CatalogEntry[];
  readonly usesDefaults: boolean;

  constructor(entries: CatalogEntry[], usesDefaults: boolean) {
    this.entries = entries;
    this.usesDefaults = usesDefaults;
  }

  get models(): CatalogModel[] {
    return this.entries.filter((entry) => entryRequiresTier(entry) === null).map((entry) => entry.model);
  }

  // 仅直接请求使用内置兜底；公开列表始终依赖发现结果。
  requestEntry(name: string): CatalogEntry | null {
    const entry = this.entries.find((candidate) => candidate.model.name === name);
    if (entry) return entry;
    const builtIn = BUILT_IN.find((model) => model.name === name);
    return builtIn ? { model: builtIn, accountIds: new Set<string>() } : null;
  }

  accepts(account: Account, upstreamModel: string): boolean {
    const canonical = canonicalUpstreamModel(upstreamModel);
    if (canonical.length === 0 || this.resolve(canonical) === null) return false;
    const entry = this.entries.find((candidate) => candidate.model.name === canonical);
    if (entry) return entryAccepts(entry, account, this.usesDefaults);
    const directory = account.models?.filter((model) => !isExcludedAlias(model.name)) ?? null;
    if (directory && directory.length > 0) {
      return directory.some((model) => model.name === canonical && availableTo(model, account.tier));
    }
    return builtInTierAllows(canonical, account.tier);
  }

  resolve(raw: string): ModelSpec | null {
    let requested = raw.trim();
    if (requested.startsWith('models/')) requested = requested.slice('models/'.length);
    let name = requested.startsWith('pg-') ? requested.slice('pg-'.length) : requested;
    const suffix = THINKING_SUFFIXES.find((candidate) => name.endsWith(candidate));
    const thinking = suffix ? suffix.slice(1).toUpperCase() : null;
    if (suffix) name = name.slice(0, name.length - suffix.length);
    if (isExcludedAlias(name)) return null;
    const known = this.requestEntry(name)?.model;
    if (!known) return null;
    if (thinking !== null && !supportsThinkingVariant(known, thinking)) return null;
    return { requestId: requested, model: known, thinking };
  }

  list(protocol: ApiProtocol, query: Map<string, string> | Record<string, string>): JsonValue {
    const read = (key: string): string | undefined => (query instanceof Map ? query.get(key) : query[key]);
    if (protocol === 'GEMINI') {
      const models = this.models;
      const pageToken = read('pageToken');
      const start = pageToken !== undefined ? this.cursor(models, pageToken) + 1 : 0;
      const candidates = models.slice(start);
      const page = candidates.slice(0, this.size(read('pageSize'), 50));
      const nextPageToken = page.length > 0 && candidates.length > page.length ? modelId(page[page.length - 1]!) : undefined;
      return objectOf([
        ['models', page.map((model) => catalogDetails(model, protocol))],
        ['nextPageToken', value(nextPageToken)],
      ]);
    }
    return objectOf([
      ['object', value('list')],
      ['data', this.models.map((model) => catalogDetails(model, protocol))],
    ]);
  }

  private cursor(models: CatalogModel[], id: string): number {
    const index = models.findIndex((model) => modelId(model) === id);
    if (index < 0) throw new ArgumentError('Invalid model list pagination parameters');
    return index;
  }

  private size(raw: string | undefined, fallback: number): number {
    if (raw === undefined) return fallback;
    const parsed = /^[+-]?\d+$/.test(raw.trim()) ? Number.parseInt(raw.trim(), 10) : Number.NaN;
    if (!Number.isInteger(parsed) || parsed <= 0) throw new ArgumentError('Invalid model list pagination parameters');
    return Math.min(parsed, 1000);
  }

  static parse(body: string): CatalogModel[] {
    return parseCatalog(body);
  }

  static merge(accounts: Account[]): Catalog {
    const loggedIn = accounts.filter((account) => account.enabled && account.signedIn && !account.loginRequired);
    const defaults = !loggedIn.some((account) => (account.models ?? []).some((model) => isValidModelId(model.name) && !isExcludedAlias(model.name)));
    const entries = new Map<string, CatalogEntry>();
    for (const account of loggedIn) {
      for (const candidate of defaults ? BUILT_IN : (account.models ?? [])) {
        if (!isValidModelId(candidate.name) || isExcludedAlias(candidate.name)) continue;
        const previous = entries.get(candidate.name);
        const ids = previous?.accountIds ?? new Set<string>();
        const eligible = availableTo(candidate, account.tier);
        let model: CatalogModel;
        if (!previous || (ids.size === 0 && eligible)) {
          model = candidate;
        } else if (ids.size === 0 && candidate.minimumTier === AccountTier.PRO) {
          model = {
            ...previous.model,
            minimumTier: AccountTier.PRO,
            requiresPaidPlan: effectiveRequiresPaidPlan(candidate),
            thinkingLevels: previous.model.thinkingLevels ?? candidate.thinkingLevels,
          };
        } else if ((eligible || ids.size === 0) && previous.model.thinkingLevels === null && candidate.thinkingLevels !== null) {
          model = { ...previous.model, thinkingLevels: candidate.thinkingLevels };
        } else {
          model = previous.model;
        }
        const accountIds = new Set(ids);
        if (eligible) accountIds.add(account.id);
        entries.set(candidate.name, { model, accountIds });
      }
    }
    if (defaults && loggedIn.length === 0) {
      return new Catalog(
        BUILT_IN.map((model) => ({ model: { ...model, minimumTier: null, requiresPaidPlan: false }, accountIds: new Set<string>() })),
        true,
      );
    }
    return new Catalog(
      [...entries.values()].sort((left, right) => (left.model.name < right.model.name ? -1 : left.model.name > right.model.name ? 1 : 0)),
      defaults,
    );
  }

  static details(model: CatalogModel, protocol: ApiProtocol): JsonValue {
    return catalogDetails(model, protocol);
  }
}

export { canonicalDisplayModel, canonicalUpstreamModel, isExcludedAlias };
