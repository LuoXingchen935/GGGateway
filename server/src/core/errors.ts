import { at, get, integer, items, long, objectOf, parseJson, text, value, type Json, type JsonValue } from './json.js';
import { canonicalUpstreamModel } from './modelNames.js';
import { ApiProtocol, type ApiProtocol as Protocol } from './types.js';

export class GatewayFailure extends Error {
  readonly status: number;
  readonly rpcStatus: string | null;
  readonly retryAfter: number | null;

  constructor(status: number, message: string, rpcStatus: string | null = null, retryAfter: number | null = null) {
    super(message);
    this.name = 'GatewayFailure';
    this.status = status;
    this.rpcStatus = rpcStatus;
    this.retryAfter = retryAfter;
  }
}

export class RegionPaused extends GatewayFailure {
  constructor(message: string) {
    super(403, message, 'PERMISSION_DENIED');
    this.name = 'RegionPaused';
  }
}

export class VerificationRequiredFailure extends GatewayFailure {
  constructor(message: string) {
    super(403, message, 'PERMISSION_DENIED');
    this.name = 'VerificationRequiredFailure';
  }
}

export class AuthRequiredFailure extends GatewayFailure {
  constructor(message: string) {
    super(401, message, 'UNAUTHENTICATED');
    this.name = 'AuthRequiredFailure';
  }
}

/** 客户端主动断开连接。 */
export class ClientDisconnected extends Error {
  constructor(cause?: unknown) {
    super('Client disconnected', cause === undefined ? undefined : { cause });
    this.name = 'ClientDisconnected';
  }
}

export function accountCooldownFailure(retryAfterSeconds: number): GatewayFailure {
  const seconds = Math.max(Math.trunc(retryAfterSeconds), 1);
  let duration: string;
  if (seconds < 60) {
    duration = `${seconds} 秒`;
  } else if (seconds < 3_600) {
    const rest = seconds % 60;
    duration = `${Math.floor(seconds / 60)} 分钟` + (rest === 0 ? '' : ` ${rest} 秒`);
  } else {
    // 仅向上取整显示的分钟数；Retry-After 仍以秒为单位。
    const minutes = Math.floor((seconds - 1) / 60) + 1;
    const rest = minutes % 60;
    duration = `${Math.floor(minutes / 60)} 小时` + (rest === 0 ? '' : ` ${rest} 分钟`);
  }
  return new GatewayFailure(429, `所有可用账号都在冷却中，请在 ${duration}后重试，或在「账号」页清除冷却。`, null, seconds);
}

export type UpstreamFailureKind =
  | 'AUTH'
  | 'VERIFICATION'
  | 'REGION'
  | 'HIGH_DEMAND'
  | 'TEMPORARY_LIMIT'
  | 'DAILY_LIMIT'
  | 'INVALID_REQUEST'
  | 'OTHER';

interface Quota {
  model: string | null;
  until: number;
  reason: string;
}

interface ParsedBody {
  error: Json;
  rpc: Json;
}

function parseBody(raw: string): ParsedBody {
  let body = raw.trim();
  if (body.startsWith(")]}'")) body = body.slice(4);
  body = body.trimStart();
  if (body.startsWith('[,')) body = '[null,' + body.slice(2);
  let json: Json;
  try {
    json = parseJson(body);
  } catch {
    json = undefined;
  }
  const isRpc = (candidate: Json): boolean => integer(at(candidate, 0)) !== null && text(at(candidate, 1)) !== null;
  let rpc: Json = json !== undefined && isRpc(json) ? json : items(json).find(isRpc);
  return { error: get(json, 'error'), rpc };
}

const RPC_NAMES: Record<number, string> = {
  1: 'CANCELLED',
  2: 'UNKNOWN',
  3: 'INVALID_ARGUMENT',
  4: 'DEADLINE_EXCEEDED',
  5: 'NOT_FOUND',
  6: 'ALREADY_EXISTS',
  7: 'PERMISSION_DENIED',
  8: 'RESOURCE_EXHAUSTED',
  9: 'FAILED_PRECONDITION',
  10: 'ABORTED',
  11: 'OUT_OF_RANGE',
  12: 'UNIMPLEMENTED',
  13: 'INTERNAL',
  14: 'UNAVAILABLE',
  15: 'DATA_LOSS',
  16: 'UNAUTHENTICATED',
};

