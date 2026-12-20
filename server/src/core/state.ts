import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { CookieSeed } from '../auth/cookies.js';
import { entryAcceptsRequest, type Catalog, type CatalogModel } from '../protocol/catalog.js';
import { AccountTier, RoutingStrategy, type AccountTier as Tier, type RoutingStrategy as Routing } from './types.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

export const LocalApiKey = {
  generate(): string {
    const bytes = randomBytes(32);
    let key = 'gemini-';
    for (let index = 0; index < 32; index++) key += ALPHABET[bytes[index]! % ALPHABET.length];
    return key;
  },
  normalize(key: string): string {
    let out = '';
    for (const char of key) if (!isControl(char.codePointAt(0) ?? 0)) out += char;
    return out.trim();
  },
  valid(key: string): boolean {
    if (key.length === 0) return false;
    for (const char of key) {
      const code = char.codePointAt(0) ?? 0;
      if (code < 0x21 || code > 0x7e) return false;
    }
    return true;
  },
  matches(expected: string, candidate: string | null | undefined): boolean {
    const key = LocalApiKey.normalize(expected);
    if (!LocalApiKey.valid(key) || candidate === null || candidate === undefined) return false;
    const left = Buffer.from(key, 'utf8');
    const right = Buffer.from(LocalApiKey.normalize(candidate), 'utf8');
    return left.length === right.length && timingSafeEqual(left, right);
  },
};

export const DEFAULT_PORT = 18080;

export interface GatewayConfig {
  port: number;
  compatibleRoutes: boolean;
  sseKeepalive: boolean;
  apiKey: string;
  routing: RoutingStrategy;
  autoRetry: boolean;
  retryCount: number;
  retryIntervalMs: number;
  retainInvocations: boolean;
  invocationDays: number;
  invocationLimitMB: number;
  retainLogs: boolean;
  logDays: number;
  logLimitMB: number;
  saveCaptures: boolean;
  captureHours: number;
  captureLimitMB: number;
}

