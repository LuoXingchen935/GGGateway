import { randomUUID } from 'node:crypto';
import { saturatingAdd } from '../core/json.js';
import { canonicalUpstreamModel } from '../core/modelNames.js';
import { AccountTier, type AccountTier as Tier, type ApiProtocol } from '../core/types.js';

export const TRUNCATION = '\n\n[内容过长，已截断]';
export const CAPTURE_FIELD_LIMIT = 512 * 1024;
export const CAPTURE_CHUNK_LIMIT = 64 * 1024;
export const CAPTURE_CHUNK_COUNT = 500;
export const DELIVERY_ONE_LABEL = '非流式';

export type InvocationStatus = 'ACTIVE' | 'SUCCESS' | 'ERROR' | 'CANCELLED';
export const InvocationStatus = { ACTIVE: 'ACTIVE', SUCCESS: 'SUCCESS', ERROR: 'ERROR', CANCELLED: 'CANCELLED' } as const;
export const INVOCATION_STATUS_LABEL: Record<InvocationStatus, string> = { ACTIVE: '进行中', SUCCESS: '成功', ERROR: '失败', CANCELLED: '已取消' };

export function parseInvocationStatus(raw: unknown): InvocationStatus {
  return raw === 'ACTIVE' || raw === 'SUCCESS' || raw === 'CANCELLED' ? raw : 'ERROR';
}

export interface InvocationEvent {
  offsetMs: number;
  title: string;
  detail: string;
}

export interface QuotaAttempt {
  accountId: string;
  upstreamModel: string;
  accountLabel: string;
  tier: Tier;
  startedAt: number | null;
  countedCall: boolean;
  tokens: number;
  hitRequestLimit: boolean;
  hitTokenLimit: boolean;
}

export interface InvocationRecord {
  id: string;
  startedAt: number;
  method: string;
  path: string;
  protocol: ApiProtocol;
  model: string;
  upstreamModel: string;
  delivery: string;
  status: InvocationStatus;
  accountId: string | null;
  accountLabel: string;
  tier: Tier;
  httpStatus: number | null;
  error: string | null;
  retryCount: number;
  switchCount: number;
  continued: number;
  durationMs: number | null;
  ttftMs: number | null;
  signingMs: number | null;
  generationStartMs: number | null;
  generationStartTokens: number | null;
  generationEndMs: number | null;
  inputTokens: number | null;
  toolInputTokens: number;
  cacheTokens: number;
  outputTokens: number | null;
  thinkingTokens: number;
  totalTokens: number | null;
  finishReason: string | null;
  tools: string[];
  toolCallCount: number | null;
  groundingSources: number;
  blocked: boolean;
  imageInput: boolean;
  captureId: string | null;
  thinking: string | null;
  quotaAttempts: QuotaAttempt[] | null;
  events: InvocationEvent[];
  clientFinishReason: string | null;
  errorStatus: string | null;
}

export function newInvocationRecord(partial: Partial<InvocationRecord> = {}): InvocationRecord {
  return {
    id: randomUUID(),
    startedAt: Date.now(),
    method: 'POST',
    path: '',
    protocol: 'DEBUG',
    model: '',
    upstreamModel: '',
    delivery: DELIVERY_ONE_LABEL,
    status: 'ERROR',
    accountId: null,
    accountLabel: '',
    tier: AccountTier.UNKNOWN,
    httpStatus: null,
    error: null,
    retryCount: 0,
    switchCount: 0,
    continued: 0,
    durationMs: null,
    ttftMs: null,
    signingMs: null,
    generationStartMs: null,
    generationStartTokens: null,
    generationEndMs: null,
    inputTokens: null,
    toolInputTokens: 0,
    cacheTokens: 0,
    outputTokens: null,
    thinkingTokens: 0,
    totalTokens: null,
    finishReason: null,
    tools: [],
    toolCallCount: null,
    groundingSources: 0,
    blocked: false,
    imageInput: false,
    captureId: null,
    thinking: null,
    quotaAttempts: null,
    events: [],
    clientFinishReason: null,
    errorStatus: null,
    ...partial,
  };
}

export function inputTotal(record: InvocationRecord): number | null {
  return record.inputTokens === null ? null : saturatingAdd(record.inputTokens, record.toolInputTokens);
}

export function outputTotal(record: InvocationRecord): number | null {
  return record.outputTokens === null ? null : saturatingAdd(record.outputTokens, record.thinkingTokens);
}

export function effectiveQuotaTokens(record: InvocationRecord): number {
  const split = saturatingAdd(inputTotal(record) ?? 0, outputTotal(record) ?? 0);
  return Math.max(split, Math.max(record.totalTokens ?? 0, 0));
}

export function latestActivityAt(record: InvocationRecord): number {
  let latest = record.startedAt;
  for (const attempt of record.quotaAttempts ?? []) latest = Math.max(latest, attempt.startedAt ?? record.startedAt);
  return latest;
}

export function isStreamRecord(record: InvocationRecord): boolean {
  return record.delivery !== DELIVERY_ONE_LABEL;
}

