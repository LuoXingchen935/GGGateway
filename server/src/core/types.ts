import { integer, at, boolean, isArray, parseJson, type Json } from './json.js';

export type ApiProtocol = 'OPENAI' | 'GEMINI' | 'DEBUG';
export const ApiProtocol = { OPENAI: 'OPENAI', GEMINI: 'GEMINI', DEBUG: 'DEBUG' } as const;
export const API_PROTOCOL_LABEL: Record<ApiProtocol, string> = { OPENAI: 'OpenAI', GEMINI: 'Gemini', DEBUG: 'Debug' };

export function inferProtocol(path: string): ApiProtocol {
  if (path.startsWith('/v1beta/') || (path.startsWith('/v1/models/') && path.includes(':'))) return 'GEMINI';
  if (path.startsWith('/v1/chat/')) return 'OPENAI';
  return 'OPENAI';
}

export type AccountTier = 'UNKNOWN' | 'FREE' | 'PRO_TRIAL' | 'PRO' | 'ULTRA_TRIAL' | 'ULTRA';
export const AccountTier = {
  UNKNOWN: 'UNKNOWN',
  FREE: 'FREE',
  PRO_TRIAL: 'PRO_TRIAL',
  PRO: 'PRO',
  ULTRA_TRIAL: 'ULTRA_TRIAL',
  ULTRA: 'ULTRA',
} as const;

export const ACCOUNT_TIER_LABEL: Record<AccountTier, string> = {
  UNKNOWN: '未知',
  FREE: 'Free',
  PRO_TRIAL: 'ProTrial',
  PRO: 'Pro',
  ULTRA_TRIAL: 'UltraTrial',
  ULTRA: 'Ultra',
};

export const ACCOUNT_TIER_ENTRIES: AccountTier[] = ['UNKNOWN', 'FREE', 'PRO_TRIAL', 'PRO', 'ULTRA_TRIAL', 'ULTRA'];
export const QUOTA_TIERS: AccountTier[] = ['FREE', 'PRO', 'ULTRA'];

export function isTrialTier(tier: AccountTier): boolean {
  return tier === 'PRO_TRIAL' || tier === 'ULTRA_TRIAL';
}

export function quotaTier(tier: AccountTier): AccountTier {
  switch (tier) {
    case 'PRO':
    case 'PRO_TRIAL':
      return 'PRO';
    case 'ULTRA':
    case 'ULTRA_TRIAL':
      return 'ULTRA';
    default:
      return 'FREE';
  }
}

export function tierHeaderValue(tier: AccountTier): string | null {
  switch (tier) {
    case 'PRO':
    case 'PRO_TRIAL':
      return 'TIER1';
    case 'ULTRA':
    case 'ULTRA_TRIAL':
      return 'TIER2';
    default:
      return null;
  }
}

export function mergingHeaderTier(tier: AccountTier, headerTier: AccountTier): AccountTier {
  if (headerTier === 'UNKNOWN') return tier;
  if (isTrialTier(tier) && quotaTier(tier) === quotaTier(headerTier)) return tier;
  return headerTier;
}

export function tierFromCode(code: number | null, isPaid: boolean = true): AccountTier {
  switch (code) {
    case 0:
    case 3:
      return 'FREE';
    case 1:
      return isPaid ? 'PRO' : 'PRO_TRIAL';
    case 2:
      return isPaid ? 'ULTRA' : 'ULTRA_TRIAL';
    default:
      return 'UNKNOWN';
  }
}

export function parseBenefitTier(raw: string): AccountTier {
  let root: Json;
  try {
    root = parseJson(raw);
  } catch {
    return 'UNKNOWN';
  }
  if (!isArray(root)) return 'UNKNOWN';
  const first = at(root, 0);
  if (first === undefined || first === null) return 'FREE';
  const paidField = at(root, 2);
  let isPaid = true;
  if (paidField !== undefined && paidField !== null) {
    const flag = boolean(paidField);
    if (flag !== null) isPaid = flag;
    else {
      const numeric = integer(paidField);
      if (numeric !== null) isPaid = numeric !== 0;
    }
  }
  return tierFromCode(integer(first), isPaid);
}

export function tierFromHeader(header: string | null | undefined): AccountTier {
  switch (header?.trim().toUpperCase()) {
    case 'TIER0':
      return 'FREE';
    case 'TIER1':
      return 'PRO';
    case 'TIER2':
      return 'ULTRA';
    default:
      return 'UNKNOWN';
  }
}

export function tierFromRawOrLegacy(raw: string): AccountTier {
  switch (raw.trim().toLowerCase()) {
    case 'free':
    case 'plus':
    case 'tier0':
      return 'FREE';
    case 'protrial':
    case 'pro_trial':
    case 'pro-trial':
      return 'PRO_TRIAL';
    case 'pro':
    case 'tier1':
      return 'PRO';
    case 'ultratrial':
    case 'ultra_trial':
    case 'ultra-trial':
      return 'ULTRA_TRIAL';
    case 'ultra':
    case 'tier2':
      return 'ULTRA';
    default:
      return 'UNKNOWN';
  }
}

/** 反序列化：先按历史别名匹配，再按枚举名大小写不敏感匹配。 */
export function parseAccountTier(raw: unknown): AccountTier {
  if (typeof raw !== 'string') return 'UNKNOWN';
  const legacy = tierFromRawOrLegacy(raw);
  if (legacy !== 'UNKNOWN') return legacy;
  return ACCOUNT_TIER_ENTRIES.find((entry) => entry.toLowerCase() === raw.toLowerCase()) ?? 'UNKNOWN';
}

export type RoutingStrategy = 'STICKY' | 'ROUND_ROBIN';
export const RoutingStrategy = { STICKY: 'STICKY', ROUND_ROBIN: 'ROUND_ROBIN' } as const;
export const ROUTING_STRATEGY_LABEL: Record<RoutingStrategy, string> = { STICKY: '粘性调度', ROUND_ROBIN: '轮询调度' };

export function parseRoutingStrategy(raw: unknown): RoutingStrategy {
  return raw === 'ROUND_ROBIN' ? 'ROUND_ROBIN' : 'STICKY';
}
