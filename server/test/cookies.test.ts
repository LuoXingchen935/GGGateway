import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountCookieJar, BrowserUserAgent, CookieImport, SessionMaterial, type CookieSeed } from '../src/auth/cookies.js';
import { shaHex } from '../src/core/json.js';
import { Playground } from '../src/core/playground.js';

const RPC_PATH = '/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService';
const RPC_GEN_URL = `${Playground.UPSTREAM}${RPC_PATH}/GenerateContent`;
const RPC_LIST_URL = `${Playground.UPSTREAM}${RPC_PATH}/ListModels`;

function seed(name: string, content: string, domain: string, path: string = '/'): CookieSeed {
  return { name, content, domain, path, expires: null, secure: true, httpOnly: false, sameSite: null };
}

test('导入的 Cookie 保留主机、路径、过期与 Secure 作用域', () => {
  const cookies = CookieImport.parse(`{"cookies":[
    {"name":"SAPISID","value":"wide","domain":".google.com"},
    {"name":"SAPISID","value":"specific","domain":"aistudio.google.com","hostOnly":true,"path":"/u/1"},
    {"name":"SID","value":"expired","domain":".google.com","expires":1}
  ]}`);
  assert.equal(AccountCookieJar.header(cookies, 'https://aistudio.google.com/u/1/chat'), 'SAPISID=specific; SAPISID=wide');
  assert.equal(AccountCookieJar.header(cookies, 'https://accounts.google.com/u/1/chat'), 'SAPISID=wide');
  assert.equal(AccountCookieJar.header(cookies, 'https://aistudio.google.com/u/10/chat'), 'SAPISID=wide');
  assert.equal(AccountCookieJar.header(cookies, 'http://aistudio.google.com/u/1/chat'), '');
  assert.equal(AccountCookieJar.header(cookies, 'https://google.com.example.invalid/'), '');
});

test('导入浏览器过期时间与会话 Cookie 变体', () => {
  const now = 1_700_000_000;
  const imported = new Map(
    CookieImport.parse(
      `[
        {"name":"SAPISID","value":"fixture","domain":".google.com","expirationDate":0},
        {"name":"SID","value":"session","domain":".accounts.google.com","session":true,"expires":0},
        {"name":"HSID","value":"millis","expires":1700000060000},
        {"name":"SSID","value":"expired","expires":0}
      ]`,
      now,
    ).map((cookie) => [cookie.name, cookie]),
  );
  assert.deepEqual([...imported.keys()].sort(), ['HSID', 'SAPISID', 'SID']);
  assert.equal(imported.get('SAPISID')?.expires, null);
  assert.equal(imported.get('SID')?.expires, null);
  assert.equal(imported.get('SID')?.domain, '.accounts.google.com');
  assert.equal(imported.get('HSID')?.expires, now + 60);
  assert.equal(
    CookieImport.parse('[{"name":"SAPISID","value":"fixture","domain":".accounts.google.com","session":true}]', now)[0]?.domain,
    '.accounts.google.com',
  );
});

test('识别 Netscape 行与带制表符的请求头 Cookie', () => {
  assert.equal(CookieImport.parse('.google.com\ttrue\t/\ttrue\t0\tSAPISID\tfixture')[0]?.secure, true);
  assert.deepEqual(
    CookieImport.parse('Cookie:\tSAPISID=fixture;\tSID=second').map((cookie) => cookie.name),
    ['SAPISID', 'SID'],
  );
});

test('鉴权只使用实际发送的 ASCII Cookie', () => {
  const studioOnly = new SessionMaterial('SID=fixture', 'SAPISID=studio', 0, 'Fixture', 'fixture');
  assert.equal(studioOnly.hasLogin, false);
  const session = new SessionMaterial(
    'broken=值; SAPISID=upstream; SID=fixture',
    'SAPISID=studio',
    0,
    'Fixture 设备',
    'fixture',
    new Map([
      ['accept-language', 'en\r\n'],
      ['x-goog-ext- invalid', 'fixture'],
    ]),
  );
  const clock = 1_700_000_000_000;
  const headers = session.headers(clock);
  assert.equal(session.hasLogin, true);
  assert.equal(headers.get('cookie'), 'SAPISID=upstream; SID=fixture');
  assert.equal(headers.get('user-agent'), 'Fixture');
  assert.equal(headers.get('accept-language'), 'en');
  assert.equal(headers.get('x-goog-ext- invalid'), undefined);
  assert.equal(headers.get('content-type'), 'application/json+protobuf');
  assert.equal(headers.get('x-goog-api-key'), 'fixture');
  assert.equal(headers.get('origin'), Playground.ORIGIN);
  assert.ok(
    headers.get('authorization')?.startsWith(`SAPISIDHASH 1700000000_${shaHex('SHA-1', `1700000000 upstream ${Playground.ORIGIN}`)}`),
  );
});

