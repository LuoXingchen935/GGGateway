// 移植自 Android 版 WaaProtocolTest.kt，验证已移植的 TypeScript 实现。
//
// 相对 Kotlin 源测试的差异（TS 侧不存在对应符号的用例/断言已跳过）：
// 1. signerModeDefaultsAndFallsBackToWaaBridge：TS 侧没有 SignerMode 与 GatewayConfig 的 JSON 反序列化，整条用例跳过。
// 2. compatibilityShellServesSameOriginBotGuardSandboxFrameLocallyAndBlocksNetwork：TS 侧已移植
//    classifyCompatibilityShellRequest / CompatibilityShellDecision / COMPATIBILITY_SHELL_HTML / SANDBOX_FRAME_HEADERS，
//    沙箱帧分类与 CSP 断言按原用例保留；同一用例里的 classifyInvalidProof 断言拆为独立用例。
// 3. fetchPageMetadataIsolatesRedirectCookiePathsAndPersistsBeforeFailure 与
//    rpcErrorsClassifyRegionVerificationAuthAndStillPersistCookies：TS 的 WaaNetworkClient 不接受
//    pageOrigin / loggingContextUrl / acceptTermsUrl / createUrl 参数，改为注入 fetchImpl 把请求改写到本地测试服务器，
//    客户端内部的重定向、Cookie 落盘与错误分类逻辑保持原样被验证。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { at, integer, isObject, parseJson, text, type JsonValue } from '../src/core/json.js';
import { BrowserUserAgent, SessionMaterial } from '../src/auth/cookies.js';
import { encodeWire, promptSample } from '../src/protocol/wireEncoder.js';
import {
  WaaFailure,
  WaaInterpreterCache,
  WaaProtocol,
  WaaShellBridge,
  type WaaFailureKind,
} from '../src/waa/protocol.js';
import { WaaNetworkClient, type WaaCookieBridge } from '../src/waa/network.js';

type Obj = { [key: string]: JsonValue };

function asObject(value: JsonValue): Obj {
  assert.ok(isObject(value));
  return value as Obj;
}

/** 对应 Kotlin 测试里的 PathAwareTestCookieBridge：按路径匹配 Cookie，并记录落盘调用。 */
class PathAwareTestCookieBridge implements WaaCookieBridge {
  private readonly entries: Array<{ name: string; value: string; path: string }> = [];

  constructor(private readonly persistedCalls: Array<[string, string[]]>) {}

  seed(setCookie: string): void {
    const parts = setCookie.split(';').map((part) => part.trim());
    const first = parts[0];
    if (first === undefined) return;
    const separator = first.indexOf('=');
    if (separator < 0) return;
    const name = first.slice(0, separator);
    const value = first.slice(separator + 1);
    const path = parts.slice(1).find((part) => part.toLowerCase().startsWith('path='))?.slice('path='.length) ?? '/';
    for (let index = this.entries.length - 1; index >= 0; index--) {
      const entry = this.entries[index]!;
      if (entry.name === name && entry.path === path) this.entries.splice(index, 1);
    }
    this.entries.push({ name, value, path });
  }

  async cookiesFor(url: string): Promise<string> {
    const requestPath = new URL(url).pathname || '/';
    const matched = this.entries
      .filter((entry) => pathMatches(entry.path, requestPath))
      .sort((left, right) => right.path.length - left.path.length)
      .filter((entry, index, all) => all.findIndex((other) => other.name === entry.name) === index);
    return matched.map((entry) => `${entry.name}=${entry.value}`).join('; ');
  }

  async acceptSetCookies(url: string, headers: string[]): Promise<void> {
    this.persistedCalls.push([url, headers]);
    for (const header of headers) this.seed(header);
  }
}

function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (cookiePath === requestPath) return true;
  if (cookiePath.endsWith('/')) return requestPath.startsWith(cookiePath);
  return requestPath.startsWith(`${cookiePath}/`);
}

