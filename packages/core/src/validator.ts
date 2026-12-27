import { xdr } from '@stellar/stellar-sdk';
import { isPrintableAscii, sha256Utf8Hex } from './format.js';
import type {
  DescriptorDocument,
  DescriptorPath,
  FieldFormat,
  FunctionDescriptor,
  Sep48Spec,
  Sep48StructSpec,
  Sep48Type,
  ValidationIssue,
  ValidationResult,
} from './types.js';

// --- Layer 2: Pure-TS CSP-safe Appendix A (draft 2020-12) Schema Validator ---
// Zero runtime code generation (no `new Function` / `eval`), safe under strict CSP.

const HEX64_RE = /^[0-9a-f]{64}$/;
const FN_NAME_RE = /^[A-Za-z0-9_]*$/;
const ENUM_KEY_RE = /^(0|-?[1-9][0-9]*)$/;
const ALLOWED_FORMATS = new Set<string>([
  'amount',
  'timestamp',
  'duration',
  'percent',
  'bool',
  'enum',
]);
const ALLOWED_FUNCTION_KEYS = new Set(['intent', 'auth', 'fields']);
const ALLOWED_FIELD_KEYS = new Set([
  'path',
  'label',
  'format',
  'token',
  'decimals',
  'true',
  'false',
  'values',
  'role',
]);
const ALLOWED_FIELD_ROLES = new Set<string>(['spend', 'output', 'info']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validateSchemaPath(val: unknown, loc: string, issues: ValidationIssue[]): void {
  if (!Array.isArray(val) || val.length < 1) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: `${loc} must be a non-empty path array`,
      path: loc,
    });
    return;
  }
  const first = val[0];
  if (typeof first !== 'string' || first.length > 30) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: `${loc}/0 must be a string with maxLength 30`,
      path: `${loc}/0`,
    });
  }
  for (let i = 1; i < val.length; i++) {
    const seg = val[i];
    const segLoc = `${loc}/${i}`;
    if (typeof seg === 'string') {
      if (seg.length > 30) {
        issues.push({
          layer: 2,
          code: 'SCHEMA_VALIDATION_ERROR',
          message: `${segLoc} string segment exceeds maxLength 30`,
          path: segLoc,
        });
      }
    } else if (typeof seg === 'number') {
      if (!Number.isInteger(seg) || seg < -2147483648 || seg > 2147483647) {
        issues.push({
          layer: 2,
          code: 'SCHEMA_VALIDATION_ERROR',
          message: `${segLoc} integer segment must be a 32-bit signed integer`,
          path: segLoc,
        });
      }
    } else {
      issues.push({
        layer: 2,
        code: 'SCHEMA_VALIDATION_ERROR',
        message: `${segLoc} must be a string or 32-bit signed integer`,
        path: segLoc,
      });
    }
  }
}

function validateSchemaToken(val: unknown, loc: string, issues: ValidationIssue[]): void {
  if (!isPlainObject(val)) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: `${loc} must be an object`,
      path: loc,
    });
    return;
  }
  const keys = Object.keys(val);
  if (keys.length === 1 && keys[0] === 'self') {
    if (val.self !== true) {
      issues.push({
        layer: 2,
        code: 'SCHEMA_VALIDATION_ERROR',
        message: `${loc}/self must be true`,
        path: `${loc}/self`,
      });
    }
    return;
  }
  if (keys.length === 1 && keys[0] === 'path') {
    validateSchemaPath(val.path, `${loc}/path`, issues);
    return;
  }
  issues.push({
    layer: 2,
    code: 'SCHEMA_VALIDATION_ERROR',
    message: `${loc} must be either { "self": true } or { "path": [...] }`,
    path: loc,
  });
}

