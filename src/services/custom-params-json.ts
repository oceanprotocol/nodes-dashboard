import { CustomParam } from '@/types/huggingface';

type JsonParamValue = string | number | boolean | object;

const NUMBER_PATTERN = /^-?\d+(\.\d+)?$/;

function toJsonValue(value: string): JsonParamValue {
  const trimmed = value.trim();
  if (!trimmed) {
    return true;
  }
  if (NUMBER_PATTERN.test(trimmed) && String(Number(trimmed)) === trimmed) {
    return Number(trimmed);
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

/**
 * Serialize custom params as a JSON object: bare flags become `true`, bare `no-<key>` / `--no-<key>`
 * flags `<key>: false`, numeric values numbers, and JSON-encoded values (`{...}` / `[...]`) nested
 * objects. Single-dash flags such as `-no-kvu` are kept verbatim, since `false` re-emits as `--no-<key>`.
 * Later rows win on a repeated key, matching the command line, where the last occurrence of a flag wins.
 */
export function customParamsToJson(params: CustomParam[]): string {
  if (params.length === 0) {
    return '{}';
  }
  const object: Record<string, JsonParamValue> = {};
  for (const { key, value } of params) {
    const negated = key.trim().match(/^(?:--)?no-(.+)$/);
    if (negated && !value.trim()) {
      object[negated[1]] = false;
    } else {
      object[key.trim()] = toJsonValue(value);
    }
  }
  return JSON.stringify(object, null, 2);
}

/**
 * Parse a JSON object into custom params. `true` is a bare flag, `false` its negated `--no-<key>`
 * form, objects and arrays are passed as a single JSON-encoded value. An empty text means no params.
 */
export function parseCustomParamsJson(text: string): { params: CustomParam[] } | { error: string } {
  if (!text.trim()) {
    return { params: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { error: `Invalid JSON: ${error instanceof Error ? error.message : 'could not parse.'}` };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { error: 'Must be a JSON object, e.g. { "max-num-seqs": 256 }.' };
  }
  const params: CustomParam[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (value === true) {
      params.push({ key, value: '' });
    } else if (value === false) {
      params.push({ key: `no-${key.trim().replace(/^-+/, '')}`, value: '' });
    } else if (typeof value === 'string') {
      params.push({ key, value });
    } else if (typeof value === 'number') {
      params.push({ key, value: String(value) });
    } else if (typeof value === 'object' && value !== null) {
      params.push({ key, value: JSON.stringify(value) });
    } else {
      return { error: `Unsupported value for "${key}". Use a string, number, boolean, object or array.` };
    }
  }
  return { params };
}
