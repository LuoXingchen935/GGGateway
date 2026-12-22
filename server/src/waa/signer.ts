import { randomUUID } from 'node:crypto';
import { AccountCookieJar, SessionMaterial, type SignedRequest } from '../auth/cookies.js';
import { AuthRequiredFailure, GatewayFailure, RegionPaused, VerificationRequiredFailure } from '../core/errors.js';
import { Playground, chatUrl } from '../core/playground.js';
import type { Account, GatewayState } from '../core/state.js';
import { API_PROTOCOL_LABEL } from '../core/types.js';
import type { RawTrafficStore } from '../store/captures.js';
import type { RuntimeLogStore } from '../store/logs.js';
import { LogLevel } from '../store/types.js';
import { resolveBrowserUserAgent } from './browser.js';
import { WaaNetworkClient, type WaaCookieBridge } from './network.js';
import {
  WaaFailure,
  WaaInterpreterCache,
  WaaProtocol,
  WaaShellBridge,
  type WaaPendingTermsAcceptance,
  type WaaSessionChallenge,
} from './protocol.js';
import { WaaVm } from './vm.js';

export interface AccountSigner {
  isEditing(accountId: string): boolean;
  supportsAccount(account: Account): boolean;
  material(account: Account, allowOffline?: boolean): Promise<SessionMaterial>;
  sign(account: Account, digest: string, reload: boolean, promptSample?: string): Promise<SignedRequest>;
  acceptCookies(account: Account, url: string, headers: string[], allowOffline?: boolean): Promise<void>;
}

const GENERATION_URL = `${Playground.RPC}/GenerateContent`;
const MAX_ACTIVE_VMS = 6;

interface PageMetadata {
  authUser: number | null;
  email: string;
  apiKey: string;
  headers: Map<string, string>;
}

class SignerPage {
  readonly accountId: string;
  revision: string;
  metadata: PageMetadata = { authUser: null, email: '', apiKey: '', headers: new Map() };
  vm: WaaVm | null = null;
  scriptDigest: string | null = null;
  expiresAt = 0;
  visitId = '';
  shellLoaded = false;
  signed = false;
  references = 0;
  lastUsed = Date.now();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(account: Account) {
    this.accountId = account.id;
    this.revision = account.revision;
  }

  /** 同一账号的签名操作串行执行。 */
  run<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

class SignerTimeout extends GatewayFailure {
  constructor(message: string) {
    super(502, message);
    this.name = 'SignerTimeout';
  }
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new SignerTimeout(message)), timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export interface WaaSignerOptions {
  cacheDir: string | null;
  fallbackApiKey: string;
  userAgent?: string;
  captures?: RawTrafficStore | null;
  fetchImpl?: typeof fetch;
  onRegionPaused?: (message: string) => Promise<void> | void;
  /** 同时保留的签名 VM 上限；每个 VM 占用一个浏览器页面，内存紧张时调小。 */
  maxActiveVms?: number;
}

export class WaaSigner implements AccountSigner {
  private readonly pages = new Map<string, SignerPage>();
  private readonly network: WaaNetworkClient;
  private readonly cache: WaaInterpreterCache;
  private readonly logs: RuntimeLogStore;
  private readonly state: GatewayState;
  private readonly fallbackApiKey: string;
  private readonly configuredUserAgent: string | undefined;
  private resolvedUserAgent: string | null = null;
  private readonly captures: RawTrafficStore | null;
  private readonly onRegionPaused: ((message: string) => Promise<void> | void) | null;
  private readonly maxActiveVms: number;
  online = true;

