import { GatewayFailure } from '../core/errors.js';
import { boolean, get, isArray, isObject, items, long, number, parseJson, shaHex, text, type Json, type JsonValue } from '../core/json.js';
import { Playground } from '../core/playground.js';
import { AccountTier, tierFromHeader, tierHeaderValue, type AccountTier as Tier } from '../core/types.js';

/** 单个 Cookie 的最小描述，字段与 Kotlin 的 CookieSeed 一一对应。 */
export interface CookieSeed {
  name: string;
  content: string;
  domain: string;
  path: string;
  /** 过期时间，epoch 秒；null 表示会话 Cookie。 */
  expires: number | null;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string | null;
}

/** 对应 Kotlin 的 CookieSeed.url。 */
export function cookieSeedUrl(seed: CookieSeed): string {
  return `https://${removeLeadingDot(seed.domain)}${seed.path}`;
}

/** 对应 Kotlin 的 CookieSeed.setCookieHeader；Expires 使用 RFC 1123 格式。 */
export function cookieSetCookieHeader(seed: CookieSeed): string {
  let header = `${seed.name}=${seed.content}; Path=${seed.path}`;
  if (seed.domain.startsWith('.')) header += `; Domain=${seed.domain}`;
  if (seed.secure) header += '; Secure';
  if (seed.httpOnly) header += '; HttpOnly';
  if (seed.expires !== null) header += `; Expires=${new Date(seed.expires * 1000).toUTCString()}`;
  if (seed.sameSite !== null) header += `; SameSite=${seed.sameSite}`;
  return header;
}

function removeLeadingDot(domain: string): string {
  return domain.startsWith('.') ? domain.slice(1) : domain;
}

const COOKIE_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Cookie 名称允许的字符集，对应 okhttp 的 PARAMETER_PATTERN。 */
const PARAMETER_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const AUTH_NAMES = new Set(['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID']);
const MAX_EXPIRATION_SECONDS = 253_402_300_799;

function validCookiePair(name: string, content: string): boolean {
  return COOKIE_NAME_PATTERN.test(name) && content.length > 0 && [...content].every((char) => isPrintableAscii(char) && char !== ';');
}

function isPrintableAscii(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return code >= 0x21 && code <= 0x7e;
}

function isValidPath(path: string): boolean {
  return path.startsWith('/') && [...path].every((char) => isPrintableAscii(char) && char !== ';' && char !== '?' && char !== '#');
}

/** 与 Kotlin 的 lineSequence() 一致：按 \r\n、\n、\r 切行。 */
function lineSequence(source: string): string[] {
  return source.split(/\r\n|\n|\r/);
}

/** 与 Kotlin 的 split(delimiter, limit) 一致：最多 limit 段，末段保留剩余全部内容。 */
function splitLimit(source: string, delimiter: string, limit: number): string[] {
  const parts = source.split(delimiter);
  if (parts.length <= limit) return parts;
  return [...parts.slice(0, limit - 1), parts.slice(limit - 1).join(delimiter)];
}

function expirationSeconds(raw: number | null): number | null {
  if (raw === null || raw === -1) return null;
  return Math.trunc(raw > MAX_EXPIRATION_SECONDS ? raw / 1000 : raw);
}

