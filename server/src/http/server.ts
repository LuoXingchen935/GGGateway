import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { ArgumentError, boolean, get, integer, isObject, items, parseJson, present, takeUtf16Safe, text, type Json, type JsonValue } from '../core/json.js';
import { ClientDisconnected, clientError, GatewayFailure } from '../core/errors.js';
import { Playground } from '../core/playground.js';
import { LocalApiKey, type GatewayState } from '../core/state.js';
import { API_PROTOCOL_LABEL, inferProtocol, type ApiProtocol } from '../core/types.js';
import { DiagnosticRedaction } from '../core/redaction.js';
import { Catalog } from '../protocol/catalog.js';
import { convertRequest, ThoughtSignatures } from '../protocol/request.js';
import { DELIVERY_LABEL, ResponseConversion, type Delivery, type OutputEvent } from '../protocol/response.js';
import { encodeWire } from '../protocol/wireEncoder.js';
import type { GenerationChunk } from '../protocol/wireDecoder.js';
import { capturedJson, RequestCapture, type CapturedTraffic, type RawTrafficStore } from '../store/captures.js';
import { InvocationTrace, type InvocationStore } from '../store/invocations.js';
import type { RuntimeLogStore } from '../store/logs.js';
import type { ModelQuotaStore } from '../store/quota.js';
import { DELIVERY_ONE_LABEL, InvocationStatus, LogLevel, newInvocationRecord, type InvocationStatus as Status } from '../store/types.js';
import { isAbortError, type PlaygroundClient } from '../upstream/playgroundClient.js';
import { handleAdmin } from './admin.js';
import { canonicalPath, parseGeminiAction } from './routes.js';

const BODY_LIMIT = 32 * 1024 * 1024;
const BODY_TIMEOUT_MS = 30_000;
const KEEPALIVE_INTERVAL_MS = 25_000;
const WRITE_TIMEOUT_MS = 30_000;

export interface GatewayDeps {
  state: GatewayState;
  upstream: PlaygroundClient;
  invocations: InvocationStore;
  logs: RuntimeLogStore;
  captures: RawTrafficStore;
  quota: ModelQuotaStore;
  adminToken: string | null;
  forgetAccount(accountId: string): void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

function diagnosticField(value: string, limit: number): string {
  let out = '';
  for (const char of DiagnosticRedaction.sanitize(takeUtf16Safe(value, limit * 2))) {
    if (!isControl(char.codePointAt(0) ?? 0)) out += char;
  }
  return takeUtf16Safe(out, limit);
}

function headerValues(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function isTerminalEvent(protocol: ApiProtocol, body: JsonValue): boolean {
  if (!isObject(body)) return false;
  if (protocol === 'GEMINI') {
    const candidates = items(get(body, 'candidates'));
    const first = candidates[0];
    const finish = first !== undefined ? text(get(first, 'finishReason')) : null;
    const blockReason = text(get(get(body, 'promptFeedback'), 'blockReason'));
    return (finish !== null && finish.trim().length > 0) || (blockReason !== null && blockReason.trim().length > 0);
  }
  const choices = items(get(body, 'choices'));
  const finish = choices[0] !== undefined ? text(get(choices[0], 'finish_reason')) : null;
  return finish !== null && finish.trim().length > 0;
}

const TIMEOUT = Symbol('timeout');
type QueueResult<T> = T | null | typeof TIMEOUT;

class AsyncQueue<T> {
  private readonly items: T[] = [];
  private closed = false;
  private readonly takers: Array<{ resolve: (value: QueueResult<T>) => void; timer: ReturnType<typeof setTimeout> | null }> = [];
  private readonly pushers: Array<() => void> = [];

  constructor(private readonly capacity: number) {}

  async push(item: T): Promise<void> {
    while (!this.closed && this.items.length >= this.capacity) {
      await new Promise<void>((resolve) => this.pushers.push(resolve));
    }
    if (this.closed) return;
    const taker = this.takers.shift();
    if (taker) {
      this.deliver(taker, item);
      return;
    }
    this.items.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const taker of this.takers.splice(0)) this.deliver(taker, null);
    for (const pusher of this.pushers.splice(0)) pusher();
  }

  shift(timeoutMs: number = 0): Promise<QueueResult<T>> {
    if (this.items.length > 0) {
      const item = this.items.shift()!;
      this.releaseSpace();
      return Promise.resolve(item);
    }
    if (this.closed) return Promise.resolve(null);
    return new Promise<QueueResult<T>>((resolve) => {
      const taker: { resolve: (value: QueueResult<T>) => void; timer: ReturnType<typeof setTimeout> | null } = { resolve, timer: null };
      if (timeoutMs > 0) {
        taker.timer = setTimeout(() => {
          const index = this.takers.indexOf(taker);
          if (index >= 0) {
            this.takers.splice(index, 1);
            resolve(TIMEOUT);
          }
        }, timeoutMs);
      }
      this.takers.push(taker);
    });
  }

  private deliver(taker: { resolve: (value: QueueResult<T>) => void; timer: ReturnType<typeof setTimeout> | null }, value: T | null): void {
    if (taker.timer) clearTimeout(taker.timer);
    taker.resolve(value);
  }

  private releaseSpace(): void {
    const pusher = this.pushers.shift();
    if (pusher) pusher();
  }
}

export class GatewayHttpServer {
  phase: 'STOPPED' | 'STARTING' | 'RUNNING' = 'STOPPED';
  private readonly server: Server;
  private readonly inFlight = new Set<AbortController>();
  private readonly deps: GatewayDeps;
  private readonly signatures = new ThoughtSignatures();