export function httpStatusForRpcCode(code: number): number {
  switch (code) {
    case 1:
      return 503; // CANCELLED（上游取消，区别于本地客户端 499）
    case 2:
      return 500; // UNKNOWN
    case 3:
      return 400; // INVALID_ARGUMENT
    case 4:
      return 504; // DEADLINE_EXCEEDED
    case 5:
      return 404; // NOT_FOUND
    case 6:
      return 409; // ALREADY_EXISTS
    case 7:
      return 403; // PERMISSION_DENIED
    case 8:
      return 429; // RESOURCE_EXHAUSTED
    case 9:
      return 400; // FAILED_PRECONDITION
    case 10:
      return 409; // ABORTED
    case 11:
      return 400; // OUT_OF_RANGE
    case 12:
      return 501; // UNIMPLEMENTED
    case 13:
      return 500; // INTERNAL
    case 14:
      return 503; // UNAVAILABLE
    case 15:
      return 500; // DATA_LOSS
    case 16:
      return 401; // UNAUTHENTICATED
    default:
      return 502;
  }
}

const GEMINI_DETAIL_TYPE = 'type.googleapis.com/google.internal.alkali.applications.makersuite.v1.GeminiApiErrorDetails';

function violationTitle(violation: Json): string | null {
  const quotaId = (text(at(violation, 4)) ?? '').trim();
  if (quotaId.length > 0) {
    if (quotaId === 'GenerateRequestsPerProjectPerUserPerModelPerDay') return '日请求额度已用尽';
    if (quotaId === 'GenerateContentTokensPerProjectPerUserPerModelPerDay') return '日 token 额度已用尽';
    const lowerId = quotaId.toLowerCase();
    if (!lowerId.includes('perday')) return null;
    if (lowerId.includes('token')) return '日 token 额度已用尽';
    if (lowerId.includes('request')) return '日请求额度已用尽';
    return null;
  }
  const desc = (text(at(violation, 1)) ?? '').toLowerCase();
  if (!desc.includes('per day') || desc.includes('per minute')) return null;
  const metric = (text(at(violation, 3)) ?? '').toLowerCase();
  if (metric.includes('generate_content_tokens_per_model_per_user')) return '日 token 额度已用尽';
  if (metric.includes('generate_requests_per_model_per_user')) return '日请求额度已用尽';
  return null;
}

export class UpstreamFailure extends GatewayFailure {
  readonly kind: UpstreamFailureKind;
  private readonly quotas: Quota[];

  constructor(status: number, body: string) {
    const parsed = parseBody(body);
    const rawMessage = text(get(parsed.error, 'message')) ?? text(at(parsed.rpc, 1));
    const message = rawMessage && rawMessage.trim().length > 0 ? rawMessage : body.trim() || `Upstream HTTP ${status}`;
    const rpcStatus = text(get(parsed.error, 'status')) ?? (() => {
      const code = integer(at(parsed.rpc, 0));
      return code === null ? null : (RPC_NAMES[code] ?? null);
    })();
    super(status, message, rpcStatus);
    this.name = 'UpstreamFailure';

    const rpcDetails = items(at(parsed.rpc, 2));
    const details = rpcDetails.length > 0 ? rpcDetails : items(get(parsed.error, 'details'));
    const normalized = this.message.trim().replace(/\s+/g, ' ').toLowerCase();
    const sentence = normalized.replace(/\.+$/, '');
    this.quotas = status === 429 ? parseQuotas(details) : [];

    if ((status === 400 || status === 403) && (sentence === 'region not supported' || sentence === 'user location is not supported for the api use')) {
      this.kind = 'REGION';
    } else if (status === 403 && normalized.startsWith('your account must be verified before it can continue using the gemini api')) {
      this.kind = 'VERIFICATION';
    } else if (status === 401 && normalized.includes('unauthorized_client')) {
      this.kind = 'INVALID_REQUEST';
    } else if (status === 401 || (status === 403 && sentence === 'the caller does not have permission')) {
      this.kind = 'AUTH';
    } else if (
      (status === 503 && normalized.startsWith('this model is currently experiencing high demand')) ||
      (status === 404 && normalized.startsWith('ambiguous request for service'))
    ) {
      this.kind = 'HIGH_DEMAND';
    } else if (this.quotas.length > 0) {
      this.kind = 'DAILY_LIMIT';
    } else if (
      status === 429 &&
      (['per minute', 'reached your usage limit for this model', 'resets in '].some((needle) => normalized.includes(needle)) ||
        hasRateLimitDetail(details))
    ) {
      this.kind = 'TEMPORARY_LIMIT';
    } else {
      this.kind = 'OTHER';
    }
  }

