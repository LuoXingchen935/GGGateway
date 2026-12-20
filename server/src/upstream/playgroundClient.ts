import { randomUUID } from 'node:crypto';
import type { SessionMaterial } from '../auth/cookies.js';
import {
  accountCooldownFailure,
  AuthRequiredFailure,
  ClientDisconnected,
  classifyUpstreamTransportFailure,
  GatewayFailure,
  RegionPaused,
  UpstreamFailure,
  VerificationRequiredFailure,
} from '../core/errors.js';
import { items, present, saturatingAdd, setSlot, text, type JsonValue } from '../core/json.js';
import { Playground } from '../core/playground.js';
import { accountAvailable, accountCooldown, type Account, type GatewayState } from '../core/state.js';
import { ACCOUNT_TIER_LABEL, API_PROTOCOL_LABEL, mergingHeaderTier, parseBenefitTier, tierFromHeader, type AccountTier } from '../core/types.js';
import {
  Catalog,
  effectiveRequiresPaidPlan,
  entryAcceptsRequest,
  type CatalogEntry,
  type ModelSpec,
} from '../protocol/catalog.js';
import { OutputContinuation, OutputRound } from '../protocol/continuation.js';
import { contentDigest, promptSample, WIRE_SLOT } from '../protocol/wireEncoder.js';
import { chunkGemini, chunkHasOutput, mergeUsage, WireDecoder, type GenerationChunk, type Usage } from '../protocol/wireDecoder.js';
import { CaptureBuffer, RawTrafficStore, type RequestCapture } from '../store/captures.js';
import type { InvocationTrace } from '../store/invocations.js';
import type { RuntimeLogStore } from '../store/logs.js';
import { LogLevel } from '../store/types.js';
import type { AccountSigner } from '../waa/signer.js';

const METADATA_TIMEOUT_MS = 12_000;
const GENERATION_TIMEOUT_MS = 1_800_000;
const MAX_CONCURRENT_REFRESH = 4;

class AccountUnavailable extends Error {
  constructor() {
    super('Account unavailable');
    this.name = 'AccountUnavailable';
  }
}

interface ActiveCall {
  accountId: string;
  accountCancelled: boolean;
}

interface ExchangeOptions {
  timeoutMs: number;
  isGeneration: boolean;
  allowDisabled?: boolean;
  requireEnabled?: boolean;
  canUse?: () => boolean;
  signal?: AbortSignal;
}

interface ExchangeResult {
  status: number;
  body: string;
  setCookie: string[];
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatCooldownTime(untilMs: number, nowMs: number = Date.now()): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const dayFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const sameDay = dayFormatter.format(new Date(untilMs)) === dayFormatter.format(new Date(nowMs));
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hourCycle: 'h23',
    ...(sameDay
      ? { hour: '2-digit', minute: '2-digit', second: '2-digit' }
      : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
  });
  return formatter.format(new Date(untilMs));
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function* streamChunks(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

async function readBoundedText(response: Response, cap: number): Promise<string> {
  const stream = response.body;
  if (!stream) return '';
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < cap + 1) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).subarray(0, cap).toString('utf8');
}

export interface PlaygroundClientOptions {
  fetchImpl?: typeof fetch;
  onRegionPaused?: (message: string) => Promise<void> | void;
}

export class PlaygroundClient {
  private readonly active = new Map<AbortController, ActiveCall>();
  private readonly fetchImpl: typeof fetch;
  private readonly onRegionPaused: ((message: string) => Promise<void> | void) | null;
  private readonly state: GatewayState;
  private readonly signer: AccountSigner;
  private readonly logs: RuntimeLogStore;
  private readonly captures: RawTrafficStore;
  private enabled = false;

  constructor(state: GatewayState, signer: AccountSigner, logs: RuntimeLogStore, captures: RawTrafficStore, options: PlaygroundClientOptions = {}) {
    this.state = state;
    this.signer = signer;
    this.logs = logs;
    this.captures = captures;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.onRegionPaused = options.onRegionPaused ?? null;
  }

  enable(): void {
    this.enabled = true;
  }

  async stop(): Promise<void> {
    this.enabled = false;
    this.abortAll();
  }

  async cancelAllForRegion(): Promise<void> {
    this.abortAll();
  }

