const GEMINI_TARGET = /^\/v1(?:beta)?\/models\/([^/:]+):(generateContent|streamGenerateContent)$/;

export interface GeminiTarget {
  model: string;
  action: 'generateContent' | 'streamGenerateContent';
}

export function parseGeminiAction(path: string): GeminiTarget | null {
  const match = GEMINI_TARGET.exec(path);
  if (!match) return null;
  return { model: match[1]!, action: match[2] as GeminiTarget['action'] };
}

function collapseSlashes(path: string): string {
  let out = '';
  let previousSlash = false;
  for (const char of path) {
    if (char === '/') {
      if (!previousSlash) out += '/';
      previousSlash = true;
    } else {
      out += char;
      previousSlash = false;
    }
  }
  if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function isGeminiModelListPath(collapsed: string): boolean {
  const segments = collapsed.split('/');
  for (let index = segments.length - 2; index >= 1; index--) {
    if (segments[index] === 'v1beta') return true;
    if (segments[index] === 'v1') return false;
  }
  return false;
}

function rewriteGeminiAction(collapsed: string): string | null {
  const action = collapsed.endsWith(':streamGenerateContent')
    ? 'streamGenerateContent'
    : collapsed.endsWith(':generateContent')
      ? 'generateContent'
      : null;
  if (action === null) return null;
  const lastSlash = collapsed.lastIndexOf('/');
  if (lastSlash < 0) return null;
  const tail = collapsed.slice(lastSlash + 1);
  const model = tail.slice(0, tail.length - action.length - 1);
  if (model.length === 0 || model.includes(':')) return null;
  const prefix = collapsed.slice(0, lastSlash);
  if (prefix.endsWith('/v1beta/models')) return `/v1beta/models/${model}:${action}`;
  if (prefix.endsWith('/v1/models')) return `/v1/models/${model}:${action}`;
  if (prefix.endsWith('/models')) return `/v1beta/models/${model}:${action}`;
  return null;
}

export function canonicalPath(rawPath: string, compatible: boolean): string {
  if (!compatible || !rawPath.startsWith('/')) return rawPath;
  const collapsed = collapseSlashes(rawPath);
  if (collapsed.endsWith('/models')) return isGeminiModelListPath(collapsed) ? '/v1beta/models' : '/v1/models';
  if (collapsed.endsWith('/chat/completions')) return '/v1/chat/completions';
  return rewriteGeminiAction(collapsed) ?? collapsed;
}
