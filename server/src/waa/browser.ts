import { existsSync } from 'node:fs';

import { chromium, type Browser, type BrowserContext } from 'playwright';

import { WaaShellBridge } from './protocol.js';

/** 承载解释器的页面宿主：求值表达式并回传可序列化结果。 */
export interface WaaPageHost {
  evaluate(expression: string): Promise<unknown>;
  close(): void;
}

export interface WaaPageOptions {
  url: string;
  userAgent?: string;
  /** 页面未捕获异常与未处理拒绝。 */
  onPageError(error: unknown): void;
  /** 页面 console.error 输出。 */
  onConsoleError(text: string): void;
}

export type WaaPageFactory = (options: WaaPageOptions) => Promise<WaaPageHost>;

/** 低内存主机上更稳的启动参数：共享内存走临时文件、关闭后台联网与扩展。 */
const BASE_LAUNCH_ARGS = [
  '--disable-dev-shm-usage',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-extensions',
  '--disable-sync',
  '--disable-features=Translate,MediaRouter,OptimizationHints',
  '--metrics-recording-only',
  '--mute-audio',
  '--no-first-run',
  '--no-default-browser-check',
  '--password-store=basic',
  // 无 GPU 时仍保留软件 WebGL，避免解释器能力探测落空。
  '--enable-unsafe-swiftshader',
  '--use-angle=swiftshader',
  '--ignore-gpu-blocklist',
  // 抹掉自动化标志：navigator.webdriver 会让 WAA 判定为非真实浏览器。
  '--disable-blink-features=AutomationControlled',
];

function needsNoSandbox(): boolean {
  return process.getuid?.() === 0 || existsSync('/.dockerenv');
}

let browser: Browser | null = null;
let launching: Promise<Browser> | null = null;
let openPages = 0;
let cachedUserAgent: string | null = null;

/** 全局只保留一个浏览器实例，各账号共用进程池，每个 VM 只占一个页面。 */
async function ensureBrowser(): Promise<Browser> {
  if (browser !== null && browser.isConnected()) return browser;
  if (launching === null) {
    const args = needsNoSandbox() ? [...BASE_LAUNCH_ARGS, '--no-sandbox'] : BASE_LAUNCH_ARGS;
    launching = chromium
      // 完整 Chromium 的新无头模式：带 window.chrome、插件与 PDF 视图，headless shell 缺少这些能力。
      .launch({ channel: 'chromium', headless: true, args })
      .then((launched) => {
        launched.on('disconnected', () => {
          if (browser === launched) browser = null;
        });
        browser = launched;
        return launched;
      })
      .finally(() => {
        launching = null;
      });
  }
  return launching;
}

/**
 * 页面与上游请求共用的 UA：显式配置优先，否则按实际浏览器版本生成桌面 Chrome UA。
 * 默认 UA 声称 Android 手机而宿主是 Linux 桌面，UA-CH、platform、触摸点数全都对不上，会被 WAA 判为伪造环境。
 */
export async function resolveBrowserUserAgent(configured?: string): Promise<string> {
  const explicit = configured?.trim();
  if (explicit !== undefined && explicit.length > 0) return explicit;
  if (cachedUserAgent !== null) return cachedUserAgent;
  const instance = await ensureBrowser();
  const major = instance.version().split('.')[0] ?? '';
  cachedUserAgent =
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
    `Chrome/${major}.0.0.0 Safari/537.36`;
  return cachedUserAgent;
}