  cancelAccount(account: string): void {
    for (const [controller, call] of this.active) {
      if (call.accountId === account) {
        call.accountCancelled = true;
        controller.abort();
      }
    }
  }

  private abortAll(): void {
    for (const controller of [...this.active.keys()]) {
      try {
        controller.abort();
      } catch {
        // 已中止的控制器忽略。
      }
    }
  }

  catalog(): Catalog {
    return Catalog.merge(this.state.snapshot.accounts.filter((account) => this.signer.supportsAccount(account) && !this.signer.isEditing(account.id)));
  }

  async refreshAll(): Promise<void> {
    const accounts = this.state.snapshot.accounts.filter(
      (account) => account.enabled && account.signedIn && this.signer.supportsAccount(account) && !this.signer.isEditing(account.id),
    );
    const queue = [...accounts];
    const workers = Array.from({ length: Math.min(MAX_CONCURRENT_REFRESH, queue.length) }, async () => {
      for (;;) {
        const account = queue.shift();
        if (!account) return;
        await this.refresh(account.id);
      }
    });
    await Promise.all(workers);
  }

  async refresh(id: string, allowDisabled: boolean = false): Promise<boolean> {
    if (!this.enabled || this.state.snapshot.regionPause !== null) return false;
    const account = this.state.account(id);
    if (!account || !account.signedIn || !(allowDisabled || account.enabled) || !this.signer.supportsAccount(account) || this.signer.isEditing(id)) return false;
    try {
      const session = await this.signer.material(account);
      const tier = await this.fetchAccountTier(account, session, allowDisabled);
      if (tier !== 'UNKNOWN') {
        let updated = false;
        await this.state.updateAccount(id, account.revision, true, (current) => {
          if (!(allowDisabled || current.enabled) || this.signer.isEditing(id)) return current;
          updated = true;
          return { ...current, tier, loginRequired: false };
        });
        if (updated) this.logs.log('Upstream', `[${account.label}] 检测到等级：${ACCOUNT_TIER_LABEL[tier]}`);
      }
      const models = Catalog.parse(await this.control(account, session, 'ListModels', allowDisabled));
      await this.state.updateAccount(id, account.revision, true, (current) =>
        (allowDisabled || current.enabled) && !this.signer.isEditing(id) ? { ...current, models } : current,
      );
      this.logs.log('Upstream', `[${account.label}] 已载入 ${models.length} 个文本模型`);
      return true;
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (error instanceof AccountUnavailable || error instanceof RegionPaused || this.currentAccount(account, allowDisabled) === null) return false;
      if (error instanceof UpstreamFailure && error.kind === 'VERIFICATION') {
        await this.state.updateAccount(id, account.revision, true, (current) =>
          (allowDisabled || current.enabled) && !this.signer.isEditing(id) ? { ...current, verification: error.message } : current,
        );
      }
      this.logs.log('Upstream', `[${account.label}] 模型目录加载失败：${messageOf(error)}`, LogLevel.WARN);
      return false;
    }
  }

  /** 探测账号等级，成功后写回 state。 */
  async probeTier(id: string): Promise<AccountTier> {
    if (!this.enabled || this.state.snapshot.regionPause !== null) return 'UNKNOWN';
    const account = this.state.account(id);
    if (!account || !account.signedIn || !this.signer.supportsAccount(account) || this.signer.isEditing(id)) return 'UNKNOWN';
    try {
      const session = await this.signer.material(account);
      const tier = await this.fetchAccountTier(account, session, true, false);
      if (tier !== 'UNKNOWN') {
        await this.state.updateAccount(id, account.revision, true, (current) =>
          current.enabled && !this.signer.isEditing(id) ? { ...current, tier, loginRequired: false } : current,
        );
      }
      return tier;
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (error instanceof AccountUnavailable || error instanceof RegionPaused || this.currentAccount(account, true) === null) return 'UNKNOWN';
      this.logs.log('Upstream', `[${account.label}] 等级探测失败：${messageOf(error)}`, LogLevel.WARN);
      return 'UNKNOWN';
    }
  }