/** 把客户端请求改写到本地测试服务器，保留路径与查询串。 */
function rewriteTo(origin: string, path?: string): typeof fetch {
  return ((input: unknown, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String((input as Request).url);
    const url = new URL(raw);
    return fetch(path === undefined ? `${origin}${url.pathname}${url.search}` : `${origin}${path}`, init);
  }) as typeof fetch;
}

async function startServer(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function stopServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function assertWaaFailure(promise: Promise<unknown>, kind: WaaFailureKind, statusCode?: number): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof WaaFailure);
    assert.equal(error.kind, kind);
    if (statusCode !== undefined) assert.equal(error.statusCode, statusCode);
    return true;
  });
}

test('解析打包的 challenge：字节偏移解码与信号字段', () => {
  const fields: JsonValue[] = [
    'msg1',
    null,
    [null, '//www.google.com/js/bg/abc123.js'],
    'abc123',
    'program-bytecode',
    'botguard',
    null,
    '[null,null,null,null,"saved-state",[[10,20],[30,80]]]',
  ];
  const innerBytes = Buffer.from(JSON.stringify(fields), 'utf8');
  const obfuscated = Buffer.from(innerBytes.map((byte) => (byte - 97) & 0xff));
  const outer = JSON.stringify([null, obfuscated.toString('base64')]);

  const challenge = WaaProtocol.parseChallenge(")]}'\n" + outer);
  assert.equal(challenge.challengeId, 'msg1');
  assert.equal(challenge.inlineScript, '');
  assert.equal(challenge.scriptUrl, 'https://www.google.com/js/bg/abc123.js');
  assert.equal(challenge.scriptDigest, 'abc123');
  assert.equal(challenge.bytecode, 'program-bytecode');
  assert.equal(challenge.entryGlobal, 'botguard');

  const flags = WaaProtocol.decodeBootstrapFlags(challenge.bootstrapPayload);
  assert.equal(flags.persistedToken, 'saved-state');
  assert.deepEqual(flags.ids, [10, 30]);
  assert.deepEqual(flags.buckets, [1, 2]);
});

test('序列化 logging context 扩展与官方线路头一致', () => {
  const sample = ")]}'\n[0,\"B\",null,null,null,1,4,0,null,4,3,\"JP\",null,0,1,null,null,0,1]";
  const encoded = WaaProtocol.serializeLoggingContextExtension(sample);
  assert.equal(Buffer.from(encoded).toString('base64'), 'CAASAUIwATgEQABQBFgDYgJKUHAAeAGQAQCYAQE=');
});

test('仅在未接受条款时生成条款接受负载', () => {
  const alreadyAccepted = '[0,"B",null,null,null,1,4,0,null,4,3,"JP",null,0,1]';
  assert.equal(WaaProtocol.parsePendingTerms(alreadyAccepted), null);
  assert.equal(WaaProtocol.buildTermsAcceptancePayload(alreadyAccepted), null);

  const needsOnboarding = '[0,"B",null,null,null,false,4,0,null,0,3,"JP",null,0,9]';
  const pending = WaaProtocol.parsePendingTerms(needsOnboarding);
  assert.notEqual(pending, null);
  assert.equal(pending!.signingPlaintext, 'accept_terms 4 9 0 5');
  assert.equal(pending!.signingDigest, WaaProtocol.sha256Hex('accept_terms 4 9 0 5'));

  const parsed = parseJson(pending!.payloadJson('!terms-proof'));
  assert.equal(text(at(parsed, 0)), 'users/me');
  assert.equal(integer(at(parsed, 2)), 4);
  assert.equal(integer(at(parsed, 5)), 1);
  assert.equal(integer(at(parsed, 6)), 9);
  assert.equal(integer(at(parsed, 8)), 5);
  assert.equal(text(at(parsed, 11)), '!terms-proof');

  const defaultDialog = '[0,"B",null,null,null,0,0,0,null,2]';
  const dialogPending = WaaProtocol.parsePendingTerms(defaultDialog);
  assert.notEqual(dialogPending, null);
  assert.equal(dialogPending!.signingPlaintext, 'accept_terms 0 0 0 1');
  const dialogParsed = parseJson(dialogPending!.payloadJson('!dialog-proof'));
  assert.equal(at(dialogParsed, 2), null);
  assert.equal(at(dialogParsed, 6), null);
  assert.equal(integer(at(dialogParsed, 8)), 1);
  assert.equal(text(at(dialogParsed, 11)), '!dialog-proof');
});