  private matchingQuotas(model: string): Quota[] {
    const canonical = canonicalUpstreamModel(model);
    return this.quotas.filter((quota) => quota.model !== null && quota.model.trim().length > 0 && canonicalUpstreamModel(quota.model) === canonical);
  }

  hitsDailyRequestLimit(model: string): boolean {
    return this.matchingQuotas(model).some((quota) => quota.reason.includes('日请求'));
  }

  hitsDailyTokenLimit(model: string): boolean {
    return this.matchingQuotas(model).some((quota) => quota.reason.toLowerCase().includes('日 token'));
  }

  cooldown(model: string, now: number = Date.now()): { until: number; reason: string } | null {
    if (this.status === 429 && this.kind !== 'TEMPORARY_LIMIT') {
      const matching = this.matchingQuotas(model);
      if (matching.length > 0) {
        const combinedReason = [...new Set(matching.map((quota) => quota.reason))].join(' · ');
        const validResets = matching.filter((quota) => quota.until >= now + 1 && quota.until <= now + 172_800_000);
        const until = validResets.length > 0 ? Math.max(...validResets.map((quota) => quota.until)) : now + 60_000;
        return { until, reason: combinedReason };
      }
      return { until: now + 60_000, reason: '配额或速率受限 (HTTP 429)' };
    }
    if (this.status >= 500 && this.status <= 599 && this.kind !== 'HIGH_DEMAND') {
      return { until: now + 15_000, reason: `上游服务异常 (HTTP ${this.status})` };
    }
    return null;
  }

  static fromRpcStatus(code: number, rawStatusJson: string): UpstreamFailure {
    return new UpstreamFailure(httpStatusForRpcCode(code), rawStatusJson);
  }
}