  async generate(
    spec: ModelSpec,
    wire: JsonValue[],
    catalog: Catalog,
    trace: InvocationTrace,
    capture: RequestCapture | null,
    emit: (chunk: GenerationChunk) => Promise<void> | void,
    signal?: AbortSignal,
  ): Promise<void> {
    this.ensureEnabled();
    trace.enableQuotaTracking();
    const settings = this.state.snapshot.config;
    const model = spec.model.name;
    const now = Date.now();
    const snapshotAccounts = this.state.snapshot.accounts;
    const unsupported = new Set(snapshotAccounts.filter((account) => !this.signer.supportsAccount(account)).map((account) => account.id));
    const catalogEntry = catalog.requestEntry(model);

    const skipReason = (account: Account, at: number): string | null => {
      if (!account.enabled) return '已停用';
      if (!account.signedIn) return '未登录';
      if (account.loginRequired) return '需重新登录';
      if (this.signer.isEditing(account.id)) return '正在更新登录';
      if (unsupported.has(account.id) || !this.signer.supportsAccount(account)) return '没有可用的登录 Cookie';
      if (account.verification !== null) return '需要验证';
      const cooldown = accountCooldown(account, model, at);
      if (cooldown) return `${model} 冷却至 ${formatCooldownTime(cooldown.until, at)}`;
      if (!entryAcceptsRequest(catalogEntry, account, catalog.usesDefaults)) return `不支持 ${model}`;
      return null;
    };

    for (const account of snapshotAccounts) {
      if (!account.enabled || (!account.signedIn && !account.loginRequired)) continue;
      const reason = skipReason(account, now);
      if (reason) trace.skipped(account.label, reason);
    }

    const candidates = this.state.candidates(catalog, model, now, (id) => unsupported.has(id) || this.signer.isEditing(id));
    const eligible = (account: Account): boolean => {
      const current = this.currentAccount(account);
      return current !== null && accountAvailable(current) && accountCooldown(current, model) === null && entryAcceptsRequest(catalogEntry, current, catalog.usesDefaults);
    };
    if (candidates.length === 0) throw this.unavailable(catalog, catalogEntry, model);

    const digest = contentDigest(wire);
    const sample = promptSample(wire);
    let last: GatewayFailure | null = null;
    let retries = settings.autoRetry ? settings.retryCount : 0;

    for (const candidate of candidates) {
      if (!eligible(candidate)) {
        const latest = this.state.account(candidate.id) ?? candidate;
        trace.skipped(candidate.label, skipReason(latest, Date.now()) ?? '账号状态已变更');
        continue;
      }
      const account: Account = candidate;
      trace.select(account, settings.routing);
      const continuation = OutputContinuation.create(spec.model, wire);
      let responseId: string | null = null;
      let cachedProof: string | null = null;
      let refreshed = false;
      let reload = false;
      let attempt = 0;

      for (;;) {
        this.ensureEnabled();
        const continuingAtStart = continuation !== null && continuation.number > 1;
        if (!eligible(account)) {
          if (continuingAtStart) throw new GatewayFailure(503, '账号状态已变更，本次调用已停止。');
          const latest = this.state.account(account.id) ?? account;
          trace.skipped(account.label, skipReason(latest, Date.now()) ?? '账号状态已变更');
          break;
        }

        let roundProduced = false;
        attempt++;
        try {
          let proof: string;
          if (continuingAtStart && cachedProof !== null && !reload) {
            proof = cachedProof;
          } else {
            const begin = performance.now();
            const signed = await this.signer.sign(account, digest, reload, sample);
            trace.signed(Math.round(performance.now() - begin));
            await this.resolveTierIfUnknown(account, signed.session);
            cachedProof = signed.proof;
            proof = signed.proof;
          }

          let earlyUsage: Usage | null = null;
          for (;;) {
            this.ensureEnabled();
            if (!eligible(account)) throw new AccountUnavailable();
            const request = continuation ? continuation.request(wire) : [...wire];
            setSlot(request, WIRE_SLOT.PROOF, proof);
            if (continuation && continuation.number > 1) trace.continued(continuation.number, continuation.roundLimit);
            const raw = capture ? new CaptureBuffer() : null;
            const round: OutputRound = new OutputRound(continuation, responseId);
            try {
              const material = await this.signer.material(account);
              const body = JSON.stringify(request);
              this.logs.log(
                'Upstream',
                `发起第 ${attempt} 次上游请求 account=[${account.label}] model=${model} proofLen=${proof.length} sampleLen=${sample.length}`,
                LogLevel.DEBUG,
              );
              await this.exchange(account, material, 'GenerateContent', body, { timeoutMs: GENERATION_TIMEOUT_MS, isGeneration: true, canUse: () => eligible(account), signal }, async (response, controller) => {
                if (!response.ok) {
                  const error = await readBoundedText(response, 1024 * 1024);
                  raw?.append(error);
                  await this.requireSuccess(response.status, error, controller);
                }
                if ((continuation?.number ?? 1) === 1) {
                  const liveAccount = this.state.account(account.id) ?? account;
                  trace.recordUpstreamCallAccepted(account.id, model, liveAccount.label, liveAccount.tier);
                }
                await this.acceptCookies(account, 'GenerateContent', response.headers.getSetCookie());
                const tier = tierFromHeader(response.headers.get('x-google-ai-studio-user-tier'));
                if (tier !== 'UNKNOWN') {
                  await this.state.updateAccount(account.id, account.revision, false, (current) =>
                    current.enabled && !this.signer.isEditing(account.id) ? { ...current, tier: mergingHeaderTier(current.tier, tier) } : current,
                  );
                }
                const stream = response.body;
                if (!stream) throw new GatewayFailure(502, '上游响应为空。');
                await new WireDecoder().consume(
                  raw ? raw.wrap(streamChunks(stream)) : streamChunks(stream),
                  async (original) => {
                    this.ensureCallActive(controller, account);
                    const chunk = round.process(original);
                    const hasGrounding = chunk.grounding !== null && items(chunk.grounding).some((entry) => items(entry).some((field) => present(field) !== undefined));
                    if (!roundProduced && !chunkHasOutput(chunk) && !hasGrounding) {
                      if (chunk.usage) earlyUsage = earlyUsage ? mergeUsage(earlyUsage, chunk.usage) : chunk.usage;
                      return;
                    }
                    const outgoing = chunk.usage ? chunk : { ...chunk, usage: earlyUsage };
                    earlyUsage = null;
                    if (chunkHasOutput(outgoing) || hasGrounding) roundProduced = true;
                    trace.observe(outgoing);
                    capture?.upstreamChunk(chunkGemini(outgoing));
                    await emit(outgoing);
                  },
                  signal,
                );
              });
            } finally {
              if (raw && capture) capture.round(continuation?.number ?? 1, request, raw);
            }
            responseId = round.responseId;
            const next = round.next();
            if (next === null) {
              const tail = round.lengthFinish();
              if (tail) {
                roundProduced = true;
                const terminal = tail.usage ? tail : { ...tail, usage: earlyUsage };
                trace.observe(terminal);
                await emit(terminal);
              }
              break;
            }
            continuation!.advance(next, round.cumulativeUsage);
            roundProduced = false;
            refreshed = false;
            reload = false;
            earlyUsage = null;
          }

          this.ensureEnabled();
          if (this.currentAccount(account) === null) throw new AccountUnavailable();
          await this.state.updateAccount(account.id, account.revision, false, (current) =>
            current.enabled && !this.signer.isEditing(account.id) ? { ...current, successes: saturatingAdd(current.successes, 1) } : current,
          );
          return;
        } catch (error) {
          if (isAbortError(error) && (signal?.aborted === true || !this.enabled)) throw error;
          if (error instanceof ClientDisconnected || error instanceof RegionPaused) throw error;
          this.ensureEnabled();
          const continuingOutput = continuation !== null && continuation.number > 1;
          if (error instanceof AccountUnavailable || this.currentAccount(account) === null) {
            if (roundProduced || continuingOutput) throw new GatewayFailure(503, '账号状态已变更，本次调用已停止。');
            const latest = this.state.account(account.id) ?? account;
            trace.skipped(account.label, skipReason(latest, Date.now()) ?? '账号状态已变更');
            break;
          }
          const failure = error instanceof GatewayFailure ? error : classifyUpstreamTransportFailure(error, roundProduced);
          trace.attemptFailed(account.label, failure.message.trim().length > 0 ? failure.message : `HTTP ${failure.status}`);
          if (failure instanceof UpstreamFailure && failure.kind === 'REGION') await this.pauseForRegion();
          last = failure;
          this.logs.log('Upstream', `[${account.label}] HTTP ${failure.status} ${failure.message}`, LogLevel.WARN);

          const isTransient404 = failure instanceof UpstreamFailure && failure.status === 404 && failure.kind === 'HIGH_DEMAND';
          if (failure instanceof UpstreamFailure && failure.kind === 'INVALID_REQUEST') {
            throw new GatewayFailure(400, failure.message, 'INVALID_ARGUMENT');
          }
          if (failure.status === 400 || (failure.status === 404 && !isTransient404)) throw failure;

          const authenticationFailure =
            failure instanceof AuthRequiredFailure ||
            (failure instanceof UpstreamFailure && failure.kind === 'AUTH') ||
            (failure.status === 401 && !(failure instanceof UpstreamFailure));
          if (!roundProduced && !refreshed && authenticationFailure) {
            refreshed = true;
            reload = true;
            trace.retry(`${account.label} · 刷新登录后重试`);
            continue;
          }
          if (!roundProduced && retries > 0 && failure instanceof UpstreamFailure && (failure.kind === 'TEMPORARY_LIMIT' || failure.kind === 'HIGH_DEMAND')) {
            await delay(settings.retryIntervalMs, signal);
            if (!eligible(account)) {
              if (continuingOutput) throw failure;
              const latest = this.state.account(account.id) ?? account;
              trace.skipped(account.label, skipReason(latest, Date.now()) ?? '账号状态已变更');
              break;
            }
            retries--;
            reload = false;
            trace.retry(`${account.label} · 等待 ${settings.retryIntervalMs} ms 后重试（HTTP ${failure.status}）`);
            continue;
          }

          if (failure instanceof UpstreamFailure && failure.kind === 'DAILY_LIMIT') {
            const liveAccount = this.state.account(account.id) ?? account;
            trace.recordDailyQuotaHit({
              accountId: account.id,
              upstreamModel: model,
              hitRequests: failure.hitsDailyRequestLimit(model),
              hitTokens: failure.hitsDailyTokenLimit(model),
              accountLabel: liveAccount.label,
              tier: liveAccount.tier,
            });
          }

          const newCooldown = failure instanceof UpstreamFailure ? failure.cooldown(model) : null;
          const newVerification =
            failure instanceof VerificationRequiredFailure
              ? failure.message
              : failure instanceof UpstreamFailure && failure.kind === 'VERIFICATION'
                ? failure.message
                : null;
          const marksLoginRequired =
            (failure instanceof AuthRequiredFailure ||
              (failure instanceof UpstreamFailure && failure.status === 401 && failure.kind === 'AUTH') ||
              (failure.status === 401 && !(failure instanceof UpstreamFailure))) &&
            refreshed;
          const durableStateChanged = marksLoginRequired || newVerification !== null || newCooldown !== null;
          let appliedCooldownUntil: number | null = null;
          await this.state.updateAccount(account.id, account.revision, durableStateChanged, (current) => {
            if (!current.enabled || this.signer.isEditing(account.id)) return current;
            let result: Account = { ...current, failures: saturatingAdd(current.failures, 1) };
            if (marksLoginRequired) result = { ...result, loginRequired: true };
            if (newVerification !== null) result = { ...result, verification: newVerification };
            if (newCooldown !== null) {
              const existing = result.cooldowns[model];
              if (!existing || existing.until < newCooldown.until) {
                result = { ...result, cooldowns: { ...result.cooldowns, [model]: newCooldown } };
                appliedCooldownUntil = newCooldown.until;
              } else {
                appliedCooldownUntil = existing.until;
              }
            }
            return result;
          });
          if (appliedCooldownUntil !== null) trace.cooledDown(account.label, model, formatCooldownTime(appliedCooldownUntil));
          if (roundProduced || continuingOutput) throw failure;
          break;
        }
      }
    }

    this.ensureEnabled();
    throw last ?? this.unavailable(catalog, catalogEntry, model);
  }

