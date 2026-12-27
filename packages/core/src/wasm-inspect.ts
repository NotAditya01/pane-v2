import { sha256 } from '@noble/hashes/sha2';
import { xdr } from '@stellar/stellar-sdk';
import { bytesToHex, bytesToUtf8, toUint8Array } from './bytes.js';
import type {
  Sep48FunctionSpec,
  Sep48Spec,
  WasmExportInfo,
  WasmInspectionIssue,
  WasmInspectionResult,
} from './types.js';
import { hasDuplicateMembers, parseSep48Entries } from './validator.js';

export const WASM_VALTYPE_I32 = 0x7f;
export const WASM_VALTYPE_I64 = 0x7e;
export const WASM_VALTYPE_F32 = 0x7d;
export const WASM_VALTYPE_F64 = 0x7c;

const WASM_EXPORT_KIND_FUNC = 0x00;

const STANDARD_INTERNAL_FUNC_EXPORTS = new Set([
  '__constructor',
  '__check_auth',
  '__wasm_call_ctors',
  '__wasm_init_memory',
  '__wasm_apply_data_relocs',
]);

const STANDARD_INTERNAL_FUNC_PREFIX_RE = /^__wasm_/;

/**
 * Returns true if an export name/kind is a standard Soroban / LLVM internal export
 * rather than a user-callable contract entrypoint.
 * Never exempts user-callable functions (`kind === 0x00`) named `memory` or `_`.
 */
export function isStandardInternalWasmExport(name: string, kind: number): boolean {
  if (kind !== WASM_EXPORT_KIND_FUNC) {
    return true;
  }
  return (
    STANDARD_INTERNAL_FUNC_EXPORTS.has(name) ||
    STANDARD_INTERNAL_FUNC_PREFIX_RE.test(name)
  );
}

interface BinaryCursor {
  bytes: Uint8Array;
  offset: number;
  end: number;
}

function readByte(cursor: BinaryCursor): number {
  if (cursor.offset >= cursor.end) {
    throw new Error(`Unexpected end of Wasm binary at offset ${cursor.offset}.`);
  }
  return cursor.bytes[cursor.offset++]!;
}

function readBytes(cursor: BinaryCursor, length: number): Uint8Array {
  if (length < 0 || cursor.offset + length > cursor.end) {
    throw new Error(
      `Out-of-bounds Wasm slice: requested ${length} bytes at offset ${cursor.offset} (limit ${cursor.end}).`,
    );
  }
  const slice = cursor.bytes.subarray(cursor.offset, cursor.offset + length);
  cursor.offset += length;
  return slice;
}

/**
 * Pure-TS unsigned LEB128 u32 decoder with strict 5-byte bound.
 */
export function readU32Leb128(cursor: BinaryCursor): number {
  let result = 0;
  let shift = 0;
  for (let i = 0; i < 5; i++) {
    const byte = readByte(cursor);
    if (i === 4 && (byte & 0xf0) !== 0) {
      throw new Error(`LEB128 u32 overflow at offset ${cursor.offset - 1}.`);
    }
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return result >>> 0;
    }
    shift += 7;
  }
  throw new Error(`Unterminated LEB128 u32 at offset ${cursor.offset}.`);
}

function readName(cursor: BinaryCursor): string {
  const len = readU32Leb128(cursor);
  return bytesToUtf8(readBytes(cursor, len));
}

function skipLimits(cursor: BinaryCursor): void {
  const flags = readByte(cursor);
  readU32Leb128(cursor); // min
  if ((flags & 0x01) !== 0) {
    readU32Leb128(cursor); // max
  }
}

interface WasmFuncType {
  paramTypes: number[];
  resultTypes: number[];
}

export interface InspectWasmOptions {
  /** Expected 64-hex SHA-256 hash of the Wasm binary (e.g., `effectiveWasmHash`). */
  expectedWasmHash?: string;
  /** Additional function export names to treat as internal/non-callable. */
  extraInternalExports?: string[];
}

/**
 * Pure-TS Wasm Export <-> SEP-48 (`contractspecv0`) verifier.
 * Never instantiates `WebAssembly.Module`.
 * Parses Type (1), Import (2), Function (3), Export (7), and Custom `contractspecv0` (0)
 * sections, verifying:
 *  - `sha256(wasmBytes) === expectedWasmHash` (when provided)
 *  - Zero ghost exports (`WASM_GHOST_EXPORT`)
 *  - Zero phantom specs (`WASM_PHANTOM_SPEC`)
 *  - Exact Soroban `i64` host `Val` arity (`WASM_ARITY_MISMATCH`)
 *  - Valid `contractspecv0` XDR with no duplicates or trailing bytes (`SPEC_MALFORMED`)
 */
