import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { at, boolean, isArray, items, long, number, parseJson, text, value, wire, type Json, type JsonValue } from '../core/json.js';
import { Playground, chatUrl } from '../core/playground.js';

export interface WaaSessionChallenge {
  challengeId: string;
  inlineScript: string;
  scriptUrl: string | null;
  scriptDigest: string;
  bytecode: string;
  entryGlobal: string;
  bootstrapPayload: string;
}

export interface WaaBootstrapFlags {
  ids: number[];
  buckets: number[];
  persistedToken: string | null;
}

export interface WaaPageMetadata {
  apiKey: string;
  email: string;
  authUser: number | null;
  finalUrl: string;
}

export type WaaFailureKind =
  | 'NOT_SIGNED_IN'
  | 'AUTH_REQUIRED'
  | 'VERIFICATION_REQUIRED'
  | 'REGION_UNSUPPORTED'
  | 'INVALID_CHALLENGE'
  | 'SCRIPT_DIGEST_MISMATCH'
  | 'HTTP_FAILURE';

/** 对应 Kotlin 的 sealed class WaaFailure。 */
export class WaaFailure extends Error {
  readonly kind: WaaFailureKind;
  /** 仅 HTTP_FAILURE 时非空。 */
  readonly statusCode: number | null;

  private constructor(kind: WaaFailureKind, message: string, statusCode: number | null = null) {
    super(message);
    this.name = 'WaaFailure';
    this.kind = kind;
    this.statusCode = statusCode;
  }

  static notSignedIn(): WaaFailure {
    return new WaaFailure('NOT_SIGNED_IN', '该账号尚未登录 Google AI Studio，请先网页登录或导入 Cookie。');
  }

  static authRequired(message: string): WaaFailure {
    return new WaaFailure('AUTH_REQUIRED', message);
  }

  static verificationRequired(message: string): WaaFailure {
    return new WaaFailure('VERIFICATION_REQUIRED', message);
  }

  static regionUnsupported(message: string): WaaFailure {
    return new WaaFailure('REGION_UNSUPPORTED', message);
  }

  static invalidChallenge(detail: string): WaaFailure {
    return new WaaFailure('INVALID_CHALLENGE', `WAA Challenge 解析失败：${detail}`);
  }

  static scriptDigestMismatch(expected: string, actual: string): WaaFailure {
    return new WaaFailure('SCRIPT_DIGEST_MISMATCH', `WAA 解释器摘要校验失败（期望 ${expected.slice(0, 12)}，实际 ${actual.slice(0, 12)}）。`);
  }

  static httpFailure(endpoint: string, statusCode: number, detail: string): WaaFailure {
    return new WaaFailure('HTTP_FAILURE', `${endpoint} 返回 HTTP ${statusCode}：${detail}`, statusCode);
  }
}

/** 应对应 Kotlin 的 data class WaaPendingTermsAcceptance。 */
export class WaaPendingTermsAcceptance {
  readonly primaryVersion: number;
  readonly secondaryVersion: number | null;
  readonly surface: number;

  constructor(primaryVersion: number, secondaryVersion: number | null, surface: number) {
    this.primaryVersion = primaryVersion;
    this.secondaryVersion = secondaryVersion;
    this.surface = surface;
  }

  get signingPlaintext(): string {
    return `accept_terms ${this.primaryVersion} ${this.secondaryVersion ?? 0} 0 ${this.surface}`;
  }

  get signingDigest(): string {
    return WaaProtocol.sha256Hex(this.signingPlaintext);
  }

  payloadJson(proof: string | null = null): string {
    return encodeTermsAcceptancePayload(this.primaryVersion, this.secondaryVersion, this.surface, proof);
  }
}

const TERMS_USER_FIELD = 0;
const TERMS_PRIMARY_VERSION_FIELD = 2;
const TERMS_ACCEPTED_FIELD = 5;
const TERMS_SECONDARY_VERSION_FIELD = 6;
const TERMS_SURFACE_FIELD = 8;
const TERMS_PROOF_FIELD = 11;