function validateSchemaField(val: unknown, loc: string, issues: ValidationIssue[]): void {
  if (!isPlainObject(val)) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: `${loc} must be an object`,
      path: loc,
    });
    return;
  }
  for (const k of Object.keys(val)) {
    if (!ALLOWED_FIELD_KEYS.has(k)) {
      issues.push({
        layer: 2,
        code: 'SCHEMA_VALIDATION_ERROR',
        message: `${loc} must NOT have additional property "${k}"`,
        path: loc,
      });
    }
  }
  if (!('path' in val)) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: `${loc} must have required property "path"`,
      path: loc,
    });
  } else {
    validateSchemaPath(val.path, `${loc}/path`, issues);
  }
  if (typeof val.label !== 'string' || val.label.length < 1 || !isPrintableAscii(val.label)) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: `${loc}/label must be a non-empty printable ASCII string`,
      path: `${loc}/label`,
    });
  }

  const fmt = val.format;
  if (fmt !== undefined && (typeof fmt !== 'string' || !ALLOWED_FORMATS.has(fmt))) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: `${loc}/format must be one of amount, timestamp, duration, percent, bool, enum`,
      path: `${loc}/format`,
    });
  }

  if (val.role !== undefined && (typeof val.role !== 'string' || !ALLOWED_FIELD_ROLES.has(val.role))) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: `${loc}/role must be one of spend, output, info`,
      path: `${loc}/role`,
    });
  }

  // Conditional format requirements
  if (fmt === 'amount') {
    if (!('token' in val)) {
      issues.push({
        layer: 2,
        code: 'SCHEMA_VALIDATION_ERROR',
        message: `${loc} must have required property "token" when format is "amount"`,
        path: loc,
      });
    } else {
      validateSchemaToken(val.token, `${loc}/token`, issues);
    }
  } else if ('token' in val) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: `${loc} must NOT have property "token" unless format is "amount"`,
      path: loc,
    });
  }

  if (fmt === 'percent') {
    if (
      typeof val.decimals !== 'number' ||
      !Number.isInteger(val.decimals) ||
      val.decimals < 0 ||
      val.decimals > 38
    ) {
      issues.push({
        layer: 2,
        code: 'SCHEMA_VALIDATION_ERROR',
        message: `${loc}/decimals must be an integer between 0 and 38 when format is "percent"`,
        path: `${loc}/decimals`,
      });
    }
  } else if ('decimals' in val) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: `${loc} must NOT have property "decimals" unless format is "percent"`,
      path: loc,
    });
  }

  if (fmt === 'bool') {
    if (typeof val.true !== 'string' || val.true.length < 1 || !isPrintableAscii(val.true)) {
      issues.push({
        layer: 2,
        code: 'SCHEMA_VALIDATION_ERROR',
        message: `${loc}/true must be a non-empty printable ASCII string when format is "bool"`,
        path: `${loc}/true`,
      });
    }
    if (typeof val.false !== 'string' || val.false.length < 1 || !isPrintableAscii(val.false)) {
      issues.push({
        layer: 2,
        code: 'SCHEMA_VALIDATION_ERROR',
        message: `${loc}/false must be a non-empty printable ASCII string when format is "bool"`,
        path: `${loc}/false`,
      });
    }
  } else if ('true' in val || 'false' in val) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: `${loc} must NOT have "true"/"false" unless format is "bool"`,
      path: loc,
    });
  }

  if (fmt === 'enum') {
    if (!isPlainObject(val.values) || Object.keys(val.values).length < 1) {
      issues.push({
        layer: 2,
        code: 'SCHEMA_VALIDATION_ERROR',
        message: `${loc}/values must be a non-empty object when format is "enum"`,
        path: `${loc}/values`,
      });
    } else {
      for (const [ek, ev] of Object.entries(val.values)) {
        if (!ENUM_KEY_RE.test(ek)) {
          issues.push({
            layer: 2,
            code: 'SCHEMA_VALIDATION_ERROR',
            message: `${loc}/values property "${ek}" must be a canonical integer string`,
            path: `${loc}/values/${ek}`,
          });
        }
        if (typeof ev !== 'string' || ev.length < 1 || !isPrintableAscii(ev)) {
          issues.push({
            layer: 2,
            code: 'SCHEMA_VALIDATION_ERROR',
            message: `${loc}/values/${ek} must be a non-empty printable ASCII string`,
            path: `${loc}/values/${ek}`,
          });
        }
      }
    }
  } else if ('values' in val) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: `${loc} must NOT have property "values" unless format is "enum"`,
      path: loc,
    });
  }
}