export function inspectWasm(
  rawWasmBytes: Uint8Array | ArrayLike<number>,
  options?: InspectWasmOptions,
): WasmInspectionResult {
  const wasmBytes = toUint8Array(rawWasmBytes);
  const wasmHash = bytesToHex(sha256(wasmBytes)).toLowerCase();
  const issues: WasmInspectionIssue[] = [];

  const expectedHash = options?.expectedWasmHash?.toLowerCase();
  const hashVerified = expectedHash ? wasmHash === expectedHash : true;
  if (expectedHash && !hashVerified) {
    issues.push({
      code: 'WASM_HASH_MISMATCH',
      message: `Wasm SHA-256 (${wasmHash}) does not match expected effectiveWasmHash (${expectedHash}).`,
      details: { actual: wasmHash, expected: expectedHash },
    });
  }

  const extraInternal = new Set(options?.extraInternalExports ?? []);

  // Validate Wasm magic (\0asm) and version (1)
  if (
    wasmBytes.length < 8 ||
    wasmBytes[0] !== 0x00 ||
    wasmBytes[1] !== 0x61 ||
    wasmBytes[2] !== 0x73 ||
    wasmBytes[3] !== 0x6d ||
    wasmBytes[4] !== 0x01 ||
    wasmBytes[5] !== 0x00 ||
    wasmBytes[6] !== 0x00 ||
    wasmBytes[7] !== 0x00
  ) {
    issues.push({
      code: 'WASM_PARSE_ERROR',
      message: 'Invalid Wasm binary header (expected \\0asm version 1).',
    });
    return {
      ok: false,
      wasmHash,
      hashVerified,
      exports: [],
      specFunctions: [],
      issues,
    };
  }

  const cursor: BinaryCursor = { bytes: wasmBytes, offset: 8, end: wasmBytes.length };
  const funcTypes: WasmFuncType[] = [];
  const importedFuncTypeIndices: number[] = [];
  const definedFuncTypeIndices: number[] = [];
  const rawExports: Array<{ name: string; kind: number; index: number }> = [];
  const specEntries: xdr.ScSpecEntry[] = [];
  let foundContractSpecSection = false;

  try {
    while (cursor.offset < cursor.end) {
      const sectionId = readByte(cursor);
      const sectionSize = readU32Leb128(cursor);
      const sectionStart = cursor.offset;
      const sectionEnd = sectionStart + sectionSize;
      if (sectionEnd > cursor.end) {
        throw new Error(
          `Wasm section ${sectionId} declares size ${sectionSize} exceeding binary length.`,
        );
      }

      const secCursor: BinaryCursor = {
        bytes: wasmBytes,
        offset: sectionStart,
        end: sectionEnd,
      };

      if (sectionId === 0) {
        // Custom section
        const customName = readName(secCursor);
        if (customName === 'contractspecv0') {
          if (foundContractSpecSection) {
            issues.push({
              code: 'SPEC_MALFORMED',
              message: 'Multiple "contractspecv0" custom sections are not allowed (SEP-48).',
            });
          } else {
            foundContractSpecSection = true;
            const payload = wasmBytes.subarray(secCursor.offset, secCursor.end);
            if (payload.length === 0) {
              issues.push({
                code: 'SPEC_MALFORMED',
                message: 'Custom section "contractspecv0" is empty.',
              });
            } else {
              try {
                const decoded = xdr.decodeStream(xdr.ScSpecEntry, payload);
                specEntries.push(...decoded);
              } catch (err) {
                issues.push({
                  code: 'SPEC_MALFORMED',
                  message: `Malformed XDR or trailing bytes in "contractspecv0": ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                });
              }
            }
          }
        }
      } else if (sectionId === 1) {
        // Type section
        const count = readU32Leb128(secCursor);
        for (let i = 0; i < count; i++) {
          const form = readByte(secCursor);
          if (form !== 0x60) {
            throw new Error(`Unsupported Wasm type form 0x${form.toString(16)} at index ${i}.`);
          }
          const paramCount = readU32Leb128(secCursor);
          const paramTypes: number[] = [];
          for (let p = 0; p < paramCount; p++) {
            paramTypes.push(readByte(secCursor));
          }
          const resultCount = readU32Leb128(secCursor);
          const resultTypes: number[] = [];
          for (let r = 0; r < resultCount; r++) {
            resultTypes.push(readByte(secCursor));
          }
          funcTypes.push({ paramTypes, resultTypes });
        }
        if (secCursor.offset !== secCursor.end) {
          throw new Error(
            `Wasm Type section has ${secCursor.end - secCursor.offset} trailing byte(s).`,
          );
        }
      } else if (sectionId === 2) {
        // Import section
        const count = readU32Leb128(secCursor);
        for (let i = 0; i < count; i++) {
          readName(secCursor); // module
          readName(secCursor); // field
          const kind = readByte(secCursor);
          if (kind === 0x00) {
            const typeIdx = readU32Leb128(secCursor);
            importedFuncTypeIndices.push(typeIdx);
          } else if (kind === 0x01) {
            readByte(secCursor); // elemtype
            skipLimits(secCursor);
          } else if (kind === 0x02) {
            skipLimits(secCursor);
          } else if (kind === 0x03) {
            readByte(secCursor); // valtype
            readByte(secCursor); // mutability
          } else if (kind === 0x04) {
            readByte(secCursor); // attribute
            readU32Leb128(secCursor); // typeIdx
          } else {
            throw new Error(`Unknown Wasm import kind 0x${kind.toString(16)}.`);
          }
        }
        if (secCursor.offset !== secCursor.end) {
          throw new Error(
            `Wasm Import section has ${secCursor.end - secCursor.offset} trailing byte(s).`,
          );
        }
      } else if (sectionId === 3) {
        // Function section
        const count = readU32Leb128(secCursor);
        for (let i = 0; i < count; i++) {
          definedFuncTypeIndices.push(readU32Leb128(secCursor));
        }
        if (secCursor.offset !== secCursor.end) {
          throw new Error(
            `Wasm Function section has ${secCursor.end - secCursor.offset} trailing byte(s).`,
          );
        }
      } else if (sectionId === 7) {
        // Export section
        const count = readU32Leb128(secCursor);
        for (let i = 0; i < count; i++) {
          const name = readName(secCursor);
          const kind = readByte(secCursor);
          const index = readU32Leb128(secCursor);
          rawExports.push({ name, kind, index });
        }
        if (secCursor.offset !== secCursor.end) {
          throw new Error(
            `Wasm Export section has ${secCursor.end - secCursor.offset} trailing byte(s).`,
          );
        }
      }

      cursor.offset = sectionEnd;
    }
  } catch (err) {
    issues.push({
      code: 'WASM_PARSE_ERROR',
      message: err instanceof Error ? err.message : String(err),
    });
    return {
      ok: false,
      wasmHash,
      hashVerified,
      exports: [],
      specFunctions: [],
      issues,
    };
  }

  const allFuncTypeIndices = [...importedFuncTypeIndices, ...definedFuncTypeIndices];

  const exportsInfo: WasmExportInfo[] = rawExports.map((exp) => {
    const isInternal =
      isStandardInternalWasmExport(exp.name, exp.kind) || extraInternal.has(exp.name);
    if (exp.kind === WASM_EXPORT_KIND_FUNC) {
      const typeIdx = allFuncTypeIndices[exp.index];
      const sig = typeIdx !== undefined ? funcTypes[typeIdx] : undefined;
      return {
        name: exp.name,
        kind: exp.kind,
        index: exp.index,
        isInternal,
        paramTypes: sig?.paramTypes,
        resultTypes: sig?.resultTypes,
      };
    }
    return {
      name: exp.name,
      kind: exp.kind,
      index: exp.index,
      isInternal,
    };
  });

  if (!foundContractSpecSection) {
    issues.push({
      code: 'SPEC_MALFORMED',
      message: 'Wasm binary is missing the custom "contractspecv0" SEP-48 section.',
    });
  }

  // Check for duplicate UDT definitions in contractspecv0 (M5)
  const seenUdtNames = new Set<string>();
  for (const entry of specEntries) {
    let udtName: string | null = null;
    if (entry.type === 'scSpecEntryUdtStructV0') {
      udtName = entry.udtStructV0.name.toString();
    } else if (entry.type === 'scSpecEntryUdtUnionV0') {
      udtName = entry.udtUnionV0.name.toString();
    } else if (entry.type === 'scSpecEntryUdtEnumV0') {
      udtName = entry.udtEnumV0.name.toString();
    } else if (entry.type === 'scSpecEntryUdtErrorEnumV0') {
      udtName = entry.udtErrorEnumV0.name.toString();
    }
    if (udtName !== null) {
      if (seenUdtNames.has(udtName)) {
        issues.push({
          code: 'SPEC_MALFORMED',
          message: `Duplicate UDT definition "${udtName}" in "contractspecv0" SEP-48 section.`,
        });
      } else {
        seenUdtNames.add(udtName);
      }
    }
  }

  // Parse SEP-48 entries and check for duplicate function names
  const sep48Spec: Sep48Spec = parseSep48Entries(specEntries);
  if (hasDuplicateMembers(sep48Spec)) {
    issues.push({ code: 'SPEC_MALFORMED', message: 'Duplicate SEP-48 input or struct field name.' });
  }
  const specFnMap = new Map<string, Sep48FunctionSpec>();
  for (const fn of sep48Spec.functions) {
    if (specFnMap.has(fn.name)) {
      issues.push({
        code: 'SPEC_MALFORMED',
        functionName: fn.name,
        message: `Duplicate function "${fn.name}" in "contractspecv0" SEP-48 section.`,
      });
    } else {
      specFnMap.set(fn.name, fn);
    }
  }

  const exportedFuncMap = new Map<string, WasmExportInfo>();
  for (const exp of exportsInfo) {
    if (exp.kind === WASM_EXPORT_KIND_FUNC) {
      exportedFuncMap.set(exp.name, exp);
    }
  }

  // 1. Check for ghost exports (exported non-internal function missing from contractspecv0)
  for (const exp of exportsInfo) {
    if (exp.kind !== WASM_EXPORT_KIND_FUNC) continue;
    if (exp.isInternal) continue;
    if (!specFnMap.has(exp.name)) {
      issues.push({
        code: 'WASM_GHOST_EXPORT',
        functionName: exp.name,
        message: `Exported Wasm function "${exp.name}" is missing from "contractspecv0" SEP-48 spec.`,
      });
    }
  }

  // 2. Check for phantom specs (declared in contractspecv0 but not exported in Wasm)
  //    and 3. Check exact Soroban i64 host Val arity for all matched functions.
  for (const [fnName, specFn] of specFnMap.entries()) {
    const exp = exportedFuncMap.get(fnName);
    if (!exp) {
      issues.push({
        code: 'WASM_PHANTOM_SPEC',
        functionName: fnName,
        message: `SEP-48 spec function "${fnName}" is not exported by the Wasm binary.`,
      });
      continue;
    }

    if (!exp.paramTypes || !exp.resultTypes) {
      issues.push({
        code: 'WASM_ARITY_MISMATCH',
        functionName: fnName,
        message: `Could not resolve Wasm function signature for exported function "${fnName}".`,
      });
      continue;
    }

    const expectedArity = specFn.inputs.length;
    const actualArity = exp.paramTypes.length;
    const allParamsI64 = exp.paramTypes.every((t) => t === WASM_VALTYPE_I64);
    const validReturnI64 =
      exp.resultTypes.length === 1 && exp.resultTypes[0] === WASM_VALTYPE_I64;

    if (actualArity !== expectedArity || !allParamsI64 || !validReturnI64) {
      issues.push({
        code: 'WASM_ARITY_MISMATCH',
        functionName: fnName,
        message: `Wasm export "${fnName}" signature mismatch: expected ${expectedArity} i64 param(s) and 1 i64 result, got [${exp.paramTypes.map((t) => `0x${t.toString(16)}`).join(', ')}] -> [${exp.resultTypes.map((t) => `0x${t.toString(16)}`).join(', ')}].`,
        details: {
          expectedArity,
          actualArity,
          paramTypes: exp.paramTypes,
          resultTypes: exp.resultTypes,
        },
      });
    }
  }

  return {
    ok: issues.length === 0,
    wasmHash,
    hashVerified,
    exports: exportsInfo,
    specFunctions: sep48Spec.functions,
    sep48Spec,
    issues,
  };
}