const API_KEY_REGEX = /"WIu0Nc":"([^"]{10,256})"/;
const EMAIL_REGEX = /"oPEP7c":"([^"@\s]+@[^"\s]+)"/;
const AUTH_USER_JSON_REGEX = /"QrtxK":(?:"(\d+)"|(\d+))/;
const AUTH_USER_PATH_REGEX = /^\/u\/(\d+)(?:\/|$)/;

const INT_PATTERN = /^[+-]?\d+$/;
const SAFE_FILE_CHAR = /^[A-Za-z0-9_-]$/;
const LONG_MIN = -9223372036854775808;
const LONG_MAX_EXCLUSIVE = 9223372036854775808;

/** 对应 Kotlin 的 String.toIntOrNull()。 */
function toIntOrNull(raw: string): number | null {
  if (!INT_PATTERN.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < -2147483648 || parsed > 2147483647) return null;
  return parsed;
}

/** 对应 OkHttp 的 toHttpUrlOrNull()：仅接受 http/https。 */
function httpUrlOrNull(raw: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed;
}

function stripXssiPrefix(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith(")]}'") ? trimmed.slice(4).trim() : trimmed;
}

/** Challenge Base64 每字节加 97 后按 0xFF 取模。 */
function shiftChallengeBytes(decoded: Uint8Array): Uint8Array {
  const shifted = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index++) {
    shifted[index] = (decoded[index] + 97) & 0xff;
  }
  return shifted;
}

function parseJsonArrayOrNull(raw: string): JsonValue[] | null {
  let parsed: JsonValue;
  try {
    parsed = parseJson(raw);
  } catch {
    return null;
  }
  return isArray(parsed) ? parsed : null;
}

function firstNonEmptyString(element: Json): string {
  const direct = text(element);
  if (direct !== null && direct.length > 0) return direct;
  if (!isArray(element)) return '';
  for (const item of element) {
    const candidate = text(item);
    if (candidate !== null && candidate.length > 0) return candidate;
  }
  return '';
}

function writeVarint(initial: bigint, output: number[]): void {
  let current = BigInt.asUintN(64, initial);
  while (current > 0x7fn) {
    output.push(Number((current & 0x7fn) | 0x80n));
    current >>= 7n;
  }
  output.push(Number(current));
}

function writeVarintField(fieldNumber: bigint, fieldValue: bigint, output: number[]): void {
  writeVarint(fieldNumber << 3n, output);
  writeVarint(fieldValue, output);
}

function writeBytesField(fieldNumber: bigint, bytes: Uint8Array, output: number[]): void {
  writeVarint((fieldNumber << 3n) | 2n, output);
  writeVarint(BigInt(bytes.length), output);
  for (const byte of bytes) output.push(byte);
}

function encodeTermsAcceptancePayload(
  primaryVersion: number,
  secondaryVersion: number | null,
  surface: number,
  proof: string | null = null,
): string {
  const trimmedProof = proof === null ? null : proof.trim();
  return JSON.stringify(
    wire(
      [TERMS_USER_FIELD, value('users/me')],
      [TERMS_PRIMARY_VERSION_FIELD, value(primaryVersion > 0 ? primaryVersion : null)],
      [TERMS_ACCEPTED_FIELD, value(1)],
      [TERMS_SECONDARY_VERSION_FIELD, value(secondaryVersion !== null && secondaryVersion > 0 ? secondaryVersion : null)],
      [TERMS_SURFACE_FIELD, value(surface)],
      [TERMS_PROOF_FIELD, value(trimmedProof !== null && trimmedProof.length > 0 ? trimmedProof : null)],
    ),
  );
}