test('Set-Cookie 续期：根路径删除不影响窄路径 Cookie，轮换按精确作用域替换', () => {
  const exported: CookieSeed[] = [
    seed('SAPISID', 'root_sapisid', '.google.com'),
    seed('SAPISID', 'rpc_sapisid', 'alkalimakersuite-pa.clients6.google.com', RPC_PATH),
    seed('SIDCC', 'old_rpc_sidcc', 'alkalimakersuite-pa.clients6.google.com', '/$rpc'),
    seed('__Secure-1PSIDCC', 'old_domain_sidcc', '.clients6.google.com', '/$rpc'),
  ];

  const afterRootDelete = AccountCookieJar.accept(exported, RPC_GEN_URL, ['SAPISID=; Domain=.google.com; Path=/; Max-Age=0']);
  assert.equal(AccountCookieJar.header(afterRootDelete, 'https://aistudio.google.com/').includes('SAPISID='), false);
  assert.ok(AccountCookieJar.header(afterRootDelete, RPC_GEN_URL).includes('SAPISID=rpc_sapisid'));
  assert.ok(AccountCookieJar.header(afterRootDelete, RPC_LIST_URL).includes('SAPISID=rpc_sapisid'));

  const afterRootUpdate = AccountCookieJar.accept(exported, RPC_GEN_URL, ['SAPISID=new_root_sapisid; Domain=.google.com; Path=/; Secure']);
  assert.equal(
    AccountCookieJar.header(afterRootUpdate, RPC_GEN_URL),
    'SAPISID=rpc_sapisid; SIDCC=old_rpc_sidcc; __Secure-1PSIDCC=old_domain_sidcc; SAPISID=new_root_sapisid',
  );

  const afterRotate = AccountCookieJar.accept(exported, RPC_GEN_URL, [
    'SIDCC=fresh_rpc_sidcc; Path=/$rpc; Secure',
    '__Secure-1PSIDCC=fresh_domain_sidcc; Domain=clients6.google.com; Path=/$rpc; Secure',
  ]);
  for (const url of [RPC_GEN_URL, RPC_LIST_URL]) {
    const header = AccountCookieJar.header(afterRotate, url);
    assert.ok(header.includes('SIDCC=fresh_rpc_sidcc'));
    assert.equal(header.includes('SIDCC=old_rpc_sidcc'), false);
    assert.ok(header.includes('__Secure-1PSIDCC=fresh_domain_sidcc'));
    assert.equal(header.includes('__Secure-1PSIDCC=old_domain_sidcc'), false);
  }
  assert.deepEqual(AccountCookieJar.accept(exported, 'https://aistudio.google.com/', []), exported);
  assert.deepEqual(AccountCookieJar.accept(exported, 'https://aistudio.google.com/', ['SID=x; Domain=example.invalid; Path=/']), exported);
});

test('同名深层路径与交错重复值保持鉴权顺序', () => {
  const store: CookieSeed[] = [
    seed('SAPISID', 'deep_host_first', 'alkalimakersuite-pa.clients6.google.com', RPC_PATH),
    seed('SAPISID', 'deep_c6_second', '.clients6.google.com', RPC_PATH),
    seed('SAPISID', 'deep_sub_third', '.alkalimakersuite-pa.clients6.google.com', RPC_PATH),
    seed('SAPISID', 'deep_google_fourth', '.google.com', RPC_PATH),
    seed('SAPISID', 'root_shared', '.google.com'),
    seed('SID', 'dup_v1', '.google.com'),
    seed('SID', 'mid_v2', '.aistudio.google.com'),
    seed('SID', 'dup_v1', 'aistudio.google.com'),
  ];
  assert.equal(
    AccountCookieJar.header(store, RPC_GEN_URL),
    'SAPISID=deep_host_first; SAPISID=deep_c6_second; SAPISID=deep_sub_third; SAPISID=deep_google_fourth; SAPISID=root_shared; SID=dup_v1',
  );
  assert.equal(AccountCookieJar.header(store, 'https://aistudio.google.com/'), 'SAPISID=root_shared; SID=dup_v1; SID=mid_v2; SID=dup_v1');
  assert.equal(AccountCookieJar.header(store, `${Playground.UPSTREAM}/$rpc`).includes('SLASH_TOKEN='), false);
});

test('浏览器 UA 去除 WebView 标记并保留 Chrome 版本', () => {
  const standard = 'Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP3A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36';
  assert.equal(
    BrowserUserAgent.fromWebView(standard),
    'Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP3A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36',
  );
  const reduced = 'Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.0.0 Mobile Safari/537.36';
  assert.equal(
    BrowserUserAgent.fromWebView(reduced),
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36',
  );
  const nonAsciiModel = 'Mozilla/5.0 (Linux; Android 15; 旗舰版; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/135.0.0.0 Mobile Safari/537.36';
  assert.equal(
    BrowserUserAgent.fromWebView(nonAsciiModel),
    'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Mobile Safari/537.36',
  );
  assert.ok(BrowserUserAgent.fromWebView('').includes('Chrome/'));
  assert.equal(BrowserUserAgent.fromWebView(standard).includes('; wv'), false);
  assert.equal(BrowserUserAgent.fromWebView(standard).includes('Version/'), false);
});
