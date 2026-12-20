import { randomUUID } from 'node:crypto';
import { boolean, get, isObject, objectOf, saturatingAdd, text, value, wireList, type Json, type JsonValue } from '../core/json.js';
import { GatewayFailure } from '../core/errors.js';
import { ApiProtocol } from '../core/types.js';
import { CAPTURE_CHUNK_COUNT, CAPTURE_FIELD_LIMIT } from '../store/types.js';
import type { ModelSpec } from './catalog.js';
import { ThoughtSignatures, toolCallId } from './request.js';
import { Grounding, annotations } from './grounding.js';
import { chunkGemini, chunkPromptBlocked, isSafetyFinish, mergeUsage, type GenerationChunk, type Usage } from './wireDecoder.js';

export type Delivery = 'ONE' | 'SSE' | 'JSON_ARRAY';
export const Delivery = { ONE: 'ONE', SSE: 'SSE', JSON_ARRAY: 'JSON_ARRAY' } as const;
export const DELIVERY_LABEL: Record<Delivery, string> = { ONE: '非流式', SSE: 'SSE', JSON_ARRAY: 'JSON 流' };

export interface OutputEvent {
  body: JsonValue;
}

type Part = { [key: string]: JsonValue };

/** 合并相邻的纯文本分片，并在超出上限时整体丢弃已缓冲内容。 */
export class PartBuffer {
  private readonly coalesceSignedTail: boolean;
  private readonly limit: number;
  private readonly partLimit: number;
  private readonly visibleTextOnly: boolean;
  private pending: { text: string; thought: boolean; signature: string | null } | null = null;
  private parts: Part[] = [];
  private bytes = 0;
  private overflowValue = false;

  constructor(coalesceSignedTail: boolean, limit: number = 32 * 1024 * 1024, partLimit: number = 65_536, visibleTextOnly: boolean = false) {
    this.coalesceSignedTail = coalesceSignedTail;
    this.limit = limit;
    this.partLimit = partLimit;
    this.visibleTextOnly = visibleTextOnly;
  }

  get overflow(): boolean {
    return this.overflowValue;
  }

  append(part: Part): void {
    if (this.overflowValue) return;
    const rawText = text(get(part, 'text'));
    const rawSignature = text(get(part, 'thoughtSignature'));
    const thought = boolean(get(part, 'thought')) === true;
    const textOnly =
      rawText !== null && Object.keys(part).every((key) => key === 'text' || key === 'thought' || key === 'thoughtSignature');
    const content = this.visibleTextOnly && thought && textOnly ? '' : rawText;
    const signature = rawSignature === null || rawSignature.length === 0 ? null : this.visibleTextOnly ? '1' : rawSignature;
    let sanitizedPart = part;
    if (this.visibleTextOnly && !textOnly) {
      sanitizedPart = {};
      for (const [key, field] of Object.entries(part)) {
        if (key !== 'thoughtSignature') sanitizedPart[key] = field;
      }
    }
    this.bytes +=
      textOnly && content !== null
        ? content.length * 2 + (signature?.length ?? 0) * 2 + 32
        : this.retainedSize(sanitizedPart);
    if (this.bytes > this.limit) {
      this.overflowValue = true;
      this.parts = [];
      this.pending = null;
      return;
    }
    const active = this.pending;
    if (
      textOnly &&
      content !== null &&
      active !== null &&
      active.thought === thought &&
      (active.signature === null || active.signature.length === 0) &&
      (this.coalesceSignedTail || signature === null || signature.length === 0)
    ) {
      active.text += content;
      active.signature = signature;
      return;
    }
    this.flush();
    if (this.parts.length >= this.partLimit) {
      this.overflowValue = true;
      this.parts = [];
      return;
    }
    if (textOnly && content !== null) this.pending = { text: content, thought, signature };
    else this.parts.push(sanitizedPart);
  }

  private retainedSize(node: JsonValue, depth: number = 0): number {
    if (depth >= 128) return this.limit + 1;
    // 只统计保留的树本身，不序列化大字符串，也不复制分片。
    let size = 32;
    if (node === null || typeof node !== 'object') {
      size += 2 * (typeof node === 'string' ? node.length : String(node).length);
    } else if (Array.isArray(node)) {
      for (const item of node) {
        size += this.retainedSize(item, depth + 1);
        if (size > this.limit) break;
      }
    } else {
      for (const [key, field] of Object.entries(node)) {
        size += 32 + 2 * key.length + this.retainedSize(field, depth + 1);
        if (size > this.limit) break;
      }
    }
    return size;
  }