  private async fetchAccountTier(account: Account, session: SessionMaterial, allowDisabled: boolean = false, requireEnabled: boolean = true): Promise<AccountTier> {
    try {
      const result = await this.control(account, session, 'GetAiStudioBenefitTier', allowDisabled, requireEnabled);
      const tier = parseBenefitTier(result);
      if (tier === 'UNKNOWN') {
        this.logs.log('Session', `[${account.id.slice(0, 6)}] GetAiStudioBenefitTier 返回了无法识别的账号等级，沿用已有等级`, LogLevel.WARN);
      }
      return tier;
    } catch (error) {
      if (error instanceof UpstreamFailure) {
        if (error.kind === 'VERIFICATION') throw error;
        this.logs.log('Session', `[${account.id.slice(0, 6)}] GetAiStudioBenefitTier 返回 HTTP ${error.status}，沿用已有等级`, LogLevel.WARN);
        return 'UNKNOWN';
      }
      if (isAbortError(error) || error instanceof RegionPaused) throw error;
      return 'UNKNOWN';
    }
  }

  private async resolveTierIfUnknown(account: Account, session: SessionMaterial): Promise<void> {
    const current = this.state.account(account.id) ?? account;
    if (current.tier !== 'UNKNOWN' || !current.signedIn) return;
    const tier = await this.fetchAccountTier(account, session, false, false);
    if (tier === 'UNKNOWN') return;
    await this.state.updateAccount(account.id, account.revision, true, (latest) =>
      latest.enabled && latest.signedIn && !this.signer.isEditing(account.id) ? { ...latest, tier } : latest,
    );
  }

