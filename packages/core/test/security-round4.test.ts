import { simulationEnvelope } from './envelope.js';
import { sha256 } from '@noble/hashes/sha2';
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  StrKey,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import Ajv2020Module from 'ajv/dist/2020.js';
import { describe, expect, it, vi } from 'vitest';
import schema from '../src/schema.json' with { type: 'json' };
import {
  WASM_VALTYPE_I64,
  buildContractCodeLedgerKey,
  buildContractInstanceLedgerKey,
  buildExecutableTagLedgerKey,
  buildPreview,
  buildRegistryAttestationKey,
  bytesToHex,
  computeSacContractId,
  defaultContractCodeCache,
  hexToBytes,
  sha256Utf8Hex,
  simulateDiff,
  utf8ToBytes,
  validateDescriptor,
  verifyManifest,
} from '../src/index.js';
import type {
  RawLedgerEntryResult,
  RawSimulateTransactionResult,
  SorobanRpcClient,
} from '../src/index.js';

const Ajv2020 = (
  typeof Ajv2020Module === 'function'
    ? Ajv2020Module
    : (Ajv2020Module as unknown as { default: typeof Ajv2020Module }).default
) as typeof Ajv2020Module;

const USER = Keypair.random().publicKey();
const CURATOR = Keypair.random().publicKey();
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC_SAC = computeSacContractId({ code: 'USDC', issuer: USDC_ISSUER }, Networks.TESTNET);
const XLM_SAC = computeSacContractId({ code: 'XLM', isNative: true }, Networks.TESTNET);
const REGISTRY_ID = StrKey.encodeContract(new Uint8Array(32).fill(0xc1));
const SWAP_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xc2));
const BEACON_OWNER = StrKey.encodeContract(new Uint8Array(32).fill(0xc3));
const POOL_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xc4));
const RPC_SAC_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xc5));
const NON_SAC_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xc6));
const VOID_SCVAL_XDR = xdr.ScVal.scvVoid().toXdr('base64');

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

function encodeContractDataEntry(key: xdr.LedgerKey, val: xdr.ScVal): string {
  if (key.type !== 'contractData') throw new Error('expected contractData');
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: key.contractData.contract,
      key: key.contractData.key,
      durability: xdr.ContractDataDurability.persistent,
      val,
    }),
  ).toXdr('base64');
}

function makeSacBalanceKey(contractId: string, holder: string): string {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol('Balance'),
        Address.fromString(holder).toScVal(),
      ]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  ).toXdr('base64');
}

function makeSacBalanceEntry(contractId: string, holder: string, amount: bigint): string {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 100,
    data: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: Address.fromString(contractId).toScAddress(),
        key: xdr.ScVal.scvVec([
          xdr.ScVal.scvSymbol('Balance'),
          Address.fromString(holder).toScVal(),
        ]),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvMap([
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('amount'),
            val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: amount })),
          }),
        ]),
      }),
    ),
    ext: xdr.LedgerEntryExt.v0(),
  }).toXdr('base64');
}

function makeAttestationVal(sha256Hex: string, ledger: number): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('descriptor_sha256'),
      val: xdr.ScVal.scvBytes(hexToBytes(sha256Hex)),
    }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('ledger'), val: xdr.ScVal.scvU32(ledger) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('revoked'), val: xdr.ScVal.scvBool(false) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('uri'), val: xdr.ScVal.scvString('https://pane.dev/r4.json') }),
  ]);
}

