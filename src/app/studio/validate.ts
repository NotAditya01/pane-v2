'use server';
import { validateDescriptor, sha256Utf8Hex, type Sep48Spec, type ValidationIssue } from '../../lib/pane-core';
import { localHash, localSpec } from '../../lib/demos';

const MAX_DESCRIPTOR_LENGTH = 200_000;
const HEX_64_RE = /^[a-f0-9]{64}$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validType(type: unknown, depth = 0): boolean {
  if (depth > 64 || !isPlainObject(type) || typeof type.kind !== 'string') return false;
  const nested = (t: unknown) => validType(t, depth + 1);
  switch (type.kind) {
    case 'bytes_n': return Number.isSafeInteger(type.n) && Number(type.n) >= 0;
    case 'udt': return typeof type.name === 'string';
    case 'option': return nested(type.valueType);
    case 'result': return nested(type.okType) && nested(type.errorType);
    case 'vec': return nested(type.elementType);
    case 'map': return nested(type.keyType) && nested(type.valueType);
    case 'tuple': return Array.isArray(type.valueTypes) && type.valueTypes.every(nested);
    default: return /^(val|bool|void|error|[ui](32|64|128|256)|timepoint|duration|bytes|string|symbol|address|muxed_address)$/.test(type.kind);
  }
}

function validMembers(members: unknown) {
  return Array.isArray(members) && members.every(m =>
    isPlainObject(m) && typeof m.name === 'string' && validType(m.type));
}

function isValidSep48Spec(spec: unknown): spec is Sep48Spec {
  return isPlainObject(spec) && Array.isArray(spec.functions) &&
    spec.functions.every(fn => isPlainObject(fn) && typeof fn.name === 'string' && validMembers(fn.inputs)) &&
    (spec.structs === undefined || (isPlainObject(spec.structs) &&
      Object.entries(spec.structs).every(([name, struct]) =>
        isPlainObject(struct) && struct.name === name && validMembers(struct.fields))));
}

export async function validate(json: string, remote?: { wasmHash: string; spec: Sep48Spec }, localSample = false) {
  if (typeof json !== 'string' || json.length > MAX_DESCRIPTOR_LENGTH) {
    const issues: ValidationIssue[] = [
      {
        layer: 1,
        code: 'INVALID_INPUT',
        message: 'Expected a descriptor JSON string up to 200,000 characters.',
      },
    ];
    return {
      issues,
      hash: '',
      source: null,
      wasmHash: undefined,
    };
  }

  if (remote !== undefined) {
    const validRemote =
      isPlainObject(remote) &&
      typeof remote.wasmHash === 'string' &&
      HEX_64_RE.test(remote.wasmHash) &&
      isValidSep48Spec(remote.spec);
    if (!validRemote) {
      const issues: ValidationIssue[] = [
        {
          layer: 3,
          code: 'INVALID_REMOTE_SPEC',
          message: 'Remote contract metadata must include a 64-hex Wasm hash and valid SEP-48 spec.',
        },
      ];
      return {
        issues,
        hash: '',
        source: null,
        wasmHash: undefined,
      };
    }
  }

  const baseResult = validateDescriptor(json);
  const hashes = baseResult.document?.wasm_hashes;
  const hash = (remote?.wasmHash ?? localHash).toLowerCase();
  const bound = Boolean((remote || localSample === true) && hashes?.some(h => h.toLowerCase() === hash));
  const issues = bound
    ? [...validateDescriptor(json, remote?.spec ?? localSpec).issues]
    : [...baseResult.issues];

  if (remote && hashes && !bound) {
    issues.push({
      layer: 3,
      code: 'WASM_BINDING',
      message: '§4.2 The descriptor does not include the resolved Wasm hash.',
    });
  }

  return {
    issues,
    hash: sha256Utf8Hex(json),
    source: bound ? (remote ? 'RPC' : 'Local M1') : null,
    wasmHash: bound ? hash : hashes?.[0],
  };
}