  result(): Part[] {
    this.flush();
    return [...this.parts];
  }

  private flush(): void {
    const pending = this.pending;
    if (pending !== null) {
      this.parts.push(
        objectOf([
          ['text', value(pending.text)],
          ['thought', value(pending.thought ? true : undefined)],
          ['thoughtSignature', value(this.visibleTextOnly ? undefined : pending.signature)],
        ]),
      );
    }
    this.pending = null;
  }
}

const EMPTY_USAGE: Usage = { input: 0, output: 0, cached: 0, thoughts: 0, tools: 0, total: 0 };

/** 上游分片 → 客户端协议（Gemini / OpenAI）的转换与缓冲。 */
export class ResponseConversion {
  private readonly protocol: ApiProtocol;
  private readonly spec: ModelSpec;
  private readonly stream: boolean;
  private readonly includeUsage: boolean;
  private readonly includeGrounding: boolean;
  private readonly signatures: ThoughtSignatures;

  private readonly id = 'chatcmpl-' + randomUUID().replace(/-/g, '').slice(0, 24);
  private readonly created = Math.floor(Date.now() / 1000);
  private readonly buffered: PartBuffer | null;
  private readonly citationsBuffer: PartBuffer | null;
  private readonly grounding = new Grounding();
  private feedback: Part | null = null;
  private promptBlocked = false;
  private blockMessage: string | null = null;
  private responseId: string | null = null;
  private reason: string | null = null;
  private finishMessage: string | null = null;
  private usageValue: Usage | null = null;
  private readonly toolProofs = new Map<string, string>();
  private toolCount = 0;
  private started = false;
  private geminiStarted = false;
  private hasText = false;

  constructor(
    protocol: ApiProtocol,
    spec: ModelSpec,
    stream: boolean,
    includeUsage: boolean,
    includeGrounding: boolean,
    capture: boolean,
    signatures: ThoughtSignatures,
  ) {
    this.protocol = protocol;
    this.spec = spec;
    this.stream = stream;
    this.includeUsage = includeUsage;
    this.includeGrounding = includeGrounding;
    this.signatures = signatures;
    this.buffered = !stream
      ? new PartBuffer(protocol === ApiProtocol.OPENAI)
      : capture
        ? new PartBuffer(protocol === ApiProtocol.OPENAI, CAPTURE_FIELD_LIMIT, CAPTURE_CHUNK_COUNT)
        : null;
    this.citationsBuffer =
      stream && includeGrounding && protocol === ApiProtocol.OPENAI
        ? new PartBuffer(true, 4 * 1024 * 1024, 4_096, true)
        : null;
  }

  get groundingSources(): number {
    return this.grounding.sourceCount;
  }

  get upstreamFinish(): string | null {
    return this.reason;
  }

  get blocked(): boolean {
    return this.promptBlocked || isSafetyFinish(this.reason);
  }

  get usage(): Usage | null {
    return this.usageValue;
  }

  private get visibleFinishMessage(): string | null {
    if (!this.blocked) return this.finishMessage;
    if (this.blockMessage !== null) return this.blockMessage;
    const blockReason = text(get(this.feedback, 'blockReason'));
    const shown = this.promptBlocked ? blockReason : null;
    return `内容被拦截（${shown ?? this.reason}）。`;
  }

  async accept(chunk: GenerationChunk, emit: (event: OutputEvent) => Promise<void> | void): Promise<void> {
    if (chunk.usage != null) this.usageValue = this.usageValue !== null ? mergeUsage(this.usageValue, chunk.usage) : chunk.usage;
    if (chunk.responseId != null && this.responseId === null) this.responseId = chunk.responseId;
    const promptBlocked = chunkPromptBlocked(chunk);
    if (promptBlocked) {
      this.promptBlocked = true;
      const message = text(get(chunk.feedback, 'blockReasonMessage'));
      if (message !== null && message.trim().length > 0) this.blockMessage = message;
    }
    if (chunk.feedback != null && (promptBlocked || !this.promptBlocked)) this.feedback = chunk.feedback;
    if (chunk.finish != null) {
      if (isSafetyFinish(chunk.finish) || !isSafetyFinish(this.reason)) this.reason = chunk.finish;
      if (isSafetyFinish(chunk.finish)) {
        const message = chunk.finishMessage;
        if (message != null && message.trim().length > 0) this.blockMessage = message;
      }
    }
    if (!this.blocked && chunk.finishMessage != null) this.finishMessage = chunk.finishMessage;
    const newGrounding = chunk.grounding != null ? this.grounding.add(chunk.grounding) : null;
    const parts = chunk.parts.map((part) => this.preparePart(part));
    for (const part of parts) {
      this.buffered?.append(part);
      this.citationsBuffer?.append(part);
    }
    if (this.buffered?.overflow === true && !this.stream) {
      throw new GatewayFailure(502, '响应超过一次性返回的大小上限，请使用流式请求。');
    }
    if (!this.stream) return;
    if (this.protocol === ApiProtocol.GEMINI) {
      const hasContent = parts.length > 0 || chunk.finish != null || promptBlocked || newGrounding !== null;
      if (hasContent || (this.geminiStarted && chunk.usage != null)) {
        const frameUsage = chunk.usage != null ? chunk.usage : this.geminiStarted ? null : this.usageValue;
        this.geminiStarted = true;
        await emit({ body: chunkGemini({ ...chunk, parts, grounding: null, usage: frameUsage }, newGrounding ?? undefined) });
      }
    } else {
      for (const part of parts) await this.openAIPart(part, emit);
    }
  }