export const WaaProtocol = {
  CREATE_URL: 'https://waa-pa.clients6.google.com/$rpc/google.internal.waa.v1.Waa/Create',
  LOGGING_CONTEXT_URL: `${Playground.RPC}/GetLoggingContext`,
  ACCEPT_TERMS_URL: `${Playground.RPC}/AcceptTerms`,

  REQUEST_KEY: 'lmnUSbltwc5ULv48iKLX',
  WAA_API_KEY: 'AIzaSyBGb5fGAyC-pRcRU6MUHb__b_vKha71HRE',
  VM_LIFETIME_MS: 12 * 3600 * 1000,

  makeVisitToken(): string {
    const raw = Buffer.from(randomUUID().toLowerCase(), 'utf8');
    return `v1_${raw.toString('base64')}`;
  },

  sha256Hex(text: string): string {
    return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
  },

  sha256Base64Url(data: Uint8Array): string {
    return createHash('sha256').update(data).digest('base64url');
  },

  stripXssiPrefix(raw: string): string {
    return stripXssiPrefix(raw);
  },

  decodedChallengeText(raw: string): string {
    const cleaned = stripXssiPrefix(raw);
    const outer = parseJsonArrayOrNull(cleaned);
    if (outer !== null && outer.length > 1) {
      const encoded = text(outer[1]) ?? '';
      if (encoded.length > 0) {
        let decoded: Uint8Array;
        try {
          decoded = Buffer.from(encoded, 'base64');
        } catch {
          decoded = new Uint8Array(0);
        }
        const decodedText = Buffer.from(shiftChallengeBytes(decoded)).toString('utf8');
        if (decodedText.length > 0) return decodedText;
      }
    }
    return cleaned;
  },

  parseChallenge(raw: string): WaaSessionChallenge {
    const cleaned = stripXssiPrefix(raw);
    const outer = parseJsonArrayOrNull(cleaned);
    if (outer === null) throw WaaFailure.invalidChallenge('响应不是 JSON 数组');

    const encoded = outer.length > 1 ? text(outer[1]) : null;
    let fields: JsonValue[];
    if (encoded !== null && encoded.length > 0) {
      let decoded: Uint8Array;
      try {
        decoded = Buffer.from(encoded, 'base64');
      } catch {
        throw WaaFailure.invalidChallenge('Challenge Base64 无效');
      }
      const inner = parseJsonArrayOrNull(Buffer.from(shiftChallengeBytes(decoded)).toString('utf8'));
      if (inner === null) throw WaaFailure.invalidChallenge('解码后的 Challenge 不是 JSON 数组');
      fields = inner;
    } else if (isArray(outer[0]) && outer[0].length > 0) {
      fields = outer[0];
    } else {
      throw WaaFailure.invalidChallenge('响应缺少 Challenge 载荷');
    }

    if (fields.length < 6) {
      throw WaaFailure.invalidChallenge(`Challenge 字段数量不足（${fields.length}）`);
    }

    const challengeId = text(fields[0]) ?? '';
    const inlineScript = firstNonEmptyString(fields[1]);
    const rawPath = firstNonEmptyString(fields[2]);
    const scriptUrl = rawPath.length > 0 ? (httpUrlOrNull(normalizeScriptUrl(rawPath))?.toString() ?? null) : null;
    const scriptDigest = text(fields[3]) ?? '';
    const bytecode = text(fields[4]) ?? '';
    const entryGlobal = text(fields[5]) ?? '';
    const bootstrapPayload = fields.length > 7 ? (text(fields[7]) ?? '') : '';

    if (scriptDigest.length === 0 || bytecode.length === 0 || entryGlobal.length === 0) {
      throw WaaFailure.invalidChallenge('Challenge 缺少解释器摘要、程序或全局入口名');
    }

    return { challengeId, inlineScript, scriptUrl, scriptDigest, bytecode, entryGlobal, bootstrapPayload };
  },

  decodeBootstrapFlags(rawPayload: string): WaaBootstrapFlags {
    const trimmed = rawPayload.trim();
    if (trimmed.length === 0) return { ids: [], buckets: [], persistedToken: null };
    const root = parseJsonArrayOrNull(trimmed);
    if (root === null) return { ids: [], buckets: [], persistedToken: null };

    const token = text(at(root, 4));
    const persistedToken = token !== null && token.length > 0 ? token : null;
    const pairs: Array<[number, number]> = [];
    for (const entry of items(at(root, 5))) {
      if (!isArray(entry)) continue;
      const id = number(at(entry, 0));
      if (id === null) continue;
      const rank = number(at(entry, 1));
      if (rank === null) continue;
      pairs.push([id, rank <= 53 ? 1 : 2]);
    }
    const ordered = [...pairs.filter(([, bucket]) => bucket === 1), ...pairs.filter(([, bucket]) => bucket === 2)];
    return {
      ids: ordered.map(([id]) => id),
      buckets: ordered.map(([, bucket]) => bucket),
      persistedToken,
    };
  },

  serializeLoggingContextExtension(raw: string): Uint8Array {
    const cleaned = stripXssiPrefix(raw);
    const fields = parseJsonArrayOrNull(cleaned);
    if (fields === null) throw WaaFailure.invalidChallenge('GetLoggingContext 响应不是 JSON 数组');

    const output: number[] = [];
    for (let index = 0; index < fields.length; index++) {
      const fieldNumber = BigInt(index + 1);
      const item = fields[index];
      if (item === null || item === undefined || typeof item === 'object') continue;
      if (typeof item === 'string') {
        writeBytesField(fieldNumber, Buffer.from(item, 'utf8'), output);
        continue;
      }
      const flag = boolean(item);
      if (flag !== null) {
        writeVarintField(fieldNumber, flag ? 1n : 0n, output);
        continue;
      }
      const integral = long(item);
      if (integral !== null) {
        writeVarintField(fieldNumber, BigInt(integral), output);
        continue;
      }
      const numeric = number(item);
      if (numeric === null) continue;
      if (
        !Number.isFinite(numeric) ||
        Math.trunc(numeric) !== numeric ||
        numeric < LONG_MIN ||
        numeric >= LONG_MAX_EXCLUSIVE
      ) {
        throw WaaFailure.invalidChallenge(`GetLoggingContext 包含非整型数值字段（位置 ${index + 1}）`);
      }
      writeVarintField(fieldNumber, BigInt(numeric), output);
    }
    return Uint8Array.from(output);
  },

  parsePendingTerms(loggingContextRaw: string): WaaPendingTermsAcceptance | null {
    const fields = parseJsonArrayOrNull(stripXssiPrefix(loggingContextRaw));
    if (fields === null) return null;
    const acceptedSlot = at(fields, 5);
    const primarySlot = at(fields, 6);
    if (fields.length <= 6 || acceptedSlot === null || acceptedSlot === undefined || primarySlot === null || primarySlot === undefined) {
      return null;
    }

    let accepted = boolean(acceptedSlot);
    if (accepted === null) {
      const asLong = long(acceptedSlot);
      if (asLong === null) return null;
      accepted = asLong !== 0;
    }
    if (accepted) return null;

    const primaryVersion = long(primarySlot);
    if (primaryVersion === null || primaryVersion < 0) return null;

    const secondaryRaw = long(at(fields, 14));
    const secondaryVersion = secondaryRaw !== null && secondaryRaw > 0 ? secondaryRaw : null;
    const onboardingSlot = at(fields, 9);
    const onboardingCode = onboardingSlot === null || onboardingSlot === undefined ? null : long(onboardingSlot);
    const surface = onboardingCode === null || onboardingCode === 0 ? 5 : 1;
    return new WaaPendingTermsAcceptance(primaryVersion, secondaryVersion, surface);
  },

  buildTermsAcceptancePayload(loggingContextRaw: string, proof: string | null = null): string | null {
    return WaaProtocol.parsePendingTerms(loggingContextRaw)?.payloadJson(proof) ?? null;
  },

  extractPageMetadata(html: string, finalUrl: string = chatUrl(0)): WaaPageMetadata {
    const apiKey = API_KEY_REGEX.exec(html)?.[1] ?? '';
    const rawEmail = EMAIL_REGEX.exec(html)?.[1] ?? '';
    const email =
      rawEmail.length > 0 && rawEmail.length <= 160 && !rawEmail.endsWith('.gserviceaccount.com') ? rawEmail : '';
    const htmlMatch = AUTH_USER_JSON_REGEX.exec(html);
    let htmlIndex: number | null = null;
    if (htmlMatch !== null) {
      const captured = htmlMatch[1] !== undefined && htmlMatch[1].length > 0 ? htmlMatch[1] : htmlMatch[2];
      if (captured !== undefined && captured.length > 0) {
        const parsed = toIntOrNull(captured);
        htmlIndex = parsed !== null && parsed >= 0 ? parsed : null;
      }
    }
    const urlIndex = WaaProtocol.authUserInUrl(finalUrl);
    return {
      apiKey,
      email,
      authUser: htmlIndex ?? urlIndex,
      finalUrl,
    };
  },

  authUserInUrl(url: string): number | null {
    const path = httpUrlOrNull(url)?.pathname;
    if (path === undefined) return null;
    const matched = AUTH_USER_PATH_REGEX.exec(path)?.[1];
    if (matched !== undefined) {
      const parsed = toIntOrNull(matched);
      if (parsed !== null && parsed >= 0) return parsed;
    }
    if (path === '/prompts' || path.startsWith('/prompts/')) return 0;
    return null;
  },

  isGoogleAccountsHost(host: string): boolean {
    const lower = host.toLowerCase();
    if (lower === 'accounts.google.com') return true;
    if (!lower.startsWith('accounts.google.')) return false;
    const suffix = lower.slice('accounts.google.'.length);
    const parts = suffix.split('.');
    if (parts.length < 1 || parts.length > 2) return false;
    return parts.every((part) => {
      if (part.length < 2 || part.length > 3) return false;
      for (let index = 0; index < part.length; index++) {
        const code = part.charCodeAt(index);
        if (code < 97 || code > 122) return false;
      }
      return true;
    });
  },
};

