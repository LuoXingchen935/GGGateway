import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { SessionMaterial, type CookieSeed, type SignedRequest } from '../src/auth/cookies.js';
import type { JsonValue } from '../src/core/json.js';
import { defaultConfig, GatewayState, newAccount, type Account, type GatewayConfig, type GatewayPreferences } from '../src/core/state.js';
import { AccountTier } from '../src/core/types.js';
import { GatewayHttpServer } from '../src/http/server.js';
import type { CatalogModel } from '../src/protocol/catalog.js';
import { DELIVERY_LABEL } from '../src/protocol/response.js';
import { RawTrafficStore } from '../src/store/captures.js';
import { InvocationStore } from '../src/store/invocations.js';
import { RuntimeLogStore } from '../src/store/logs.js';
import { ModelQuotaStore } from '../src/store/quota.js';
import { DELIVERY_ONE_LABEL } from '../src/store/types.js';
import { PlaygroundClient } from '../src/upstream/playgroundClient.js';
import type { AccountSigner } from '../src/waa/signer.js';

const API_KEY = 'gemini-test-key';
const MODEL = 'pg-gemini-4-neon';
const OUTPUT = 'fixture output';
const PROOF = '!fake-proof';
const UNAUTHORIZED_BODY = JSON.stringify({ error: { message: 'Request had invalid authentication credentials.' } });

/* ------------------------------------------------------------------ *
 * 假的 MakerSuite 响应流：WireDecoder 的帧结构
 * frame[0][0]            = candidate
 * candidate[0][0]        = parts 列表（每个 part 的 [1] 是文本）
 * candidate[1]           = finishReason 下标（1 = STOP）
 * frame[1]               = promptFeedback（null 表示无）
 * frame[2]               = usage（[0]=输入 [1]=输出 [2]=总计）
 * frame[7]               = responseId
 * 外层：)]}' 前缀 + 批次数组信封。
 * ------------------------------------------------------------------ */
function frame(parts: JsonValue[][], finish: number | null, usage: number[] | null): JsonValue[] {
  const candidate: JsonValue[] = [[parts], finish];
  return [[candidate], null, usage, null, null, null, null, 'fixture-response'];
}

function envelope(frames: JsonValue[][]): string {
  return ")]}'\n" + JSON.stringify([frames]);
}

const TEXT_FRAME = frame([[null, OUTPUT]], null, null);
const FINAL_FRAME = frame([], 1, [12, 5, 17]);
const CANNED_STREAM = envelope([TEXT_FRAME, FINAL_FRAME]);
const HELD_STREAM = envelope([TEXT_FRAME]);

function generationHeaders(): Record<string, string> {
  return { 'content-type': 'application/json+protobuf', 'x-google-ai-studio-user-tier': 'TIER1' };
}

/** 只吐出首帧、直到上游 signal 中止才结束的流，用于验证客户端断开。 */
function heldStream(signal: AbortSignal | null): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setTimeout> | null = null;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(HELD_STREAM));
      const fail = (): void => {
        if (timer !== null) clearTimeout(timer);
        try {
          controller.error(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        } catch {
          // 流已关闭。
        }
      };
      if (signal !== null) {
        if (signal.aborted) fail();
        else signal.addEventListener('abort', fail, { once: true });
      }
      timer = setTimeout(() => {
        try {
          controller.close();
        } catch {
          // 流已关闭。
        }
      }, 5_000);
    },
    cancel() {
      if (timer !== null) clearTimeout(timer);
    },
  });
}

interface UpstreamCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  status: number;
}

interface GeneratePlan {
  status: number;
  body: string;
  hold?: boolean;
}

const upstreamCalls: UpstreamCall[] = [];
const generatePlan: GeneratePlan[] = [];

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

function respond(url: string, signal: AbortSignal | null): Response {
  if (url.endsWith('/GenerateContent')) {
    const plan = generatePlan.shift();
    if (plan === undefined) return new Response(CANNED_STREAM, { status: 200, headers: generationHeaders() });
    if (plan.hold === true) return new Response(heldStream(signal), { status: 200, headers: generationHeaders() });
    return new Response(plan.body, { status: plan.status, headers: { 'content-type': 'application/json' } });
  }
  if (url.endsWith('/ListModels') || url.endsWith('/GetAiStudioBenefitTier')) return new Response('[]', { status: 200 });
  return new Response('[]', { status: 404 });
}

