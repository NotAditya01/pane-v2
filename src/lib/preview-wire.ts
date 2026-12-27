import type { PanePreview } from '@pane/core';

const ESCAPED_RECORD = '__paneRecord';
const BIGINT_TAG = '__paneBigInt';
const BIGINT_RE = /^-?\d+$/;

function isTaggedBigInt(value: unknown): value is { [BIGINT_TAG]: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  return keys.length === 1 && keys[0] === BIGINT_TAG && typeof record[BIGINT_TAG] === 'string' && BIGINT_RE.test(record[BIGINT_TAG]);
}

function reviveValue(value: unknown): unknown {
  if (isTaggedBigInt(value)) {
    return BigInt(value[BIGINT_TAG]);
  }
  if (Array.isArray(value)) {
    return value.map(reviveValue);
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const escaped = record[ESCAPED_RECORD];
    const pairs = Object.keys(record).length === 1 && Array.isArray(escaped) &&
      escaped.every(pair => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string')
      ? escaped : Object.entries(record);
    return Object.fromEntries(pairs.map(([key, item]) => [key, reviveValue(item)]));
  }
  return value;
}

/**
 * Serializes a `PanePreview` (or envelope containing one) to JSON, preserving
 * `bigint` values losslessly and encoding SDK `xdr.ScVal` instances as base64.
 */
export function stringifyPanePreview<T = PanePreview>(payload: T): string {
  return JSON.stringify(payload, function (key, value) {
    if (key === 'scVal') {
      const orig = (this as Record<string, { toXdr?: (fmt: 'base64') => string }>)[key];
      if (typeof orig?.toXdr === 'function') {
        return orig.toXdr('base64');
      }
    }
    if (value && typeof value === 'object' && !Array.isArray(value) &&
        (isTaggedBigInt(value) || Object.prototype.hasOwnProperty.call(value, ESCAPED_RECORD))) {
      return { [ESCAPED_RECORD]: Object.entries(value) };
    }
    if (typeof value === 'bigint') {
      return { [BIGINT_TAG]: value.toString(10) };
    }
    return value;
  });
}

/**
 * Revives tagged `bigint` fields inside a parsed JSON payload back to native `bigint`.
 */
export function revivePanePreview<T = PanePreview>(data: unknown): T {
  return reviveValue(data) as T;
}

/**
 * Parses a JSON string produced by `stringifyPanePreview` back into a `PanePreview`
 * with native `bigint` values intact (required by `<PaneCard />` delta checks).
 */
export function parsePanePreview<T = PanePreview>(json: string): T {
  return revivePanePreview<T>(JSON.parse(json));
}