function normalizeScriptUrl(rawPath: string): string {
  const lower = rawPath.toLowerCase();
  if (lower.startsWith('https:') || lower.startsWith('http:')) return rawPath;
  return `https:${rawPath}`;
}

/** 兼容壳对子请求的三态决策：本地协议放行、同源沙箱帧合成 HTML、其余回空响应。 */
export type CompatibilityShellDecision = 'PASS_LOCAL' | 'SYNTHETIC_SANDBOX_HTML' | 'BLOCK_EMPTY';

const COMPATIBILITY_SHELL_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; " +
  "img-src data: blob:; media-src data: blob:; font-src data:; frame-src https://aistudio.google.com; " +
  "connect-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'";

const SANDBOX_FRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; " +
  "img-src data: blob:; media-src data: blob:; font-src data:; frame-src 'none'; " +
  "connect-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'";

export const WaaShellBridge = {
  COMPATIBILITY_SHELL_CSP,

  COMPATIBILITY_SHELL_HTML:
    '<!doctype html>\n' +
    '<html lang="en">\n' +
    '<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
    COMPATIBILITY_SHELL_CSP +
    '"><title>Google AI Studio</title></head>\n' +
    '<body><ms-prompt-box><textarea id="gg-prompt-input"></textarea></ms-prompt-box></body>\n' +
    '</html>',

  SANDBOX_FRAME_CSP,

  SANDBOX_FRAME_HEADERS: {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': SANDBOX_FRAME_CSP,
  } as Record<string, string>,

  SANDBOX_FRAME_HTML: '<!DOCTYPE html>',

  classifyCompatibilityShellRequest(request: {
    scheme: string | null;
    host: string | null;
    port: number;
    userInfo: string | null;
    path: string | null;
    method: string | null;
    isForMainFrame: boolean;
    acceptHeader: string | null;
  }): CompatibilityShellDecision {
    const normalizedScheme = request.scheme?.toLowerCase() ?? null;
    if (normalizedScheme === 'data' || normalizedScheme === 'about' || normalizedScheme === 'blob') {
      return 'PASS_LOCAL';
    }
    const sameStudioOrigin =
      normalizedScheme === 'https' &&
      (request.host ?? '').toLowerCase() === 'aistudio.google.com' &&
      (request.port === -1 || request.port === 443) &&
      request.userInfo === null;
    const isSandboxFrame =
      !request.isForMainFrame &&
      (request.method ?? '').toUpperCase() === 'GET' &&
      sameStudioOrigin &&
      ((request.path ?? '').toLowerCase().includes('bscframe') ||
        (request.acceptHeader ?? '').toLowerCase().includes('text/html'));
    return isSandboxFrame ? 'SYNTHETIC_SANDBOX_HTML' : 'BLOCK_EMPTY';
  },

  initVmExpression(
    scriptDigest: string,
    interpreterSource: string,
    entryGlobal: string,
    bytecode: string,
    flags: WaaBootstrapFlags,
  ): string {
    const idsJson = JSON.stringify(flags.ids);
    const bucketsJson = JSON.stringify(flags.buckets);
    const tokenJson = JSON.stringify(flags.persistedToken ?? '');
    return `(async () => {
  if (typeof Object.hasOwn !== "function") {
    Object.defineProperty(Object, "hasOwn", {
      value: function (target, property) {
        if (target === null || target === undefined) {
          throw new TypeError("Cannot convert undefined or null to object");
        }
        return Object.prototype.hasOwnProperty.call(Object(target), property);
      },
      configurable: true,
      writable: true
    });
  }
  if (window.__waaVM && typeof window.__waaVM.shutdown === "function") {
    try { window.__waaVM.shutdown(); } catch (_) {}
  }
  window.__waaVM = null;

  const digest = ${JSON.stringify(scriptDigest)};
  const entry = ${JSON.stringify(entryGlobal)};
  if (!entry) throw new Error("缺少 WAA 全局入口名");

  if (window.__waaScriptDigest !== digest || !window[entry] || typeof window[entry].a !== "function") {
    const source = ${JSON.stringify(interpreterSource)};
    if (!source) throw new Error("WAA 解释器源码为空");
    const script = document.createElement("script");
    script.textContent = source;
    (document.head || document.documentElement).appendChild(script);
    script.remove();
    window.__waaScriptDigest = digest;
  }

  const holder = window[entry];
  if (!holder || typeof holder.a !== "function") {
    throw new Error("WAA 解释器未暴露初始化函数: " + entry);
  }

  const bootstrapFlags = [${idsJson}, ${bucketsJson}];
  const savedToken = ${tokenJson};
  const initialState = savedToken.length > 0 ? savedToken : undefined;
  const noop = function () {};
  const loggers = [noop, noop, noop, noop];

  await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error("WAA VM 初始化超时"));
      }
    }, 15000);
    try {
      holder.a(
        ${JSON.stringify(bytecode)},
        function (snapshotFn, shutdownFn) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (typeof snapshotFn !== "function") {
            reject(new Error("WAA 解释器未返回 snapshot 函数"));
            return;
          }
          window.__waaVM = {
            snapshot: snapshotFn,
            shutdown: typeof shutdownFn === "function" ? shutdownFn : null
          };
          resolve(true);
        },
        true,
        undefined,
        noop,
        bootstrapFlags,
        initialState,
        false,
        loggers
      );
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    }
  });
  return { ok: true };
})()`;
  },

  snapshotExpression(digest: string, promptSample: string): string {
    return `(async () => {
  const vm = window.__waaVM;
  if (!vm || typeof vm.snapshot !== "function") {
    throw new Error("WAA VM 尚未就绪");
  }
  const field = document.getElementById("gg-prompt-input") || document.querySelector("ms-prompt-box textarea");
  const digestText = ${JSON.stringify(digest)};
  const nextSample = ${JSON.stringify(promptSample)};
  if (field && (digestText.length > 0 || nextSample.length > 0)) {
    const sampleText = nextSample.length > 0 ? nextSample : "hi";
    field.value = sampleText;
    try {
      field.dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType: "insertText", data: sampleText }));
    } catch (_) {
      field.dispatchEvent(new window.Event("input", { bubbles: true }));
    }
    field.dispatchEvent(new window.Event("change", { bubbles: true }));
  }
  const binding = digestText.length > 0 ? { content: digestText } : undefined;
  try {
    const proof = await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("WAA snapshot 计算超时"));
        }
      }, 15000);
      try {
        vm.snapshot(
          function (value) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(String(value || ""));
          },
          [binding, undefined, undefined, undefined]
        );
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    });
    return { proof };
  } finally {
    if (field && field.value !== "") {
      field.value = "";
    }
  }
})()`;
  },

  SHUTDOWN_EXPRESSION: `
        (() => {
          if (window.__waaVM && typeof window.__waaVM.shutdown === "function") {
            try { window.__waaVM.shutdown(); } catch (_) {}
          }
          window.__waaVM = null;
          return { ok: true };
        })()
    `,

  classifyInvalidProof(proof: string): string {
    if (proof.length === 0) return 'empty';
    let kind: string;
    const lower = proof.toLowerCase();
    if (lower.startsWith('fnl')) {
      if (proof.includes('SecurityError')) kind = 'FNL/SecurityError';
      else if (proof.includes('TypeError')) kind = 'FNL/TypeError';
      else if (proof.includes('ReferenceError')) kind = 'FNL/ReferenceError';
      else kind = 'FNL';
    } else if (proof.startsWith('~')) {
      kind = 'tilde-error';
    } else if (isHexProof(proof)) {
      kind = 'hex-fallback';
    } else {
      kind = 'non-bang';
    }
    return `${kind}, len=${proof.length}`;
  },
};