  private async control(account: Account, session: SessionMaterial, method: string, allowDisabled: boolean = false, requireEnabled: boolean = true): Promise<string> {
    const startedAt = Date.now();
    const result = await this.exchange(account, session, method, '[]', { timeoutMs: METADATA_TIMEOUT_MS, isGeneration: false, allowDisabled, requireEnabled }, async (response) => ({
      status: response.status,
      body: await readBoundedText(response, 8 * 1024 * 1024),
      setCookie: response.headers.getSetCookie(),
    }));
    if (this.state.snapshot.config.saveCaptures) {
      await this.captures.save({
        summary: {
          id: randomUUID(),
          invocationId: null,
          createdAt: new Date().toISOString(),
          category: 'CONTROL',
          method: 'POST',
          clientPath: `/${method}`,
          protocolKind: API_PROTOCOL_LABEL.DEBUG,
          model: method,
          accountLabel: account.label,
          stream: false,
          httpStatus: result.status,
          durationMs: Date.now() - startedAt,
          byteSize: 0,
          errorMessage: null,
        },
        clientRequestHeaders: '',
        clientRequestBody: '[]',
        upstreamWireBody: '[]',
        upstreamRawResponse: result.body,
        upstreamRounds: [],
        upstreamChunks: [],
        upstreamMergedResponse: '',
        clientRawResponse: '',
        clientChunks: [],
        clientMergedResponse: '',
      });
    }
    await this.requireSuccess(result.status, result.body, null);
    await this.acceptCookies(account, method, result.setCookie, allowDisabled);
    return result.body;
  }

