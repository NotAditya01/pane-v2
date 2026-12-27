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
  buildExecutableTagLedgerKey,
  buildPreview,
  buildRegistryAttestationKey,
  bytesToHex,
  computeSacContractId,
  createSorobanRpcClient,
  defaultContractCodeCache,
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
const REGISTRY_ID = StrKey.encodeContract(new Uint8Array(32).fill(0xd1));
const BATCH_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xd2));
const BEACON_OWNER = StrKey.encodeContract(new Uint8Array(32).fill(0xd3));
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
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('uri'), val: xdr.ScVal.scvString('https://pane.dev/r5.json') }),
  ]);
}

function buildVecSpendWasm(tag = 0): Uint8Array {
  const fnSpec = xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: `batch-${tag}`,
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

describe('Round 5 Final Edge Cases (H2, H9, H3)', () => {
  it('H2 aliased paths: withholds verified when [0] and [-1] alias on 1-element vec [100], passes on distinct 2-element vec [100, 50]', async () => {
    const wasm = buildVecSpendWasm(1);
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

    const debit150Sim: RawSimulateTransactionResult = {
      latestLedger: 100,
      results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
      stateChanges: [
        {
          type: 'updated',
          key: makeSacBalanceKey(XLM_SAC, USER),
          before: makeSacBalanceEntry(XLM_SAC, USER, 500n),
          after: makeSacBalanceEntry(XLM_SAC, USER, 350n), // -150
        },
      ],
    };

    // 1-element vec [100]: index 0 and -1 alias the same element -> deduplicated cap is 100,
    // so debit 150 MUST NOT be verified and triggers intent_mismatch alongside INTENT_ALIASED_SPEND_PATH!
    const aliasedRes = await buildPreview({
      xdr: makeBatchTx([100n]),
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(store, debit150Sim),
    });
    expect(aliasedRes.status).toBe('intent_mismatch');
    expect(aliasedRes.warnings.some((w) => w.code === 'INTENT_ALIASED_SPEND_PATH')).toBe(true);
    expect(aliasedRes.warnings.some((w) => w.code === 'INTENT_MISMATCH')).toBe(true);

    // 2-element vec [100, 50]: index 0 and -1 are distinct -> 100 + 50 = 150 -> verified!
    const distinctRes = await buildPreview({
      xdr: makeBatchTx([100n, 50n]),
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(store, debit150Sim),
    });
    expect(distinctRes.status).toBe('verified');
  });

  it('H2 issuer contradiction: rejects unexpected issuer debit on distribution and unexpected issuer credit on burn', async () => {
    // 1. Issuer distribution (from === issuer, amount 100): recipient credited 100 + issuer debited 1000 -> intent_mismatch
    const distTx = new TransactionBuilder(new Account(USDC_ISSUER, '1'), {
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

    const distContradiction = await buildPreview({
      xdr: distTx,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(USDC_SAC, USER),
            before: makeSacBalanceEntry(USDC_SAC, USER, 0n),
            after: makeSacBalanceEntry(USDC_SAC, USER, 100n),
          },
          {
            type: 'updated',
            key: makeSacBalanceKey(USDC_SAC, USDC_ISSUER),
            before: makeSacBalanceEntry(USDC_SAC, USDC_ISSUER, 5000n),
            after: makeSacBalanceEntry(USDC_SAC, USDC_ISSUER, 4000n), // -1000 unexpected issuer debit!
          },
        ],
      }),
    });
    expect(distContradiction.status).toBe('intent_mismatch');

    // 2. Holder return (to === issuer, amount 100): holder debited 100 + issuer credited 1000 -> intent_mismatch
    const returnTx = new TransactionBuilder(new Account(USER, '1'), {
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

    const returnContradiction = await buildPreview({
      xdr: returnTx,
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
          {
            type: 'updated',
            key: makeSacBalanceKey(USDC_SAC, USDC_ISSUER),
            before: makeSacBalanceEntry(USDC_SAC, USDC_ISSUER, 0n),
            after: makeSacBalanceEntry(USDC_SAC, USDC_ISSUER, 1000n), // +1000 unexpected issuer credit!
          },
        ],
      }),
    });
    expect(returnContradiction.status).toBe('intent_mismatch');
  });

  it('H9 cache ordering & inverted bounds: ledger-0 ContractCode never populates cache; inverted minLedger>latestLedger fails closed across CAP-85 & quorum', async () => {
    defaultContractCodeCache.clear();
    const wasm = buildVecSpendWasm(55);
    const wasmHash = bytesToHex(sha256(wasm));
    const manifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: { batch_spend: { intent: 'Batch spend', auth: ['user'] } },
    });
    const manifestHash = sha256Utf8Hex(manifestJson);

    const instKey = buildContractInstanceLedgerKey(BATCH_CONTRACT);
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

    const tx = new TransactionBuilder(new Account(USER, '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        new Contract(BATCH_CONTRACT).call(
          'batch_spend',
          Address.fromString(USER).toScVal(),
          Address.fromString(XLM_SAC).toScVal(),
          xdr.ScVal.scvVec([]),
        ),
      )
      .setTimeout(30)
      .build()
      .toXDR();

    const makeBoundRpc = (
      boundsForKey: (keyB64: string, afterSim: boolean) => { minLedger: number; latestLedger: number },
      simLedger = 100,
    ): SorobanRpcClient => {
      let afterSim = false;
      return {
        rpcUrl: 'https://mock-rpc.local',
        getLedgerEntries: vi.fn(async (keys: xdr.LedgerKey[]) => {
          const entries: RawLedgerEntryResult[] = [];
          const byKey = new Map<string, RawLedgerEntryResult>();
          let bounds = afterSim
            ? { minLedger: simLedger, latestLedger: simLedger }
            : { minLedger: 100, latestLedger: 100 };
          for (const k of keys) {
            const b64 = k.toXdr('base64');
            const candidate = boundsForKey(b64, afterSim);
            if (candidate.minLedger === 0 || candidate.minLedger > candidate.latestLedger) {
              bounds = candidate;
            }
            const val = cap85Store[b64];
            if (val) {
              const item: RawLedgerEntryResult = { key: b64, xdr: val };
              entries.push(item);
              byKey.set(b64, item);
            }
          }
          return { latestLedger: bounds.latestLedger, minLedger: bounds.minLedger, entries, byKey };
        }),
        simulateTransaction: vi.fn(async () => {
          afterSim = true;
          return { latestLedger: simLedger, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }] };
        }),
      };
    };

    // 1. ContractCode returns latestLedger: 0 -> MUST NOT cache -> BOTH 1st AND 2nd previews fail (unverified)!
    const codeZeroRpc = makeBoundRpc((k) =>
      k === codeKey.toXdr('base64') ? { minLedger: 0, latestLedger: 0 } : { minLedger: 100, latestLedger: 100 },
    );
    const first = await buildPreview({
      xdr: tx,
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: codeZeroRpc,
    });
    expect(first.status).toBe('unverified');
    expect(defaultContractCodeCache.has(wasmHash)).toBe(false);

    const second = await buildPreview({
      xdr: tx,
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: codeZeroRpc,
    });
    expect(second.status).toBe('unverified');

    // 2. Post-sim CAP-85 instance with inverted bounds (minLedger: 101, latestLedger: 99) -> NOT verified
    const invInst = await buildPreview({
      xdr: tx,
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeBoundRpc(
        (k, after) =>
          after && k === instKey.toXdr('base64')
            ? { minLedger: 101, latestLedger: 99 }
            : after
              ? { minLedger: 101, latestLedger: 101 }
              : { minLedger: 100, latestLedger: 100 },
        101,
      ),
    });
    expect(invInst.status).not.toBe('verified');

    // 3. Post-sim CAP-85 beacon with inverted bounds (minLedger: 101, latestLedger: 99) -> NOT verified
    const invTag = await buildPreview({
      xdr: tx,
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeBoundRpc(
        (k, after) =>
          after && k === tagKey.toXdr('base64')
            ? { minLedger: 101, latestLedger: 99 }
            : after
              ? { minLedger: 101, latestLedger: 101 }
              : { minLedger: 100, latestLedger: 100 },
        101,
      ),
    });
    expect(invTag.status).not.toBe('verified');

    // 4. Post-sim quorum with inverted bounds (minLedger: 101, latestLedger: 99) -> NOT verified
    const invQuorum = await buildPreview({
      xdr: tx,
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeBoundRpc(
        (k, after) =>
          after && k === attKey.toXdr('base64')
            ? { minLedger: 101, latestLedger: 99 }
            : after
              ? { minLedger: 101, latestLedger: 101 }
              : { minLedger: 100, latestLedger: 100 },
        101,
      ),
    });
    expect(invQuorum.status).not.toBe('verified');
  });

  it('H3: JSON-RPC result: null and malformed optional sim fields return structured ok: false without throwing', async () => {
    // 1. JSON-RPC `result: null` via createSorobanRpcClient -> structured failure, no unhandled exception
    const nullRpcClient = createSorobanRpcClient({
      networkPassphrase: Networks.TESTNET,
      fetchFn: vi.fn(async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }), { status: 200 })) as unknown as typeof fetch,
    });
    const nullDiff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: nullRpcClient,
    });
    expect(nullDiff.ok).toBe(false);

    // Direct null from custom rpcClient
    const directNullDiff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, null as unknown as RawSimulateTransactionResult),
    });
    expect(directNullDiff.ok).toBe(false);
    expect(directNullDiff.malformedEvidence).toBe(true);

    // 2. Malformed optional fields: restorePreamble: false, error: false, minResourceFee: {}, transactionData: 1
    const malformedOptionals: RawSimulateTransactionResult[] = [
      { latestLedger: 100, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }], restorePreamble: false as unknown as RawSimulateTransactionResult['restorePreamble'] },
      { latestLedger: 100, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }], error: false as unknown as string },
      { latestLedger: 100, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }], minResourceFee: {} as unknown as string },
      { latestLedger: 100, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }], transactionData: 1 as unknown as string },
    ];

    for (const payload of malformedOptionals) {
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
