import assert from 'node:assert/strict';
import test from 'node:test';

import { GatewayFailure } from '../src/core/errors.js';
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

function flags(): { ids: number[]; buckets: number[]; persistedToken: string | null } {
  return { ids: [], buckets: [], persistedToken: null };
}

test('init 后 snapshot 返回以 !fake: 开头的 proof，binding 为 { content }', async () => {
  const vm = new WaaVm();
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
  const vm = new WaaVm();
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
  const vm = new WaaVm();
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
  const vm = new WaaVm();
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

test('诊断文本包含解释器看到的 UA', () => {
  const vm = new WaaVm();
  try {
    assert.ok(vm.diagnosticsText().includes('navigator.userAgent='));
  } finally {
    vm.shutdown();
  }
});