function validateSchemaDocument(value: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!isPlainObject(value)) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: '/ must be an object',
      path: '/',
    });
    return issues;
  }

  if (value.version !== 1) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: '/version must be equal to constant 1',
      path: '/version',
    });
  }

  if (!Array.isArray(value.wasm_hashes) || value.wasm_hashes.length < 1) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: '/wasm_hashes must be a non-empty array of 64-char lowercase hex strings',
      path: '/wasm_hashes',
    });
  } else {
    for (let i = 0; i < value.wasm_hashes.length; i++) {
      const h = value.wasm_hashes[i];
      if (typeof h !== 'string' || !HEX64_RE.test(h)) {
        issues.push({
          layer: 2,
          code: 'SCHEMA_VALIDATION_ERROR',
          message: `/wasm_hashes/${i} must match ^[0-9a-f]{64}$`,
          path: `/wasm_hashes/${i}`,
        });
      }
    }
  }

  if (!isPlainObject(value.functions)) {
    issues.push({
      layer: 2,
      code: 'SCHEMA_VALIDATION_ERROR',
      message: '/functions must be an object',
      path: '/functions',
    });
  } else {
    for (const [fnName, fnVal] of Object.entries(value.functions)) {
      const fnLoc = `/functions/${fnName}`;
      if (!FN_NAME_RE.test(fnName) || fnName.length > 32) {
        issues.push({
          layer: 2,
          code: 'SCHEMA_VALIDATION_ERROR',
          message: `${fnLoc} function name must match ^[A-Za-z0-9_]*$ and maxLength 32`,
          path: fnLoc,
        });
      }
      if (!isPlainObject(fnVal)) {
        issues.push({
          layer: 2,
          code: 'SCHEMA_VALIDATION_ERROR',
          message: `${fnLoc} must be an object`,
          path: fnLoc,
        });
        continue;
      }
      for (const k of Object.keys(fnVal)) {
        if (!ALLOWED_FUNCTION_KEYS.has(k)) {
          issues.push({
            layer: 2,
            code: 'SCHEMA_VALIDATION_ERROR',
            message: `${fnLoc} must NOT have additional property "${k}"`,
            path: fnLoc,
          });
        }
      }
      if (
        typeof fnVal.intent !== 'string' ||
        fnVal.intent.length < 1 ||
        !isPrintableAscii(fnVal.intent)
      ) {
        issues.push({
          layer: 2,
          code: 'SCHEMA_VALIDATION_ERROR',
          message: `${fnLoc}/intent must be a non-empty printable ASCII string`,
          path: `${fnLoc}/intent`,
        });
      }
      if (fnVal.auth !== undefined) {
        validateSchemaPath(fnVal.auth, `${fnLoc}/auth`, issues);
      }
      if (fnVal.fields !== undefined) {
        if (!Array.isArray(fnVal.fields)) {
          issues.push({
            layer: 2,
            code: 'SCHEMA_VALIDATION_ERROR',
            message: `${fnLoc}/fields must be an array`,
            path: `${fnLoc}/fields`,
          });
        } else {
          for (let i = 0; i < fnVal.fields.length; i++) {
            validateSchemaField(fnVal.fields[i], `${fnLoc}/fields/${i}`, issues);
          }
        }
      }
    }
  }

  return issues;
}

// --- Layer 1: Strict Duplicate-Key JSON Parser + Canonical Printable ASCII Check ---

const CANONICAL_RAW_ASCII_RE = /^[\x09\x0A\x0D\x20-\x7E]*$/;

interface JsonParseResult {
  value?: unknown;
  issues: ValidationIssue[];
}

/**
 * Recursive-descent JSON parser that rejects ANY duplicate object key at any depth (§1),
 * and rejects any string containing characters outside printable ASCII (U+0020..U+007E).
 */