  constructor(deps: GatewayDeps) {
    this.deps = deps;
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        try {
          if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' }).end('{"error":{"message":"Local gateway error"}}');
          else res.end();
        } catch {
          // 连接已关闭。
        }
      });
    });
    this.server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });
    this.server.headersTimeout = 30_000;
    this.server.requestTimeout = 0;
  }

  /** 实际监听端口（listen 传入 0 时由系统分配）。 */
  get port(): number | null {
    const address = this.server.address();
    return address !== null && typeof address === 'object' ? address.port : null;
  }

  listen(port: number, host: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        this.server.off('error', onError);
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(port, host);
    });
  }

  async stop(): Promise<void> {
    this.phase = 'STOPPED';
    for (const controller of [...this.inFlight]) {
      try {
        controller.abort(new ClientDisconnected());
      } catch {
        // 忽略已中止的控制器。
      }
    }
    this.server.closeIdleConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.on('error', () => undefined);
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://gateway.local');
    } catch {
      this.sendJson(res, 400, { error: { message: 'Bad request' } });
      return;
    }
    let rawPath = url.pathname;
    try {
      rawPath = decodeURIComponent(rawPath);
    } catch {
      // 保留原始路径。
    }
    const query = new Map<string, string>();
    for (const [key, value] of url.searchParams) if (!query.has(key)) query.set(key, value);

    if (rawPath === '/healthz' || rawPath === '/health') {
      this.sendJson(res, 200, { ok: true, phase: this.phase });
      return;
    }
    if (rawPath === '/admin' || rawPath.startsWith('/admin/')) {
      await handleAdmin(this.deps, this, req, res, rawPath, query);
      return;
    }
    await this.handleApi(req, res, rawPath, query);
  }

  private async handleApi(req: IncomingMessage, res: ServerResponse, rawPath: string, query: Map<string, string>): Promise<void> {
    const config = this.deps.state.snapshot.config;
    const path = canonicalPath(rawPath, config.compatibleRoutes);
    const protocol = inferProtocol(path);
    res.setHeader('Cache-Control', 'no-store');
    const origin = headerValues(req.headers.origin)[0];
    if (origin !== undefined) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
    }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', '*, Authorization');
      if (headerValues(req.headers['access-control-request-private-network'])[0]?.trim().toLowerCase() === 'true') {
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      this.validateRequest(req);
      if (!this.validKey(req, query.get('key'), config.apiKey)) throw new GatewayFailure(401, 'Invalid API key');
      if (this.phase !== 'RUNNING') throw new GatewayFailure(503, '本地服务正在启动，正在加载模型目录。');
      const catalog = this.deps.upstream.catalog();
      const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
      if (req.method === 'GET' && (trimmed === '/v1/models' || trimmed === '/v1beta/models')) {
        this.sendJson(res, 200, catalog.list(protocol, query));
        return;
      }
      if (req.method === 'POST' && (path === '/v1/chat/completions' || parseGeminiAction(path) !== null)) {
        await this.invoke(req, res, protocol, path, query, catalog, config);
        return;
      }
      throw new GatewayFailure(404, `Unsupported route: ${req.method ?? ''} ${diagnosticField(rawPath, 256)}`);
    } catch (error) {
      if (error instanceof ClientDisconnected || isAbortError(error)) return;
      const failure = error instanceof GatewayFailure ? error : new GatewayFailure(500, 'Local gateway error');
      if (res.headersSent) {
        res.end();
        return;
      }
      if (failure.retryAfter !== null) res.setHeader('Retry-After', String(failure.retryAfter));
      this.sendJson(res, failure.status, clientError(protocol, failure));
    }
  }

  private validateRequest(req: IncomingMessage): void {
    const declared = Number(headerValues(req.headers['content-length'])[0] ?? '0');
    if (Number.isFinite(declared) && declared > BODY_LIMIT) throw new GatewayFailure(413, '请求体过大。');
    const transferEncoding = headerValues(req.headers['transfer-encoding'])[0]?.toLowerCase();
    if (transferEncoding !== undefined && transferEncoding !== 'chunked') throw new GatewayFailure(400, '仅支持 chunked 传输编码。');
    const expect = headerValues(req.headers.expect)[0]?.toLowerCase();
    if (expect !== undefined && expect !== '100-continue') throw new GatewayFailure(417, '不支持的 Expect 请求头。');
  }

  private validKey(req: IncomingMessage, queryKey: string | undefined, expectedKey: string): boolean {
    const expected = LocalApiKey.normalize(expectedKey);
    if (expected.length === 0) return false;
    const candidates: string[] = [];
    for (const header of headerValues(req.headers.authorization)) {
      if (header.toLowerCase().startsWith('bearer ')) candidates.push(header.slice(7));
    }
    candidates.push(...headerValues(req.headers['x-api-key']), ...headerValues(req.headers['x-goog-api-key']));
    return candidates.some((candidate) => LocalApiKey.matches(expected, candidate)) || LocalApiKey.matches(expected, queryKey);
  }

  private async invoke(
    req: IncomingMessage,
    res: ServerResponse,
    protocol: ApiProtocol,
    path: string,
    query: Map<string, string>,
    catalog: Catalog,
    config: GatewayState['snapshot']['config'],
  ): Promise<void> {
    const { state, upstream, invocations, logs, captures } = this.deps;
    const target = parseGeminiAction(path);
    const requestedDelivery: Delivery | null = target
      ? target.action === 'generateContent'
        ? 'ONE'
        : query.get('alt')?.toLowerCase() === 'sse'
          ? 'SSE'
          : 'JSON_ARRAY'
      : null;
    const acceptsSse = headerValues(req.headers.accept).some((header) => header.split(';')[0]!.trim().toLowerCase() === 'text/event-stream');
    const startedAt = Date.now();
    const trace: InvocationTrace = new InvocationTrace(
      invocations,
      newInvocationRecord({
        id: randomUUID(),
        startedAt,
        method: 'POST',
        path: diagnosticField(path, 256),
        protocol,
        model: diagnosticField(target?.model ?? '', 256),
        delivery: DELIVERY_LABEL[requestedDelivery ?? (acceptsSse ? 'SSE' : 'ONE')],
        status: InvocationStatus.ACTIVE,
      }),
    );

    const capturesOn = state.snapshot.config.saveCaptures;
    let capture: RequestCapture | null = null;
    let response: ResponseConversion | null = null;
    let code = 200;
    let end: Status = InvocationStatus.SUCCESS;
    let errorMessage: string | null = null;
    let clientResponse: string | null = null;
    const controller = new AbortController();
    this.inFlight.add(controller);

    const interrupted = (): void => {
      const stopped = this.phase !== 'RUNNING';
      code = stopped ? 503 : 499;
      end = stopped ? InvocationStatus.ERROR : InvocationStatus.CANCELLED;
      errorMessage = stopped ? '本地服务已停止。' : 'Client disconnected';
    };
    const ensureLive = (): void => {
      if (this.phase !== 'RUNNING') throw new GatewayFailure(503, '本地服务已停止。');
    };
    const onClose = (): void => {
      if (!res.writableFinished) controller.abort(new ClientDisconnected());
    };
    res.on('close', onClose);

    try {
      try {
        if (capturesOn) {
          const headers = Object.entries(req.headers)
            .filter(([name]) => name.toLowerCase() !== 'x-gg-tunnel-origin')
            .map(([name, value]) => `${name}: ${Array.isArray(value) ? value.join(', ') : value ?? ''}`)
            .join('\n');
          capture = new RequestCapture(DiagnosticRedaction.sanitize(headers));
        }
        const request = await this.readRequest(req, capturesOn ? trace.record.id : null);
        const name = target?.model ?? text(get(request, 'model')) ?? `pg-${Playground.BOOTSTRAP_MODEL}`;
        const delivery: Delivery = requestedDelivery ?? (boolean(get(request, 'stream')) === true ? 'SSE' : 'ONE');
        const safeName = diagnosticField(name, 256);
        trace.update((record) => ({ ...record, model: safeName, delivery: DELIVERY_LABEL[delivery] }));
        const spec = catalog.resolve(name);
        if (!spec) throw new GatewayFailure(404, `Unknown model: ${safeName}`);

        const body = convertRequest(protocol, request, spec, this.signatures);
        const search = items(get(body, 'tools')).some((tool) => present(get(tool, 'googleSearch')) !== undefined);
        const wire = encodeWire(body, spec.model.name);
        const thinkingConfig = get(get(body, 'generationConfig'), 'thinkingConfig');
        const thinkingLevel = text(get(thinkingConfig, 'thinkingLevel'));
        const thinkingDisabled = thinkingLevel === null && integer(get(thinkingConfig, 'thinkingBudget')) === 0;
        const safeUpstreamModel = diagnosticField(spec.model.name, 256);
        trace.update((record) => ({
          ...record,
          upstreamModel: safeUpstreamModel,
          thinking: thinkingLevel,
          imageInput: items(get(body, 'contents')).some((content) =>
            items(get(content, 'parts')).some((part) => {
              const mime = text(get(get(part, 'inlineData'), 'mimeType')) ?? text(get(get(part, 'fileData'), 'mimeType'));
              return mime?.startsWith('image/') === true;
            }),
          ),
        }));
        trace.resolved(safeName, safeUpstreamModel, thinkingLevel ?? spec.thinking, thinkingDisabled);

        const conversion = new ResponseConversion(protocol, spec, delivery !== 'ONE', boolean(get(get(request, 'stream_options'), 'include_usage')) ?? true, search, capturesOn, this.signatures);
        response = conversion;
        const generate = (emit: (chunk: GenerationChunk) => Promise<void> | void): Promise<void> =>
          upstream.generate(spec, wire, catalog, trace, capture, emit, controller.signal);

        if (delivery === 'ONE') {
          await generate(async (chunk) => {
            await conversion.accept(chunk, () => undefined);
          });
          ensureLive();
          const payload = conversion.clientResponse();
          if (!payload) throw new GatewayFailure(502, '上游响应为空。');
          if (capturesOn) clientResponse = capturedJson(payload);
          trace.returningBufferedResponse();
          this.sendJson(res, 200, payload);
          trace.observeClientResponse(payload);
          ensureLive();
          conversion.commitSignatures();
        } else {
          const streaming = await this.streamGeneration(res, protocol, delivery, conversion, generate, controller, config.sseKeepalive, capture);
          code = streaming.code;
          errorMessage = streaming.error;
          end = code === 200 ? InvocationStatus.SUCCESS : InvocationStatus.ERROR;
        }
      } catch (error) {
        if (isAbortError(error) || error instanceof ClientDisconnected) throw error;
        ensureLive();
        const failure =
          error instanceof GatewayFailure
            ? error
            : new GatewayFailure(error instanceof ArgumentError ? 400 : 502, messageOf(error).trim().length > 0 ? messageOf(error) : 'Generation failed');
        code = failure.status;
        end = InvocationStatus.ERROR;
        errorMessage = failure.message;
        if (!res.headersSent) {
          if (failure.retryAfter !== null) res.setHeader('Retry-After', String(failure.retryAfter));
          const payload = clientError(protocol, failure);
          if (capturesOn) clientResponse = capturedJson(payload);
          this.sendJson(res, code, payload);
          trace.observeClientResponse(payload);
        }
      }
    } catch (error) {
      if (isAbortError(error) || error instanceof ClientDisconnected) {
        interrupted();
        return;
      }
      throw error;
    } finally {
      res.off('close', onClose);
      this.inFlight.delete(controller);
      const captured = capture;
      try {
        const captureId = captured ? await this.saveCapture(captured, trace.record, code, errorMessage, clientResponse, startedAt) : null;
        await trace.finish(end, code, errorMessage, captureId, response?.groundingSources ?? 0);
        if (end !== InvocationStatus.SUCCESS) {
          logs.log('Request', `[${trace.record.id.slice(0, 6)}] HTTP ${code} ${errorMessage ?? ''}`.trim(), LogLevel.WARN);
        }
      } catch (error) {
        logs.log('Request', `调用记录保存失败：${messageOf(error)}`, LogLevel.WARN);
      }
    }
  }

  private async streamGeneration(
    res: ServerResponse,
    protocol: ApiProtocol,
    delivery: Delivery,
    conversion: ResponseConversion,
    generate: (emit: (chunk: GenerationChunk) => Promise<void> | void) => Promise<void>,
    controller: AbortController,
    keepalive: boolean,
    capture: RequestCapture | null,
  ): Promise<{ code: number; error: string | null }> {
    type Message = { event: OutputEvent } | { failure: GatewayFailure };
    const queue = new AsyncQueue<Message>(32);
    const producer = (async () => {
      try {
        await generate(async (chunk) => {
          await conversion.accept(chunk, async (event) => {
            await queue.push({ event });
          });
        });
      } catch (error) {
        if (!(isAbortError(error) || error instanceof ClientDisconnected)) {
          await queue.push({ failure: error instanceof GatewayFailure ? error : new GatewayFailure(502, messageOf(error) || 'Generation failed') });
        }
      } finally {
        queue.close();
      }
    })();

    let failure: GatewayFailure | null = null;
    let terminalDelivered = false;
    let completed = false;
    let armed = true;
    let wroteAny = false;
    const onClose = (): void => {
      if (res.writableFinished || !armed) return;
      armed = false;
      controller.abort(new ClientDisconnected());
    };
    res.on('close', onClose);

    const ensureLive = (): void => {
      if (this.phase !== 'RUNNING') throw new GatewayFailure(503, '本地服务已停止。');
    };
    const writeEvent = async (event: OutputEvent): Promise<void> => {
      const terminal = delivery === 'SSE' && isTerminalEvent(protocol, event.body);
      const watchRemainingUpstream = terminal && protocol === 'GEMINI';
      if (terminal) {
        ensureLive();
        armed = false;
        res.off('close', onClose);
      }
      const json = JSON.stringify(event.body);
      const frame = delivery === 'SSE' ? `data: ${json}\n\n` : `${wroteAny ? ',' : ''}${json}`;
      wroteAny = true;
      capture?.clientChunk(frame, json);
      await this.writeFrame(res, frame);
      if (terminal) {
        terminalDelivered = true;
        if (watchRemainingUpstream) {
          armed = true;
          res.on('close', onClose);
          ensureLive();
        }
      }
    };

    try {
      const first = await queue.shift();
      if (first !== null && first !== TIMEOUT && 'failure' in first) throw first.failure;
      const immediateFinish: OutputEvent[] = [];
      if (first === null) {
        armed = false;
        res.off('close', onClose);
        ensureLive();
        await conversion.finish((event) => {
          immediateFinish.push(event);
        });
        if (immediateFinish.length === 0) throw new GatewayFailure(502, '上游响应为空。');
      }
      ensureLive();
      res.writeHead(200, {
        'Content-Type': delivery === 'SSE' ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      if (delivery === 'JSON_ARRAY') await this.writeFrame(res, '[');

      try {
        if (first !== null && first !== TIMEOUT) {
          if ('event' in first) await writeEvent(first.event);
          for (;;) {
            const next = await queue.shift(delivery === 'SSE' && keepalive ? KEEPALIVE_INTERVAL_MS : 0);
            if (next === TIMEOUT) {
              await this.writeFrame(res, ': keepalive\n\n');
              continue;
            }
            if (next === null) {
              completed = true;
              break;
            }
            if ('failure' in next) {
              failure = next.failure;
              break;
            }
            await writeEvent(next.event);
          }
        }
        ensureLive();
        const error = failure;
        if (error !== null) await writeEvent({ body: clientError(protocol, error) });
        else if (first !== null && first !== TIMEOUT) {
          await conversion.finish(async (event) => {
            await writeEvent(event);
          });
        } else {
          for (const event of immediateFinish) await writeEvent(event);
        }
        if (delivery === 'JSON_ARRAY') {
          await this.writeFrame(res, ']');
          if (error === null) terminalDelivered = true;
        } else if (protocol === 'OPENAI') {
          const done = 'data: [DONE]\n\n';
          capture?.clientChunk(done, '');
          await this.writeFrame(res, done);
        }
      } catch (error) {
        if (error instanceof ClientDisconnected || isAbortError(error)) {
          if (!terminalDelivered || failure !== null || this.phase !== 'RUNNING') throw error;
        } else {
          throw error;
        }
      }

      if (this.phase !== 'RUNNING') throw new GatewayFailure(503, '本地服务已停止。');
      if (failure === null) conversion.commitSignatures();
      res.end();
      return { code: failure?.status ?? 200, error: failure?.message ?? null };
    } finally {
      res.off('close', onClose);
      if (!completed) controller.abort(new ClientDisconnected());
      await producer.catch(() => undefined);
    }
  }

  private writeFrame(res: ServerResponse, frame: string): Promise<void> {
    if (res.destroyed || res.writableEnded) return Promise.reject(new ClientDisconnected());
    if (res.write(frame)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        res.off('drain', onDrain);
        res.off('close', onClose);
        res.off('error', onError);
      };
      const onDrain = (): void => {
        cleanup();
        resolve();
      };
      const onClose = (): void => {
        cleanup();
        reject(new ClientDisconnected());
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(new ClientDisconnected(error));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new ClientDisconnected());
      }, WRITE_TIMEOUT_MS);
      res.on('drain', onDrain);
      res.on('close', onClose);
      res.on('error', onError);
    });
  }

  private readBody(req: IncomingMessage, limit: number = BODY_LIMIT): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        req.off('close', onClose);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onData = (chunk: Buffer): void => {
        total += chunk.length;
        if (total > limit) {
          req.destroy();
          fail(new GatewayFailure(413, '请求体过大。'));
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(Buffer.concat(chunks));
      };
      const onError = (error: Error): void => fail(new ClientDisconnected(error));
      const onClose = (): void => {
        if (!req.complete) fail(new ClientDisconnected());
      };
      const timer = setTimeout(() => {
        req.destroy();
        fail(new GatewayFailure(408, '读取请求体超时。'));
      }, BODY_TIMEOUT_MS);
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
      req.on('close', onClose);
    });
  }

  private async readRequest(req: IncomingMessage, stageId: string | null): Promise<{ [key: string]: JsonValue }> {
    const body = await this.readBody(req);
    if (stageId !== null) await this.deps.captures.stageRequest(stageId, body);
    let parsed: Json;
    try {
      parsed = parseJson(body.toString('utf8'));
    } catch {
      throw new GatewayFailure(400, '请求体不是合法的 JSON。');
    }
    if (!isObject(parsed)) throw new GatewayFailure(400, '请求体必须是 JSON 对象。');
    return parsed;
  }

  private sendJson(res: ServerResponse, status: number, payload: JsonValue): void {
    if (res.writableEnded) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  private async saveCapture(
    capture: RequestCapture,
    record: InvocationTrace['record'],
    code: number,
    error: string | null,
    clientResponse: string | null,
    startedAt: number,
  ): Promise<string | null> {
    const entry: CapturedTraffic = {
      summary: {
        id: record.id,
        invocationId: record.id,
        createdAt: new Date(startedAt).toISOString(),
        category: 'CHAT',
        method: 'POST',
        clientPath: record.path,
        protocolKind: API_PROTOCOL_LABEL[record.protocol],
        model: record.model,
        accountLabel: record.accountLabel,
        stream: record.delivery !== DELIVERY_ONE_LABEL,
        httpStatus: code,
        durationMs: Date.now() - startedAt,
        byteSize: 0,
        errorMessage: error,
      },
      clientRequestHeaders: capture.headers,
      clientRequestBody: capture.clientRaw.text(),
      upstreamWireBody: capture.lastRound?.wireBody ?? '',
      upstreamRawResponse: capture.lastRound?.rawResponse ?? '',
      upstreamRounds: capture.allRounds,
      upstreamChunks: capture.upstreamChunks,
      upstreamMergedResponse: capture.upstreamChunks.join(''),
      clientRawResponse: clientResponse ?? capture.clientRaw.text(),
      clientChunks: capture.clientChunks,
      clientMergedResponse: capture.clientChunks.join(''),
    };
    return this.deps.captures.saveStaged(entry, capture.wireBodies);
  }
}