test('提取页面元数据：HTML 与 URL 中的 authUser 回退', () => {
  const htmlWithIndex = '<script>{"WIu0Nc":"AIzaSyTestKey123456","oPEP7c":"tester@example.com","QrtxK":2}</script>';
  const meta1 = WaaProtocol.extractPageMetadata(htmlWithIndex);
  assert.equal(meta1.apiKey, 'AIzaSyTestKey123456');
  assert.equal(meta1.email, 'tester@example.com');
  assert.equal(meta1.authUser, 2);

  const htmlNoIndex = '<script>{"WIu0Nc":"AIzaSyTestKey123456","oPEP7c":"second@example.com"}</script>';
  const meta2 = WaaProtocol.extractPageMetadata(htmlNoIndex, 'https://aistudio.google.com/u/3/prompts/new_chat?temporary=true');
  assert.equal(meta2.authUser, 3);
  assert.equal(meta2.email, 'second@example.com');

  const hash = WaaProtocol.sha256Base64Url(Buffer.from('hello', 'utf8'));
  assert.equal(hash, 'LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ');
  assert.equal(hash.includes('=') || hash.includes('+') || hash.includes('/'), false);

  assert.equal(WaaProtocol.isGoogleAccountsHost('accounts.google.com'), true);
  assert.equal(WaaProtocol.isGoogleAccountsHost('accounts.google.co.jp'), true);
  assert.equal(WaaProtocol.isGoogleAccountsHost('accounts.google.evil.com'), false);
});

test('线路编码器的提示样本提取最后一条用户文本，纯图片时清空', () => {
  const textReq = encodeWire(
    asObject(
      parseJson(
        '{"contents":[{"role":"user","parts":[{"text":"first"}]},{"role":"model","parts":[{"text":"reply"}]},{"role":"user","parts":[{"text":"  hello world  "}]}]}',
      ),
    ),
    'gemini-2.5-flash',
  );
  assert.equal(promptSample(textReq), 'hello world');

  const imageOnly = encodeWire(
    asObject(parseJson('{"contents":[{"role":"user","parts":[{"inlineData":{"mimeType":"image/png","data":"AAAA"}}]}]}')),
    'gemini-2.5-flash',
  );
  assert.equal(promptSample(imageOnly), '');
});

