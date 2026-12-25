'use server';
import { validateDescriptor, sha256Utf8Hex, type Sep48Spec, type ValidationIssue } from '../../lib/pane-core';
import { localHash, localSpec } from '../../lib/demos';

const MAX_DESCRIPTOR_LENGTH = 200_000;
const HEX_64_RE = /^[a-f0-9]{64}$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidSep48Spec(spec: unknown): spec is Sep48Spec {
  if (!isPlainObject(spec)) return false;
  if (!Array.isArray(spec.functions)) return false;
  for (const fn of spec.functions) {
    if (!isPlainObject(fn) || typeof fn.name !== 'string' || !Array.isArray(fn.inputs)) {
      return false;
    }
  }
  if (spec.structs !== undefined && !isPlainObject(spec.structs)) {
    return false;
  }
  return true;
}

export async function validate(json: string, remote?: { wasmHash: string; spec: Sep48Spec }) {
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
  const bound = hashes?.some((h) => h.toLowerCase() === hash) ?? false;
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
