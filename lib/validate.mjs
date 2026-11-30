// Validates a bench-v1 payload: the JSON Schema in schema/bench-v1.schema.json, then the
// cross-field rules the schema cannot express. Standard library only.
//
// Result: { ok: true, payload } or { ok: false, code, detail }. `code` is one of REASONS and is
// what the shared fixtures check (fixtures/invalid/<code>--<name>.json). `detail` names the
// field and the limit, never a string the submitter wrote, so it is safe to post in a comment.
//
// Checks run in a fixed order and stop at the first failure:
//   too-large, not-json, not-object, version, then the schema walk (missing-field,
//   unknown-field, type, range, in document order of the schema), then the cross-field rules
//   in the order of CROSS_RULES below.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SCHEMA = JSON.parse(
  readFileSync(fileURLToPath(new URL('../schema/bench-v1.schema.json', import.meta.url)), 'utf8'),
);

/** Largest payload text accepted, in UTF-8 bytes. The launcher's are about 600. */
export const MAX_BYTES = 8192;

/** Lowest floor of each band, in play_stats BANDS order. */
export const BAND_FLOORS = [60, 30, 20, 10, 5, 0];
/** Highest value of each band; the top band ends at the schema's frame-rate maximum. */
export const BAND_CEILINGS = [1000, 60, 30, 20, 10, 5];

export const REASONS = {
  'too-large': `payload is larger than ${MAX_BYTES} bytes`,
  'not-json': 'payload is not valid JSON',
  'not-object': 'payload is not a JSON object',
  version: 'unknown schema version',
  'missing-field': 'a required field is missing',
  'unknown-field': 'a field that bench-v1 does not define',
  type: 'a field has the wrong type',
  range: 'a field is out of range, too long or not in the allowed form',
  'lows-order': 'fps.p1 <= fps.p5 <= fps.med does not hold',
  'avg-bounds': 'fps.avg is outside what the bands allow',
  'bands-sum': 'fps.bands do not sum to 100 ± 1',
  'reading-window': 'fps.t0 / fps.t1 do not fit the session',
  'reading-count': 'fps.n is too high for the time between t0 and t1 at interval iv',
  'mem-ram': 'mem.ram is above the PC\'s RAM + 8 GB',
  'mem-vram': 'mem.vram is above the card\'s memory + 0.5 GB',
  'tel-counts': 'telemetry counts are not consistent with the session',
  'runner-os': 'run is set but os is not macos',
};

class Refusal extends Error {
  constructor(code, detail) {
    super(detail);
    this.code = code;
    this.detail = detail;
  }
}

const fail = (code, detail) => {
  throw new Refusal(code, detail);
};

const typeOf = (value) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
};

const typeMatches = (value, type) => {
  const actual = typeOf(value);
  if (type === 'number') return actual === 'number' || actual === 'integer';
  return actual === type;
};

const codePoints = (s) => [...s].length;