function hasRateLimitDetail(details: JsonValue[]): boolean {
  for (const detail of details) {
    if (text(at(at(detail, 1), 0)) === 'RATE_LIMIT_EXCEEDED' || text(get(detail, 'reason')) === 'RATE_LIMIT_EXCEEDED') return true;
    if (text(at(detail, 0)) === GEMINI_DETAIL_TYPE) {
      const slots = items(at(detail, 1));
      for (const idx of [28, 29]) {
        const arr = items(at(slots[idx], 0));
        if (
          arr.some(
            (entry) =>
              text(at(entry, 4))?.toLowerCase().includes('perminute') === true ||
              text(at(entry, 1))?.toLowerCase().includes('per minute') === true,
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function parseQuotas(details: JsonValue[]): Quota[] {
  const holder = details.find((detail) => text(at(detail, 0)) === GEMINI_DETAIL_TYPE);
  const slots = items(at(holder, 1));
  if (slots.length === 0) return [];

  // Protobuf 字段 29 位于 [28]（0 基 JSPB）或 [29]（带 message_id 槽位的 1 基 JSPB）。
  const candidates = [28, 29, ...slots.map((_, index) => index).filter((index) => index !== 28 && index !== 29)];
  const violationSlot = candidates.find((idx) => items(at(slots[idx], 0)).some((violation) => violationTitle(violation) !== null));
  if (violationSlot === undefined) return [];

  const resetSlot = violationSlot + 4;
  let rawSeconds = long(at(slots[resetSlot], 0));
  if (rawSeconds === null) {
    for (let idx = violationSlot + 1; idx < slots.length; idx++) {
      const candidate = long(at(slots[idx], 0));
      if (candidate !== null && candidate > 1_700_000_000) {
        rawSeconds = candidate;
        break;
      }
    }
  }
  const seconds = rawSeconds !== null && rawSeconds >= 0 && rawSeconds <= Number.MAX_SAFE_INTEGER / 1000 ? rawSeconds : 0;

  const violations = items(at(slots[violationSlot], 0));
  const result: Quota[] = [];
  for (const violation of violations) {
    const title = violationTitle(violation);
    if (title === null) continue;
    const modelEntry = items(at(violation, 5)).find((entry) => text(at(entry, 0)) === 'model');
    const model = text(at(modelEntry, 1));
    const limit = long(at(violation, 6));
    result.push({ model, until: seconds * 1000, reason: limit === null ? title : `${title}（${limit}）` });
  }
  return result;
}

function errorChain(error: unknown): Array<Record<string, unknown>> {
  const chain: Array<Record<string, unknown>> = [];
  let current: unknown = error;
  while (current !== null && current !== undefined && chain.length < 8 && typeof current === 'object') {
    chain.push(current as Record<string, unknown>);
    current = (current as Record<string, unknown>).cause;
  }
  return chain;
}

function firstMessage(chain: Array<Record<string, unknown>>): string | null {
  for (const entry of chain) {
    const message = entry.message;
    if (typeof message === 'string' && message.trim().length > 0) return message;
  }
  return null;
}

function chainCodes(chain: Array<Record<string, unknown>>): Set<string> {
  const codes = new Set<string>();
  for (const entry of chain) {
    if (typeof entry.code === 'string') codes.add(entry.code);
    if (typeof entry.name === 'string') codes.add(entry.name);
  }
  return codes;
}

const FAKE_IP = /\b198\.1[89]\.\d{1,3}\.\d{1,3}\b/;

export function classifyUpstreamTransportFailure(error: unknown, hadOutput: boolean = false): GatewayFailure {
  const chain = errorChain(error);
  const detail = (firstMessage(chain) ?? (error instanceof Error ? error.name : String(error))).trim();
  const lower = detail.toLowerCase();
  const codes = chainCodes(chain);
  const has = (...values: string[]): boolean => values.some((value) => codes.has(value));

  const timeout =
    has('TimeoutError', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT') ||
    lower.includes('timeout') ||
    lower.includes('timed out');
  if (timeout) {
    return new GatewayFailure(504, `上游连接或等待响应超时（${detail}）`);
  }

  if (FAKE_IP.test(detail) && (has('ECONNREFUSED', 'ECONNRESET', 'ConnectTimeoutError') || lower.includes('failed to connect'))) {
    return new GatewayFailure(502, `无法连接代理 Fake-IP（${detail}），请检查代理是否运行、关闭虚拟 DNS 或将本服务加入代理分流。`);
  }

  if (has('ENOTFOUND', 'EAI_AGAIN')) {
    return new GatewayFailure(502, `无法解析上游域名，请检查网络连接或代理配置（${detail}）`);
  }

  if (
    lower.includes('software caused connection abort') ||
    lower.includes('network is unreachable') ||
    lower.includes('no route to host') ||
    has('ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN')
  ) {
    return new GatewayFailure(502, `本机网络中断，常见于代理重启或出口变更（${detail}）`);
  }

  if ([...codes].some((code) => code.startsWith('ERR_TLS') || code.startsWith('UNABLE_TO_VERIFY') || code.startsWith('CERT_'))) {
    return new GatewayFailure(502, `上游 TLS 安全连接失败，请检查代理节点或系统时间（${detail}）`);
  }

  if (
    has('ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'SocketError') ||
    lower.includes('unexpected end of stream') ||
    lower.includes('connection reset') ||
    lower.includes('broken pipe') ||
    lower.includes('terminated')
  ) {
    const message = hadOutput ? `上游或代理在生成中途意外断开连接（${detail}）` : `上游或代理连接意外中断（${detail}）`;
    return new GatewayFailure(502, message);
  }

  if (has('ECONNREFUSED')) {
    return new GatewayFailure(502, `无法连接到上游服务器，请检查代理节点是否可用（${detail}）`);
  }

  return new GatewayFailure(502, `上游连接失败：${detail}`);
}

export function clientError(protocol: Protocol, failure: GatewayFailure): JsonValue {
  const type =
    failure.status === 400 || failure.status === 404
      ? 'invalid_request_error'
      : failure.status === 401 || failure.status === 403
        ? 'authentication_error'
        : failure.status === 429
          ? 'rate_limit_error'
          : 'api_error';
  const message = failure.message ?? '';
  if (protocol === ApiProtocol.GEMINI) {
    const status =
      failure.rpcStatus ??
      (() => {
        switch (failure.status) {
          case 400:
            return 'INVALID_ARGUMENT';
          case 401:
            return 'UNAUTHENTICATED';
          case 403:
            return 'PERMISSION_DENIED';
          case 404:
            return 'NOT_FOUND';
          case 429:
            return 'RESOURCE_EXHAUSTED';
          case 500:
            return 'INTERNAL';
          case 502:
          case 503:
            return 'UNAVAILABLE';
          case 504:
            return 'DEADLINE_EXCEEDED';
          default:
            return 'UNKNOWN';
        }
      })();
    return objectOf([
      ['error', objectOf([['code', value(failure.status)], ['message', value(message)], ['status', value(status)]])],
    ]);
  }
  const code = protocol === ApiProtocol.OPENAI && failure.status === 404 ? value('model_not_found') : null;
  return objectOf([
    ['error', objectOf([['message', value(message)], ['type', value(type)], ['param', null], ['code', code ?? null]])],
  ]);
}