  constructor(state: GatewayState, logs: RuntimeLogStore, options: WaaSignerOptions) {
    this.state = state;
    this.logs = logs;
    this.cache = new WaaInterpreterCache(options.cacheDir);
    this.fallbackApiKey = options.fallbackApiKey;
    this.configuredUserAgent = options.userAgent && options.userAgent.trim().length > 0 ? options.userAgent.trim() : undefined;
    this.captures = options.captures ?? null;
    this.onRegionPaused = options.onRegionPaused ?? null;
    this.maxActiveVms =
      options.maxActiveVms !== undefined && Number.isInteger(options.maxActiveVms) && options.maxActiveVms >= 1
        ? options.maxActiveVms
        : MAX_ACTIVE_VMS;
    this.network = new WaaNetworkClient(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {});
  }

  isEditing(_accountId: string): boolean {
    return false;
  }

  supportsAccount(account: Account): boolean {
    return account.storedCookies.length > 0;
  }

  async material(account: Account, allowOffline: boolean = false): Promise<SessionMaterial> {
    this.checkUsable(account, !allowOffline);
    const current = this.state.account(account.id) ?? account;
    return this.buildMaterial(current, this.pages.get(account.id)?.metadata ?? null, await this.effectiveUserAgent());
  }

  async sign(account: Account, digest: string, reload: boolean, promptSample: string = ''): Promise<SignedRequest> {
    const page = this.acquire(account);
    try {
      const signing = page.run(async () => {
        this.checkUsable(account);
        const result = await this.signWaa(page, account, digest, promptSample, reload);
        this.checkUsable(account);
        const info = page.metadata;
        await this.state.updateAccount(account.id, account.revision, true, (current) => ({
          ...current,
          email: info.email.trim().length > 0 ? info.email : current.email,
          authUser: info.authUser ?? current.authUser,
        }));
        return result;
      });
      let proof: string;
      try {
        proof = await withTimeout(signing, 45_000, 'WAA 签名超时。');
      } catch (error) {
        if (error instanceof SignerTimeout) this.removePage(page);
        throw error;
      }
      return { proof, session: this.buildMaterial(this.state.account(account.id) ?? account, page.metadata, await this.effectiveUserAgent()) };
    } finally {
      this.release(page);
    }
  }

  async acceptCookies(account: Account, url: string, headers: string[], allowOffline: boolean = false): Promise<void> {
    await this.state.updateAccount(account.id, account.revision, true, (current) =>
      this.canAcceptCookies(current, !allowOffline)
        ? { ...current, storedCookies: AccountCookieJar.accept(current.storedCookies, url, headers) }
        : current,
    );
  }

  /** 账号被删除或重新导入 Cookie 后调用，释放对应的 VM。 */
  forget(accountId: string): void {
    const page = this.pages.get(accountId);
    if (page) this.removePage(page);
  }

  stop(): void {
    this.online = false;
    for (const page of [...this.pages.values()]) this.removePage(page);
  }

  private buildMaterial(account: Account, metadata: PageMetadata | null, userAgent: string): SessionMaterial {
    return new SessionMaterial(
      AccountCookieJar.header(account.storedCookies, GENERATION_URL),
      AccountCookieJar.header(account.storedCookies, Playground.ORIGIN),
      metadata?.authUser ?? account.authUser,
      userAgent,
      metadata && metadata.apiKey.trim().length > 0 ? metadata.apiKey : this.fallbackApiKey,
      metadata?.headers ?? new Map<string, string>(),
    );
  }

  /** 页面宿主与上游请求共用同一 UA，避免 proof 环境与请求头自相矛盾。 */
  private async effectiveUserAgent(): Promise<string> {
    if (this.resolvedUserAgent === null) {
      this.resolvedUserAgent = await resolveBrowserUserAgent(this.configuredUserAgent);
    }
    return this.resolvedUserAgent;
  }

  private checkUsable(account: Account, requireOnline: boolean = true): void {
    if (requireOnline && !this.online) throw new GatewayFailure(503, '本地服务已停止。');
    const regionPause = this.state.snapshot.regionPause;
    if (regionPause !== null) throw new RegionPaused(regionPause);
    if (!this.supportsAccount(account)) throw new GatewayFailure(503, '账号没有可用的登录 Cookie，请重新导入。');
    if (!this.state.matches(account) || this.isEditing(account.id)) throw new GatewayFailure(401, '账号登录状态已变更。');
  }