function buildCustomSwapWasm(uniqueTag = 0): Uint8Array {
  const fnSpec = xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: `swap-${uniqueTag}`,
      name: 'swap',
      inputs: [
        new xdr.ScSpecFunctionInputV0({ doc: '', name: 'user', type: xdr.ScSpecTypeDef.scSpecTypeAddress() }),
        new xdr.ScSpecFunctionInputV0({ doc: '', name: 'token', type: xdr.ScSpecTypeDef.scSpecTypeAddress() }),
        new xdr.ScSpecFunctionInputV0({ doc: '', name: 'spend', type: xdr.ScSpecTypeDef.scSpecTypeI128() }),
        new xdr.ScSpecFunctionInputV0({ doc: '', name: 'quote', type: xdr.ScSpecTypeDef.scSpecTypeI128() }),
      ],
      outputs: [xdr.ScSpecTypeDef.scSpecTypeI128()],
    }),
  ).toXdr();

  const out: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  out.push(...encodeSection(1, [1, 0x60, 4, WASM_VALTYPE_I64, WASM_VALTYPE_I64, WASM_VALTYPE_I64, WASM_VALTYPE_I64, 1, WASM_VALTYPE_I64]));
  out.push(...encodeSection(3, [1, 0]));
  out.push(...encodeSection(7, [1, ...encodeString('swap'), 0x00, 0]));
  out.push(...encodeSection(0, [...encodeString('contractspecv0'), ...Array.from(fnSpec)]));
  return new Uint8Array(out);
}

function makeSimpleRpc(
  store: Record<string, string>,
  simResult: RawSimulateTransactionResult,
  ledgerSeq = 100,
): SorobanRpcClient {
  return {
    rpcUrl: 'https://mock-rpc.local',
    getLedgerEntries: vi.fn(async (keys: xdr.LedgerKey[]) => {
      const entries: RawLedgerEntryResult[] = [];
      const byKey = new Map<string, RawLedgerEntryResult>();
      for (const k of keys) {
        const b64 = k.toXdr('base64');
        const val = store[b64];
        if (val) {
          const item: RawLedgerEntryResult = { key: b64, xdr: val };
          entries.push(item);
          byKey.set(b64, item);
        }
      }
      return { latestLedger: ledgerSeq, minLedger: ledgerSeq, entries, byKey };
    }),
    simulateTransaction: vi.fn(async () => simResult),
  };
}