function isHexProof(proof: string): boolean {
  for (let index = 0; index < proof.length; index++) {
    const code = proof.charCodeAt(index);
    const isDigit = code >= 48 && code <= 57;
    const isLower = code >= 97 && code <= 102;
    const isUpper = code >= 65 && code <= 70;
    if (!isDigit && !isLower && !isUpper) return false;
  }
  return true;
}

/** 解释器源码缓存：内存 + 可选磁盘目录，摘要不符不写。 */
export class WaaInterpreterCache {
  private readonly dir: string | null;
  private readonly memory = new Map<string, string>();

  constructor(dir: string | null = null) {
    this.dir = dir;
  }

  async load(hash: string): Promise<string | null> {
    const cached = this.memory.get(hash);
    if (cached !== undefined) return cached;
    const file = this.fileFor(hash);
    if (file === null) return null;
    const stats = await stat(file).catch(() => null);
    if (stats === null || !stats.isFile()) return null;
    const bytes = await readFile(file).catch(() => null);
    if (bytes === null) return null;
    if (WaaProtocol.sha256Base64Url(bytes) !== hash) return null;
    const source = bytes.toString('utf8');
    this.memory.set(hash, source);
    return source;
  }

  async store(source: string, hash: string): Promise<void> {
    const bytes = Buffer.from(source, 'utf8');
    if (WaaProtocol.sha256Base64Url(bytes) !== hash) return;
    this.memory.set(hash, source);
    const file = this.fileFor(hash);
    if (file === null) return;
    try {
      const parent = dirname(file);
      await mkdir(parent, { recursive: true });
      const tmp = join(parent, `${basename(file)}.${randomUUID()}.tmp`);
      await writeFile(tmp, bytes);
      try {
        await rename(tmp, file);
      } catch {
        await writeFile(file, bytes);
        await rm(tmp, { force: true });
      }
    } catch {
      // 缓存写入失败不影响主流程。
    }
  }

  private fileFor(hash: string): string | null {
    if (this.dir === null) return null;
    let safe = '';
    for (let index = 0; index < hash.length; index++) {
      const char = hash[index];
      if (SAFE_FILE_CHAR.test(char)) safe += char;
    }
    if (safe.length === 0) return null;
    return join(this.dir, `${safe}.js`);
  }
}