test('解释器缓存在磁盘与内存上都校验 SHA-256', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-'));
  try {
    const cache = new WaaInterpreterCache(dir);
    const source = 'window.bg = { a: function() {} };';
    const hash = WaaProtocol.sha256Base64Url(Buffer.from(source, 'utf8'));

    await cache.store(source, 'wrong-hash');
    assert.equal(await cache.load('wrong-hash'), null);

    await cache.store(source, hash);
    const freshCache = new WaaInterpreterCache(dir);
    assert.equal(await freshCache.load(hash), source);

    // 磁盘文件被篡改 -> 缓存必须拒绝。
    writeFileSync(join(dir, `${hash}.js`), 'tampered()');
    const afterTamper = new WaaInterpreterCache(dir);
    assert.equal(await afterTamper.load(hash), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('拉取页面元数据时隔离重定向的 Cookie 路径，并在失败前落盘', async () => {
  const recorded: Array<[string, string]> = [];
  const persisted: Array<[string, string[]]> = [];
  const jar = new PathAwareTestCookieBridge(persisted);
  jar.seed('SID=initial; Path=/');
  jar.seed('U1_ONLY=one; Path=/u/1/');
  jar.seed('U2_ONLY=two; Path=/u/2/');

  const { server, origin } = await startServer((request, response) => {
    const path = (request.url ?? '').split('?')[0] ?? '';
    recorded.push([path, request.headers.cookie ?? '']);
    request.resume();
    if (path.startsWith('/u/1/')) {
      response.setHeader('Location', '/u/2/prompts/new_chat?temporary=true');
      response.appendHeader('Set-Cookie', 'SID=hop1; Path=/');
      response.appendHeader('Set-Cookie', 'U1_HOP=secret1; Path=/u/1/');
      response.writeHead(302, { 'Content-Length': '0' }).end();
      return;
    }
    if (path.startsWith('/u/2/')) {
      response.setHeader('Location', 'https://accounts.google.com/ServiceLogin');
      response.appendHeader('Set-Cookie', 'SIDCC=hop2; Path=/');
      response.writeHead(302, { 'Content-Length': '0' }).end();
      return;
    }
    response.writeHead(404, { 'Content-Length': '0' }).end();
  });

  try {
    const client = new WaaNetworkClient({ fetchImpl: rewriteTo(origin) });
    await assertWaaFailure(client.fetchPageMetadata(1, 'TestAgent', jar), 'AUTH_REQUIRED');

    assert.equal(recorded.length, 2);
    assert.ok(recorded[0]![1].includes('U1_ONLY=one'));
    assert.equal(recorded[0]![1].includes('U2_ONLY=two'), false);

    assert.ok(recorded[1]![1].includes('SID=hop1'));
    assert.ok(recorded[1]![1].includes('U2_ONLY=two'));
    assert.equal(recorded[1]![1].includes('U1_ONLY=one'), false);
    assert.equal(recorded[1]![1].includes('U1_HOP=secret1'), false);

    // 即使第 2 跳抛出 AuthRequired，两跳的 Set-Cookie 都已落盘。
    assert.equal(persisted.length, 2);
    assert.ok(persisted[0]![0].includes('/u/1/'));
    assert.ok(persisted[1]![0].includes('/u/2/'));
  } finally {
    await stopServer(server);
  }
});

test('RPC 错误分类为地区、验证、鉴权，并仍然落盘 Cookie', async () => {
  const persisted: Array<[string, string[]]> = [];
  const jar = new PathAwareTestCookieBridge(persisted);
  jar.seed('SAPISID=fixture-sapisid; Path=/');

  let statusCode = 403;
  let responseBody = '{"error":{"message":"User location is not supported for the API use."}}';
  const { server, origin } = await startServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.setHeader('Set-Cookie', 'SIDCC=rotated; Path=/');
      const bytes = Buffer.from(responseBody, 'utf8');
      response.writeHead(statusCode, { 'Content-Type': 'application/json', 'Content-Length': bytes.length });
      response.end(bytes);
    });
  });

  try {
    const client = new WaaNetworkClient({ fetchImpl: rewriteTo(origin) });

    await assertWaaFailure(client.createChallenge(0, null, 'TestAgent', jar), 'REGION_UNSUPPORTED');
    assert.equal(persisted.length, 1);

    statusCode = 403;
    responseBody = '{"error":{"message":"Your account must be verified before it can continue using the Gemini API."}}';
    await assertWaaFailure(client.fetchLoggingContext(0, 'test-key', 'v1_test', 'TestAgent', jar), 'VERIFICATION_REQUIRED');

    statusCode = 403;
    responseBody = '{"error":{"message":"The caller does not have permission"}}';
    await assertWaaFailure(client.createChallenge(0, null, 'TestAgent', jar), 'HTTP_FAILURE', 403);

    statusCode = 401;
    responseBody = '{"error":{"message":"Invalid authentication credentials."}}';
    await assertWaaFailure(client.createChallenge(0, null, 'TestAgent', jar), 'AUTH_REQUIRED');

    let capturedExtHeader: string | null = null;
    let capturedVisitHeader: string | null = null;
    const accept = await startServer((request, response) => {
      capturedExtHeader = (request.headers['x-goog-ext-519733851-bin'] as string | undefined) ?? null;
      capturedVisitHeader = (request.headers['x-aistudio-visit-id'] as string | undefined) ?? null;
      request.resume();
      request.on('end', () => {
        const bytes = Buffer.from('[]', 'utf8');
        response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': bytes.length });
        response.end(bytes);
      });
    });
    try {
      const acceptClient = new WaaNetworkClient({ fetchImpl: rewriteTo(accept.origin, '/AcceptTerms') });
      await acceptClient.submitAcceptTerms(
        0,
        'test-key',
        'v1_terms',
        '["users/me",null,4,null,null,1,9,null,5,null,null,"!proof"]',
        'TestAgent',
        jar,
        'ext-header-val',
      );
      assert.equal(capturedExtHeader, 'ext-header-val');
      assert.equal(capturedVisitHeader, 'v1_terms');
    } finally {
      await stopServer(accept.server);
    }

    statusCode = 500;
    responseBody = '{"error":{"message":"Terms service unavailable"}}';
    await assertWaaFailure(
      client.submitAcceptTerms(0, 'test-key', 'v1_test', '["users/me"]', 'TestAgent', jar),
      'HTTP_FAILURE',
    );
    assert.equal(persisted.length, 5);
  } finally {
    await stopServer(server);
  }
});