function parseJsonStrict(raw: string): JsonParseResult {
  const issues: ValidationIssue[] = [];

  if (!CANONICAL_RAW_ASCII_RE.test(raw)) {
    issues.push({
      layer: 1,
      code: 'NON_ASCII_DESCRIPTOR',
      message: 'Descriptor JSON MUST contain strictly printable ASCII characters (U+0020..U+007E plus standard JSON whitespace).',
    });
    return { issues };
  }

  let pos = 0;
  const len = raw.length;

  function skipWs(): void {
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos++;
      } else {
        break;
      }
    }
  }

  function parseString(jsonPath: string): string {
    if (raw[pos] !== '"') {
      throw new SyntaxError(`Expected '"' at position ${pos}`);
    }
    pos++; // skip opening quote
    let out = '';
    while (pos < len) {
      const ch = raw[pos]!;
      if (ch === '"') {
        pos++;
        if (!isPrintableAscii(out)) {
          issues.push({
            layer: 1,
            code: 'NON_ASCII_STRING',
            message: `String at ${jsonPath} contains non-printable or non-ASCII characters.`,
            path: jsonPath,
          });
        }
        return out;
      }
      if (ch === '\\') {
        pos++;
        if (pos >= len) throw new SyntaxError('Unterminated escape sequence');
        const esc = raw[pos]!;
        pos++;
        switch (esc) {
          case '"':
            out += '"';
            break;
          case '\\':
            out += '\\';
            break;
          case '/':
            out += '/';
            break;
          case 'b':
            out += '\b';
            break;
          case 'f':
            out += '\f';
            break;
          case 'n':
            out += '\n';
            break;
          case 'r':
            out += '\r';
            break;
          case 't':
            out += '\t';
            break;
          case 'u': {
            const hex = raw.slice(pos, pos + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              throw new SyntaxError(`Invalid \\u escape at position ${pos}`);
            }
            pos += 4;
            const code = parseInt(hex, 16);
            out += String.fromCharCode(code);
            break;
          }
          default:
            throw new SyntaxError(`Invalid escape '\\${esc}' at position ${pos - 1}`);
        }
      } else {
        const code = ch.charCodeAt(0);
        if (code < 0x20) {
          throw new SyntaxError(`Unescaped control character at position ${pos}`);
        }
        out += ch;
        pos++;
      }
    }
    throw new SyntaxError('Unterminated string');
  }

  function parseNumber(): number {
    const start = pos;
    if (raw[pos] === '-') pos++;
    if (pos >= len) throw new SyntaxError('Unexpected end of number');
    if (raw[pos] === '0') {
      pos++;
    } else if (raw[pos]! >= '1' && raw[pos]! <= '9') {
      while (pos < len && raw[pos]! >= '0' && raw[pos]! <= '9') pos++;
    } else {
      throw new SyntaxError(`Invalid number at position ${pos}`);
    }
    if (raw[pos] === '.') {
      pos++;
      if (pos >= len || raw[pos]! < '0' || raw[pos]! > '9') {
        throw new SyntaxError(`Invalid fraction at position ${pos}`);
      }
      while (pos < len && raw[pos]! >= '0' && raw[pos]! <= '9') pos++;
    }
    if (raw[pos] === 'e' || raw[pos] === 'E') {
      pos++;
      if (raw[pos] === '+' || raw[pos] === '-') pos++;
      if (pos >= len || raw[pos]! < '0' || raw[pos]! > '9') {
        throw new SyntaxError(`Invalid exponent at position ${pos}`);
      }
      while (pos < len && raw[pos]! >= '0' && raw[pos]! <= '9') pos++;
    }
    return Number(raw.slice(start, pos));
  }

  function parseObject(jsonPath: string): Record<string, unknown> {
    pos++; // skip '{'
    skipWs();
    const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const seen = new Set<string>();
    if (raw[pos] === '}') {
      pos++;
      return { ...obj };
    }
    while (true) {
      skipWs();
      if (raw[pos] !== '"') {
        throw new SyntaxError(`Expected object key at position ${pos}`);
      }
      const key = parseString(`${jsonPath}.<key>`);
      const childPath = `${jsonPath}.${key}`;
      if (seen.has(key)) {
        issues.push({
          layer: 1,
          code: 'DUPLICATE_JSON_KEY',
          message: `Duplicate JSON object key "${key}" at ${jsonPath} invalidates the entire descriptor (§1).`,
          path: childPath,
        });
      }
      seen.add(key);
      skipWs();
      if (raw[pos] !== ':') {
        throw new SyntaxError(`Expected ':' at position ${pos}`);
      }
      pos++;
      skipWs();
      obj[key] = parseValue(childPath);
      skipWs();
      if (raw[pos] === '}') {
        pos++;
        return { ...obj };
      }
      if (raw[pos] !== ',') {
        throw new SyntaxError(`Expected ',' or '}' at position ${pos}`);
      }
      pos++;
    }
  }

  function parseArray(jsonPath: string): unknown[] {
    pos++; // skip '['
    skipWs();
    const arr: unknown[] = [];
    if (raw[pos] === ']') {
      pos++;
      return arr;
    }
    let idx = 0;
    while (true) {
      skipWs();
      arr.push(parseValue(`${jsonPath}[${idx}]`));
      idx++;
      skipWs();
      if (raw[pos] === ']') {
        pos++;
        return arr;
      }
      if (raw[pos] !== ',') {
        throw new SyntaxError(`Expected ',' or ']' at position ${pos}`);
      }
      pos++;
    }
  }

  function parseValue(jsonPath: string): unknown {
    skipWs();
    if (pos >= len) throw new SyntaxError('Unexpected end of JSON input');
    const ch = raw[pos]!;
    if (ch === '{') return parseObject(jsonPath);
    if (ch === '[') return parseArray(jsonPath);
    if (ch === '"') return parseString(jsonPath);
    if (ch === 't') {
      if (raw.slice(pos, pos + 4) === 'true') {
        pos += 4;
        return true;
      }
      throw new SyntaxError(`Unexpected token at position ${pos}`);
    }
    if (ch === 'f') {
      if (raw.slice(pos, pos + 5) === 'false') {
        pos += 5;
        return false;
      }
      throw new SyntaxError(`Unexpected token at position ${pos}`);
    }
    if (ch === 'n') {
      if (raw.slice(pos, pos + 4) === 'null') {
        pos += 4;
        return null;
      }
      throw new SyntaxError(`Unexpected token at position ${pos}`);
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      return parseNumber();
    }
    throw new SyntaxError(`Unexpected character '${ch}' at position ${pos}`);
  }

  try {
    const value = parseValue('$');
    skipWs();
    if (pos !== len) {
      issues.push({
        layer: 1,
        code: 'INVALID_JSON',
        message: `Unexpected trailing characters at position ${pos}.`,
      });
      return { issues };
    }
    return { value, issues };
  } catch (err) {
    issues.push({
      layer: 1,
      code: 'INVALID_JSON',
      message: err instanceof Error ? err.message : 'Invalid JSON syntax.',
    });
    return { issues };
  }
}

