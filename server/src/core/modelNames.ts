export const THINKING_SUFFIXES = ['-minimal', '-low', '-medium', '-high', '-xhigh'];

export function canonicalUpstreamModel(raw: string): string {
  let name = raw.trim();
  if (name.startsWith('models/')) name = name.slice('models/'.length);
  if (name.length === 0) return '';
  const lower = name.toLowerCase();
  const suffix = THINKING_SUFFIXES.find((candidate) => lower.endsWith(candidate));
  if (suffix) name = name.slice(0, name.length - suffix.length);
  if (name.startsWith('pg-')) name = name.slice('pg-'.length);
  return name;
}

export function canonicalDisplayModel(raw: string): string {
  const upstream = canonicalUpstreamModel(raw);
  if (upstream.length === 0) return '';
  return upstream.startsWith('pg-') ? upstream : `pg-${upstream}`;
}

export function isExcludedAlias(upstreamModel: string): boolean {
  return upstreamModel.trim().toLowerCase().endsWith('-latest');
}

const VALID_MODEL_ID = /^[a-z0-9_.-]+$/;

export function isValidModelId(name: string): boolean {
  return VALID_MODEL_ID.test(name);
}