describe('Round 4 Final Security Fixes (H2, H9, H3 + schema role parity)', () => {
  it('Schema parity: validator.ts and schema.json accept valid role values and reject invalid ones', () => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    const ajvValidate = ajv.compile(schema);

    for (const role of ['spend', 'output', 'info']) {
      const doc = {
        version: 1,
        wasm_hashes: ['aa'.repeat(32)],
        functions: {
          swap: {
            intent: 'Swap',
            fields: [{ path: ['a'], label: 'Amt', format: 'amount', token: { self: true }, role }],
          },
        },
      };
      expect(validateDescriptor(JSON.stringify(doc)).valid).toBe(true);
      expect(ajvValidate(doc)).toBe(true);
    }

    for (const badRole of ['other', 123, '']) {
      const doc = {
        version: 1,
        wasm_hashes: ['aa'.repeat(32)],
        functions: {
          swap: {
            intent: 'Swap',
            fields: [{ path: ['a'], label: 'Amt', format: 'amount', token: { self: true }, role: badRole }],
          },
        },
      };
      expect(validateDescriptor(JSON.stringify(doc)).valid).toBe(false);
      expect(ajvValidate(doc)).toBe(false);
    }
  });

  it('H2: explicit role=spend vs untagged amount fallback, issuer-aware SAC transfers, and counterparty debit ordering', async () => {
    const wasm = buildCustomSwapWasm(1);
    const wasmHash = bytesToHex(sha256(wasm));
    const instKey = buildContractInstanceLedgerKey(SWAP_CONTRACT);
    const codeKey = buildContractCodeLedgerKey(wasmHash);
    const attKey = buildRegistryAttestationKey(REGISTRY_ID, wasmHash, CURATOR);

    const swapTx = new TransactionBuilder(new Account(USER, '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        new Contract(SWAP_CONTRACT).call(
          'swap',
          Address.fromString(USER).toScVal(),
          Address.fromString(XLM_SAC).toScVal(),
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 100n })),
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 500n })),
        ),
      )
      .setTimeout(30)
      .build()
      .toXDR();

    const makeStore = (manifestJson: string) => ({
      [instKey.toXdr('base64')]: encodeContractDataEntry(
        instKey,
        xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(new xdr.Hash(hexToBytes(wasmHash))),
            storage: null,
          }),
        ),
      ),
      [codeKey.toXdr('base64')]: xdr.LedgerEntryData.contractCode(
        new xdr.ContractCodeEntry({
          ext: xdr.ContractCodeEntryExt.v0(),
          hash: new xdr.Hash(hexToBytes(wasmHash)),
          code: wasm,
        }),
      ).toXdr('base64'),
      [attKey.toXdr('base64')]: encodeContractDataEntry(attKey, makeAttestationVal(sha256Utf8Hex(manifestJson), 100)),
    });

    // 1. Explicit role: 'spend' (100) + role: 'info' (500): accepts debit 100 (verified), rejects debit 150 (intent_mismatch)
    const explicitManifest = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: {
        swap: {
          intent: 'Swap tokens',
          auth: ['user'],
          fields: [
            { path: ['spend'], label: 'Spend', format: 'amount', token: { path: ['token'] }, role: 'spend' },
            { path: ['quote'], label: 'Quote', format: 'amount', token: { path: ['token'] }, role: 'info' },
          ],
        },
      },
    });
    const ok100 = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: explicitManifest,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(makeStore(explicitManifest), {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(XLM_SAC, USER),
            before: makeSacBalanceEntry(XLM_SAC, USER, 500n),
            after: makeSacBalanceEntry(XLM_SAC, USER, 400n),
          },
        ],
      }),
    });
    expect(ok100.status).toBe('verified');

    const fail150 = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: explicitManifest,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(makeStore(explicitManifest), {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(XLM_SAC, USER),
            before: makeSacBalanceEntry(XLM_SAC, USER, 500n),
            after: makeSacBalanceEntry(XLM_SAC, USER, 350n),
          },
        ],
      }),
    });
    expect(fail150.status).toBe('intent_mismatch');

    // 2. Single untagged format: 'amount' (quote: 500) with debit 150 -> withheld (unverified)
    const untaggedSingle = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: {
        swap: {
          intent: 'Swap tokens',
          auth: ['user'],
          fields: [
            { path: ['quote'], label: 'Quote', format: 'amount', token: { path: ['token'] } },
          ],
        },
      },
    });
    const untaggedRes = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: untaggedSingle,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(makeStore(untaggedSingle), {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(XLM_SAC, USER),
            before: makeSacBalanceEntry(XLM_SAC, USER, 500n),
            after: makeSacBalanceEntry(XLM_SAC, USER, 350n),
          },
        ],
      }),
    });
    expect(untaggedRes.status).toBe('unverified');

    // 3. spend (plain) + quote (untagged amount) with debit 150 -> withheld (unverified)
    const plainSpendManifest = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: {
        swap: {
          intent: 'Swap tokens',
          auth: ['user'],
          fields: [
            { path: ['spend'], label: 'Spend' },
            { path: ['quote'], label: 'Quote', format: 'amount', token: { path: ['token'] } },
          ],
        },
      },
    });
    const plainSpendRes = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: plainSpendManifest,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(makeStore(plainSpendManifest), {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(XLM_SAC, USER),
            before: makeSacBalanceEntry(XLM_SAC, USER, 500n),
            after: makeSacBalanceEntry(XLM_SAC, USER, 350n),
          },
        ],
      }),
    });
    expect(plainSpendRes.status).toBe('unverified');

    // 4. Issued asset SAC transfer: holder -> issuer (burn, debit only) -> verified; issuer -> holder (distribution, credit only) -> verified
    const burnToIssuerTx = new TransactionBuilder(new Account(USER, '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        new Contract(USDC_SAC).call(
          'transfer',
          Address.fromString(USER).toScVal(),
          Address.fromString(USDC_ISSUER).toScVal(),
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 100n })),
        ),
      )
      .setTimeout(30)
      .build()
      .toXDR();

    const burnRes = await buildPreview({
      xdr: burnToIssuerTx,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(USDC_SAC, USER),
            before: makeSacBalanceEntry(USDC_SAC, USER, 500n),
            after: makeSacBalanceEntry(USDC_SAC, USER, 400n),
          },
        ],
      }),
    });
    expect(burnRes.status).toBe('verified');

    const distFromIssuerTx = new TransactionBuilder(new Account(USDC_ISSUER, '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        new Contract(USDC_SAC).call(
          'transfer',
          Address.fromString(USDC_ISSUER).toScVal(),
          Address.fromString(USER).toScVal(),
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 100n })),
        ),
      )
      .setTimeout(30)
      .build()
      .toXDR();

    const distRes = await buildPreview({
      xdr: distFromIssuerTx,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(USDC_SAC, USER),
            before: makeSacBalanceEntry(USDC_SAC, USER, 400n),
            after: makeSacBalanceEntry(USDC_SAC, USER, 500n),
          },
        ],
      }),
    });
    expect(distRes.status).toBe('verified');

    // 5. Descriptor with payer and NO amount fields + isolated third-party contract debit -> unverified (not intent_mismatch)
    const noAmountManifest = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: {
        swap: { intent: 'Rebalance', auth: ['user'] },
      },
    });
    const isolatedPoolDebit = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: noAmountManifest,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(makeStore(noAmountManifest), {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(XLM_SAC, POOL_CONTRACT),
            before: makeSacBalanceEntry(XLM_SAC, POOL_CONTRACT, 1000n),
            after: makeSacBalanceEntry(XLM_SAC, POOL_CONTRACT, 500n),
          },
        ],
      }),
    });
    expect(isolatedPoolDebit.status).toBe('unverified');
  });

  it('H9: rejects ledger 0 provenance across CAP-85 instance/beacon, post-sim instance/beacon, RPC SAC, dynamic non-SAC, and uncached ContractCode', async () => {
    defaultContractCodeCache.clear();
    const wasm = buildCustomSwapWasm(99);
    const wasmHash = bytesToHex(sha256(wasm));
    const manifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: { swap: { intent: 'Swap', auth: ['user'] } },
    });
    const manifestHash = sha256Utf8Hex(manifestJson);

    const instKey = buildContractInstanceLedgerKey(SWAP_CONTRACT);
    const tagKey = buildExecutableTagLedgerKey(BEACON_OWNER, 'v1');
    const codeKey = buildContractCodeLedgerKey(wasmHash);
    const attKey = buildRegistryAttestationKey(REGISTRY_ID, wasmHash, CURATOR);

    const cap85Store: Record<string, string> = {
      [instKey.toXdr('base64')]: encodeContractDataEntry(
        instKey,
        xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableExternalRef(
              new xdr.ContractExecutableExternalRef({
                executableOwner: Address.fromString(BEACON_OWNER).toScAddress(),
                tag: 'v1',
              }),
            ),
            storage: null,
          }),
        ),
      ),
      [tagKey.toXdr('base64')]: encodeContractDataEntry(tagKey, xdr.ScVal.scvBytes(hexToBytes(wasmHash))),
      [codeKey.toXdr('base64')]: xdr.LedgerEntryData.contractCode(
        new xdr.ContractCodeEntry({
          ext: xdr.ContractCodeEntryExt.v0(),
          hash: new xdr.Hash(hexToBytes(wasmHash)),
          code: wasm,
        }),
      ).toXdr('base64'),
      [attKey.toXdr('base64')]: encodeContractDataEntry(attKey, makeAttestationVal(manifestHash, 100)),
    };

    const makeCap85LedgerRpc = (
      ledgerForKey: (keyB64: string, afterSim: boolean) => number,
      simLedger = 100,
    ): SorobanRpcClient => {
      let afterSim = false;
      return {
        rpcUrl: 'https://mock-rpc.local',
        getLedgerEntries: vi.fn(async (keys: xdr.LedgerKey[]) => {
          const entries: RawLedgerEntryResult[] = [];
          const byKey = new Map<string, RawLedgerEntryResult>();
          let ledger = 100;
          for (const k of keys) {
            const b64 = k.toXdr('base64');
            ledger = ledgerForKey(b64, afterSim);
            const val = cap85Store[b64];
            if (val) {
              const item: RawLedgerEntryResult = { key: b64, xdr: val };
              entries.push(item);
              byKey.set(b64, item);
            }
          }
          return { latestLedger: ledger, minLedger: ledger, entries, byKey };
        }),
        simulateTransaction: vi.fn(async () => {
          afterSim = true;
          return { latestLedger: simLedger, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }] };
        }),
      };
    };

    // 1. CAP-85 manifest verification instance lookup ledger 0 -> NOT verified
    const vmInstZero = await verifyManifest({
      manifest: manifestJson,
      contractId: SWAP_CONTRACT,
      networkPassphrase: Networks.TESTNET,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeCap85LedgerRpc((k) => (k === instKey.toXdr('base64') ? 0 : 100)),
    });
    expect(vmInstZero.status).not.toBe('verified');

    // 2. CAP-85 manifest verification beacon lookup ledger 0 -> NOT verified
    const vmTagZero = await verifyManifest({
      manifest: manifestJson,
      contractId: SWAP_CONTRACT,
      networkPassphrase: Networks.TESTNET,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeCap85LedgerRpc((k) => (k === tagKey.toXdr('base64') ? 0 : 100)),
    });
    expect(vmTagZero.status).not.toBe('verified');

    // 3. Uncached ContractCode lookup ledger 0 -> NOT verified
    defaultContractCodeCache.clear();
    const vmCodeZero = await verifyManifest({
      manifest: manifestJson,
      contractId: SWAP_CONTRACT,
      networkPassphrase: Networks.TESTNET,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeCap85LedgerRpc((k) => (k === codeKey.toXdr('base64') ? 0 : 100)),
    });
    expect(vmCodeZero.status).not.toBe('verified');

    const swapTx = new TransactionBuilder(new Account(USER, '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        new Contract(SWAP_CONTRACT).call(
          'swap',
          Address.fromString(USER).toScVal(),
          Address.fromString(XLM_SAC).toScVal(),
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 100n })),
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 100n })),
        ),
      )
      .setTimeout(30)
      .build()
      .toXDR();

    // 4. Post-sim CAP-85 instance lookup ledger 0 -> NOT verified
    const postSimInstZero = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeCap85LedgerRpc((k, after) => (after && k === instKey.toXdr('base64') ? 0 : after ? 105 : 100), 105),
    });
    expect(postSimInstZero.status).not.toBe('verified');

    // 5. Post-sim CAP-85 beacon lookup ledger 0 -> NOT verified
    const postSimTagZero = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeCap85LedgerRpc((k, after) => (after && k === tagKey.toXdr('base64') ? 0 : after ? 105 : 100), 105),
    });
    expect(postSimTagZero.status).not.toBe('verified');

    // 6. RPC-resolved SAC instance ledger 0 -> NOT verified
    const rpcSacKey = buildContractInstanceLedgerKey(RPC_SAC_CONTRACT);
    const rpcSacTx = new TransactionBuilder(new Account(USER, '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        new Contract(RPC_SAC_CONTRACT).call(
          'approve',
          Address.fromString(USER).toScVal(),
          Address.fromString(CURATOR).toScVal(),
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 10n })),
          xdr.ScVal.scvU32(200),
        ),
      )
      .setTimeout(30)
      .build()
      .toXDR();

    const rpcSacZero = await buildPreview({
      xdr: rpcSacTx,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc(
        {
          [rpcSacKey.toXdr('base64')]: encodeContractDataEntry(
            rpcSacKey,
            xdr.ScVal.scvContractInstance(
              new xdr.ScContractInstance({
                executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
                storage: null,
              }),
            ),
          ),
        },
        { latestLedger: 100, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }] },
        0,
      ),
    });
    expect(rpcSacZero.status).not.toBe('verified');

    // 7. Dynamic non-SAC classification ledger 0 -> unresolvedSacEvidence: true
    const nonSacKey = buildContractInstanceLedgerKey(NON_SAC_CONTRACT);
    const dynZero = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc(
        {
          [nonSacKey.toXdr('base64')]: encodeContractDataEntry(
            nonSacKey,
            xdr.ScVal.scvContractInstance(
              new xdr.ScContractInstance({
                executable: xdr.ContractExecutable.contractExecutableWasm(new xdr.Hash(new Uint8Array(32).fill(5))),
                storage: null,
              }),
            ),
          ),
        },
        {
          latestLedger: 100,
          results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
          stateChanges: [
            {
              type: 'updated',
              key: makeSacBalanceKey(NON_SAC_CONTRACT, USER),
              before: makeSacBalanceEntry(NON_SAC_CONTRACT, USER, 200n),
              after: makeSacBalanceEntry(NON_SAC_CONTRACT, USER, 100n),
            },
          ],
        },
        0,
      ),
    });
    expect(dynZero.unresolvedSacEvidence).toBe(true);
  });

  it('H3: malformed raw stateChanges and events envelopes return structured ok: false with zero unhandled exceptions', async () => {
    const malformedPayloads: RawSimulateTransactionResult[] = [
      { latestLedger: 100, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }], stateChanges: {} as unknown as RawSimulateTransactionResult['stateChanges'] },
      { latestLedger: 100, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }], stateChanges: [null] as unknown as RawSimulateTransactionResult['stateChanges'] },
      { latestLedger: 100, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }], stateChanges: null as unknown as RawSimulateTransactionResult['stateChanges'] },
      {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [{ type: 'updated', key: 12345 as unknown as string, before: 'A', after: 'B' }],
      },
      { latestLedger: 100, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }], events: {} as unknown as string[] },
      { latestLedger: 100, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }], events: '' as unknown as string[] },
    ];

    for (const payload of malformedPayloads) {
      const diff = await simulateDiff({
        xdr: simulationEnvelope,
        networkPassphrase: Networks.TESTNET,
        rpcClient: makeSimpleRpc({}, payload),
      });
      expect(diff.ok).toBe(false);
      expect(diff.malformedEvidence).toBe(true);
    }
  });
});