// --- SEP-48 XDR Spec Parser ---

function mapScSpecTypeDef(typeDef: xdr.ScSpecTypeDef): Sep48Type {
  switch (typeDef.type) {
    case 'scSpecTypeVal':
      return { kind: 'val' };
    case 'scSpecTypeBool':
      return { kind: 'bool' };
    case 'scSpecTypeVoid':
      return { kind: 'void' };
    case 'scSpecTypeError':
      return { kind: 'error' };
    case 'scSpecTypeU32':
      return { kind: 'u32' };
    case 'scSpecTypeI32':
      return { kind: 'i32' };
    case 'scSpecTypeU64':
      return { kind: 'u64' };
    case 'scSpecTypeI64':
      return { kind: 'i64' };
    case 'scSpecTypeTimepoint':
      return { kind: 'timepoint' };
    case 'scSpecTypeDuration':
      return { kind: 'duration' };
    case 'scSpecTypeU128':
      return { kind: 'u128' };
    case 'scSpecTypeI128':
      return { kind: 'i128' };
    case 'scSpecTypeU256':
      return { kind: 'u256' };
    case 'scSpecTypeI256':
      return { kind: 'i256' };
    case 'scSpecTypeBytes':
      return { kind: 'bytes' };
    case 'scSpecTypeBytesN':
      return { kind: 'bytes_n', n: typeDef.bytesN.n };
    case 'scSpecTypeString':
      return { kind: 'string' };
    case 'scSpecTypeSymbol':
      return { kind: 'symbol' };
    case 'scSpecTypeAddress':
      return { kind: 'address' };
    case 'scSpecTypeMuxedAddress':
      return { kind: 'muxed_address' };
    case 'scSpecTypeOption':
      return { kind: 'option', valueType: mapScSpecTypeDef(typeDef.option.valueType) };
    case 'scSpecTypeResult':
      return {
        kind: 'result',
        okType: mapScSpecTypeDef(typeDef.result.okType),
        errorType: mapScSpecTypeDef(typeDef.result.errorType),
      };
    case 'scSpecTypeVec':
      return { kind: 'vec', elementType: mapScSpecTypeDef(typeDef.vec.elementType) };
    case 'scSpecTypeMap':
      return {
        kind: 'map',
        keyType: mapScSpecTypeDef(typeDef.map.keyType),
        valueType: mapScSpecTypeDef(typeDef.map.valueType),
      };
    case 'scSpecTypeTuple':
      return {
        kind: 'tuple',
        valueTypes: typeDef.tuple.valueTypes.map(mapScSpecTypeDef),
      };
    case 'scSpecTypeUdt':
      return { kind: 'udt', name: typeDef.udt.name.toString() };
    default:
      return { kind: 'val' };
  }
}

/**
 * Converts decoded XDR `ScSpecEntry[]` (from a Wasm's `contractspecv0` section) into `Sep48Spec`.
 */
