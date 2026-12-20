import { BrowserUserAgent, SessionMaterial, parseCookieHeader } from '../auth/cookies.js';
import { UpstreamFailure } from '../core/errors.js';
import { Playground } from '../core/playground.js';
import { WaaFailure, WaaInterpreterCache, WaaProtocol, type WaaPageMetadata, type WaaPendingTermsAcceptance, type WaaSessionChallenge } from './protocol.js';

export interface WaaCookieBridge {
  cookiesFor(url: string): Promise<string>;
  acceptSetCookies(url: string, headers: string[]): Promise<void>;
}

export interface WaaLoggingContextResult {
  extensionHeader: string;
  pendingTerms: WaaPendingTermsAcceptance | null;
}

export interface WaaRawExchange {
  statusCode: number;
  elapsedMs: number;
  requestBody: string;
  rawResponseBody: string;
  decodedResponseBody: string;
  errorMessage: string | null;
}

interface HttpResult {
  statusCode: number;
  headers: Headers;
  body: Uint8Array;
}

const PAGE_ORIGIN = Playground.ORIGIN;
const LOGGING_CONTEXT_URL = WaaProtocol.LOGGING_CONTEXT_URL;
const ACCEPT_TERMS_URL = WaaProtocol.ACCEPT_TERMS_URL;
const CREATE_URL = WaaProtocol.CREATE_URL;
const ALLOWED_PAGE_HOST = new URL(PAGE_ORIGIN).hostname.toLowerCase();
/** 对应 Kotlin 的 Locale.getDefault().toLanguageTag()。 */
const ACCEPT_LANGUAGE = new Intl.DateTimeFormat().resolvedOptions().locale || 'en-US';
const RPC_MAX_BYTES = 4 * 1024 * 1024;
const PAGE_MAX_BYTES = 8 * 1024 * 1024;

function isBlank(value: string): boolean {
  return value.trim().length === 0;
}

function messageOf(error: unknown): string | null {
  return error instanceof Error ? error.message : null;
}

/** 按 maxBytes 截断读取响应体，对应 Kotlin 的 readResponse。 */
async function readBodyLimited(response: Response, maxBytes: number): Promise<Uint8Array> {
  const stream = response.body;
  if (stream === null) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    const allowed = Math.min(chunk.value.byteLength, maxBytes - total);
    if (allowed > 0) {
      chunks.push(allowed === chunk.value.byteLength ? chunk.value : chunk.value.subarray(0, allowed));
      total += allowed;
    }
    if (total >= maxBytes) {
      truncated = true;
      break;
    }
  }
  if (truncated) await reader.cancel().catch(() => undefined);
  return Buffer.concat(chunks);
}

export class WaaNetworkClient {
  private readonly fetchImpl: typeof fetch;

  constructor(options?: { fetchImpl?: typeof fetch }) {
    this.fetchImpl = options?.fetchImpl ?? fetch;
  }

  async fetchPageMetadata(authUser: number, userAgent: string, cookieBridge: WaaCookieBridge): Promise<WaaPageMetadata> {
    const accountPrefix = authUser > 0 ? `/u/${authUser}` : '';
    let targetUrl = `${PAGE_ORIGIN}${accountPrefix}/prompts/new_chat?temporary=true&model=${Playground.BOOTSTRAP_MODEL}`;

    for (let attempt = 0; attempt < 5; attempt++) {
      const cookieHeader = await cookieBridge.cookiesFor(targetUrl);
      const headers: Record<string, string> = {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': ACCEPT_LANGUAGE,
        'User-Agent': isBlank(userAgent) ? BrowserUserAgent.FALLBACK : userAgent,
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
      };
      if (!isBlank(cookieHeader)) headers.Cookie = cookieHeader;

      const response = await this.execute(targetUrl, { method: 'GET', headers }, 15, PAGE_MAX_BYTES);
      await this.acceptCookies(cookieBridge, targetUrl, response.headers);

      if (response.statusCode >= 300 && response.statusCode <= 399) {
        const location = response.headers.get('Location');
        let nextUrl: URL | null = null;
        if (location !== null) {
          try {
            nextUrl = new URL(location, targetUrl);
          } catch {
            nextUrl = null;
          }
        }
        if (nextUrl !== null) {
          const host = nextUrl.hostname.toLowerCase();
          if (WaaProtocol.isGoogleAccountsHost(host)) {
            throw WaaFailure.authRequired('当前账号登录已失效，请重新登录 Google 账号。');
          }
          if (host === ALLOWED_PAGE_HOST && nextUrl.pathname.includes('/available-regions')) {
            throw WaaFailure.regionUnsupported(Playground.REGION_PAUSE_NOTICE);
          }
          if (host !== ALLOWED_PAGE_HOST) {
            throw WaaFailure.httpFailure('AI Studio 页面', response.statusCode, `跳转到未支持域名：${host}`);
          }
          targetUrl = nextUrl.toString();
          continue;
        }
      }

      if (response.statusCode !== 200) {
        throw WaaFailure.httpFailure('AI Studio 页面', response.statusCode, '无法加载页面元数据');
      }
      return WaaProtocol.extractPageMetadata(Buffer.from(response.body).toString('utf8'), targetUrl);
    }
    throw WaaFailure.httpFailure('AI Studio 页面', 310, '重定向次数过多');
  }