export function matchesScope(
  record: InvocationRecord,
  since: number = Number.MIN_SAFE_INTEGER,
  untilExclusive: number = Number.MAX_SAFE_INTEGER,
  targetAccountId: string | null = null,
  targetCanonicalModel: string | null = null,
): boolean {
  const modelMatches = (raw: string): boolean => {
    if (targetCanonicalModel === null) return true;
    return raw === targetCanonicalModel || canonicalUpstreamModel(raw) === targetCanonicalModel;
  };
  const rawModel = record.upstreamModel.trim().length > 0 ? record.upstreamModel : record.model;
  const attempts = record.quotaAttempts;
  if (attempts && attempts.length > 0) {
    const direct = attempts.some((attempt) => {
      const timestamp = attempt.startedAt ?? record.startedAt;
      return (
        timestamp >= since &&
        timestamp < untilExclusive &&
        (targetAccountId === null || attempt.accountId === targetAccountId) &&
        modelMatches(attempt.upstreamModel.trim().length > 0 ? attempt.upstreamModel : rawModel)
      );
    });
    if (direct) return true;
    const finalAccount = record.accountId !== null && record.accountId.trim().length > 0 ? record.accountId : null;
    if (finalAccount !== null && !attempts.some((attempt) => attempt.accountId === finalAccount)) {
      const tail = latestActivityAt(record);
      return tail >= since && tail < untilExclusive && (targetAccountId === null || finalAccount === targetAccountId) && modelMatches(rawModel);
    }
    return false;
  }
  return (
    record.startedAt >= since &&
    record.startedAt < untilExclusive &&
    (targetAccountId === null || record.accountId === targetAccountId) &&
    modelMatches(rawModel)
  );
}

export function speedSample(record: InvocationRecord): [number, number] | null {
  const total = outputTotal(record);
  if (total === null) return null;
  if (record.status !== 'SUCCESS' || total <= 0) return null;
  const startMs = record.generationStartMs;
  const startTokens = record.generationStartTokens;
  if (startMs !== null && startTokens !== null) {
    const endMs = record.generationEndMs ?? startMs;
    if (startMs < 0 || endMs <= startMs || startTokens < 0 || total <= startTokens) return null;
    const elapsed = endMs - startMs;
    return elapsed >= 100 ? [total - startTokens, elapsed] : null;
  }
  const first = record.ttftMs;
  if (first === null) return null;
  const end = record.durationMs;
  if (end === null) return null;
  if (!isStreamRecord(record) || first < 0 || end <= first) return null;
  const elapsed = end - first;
  return elapsed >= 100 ? [total, elapsed] : null;
}

export function tokensPerSecond(record: InvocationRecord): number | null {
  const sample = speedSample(record);
  return sample ? (sample[0] * 1000) / sample[1] : null;
}

export interface InvocationCounts {
  total: number;
  success: number;
  errors: number;
  active: number;
  averageSpeed: number | null;
}

export function calculateInvocationCounts(records: InvocationRecord[]): InvocationCounts {
  let elapsed = 0;
  let generated = 0;
  for (const record of records) {
    const sample = speedSample(record);
    if (!sample) continue;
    elapsed += sample[1];
    generated += sample[0];
  }
  return {
    total: records.length,
    success: records.filter((record) => record.status === 'SUCCESS').length,
    errors: records.filter((record) => record.status === 'ERROR').length,
    active: records.filter((record) => record.status === 'ACTIVE').length,
    averageSpeed: elapsed > 0 ? (generated * 1000) / elapsed : null,
  };
}

export interface HistoricalFilterOptions {
  accountLabels: Record<string, string>;
  models: string[];
}

export function withNewestRecord(options: HistoricalFilterOptions, record: InvocationRecord): HistoricalFilterOptions {
  const nextLabels: Record<string, string> = { ...options.accountLabels };
  const nextModels: string[] = [];
  const pushModel = (raw: string): void => {
    if (raw.trim().length > 0 && !nextModels.includes(raw)) nextModels.push(raw);
  };
  pushModel(record.upstreamModel.trim().length > 0 ? record.upstreamModel : record.model);
  if (record.accountId !== null && record.accountId.trim().length > 0) {
    const label = record.accountLabel.trim();
    if (label.length > 0) nextLabels[record.accountId] = label;
    else if (nextLabels[record.accountId] === undefined) nextLabels[record.accountId] = '历史账号';
  }
  for (const attempt of record.quotaAttempts ?? []) {
    if (attempt.accountId.trim().length > 0) {
      const label = attempt.accountLabel.trim();
      if (label.length > 0) nextLabels[attempt.accountId] = label;
      else if (nextLabels[attempt.accountId] === undefined) nextLabels[attempt.accountId] = '历史账号';
    }
    pushModel(attempt.upstreamModel);
  }
  for (const model of options.models) pushModel(model);
  return { accountLabels: nextLabels, models: nextModels };
}

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
export const LogLevel = { DEBUG: 'DEBUG', INFO: 'INFO', WARN: 'WARN', ERROR: 'ERROR' } as const;

export interface RuntimeLog {
  id: number;
  timestamp: string;
  level: LogLevel;
  category: string;
  message: string;
}

export interface LogLaunch {
  id: number;
  started: number;
}

export type CaptureCategory = 'CHAT' | 'CONTROL';
export const CAPTURE_CATEGORY_LABEL: Record<CaptureCategory, string> = { CHAT: '对话请求', CONTROL: '其他请求' };
export const CAPTURE_CATEGORY_DISK_NAME: Record<CaptureCategory, string> = { CHAT: 'chat', CONTROL: 'control' };

export interface CaptureSummary {
  id: string;
  invocationId: string | null;
  createdAt: string;
  category: CaptureCategory;
  method: string;
  clientPath: string;
  protocolKind: string;
  model: string;
  accountLabel: string;
  stream: boolean;
  httpStatus: number;
  durationMs: number;
  byteSize: number;
  errorMessage: string | null;
}

export interface CaptureRound {
  number: number;
  wireBody: string;
  rawResponse: string;
}

export interface CapturedTraffic {
  summary: CaptureSummary;
  clientRequestHeaders: string;
  clientRequestBody: string;
  upstreamWireBody: string;
  upstreamRawResponse: string;
  upstreamRounds: CaptureRound[];
  upstreamChunks: string[];
  upstreamMergedResponse: string;
  clientRawResponse: string;
  clientChunks: string[];
  clientMergedResponse: string;
}
