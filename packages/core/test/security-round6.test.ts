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
import { describe, expect, it, vi } from 'vitest';
import {
  WASM_VALTYPE_I64,
  buildContractCodeLedgerKey,
  buildContractInstanceLedgerKey,
  buildPreview,
  buildRegistryAttestationKey,
  bytesToHex,
  computeSacContractId,
  hexToBytes,
  sha256Utf8Hex,
  simulateDiff,
  utf8ToBytes,
} from '../src/index.js';
import type {
  RawLedgerEntryResult,
  RawSimulateTransactionResult,
  SorobanRpcClient,
} from '../src/index.js';

const USER = Keypair.random().publicKey();
const CURATOR = Keypair.random().publicKey();
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC_SAC = computeSacContractId({ code: 'USDC', issuer: USDC_ISSUER }, Networks.TESTNET);
const XLM_SAC = computeSacContractId({ code: 'XLM', isNative: true }, Networks.TESTNET);
const REGISTRY_ID = StrKey.encodeContract(new Uint8Array(32).fill(0xe1));
const BATCH_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xe2));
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
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('uri'), val: xdr.ScVal.scvString('https://pane.dev/r6.json') }),
  ]);
}

function buildVecSpendWasm(tag = 60): Uint8Array {
  const fnSpec = xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: `batch-r6-${tag}`,
      name: 'batch_spend',
      inputs: [
        new xdr.ScSpecFunctionInputV0({ doc: '', name: 'user', type: xdr.ScSpecTypeDef.scSpecTypeAddress() }),
        new xdr.ScSpecFunctionInputV0({ doc: '', name: 'token', type: xdr.ScSpecTypeDef.scSpecTypeAddress() }),
        new xdr.ScSpecFunctionInputV0({
          doc: '',
          name: 'amounts',
          type: xdr.ScSpecTypeDef.scSpecTypeVec(
            new xdr.ScSpecTypeVec({ elementType: xdr.ScSpecTypeDef.scSpecTypeI128() }),
          ),
        }),
      ],
      outputs: [xdr.ScSpecTypeDef.scSpecTypeVoid()],
    }),
  ).toXdr();

  const out: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  out.push(...encodeSection(1, [1, 0x60, 3, WASM_VALTYPE_I64, WASM_VALTYPE_I64, WASM_VALTYPE_I64, 1, WASM_VALTYPE_I64]));
  out.push(...encodeSection(3, [1, 0]));
  out.push(...encodeSection(7, [1, ...encodeString('batch_spend'), 0x00, 0]));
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

