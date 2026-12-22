import { sha256 } from '@noble/hashes/sha2';
import { xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  WASM_VALTYPE_I32,
  WASM_VALTYPE_I64,
  bytesToHex,
  inspectWasm,
  utf8ToBytes,
} from '../src/index.js';

function encodeU32Leb128(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function encodeString(s: string): number[] {
  const bytes = Array.from(utf8ToBytes(s));
  return [...encodeU32Leb128(bytes.length), ...bytes];
}

function encodeSection(id: number, payload: number[]): number[] {
  return [id, ...encodeU32Leb128(payload.length), ...payload];
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function makeFnSpec(name: string, inputNames: string[]): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: '',
      name,
      inputs: inputNames.map(
        (n) =>
          new xdr.ScSpecFunctionInputV0({
            doc: '',
            name: n,
            type: xdr.ScSpecTypeDef.scSpecTypeI128(),
          }),
      ),
      outputs: [xdr.ScSpecTypeDef.scSpecTypeI128()],
    }),
  );
}

interface BuildWasmOptions {
  types: Array<{ params: number[]; results: number[] }>;
  importedFuncs?: number[];
  definedFuncs: number[];
  exports: Array<{ name: string; kind: number; index: number }>;
  specEntries?: xdr.ScSpecEntry[];
  trailingSpecBytes?: number[];
  omitSpecSection?: boolean;
}

function buildTestWasm(opts: BuildWasmOptions): Uint8Array {
  const out: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

  // Type section (1)
  const typePayload: number[] = [...encodeU32Leb128(opts.types.length)];
  for (const t of opts.types) {
    typePayload.push(
      0x60,
      ...encodeU32Leb128(t.params.length),
      ...t.params,
      ...encodeU32Leb128(t.results.length),
      ...t.results,
    );
  }
  out.push(...encodeSection(1, typePayload));

  // Import section (2)
  if (opts.importedFuncs && opts.importedFuncs.length > 0) {
    const impPayload: number[] = [...encodeU32Leb128(opts.importedFuncs.length)];
    opts.importedFuncs.forEach((typeIdx, i) => {
      impPayload.push(...encodeString('env'), ...encodeString(`host_${i}`), 0x00, ...encodeU32Leb128(typeIdx));
    });
    out.push(...encodeSection(2, impPayload));
  }

  // Function section (3)
  const fnPayload: number[] = [
    ...encodeU32Leb128(opts.definedFuncs.length),
    ...opts.definedFuncs.flatMap(encodeU32Leb128),
  ];
  out.push(...encodeSection(3, fnPayload));

  // Export section (7)
  const expPayload: number[] = [...encodeU32Leb128(opts.exports.length)];
  for (const e of opts.exports) {
    expPayload.push(...encodeString(e.name), e.kind, ...encodeU32Leb128(e.index));
  }
  out.push(...encodeSection(7, expPayload));

  // Custom section (0): contractspecv0
  if (!opts.omitSpecSection) {
    const xdrPayload = concatBytes((opts.specEntries ?? []).map((e) => e.toXdr()));
    const customPayload = [
      ...encodeString('contractspecv0'),
      ...Array.from(xdrPayload),
      ...(opts.trailingSpecBytes ?? []),
    ];
    out.push(...encodeSection(0, customPayload));
  }

  return new Uint8Array(out);
}