  private canAcceptCookies(account: Account, requireOnline: boolean): boolean {
    if (requireOnline && !this.online) return false;
    const current = this.state.account(account.id);
    return current !== null && current.revision === account.revision && current.enabled && (!requireOnline || current.signedIn);
  }

  private acquire(account: Account): SignerPage {
    const existing = this.pages.get(account.id);
    if (existing && existing.revision === account.revision) {
      existing.references++;
      existing.lastUsed = Date.now();
      return existing;
    }
    if (existing) this.removePage(existing);
    while (this.pages.size >= this.maxActiveVms) {
      const idle = [...this.pages.values()].filter((page) => page.references === 0).sort((left, right) => left.lastUsed - right.lastUsed)[0];
      if (!idle) break;
      this.removePage(idle);
    }
    const page = new SignerPage(account);
    page.references++;
    this.pages.set(account.id, page);
    return page;
  }

  private release(page: SignerPage): void {
    page.references = Math.max(0, page.references - 1);
    page.lastUsed = Date.now();
  }

  private removePage(page: SignerPage): void {
    if (this.pages.get(page.accountId) === page) this.pages.delete(page.accountId);
    try {
      page.vm?.shutdown();
    } catch {
      // 关闭 VM 失败不影响后续重建。
    }
    page.vm = null;
  }

  private ensureVm(page: SignerPage, account: Account): WaaVm {
    if (!page.vm || page.vm.closed) {
      page.vm = new WaaVm({ url: chatUrl(page.metadata.authUser ?? account.authUser), userAgent: this.configuredUserAgent });
    }
    return page.vm;
  }

  /** VM 初始化或快照失败时把解释器诊断写入运行日志，用于定位卡在哪一步。 */
  private logVmDiagnostics(account: Account, vm: WaaVm | null): void {
    const text = vm?.diagnosticsText() ?? '';
    if (text.length > 0) this.logs.log('Session', `[${account.label}] WAA 诊断：${text}`, LogLevel.WARN);
  }

  private async signWaa(page: SignerPage, account: Account, digest: string, promptSample: string, reload: boolean): Promise<string> {
    const expired = page.expiresAt <= Date.now();
    if (reload) await this.prepareWaaBridge(page, account, true);
    try {
      if (!reload && (!page.signed || expired)) await this.prepareWaaBridge(page, account, false);
      return await this.snapshotWaa(page, account, digest, promptSample);
    } catch (error) {
      if (isAbort(error)) throw error;
      if (error instanceof RegionPaused || error instanceof VerificationRequiredFailure || error instanceof AuthRequiredFailure) throw error;
      this.checkUsable(account);
      this.logs.log('Session', `[${account.label}] WAA 签名异常，重建空壳后重试：${messageOf(error)}`, LogLevel.WARN);
      await this.prepareWaaBridge(page, account, true);
      return await this.snapshotWaa(page, account, digest, promptSample);
    }
  }