describe('direct SAC burn evidence', () => {
  const debit = (amount: bigint, asset = USDC_SAC, holder = USER) => ({
    type: 'updated' as const,
    key: makeSacBalanceKey(asset, holder),
    before: makeSacBalanceEntry(asset, holder, 500n),
    after: makeSacBalanceEntry(asset, holder, 500n - amount),
  });

  it.each([
    ['exact', 100n, [debit(100n)], 'verified'],
    ['zero', 0n, [], 'verified'],
    ['missing', 100n, [], 'unverified'],
    ['partial', 100n, [debit(50n)], 'intent_mismatch'],
    ['duplicate', 100n, [debit(50n), debit(50n)], 'intent_mismatch'],
    ['excess', 100n, [debit(101n)], 'intent_mismatch'],
    ['zero with debit', 0n, [debit(1n)], 'intent_mismatch'],
    ['wrong holder', 100n, [debit(100n, USDC_SAC, CURATOR)], 'intent_mismatch'],
    ['wrong asset', 100n, [debit(100n, XLM_SAC)], 'intent_mismatch'],
    ['foreign credit', 100n, [debit(100n), debit(-1n, XLM_SAC)], 'intent_mismatch'],
    ['credit', 100n, [debit(100n), debit(-100n, USDC_SAC, CURATOR)], 'intent_mismatch'],
    ['issuer', 100n, [], 'unverified'],
  ] as const)('%s', async (name, amount, changes, status) => {
    const holder = name === 'issuer' ? USDC_ISSUER : USER;
    const tx = new TransactionBuilder(new Account(holder, '1'), {
      fee: '100', networkPassphrase: Networks.TESTNET,
    }).addOperation(new Contract(USDC_SAC).call('burn', Address.fromString(holder).toScVal(),
      xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: amount })))).setTimeout(30).build();
    const preview = await buildPreview({
      xdr: tx.toXDR(), networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }], stateChanges: [...changes],
      }),
    });
    expect(preview.status).toBe(status);
    expect(preview.intent.mode).toBe(status === 'verified' ? 'described' : 'raw_fallback');
  });
});