  async finish(emit: (event: OutputEvent) => Promise<void> | void): Promise<void> {
    if (!this.stream || this.protocol === ApiProtocol.GEMINI) return;
    await this.startOpenAI(emit);
    const citations =
      this.includeGrounding && this.citationsBuffer?.overflow === false
        ? annotations(this.grounding.json(), this.citationsBuffer.result())
        : [];
    if (citations.length > 0) await emit({ body: this.openAIChunk(objectOf([['annotations', citations]])) });
    const message = this.visibleFinishMessage;
    if (!this.hasText && this.toolCount === 0 && message !== null && message.trim().length > 0) {
      await emit({ body: this.openAIChunk(objectOf([['content', value(message)]])) });
    }
    await emit({ body: this.openAIChunk({}, this.openAIStop()) });
    if (this.includeUsage && this.usageValue !== null) {
      await emit({
        body: objectOf([
          ...this.openAIFields('chat.completion.chunk'),
          ['choices', []],
          ['usage', this.openAIUsage(this.usageValue)],
        ]),
      });
    }
  }

  commitSignatures(): void {
    for (const [id, signature] of this.toolProofs) this.signatures.put(this.spec.model.name, id, signature);
  }

  mergedGemini(): { [key: string]: JsonValue } | null {
    if (this.buffered?.overflow === true || (this.stream && this.buffered === null)) return null;
    const chunk: GenerationChunk = {
      parts: this.buffered?.result() ?? [],
      finish: this.reason,
      finishMessage: isSafetyFinish(this.reason) ? this.blockMessage : this.finishMessage,
      feedback: this.feedback,
      usage: this.usageValue,
      responseId: this.responseId,
      grounding: null,
      checkpoint: null,
    };
    return chunkGemini(chunk, this.grounding.json() ?? undefined);
  }

  clientResponse(): { [key: string]: JsonValue } | null {
    if (this.buffered?.overflow === true || this.buffered === null) return null;
    const parts = this.buffered.result();
    if (this.protocol === ApiProtocol.GEMINI) return this.mergedGemini();
    const content = parts
      .map((part) => (boolean(get(part, 'thought')) === true ? null : this.visibleText(part)))
      .filter((entry): entry is string => entry !== null)
      .join('');
    const reasoning = parts
      .map((part) => (boolean(get(part, 'thought')) === true ? text(get(part, 'text')) : null))
      .filter((entry): entry is string => entry !== null)
      .join('');
    const tools = parts.filter((part) => isObject(get(part, 'functionCall'))).map((part) => this.openAITool(part, null));
    const citations = this.includeGrounding ? annotations(this.grounding.json(), parts) : [];
    const fallback = this.visibleFinishMessage ?? '';
    const body = content.trim().length === 0 && tools.length === 0 ? fallback : content;
    const message = objectOf([
      ['role', value('assistant')],
      ['content', value(body)],
      ['reasoning_content', value(reasoning.length > 0 ? reasoning : undefined)],
      ['tool_calls', tools.length > 0 ? tools : undefined],
      ['annotations', citations.length > 0 ? citations : undefined],
    ]);
    return objectOf([
      ...this.openAIFields('chat.completion'),
      ['choices', wireList(objectOf([['index', value(0)], ['message', message], ['finish_reason', value(this.openAIStop())]]))],
      ['usage', this.openAIUsage(this.usageValue)],
    ]);
  }