test('WAA 壳快照表达式在提示样本为空时回退', () => {
  const initExpr = WaaShellBridge.initVmExpression('h', 'window.g={a:function(){}}', 'g', 'p', {
    ids: [],
    buckets: [],
    persistedToken: null,
  });
  assert.equal(initExpr.includes('sampleText'), false);
  assert.ok(initExpr.includes('if (typeof Object.hasOwn !== "function")'));
  assert.ok(initExpr.includes('Object.prototype.hasOwnProperty.call(Object(target), property)'));

  const snapEmptySample = WaaShellBridge.snapshotExpression('digest-image-only', '');
  assert.ok(snapEmptySample.includes('if (field && (digestText.length > 0 || nextSample.length > 0))'));
  assert.ok(snapEmptySample.includes('const sampleText = nextSample.length > 0 ? nextSample : "hi";'));

  const material = new SessionMaterial('SAPISID=fixture', 'SAPISID=fixture', 0, BrowserUserAgent.FALLBACK, 'AIzaTestKey');
  assert.equal(material.headers().get('sec-fetch-site'), 'same-site');
});

test('兼容壳对同源 bscframe 子帧合成 HTML 并阻断联网', () => {
  assert.equal(
    WaaShellBridge.classifyCompatibilityShellRequest({
      scheme: 'https',
      host: 'aistudio.google.com',
      port: -1,
      userInfo: null,
      path: '/app/_/bscframe',
      method: 'GET',
      isForMainFrame: false,
      acceptHeader: 'text/html,application/xhtml+xml',
    }),
    'SYNTHETIC_SANDBOX_HTML',
  );
  assert.equal(
    WaaShellBridge.classifyCompatibilityShellRequest({
      scheme: 'https',
      host: 'aistudio.google.com',
      port: 443,
      userInfo: null,
      path: '/app/_/bscframe',
      method: 'GET',
      isForMainFrame: false,
      acceptHeader: '*/*',
    }),
    'SYNTHETIC_SANDBOX_HTML',
  );
  assert.equal(
    WaaShellBridge.classifyCompatibilityShellRequest({
      scheme: 'about',
      host: null,
      port: -1,
      userInfo: null,
      path: 'blank',
      method: 'GET',
      isForMainFrame: true,
      acceptHeader: null,
    }),
    'PASS_LOCAL',
  );
  assert.equal(
    WaaShellBridge.classifyCompatibilityShellRequest({
      scheme: 'https',
      host: 'aistudio.google.com',
      port: -1,
      userInfo: null,
      path: '/favicon.ico',
      method: 'GET',
      isForMainFrame: false,
      acceptHeader: 'image/webp,*/*',
    }),
    'BLOCK_EMPTY',
  );
  assert.equal(
    WaaShellBridge.classifyCompatibilityShellRequest({
      scheme: 'https',
      host: 'www.google.com',
      port: -1,
      userInfo: null,
      path: '/app/_/bscframe',
      method: 'GET',
      isForMainFrame: false,
      acceptHeader: 'text/html',
    }),
    'BLOCK_EMPTY',
  );
  assert.equal(
    WaaShellBridge.classifyCompatibilityShellRequest({
      scheme: 'https',
      host: 'aistudio.google.com',
      port: -1,
      userInfo: null,
      path: '/prompts/new_chat',
      method: 'GET',
      isForMainFrame: true,
      acceptHeader: 'text/html',
    }),
    'BLOCK_EMPTY',
  );
  assert.equal(
    WaaShellBridge.classifyCompatibilityShellRequest({
      scheme: 'https',
      host: 'aistudio.google.com',
      port: -1,
      userInfo: null,
      path: '/app/_/bscframe',
      method: 'POST',
      isForMainFrame: false,
      acceptHeader: 'text/html',
    }),
    'BLOCK_EMPTY',
  );
  assert.ok(WaaShellBridge.COMPATIBILITY_SHELL_HTML.includes("connect-src 'none'"));
  assert.ok(WaaShellBridge.COMPATIBILITY_SHELL_HTML.includes("worker-src 'none'"));
  assert.ok((WaaShellBridge.SANDBOX_FRAME_HEADERS['Content-Security-Policy'] ?? '').includes("connect-src 'none'"));
  assert.ok((WaaShellBridge.SANDBOX_FRAME_HEADERS['Content-Security-Policy'] ?? '').includes("worker-src 'none'"));
});