describe('wasm-inspect pure-TS Wasm Export <-> SEP-48 verifier', () => {
  it('passes on a valid Soroban Wasm with imported host funcs, memory, and __constructor allowlist', () => {
    const wasm = buildTestWasm({
      types: [
        { params: [WASM_VALTYPE_I64], results: [WASM_VALTYPE_I64] }, // type 0: host import / 1-arg
        { params: [WASM_VALTYPE_I64, WASM_VALTYPE_I64], results: [WASM_VALTYPE_I64] }, // type 1: swap(a, b)
        { params: [], results: [WASM_VALTYPE_I64] }, // type 2: __constructor()
      ],
      importedFuncs: [0], // func index 0 is imported!
      definedFuncs: [1, 2], // func index 1 = swap, func index 2 = __constructor
      exports: [
        { name: 'memory', kind: 0x02, index: 0 },
        { name: 'swap', kind: 0x00, index: 1 },
        { name: '__constructor', kind: 0x00, index: 2 },
      ],
      specEntries: [makeFnSpec('swap', ['amount_in', 'min_out'])],
    });

    const expectedHash = bytesToHex(sha256(wasm));
    const result = inspectWasm(wasm, { expectedWasmHash: expectedHash });
    expect(result.ok).toBe(true);
    expect(result.hashVerified).toBe(true);
    expect(result.issues).toHaveLength(0);
    expect(result.specFunctions.map((f) => f.name)).toEqual(['swap']);
    expect(result.exports.find((e) => e.name === '__constructor')?.isInternal).toBe(true);
    expect(result.exports.find((e) => e.name === 'memory')?.isInternal).toBe(true);
  });

  it('flags WASM_GHOST_EXPORT when an exported function is absent from contractspecv0', () => {
    const wasm = buildTestWasm({
      types: [{ params: [WASM_VALTYPE_I64], results: [WASM_VALTYPE_I64] }],
      definedFuncs: [0, 0],
      exports: [
        { name: 'swap', kind: 0x00, index: 0 },
        { name: 'secret_drain', kind: 0x00, index: 1 },
      ],
      specEntries: [makeFnSpec('swap', ['amount'])],
    });

    const result = inspectWasm(wasm);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === 'WASM_GHOST_EXPORT' && i.functionName === 'secret_drain')).toBe(true);
  });

  it('flags WASM_PHANTOM_SPEC when contractspecv0 declares a non-exported function', () => {
    const wasm = buildTestWasm({
      types: [{ params: [WASM_VALTYPE_I64], results: [WASM_VALTYPE_I64] }],
      definedFuncs: [0],
      exports: [{ name: 'swap', kind: 0x00, index: 0 }],
      specEntries: [makeFnSpec('swap', ['amount']), makeFnSpec('phantom_fn', ['x'])],
    });

    const result = inspectWasm(wasm);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === 'WASM_PHANTOM_SPEC' && i.functionName === 'phantom_fn')).toBe(true);
  });

  it('flags WASM_ARITY_MISMATCH on wrong param count or non-i64 host Val types', () => {
    const wasmWrongCount = buildTestWasm({
      types: [{ params: [WASM_VALTYPE_I64], results: [WASM_VALTYPE_I64] }],
      definedFuncs: [0],
      exports: [{ name: 'swap', kind: 0x00, index: 0 }],
      specEntries: [makeFnSpec('swap', ['a', 'b'])],
    });
    expect(inspectWasm(wasmWrongCount).issues.some((i) => i.code === 'WASM_ARITY_MISMATCH')).toBe(true);

    const wasmWrongType = buildTestWasm({
      types: [{ params: [WASM_VALTYPE_I32], results: [WASM_VALTYPE_I64] }],
      definedFuncs: [0],
      exports: [{ name: 'swap', kind: 0x00, index: 0 }],
      specEntries: [makeFnSpec('swap', ['a'])],
    });
    expect(inspectWasm(wasmWrongType).issues.some((i) => i.code === 'WASM_ARITY_MISMATCH')).toBe(true);
  });

  it('flags SPEC_MALFORMED on duplicate spec functions and trailing bytes in contractspecv0', () => {
    const wasmDup = buildTestWasm({
      types: [{ params: [WASM_VALTYPE_I64], results: [WASM_VALTYPE_I64] }],
      definedFuncs: [0],
      exports: [{ name: 'swap', kind: 0x00, index: 0 }],
      specEntries: [makeFnSpec('swap', ['a']), makeFnSpec('swap', ['a'])],
    });
    expect(inspectWasm(wasmDup).issues.some((i) => i.code === 'SPEC_MALFORMED')).toBe(true);

    const wasmTrailing = buildTestWasm({
      types: [{ params: [WASM_VALTYPE_I64], results: [WASM_VALTYPE_I64] }],
      definedFuncs: [0],
      exports: [{ name: 'swap', kind: 0x00, index: 0 }],
      specEntries: [makeFnSpec('swap', ['a'])],
      trailingSpecBytes: [0xff, 0xfe, 0xfd],
    });
    expect(inspectWasm(wasmTrailing).issues.some((i) => i.code === 'SPEC_MALFORMED')).toBe(true);
  });

  it('flags WASM_HASH_MISMATCH when sha256(wasmBytes) differs from expectedWasmHash', () => {
    const wasm = buildTestWasm({
      types: [{ params: [WASM_VALTYPE_I64], results: [WASM_VALTYPE_I64] }],
      definedFuncs: [0],
      exports: [{ name: 'swap', kind: 0x00, index: 0 }],
      specEntries: [makeFnSpec('swap', ['a'])],
    });
    const result = inspectWasm(wasm, { expectedWasmHash: '00'.repeat(32) });
    expect(result.ok).toBe(false);
    expect(result.hashVerified).toBe(false);
    expect(result.issues.some((i) => i.code === 'WASM_HASH_MISMATCH')).toBe(true);
  });
});
