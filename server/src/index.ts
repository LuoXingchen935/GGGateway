import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { GatewayState } from './core/state.js';
import { GatewayHttpServer } from './http/server.js';
import { RawTrafficStore } from './store/captures.js';
import { InvocationStore } from './store/invocations.js';
import { RuntimeLogStore } from './store/logs.js';
import { ModelQuotaStore } from './store/quota.js';
import { StateFile } from './store/stateFile.js';
import { LogLevel } from './store/types.js';
import { PlaygroundClient } from './upstream/playgroundClient.js';
import { WaaSigner } from './waa/signer.js';

const MAINTENANCE_INTERVAL_MS = 10 * 60_000;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function loadFallbackSiteKey(dataDir: string): string {
  const candidates = [
    process.env.PLAYGROUND_SITE_KEY_FILE,
    join(dataDir, 'playground-site-key.txt'),
    resolve('../shared/config/playground-site-key.txt'),
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate.length === 0 || !existsSync(candidate)) continue;
    const key = readFileSync(candidate, 'utf8').trim();
    if (key.length > 0) return key;
  }
  return process.env.PLAYGROUND_SITE_KEY?.trim() ?? '';
}

async function configureProxy(log: (message: string) => void): Promise<void> {
  const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
  if (!proxy) return;
  try {
    const { ProxyAgent, setGlobalDispatcher } = await import('undici');
    setGlobalDispatcher(new ProxyAgent(proxy));
    log(`已启用出站代理：${new URL(proxy).host}`);
  } catch (error) {
    log(`无法启用出站代理（${messageOf(error)}），请确认已安装 undici。`);
  }
}

async function main(): Promise<void> {
  const dataDir = resolve(process.env.DATA_DIR ?? './data');
  await mkdir(dataDir, { recursive: true });

  const stateFile = new StateFile(join(dataDir, 'state.json'));
  const state = new GatewayState(await stateFile.load(), (preferences) => stateFile.save(preferences));
  const config = () => state.snapshot.config;

  const logs = new RuntimeLogStore(join(dataDir, 'logs'), config);
  const invocations = new InvocationStore(join(dataDir, 'invocations'), config);
  const captures = new RawTrafficStore(join(dataDir, 'captures'), config);
  await captures.load();
  const quota = new ModelQuotaStore(join(dataDir, 'quota.json'));

  process.on('unhandledRejection', (reason) => {
    logs.log('Server', `未处理的异步异常：${messageOf(reason)}`, LogLevel.ERROR);
  });
  await configureProxy((message) => logs.log('Server', message, LogLevel.WARN));

  const envPort = Number.parseInt(process.env.PORT ?? '', 10);
  const port = Number.isInteger(envPort) && envPort >= 1 && envPort <= 65_535 ? envPort : config().port;
  const host = process.env.HOST?.trim() || '0.0.0.0';
  const envApiKey = process.env.GATEWAY_API_KEY?.trim();
  if (envApiKey && envApiKey.length > 0 && envApiKey !== config().apiKey) {
    await state.update(true, (current) => ({ ...current, config: { ...current.config, apiKey: envApiKey } }));
  }

  let upstream: PlaygroundClient | null = null;
  const pauseForRegion = async (message: string): Promise<void> => {
    await state.update(true, (current) => (current.regionPause === null ? { ...current, regionPause: message } : current));
    await upstream?.cancelAllForRegion();
  };
  const envMaxVms = Number.parseInt(process.env.WAA_MAX_VMS ?? '', 10);
  const maxActiveVms = Number.isInteger(envMaxVms) && envMaxVms >= 1 ? envMaxVms : undefined;
  const signer = new WaaSigner(state, logs, {
    cacheDir: join(dataDir, 'waa-interpreters'),
    fallbackApiKey: loadFallbackSiteKey(dataDir),
    userAgent: process.env.GATEWAY_USER_AGENT,
    captures,
    onRegionPaused: pauseForRegion,
    maxActiveVms,
  });
  upstream = new PlaygroundClient(state, signer, logs, captures, { onRegionPaused: pauseForRegion });

  const server = new GatewayHttpServer({
    state,
    upstream,
    invocations,
    logs,
    captures,
    quota,
    adminToken: process.env.ADMIN_TOKEN?.trim() || null,
    forgetAccount: (accountId) => signer.forget(accountId),
  });

  server.phase = 'STARTING';
  await server.listen(port, host);
  logs.log('Server', `HTTP 服务已启动：http://${host}:${port}（管理面板 /admin）`);
  logs.log('Server', `网关 API Key：${config().apiKey}`);
  console.log(`[gateway] listening on http://${host}:${port}`);
  console.log(`[gateway] API key: ${config().apiKey}`);
  if (!process.env.ADMIN_TOKEN) console.log('[gateway] admin panel: use the API key above as the admin token');

  upstream.enable();
  await state.pruneExpiredCooldowns();
  try {
    await upstream.refreshAll();
  } catch (error) {
    logs.log('Upstream', `模型目录加载失败：${messageOf(error)}`, LogLevel.WARN);
  }
  server.phase = 'RUNNING';
  logs.log('Server', `网关已就绪，账号 ${state.snapshot.accounts.length} 个`);

  const maintenance = setInterval(() => {
    void (async () => {
      await state.pruneExpiredCooldowns();
      await invocations.prune();
      await logs.prune();
      await captures.prune();
    })().catch((error: unknown) => logs.log('Server', `定期维护失败：${messageOf(error)}`, LogLevel.WARN));
  }, MAINTENANCE_INTERVAL_MS);
  maintenance.unref();

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(maintenance);
    setTimeout(() => process.exit(0), 5_000).unref();
    logs.log('Server', `收到 ${signal}，正在停止服务`);
    void (async () => {
      try {
        server.phase = 'STOPPED';
        await upstream?.stop();
        signer.stop();
        await server.stop();
        logs.log('Server', '服务已停止');
      } catch (error) {
        console.error(`[gateway] shutdown error: ${messageOf(error)}`);
      } finally {
        process.exit(0);
      }
    })();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error(`[gateway] failed to start: ${messageOf(error)}`);
  process.exit(1);
});