  async fetchLoggingContext(
    authUser: number,
    apiKey: string,
    visitId: string,
    userAgent: string,
    cookieBridge: WaaCookieBridge,
  ): Promise<WaaLoggingContextResult> {
    const headers = await this.buildRpcHeaders(LOGGING_CONTEXT_URL, authUser, apiKey, visitId, userAgent, cookieBridge);
    const response = await this.postRpc(LOGGING_CONTEXT_URL, '[]', headers, 12);
    await this.acceptCookies(cookieBridge, LOGGING_CONTEXT_URL, response.headers);
    const text = Buffer.from(response.body).toString('utf8');
    if (response.statusCode !== 200) {
      throw this.classifyRpcError('GetLoggingContext', response.statusCode, text);
    }
    const encoded = WaaProtocol.serializeLoggingContextExtension(text);
    const pendingTerms = WaaProtocol.parsePendingTerms(text);
    return {
      extensionHeader: Buffer.from(encoded).toString('base64'),
      pendingTerms,
    };
  }

  async submitAcceptTerms(
    authUser: number,
    apiKey: string,
    visitId: string,
    bodyJson: string,
    userAgent: string,
    cookieBridge: WaaCookieBridge,
    loggingExtensionHeader: string | null = null,
  ): Promise<void> {
    const headers = await this.buildRpcHeaders(
      ACCEPT_TERMS_URL,
      authUser,
      apiKey,
      visitId,
      userAgent,
      cookieBridge,
      loggingExtensionHeader,
    );
    const response = await this.postRpc(ACCEPT_TERMS_URL, bodyJson, headers, 12);
    await this.acceptCookies(cookieBridge, ACCEPT_TERMS_URL, response.headers);
    if (response.statusCode !== 200) {
      throw this.classifyRpcError('AcceptTerms', response.statusCode, Buffer.from(response.body).toString('utf8'));
    }
  }

  async createChallenge(
    authUser: number,
    refresh: [string, string] | null,
    userAgent: string,
    cookieBridge: WaaCookieBridge,
    onRawExchange?: (exchange: WaaRawExchange) => Promise<void> | void,
  ): Promise<WaaSessionChallenge> {
    const headers = await this.buildRpcHeaders(CREATE_URL, authUser, WaaProtocol.WAA_API_KEY, null, userAgent, cookieBridge);
    const payload: string[] = [WaaProtocol.REQUEST_KEY];
    if (refresh !== null) {
      payload.push(refresh[0]);
      payload.push(refresh[1]);
    }
    const requestBody = JSON.stringify(payload);
    const startedAt = process.hrtime.bigint();
    const response = await this.postRpc(CREATE_URL, requestBody, headers, 15);
    const elapsedMs = Math.max(Number((process.hrtime.bigint() - startedAt) / 1_000_000n), 0);
    await this.acceptCookies(cookieBridge, CREATE_URL, response.headers);
    const text = Buffer.from(response.body).toString('utf8');
    const decodedText = WaaProtocol.decodedChallengeText(text);
    if (response.statusCode !== 200) {
      const failure = this.classifyRpcError('Waa/Create', response.statusCode, text);
      await onRawExchange?.({
        statusCode: response.statusCode,
        elapsedMs,
        requestBody,
        rawResponseBody: text,
        decodedResponseBody: decodedText,
        errorMessage: failure.message,
      });
      throw failure;
    }
    try {
      const challenge = WaaProtocol.parseChallenge(text);
      await onRawExchange?.({
        statusCode: response.statusCode,
        elapsedMs,
        requestBody,
        rawResponseBody: text,
        decodedResponseBody: decodedText,
        errorMessage: null,
      });
      return challenge;
    } catch (error) {
      await onRawExchange?.({
        statusCode: response.statusCode,
        elapsedMs,
        requestBody,
        rawResponseBody: text,
        decodedResponseBody: decodedText,
        errorMessage: messageOf(error),
      });
      throw error;
    }
  }