export function defaultConfig(): GatewayConfig {
  return {
    port: DEFAULT_PORT,
    compatibleRoutes: true,
    sseKeepalive: true,
    apiKey: LocalApiKey.generate(),
    routing: RoutingStrategy.STICKY,
    autoRetry: false,
    retryCount: 1,
    retryIntervalMs: 5_000,
    retainInvocations: true,
    invocationDays: 30,
    invocationLimitMB: 100,
    retainLogs: true,
    logDays: 30,
    logLimitMB: 100,
    saveCaptures: false,
    captureHours: 168,
    captureLimitMB: 200,
  };
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

export function normalizeConfig(config: GatewayConfig): GatewayConfig {
  const normalizedKey = LocalApiKey.normalize(config.apiKey);
  return {
    ...config,
    port: Number.isInteger(config.port) && config.port >= 1025 && config.port <= 65_535 ? config.port : DEFAULT_PORT,
    apiKey: LocalApiKey.valid(normalizedKey) ? normalizedKey : LocalApiKey.generate(),
    routing: config.routing === RoutingStrategy.ROUND_ROBIN ? RoutingStrategy.ROUND_ROBIN : RoutingStrategy.STICKY,
    retryCount: clamp(config.retryCount, 1, 5),
    retryIntervalMs: clamp(config.retryIntervalMs, 0, 60_000),
    invocationDays: clamp(config.invocationDays, 1, 365),
    invocationLimitMB: clamp(config.invocationLimitMB, 1, 1024),
    logDays: clamp(config.logDays, 1, 365),
    logLimitMB: clamp(config.logLimitMB, 1, 1024),
    captureHours: clamp(config.captureHours, 1, 24 * 365),
    captureLimitMB: clamp(config.captureLimitMB, 1, 1024),
  };
}

export interface Cooldown {
  until: number;
  reason: string;
}

export interface Account {
  id: string;
  label: string;
  enabled: boolean;
  signedIn: boolean;
  email: string;
  authUser: number;
  tier: Tier;
  revision: string;
  verification: string | null;
  loginRequired: boolean;
  successes: number;
  failures: number;
  cooldowns: Record<string, Cooldown>;
  cooldownClearedAt: number;
  models: CatalogModel[] | null;
  storedCookies: CookieSeed[];
}

export function newAccount(label: string, cookies: CookieSeed[]): Account {
  return {
    id: randomUUID(),
    label,
    enabled: true,
    signedIn: true,
    email: '',
    authUser: 0,
    tier: AccountTier.UNKNOWN,
    revision: randomUUID(),
    verification: null,
    loginRequired: false,
    successes: 0,
    failures: 0,
    cooldowns: {},
    cooldownClearedAt: 0,
    models: null,
    storedCookies: cookies,
  };
}

export function accountAvailable(account: Account): boolean {
  return account.enabled && account.signedIn && !account.loginRequired && account.verification === null;
}

export function maskedEmail(email: string): string {
  let out = '';
  for (const char of email) out += char === '@' || char === '.' ? char : '*';
  return out;
}

export function accountCooldown(account: Account, model: string, now: number = Date.now()): Cooldown | null {
  const global = account.cooldowns[''];
  const scoped = account.cooldowns[model];
  const active = [global, scoped].filter((cooldown): cooldown is Cooldown => cooldown !== undefined && cooldown.until > now);
  if (active.length === 0) return null;
  return active.reduce((best, current) => (current.until > best.until ? current : best));
}

export function replaceLogin(account: Account, signedIn: boolean, email: string = '', authUser: number = account.authUser): Account {
  return {
    ...account,
    signedIn,
    email,
    authUser,
    revision: randomUUID(),
    tier: AccountTier.UNKNOWN,
    verification: null,
    loginRequired: false,
    cooldowns: {},
    cooldownClearedAt: Date.now(),
    models: null,
    storedCookies: [],
  };
}

export interface GatewayPreferences {
  config: GatewayConfig;
  accounts: Account[];
  regionPause: string | null;
}

/** 结构相等：三层引用均未变化即视为无变更（对应 Kotlin 数据类的 equals）。 */
function samePreferences(left: GatewayPreferences, right: GatewayPreferences): boolean {
  if (left === right) return true;
  if (left.config !== right.config || left.regionPause !== right.regionPause || left.accounts.length !== right.accounts.length) return false;
  return left.accounts.every((account, index) => account === right.accounts[index]);
}

export class GatewayState {
  private current: GatewayPreferences;
  private cursor = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly persist: (preferences: GatewayPreferences) => Promise<void> | void;

  constructor(initial: GatewayPreferences, persist: (preferences: GatewayPreferences) => Promise<void> | void) {
    this.current = initial;
    this.persist = persist;
  }

  get snapshot(): GatewayPreferences {
    return this.current;
  }

  /** 串行化状态变更：先落盘，再切换内存快照。 */
  update(persist: boolean = true, change: (current: GatewayPreferences) => GatewayPreferences): Promise<void> {
    const run = this.queue.then(async () => {
      const next = change(this.current);
      if (samePreferences(next, this.current)) return;
      if (persist) await this.persist(next);
      this.current = next;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async reload(load: () => Promise<GatewayPreferences> | GatewayPreferences): Promise<void> {
    const run = this.queue.then(async () => {
      this.current = await load();
      this.cursor = 0;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  account(id: string): Account | null {
    return this.current.accounts.find((account) => account.id === id) ?? null;
  }

  matches(account: Account): boolean {
    return this.account(account.id)?.revision === account.revision;
  }

  updateAccount(
    id: string,
    revision: string | null = null,
    persist: boolean = true,
    change: (account: Account) => Account,
  ): Promise<void> {
    return this.update(persist, (current) => {
      let changed = false;
      const accounts = current.accounts.map((account) => {
        if (account.id !== id || (revision !== null && account.revision !== revision)) return account;
        const next = change(account);
        if (next !== account) changed = true;
        return next;
      });
      return changed ? { ...current, accounts } : current;
    });
  }

  pruneExpiredCooldowns(now: number = Date.now()): Promise<void> {
    return this.update(true, (current) => {
      let changed = false;
      const accounts = current.accounts.map((account) => {
        if (!Object.values(account.cooldowns).some((cooldown) => cooldown.until <= now)) return account;
        const cooldowns: Record<string, Cooldown> = {};
        for (const [model, cooldown] of Object.entries(account.cooldowns)) if (cooldown.until > now) cooldowns[model] = cooldown;
        changed = true;
        return { ...account, cooldowns };
      });
      return changed ? { ...current, accounts } : current;
    });
  }

  async reorder(accountId: string, destination: number): Promise<void> {
    await this.update(true, (current) => {
      const source = current.accounts.findIndex((account) => account.id === accountId);
      if (source < 0 || destination < 0 || destination >= current.accounts.length || source === destination) return current;
      const accounts = [...current.accounts];
      const [moved] = accounts.splice(source, 1);
      accounts.splice(destination, 0, moved!);
      return { ...current, accounts };
    });
    this.cursor = 0;
  }

  candidates(
    catalog: Catalog,
    model: string,
    now: number = Date.now(),
    excluding: (id: string) => boolean = () => false,
  ): Account[] {
    const current = this.current;
    const entry = catalog.requestEntry(model);
    if (!entry) return [];
    const allowed = current.accounts.filter(
      (account) =>
        accountAvailable(account) &&
        !excluding(account.id) &&
        accountCooldown(account, model, now) === null &&
        entryAcceptsRequest(entry, account, catalog.usesDefaults),
    );
    const listed = allowed.filter((account) => entry.accountIds.has(account.id));
    const rest = allowed.filter((account) => !entry.accountIds.has(account.id));
    const unknown = rest.filter((account) => !account.models || account.models.length === 0);
    const unlisted = rest.filter((account) => account.models !== null && account.models.length > 0);
    const groups = [listed, unknown, unlisted].filter((group) => group.length > 0);
    const preferred = groups[0];
    if (!preferred) return [];
    if (preferred.length === 1 || current.config.routing === RoutingStrategy.STICKY) return groups.flat();
    const index = ((this.cursor++ % preferred.length) + preferred.length) % preferred.length;
    return [...preferred.slice(index), ...preferred.slice(0, index), ...groups.slice(1).flat()];
  }
}

const PACIFIC = 'America/Los_Angeles';

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(zone, formatter);
  }
  return formatter;
}

function zonedParts(ms: number, zone: string): ZonedParts {
  const parts = formatterFor(zone).formatToParts(new Date(ms));
  const read = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return { year: read('year'), month: read('month'), day: read('day'), hour: read('hour'), minute: read('minute'), second: read('second') };
}

function offsetMs(ms: number, zone: string): number {
  const parts = zonedParts(ms, zone);
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return wall - Math.floor(ms / 1000) * 1000;
}

function startOfDate(year: number, month: number, day: number, zone: string): number {
  const wall = Date.UTC(year, month - 1, day);
  let guess = wall - offsetMs(wall, zone);
  guess = wall - offsetMs(guess, zone);
  return guess;
}

function shiftDate(parts: ZonedParts, days: number): { year: number; month: number; day: number } {
  const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

function pad2(value: number): string {
  return value.toString().padStart(2, '0');
}

function dateKey(parts: { year: number; month: number; day: number }): string {
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

function systemZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** Google 额度按太平洋时区自然日重置。 */
export const QuotaDay = {
  key(at: number = Date.now()): string {
    return dateKey(zonedParts(at, PACIFIC));
  },
  previousKey(at: number = Date.now()): string {
    return dateKey(shiftDate(zonedParts(at, PACIFIC), -1));
  },
  start(at: number = Date.now()): number {
    const parts = zonedParts(at, PACIFIC);
    return startOfDate(parts.year, parts.month, parts.day, PACIFIC);
  },
  previousStart(at: number = Date.now()): number {
    const date = shiftDate(zonedParts(at, PACIFIC), -1);
    return startOfDate(date.year, date.month, date.day, PACIFIC);
  },
  next(at: number = Date.now()): number {
    const date = shiftDate(zonedParts(at, PACIFIC), 1);
    return startOfDate(date.year, date.month, date.day, PACIFIC);
  },
  retentionStart(at: number, days: number): number {
    const date = shiftDate(zonedParts(at, PACIFIC), -(Math.max(days, 1) - 1));
    return startOfDate(date.year, date.month, date.day, PACIFIC);
  },
  monthDayHourMinute(at: number, localZone: string = systemZone()): string {
    const parts = zonedParts(at, localZone);
    return `${parts.month}/${parts.day} ${pad2(parts.hour)}:${pad2(parts.minute)}`;
  },
  cycleRangeText(previous: boolean, at: number = Date.now(), localZone: string = systemZone()): string {
    const windowStart = previous ? QuotaDay.previousStart(at) : QuotaDay.start(at);
    const windowEnd = previous ? QuotaDay.start(at) : QuotaDay.next(at);
    const startText = QuotaDay.monthDayHourMinute(windowStart, localZone);
    const endText = QuotaDay.monthDayHourMinute(windowEnd, localZone);
    if (previous) return `${startText} – ${endText} · 已结束`;
    const remainingSeconds = Math.max(Math.floor((windowEnd - at) / 1000), 0);
    const hours = Math.floor(remainingSeconds / 3_600);
    const minutes = Math.floor((remainingSeconds % 3_600) / 60);
    const resetLabel = hours > 0 ? `${hours} 小时 ${minutes} 分后重置` : `${minutes} 分后重置`;
    return `${startText} – ${endText} · ${resetLabel}`;
  },
  localRefresh(at: number = Date.now(), localZone: string = systemZone()): string {
    const reset = QuotaDay.next(at);
    const now = zonedParts(at, localZone);
    const target = zonedParts(reset, localZone);
    const diffDays = Math.round((Date.UTC(target.year, target.month - 1, target.day) - Date.UTC(now.year, now.month - 1, now.day)) / 86_400_000);
    const day = diffDays === 0 ? '今日' : diffDays === 1 ? '明日' : '后日';
    return `${day} ${pad2(target.hour)}:${pad2(target.minute)}`;
  },
};