test('无效 proof 的分类不会泄露负载内容', () => {
  assert.equal(WaaShellBridge.classifyInvalidProof(''), 'empty');
  assert.equal(WaaShellBridge.classifyInvalidProof('FNL82,1,1,29,1,SecurityError: x'), 'FNL/SecurityError, len=31');
  assert.equal(WaaShellBridge.classifyInvalidProof('secret-payload-should-not-log').includes('secret'), false);
  assert.equal(WaaShellBridge.classifyInvalidProof('~bad-state'), 'tilde-error, len=10');
  assert.equal(WaaShellBridge.classifyInvalidProof('deadbeef'), 'hex-fallback, len=8');
});

test('增量刷新的 challenge 缺少解释器字段时从缓存加载', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-'));
  try {
    const cache = new WaaInterpreterCache(dir);
    const jsSource = 'window.botguard = { a: function() {} };';
    const jsHash = WaaProtocol.sha256Base64Url(Buffer.from(jsSource, 'utf8'));

    const fields: JsonValue[] = [
      'bfkj',
      null,
      null,
      jsHash,
      'refreshed-program',
      'botguard',
      null,
      '[null,null,null,null,null,null,null,[],[]]',
    ];
    const innerBytes = Buffer.from(JSON.stringify(fields), 'utf8');
    const obfuscated = Buffer.from(innerBytes.map((byte) => (byte - 97) & 0xff));
    const outer = JSON.stringify([null, obfuscated.toString('base64')]);

    const challenge = WaaProtocol.parseChallenge(outer);
    assert.equal(challenge.challengeId, 'bfkj');
    assert.equal(challenge.inlineScript, '');
    assert.equal(challenge.scriptUrl, null);
    assert.equal(challenge.scriptDigest, jsHash);
    assert.equal(challenge.bytecode, 'refreshed-program');
    assert.equal(challenge.entryGlobal, 'botguard');

    const jar = new PathAwareTestCookieBridge([]);
    const client = new WaaNetworkClient();

    // 缓存未命中且没有 scriptUrl -> InvalidChallenge，调用方回退到完整 challenge。
    await assertWaaFailure(client.loadInterpreter(challenge, 'TestAgent', jar, cache), 'INVALID_CHALLENGE');

    // 缓存命中 -> 零网络流量返回缓存的解释器。
    await cache.store(jsSource, jsHash);
    assert.equal(await client.loadInterpreter(challenge, 'TestAgent', jar, cache), jsSource);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