/** 由 UA 推导 Client Hints，避免 navigator.userAgentData 仍报 HeadlessChrome 品牌。 */
function clientHintMetadata(userAgent: string): {
  brands: Array<{ brand: string; version: string }>;
  fullVersionList: Array<{ brand: string; version: string }>;
  fullVersion: string;
  platform: string;
  platformVersion: string;
  architecture: string;
  bitness: string;
  model: string;
  mobile: boolean;
  uaFullVersion: string;
} {
  const match = /Chrome\/(\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(userAgent);
  const major = match?.[1] ?? '0';
  const fullVersion = match ? `${match[1]}.${match[2]}.${match[3]}.${match[4]}` : '0.0.0.0';
  const isAndroid = /Android/.test(userAgent);
  return {
    brands: [
      { brand: 'Chromium', version: major },
      { brand: 'Google Chrome', version: major },
      { brand: 'Not?A_Brand', version: '24' },
    ],
    fullVersionList: [
      { brand: 'Chromium', version: fullVersion },
      { brand: 'Google Chrome', version: fullVersion },
      { brand: 'Not?A_Brand', version: '24.0.0.0' },
    ],
    fullVersion,
    platform: isAndroid ? 'Android' : /Windows/.test(userAgent) ? 'Windows' : /Mac OS X/.test(userAgent) ? 'macOS' : 'Linux',
    platformVersion: isAndroid ? '10' : '10.0.0',
    architecture: isAndroid ? '' : 'x86',
    bitness: isAndroid ? '' : '64',
    model: '',
    mobile: /Mobile/.test(userAgent),
    uaFullVersion: fullVersion,
  };
}

function navigatorPlatform(userAgent: string): string {
  if (/Android/.test(userAgent)) return 'Linux armv8l';
  if (/Windows/.test(userAgent)) return 'Win32';
  if (/Mac OS X/.test(userAgent)) return 'MacIntel';
  return 'Linux x86_64';
}

/** 没有页面时关闭浏览器释放内存，下次签名再按需拉起。 */
async function releaseBrowserIfIdle(): Promise<void> {
  if (openPages > 0 || browser === null) return;
  const idle = browser;
  browser = null;
  try {
    await idle.close();
  } catch {
    // 浏览器可能已自行退出。
  }
}

/**
 * 打开承载解释器的空壳页面：主文档由本地兼容壳 HTML 应答，其余请求按兼容壳三态决策处理。
 * 同源 bscframe 子帧回合成 HTML（否则子帧加载失败会变成不透明源，解释器访问其文档即抛 SecurityError），
 * 其余请求回 204 空响应，解释器不得联网。
 * 页面源为 https 站点，因此 isSecureContext、crypto.subtle 等能力与 Android WebView 一致。
 */
export async function openWaaPage(options: WaaPageOptions): Promise<WaaPageHost> {
  // 先占位再取浏览器，避免与空闲回收并发时拿到正在关闭的实例。
  openPages += 1;
  let closed = false;
  let context: BrowserContext | null = null;
  const close = (): void => {
    if (closed) return;
    closed = true;
    const current = context;
    context = null;
    void Promise.resolve(current ? current.close() : undefined)
      .catch(() => undefined)
      .finally(() => {
        openPages = Math.max(0, openPages - 1);
        void releaseBrowserIfIdle();
      });
  };
  try {
    const instance = await ensureBrowser();
    const pageUserAgent = await resolveBrowserUserAgent(options.userAgent);
    context = await instance.newContext({
      userAgent: pageUserAgent,
      locale: 'en-US',
      viewport: { width: 800, height: 600 },
      deviceScaleFactor: 1,
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    await context.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false, configurable: true });
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setUserAgentOverride', {
      userAgent: pageUserAgent,
      acceptLanguage: 'en-US',
      platform: navigatorPlatform(pageUserAgent),
      userAgentMetadata: clientHintMetadata(pageUserAgent),
    });
    page.on('pageerror', (error) => options.onPageError(error));
    page.on('console', (message) => {
      if (message.type() === 'error') options.onConsoleError(message.text());
    });
    const shellUrl = new URL(options.url);
    await context.route('**/*', (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const isMainFrame = request.isNavigationRequest() && request.frame() === page.mainFrame();
      if (isMainFrame && url.href === shellUrl.href) {
        void route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: WaaShellBridge.COMPATIBILITY_SHELL_HTML,
        });
        return;
      }
      const decision = WaaShellBridge.classifyCompatibilityShellRequest({
        scheme: url.protocol.replace(/:$/, ''),
        host: url.hostname || null,
        port: url.port === '' ? -1 : Number(url.port),
        userInfo: url.username !== '' || url.password !== '' ? `${url.username}:${url.password}` : null,
        path: url.pathname,
        method: request.method(),
        isForMainFrame: isMainFrame,
        acceptHeader: request.headers()['accept'] ?? null,
      });
      if (decision === 'PASS_LOCAL') {
        void route.continue().catch(() => undefined);
        return;
      }
      if (decision === 'SYNTHETIC_SANDBOX_HTML') {
        void route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          headers: WaaShellBridge.SANDBOX_FRAME_HEADERS,
          body: WaaShellBridge.SANDBOX_FRAME_HTML,
        });
        return;
      }
      void route.fulfill({
        status: 204,
        contentType: 'text/plain; charset=utf-8',
        headers: { 'Cache-Control': 'no-store' },
        body: '',
      });
    });
    await page.routeWebSocket('**/*', (socket) => socket.close());
    await page.goto(options.url, { waitUntil: 'load' });
    return {
      evaluate: (expression: string) => page.evaluate(expression),
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