const fetchImpl: typeof fetch = async (input: FetchInput, init: FetchInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const headers: Record<string, string> = {};
  new Headers(init?.headers ?? {}).forEach((value, key) => {
    headers[key] = value;
  });
  const body = typeof init?.body === 'string' ? init.body : '';
  const response = respond(url, init?.signal ?? null);
  upstreamCalls.push({ url, method: init?.method ?? 'GET', headers, body, status: response.status });
  return response;
};

class FakeSigner implements AccountSigner {
  signCalls = 0;
  readonly accepted: string[] = [];

  isEditing(): boolean {
    return false;
  }

  supportsAccount(): boolean {
    return true;
  }

  async material(): Promise<SessionMaterial> {
    return new SessionMaterial('SAPISID=x', 'SAPISID=x', 0, 'Fixture', 'fixture-key');
  }

  async sign(): Promise<SignedRequest> {
    this.signCalls += 1;
    return { proof: PROOF, session: await this.material() };
  }

  async acceptCookies(_account: Account, url: string): Promise<void> {
    this.accepted.push(url);
  }
}

function catalogModel(): CatalogModel {
  return {
    name: 'gemini-4-neon',
    displayName: 'gemini-4-neon',
    version: null,
    description: null,
    inputLimit: null,
    outputLimit: null,
    continuationLimit: null,
    minimumTier: AccountTier.PRO,
    thinkingLevels: ['LOW', 'HIGH'],
    requiresPaidPlan: null,
  };
}

let dir = '';
let base = '';
let fixtureAccountId = '';
let state: GatewayState;
let signer: FakeSigner;
let invocations: InvocationStore;
let captures: RawTrafficStore;
let upstream: PlaygroundClient;
let server: GatewayHttpServer;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gateway-e2e-'));
  for (const name of ['logs', 'invocations', 'captures']) mkdirSync(join(dir, name), { recursive: true });

  const config: GatewayConfig = { ...defaultConfig(), apiKey: API_KEY, saveCaptures: true };
  const cookie: CookieSeed = { name: 'SAPISID', content: 'x', domain: '.google.com', path: '/', expires: null, secure: true, httpOnly: false, sameSite: null };
  const account: Account = {
    ...newAccount('fixture', [cookie]),
    enabled: true,
    signedIn: true,
    tier: AccountTier.PRO,
    models: [catalogModel()],
  };
  fixtureAccountId = account.id;
  const preferences: GatewayPreferences = { config, accounts: [account], regionPause: null };
  state = new GatewayState(preferences, () => undefined);

  const readConfig = (): GatewayConfig => state.snapshot.config;
  const logs = new RuntimeLogStore(join(dir, 'logs'), readConfig);
  invocations = new InvocationStore(join(dir, 'invocations'), readConfig);
  captures = new RawTrafficStore(join(dir, 'captures'), readConfig);
  await captures.load();
  const quota = new ModelQuotaStore(join(dir, 'quota.json'));

  signer = new FakeSigner();
  upstream = new PlaygroundClient(state, signer, logs, captures, { fetchImpl });
  upstream.enable();
  server = new GatewayHttpServer({
    state,
    upstream,
    invocations,
    logs,
    captures,
    quota,
    adminToken: null,
    forgetAccount: () => undefined,
  });
  await server.listen(0, '127.0.0.1');
  server.phase = 'RUNNING';
  base = `http://127.0.0.1:${server.port}`;
});

after(async () => {
  await upstream.stop();
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
});

function openAIBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { model: MODEL, messages: [{ role: 'user', content: 'hello' }], ...extra };
}

function geminiBody(): Record<string, unknown> {
  return { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };
}