  private preparePart(part: Part): Part {
    const call = get(part, 'functionCall');
    if (!isObject(call)) return part;
    const rawId = text(get(call, 'id'));
    const previousId = rawId !== null && rawId.trim().length > 0 ? rawId : null;
    const id = previousId ?? toolCallId();
    const signature = text(get(part, 'thoughtSignature'));
    if (signature !== null && signature.trim().length > 0 && this.toolProofs.size < 256) this.toolProofs.set(id, signature);
    if (!this.stream || this.protocol === ApiProtocol.GEMINI) this.toolCount++;
    if (previousId !== null || this.protocol === ApiProtocol.GEMINI) return part;
    return { ...part, functionCall: { ...call, id } };
  }

  private openAIFields(type: string): Array<[string, Json]> {
    return [
      ['id', value(this.id)],
      ['object', value(type)],
      ['created', value(this.created)],
      ['model', value(this.spec.requestId)],
    ];
  }

  private openAIChunk(delta: Part, finish: string | null = null): Part {
    return objectOf([
      ...this.openAIFields('chat.completion.chunk'),
      ['choices', wireList(objectOf([['index', value(0)], ['delta', delta], ['finish_reason', value(finish) ?? null]]))],
    ]);
  }

  private openAITool(part: Part, index: number | null): Part {
    const rawSignature = text(get(part, 'thoughtSignature'));
    const trimmed = rawSignature?.trim() ?? '';
    const signature = trimmed.length > 0 ? trimmed : null;
    const call = get(part, 'functionCall');
    const args = get(call, 'args');
    return objectOf([
      ['id', value(text(get(call, 'id')))],
      ['type', value('function')],
      ['index', value(index)],
      [
        'function',
        objectOf([
          ['name', value(text(get(call, 'name')))],
          ['arguments', value(args !== undefined ? JSON.stringify(args) : '{}')],
        ]),
      ],
      ['extra_content', signature !== null ? objectOf([['google', objectOf([['thought_signature', value(signature)]])]]) : undefined],
    ]);
  }

  private async startOpenAI(emit: (event: OutputEvent) => Promise<void> | void): Promise<void> {
    if (this.started) return;
    this.started = true;
    await emit({ body: this.openAIChunk(objectOf([['role', value('assistant')], ['content', value('')]])) });
  }

  private async openAIPart(part: Part, emit: (event: OutputEvent) => Promise<void> | void): Promise<void> {
    let delta: Part | null = null;
    if (isObject(get(part, 'functionCall'))) {
      delta = objectOf([['tool_calls', wireList(this.openAITool(part, this.toolCount++))]]);
    } else if (boolean(get(part, 'thought')) === true) {
      const reasoning = text(get(part, 'text'));
      if (reasoning !== null && reasoning.length > 0) delta = objectOf([['reasoning_content', value(reasoning)]]);
    } else {
      const visible = this.visibleText(part);
      if (visible !== null && visible.length > 0) {
        this.hasText = true;
        delta = objectOf([['content', value(visible)]]);
      }
    }
    if (delta !== null) {
      await this.startOpenAI(emit);
      await emit({ body: this.openAIChunk(delta) });
    }
  }

  private visibleText(part: Part): string | null {
    const direct = text(get(part, 'text'));
    if (direct !== null) return direct;
    const code = text(get(get(part, 'executableCode'), 'code'));
    if (code !== null) return `\n\`\`\`python\n${code}\n\`\`\`\n`;
    const output = text(get(get(part, 'codeExecutionResult'), 'output'));
    if (output !== null) return `\n\`\`\`\n${output}\n\`\`\`\n`;
    const inlineData = get(part, 'inlineData');
    const data = text(get(inlineData, 'data'));
    if (data !== null) return `![image](data:${text(get(inlineData, 'mimeType')) ?? ''};base64,${data})`;
    return text(get(get(part, 'fileData'), 'fileUri'));
  }

  private openAIStop(): string {
    if (this.blocked) return 'content_filter';
    if (this.reason === 'MAX_TOKENS') return 'length';
    if (this.toolCount > 0) return 'tool_calls';
    return 'stop';
  }

  private openAIUsage(usage: Usage | null): Part {
    const count = usage ?? EMPTY_USAGE;
    return objectOf([
      ['prompt_tokens', value(saturatingAdd(count.input, count.tools))],
      ['completion_tokens', value(saturatingAdd(count.output, count.thoughts))],
      ['total_tokens', value(count.total)],
      ['completion_tokens_details', objectOf([['reasoning_tokens', value(count.thoughts)]])],
      ['prompt_tokens_details', count.cached > 0 ? objectOf([['cached_tokens', value(count.cached)]]) : undefined],
    ]);
  }
}
