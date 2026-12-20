import { at, items, long, number, present, setSlot, type JsonValue } from '../core/json.js';
import { GatewayFailure } from '../core/errors.js';
import type { CatalogModel } from './catalog.js';
import { WIRE_SLOT } from './wireEncoder.js';
import { appendRoundUsage, mergeUsage, type GenerationChunk, type Usage } from './wireDecoder.js';

const ROUND_SIZE = 32_768;

/** 长输出续写：分轮请求上游，并在轮与轮之间累积用量。 */
export class OutputContinuation {
  private readonly limitValue: number;
  private readonly seenCheckpoints = new Map<string, number>();
  private roundLimitValue: number;
  private numberValue = 1;
  private tokenValue: string | null = null;
  private previousUsageValue: Usage | null = null;

  private constructor(totalLimit: number) {
    this.limitValue = totalLimit;
    this.roundLimitValue = Math.min(totalLimit, ROUND_SIZE);
  }

  get totalLimit(): number {
    return this.limitValue;
  }

  get roundLimit(): number {
    return this.roundLimitValue;
  }

  get number(): number {
    return this.numberValue;
  }

  get token(): string | null {
    return this.tokenValue;
  }

  get previousUsage(): Usage | null {
    return this.previousUsageValue;
  }

  static create(model: CatalogModel, wire: JsonValue[]): OutputContinuation | null {
    const max = model.continuationLimit != null && model.continuationLimit > 0 ? model.continuationLimit : null;
    if (max === null) return null;
    const raw = present(at(at(wire, WIRE_SLOT.CONFIG), WIRE_SLOT.MAX_TOKENS));
    let requested: number;
    if (raw !== undefined) {
      const parsed = number(raw);
      const tokens =
        long(raw) ?? (parsed !== null && parsed > 0 && parsed % 1 === 0 ? Math.trunc(parsed) : null);
      if (tokens === null || tokens <= 0) return null;
      requested = tokens;
    } else {
      requested = model.outputLimit != null && model.outputLimit > 0 ? model.outputLimit : ROUND_SIZE;
    }
    return new OutputContinuation(Math.min(max, requested));
  }

  request(original: JsonValue[]): JsonValue[] {
    const body = [...original];
    const config = [...items(at(original, WIRE_SLOT.CONFIG))];
    setSlot(config, WIRE_SLOT.CONTINUE_OUTPUT, 1);
    setSlot(config, WIRE_SLOT.MAX_TOKENS, this.roundLimitValue);
    setSlot(body, WIRE_SLOT.CONFIG, config);
    setSlot(body, WIRE_SLOT.REQUEST_FLAG, null);
    if (this.tokenValue !== null) setSlot(body, WIRE_SLOT.CHECKPOINT, this.tokenValue);
    return body;
  }

  advance(next: string, usage: Usage | null): void {
    if (this.numberValue >= 64) throw new GatewayFailure(502, '长输出已达到续写轮数上限。');
    const ceiling = this.roundLimitValue + Math.min(ROUND_SIZE, this.limitValue - this.roundLimitValue);
    if (this.seenCheckpoints.get(next) === ceiling) {
      throw new GatewayFailure(502, '上游重复返回同一续写 token，生成无法继续推进。');
    }
    this.seenCheckpoints.set(next, ceiling);
    this.tokenValue = next;
    this.roundLimitValue = ceiling;
    this.numberValue++;
    if (usage !== null) this.previousUsageValue = usage;
  }
}

/** 单轮响应的处理：隐藏被续写掩盖的 finishReason，并合并多轮用量。 */
export class OutputRound {
  private readonly continuation: OutputContinuation | null;
  private checkpoint: string | null = null;
  private requested = false;
  private pendingLength: GenerationChunk | null = null;
  private lengthCheckpoint: string | null = null;
  private usage: Usage | null = null;
  private responseIdValue: string | null;

  constructor(continuation: OutputContinuation | null, initialResponseId: string | null) {
    this.continuation = continuation;
    this.responseIdValue = initialResponseId;
  }

  get responseId(): string | null {
    return this.responseIdValue;
  }

  get cumulativeUsage(): Usage | null {
    if (this.usage !== null) {
      const previous = this.continuation?.previousUsage ?? null;
      return previous !== null ? appendRoundUsage(previous, this.usage) : this.usage;
    }
    return this.continuation?.previousUsage ?? null;
  }

  process(chunk: GenerationChunk): GenerationChunk {
    if (this.continuation === null && chunk.finish === 'CONTINUATION') {
      throw new GatewayFailure(502, '上游要求续写，但模型目录中没有续写能力。');
    }
    if (this.responseIdValue === null) this.responseIdValue = chunk.responseId;
    if (chunk.usage != null) this.usage = this.usage !== null ? mergeUsage(this.usage, chunk.usage) : chunk.usage;
    if (this.continuation === null) {
      return { ...chunk, responseId: this.responseIdValue, usage: chunk.usage != null ? this.cumulativeUsage : null };
    }
    if (chunk.checkpoint != null) {
      this.checkpoint = chunk.checkpoint;
      if (this.pendingLength !== null) this.lengthCheckpoint = chunk.checkpoint;
    }
    switch (chunk.finish) {
      case 'CONTINUATION':
        this.requested = true;
        this.pendingLength = null;
        break;
      case 'MAX_TOKENS':
        if (this.continuation.roundLimit < this.continuation.totalLimit && this.pendingLength === null) {
          this.pendingLength = {
            parts: [],
            finish: chunk.finish,
            finishMessage: chunk.finishMessage,
            feedback: null,
            usage: null,
            responseId: null,
            grounding: null,
            checkpoint: null,
          };
          this.lengthCheckpoint = chunk.checkpoint;
        }
        break;
      case null:
        break;
      default:
        this.pendingLength = null;
        this.lengthCheckpoint = null;
        break;
    }
    const hidesFinish = this.requested || this.pendingLength !== null;
    return {
      ...chunk,
      finish: hidesFinish ? null : chunk.finish,
      finishMessage: hidesFinish ? null : chunk.finishMessage,
      checkpoint: null,
      usage: chunk.usage != null ? this.cumulativeUsage : null,
      responseId: this.responseIdValue,
    };
  }

  next(): string | null {
    if (this.requested) {
      if (this.checkpoint === null) throw new GatewayFailure(502, '上游要求续写，但响应缺少续写 token。');
      return this.checkpoint;
    }
    return this.pendingLength !== null ? this.lengthCheckpoint : null;
  }

  lengthFinish(): GenerationChunk | null {
    if (this.pendingLength === null || this.requested || this.lengthCheckpoint !== null) return null;
    return { ...this.pendingLength, responseId: this.responseIdValue };
  }
}