  private async exchange<T>(
    account: Account,
    session: SessionMaterial,
    endpoint: string,
    body: string,
    options: ExchangeOptions,
    process: (response: Response, controller: AbortController) => Promise<T>,
  ): Promise<T> {
    const requireEnabled = options.requireEnabled ?? true;
    const allowDisabled = options.allowDisabled ?? false;
    this.ensureEnabled(requireEnabled);
    const latestAccount = this.currentAccount(account, allowDisabled);
    if (!latestAccount) throw new AccountUnavailable();
    if (options.canUse && !options.canUse()) throw new AccountUnavailable();

    const controller = new AbortController();
    const activeCall: ActiveCall = { accountId: account.id, accountCancelled: false };
    this.active.set(controller, activeCall);
    const timeout = setTimeout(() => controller.abort(new DOMException('Upstream timeout', 'TimeoutError')), options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    try {
      const headers = session.headers(Date.now(), latestAccount.tier, options.isGeneration);
      const response = await this.fetchImpl(`${Playground.RPC}/${endpoint}`, {
        method: 'POST',
        headers: Object.fromEntries(headers),
        body,
        signal,
        redirect: 'manual',
      });
      this.ensureCallActive(controller, account, allowDisabled, requireEnabled);
      const result = await process(response, controller);
      this.ensureCallActive(controller, account, allowDisabled, requireEnabled);
      return result;
    } catch (error) {
      if (activeCall.accountCancelled) throw new AccountUnavailable();
      throw error;
    } finally {
      clearTimeout(timeout);
      this.active.delete(controller);
    }
  }

  private ensureEnabled(requireEnabled: boolean = true): void {
    if (!requireEnabled) return;
    if (!this.enabled) throw new GatewayFailure(503, '本地服务已停止。');
    const pause = this.state.snapshot.regionPause;
    if (pause !== null) throw new RegionPaused(pause);
  }

  private ensureCallActive(controller: AbortController, account: Account, allowDisabled: boolean = false, requireEnabled: boolean = true): void {
    this.ensureEnabled(requireEnabled);
    if (this.active.get(controller)?.accountCancelled === true || this.currentAccount(account, allowDisabled) === null) throw new AccountUnavailable();
  }

  private currentAccount(account: Account, allowDisabled: boolean = false): Account | null {
    const current = this.state.account(account.id);
    if (!current) return null;
    if (current.revision !== account.revision || !(allowDisabled || current.enabled) || !current.signedIn) return null;
    if (!this.signer.supportsAccount(current) || this.signer.isEditing(account.id)) return null;
    return current;
  }

  private async requireSuccess(status: number, body: string, excluding: AbortController | null): Promise<void> {
    if (status >= 200 && status <= 299) return;
    const failure = new UpstreamFailure(status, body);
    if (failure.kind === 'REGION') await this.pauseForRegion(excluding);
    throw failure;
  }

  private async pauseForRegion(excluding: AbortController | null = null): Promise<never> {
    const message = Playground.REGION_PAUSE_NOTICE;
    await this.state.update(true, (current) => (current.regionPause === null ? { ...current, regionPause: message } : current));
    for (const controller of [...this.active.keys()]) {
      if (controller === excluding) continue;
      try {
        controller.abort();
      } catch {
        // 忽略已中止的控制器。
      }
    }
    await this.onRegionPaused?.(message);
    this.logs.log('Upstream', message, LogLevel.ERROR);
    throw new RegionPaused(message);
  }

  private async acceptCookies(account: Account, endpoint: string, headers: string[], allowDisabled: boolean = false): Promise<void> {
    if (headers.length === 0 || !this.currentAccount(account, allowDisabled)) return;
    await this.signer.acceptCookies(account, `${Playground.RPC}/${endpoint}`, headers, allowDisabled);
  }

  private unavailable(catalog: Catalog, entry: CatalogEntry | null, model: string): GatewayFailure {
    const configured = this.state.snapshot.accounts.filter((account) => account.enabled && account.signedIn);
    const accounts = configured.filter((account) => this.signer.supportsAccount(account));
    if (accounts.length === 0 && configured.length > 0) {
      return new GatewayFailure(503, '无法读取已保存账号的登录状态，请重新导入 Cookie。');
    }
    const relevant = accounts.filter((account) => entryAcceptsRequest(entry, account, catalog.usesDefaults));
    const usable = relevant.filter((account) => !this.signer.isEditing(account.id));
    const retryAt = usable
      .filter(accountAvailable)
      .map((account) => accountCooldown(account, model)?.until)
      .filter((until): until is number => until !== undefined)
      .reduce<number | null>((best, until) => (best === null || until < best ? until : best), null);
    if (retryAt !== null) return accountCooldownFailure(Math.ceil((retryAt - Date.now()) / 1000));

    const required = relevant.length === 0 && accounts.length > 0 ? (entry?.model.minimumTier ?? null) : null;
    if (required === 'UNKNOWN') return new GatewayFailure(403, '暂时无法识别此模型的账号等级要求。');
    if (required !== null) {
      if (entry && effectiveRequiresPaidPlan(entry.model)) {
        return new GatewayFailure(403, `此模型需要付费 ${ACCOUNT_TIER_LABEL[required]} 账号（试用订阅不可用）。`);
      }
      return new GatewayFailure(403, `此模型需要 ${ACCOUNT_TIER_LABEL[required]} 账号。`);
    }
    const verification = usable.find((account) => account.verification !== null)?.verification;
    if (verification != null) return new GatewayFailure(403, verification);
    if (usable.some((account) => account.loginRequired)) return new GatewayFailure(503, '账号登录已失效，请重新登录 Google 账号。');
    if (accounts.length > 0) return new GatewayFailure(503, '此模型暂无可用账号。');
    return new GatewayFailure(503, '暂无可用账号，请先添加并登录 Google 账号。');
  }
}
