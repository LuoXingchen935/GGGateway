import { webcrypto } from 'node:crypto';

import { JSDOM, type DOMWindow } from 'jsdom';

import { GatewayFailure } from '../core/errors.js';
import { chatUrl } from '../core/playground.js';
import { WaaShellBridge, type WaaBootstrapFlags } from './protocol.js';

/** 外层求值超时：解释器内部已有 15 秒回调超时，这里只兜底。 */
const EVALUATION_TIMEOUT_MS = 20_000;

/** 允许跨 JS 桥回传的内置异常名（对应 ScriptDiagnostics.kt）。 */
const SCRIPT_ERROR_NAMES = new Set<string>([
  'Error',
  'TypeError',
  'SyntaxError',
  'ReferenceError',
  'RangeError',
  'EvalError',
  'URIError',
  'SecurityError',
  'InvalidStateError',
  'NotSupportedError',
]);

interface ScriptFailureInfo {
  code: string;
  name: string;
  line: number;
  column: number;
}

function readProperty(target: unknown, key: string): unknown {
  if (target === null || target === undefined) return undefined;
  return (target as Record<string, unknown>)[key];
}

/** 只提取安全信息：固定错误码、白名单异常名与数字位置，不透出原始 message。 */
function readScriptFailure(error: unknown): ScriptFailureInfo {
  const info: ScriptFailureInfo = { code: 'exception', name: '', line: 0, column: 0 };
  try {
    const message = readProperty(error, 'message');
    switch (message) {
      case 'WAA VM 初始化超时':
        info.code = 'initTimeout';
        break;
      case 'WAA snapshot 计算超时':
        info.code = 'signTimeout';
        break;
      case '缺少 WAA 全局入口名':
        info.code = 'entry';
        break;
      case 'WAA 解释器源码为空':
        info.code = 'source';
        break;
      case 'WAA 解释器未返回 snapshot 函数':
        info.code = 'snapshot';
        break;
      case 'WAA VM 尚未就绪':
        info.code = 'notReady';
        break;
      case '签名函数已失效':
        info.code = 'expired';
        break;
      case '签名结果格式无效':
        info.code = 'invalid';
        break;
      default:
        if (typeof message === 'string' && message.startsWith('WAA 解释器未暴露初始化函数:')) {
          info.code = 'initializer';
        }
    }
    const name = readProperty(error, 'name');
    if (typeof name === 'string' && SCRIPT_ERROR_NAMES.has(name)) info.name = name;
    for (const key of ['line', 'column'] as const) {
      const numeric = readProperty(error, key);
      if (typeof numeric === 'number' && Number.isSafeInteger(numeric) && numeric > 0) info[key] = numeric;
    }
  } catch {
    // 抛出的值可能为 null 或带恶意 getter，忽略。
  }
  return info;
}

/** 对应 ScriptDiagnostics.describe。 */
function describeScriptFailure(code: string, name: string, line: number, column: number): string {
  switch (code) {
    case 'initTimeout':
    case 'signTimeout':
      return '脚本回调超时（15 秒）';
    case 'entry':
      return '缺少 WAA 全局入口名';
    case 'source':
      return 'WAA 解释器源码为空';
    case 'snapshot':
      return 'WAA 解释器未提供签名函数';
    case 'notReady':
      return 'WAA VM 尚未就绪';
    case 'initializer':
      return 'WAA 解释器未提供初始化函数';
    case 'expired':
      return '签名函数已失效';
    case 'invalid':
      return '签名结果格式无效';
    default: {
      let description = 'JavaScript 异常';
      if (SCRIPT_ERROR_NAMES.has(name)) description += ` ${name}`;
      if (line > 0) {
        description += `，第 ${line} 行`;
        if (column > 0) description += `第 ${column} 列`;
      }
      return description;
    }
  }
}

/** 补齐 jsdom 窗口缺失的浏览器全局；不注入 fetch / XMLHttpRequest，解释器不得联网。 */
function injectBrowserGlobals(window: DOMWindow): void {
  const globals = window as unknown as Record<string, unknown>;
  if (typeof globals.TextEncoder === 'undefined') globals.TextEncoder = TextEncoder;
  if (typeof globals.TextDecoder === 'undefined') globals.TextDecoder = TextDecoder;
  if (typeof globals.crypto === 'undefined') globals.crypto = webcrypto;
  if (typeof globals.structuredClone === 'undefined') globals.structuredClone = structuredClone;
}

/** 用 jsdom 承载 WAA 解释器，对应 Android 的空壳 WebView + evaluateJavascript。 */
export class WaaVm {
  private readonly dom: JSDOM;
  private isClosed = false;
  private scriptDigest: string | null = null;

  constructor(options?: { url?: string }) {
    this.dom = new JSDOM(WaaShellBridge.SHELL_HTML, {
      url: options?.url ?? chatUrl(0),
      runScripts: 'dangerously',
      pretendToBeVisual: true,
    });
    injectBrowserGlobals(this.dom.window);
  }

  get closed(): boolean {
    return this.isClosed;
  }

  async init(params: {
    scriptDigest: string;
    interpreterSource: string;
    entryGlobal: string;
    bytecode: string;
    flags: WaaBootstrapFlags;
  }): Promise<void> {
    const expression = WaaShellBridge.initVmExpression(
      params.scriptDigest,
      params.interpreterSource,
      params.entryGlobal,
      params.bytecode,
      params.flags,
    );
    await this.evaluate(expression, 'WAA VM 初始化超时（20 秒）');
    const digest = readProperty(this.dom.window, '__waaScriptDigest');
    this.scriptDigest = typeof digest === 'string' ? digest : null;
  }

  async snapshot(digest: string, promptSample: string): Promise<string> {
    const result = await this.evaluate(WaaShellBridge.snapshotExpression(digest, promptSample), 'WAA snapshot 计算超时（20 秒）');
    const proof = readProperty(result, 'proof');
    if (typeof proof !== 'string') {
      throw new GatewayFailure(502, describeScriptFailure('invalid', '', 0, 0));
    }
    return proof;
  }

  shutdown(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    try {
      this.dom.window.eval(WaaShellBridge.SHUTDOWN_EXPRESSION);
    } catch {
      // 解释器可能已失效。
    }
    try {
      this.dom.window.close();
    } catch {
      // 窗口可能已关闭。
    }
  }

  private async evaluate(expression: string, timeoutMessage: string): Promise<unknown> {
    if (this.isClosed) {
      throw new GatewayFailure(502, describeScriptFailure('notReady', '', 0, 0));
    }
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(this.dom.window.eval(expression));
    } catch (error) {
      throw this.toFailure(error);
    }
    // 防止超时后解释器 Promise 再拒绝时出现未处理拒绝。
    pending.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new GatewayFailure(502, timeoutMessage)), EVALUATION_TIMEOUT_MS);
      });
      return await Promise.race([pending, timeout]);
    } catch (error) {
      throw this.toFailure(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private toFailure(error: unknown): GatewayFailure {
    if (error instanceof GatewayFailure) return error;
    const info = readScriptFailure(error);
    return new GatewayFailure(502, describeScriptFailure(info.code, info.name, info.line, info.column));
  }
}
