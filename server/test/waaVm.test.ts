import assert from 'node:assert/strict';
import test from 'node:test';
import { createContext, runInContext, type Context } from 'node:vm';

import { GatewayFailure } from '../src/core/errors.js';
import type { WaaPageHost, WaaPageOptions } from '../src/waa/browser.js';
import { WaaVm } from '../src/waa/vm.js';

const FAKE_ENTRY = 'fakeWaa';
const THROWING_ENTRY = 'throwingWaa';
const SECRET_TEXT = 'SECRET-INTERPRETER-MESSAGE';

/** 假解释器：initVmExpression 会以 holder.a(bytecode, cb, ...) 初始化，snapshot 回调形态见 snapshotExpression。 */
const fakeInterpreter = `window[${JSON.stringify(FAKE_ENTRY)}] = {
  a(bytecode, cb) {
    cb(function (callback, args) {
      const binding = args ? args[0] : undefined;
      callback('!fake:' + JSON.stringify(binding ?? null));
    }, function () {});
  }
};`;

const throwingInterpreter = `window[${JSON.stringify(THROWING_ENTRY)}] = {
  a(bytecode, cb) {
    cb(function () {
      throw new Error(${JSON.stringify(SECRET_TEXT)});
    }, function () {});
  }
};`;

/** 用 node:vm 充当页面宿主：真实执行注入的表达式，只补齐表达式用到的最小 DOM。 */
function createFakePage(): WaaPageHost {
  const promptField = { value: '', dispatchEvent(): void {} };
  let context: Context;
  const documentStub = {
    head: {
      appendChild(script: { textContent: string }): void {
        runInContext(script.textContent, context);
      },
    },
    documentElement: { appendChild(): void {} },
    createElement(tag: string): Record<string, unknown> {
      if (tag === 'canvas') return { getContext: () => ({}) };
      return { textContent: '', remove(): void {} };
    },
    getElementById(id: string): unknown {
      return id === 'gg-prompt-input' ? promptField : null;
    },
    querySelector(): null {
      return null;
    },
  };
  context = createContext({
    document: documentStub,
    navigator: { userAgent: 'FakeWaaHost/1.0' },
    setTimeout,
    clearTimeout,
    InputEvent: class {},
    Event: class {},
  });
  runInContext('globalThis.window = globalThis;', context);
  return {
    evaluate: async (expression: string) => runInContext(expression, context),
    close: (): void => {},
  };
}

const fakeFactory = async (): Promise<WaaPageHost> => createFakePage();

function flags(): { ids: number[]; buckets: number[]; persistedToken: string | null } {
  return { ids: [], buckets: [], persistedToken: null };
}

test('init 后 snapshot 返回以 !fake: 开头的 proof，binding 为 { content }', async () => {
  const vm = new WaaVm({ openPage: fakeFactory });
  try {
    await vm.init({
      scriptDigest: 'digest-1',
      interpreterSource: fakeInterpreter,
      entryGlobal: FAKE_ENTRY,
      bytecode: 'bytecode',
      flags: flags(),
    });
    const proof = await vm.snapshot('abc', 'hi');
    assert.ok(proof.startsWith('!fake:'));
    assert.deepEqual(JSON.parse(proof.slice('!fake:'.length)), { content: 'abc' });
  } finally {
    vm.shutdown();
  }
});

test('空摘要时 binding 为 undefined', async () => {
  const vm = new WaaVm({ openPage: fakeFactory });
  try {
    await vm.init({
      scriptDigest: 'digest-2',
      interpreterSource: fakeInterpreter,
      entryGlobal: FAKE_ENTRY,
      bytecode: 'bytecode',
      flags: flags(),
    });
    const proof = await vm.snapshot('', '');
    assert.equal(proof, '!fake:null');
  } finally {
    vm.shutdown();
  }
});

test('解释器抛错时抛 GatewayFailure(502) 且不透出原始异常文本', async () => {
  const vm = new WaaVm({ openPage: fakeFactory });
  try {
    await vm.init({
      scriptDigest: 'digest-3',
      interpreterSource: throwingInterpreter,
      entryGlobal: THROWING_ENTRY,
      bytecode: 'bytecode',
      flags: flags(),
    });
    await assert.rejects(
      () => vm.snapshot('abc', 'hi'),
      (error: unknown) => {
        assert.ok(error instanceof GatewayFailure);
        assert.equal(error.status, 502);
        assert.ok(!error.message.includes(SECRET_TEXT));
        return true;
      },
    );
  } finally {
    vm.shutdown();
  }
});

test('shutdown 可重复调用且之后 closed 为 true', async () => {
  const vm = new WaaVm({ openPage: fakeFactory });
  await vm.init({
    scriptDigest: 'digest-4',
    interpreterSource: fakeInterpreter,
    entryGlobal: FAKE_ENTRY,
    bytecode: 'bytecode',
    flags: flags(),
  });
  assert.equal(vm.closed, false);
  vm.shutdown();
  vm.shutdown();
  assert.equal(vm.closed, true);
});

test('shutdown 后 snapshot 抛未就绪错误', async () => {
  const vm = new WaaVm({ openPage: fakeFactory });
  vm.shutdown();
  await assert.rejects(
    () => vm.snapshot('abc', 'hi'),
    (error: unknown) => {
      assert.ok(error instanceof GatewayFailure);
      assert.equal(error.status, 502);
      assert.equal(error.message, 'WAA VM 尚未就绪');
      return true;
    },
  );
});

test('诊断文本包含解释器看到的 UA', async () => {
  const vm = new WaaVm({ openPage: fakeFactory });
  try {
    await vm.init({
      scriptDigest: 'digest-5',
      interpreterSource: fakeInterpreter,
      entryGlobal: FAKE_ENTRY,
      bytecode: 'bytecode',
      flags: flags(),
    });
    assert.ok(vm.diagnosticsText().includes('navigator.userAgent=FakeWaaHost/1.0'));
  } finally {
    vm.shutdown();
  }
});

test('页面未捕获异常写入诊断', async () => {
  const openPage = async (options: WaaPageOptions): Promise<WaaPageHost> => {
    options.onPageError(new Error('page-boom'));
    return createFakePage();
  };
  const vm = new WaaVm({ openPage });
  try {
    await vm.init({
      scriptDigest: 'digest-6',
      interpreterSource: fakeInterpreter,
      entryGlobal: FAKE_ENTRY,
      bytecode: 'bytecode',
      flags: flags(),
    });
    assert.ok(vm.diagnosticsText().includes('[init/page] Error: page-boom'));
  } finally {
    vm.shutdown();
  }
});

test('宿主打开失败时抛 GatewayFailure(502) 并记录诊断', async () => {
  const openPage = async (): Promise<WaaPageHost> => {
    throw new Error('browser-missing');
  };
  const vm = new WaaVm({ openPage });
  try {
    await assert.rejects(
      () =>
        vm.init({
          scriptDigest: 'digest-7',
          interpreterSource: fakeInterpreter,
          entryGlobal: FAKE_ENTRY,
          bytecode: 'bytecode',
          flags: flags(),
        }),
      (error: unknown) => {
        assert.ok(error instanceof GatewayFailure);
        assert.equal(error.status, 502);
        assert.equal(error.message, 'WAA 浏览器环境启动失败。');
        return true;
      },
    );
    assert.ok(vm.diagnosticsText().includes('[init/host] Error: browser-missing'));
  } finally {
    vm.shutdown();
  }
});