  async loadInterpreter(
    challenge: WaaSessionChallenge,
    userAgent: string,
    cookieBridge: WaaCookieBridge,
    cache: WaaInterpreterCache,
  ): Promise<string> {
    if (challenge.inlineScript.length > 0) {
      const actual = WaaProtocol.sha256Base64Url(Buffer.from(challenge.inlineScript, 'utf8'));
      if (actual !== challenge.scriptDigest) {
        throw WaaFailure.scriptDigestMismatch(challenge.scriptDigest, actual);
      }
      await cache.store(challenge.inlineScript, challenge.scriptDigest);
      return challenge.inlineScript;
    }
    const cached = await cache.load(challenge.scriptDigest);
    if (cached !== null) return cached;
    const url = challenge.scriptUrl;
    if (url === null) throw WaaFailure.invalidChallenge('缺少 WAA 解释器下载地址');

    const cookieHeader = await cookieBridge.cookiesFor(url);
    const headers: Record<string, string> = {
      Accept: '*/*',
      Referer: `${Playground.ORIGIN}/`,
      'User-Agent': isBlank(userAgent) ? BrowserUserAgent.FALLBACK : userAgent,
      'Accept-Language': ACCEPT_LANGUAGE,
      'Sec-Fetch-Dest': 'script',
      'Sec-Fetch-Mode': 'no-cors',
      'Sec-Fetch-Site': 'same-site',
    };
    if (!isBlank(cookieHeader)) headers.Cookie = cookieHeader;

    const response = await this.execute(url, { method: 'GET', headers }, 20, PAGE_MAX_BYTES);
    if (response.statusCode !== 200) {
      throw WaaFailure.httpFailure('WAA 解释器', response.statusCode, '下载失败');
    }
    const actual = WaaProtocol.sha256Base64Url(response.body);
    if (actual !== challenge.scriptDigest) {
      throw WaaFailure.scriptDigestMismatch(challenge.scriptDigest, actual);
    }
    const source = Buffer.from(response.body).toString('utf8');
    await cache.store(source, challenge.scriptDigest);
    return source;
  }

  private async buildRpcHeaders(
    url: string,
    authUser: number,
    apiKey: string,
    visitId: string | null,
    userAgent: string,
    cookieBridge: WaaCookieBridge,
    loggingExtensionHeader: string | null = null,
  ): Promise<Record<string, string>> {
    const rawCookies = await cookieBridge.cookiesFor(url);
    const parsed = parseCookieHeader(rawCookies);
    const authorization = SessionMaterial.computeSapisidAuthorization(parsed);
    if (authorization === null) throw WaaFailure.notSignedIn();
    const cookieHeader = parsed.map(([name, content]: [string, string]) => `${name}=${content}`).join('; ');
    const headers: Record<string, string> = {
      'content-type': 'application/json+protobuf',
      accept: '*/*',
      'accept-language': ACCEPT_LANGUAGE,
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-site',
      'x-user-agent': 'grpc-web-javascript/0.1',
      'x-goog-api-key': apiKey,
      'x-goog-authuser': String(Math.max(authUser, 0)),
      authorization,
      cookie: cookieHeader,
      origin: Playground.ORIGIN,
      referer: `${Playground.ORIGIN}/`,
      'user-agent': isBlank(userAgent) ? BrowserUserAgent.FALLBACK : userAgent,
    };
    if (visitId !== null && visitId.length > 0) headers['x-aistudio-visit-id'] = visitId;
    if (loggingExtensionHeader !== null && loggingExtensionHeader.length > 0) {
      headers['x-goog-ext-519733851-bin'] = loggingExtensionHeader;
    }
    return headers;
  }

  private classifyRpcError(endpoint: string, statusCode: number, rawBody: string): WaaFailure {
    const failure = new UpstreamFailure(statusCode, rawBody);
    switch (failure.kind) {
      case 'REGION':
        return WaaFailure.regionUnsupported(failure.message);
      case 'VERIFICATION':
        return WaaFailure.verificationRequired(failure.message);
      case 'AUTH':
        return statusCode === 401
          ? WaaFailure.authRequired(failure.message)
          : WaaFailure.httpFailure(endpoint, statusCode, failure.message);
      default:
        return WaaFailure.httpFailure(endpoint, statusCode, failure.message);
    }
  }

  private postRpc(url: string, bodyJson: string, headers: Record<string, string>, timeoutSeconds: number): Promise<HttpResult> {
    return this.execute(url, { method: 'POST', headers, body: bodyJson }, timeoutSeconds, RPC_MAX_BYTES);
  }

  private async execute(url: string, init: RequestInit, timeoutSeconds: number, maxBytes: number): Promise<HttpResult> {
    const response = await this.fetchImpl(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
    const body = await readBodyLimited(response, maxBytes);
    return { statusCode: response.status, headers: response.headers, body };
  }

  private async acceptCookies(cookieBridge: WaaCookieBridge, url: string, headers: Headers): Promise<void> {
    const setCookies = headers.getSetCookie();
    if (setCookies.length > 0) {
      await cookieBridge.acceptSetCookies(url, setCookies);
    }
  }
}
