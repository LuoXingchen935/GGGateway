import { webcrypto } from 'node:crypto';

import { JSDOM, VirtualConsole, type DOMWindow } from 'jsdom';

import { GatewayFailure } from '../core/errors.js';
import { chatUrl } from '../core/playground.js';
import { WaaShellBridge, type WaaBootstrapFlags } from './protocol.js';

/** 外层求值超时：解释器内部已有 15 秒回调超时，这里只兜底。 */
const EVALUATION_TIMEOUT_MS = 20_000;

/** 诊断条目上限与单条文本上限，避免解释器异常刷爆内存或日志。 */
const MAX_DIAGNOSTICS = 24;
const DIAGNOSTIC_TEXT_LIMIT = 300;

/** 解释器可能依赖、jsdom 未必提供的浏览器能力，仅用于诊断缺失项。 */
const PROBED_CAPABILITIES = [
  'isSecureContext',
  'crypto.subtle',
  'matchMedia',
  'requestIdleCallback',
  'MessageChannel',
  'ResizeObserver',
  'IntersectionObserver',
  'PerformanceObserver',
  'document.fonts',
  'indexedDB',
  'Worker',
  'OffscreenCanvas',
  'WebGLRenderingContext',
  'AudioContext',
  'CSS',
  'PointerEvent',
  'createImageBitmap',
  'visualViewport',
  'URL.createObjectURL',
] as const;

type WaaVmStage = 'shell' | 'init' | 'snapshot';
type DiagnosticSource = 'jsdom' | 'window' | 'rejection' | 'missing' | 'env';

interface WaaVmDiagnostic {
  stage: WaaVmStage;
  source: DiagnosticSource;
  text: string;
}

/**
 * jsdom 窗口不会派发 unhandledrejection，解释器内部未处理的异步异常只会冒到进程级。
 * 这里按时间缓存最近若干条，由各 VM 在失败时按自身求值起点认领。
 */
const recentRejections: Array<{ at: number; text: string }> = [];
let rejectionHookInstalled = false;

function installRejectionHook(): void {
  if (rejectionHookInstalled) return;
  rejectionHookInstalled = true;
  process.on('unhandledRejection', (reason: unknown) => {
    recentRejections.push({ at: Date.now(), text: describeValue(reason) });
    if (recentRejections.length > MAX_DIAGNOSTICS) recentRejections.shift();
  });
}

/** 只保留异常名与消息摘要，不含解释器源码；跨 realm 异常不能依赖 instanceof。 */
function describeValue(value: unknown): string {
  let text: string;
  try {
    if (value === null || value === undefined) {
      text = String(value);
    } else if (typeof value === 'object') {
      const name = readProperty(value, 'name');
      const message = readProperty(value, 'message');
      const label = typeof name === 'string' && name.length > 0 ? name : 'Error';
      text = typeof message === 'string' ? `${label}: ${message}` : `${label}: ${String(value)}`;
    } else {
      text = String(value);
    }
  } catch {
    text = '无法读取的异常值';
  }
  return text.length > DIAGNOSTIC_TEXT_LIMIT ? `${text.slice(0, DIAGNOSTIC_TEXT_LIMIT)}…` : text;
}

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
      return '初始化回调超时（15 秒）';
    case 'signTimeout':
      return '快照回调超时（15 秒）';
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
  private readonly diagnostics: WaaVmDiagnostic[] = [];
  private isClosed = false;
  private scriptDigest: string | null = null;
  private stage: WaaVmStage = 'shell';
  private lastEvaluationAt = 0;

  constructor(options?: { url?: string }) {
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', (error: unknown) => this.record('jsdom', describeValue(error)));
    this.dom = new JSDOM(WaaShellBridge.SHELL_HTML, {
      url: options?.url ?? chatUrl(0),
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      virtualConsole,
    });
    installRejectionHook();
    const listeners = this.dom.window as unknown as {
      addEventListener(type: string, handler: (event: unknown) => void): void;
    };
    listeners.addEventListener('error', (event: unknown) => {
      this.record('window', describeValue(readProperty(event, 'error') ?? readProperty(event, 'message')));
    });
    listeners.addEventListener('unhandledrejection', (event: unknown) => {
      this.record('window', describeValue(readProperty(event, 'reason')));
    });
    injectBrowserGlobals(this.dom.window);
    this.probeCapabilities();
  }

  get closed(): boolean {
    return this.isClosed;
  }

  /** 供调用方写入运行日志的诊断文本：异常摘要、缺失能力与运行环境，不含解释器源码。 */
  diagnosticsText(): string {
    const lines = this.diagnostics.map((entry) => `[${entry.stage}/${entry.source}] ${entry.text}`);
    for (const rejection of recentRejections) {
      if (rejection.at >= this.lastEvaluationAt) lines.push(`[${this.stage}/rejection] ${rejection.text}`);
    }
    return lines.join(' | ');
  }

  async init(params: {
    scriptDigest: string;
    interpreterSource: string;
    entryGlobal: string;
    bytecode: string;
    flags: WaaBootstrapFlags;
  }): Promise<void> {
    this.stage = 'init';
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
    this.stage = 'snapshot';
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

  private record(source: DiagnosticSource, text: string): void {
    this.diagnostics.push({ stage: this.stage, source, text });
    if (this.diagnostics.length > MAX_DIAGNOSTICS) this.diagnostics.shift();
  }

  /** 记录解释器可能用到但当前窗口缺失的能力，以及会被指纹脚本看到的 UA。 */
  private probeCapabilities(): void {
    const missing: string[] = [];
    for (const capability of PROBED_CAPABILITIES) {
      let available = false;
      try {
        available = this.dom.window.eval(`typeof ${capability} !== "undefined"`) === true;
      } catch {
        available = false;
      }
      if (!available) missing.push(capability);
    }
    let canvas2d = false;
    try {
      canvas2d =
        this.dom.window.eval('(function () { try { return !!document.createElement("canvas").getContext("2d"); } catch (_) { return false; } })()') ===
        true;
    } catch {
      canvas2d = false;
    }
    if (!canvas2d) missing.push('canvas.getContext("2d")');
    if (missing.length > 0) this.record('missing', `缺失能力：${missing.join('、')}`);
    try {
      const userAgent = this.dom.window.eval('navigator.userAgent');
      if (typeof userAgent === 'string') this.record('env', `navigator.userAgent=${userAgent}`);
    } catch {
      // 读取 UA 失败不影响主流程。
    }
  }

  private async evaluate(expression: string, timeoutMessage: string): Promise<unknown> {
    if (this.isClosed) {
      throw new GatewayFailure(502, describeScriptFailure('notReady', '', 0, 0));
    }
    this.lastEvaluationAt = Date.now();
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