export function parseSep48Entries(entries: xdr.ScSpecEntry[]): Sep48Spec {
  const functions: Sep48Spec['functions'] = [];
  const structs: Record<string, Sep48StructSpec> = Object.create(null) as Record<
    string,
    Sep48StructSpec
  >;

  for (const entry of entries) {
    if (entry.type === 'scSpecEntryFunctionV0') {
      const fn = entry.functionV0;
      functions.push({
        name: fn.name.toString(),
        inputs: fn.inputs.map((inp) => ({
          name: inp.name.toString(),
          type: mapScSpecTypeDef(inp.type),
        })),
      });
    } else if (entry.type === 'scSpecEntryUdtStructV0') {
      const st = entry.udtStructV0;
      const name = st.name.toString();
      structs[name] = {
        name,
        fields: st.fields.map((f) => ({
          name: f.name.toString(),
          type: mapScSpecTypeDef(f.type),
        })),
      };
    }
  }

  return { functions, structs };
}

export function hasDuplicateMembers(spec: Sep48Spec): boolean {
  const repeated = (members: { name: string }[]) =>
    new Set(members.map(member => member.name)).size !== members.length;
  return spec.functions.some(fn => repeated(fn.inputs)) ||
    Object.values(spec.structs ?? {}).some(struct => repeated(struct.fields));
}

// --- Layer 3: SEP-48 Semantic Checks (§4.3) ---

const FORMAT_ACCEPTED_TYPES: Record<FieldFormat, ReadonlySet<Sep48Type['kind']>> = {
  amount: new Set(['i128', 'u128', 'i64', 'u64', 'i32', 'u32']),
  timestamp: new Set(['u64', 'timepoint']),
  duration: new Set(['u32', 'u64', 'duration']),
  percent: new Set(['i128', 'u128', 'i64', 'u64', 'i32', 'u32']),
  bool: new Set(['bool']),
  enum: new Set(['u32', 'i32', 'u64', 'i64']),
};

/**
 * §2.1: A tuple struct is a struct whose `n` members are named exactly "0" to "n-1", in order.
 */
export function isTupleStruct(structSpec: Sep48StructSpec): boolean {
  if (structSpec.fields.length === 0) return false;
  for (let i = 0; i < structSpec.fields.length; i++) {
    if (structSpec.fields[i]!.name !== String(i)) {
      return false;
    }
  }
  return true;
}

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

export interface ResolvedPathResult {
  type?: Sep48Type;
  error?: { code: string; message: string };
}

export function resolveSpecPath(
  path: DescriptorPath,
  inputs: Sep48Spec['functions'][number]['inputs'],
  structs: Record<string, Sep48StructSpec>,
): ResolvedPathResult {
  const [first, ...rest] = path;
  const input = inputs.find((i) => i.name === first);
  if (!input) {
    return {
      error: {
        code: 'UNKNOWN_INPUT',
        message: `Path root "${first}" does not match any function input.`,
      },
    };
  }

  let current: Sep48Type = input.type;

  for (let i = 0; i < rest.length; i++) {
    const seg = rest[i]!;

    if (current.kind === 'map' || current.kind === 'option') {
      return {
        error: {
          code: 'STEP_INTO_UNSUPPORTED_TYPE',
          message: `Cannot step into "${current.kind}" at path segment "${String(seg)}" (§2.1).`,
        },
      };
    }

    if (typeof seg === 'number') {
      if (!Number.isInteger(seg) || seg < INT32_MIN || seg > INT32_MAX) {
        return {
          error: {
            code: 'INVALID_PATH_INDEX',
            message: `Path index ${seg} must be a 32-bit signed integer.`,
          },
        };
      }
      if (current.kind === 'vec') {
        current = current.elementType;
        continue;
      }
      if (current.kind === 'tuple') {
        const arity = current.valueTypes.length;
        const resolvedIdx = seg < 0 ? arity + seg : seg;
        if (resolvedIdx < 0 || resolvedIdx >= arity) {
          return {
            error: {
              code: 'TUPLE_INDEX_OUT_OF_BOUNDS',
              message: `Tuple index ${seg} is out of bounds for arity ${arity}.`,
            },
          };
        }
        current = current.valueTypes[resolvedIdx]!;
        continue;
      }
      if (current.kind === 'udt') {
        const structSpec = Object.hasOwn(structs, current.name)
          ? structs[current.name]
          : undefined;
        if (structSpec && isTupleStruct(structSpec)) {
          const arity = structSpec.fields.length;
          const resolvedIdx = seg < 0 ? arity + seg : seg;
          if (resolvedIdx < 0 || resolvedIdx >= arity) {
            return {
              error: {
                code: 'TUPLE_STRUCT_INDEX_OUT_OF_BOUNDS',
                message: `Tuple struct "${current.name}" index ${seg} is out of bounds for arity ${arity}.`,
              },
            };
          }
          current = structSpec.fields[resolvedIdx]!.type;
          continue;
        }
      }
      return {
        error: {
          code: 'INTEGER_STEP_ON_NON_INDEXABLE',
          message: `Cannot use integer index ${seg} to step into type "${current.kind}".`,
        },
      };
    } else {
      // String segment: must step into a non-tuple struct UDT member
      if (current.kind !== 'udt') {
        return {
          error: {
            code: 'STRING_STEP_ON_NON_STRUCT',
            message: `Cannot use string key "${seg}" to step into type "${current.kind}".`,
          },
        };
      }
      const structSpec = Object.hasOwn(structs, current.name)
        ? structs[current.name]
        : undefined;
      if (!structSpec) {
        return {
          error: {
            code: 'UNKNOWN_STRUCT_UDT',
            message: `UDT "${current.name}" is not a declared struct in the SEP-48 spec.`,
          },
        };
      }
      if (isTupleStruct(structSpec)) {
        return {
          error: {
            code: 'STRING_STEP_ON_TUPLE_STRUCT',
            message: `Struct "${current.name}" is a tuple struct (0..n-1) and must be indexed with integers, not "${seg}" (§2.1).`,
          },
        };
      }
      const field = structSpec.fields.find((f) => f.name === seg);
      if (!field) {
        return {
          error: {
            code: 'UNKNOWN_STRUCT_MEMBER',
            message: `Struct "${current.name}" has no member named "${seg}".`,
          },
        };
      }
      current = field.type;
    }
  }

  return { type: current };
}

