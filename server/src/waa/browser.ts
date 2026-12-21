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
];

function needsNoSandbox(): boolean {
  return process.getuid?.() === 0 || existsSync('/.dockerenv');
}

let browser: Browser | null = null;
let launching: Promise<Browser> | null = null;
let openPages = 0;

/** 全局只保留一个浏览器实例，各账号共用进程池，每个 VM 只占一个页面。 */
async function ensureBrowser(): Promise<Browser> {
  if (browser !== null && browser.isConnected()) return browser;
  if (launching === null) {
    const args = needsNoSandbox() ? [...BASE_LAUNCH_ARGS, '--no-sandbox'] : BASE_LAUNCH_ARGS;
    launching = chromium
      .launch({ headless: true, args })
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
 * 打开承载解释器的空壳页面：主文档由本地 SHELL_HTML 应答，其余请求全部拦截，解释器不得联网。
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
    context = await instance.newContext({
      ...(options.userAgent ? { userAgent: options.userAgent } : {}),
      locale: 'en-US',
      viewport: { width: 800, height: 600 },
      deviceScaleFactor: 1,
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => options.onPageError(error));
    page.on('console', (message) => {
      if (message.type() === 'error') options.onConsoleError(message.text());
    });
    await context.route('**/*', (route) => {
      const request = route.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        void route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: WaaShellBridge.SHELL_HTML });
        return;
      }
      void route.abort();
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