function api(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}`, ...headers },
    body: JSON.stringify(body),
  });
}

async function readJson(res: Response): Promise<any> {
  return (await res.json()) as any;
}

function occurrences(haystack: string, needle: string): number {
  let count = 0;
  for (let index = haystack.indexOf(needle); index >= 0; index = haystack.indexOf(needle, index + needle.length)) count += 1;
  return count;
}

async function waitFor<T>(probe: () => Promise<T | null>, timeoutMs: number = 5_000): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await probe();
    if (found !== null) return found;
    if (Date.now() >= deadline) return null;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

test('OpenAI 非流式 chat/completions 返回完整 JSON', async () => {
  const res = await api('/v1/chat/completions', openAIBody({ stream: false }));
  assert.equal(res.status, 200);
  const body = await readJson(res);
  assert.ok(JSON.stringify(body).includes(OUTPUT));
  assert.equal(body.choices[0].message.content, OUTPUT);
  assert.equal(body.choices[0].finish_reason, 'stop');
  assert.ok(body.usage, '缺少 usage');
  assert.equal(body.usage.prompt_tokens, 12);
  assert.equal(body.usage.completion_tokens, 5);
  assert.equal(body.usage.total_tokens, 17);
});

test('OpenAI 流式 chat/completions 输出 SSE 并以 [DONE] 结尾', async () => {
  const res = await api('/v1/chat/completions', openAIBody({ stream: true }), { accept: 'text/event-stream' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal(res.headers.get('x-accel-buffering'), 'no');
  const text = await res.text();
  assert.ok(text.startsWith('data: '), '缺少 data: 帧');
  assert.ok(text.trimEnd().endsWith('data: [DONE]'), '缺少结尾 data: [DONE]');
  assert.equal(occurrences(text, '"choices":[]'), 1);
  const frames = text
    .split('\n\n')
    .filter((entry) => entry.startsWith('data: ') && entry !== 'data: [DONE]')
    .map((entry) => JSON.parse(entry.slice(6)) as any);
  assert.ok(frames.some((entry) => entry.choices?.[0]?.delta?.content === OUTPUT), '缺少内容分片');
  assert.ok(frames.some((entry) => entry.choices?.[0]?.finish_reason === 'stop'), '缺少 finish_reason');
  assert.ok(
    frames.some((entry) => Array.isArray(entry.choices) && entry.choices.length === 0 && entry.usage?.total_tokens === 17),
    '缺少 usage 帧',
  );
});

test('Gemini streamGenerateContent 返回 JSON 数组', async () => {
  const res = await api(`/v1beta/models/${MODEL}:streamGenerateContent`, geminiBody());
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.startsWith('['), '响应体应以 [ 开头');
  assert.ok(text.endsWith(']'), '响应体应以 ] 结尾');
  assert.ok(text.includes(OUTPUT), '缺少 fixture output');
  assert.ok(text.includes('usageMetadata'), '缺少 usageMetadata');
  const frames = JSON.parse(text) as any[];
  assert.ok(Array.isArray(frames) && frames.length > 0);
});

test('Gemini generateContent 非流式（忽略 alt=sse）', async () => {
  const res = await api(`/v1beta/models/${MODEL}:generateContent`, geminiBody());
  assert.equal(res.status, 200);
  const body = await readJson(res);
  assert.equal(body.candidates[0].content.parts[0].text, OUTPUT);
  assert.equal(body.candidates[0].finishReason, 'STOP');
  assert.ok(body.usageMetadata, '缺少 usageMetadata');

  // 与 Android 网关一致：generateContent 始终非流式，alt=sse 只对 streamGenerateContent 生效。
  const withAlt = await api(`/v1beta/models/${MODEL}:generateContent?alt=sse`, geminiBody());
  assert.equal(withAlt.status, 200);
  assert.match(withAlt.headers.get('content-type') ?? '', /application\/json/);
  const altBody = await readJson(withAlt);
  assert.equal(altBody.candidates[0].content.parts[0].text, OUTPUT);
});

test('鉴权、模型列表、OPTIONS 预检与健康检查', async () => {
  const anonymous = await fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(openAIBody()),
  });
  assert.equal(anonymous.status, 401);
  const anonymousBody = await readJson(anonymous);
  assert.equal(anonymousBody.error.type, 'authentication_error');

  const variants: Array<[string, RequestInit]> = [
    ['/v1/models', { headers: { authorization: `Bearer ${API_KEY}` } }],
    ['/v1/models', { headers: { 'x-api-key': API_KEY } }],
    ['/v1/models', { headers: { 'x-goog-api-key': API_KEY } }],
    [`/v1/models?key=${API_KEY}`, {}],
  ];
  for (const [path, init] of variants) {
    const res = await fetch(base + path, init);
    assert.equal(res.status, 200, `鉴权失败：${path} ${JSON.stringify(init.headers ?? {})}`);
    await res.text();
  }

  const unknown = await api('/v1/chat/completions', openAIBody({ model: 'pg-unknown-model' }));
  assert.equal(unknown.status, 404);
  const unknownBody = await readJson(unknown);
  assert.equal(unknownBody.error.code, 'model_not_found');

  const openaiList = await fetch(base + '/v1/models', { headers: { authorization: `Bearer ${API_KEY}` } });
  assert.equal(openaiList.status, 200);
  assert.ok(JSON.stringify(await readJson(openaiList)).includes(MODEL), '/v1/models 缺少模型');

  const geminiList = await fetch(base + '/v1beta/models', { headers: { authorization: `Bearer ${API_KEY}` } });
  assert.equal(geminiList.status, 200);
  assert.ok(JSON.stringify(await readJson(geminiList)).includes(MODEL), '/v1beta/models 缺少模型');

  const preflight = await fetch(base + '/v1/chat/completions', {
    method: 'OPTIONS',
    headers: { origin: 'https://client.test', 'access-control-request-method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://client.test');

  const health = await fetch(base + '/healthz');
  assert.equal(health.status, 200);
  assert.equal((await readJson(health)).ok, true);
});

test('上游 401 触发刷新重试，连续 401 标记 loginRequired', async () => {
  const before = signer.signCalls;
  generatePlan.push({ status: 401, body: UNAUTHORIZED_BODY });
  const retried = await api('/v1/chat/completions', openAIBody());
  assert.equal(retried.status, 200);
  assert.equal(signer.signCalls - before, 2);

  generatePlan.push({ status: 401, body: UNAUTHORIZED_BODY }, { status: 401, body: UNAUTHORIZED_BODY });
  const failed = await api('/v1/chat/completions', openAIBody());
  assert.equal(failed.status, 401);
  assert.equal(state.account(fixtureAccountId)?.loginRequired, true);

  await state.updateAccount(fixtureAccountId, null, false, (account) => ({ ...account, loginRequired: false }));
});

test('上游限流返回 429 rate_limit_error', async () => {
  generatePlan.push({ status: 429, body: JSON.stringify({ error: { message: 'You have reached your usage limit for this model.' } }) });
  const res = await api('/v1/chat/completions', openAIBody());
  assert.equal(res.status, 429);
  assert.equal((await readJson(res)).error.type, 'rate_limit_error');
});

test('调用记录与报文抓取', async () => {
  const records = await invocations.queryRange(0);
  assert.ok(records.length >= 4, `记录数不足：${records.length}`);

  const openai = records.find((record) => record.path === '/v1/chat/completions' && record.status === 'SUCCESS' && record.delivery === DELIVERY_ONE_LABEL);
  assert.ok(openai, '缺少 OpenAI 非流式记录');
  assert.equal(openai.protocol, 'OPENAI');
  assert.equal(openai.model, MODEL);
  assert.equal(openai.upstreamModel, 'gemini-4-neon');
  assert.equal(openai.httpStatus, 200);
  assert.equal(openai.finishReason, 'STOP');
  assert.equal(openai.clientFinishReason, 'stop');
  assert.equal(openai.accountLabel, 'fixture');

  const geminiOne = records.find((record) => record.protocol === 'GEMINI' && record.status === 'SUCCESS' && record.delivery === DELIVERY_ONE_LABEL);
  assert.ok(geminiOne, '缺少 Gemini 非流式记录');
  assert.equal(geminiOne.finishReason, 'STOP');
  assert.equal(geminiOne.clientFinishReason, 'STOP');

  const geminiStream = records.find((record) => record.protocol === 'GEMINI' && record.delivery === DELIVERY_LABEL.JSON_ARRAY);
  assert.ok(geminiStream, '缺少 Gemini JSON 流记录');

  const summaries = captures.summaries();
  const chat = summaries.find((summary) => summary.category === 'CHAT' && summary.clientPath === '/v1/chat/completions' && summary.httpStatus === 200);
  assert.ok(chat, '缺少对话报文摘要');
  const detail = await captures.detail(chat.id);
  assert.ok(detail, '缺少报文详情');
  assert.ok(detail.clientRawResponse.length > 0, 'clientRawResponse 为空');
  assert.ok(detail.upstreamRawResponse.includes(OUTPUT), 'upstreamRawResponse 缺少上游原文');

  const generate = upstreamCalls.filter((call) => call.url.endsWith('/GenerateContent') && call.status === 200);
  assert.ok(generate.length > 0, '缺少 GenerateContent 调用');
  const last = generate[generate.length - 1];
  assert.ok(last.headers.authorization?.startsWith('SAPISIDHASH'), 'authorization 不是 SAPISIDHASH');
  assert.equal(last.headers['x-goog-api-key'], 'fixture-key');
  assert.equal(last.headers['content-type'], 'application/json+protobuf');
  const wire = JSON.parse(last.body) as unknown[];
  assert.equal(wire[4], PROOF);
});

test('管理 API', async () => {
  const overview = await fetch(base + '/admin/api/overview', { headers: { authorization: `Bearer ${API_KEY}` } });
  assert.equal(overview.status, 200);
  const overviewBody = await readJson(overview);
  assert.ok(Array.isArray(overviewBody.accounts) && overviewBody.accounts.length >= 1, '缺少账号');
  assert.equal(overviewBody.accounts[0].id, fixtureAccountId);
  assert.ok(overviewBody.models.some((model: { id: string }) => model.id === MODEL), '缺少模型');

  const anonymous = await fetch(base + '/admin/api/overview');
  assert.equal(anonymous.status, 401);

  const expires = Math.floor(Date.now() / 1000) + 86_400;
  const netscape = ['.google.com', 'TRUE', '/', 'TRUE', String(expires), 'SAPISID', 'imported-value'].join('\t');
  const created = await fetch(base + '/admin/api/accounts', {
    method: 'POST',
    headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'imported', cookies: netscape }),
  });
  assert.equal(created.status, 201);
  const createdBody = await readJson(created);
  assert.equal(createdBody.label, 'imported');
  assert.equal(createdBody.cookieCount, 1);

  const panel = await fetch(base + `/admin?token=${API_KEY}`);
  assert.equal(panel.status, 200);
  assert.match(panel.headers.get('content-type') ?? '', /text\/html/);
  assert.match(await panel.text(), /<html/i);
});

test('客户端断开后调用记录为 CANCELLED（HTTP 499）', async () => {
  generatePlan.push({ status: 200, body: '', hold: true });
  const controller = new AbortController();
  const res = await fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}`, accept: 'text/event-stream' },
    body: JSON.stringify(openAIBody({ stream: true })),
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let seen = '';
  while (!seen.includes('data: ')) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) seen += decoder.decode(value, { stream: true });
  }
  assert.ok(seen.includes('data: '), '未收到任何 SSE 帧');
  controller.abort();

  const cancelled = await waitFor(async () => {
    const records = await invocations.queryRange(0);
    return records.find((record) => record.status === 'CANCELLED' && record.httpStatus === 499) ?? null;
  });
  assert.ok(cancelled, '缺少 CANCELLED / 499 记录');
  assert.equal(cancelled.path, '/v1/chat/completions');

  const health = await fetch(base + '/healthz');
  assert.equal(health.status, 200);
});

test('上游 Region not supported 返回 403 并暂停区域', async () => {
  generatePlan.push({ status: 403, body: JSON.stringify({ error: { message: 'Region not supported' } }) });
  const res = await api('/v1/chat/completions', openAIBody());
  assert.equal(res.status, 403);
  assert.notEqual(state.snapshot.regionPause, null);
});