  private async prepareWaaBridge(page: SignerPage, account: Account, reload: boolean): Promise<void> {
    this.checkUsable(account);
    const currentAccount = this.state.account(account.id) ?? account;
    const userAgent = await this.effectiveUserAgent();
    if (!this.buildMaterial(currentAccount, page.metadata, userAgent).hasLogin) {
      throw new AuthRequiredFailure('当前账号尚未登录 Google AI Studio，请先网页登录或导入 Cookie。');
    }

    let refreshMaterial: [string, string] | null = null;
    const currentDigest = page.scriptDigest;
    if (!reload && page.shellLoaded && page.signed && currentDigest !== null) {
      const previous = await withTimeout(this.snapshotWaa(page, account, '', '', true), 15_000, 'WAA 续签快照等待超时').catch((error: unknown) => {
        this.logs.log('Session', `[${account.label}] WAA 续签快照失败，回退全量拉取 Challenge（${nameOf(error)}）`, LogLevel.WARN);
        return null;
      });
      if (previous !== null && previous.length > 0) refreshMaterial = [currentDigest, previous];
    }

    if (reload || !page.shellLoaded) {
      if (page.vm) {
        try {
          page.vm.shutdown();
        } catch {
          // 忽略关闭异常，继续重建。
        }
        page.vm = null;
      }
      page.shellLoaded = true;
    }

    const cookieBridge: WaaCookieBridge = {
      cookiesFor: async (url: string) => {
        this.checkUsable(account);
        return AccountCookieJar.header((this.state.account(account.id) ?? account).storedCookies, url);
      },
      acceptSetCookies: async (url: string, headers: string[]) => {
        await this.acceptCookies(account, url, headers);
      },
    };

    let currentAuthUser = page.metadata.authUser ?? currentAccount.authUser;
    const needsMetadata =
      reload ||
      page.metadata.apiKey.trim().length === 0 ||
      !page.metadata.headers.has('x-goog-ext-519733851-bin') ||
      !page.metadata.headers.has('x-aistudio-visit-id');

    let pendingTerms: WaaPendingTermsAcceptance | null = null;
    let pendingTermsApiKey = page.metadata.apiKey.trim().length > 0 ? page.metadata.apiKey : this.fallbackApiKey;
    let pendingHeadersToCommit: Map<string, string> | null = null;

    if (needsMetadata) {
      if (reload || page.visitId.length === 0) page.visitId = WaaProtocol.makeVisitToken();
      try {
        const pageMeta = await this.network.fetchPageMetadata(currentAuthUser, userAgent, cookieBridge);
        this.checkUsable(account);
        currentAuthUser = pageMeta.authUser ?? currentAuthUser;
        page.metadata = {
          ...page.metadata,
          authUser: pageMeta.authUser ?? page.metadata.authUser,
          email: pageMeta.email.trim().length > 0 ? pageMeta.email : page.metadata.email,
          apiKey: pageMeta.apiKey.trim().length > 0 ? pageMeta.apiKey : page.metadata.apiKey,
        };
        if (pageMeta.email.trim().length > 0 || pageMeta.authUser !== null) {
          await this.state.updateAccount(account.id, account.revision, true, (current) => ({
            ...current,
            email: pageMeta.email.trim().length > 0 ? pageMeta.email : current.email,
            authUser: pageMeta.authUser ?? current.authUser,
          }));
        }
      } catch (error) {
        if (isAbort(error)) throw error;
        if (error instanceof WaaFailure && isFatalWaaFailure(error)) throw await this.mapWaaFailure(account, error);
        this.checkUsable(account);
        this.logs.log('Session', `[${account.label}] 读取 AI Studio 页面元数据失败，将沿用默认参数：${messageOf(error)}`, LogLevel.WARN);
      }

      const effectiveApiKey = page.metadata.apiKey.trim().length > 0 ? page.metadata.apiKey : this.fallbackApiKey;
      pendingTermsApiKey = effectiveApiKey;
      const nextHeaders = new Map(page.metadata.headers);
      nextHeaders.set('x-aistudio-visit-id', page.visitId);

      try {
        const logCtx = await this.network.fetchLoggingContext(currentAuthUser, effectiveApiKey, page.visitId, userAgent, cookieBridge);
        this.checkUsable(account);
        if (logCtx.extensionHeader.length > 0) nextHeaders.set('x-goog-ext-519733851-bin', logCtx.extensionHeader);
        pendingTerms = logCtx.pendingTerms;
      } catch (error) {
        if (isAbort(error)) throw error;
        if (error instanceof WaaFailure && isFatalWaaFailure(error)) throw await this.mapWaaFailure(account, error);
        this.checkUsable(account);
        this.logs.log('Session', `[${account.label}] GetLoggingContext 失败：${messageOf(error)}`, LogLevel.WARN);
      }

      if (pendingTerms !== null) {
        const stripped = new Map(page.metadata.headers);
        stripped.delete('x-aistudio-visit-id');
        stripped.delete('x-goog-ext-519733851-bin');
        page.metadata = { ...page.metadata, headers: stripped };
        pendingHeadersToCommit = nextHeaders;
      } else {
        page.metadata = { ...page.metadata, headers: nextHeaders };
      }
    }

    const fetchChallengeAndInterpreter = async (refresh: [string, string] | null): Promise<[WaaSessionChallenge, string]> => {
      let challenge: WaaSessionChallenge;
      try {
        challenge = await this.network.createChallenge(currentAuthUser, refresh, userAgent, cookieBridge, async (exchange) => {
          if (!this.state.snapshot.config.saveCaptures || !this.captures) return;
          await this.captures.save({
            summary: {
              id: randomUUID(),
              invocationId: null,
              createdAt: new Date().toISOString(),
              category: 'CONTROL',
              method: 'POST',
              clientPath: '/$rpc/Waa/Create',
              protocolKind: API_PROTOCOL_LABEL.DEBUG,
              model: 'Waa/Create',
              accountLabel: this.state.account(account.id)?.label ?? account.label,
              stream: false,
              httpStatus: exchange.statusCode,
              durationMs: exchange.elapsedMs,
              byteSize: 0,
              errorMessage: exchange.errorMessage,
            },
            clientRequestHeaders: '',
            clientRequestBody: exchange.requestBody,
            upstreamWireBody: '',
            upstreamRawResponse: exchange.rawResponseBody,
            upstreamRounds: [],
            upstreamChunks: [],
            upstreamMergedResponse: '',
            clientRawResponse: exchange.decodedResponseBody,
            clientChunks: [],
            clientMergedResponse: exchange.decodedResponseBody,
          });
        });
      } catch (error) {
        if (error instanceof WaaFailure) throw await this.mapWaaFailure(account, error);
        throw error;
      }
      this.checkUsable(account);

      let interpreterSource: string;
      try {
        interpreterSource = await this.network.loadInterpreter(challenge, userAgent, cookieBridge, this.cache);
      } catch (error) {
        if (error instanceof WaaFailure) throw await this.mapWaaFailure(account, error);
        throw error;
      }
      this.checkUsable(account);
      return [challenge, interpreterSource];
    };

    let challenge: WaaSessionChallenge;
    let interpreterSource: string;
    if (refreshMaterial !== null) {
      try {
        [challenge, interpreterSource] = await fetchChallengeAndInterpreter(refreshMaterial);
      } catch (error) {
        if (isAbort(error)) throw error;
        if (error instanceof RegionPaused || error instanceof VerificationRequiredFailure || error instanceof AuthRequiredFailure) throw error;
        this.checkUsable(account);
        page.scriptDigest = null;
        this.logs.log('Session', `[${account.label}] WAA 增量续签不可用，回退全量拉取 Challenge：${messageOf(error)}`, LogLevel.WARN);
        [challenge, interpreterSource] = await fetchChallengeAndInterpreter(null);
      }
    } else {
      [challenge, interpreterSource] = await fetchChallengeAndInterpreter(null);
    }

    const flags = WaaProtocol.decodeBootstrapFlags(challenge.bootstrapPayload);
    try {
      await this.ensureVm(page, account).init({
        scriptDigest: challenge.scriptDigest,
        interpreterSource,
        entryGlobal: challenge.entryGlobal,
        bytecode: challenge.bytecode,
        flags,
      });
    } catch (error) {
      this.logVmDiagnostics(account, page.vm);
      throw error;
    }
    this.checkUsable(account);

    if (pendingTerms !== null) {
      try {
        const termsProof = await this.snapshotWaa(page, account, pendingTerms.signingDigest, '');
        const acceptBody = pendingTerms.payloadJson(termsProof);
        await this.network.submitAcceptTerms(
          currentAuthUser,
          pendingTermsApiKey,
          page.visitId,
          acceptBody,
          userAgent,
          cookieBridge,
          pendingHeadersToCommit?.get('x-goog-ext-519733851-bin') ?? null,
        );
        this.checkUsable(account);
        if (pendingHeadersToCommit) page.metadata = { ...page.metadata, headers: pendingHeadersToCommit };
        this.logs.log('Session', `[${account.label}] 已自动确认 AI Studio 使用条款`);
      } catch (error) {
        if (isAbort(error)) throw error;
        if (error instanceof WaaFailure && isFatalWaaFailure(error)) throw await this.mapWaaFailure(account, error);
        if (error instanceof RegionPaused || error instanceof VerificationRequiredFailure || error instanceof AuthRequiredFailure) throw error;
        this.checkUsable(account);
        const detail = `自动确认 AI Studio 使用条款失败：${messageOf(error)}`;
        this.logs.log('Session', `[${account.label}] ${detail}`, LogLevel.WARN);
        throw new GatewayFailure(502, detail);
      }
    }

    this.checkUsable(account);
    page.scriptDigest = challenge.scriptDigest;
    page.expiresAt = Date.now() + WaaProtocol.VM_LIFETIME_MS;
    page.signed = true;
    this.logs.log('Session', `[${account.label}] WAA 桥接已就绪（解释器 ${challenge.scriptDigest.slice(0, 8)}，progLen=${challenge.bytecode.length}）`);
  }

