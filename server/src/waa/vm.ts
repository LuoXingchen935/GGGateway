import { GatewayFailure } from '../core/errors.js';
import { chatUrl } from '../core/playground.js';
import { openWaaPage, type WaaPageFactory, type WaaPageHost } from './browser.js';
import { WaaShellBridge, type WaaBootstrapFlags } from './protocol.js';

/** 外层求值超时：解释器内部已有 15 秒回调超时，这里只兜底。 */
const EVALUATION_TIMEOUT_MS = 20_000;

/** 关闭前等待解释器释放资源的上限，超时直接关页面。 */
const SHUTDOWN_TIMEOUT_MS = 2_000;

/** 诊断条目上限与单条文本上限，避免解释器异常刷爆内存或日志。 */
const MAX_DIAGNOSTICS = 24;
const DIAGNOSTIC_TEXT_LIMIT = 300;

/** 解释器可能依赖的浏览器能力，仅用于诊断缺失项。 */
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
type DiagnosticSource = 'host' | 'page' | 'console' | 'missing' | 'env';

interface WaaVmDiagnostic {
  stage: WaaVmStage;
  source: DiagnosticSource;
  text: string;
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

/** 解释器固定文案到错误码的映射；用包含匹配，兼容桥接层给消息加的前缀。 */
const SCRIPT_FAILURE_MARKERS: ReadonlyArray<readonly [string, string]> = [
  ['WAA VM 初始化超时', 'initTimeout'],
  ['WAA snapshot 计算超时', 'signTimeout'],
  ['缺少 WAA 全局入口名', 'entry'],
  ['WAA 解释器源码为空', 'source'],
  ['WAA 解释器未返回 snapshot 函数', 'snapshot'],
  ['WAA VM 尚未就绪', 'notReady'],
  ['签名函数已失效', 'expired'],
  ['签名结果格式无效', 'invalid'],
  ['WAA 解释器未暴露初始化函数', 'initializer'],
];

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
    if (typeof message === 'string') {
      for (const [marker, code] of SCRIPT_FAILURE_MARKERS) {
        if (message.includes(marker)) {
          info.code = code;
          break;
        }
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

/** 能力探测表达式：返回缺失能力与解释器会看到的 UA。 */
function probeExpression(): string {
  return `(function () {
  const names = ${JSON.stringify(PROBED_CAPABILITIES)};
  const missing = [];
  for (const name of names) {
    let available = true;
    try {
      let current = window;
      for (const part of name.split(".")) {
        if (current === null || current === undefined) {
          available = false;
          break;
        }
        current = current[part];
      }
      if (typeof current === "undefined") available = false;
    } catch (_) {
      available = false;
    }
    if (!available) missing.push(name);
  }
  try {
    if (!document.createElement("canvas").getContext("2d")) missing.push('canvas.getContext("2d")');
  } catch (_) {
    missing.push('canvas.getContext("2d")');
  }
  return { missing: missing, userAgent: navigator.userAgent };
})()`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

/**
 * 承载 WAA 解释器的空壳 VM，对应 Android 的空壳 WebView + evaluateJavascript。
 * 宿主默认是无头 Chromium 页面，测试可注入替身。
 */
export class WaaVm {
  private readonly url: string;
  private readonly userAgent: string | undefined;
  private readonly openPage: WaaPageFactory;
  private readonly diagnostics: WaaVmDiagnostic[] = [];
  private host: WaaPageHost | null = null;
  private isClosed = false;
  private stage: WaaVmStage = 'shell';

  constructor(options?: { url?: string; userAgent?: string; openPage?: WaaPageFactory }) {
    this.url = options?.url ?? chatUrl(0);
    this.userAgent = options?.userAgent;
    this.openPage = options?.openPage ?? openWaaPage;
  }

  get closed(): boolean {
    return this.isClosed;
  }

  /** 供调用方写入运行日志的诊断文本：异常摘要、缺失能力与运行环境，不含解释器源码。 */
  diagnosticsText(): string {
    return this.diagnostics.map((entry) => `[${entry.stage}/${entry.source}] ${entry.text}`).join(' | ');
  }

  async init(params: {
    scriptDigest: string;
    interpreterSource: string;
    entryGlobal: string;
    bytecode: string;
    flags: WaaBootstrapFlags;
  }): Promise<void> {
    this.stage = 'init';
    const host = await this.ensureHost();
    const expression = WaaShellBridge.initVmExpression(
      params.scriptDigest,
      params.interpreterSource,
      params.entryGlobal,
      params.bytecode,
      params.flags,
    );
    await this.evaluate(host, expression, 'WAA VM 初始化超时（20 秒）');
  }

  async snapshot(digest: string, promptSample: string): Promise<string> {
    this.stage = 'snapshot';
    const host = this.host;
    if (this.isClosed || host === null) {
      throw new GatewayFailure(502, describeScriptFailure('notReady', '', 0, 0));
    }
    const result = await this.evaluate(host, WaaShellBridge.snapshotExpression(digest, promptSample), 'WAA snapshot 计算超时（20 秒）');
    const proof = readProperty(result, 'proof');
    if (typeof proof !== 'string') {
      throw new GatewayFailure(502, describeScriptFailure('invalid', '', 0, 0));
    }
    return proof;
  }

  shutdown(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    const host = this.host;
    this.host = null;
    if (host === null) return;
    const releasing = Promise.resolve()
      .then(() => host.evaluate(WaaShellBridge.SHUTDOWN_EXPRESSION))
      .catch(() => undefined);
    void Promise.race([releasing, delay(SHUTDOWN_TIMEOUT_MS)]).finally(() => host.close());
  }

  private record(source: DiagnosticSource, text: string): void {
    this.diagnostics.push({ stage: this.stage, source, text });
    if (this.diagnostics.length > MAX_DIAGNOSTICS) this.diagnostics.shift();
  }

  private async ensureHost(): Promise<WaaPageHost> {
    if (this.isClosed) {
      throw new GatewayFailure(502, describeScriptFailure('notReady', '', 0, 0));
    }
    if (this.host !== null) return this.host;
    let host: WaaPageHost;
    try {
      host = await this.openPage({
        url: this.url,
        userAgent: this.userAgent,
        onPageError: (error) => this.record('page', describeValue(error)),
        onConsoleError: (text) => this.record('console', text),
      });
    } catch (error) {
      this.record('host', describeValue(error));
      throw new GatewayFailure(502, 'WAA 浏览器环境启动失败。');
    }
    if (this.isClosed) {
      host.close();
      throw new GatewayFailure(502, describeScriptFailure('notReady', '', 0, 0));
    }
    this.host = host;
    await this.probe(host);
    return host;
  }

  /** 记录解释器可能用到但当前页面缺失的能力，以及会被指纹脚本看到的 UA。 */
  private async probe(host: WaaPageHost): Promise<void> {
    try {
      const result = await host.evaluate(probeExpression());
      const missing = readProperty(result, 'missing');
      if (Array.isArray(missing)) {
        const names = missing.filter((item): item is string => typeof item === 'string');
        if (names.length > 0) this.record('missing', `缺失能力：${names.join('、')}`);
      }
      const userAgent = readProperty(result, 'userAgent');
      if (typeof userAgent === 'string') this.record('env', `navigator.userAgent=${userAgent}`);
    } catch (error) {
      this.record('host', describeValue(error));
    }
  }

  private async evaluate(host: WaaPageHost, expression: string, timeoutMessage: string): Promise<unknown> {
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(host.evaluate(expression));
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