function validateFunctionAgainstSpec(
  fnName: string,
  fnDesc: FunctionDescriptor,
  spec: Sep48Spec,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const structs = spec.structs ?? {};

  const matchingFns = spec.functions.filter((f) => f.name === fnName);
  if (matchingFns.length === 0) {
    issues.push({
      layer: 3,
      code: 'UNKNOWN_FUNCTION',
      message: `Function "${fnName}" does not exist in the SEP-48 spec.`,
      functionName: fnName,
    });
    return issues;
  }
  if (matchingFns.length > 1) {
    issues.push({
      layer: 3,
      code: 'DUPLICATE_SPEC_FUNCTION',
      message: `Multiple SEP-48 function entries named "${fnName}" exist (§4.3).`,
      functionName: fnName,
    });
    return issues;
  }

  const fnSpec = matchingFns[0]!;

  // Check `auth` path if present
  if (fnDesc.auth) {
    const authRes = resolveSpecPath(fnDesc.auth, fnSpec.inputs, structs);
    if (authRes.error) {
      issues.push({
        layer: 3,
        code: authRes.error.code,
        message: `Function "${fnName}" auth path error: ${authRes.error.message}`,
        functionName: fnName,
        path: `functions.${fnName}.auth`,
      });
    } else if (authRes.type?.kind !== 'address') {
      issues.push({
        layer: 3,
        code: 'AUTH_PATH_NOT_ADDRESS',
        message: `Function "${fnName}" auth path must terminate in type "address", got "${authRes.type?.kind}".`,
        functionName: fnName,
        path: `functions.${fnName}.auth`,
      });
    }
  }

  // Check fields
  const seenPaths = new Set<string>();
  const fields = fnDesc.fields ?? [];

  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    const fieldLoc = `functions.${fnName}.fields[${i}]`;
    const pathKey = JSON.stringify(field.path);

    if (seenPaths.has(pathKey)) {
      issues.push({
        layer: 3,
        code: 'DUPLICATE_FIELD_PATH',
        message: `Duplicate field path ${pathKey} in function "${fnName}" (§2.1).`,
        functionName: fnName,
        path: fieldLoc,
      });
    }
    seenPaths.add(pathKey);

    const resolved = resolveSpecPath(field.path, fnSpec.inputs, structs);
    if (resolved.error) {
      issues.push({
        layer: 3,
        code: resolved.error.code,
        message: `Field "${field.label}" path error: ${resolved.error.message}`,
        functionName: fnName,
        path: `${fieldLoc}.path`,
      });
    } else if (field.format && resolved.type) {
      const allowed = FORMAT_ACCEPTED_TYPES[field.format];
      if (!allowed.has(resolved.type.kind)) {
        issues.push({
          layer: 3,
          code: 'FORMAT_TYPE_MISMATCH',
          message: `Format "${field.format}" on field "${field.label}" does not accept SEP-48 type "${resolved.type.kind}".`,
          functionName: fnName,
          path: `${fieldLoc}.format`,
        });
      }
    }

    if (field.format === 'amount' && field.token && 'path' in field.token) {
      const tokenRes = resolveSpecPath(field.token.path, fnSpec.inputs, structs);
      if (tokenRes.error) {
        issues.push({
          layer: 3,
          code: tokenRes.error.code,
          message: `Field "${field.label}" token.path error: ${tokenRes.error.message}`,
          functionName: fnName,
          path: `${fieldLoc}.token.path`,
        });
      } else if (tokenRes.type?.kind !== 'address') {
        issues.push({
          layer: 3,
          code: 'TOKEN_PATH_NOT_ADDRESS',
          message: `Field "${field.label}" token.path must terminate in type "address", got "${tokenRes.type?.kind}".`,
          functionName: fnName,
          path: `${fieldLoc}.token.path`,
        });
      }
    }
  }

  return issues;
}