/** Walks the subset of JSON Schema the bench schema uses. */
function walk(schema, value, path) {
  const at = path || '(root)';
  if ('const' in schema && value !== schema.const) {
    fail(path === 'v' ? 'version' : 'range', `${at} must be ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    // A value of the wrong JSON type for an enum of strings is still "not allowed".
    fail('range', `${at} is not one of the allowed values`);
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(value, t))) {
      fail('type', `${at} must be ${types.join(' or ')}`);
    }
  }
  if (value === null) return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('range', `${at} must be finite`);
    if ('minimum' in schema && value < schema.minimum) fail('range', `${at} must be >= ${schema.minimum}`);
    if ('exclusiveMinimum' in schema && value <= schema.exclusiveMinimum) {
      fail('range', `${at} must be > ${schema.exclusiveMinimum}`);
    }
    if ('maximum' in schema && value > schema.maximum) fail('range', `${at} must be <= ${schema.maximum}`);
  }
  if (typeof value === 'string') {
    const length = codePoints(value);
    if ('minLength' in schema && length < schema.minLength) fail('range', `${at} is too short`);
    if ('maxLength' in schema && length > schema.maxLength) {
      fail('range', `${at} is longer than ${schema.maxLength} characters`);
    }
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) {
      fail('range', `${at} is not in the allowed form`);
    }
  }
  if (Array.isArray(value)) {
    if ('minItems' in schema && value.length < schema.minItems) fail('range', `${at} needs at least ${schema.minItems} items`);
    if ('maxItems' in schema && value.length > schema.maxItems) fail('range', `${at} allows at most ${schema.maxItems} items`);
    if (schema.items) value.forEach((item, i) => walk(schema.items, item, `${path}[${i}]`));
  }
  if (typeOf(value) === 'object') {
    for (const key of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        fail('missing-field', `${path ? `${path}.` : ''}${key} is missing`);
      }
    }
    if (schema.additionalProperties === false) {
      const known = new Set(Object.keys(schema.properties || {}));
      for (const key of Object.keys(value)) {
        // The key itself may be anything the submitter typed, so it is not echoed.
        if (!known.has(key)) fail('unknown-field', `${at} has a field that bench-v1 does not define`);
      }
    }
    for (const [key, sub] of Object.entries(schema.properties || {})) {
      if (Object.prototype.hasOwnProperty.call(value, key)) walk(sub, value[key], path ? `${path}.${key}` : key);
    }
  }
}

/**
 * The lowest and highest average the bands allow. Each band's shown percentage is a rounding of
 * its true share, so the true share lies within ±1 point of it (within 0..1). The bound puts as
 * much share as allowed in the highest (or lowest) bands.
 */
export function avgBounds(bands) {
  const lo = bands.map((r) => Math.max(0, (r - 1) / 100));
  const hi = bands.map((r) => Math.min(1, (r + 1) / 100));
  const extreme = (values, order) => {
    const share = [...lo];
    let left = 1 - share.reduce((a, b) => a + b, 0);
    for (const i of order) {
      const add = Math.min(hi[i] - share[i], Math.max(0, left));
      share[i] += add;
      left -= add;
    }
    return share.reduce((sum, s, i) => sum + s * values[i], 0);
  };
  // Highest: fill from the top band down using ceilings. Lowest: from the bottom band up using floors.
  return {
    min: extreme(BAND_FLOORS, [5, 4, 3, 2, 1, 0]),
    max: extreme(BAND_CEILINGS, [0, 1, 2, 3, 4, 5]),
  };
}

/** Tolerance for values the launcher rounds to one decimal. */
const ROUNDING = 0.05 + 1e-9;

const CROSS_RULES = [
  ['lows-order', (p) => {
    const f = p.fps;
    if (!f) return;
    if (f.p1 > f.p5) fail('lows-order', 'fps.p1 is above fps.p5');
    if (f.p5 > f.med) fail('lows-order', 'fps.p5 is above fps.med');
  }],
  ['bands-sum', (p) => {
    if (!p.fps) return;
    const sum = p.fps.bands.reduce((a, b) => a + b, 0);
    if (sum < 99 || sum > 101) fail('bands-sum', `fps.bands sum to ${sum}, not 100 ± 1`);
  }],
  ['avg-bounds', (p) => {
    const f = p.fps;
    if (!f) return;
    const { min, max } = avgBounds(f.bands);
    if (f.avg < min - ROUNDING || f.avg > max + ROUNDING) {
      fail('avg-bounds', `fps.avg ${f.avg} is outside ${min.toFixed(2)}..${max.toFixed(2)} allowed by fps.bands`);
    }
    // At most 1 % of the readings lie below the 1 % low, so the average cannot be far below it.
    if (f.avg < f.p1 * 0.99 - ROUNDING) fail('avg-bounds', 'fps.avg is below fps.p1');
  }],
  ['reading-window', (p) => {
    const f = p.fps;
    if (!f) return;
    if (f.t1 < f.t0) fail('reading-window', 'fps.t1 is before fps.t0');
    if (f.t1 > p.len + 1) fail('reading-window', 'fps.t1 is after the end of the session (len)');
  }],
  ['reading-count', (p) => {
    const f = p.fps;
    if (!f || f.iv === null) return;
    // Half the gaps between readings are at least iv (iv is their median), so
    // (n - 1) / 2 * iv <= t1 - t0, with a second of slack for whole-second t0 and t1.
    const allowed = (2 * (f.t1 - f.t0 + 1)) / f.iv + 2;
    if (f.n > allowed) fail('reading-count', `fps.n ${f.n} is above ${Math.floor(allowed)} for the reading window at interval iv`);
  }],
  ['mem-ram', (p) => {
    if (p.mem.ram !== null && p.mem.ram > p.ram + 8) fail('mem-ram', 'mem.ram is above ram + 8 GB');
  }],
  ['mem-vram', (p) => {
    if (p.mem.vram !== null && p.mem.vram > p.vram + 0.5) fail('mem-vram', 'mem.vram is above vram + 0.5 GB');
  }],
  ['tel-counts', (p) => {
    const t = p.tel;
    if (t.dips !== null) {
      if (!p.fps && t.dips > 0) fail('tel-counts', 'tel.dips counts readings but fps is null');
      if (p.fps && t.dips > p.fps.n) fail('tel-counts', 'tel.dips is above fps.n');
    }
    if (t.ttff !== null && t.ttff > p.len + 1) fail('tel-counts', 'tel.ttff is after the end of the session (len)');
  }],
  ['runner-os', (p) => {
    if (p.run !== null && p.os !== 'macos') fail('runner-os', 'run is set but os is not macos');
  }],
];

/** Checks one parsed payload. Throws Refusal. */
export function checkPayload(payload) {
  if (typeOf(payload) !== 'object') fail('not-object', 'payload is not a JSON object');
  if (!Object.prototype.hasOwnProperty.call(payload, 'v')) fail('missing-field', 'v is missing');
  if (payload.v !== 1) fail('version', 'v must be 1');
  walk(SCHEMA, payload, '');
  for (const [, rule] of CROSS_RULES) rule(payload);
}

/** Validates payload text (as pasted into the issue). */
export function validateText(text) {
  try {
    if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) fail('too-large', REASONS['too-large']);
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      fail('not-json', REASONS['not-json']);
    }
    checkPayload(payload);
    return { ok: true, payload };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, code: error.code, detail: error.detail };
    throw error;
  }
}

/** Validates an already-parsed value. */
export function validate(payload) {
  try {
    checkPayload(payload);
    return { ok: true, payload };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, code: error.code, detail: error.detail };
    throw error;
  }
}