  private async snapshotWaa(page: SignerPage, account: Account, digest: string, promptSample: string, allowUnbound: boolean = false): Promise<string> {
    this.checkUsable(account);
    const vm = page.vm;
    if (!vm || vm.closed) throw new GatewayFailure(502, 'WAA VM 尚未就绪。');
    let proof: string;
    try {
      proof = await vm.snapshot(digest, promptSample);
    } catch (error) {
      this.logVmDiagnostics(account, vm);
      throw error;
    }
    this.checkUsable(account);
    if (allowUnbound) {
      if (proof.length === 0) throw new GatewayFailure(502, 'WAA 快照为空。');
      return proof;
    }
    if (!proof.startsWith('!')) {
      const detail = WaaShellBridge.classifyInvalidProof(proof);
      this.logs.log('Session', `[${account.label}] WAA snapshot 返回无效值（${detail}）`, LogLevel.WARN);
      throw new GatewayFailure(502, 'WAA 签名结果无效。');
    }
    return proof;
  }

  private async mapWaaFailure(account: Account, error: WaaFailure): Promise<GatewayFailure> {
    const message = error.message.trim();
    switch (error.kind) {
      case 'REGION_UNSUPPORTED': {
        const text = message.length > 0 ? message : Playground.REGION_PAUSE_NOTICE;
        await this.onRegionPaused?.(text);
        return new RegionPaused(text);
      }
      case 'VERIFICATION_REQUIRED': {
        const text = message.length > 0 ? message : 'Google 账号需要验证后才能继续使用。';
        await this.state.updateAccount(account.id, account.revision, true, (current) => ({ ...current, verification: text }));
        return new VerificationRequiredFailure(text);
      }
      case 'AUTH_REQUIRED':
      case 'NOT_SIGNED_IN':
        return new AuthRequiredFailure(message.length > 0 ? message : '当前账号登录已失效，请重新登录 Google 账号。');
      case 'HTTP_FAILURE':
        return error.statusCode === 403
          ? new GatewayFailure(403, message.length > 0 ? message : 'WAA 初始化被拒绝。')
          : new GatewayFailure(502, message.length > 0 ? message : 'WAA 初始化失败。');
      default:
        return new GatewayFailure(502, message.length > 0 ? message : 'WAA 初始化失败。');
    }
  }
}

function isFatalWaaFailure(error: WaaFailure): boolean {
  return error.kind === 'REGION_UNSUPPORTED' || error.kind === 'VERIFICATION_REQUIRED' || error.kind === 'AUTH_REQUIRED' || error.kind === 'NOT_SIGNED_IN';
}