/** Cookie 导入：支持 JSON、键值对象、Netscape TSV 与 `name=value; ...` 头串。 */
export const CookieImport = {
  /** now 为 epoch 秒。 */
  parse(input: string, now: number = Math.floor(Date.now() / 1000)): CookieSeed[] {
    const raw = input.trim();
    if (raw.length === 0) throw new Error('请输入 Cookie 字符串或 JSON。');
    let json: Json = null;
    try {
      json = parseJson(raw);
    } catch {
      json = null;
    }
    let rows: CookieSeed[];
    if (isArray(json)) {
      rows = json.map(parseRow).filter((row): row is CookieSeed => row !== null);
    } else if (isObject(json) && isArray(get(json, 'cookies'))) {
      rows = items(get(json, 'cookies'))
        .map(parseRow)
        .filter((row): row is CookieSeed => row !== null);
    } else if (isObject(json)) {
      const header = text(get(json, 'cookie')) ?? text(get(json, 'cookies'));
      rows =
        header !== null
          ? fromHeader(header)
          : Object.entries(json)
              .map(([key, field]): CookieSeed | null => {
                const content = text(field);
                return content === null ? null : seed(key, content, '.google.com');
              })
              .filter((row): row is CookieSeed => row !== null);
    } else if (raw.includes('\t')) {
      const netscape = fromNetscape(raw);
      rows = netscape.length > 0 ? netscape : fromHeader(raw);
    } else {
      rows = fromHeader(raw);
    }
    const valid: CookieSeed[] = [];
    const seen = new Set<string>();
    for (const item of rows) {
      if (!validCookiePair(item.name, item.content)) continue;
      if (!isValidPath(item.path)) continue;
      if (!CookieImport.allowedDomain(item.domain)) continue;
      if (item.expires !== null && !(item.expires > now && item.expires <= MAX_EXPIRATION_SECONDS)) continue;
      const key = `${item.name}\u0000${item.domain}\u0000${item.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      valid.push(item);
    }
    if (valid.length === 0) throw new Error('未能从输入内容中解析出有效的 Cookie。');
    if (!valid.some((item) => AUTH_NAMES.has(item.name))) throw new Error('未检测到有效的 Google 登录 Cookie，请重新导出。');
    return valid;
  },

  parseHeader(raw: string): Array<[string, string]> {
    const source = /^cookie:/i.test(raw) ? raw.slice(7) : raw;
    const result: Array<[string, string]> = [];
    for (const segment of source.split(';')) {
      const index = segment.indexOf('=');
      if (index < 1) continue;
      const name = segment.slice(0, index).trim();
      const content = segment.slice(index + 1).trim();
      if (!validCookiePair(name, content)) continue;
      result.push([name, content]);
    }
    return result;
  },

  allowedDomain(domain: string): boolean {
    const host = removeLeadingDot(domain);
    return (host === 'google.com' || host.endsWith('.google.com')) && host.length <= 253 && host.split('.').every((label) => DOMAIN_LABEL_PATTERN.test(label));
  },
};

function seed(name: string, content: string, domain: string, path: string = '/', expires: number | null = null, secure: boolean = true, httpOnly: boolean = false, sameSite: string | null = null): CookieSeed {
  return { name, content, domain, path, expires, secure, httpOnly, sameSite };
}

function fromHeader(raw: string): CookieSeed[] {
  return CookieImport.parseHeader(raw).map(([name, content]) => seed(name, content, '.google.com'));
}

function parseRow(row: JsonValue): CookieSeed | null {
  const name = text(get(row, 'name'))?.trim();
  if (name === undefined) return null;
  const content = text(get(row, 'value'));
  if (content === null) return null;
  const expirationDate = number(get(row, 'expirationDate'));
  const expires =
    boolean(get(row, 'session')) === true || expirationDate === 0 ? null : expirationSeconds(expirationDate ?? number(get(row, 'expires')));
  const savedDomain = text(get(row, 'domain'))?.trim().toLowerCase();
  const domainSource = savedDomain === undefined || savedDomain.length === 0 ? '.google.com' : savedDomain;
  const hostOnly = boolean(get(row, 'hostOnly'));
  const domain = hostOnly === true ? removeLeadingDot(domainSource) : hostOnly === false ? `.${removeLeadingDot(domainSource)}` : domainSource;
  const rawPath = text(get(row, 'path'))?.trim();
  const path = rawPath === undefined || rawPath.length === 0 ? '/' : rawPath;
  const rawSameSite = text(get(row, 'sameSite'))?.toLowerCase();
  const sameSite =
    rawSameSite === undefined
      ? null
      : rawSameSite === 'no_restriction' || rawSameSite === 'none'
        ? 'None'
        : rawSameSite === 'lax'
          ? 'Lax'
          : rawSameSite === 'strict'
            ? 'Strict'
            : null;
  return seed(name, content, domain, path, expires, boolean(get(row, 'secure')) ?? true, boolean(get(row, 'httpOnly')) ?? false, sameSite);
}

function fromNetscape(source: string): CookieSeed[] {
  const result: CookieSeed[] = [];
  for (const line of lineSequence(source)) {
    const httpOnly = line.toLowerCase().startsWith('#httponly_');
    if (line.startsWith('#') && !httpOnly) continue;
    const columns = splitLimit(httpOnly ? line.slice('#HttpOnly_'.length) : line, '\t', 7);
    const flag = columns[1];
    if (
      columns.length !== 7 ||
      !CookieImport.allowedDomain((columns[0] ?? '').toLowerCase()) ||
      (flag?.toLowerCase() !== 'true' && flag?.toLowerCase() !== 'false')
    ) {
      continue;
    }
    const expiration = long(columns[4] ?? '');
    if (expiration === null) continue;
    const expires = expirationSeconds(expiration === 0 ? null : expiration);
    const host = removeLeadingDot((columns[0] ?? '').toLowerCase());
    const domain = flag?.toLowerCase() === 'true' ? `.${host}` : host;
    result.push(seed(columns[5] ?? '', columns[6] ?? '', domain, columns[2] ?? '', expires, (columns[3] ?? '').toLowerCase() === 'true', httpOnly));
  }
  return result;
}

const TEMPLATE_HEADER_NAMES = new Set([
  'x-user-agent',
  'accept',
  'accept-language',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'x-aistudio-visit-id',
  'x-aistudio-g1-tier',
]);

function asciiHeader(value: string): string {
  let result = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if ((code >= 0x20 && code <= 0x7e) || code === 0x09) result += char;
  }
  return result.trim();
}

/** 上游请求所需的登录态材料。 */
/** 解析 Cookie 请求头为 (name, value) 列表。 */
export function parseCookieHeader(raw: string): Array<[string, string]> {
  return CookieImport.parseHeader(raw);
}

export class SessionMaterial {
  readonly upstreamCookies: string;
  readonly studioCookies: string;
  readonly authUser: number;
  readonly userAgent: string;
  readonly apiKey: string;
  readonly templateHeaders: Map<string, string>;
  private readonly cookies: Array<[string, string]>;

  constructor(
    upstreamCookies: string,
    studioCookies: string,
    authUser: number,
    userAgent: string,
    apiKey: string,
    templateHeaders: Map<string, string> | Record<string, string> = new Map<string, string>(),
  ) {
    this.upstreamCookies = upstreamCookies;
    this.studioCookies = studioCookies;
    this.authUser = authUser;
    this.userAgent = userAgent;
    this.apiKey = apiKey;
    this.templateHeaders = templateHeaders instanceof Map ? templateHeaders : new Map(Object.entries(templateHeaders));
    this.cookies = CookieImport.parseHeader(upstreamCookies);
  }

  get hasLogin(): boolean {
    return this.sidCookies() !== null;
  }

  private sidCookies(): [string, string, string] | null {
    const first = (name: string): string | null => this.cookies.find((entry) => entry[0] === name)?.[1] ?? null;
    const firstParty = first('__Secure-1PAPISID');
    const thirdParty = first('__Secure-3PAPISID');
    const base = first('SAPISID') ?? firstParty ?? thirdParty;
    if (base === null) return null;
    return [base, firstParty ?? base, thirdParty ?? base];
  }

  /** clock 为 epoch 毫秒；accountTier 与 includeTier 的默认值为 UNKNOWN / true。 */
  headers(clock: number = Date.now(), accountTier: Tier = AccountTier.UNKNOWN, includeTier: boolean = true): Map<string, string> {
    const authorization = SessionMaterial.computeSapisidAuthorization(this.cookies, clock);
    if (authorization === null) throw new GatewayFailure(401, 'Google 账号尚未登录');
    const primary = Intl.DateTimeFormat().resolvedOptions().locale;
    const result = new Map<string, string>();
    for (const [key, header] of this.templateHeaders) {
      const name = key.toLowerCase();
      if (![...name].every((char) => (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char === '-')) continue;
      if (
        TEMPLATE_HEADER_NAMES.has(name) ||
        name.startsWith('x-goog-ext-') ||
        name === 'x-goog-encode-response-if-executable'
      ) {
        const value = asciiHeader(header);
        if (value.length > 0) result.set(name, value);
      }
    }
    if (!includeTier) {
      result.delete('x-aistudio-g1-tier');
    } else if (accountTier === AccountTier.PRO || accountTier === AccountTier.PRO_TRIAL || accountTier === AccountTier.ULTRA || accountTier === AccountTier.ULTRA_TRIAL) {
      const tierValue = tierHeaderValue(accountTier);
      if (tierValue !== null) result.set('x-aistudio-g1-tier', tierValue);
    } else if (accountTier === AccountTier.FREE) {
      result.delete('x-aistudio-g1-tier');
    } else {
      const capturedTier = tierHeaderValue(tierFromHeader(result.get('x-aistudio-g1-tier')));
      if (capturedTier !== null) result.set('x-aistudio-g1-tier', capturedTier);
      else result.delete('x-aistudio-g1-tier');
    }
    result.set('content-type', 'application/json+protobuf');
    if (!result.has('accept')) result.set('accept', '*/*');
    if (!result.has('accept-language')) result.set('accept-language', primary);
    if (!result.has('sec-fetch-dest')) result.set('sec-fetch-dest', 'empty');
    if (!result.has('sec-fetch-mode')) result.set('sec-fetch-mode', 'cors');
    if (!result.has('sec-fetch-site')) result.set('sec-fetch-site', 'same-site');
    if (!result.has('x-user-agent')) result.set('x-user-agent', 'grpc-web-javascript/0.1');
    result.set('origin', Playground.ORIGIN);
    result.set('referer', `${Playground.ORIGIN}/`);
    result.set('x-goog-api-key', asciiHeader(this.apiKey));
    result.set('x-goog-authuser', this.authUser.toString());
    const agent = asciiHeader(this.userAgent);
    result.set('user-agent', agent.length > 0 ? agent : BrowserUserAgent.FALLBACK);
    result.set('authorization', authorization);
    result.set('cookie', this.cookies.map(([name, value]) => `${name}=${value}`).join('; '));
    return result;
  }

  /** clock 为 epoch 毫秒；返回 SAPISIDHASH 授权串，未登录返回 null。 */
  static computeSapisidAuthorization(cookies: Array<[string, string]>, clock: number = Date.now()): string | null {
    const first = (name: string): string | null => cookies.find((entry) => entry[0] === name)?.[1] ?? null;
    const firstParty = first('__Secure-1PAPISID');
    const thirdParty = first('__Secure-3PAPISID');
    const base = first('SAPISID') ?? firstParty ?? thirdParty;
    if (base === null) return null;
    const time = Math.floor(clock / 1000);
    const hash = (content: string): string => `${time}_${shaHex('SHA-1', `${time} ${content} ${Playground.ORIGIN}`)}`;
    return `SAPISIDHASH ${hash(base)} SAPISID1PHASH ${hash(firstParty ?? base)} SAPISID3PHASH ${hash(thirdParty ?? base)}`;
  }
}

const SEMICOLON_WV = /\s*;\s*wv(?=\s*[;)])/gi;
const LEADING_WV = /\(\s*wv\s*;\s*/gi;
const STANDALONE_WV = /\(\s*wv\s*\)/gi;
const VERSION_TOKEN = /\bVersion\/[^\s;)]+\s*/gi;
const MULTI_SPACE = /\s{2,}/g;
const EMPTY_SEMI = /;(?:\s*;)+/g;
const OPEN_SEMI = /\(\s*;\s*/g;
const CLOSE_SEMI = /\s*;\s*\)/g;
const CHROME_TOKEN = /\bChrome\/\d/i;

/** 把 WebView 的 User-Agent 清洗为普通 Chrome 形态。 */
export const BrowserUserAgent = {
  FALLBACK: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36',

  fromWebView(raw: string): string {
    let ascii = '';
    for (const char of raw) {
      const code = char.codePointAt(0) ?? 0;
      if (code >= 0x20 && code <= 0x7e) ascii += char;
    }
    ascii = ascii.trim();
    if (ascii.length === 0) return BrowserUserAgent.FALLBACK;
    const cleaned = ascii
      .replace(SEMICOLON_WV, '')
      .replace(LEADING_WV, '(')
      .replace(STANDALONE_WV, '(Linux; Android 10; K)')
      .replace(VERSION_TOKEN, '')
      .replace(EMPTY_SEMI, ';')
      .replace(OPEN_SEMI, '(')
      .replace(CLOSE_SEMI, ')')
      .replace(MULTI_SPACE, ' ')
      .trim();
    return CHROME_TOKEN.test(cleaned) ? cleaned : BrowserUserAgent.FALLBACK;
  },
};

/** 签名结果：proof 为签名串，session 为所用的登录态材料。 */
export interface SignedRequest {
  proof: string;
  session: SessionMaterial;
}

interface ParsedUrl {
  host: string;
  https: boolean;
  encodedPath: string;
}

/** 对应 okhttp 的 toHttpUrlOrNull：仅接受 http/https，host 转小写。 */
function parseHttpUrl(raw: string): ParsedUrl | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (host.length === 0) return null;
  // okhttp 的 encodedPath 对未给出路径的 URL 返回 "/"，与 WHATWG URL 的 pathname 一致。
  return { host, https: parsed.protocol === 'https:', encodedPath: parsed.pathname };
}

function domainMatch(urlHost: string, cookieDomain: string): boolean {
  if (urlHost === cookieDomain) return true;
  return urlHost.endsWith(cookieDomain) && urlHost.charAt(urlHost.length - cookieDomain.length - 1) === '.';
}

function pathMatch(urlPath: string, cookiePath: string): boolean {
  if (urlPath === cookiePath) return true;
  if (!urlPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith('/')) return true;
  return urlPath.charAt(cookiePath.length) === '/';
}

/** RFC 6265 §5.1.4 的默认路径：取请求路径的目录部分。 */
function defaultPath(encodedPath: string): string {
  if (encodedPath.length === 0 || !encodedPath.startsWith('/')) return '/';
  const lastSlash = encodedPath.lastIndexOf('/');
  return lastSlash <= 0 ? '/' : encodedPath.slice(0, lastSlash);
}

function seedKey(cookie: CookieSeed): string {
  return `${cookie.name}\u0000${cookie.domain}\u0000${cookie.path}`;
}

/** 对应 Kotlin 的 CookieSeed.matchingCookie()：非法种子直接丢弃。 */
function matchingCookie(cookie: CookieSeed): { hostOnly: boolean; domain: string } | null {
  if (!CookieImport.allowedDomain(cookie.domain)) return null;
  if (cookie.name.length === 0 || !PARAMETER_PATTERN.test(cookie.name)) return null;
  if (!cookie.path.startsWith('/')) return null;
  return { hostOnly: !cookie.domain.startsWith('.'), domain: removeLeadingDot(cookie.domain) };
}

interface ParsedSetCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expiresAt: number;
  persistent: boolean;
  secure: boolean;
  httpOnly: boolean;
  hostOnly: boolean;
}

/** Set-Cookie 头中除首段外的属性表：属性名转小写，值为首个 '=' 之后的文本。 */
function parseAttributes(header: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const segment of header.split(';').slice(1)) {
    const index = segment.indexOf('=');
    const name = (index < 0 ? segment : segment.slice(0, index)).trim().toLowerCase();
    attributes.set(name, (index < 0 ? '' : segment.slice(index + 1)).trim());
  }
  return attributes;
}

function parseMaxAge(raw: string): number | null {
  const source = raw.trim();
  if (!/^[+-]?\d+$/.test(source)) return null;
  return Number.parseInt(source, 10);
}

function parseSetCookie(source: ParsedUrl, header: string): ParsedSetCookie | null {
  const segments = header.split(';');
  const pair = (segments[0] ?? '').trim();
  const equalsSign = pair.indexOf('=');
  if (equalsSign < 0) return null;
  const name = pair.slice(0, equalsSign).trim();
  if (name.length === 0 || !PARAMETER_PATTERN.test(name)) return null;
  const value = pair.slice(equalsSign + 1).trim();

  let expiresAt = Number.MAX_SAFE_INTEGER;
  let deltaSeconds: number | null = null;
  let secure = false;
  let httpOnly = false;
  let persistent = false;
  let domain: string | null = null;
  let path: string | null = null;

  for (const raw of segments.slice(1)) {
    const attribute = raw.trim();
    const lower = attribute.toLowerCase();
    if (lower.startsWith('expires=')) {
      const parsed = Date.parse(attribute.slice(8).trim());
      if (!Number.isNaN(parsed)) {
        expiresAt = parsed;
        persistent = true;
      }
    } else if (lower.startsWith('max-age=')) {
      const parsed = parseMaxAge(attribute.slice(8));
      if (parsed !== null) {
        deltaSeconds = parsed;
        persistent = true;
      }
    } else if (lower.startsWith('domain=')) {
      const host = removeLeadingDot(attribute.slice(7).trim().toLowerCase());
      if (host.length === 0) return null;
      domain = host;
    } else if (lower.startsWith('path=')) {
      path = attribute.slice(5).trim();
    } else if (lower === 'secure') {
      secure = true;
    } else if (lower === 'httponly') {
      httpOnly = true;
    }
  }

  // Max-Age 优先于 Expires。
  const now = Date.now();
  const seconds = deltaSeconds ?? Math.floor((expiresAt - now) / 1000);
  const finalExpiresAt = now + seconds * 1000;

  let hostOnly: boolean;
  let cookieDomain: string;
  if (domain === null) {
    hostOnly = true;
    cookieDomain = source.host;
  } else {
    if (!domainMatch(source.host, domain)) return null;
    hostOnly = false;
    cookieDomain = domain;
  }

  return {
    name,
    value,
    domain: cookieDomain,
    path: path !== null && path.startsWith('/') ? path : defaultPath(source.encodedPath),
    expiresAt: finalExpiresAt,
    persistent,
    secure,
    httpOnly,
    hostOnly,
  };
}

function sameSiteValue(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const normalized = raw.toLowerCase();
  if (normalized.length === 0) return null;
  const capitalized = normalized[0]!.toUpperCase() + normalized.slice(1);
  return capitalized === 'Lax' || capitalized === 'Strict' || capitalized === 'None' ? capitalized : null;
}

/** 单个账号的 Cookie 罐：调用方传入该账号的 Cookie，并保存返回的结果。 */
export const AccountCookieJar = {
  /** now 为 epoch 秒；目标不是允许的 Google 域时返回 ""。 */
  header(cookies: CookieSeed[], url: string, now: number = Math.floor(Date.now() / 1000)): string {
    const target = parseHttpUrl(url);
    if (target === null || !CookieImport.allowedDomain(target.host)) return '';
    const matched: CookieSeed[] = [];
    for (const cookie of cookies) {
      if (cookie.expires !== null && !(cookie.expires > now)) continue;
      const compiled = matchingCookie(cookie);
      if (compiled === null) continue;
      if (compiled.hostOnly ? target.host !== compiled.domain : !domainMatch(target.host, compiled.domain)) continue;
      if (!pathMatch(target.encodedPath, cookie.path)) continue;
      if (cookie.secure && !target.https) continue;
      matched.push(cookie);
    }
    // 按 path 长度降序稳定排序。
    const sorted = matched
      .map((cookie, index) => ({ cookie, index }))
      .sort((left, right) => right.cookie.path.length - left.cookie.path.length || left.index - right.index)
      .map((entry) => entry.cookie);
    return sorted.map((cookie) => `${cookie.name}=${cookie.content}`).join('; ');
  },

  /** 合并响应里的 Set-Cookie 头。 */
  accept(cookies: CookieSeed[], url: string, headers: string[]): CookieSeed[] {
    const source = parseHttpUrl(url);
    if (source === null || !source.https || !CookieImport.allowedDomain(source.host)) return cookies;
    const now = Date.now();
    const current = new Map<string, CookieSeed>();
    for (const cookie of cookies) {
      if (cookie.expires !== null && !(cookie.expires > Math.floor(now / 1000))) continue;
      current.set(seedKey(cookie), cookie);
    }
    for (const header of headers) {
      const attributes = parseAttributes(header);
      // 分区 Cookie 需要分区键，账号 Cookie 罐无法推断。
      if (attributes.has('partitioned')) continue;
      const cookie = parseSetCookie(source, header);
      if (cookie === null) continue;
      if (!CookieImport.allowedDomain(cookie.domain)) continue;
      if (cookie.hostOnly && cookie.domain !== source.host) continue;
      const record = seed(
        cookie.name,
        cookie.value,
        cookie.hostOnly ? cookie.domain : `.${cookie.domain}`,
        cookie.path,
        cookie.persistent ? Math.floor(cookie.expiresAt / 1000) : null,
        cookie.secure,
        cookie.httpOnly,
        sameSiteValue(attributes.get('samesite')),
      );
      if (cookie.expiresAt <= now) current.delete(seedKey(record));
      else current.set(seedKey(record), record);
    }
    return [...current.values()];
  },
};

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

/** 从 state.json 反序列化：容错，字段缺失取默认值。 */
export function parseCookieSeed(raw: unknown): CookieSeed | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.name !== 'string' || typeof raw.content !== 'string') return null;
  return seed(
    raw.name,
    raw.content,
    typeof raw.domain === 'string' && raw.domain.length > 0 ? raw.domain : '.google.com',
    typeof raw.path === 'string' && raw.path.length > 0 ? raw.path : '/',
    typeof raw.expires === 'number' && Number.isFinite(raw.expires) ? raw.expires : null,
    typeof raw.secure === 'boolean' ? raw.secure : true,
    typeof raw.httpOnly === 'boolean' ? raw.httpOnly : false,
    typeof raw.sameSite === 'string' ? raw.sameSite : null,
  );
}