/**
 * 3-layer descriptor validator:
 *  Layer 1: Strict duplicate-key JSON parser + canonical printable ASCII check
 *  Layer 2: Appendix A JSON Schema (draft 2020-12 via ajv/dist/2020)
 *  Layer 3: Optional SEP-48 `contractspecv0` semantic validation
 */
export function validateDescriptor(
  rawJson: string,
  sep48Spec?: Sep48Spec | xdr.ScSpecEntry[],
): ValidationResult {
  const issues: ValidationIssue[] = [];
  const functionValidity: Record<string, boolean> = Object.create(null) as Record<
    string,
    boolean
  >;

  // Layer 1
  const parsed = parseJsonStrict(rawJson);
  if (parsed.issues.length > 0 || parsed.value === undefined) {
    return {
      valid: false,
      issues: parsed.issues,
      functionValidity,
    };
  }

  const descriptorSha256 = sha256Utf8Hex(rawJson);

  // Layer 2: Pure-TS CSP-safe Appendix A draft 2020-12 schema check
  const schemaIssues = validateSchemaDocument(parsed.value);
  if (schemaIssues.length > 0) {
    issues.push(...schemaIssues);
    return {
      valid: false,
      descriptorSha256,
      issues,
      functionValidity,
    };
  }

  const doc = parsed.value as DescriptorDocument;

  // Also check duplicate field paths even when sep48Spec is not provided
  if (!sep48Spec) {
    for (const [fnName, fnDesc] of Object.entries(doc.functions)) {
      const seen = new Set<string>();
      let fnOk = true;
      for (let i = 0; i < (fnDesc.fields ?? []).length; i++) {
        const key = JSON.stringify(fnDesc.fields![i]!.path);
        if (seen.has(key)) {
          fnOk = false;
          issues.push({
            layer: 3,
            code: 'DUPLICATE_FIELD_PATH',
            message: `Duplicate field path ${key} in function "${fnName}" (§2.1).`,
            functionName: fnName,
            path: `functions.${fnName}.fields[${i}]`,
          });
        }
        seen.add(key);
      }
      functionValidity[fnName] = fnOk;
    }

    return {
      valid: issues.length === 0,
      document: doc,
      descriptorSha256,
      issues,
      functionValidity,
    };
  }

  // Layer 3: SEP-48 semantic checks
  const normalizedSpec: Sep48Spec = Array.isArray(sep48Spec)
    ? parseSep48Entries(sep48Spec)
    : sep48Spec;

  if (hasDuplicateMembers(normalizedSpec)) {
    issues.push({ layer: 3, code: 'DUPLICATE_SPEC_MEMBER', message: 'Repeated input or struct field name in SEP-48 spec.' });
    for (const name of Object.keys(doc.functions)) functionValidity[name] = false;
    return { valid: false, document: doc, descriptorSha256, issues, functionValidity };
  }

  for (const [fnName, fnDesc] of Object.entries(doc.functions)) {
    const fnIssues = validateFunctionAgainstSpec(fnName, fnDesc, normalizedSpec);
    functionValidity[fnName] = fnIssues.length === 0;
    issues.push(...fnIssues);
  }

  return {
    valid: issues.length === 0,
    document: doc,
    descriptorSha256,
    issues,
    functionValidity,
  };
}