describe('Round 6 Surgical Fixes (H2 aliased-path continuation & H3 restorePreamble validation)', () => {
  it('H2: aliased spend paths still complete debit checks for excessive debits and unrelated-asset drains', async () => {
    const wasm = buildVecSpendWasm(61);
    const wasmHash = bytesToHex(sha256(wasm));
    const manifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: {
        batch_spend: {
          intent: 'Batch spend',
          auth: ['user'],
          fields: [
            { path: ['amounts', 0], label: 'First', format: 'amount', token: { path: ['token'] }, role: 'spend' },
            { path: ['amounts', -1], label: 'Last', format: 'amount', token: { path: ['token'] }, role: 'spend' },
          ],
        },
      },
    });
    const manifestHash = sha256Utf8Hex(manifestJson);
    const instKey = buildContractInstanceLedgerKey(BATCH_CONTRACT);
    const codeKey = buildContractCodeLedgerKey(wasmHash);
    const attKey = buildRegistryAttestationKey(REGISTRY_ID, wasmHash, CURATOR);
    const store: Record<string, string> = {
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
      [attKey.toXdr('base64')]: encodeContractDataEntry(attKey, makeAttestationVal(manifestHash, 100)),
    };

    const makeBatchTx = (amounts: bigint[]) =>
      new TransactionBuilder(new Account(USER, '1'), {
        fee: '100',
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(
          new Contract(BATCH_CONTRACT).call(
            'batch_spend',
            Address.fromString(USER).toScVal(),
            Address.fromString(XLM_SAC).toScVal(),
            xdr.ScVal.scvVec(amounts.map((a) => xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: a })))),
          ),
        )
        .setTimeout(30)
        .build()
        .toXDR();

    const makeDebitSim = (assetSac: string, debit: bigint): RawSimulateTransactionResult => ({
      latestLedger: 100,
      results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
      stateChanges: [
        {
          type: 'updated',
          key: makeSacBalanceKey(assetSac, USER),
          before: makeSacBalanceEntry(assetSac, USER, 500n),
          after: makeSacBalanceEntry(assetSac, USER, 500n - debit),
        },
      ],
    });

    // 1. Aliased [100] with debit 100 (within deduplicated cap 100): unverified with INTENT_ALIASED_SPEND_PATH (never verified)
    const aliased100 = await buildPreview({
      xdr: makeBatchTx([100n]),
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(store, makeDebitSim(XLM_SAC, 100n)),
    });
    expect(aliased100.status).toBe('unverified');
    expect(aliased100.warnings.some((w) => w.code === 'INTENT_ALIASED_SPEND_PATH')).toBe(true);
    expect(aliased100.warnings.some((w) => w.code === 'INTENT_MISMATCH')).toBe(false);

    // 2. Aliased [100] with debit 150 (exceeds deduplicated cap 100): intent_mismatch with BOTH warnings (not verified)
    const aliased150 = await buildPreview({
      xdr: makeBatchTx([100n]),
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(store, makeDebitSim(XLM_SAC, 150n)),
    });
    expect(aliased150.status).toBe('intent_mismatch');
    expect(aliased150.warnings.some((w) => w.code === 'INTENT_ALIASED_SPEND_PATH')).toBe(true);
    expect(aliased150.warnings.some((w) => w.code === 'INTENT_MISMATCH')).toBe(true);

    // 3. Aliased [100] with debit 201: intent_mismatch with BOTH INTENT_ALIASED_SPEND_PATH and INTENT_MISMATCH
    const aliased201 = await buildPreview({
      xdr: makeBatchTx([100n]),
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(store, makeDebitSim(XLM_SAC, 201n)),
    });
    expect(aliased201.status).toBe('intent_mismatch');
    expect(aliased201.warnings.some((w) => w.code === 'INTENT_ALIASED_SPEND_PATH')).toBe(true);
    expect(aliased201.warnings.some((w) => w.code === 'INTENT_MISMATCH')).toBe(true);

    // 4. Aliased [100] with unrelated-asset (USDC) debit: intent_mismatch with BOTH warnings
    const aliasedUnrelated = await buildPreview({
      xdr: makeBatchTx([100n]),
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(store, makeDebitSim(USDC_SAC, 50n)),
    });
    expect(aliasedUnrelated.status).toBe('intent_mismatch');
    expect(aliasedUnrelated.warnings.some((w) => w.code === 'INTENT_ALIASED_SPEND_PATH')).toBe(true);
    expect(aliasedUnrelated.warnings.some((w) => w.code === 'INTENT_MISMATCH')).toBe(true);

    // 5. Distinct [100, 50] with debit 150: still verified
    const distinct150 = await buildPreview({
      xdr: makeBatchTx([100n, 50n]),
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(store, makeDebitSim(XLM_SAC, 150n)),
    });
    expect(distinct150.status).toBe('verified');
  });

  it('H3: validates restorePreamble string fields without throwing and preserves valid preambles', async () => {
    const invalidPreambles: unknown[] = [
      {},
      { minResourceFee: 123, transactionData: true },
      { minResourceFee: { toString: 123 }, transactionData: 'AAAA' },
    ];

    for (const restorePreamble of invalidPreambles) {
      const diff = await simulateDiff({
        xdr: simulationEnvelope,
        networkPassphrase: Networks.TESTNET,
        rpcClient: makeSimpleRpc({}, {
          latestLedger: 100,
          results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
          restorePreamble: restorePreamble as RawSimulateTransactionResult['restorePreamble'],
        }),
      });
      expect(diff.ok).toBe(false);
      expect(diff.malformedEvidence).toBe(true);
      expect(diff.restorePreamble).toBeUndefined();
      expect(diff.warnings.some((w) => w.code === 'MALFORMED_SIMULATION_XDR' && w.severity === 'HIGH')).toBe(true);
      expect(diff.warnings.some((w) => w.code === 'RESTORE_PREAMBLE_REQUIRED')).toBe(false);
    }

    // Also ensure error-return path does not propagate malformed restorePreamble or throw
    const errorWithBadPreamble = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        error: 'HostError: archived entry',
        restorePreamble: { minResourceFee: { toString: 123 }, transactionData: 'AAAA' } as unknown as RawSimulateTransactionResult['restorePreamble'],
      }),
    });
    expect(errorWithBadPreamble.ok).toBe(false);
    expect(errorWithBadPreamble.malformedEvidence).toBe(true);
    expect(errorWithBadPreamble.restorePreamble).toBeUndefined();
    expect(errorWithBadPreamble.warnings.some((w) => w.code === 'MALFORMED_SIMULATION_XDR')).toBe(true);

    // Valid restorePreamble preserves restorePreamble and emits RESTORE_PREAMBLE_REQUIRED
    const validDiff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        restorePreamble: { minResourceFee: '100', transactionData: 'AAAA' },
      }),
    });
    expect(validDiff.ok).toBe(true);
    expect(validDiff.malformedEvidence).toBe(false);
    expect(validDiff.restorePreamble).toEqual({ minResourceFee: '100', transactionData: 'AAAA' });
    expect(validDiff.warnings.some((w) => w.code === 'RESTORE_PREAMBLE_REQUIRED')).toBe(true);
    expect(validDiff.warnings.some((w) => w.code === 'MALFORMED_SIMULATION_XDR')).toBe(false);
  });
});
