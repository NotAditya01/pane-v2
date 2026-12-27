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
  checkQuorum,
  computeSacContractId,
  createSorobanRpcClient,
  defaultAttestationCache,
  hexToBytes,
  sha256Utf8Hex,
  simulateDiff,
  utf8ToBytes,
  verifyAttestation,
} from '../src/index.js';
import type {
  AttestationProvider,
  RawLedgerEntryResult,
  RawSimulateStateChange,
  RawSimulateTransactionResult,
  SorobanRpcClient,
} from '../src/index.js';

const USER = Keypair.random().publicKey();
const RECIPIENT = Keypair.random().publicKey();
const WRONG_RECIPIENT = Keypair.random().publicKey();
const CURATOR = Keypair.random().publicKey();
const REGISTRY_ID = StrKey.encodeContract(new Uint8Array(32).fill(0xb1));
const SWAP_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xb2));
const POOL_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xb3));
const NON_SAC_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xb4));
const UNRESOLVED_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xb5));
const XLM_SAC = computeSacContractId({ code: 'XLM', isNative: true }, Networks.TESTNET);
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

function encodeContractDataEntry(
  key: xdr.LedgerKey,
  val: xdr.ScVal,
  durability: xdr.ContractDataDurability = xdr.ContractDataDurability.persistent,
): string {
  if (key.type !== 'contractData') throw new Error('expected contractData');
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: key.contractData.contract,
      key: key.contractData.key,
      durability,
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

function makeAttestationVal(sha256Hex: string, ledger: number, revoked = false): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('descriptor_sha256'),
      val: xdr.ScVal.scvBytes(hexToBytes(sha256Hex)),
    }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('ledger'), val: xdr.ScVal.scvU32(ledger) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('revoked'), val: xdr.ScVal.scvBool(revoked) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('uri'), val: xdr.ScVal.scvString('https://pane.dev/r3.json') }),
  ]);
}

function buildQuoteSwapWasm(): Uint8Array {
  const fnSpec = xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: '',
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

function makeSacTransferTx(from: string, to: string, amount: bigint): string {
  return new TransactionBuilder(new Account(from, '1'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      new Contract(XLM_SAC).call(
        'transfer',
        Address.fromString(from).toScVal(),
        Address.fromString(to).toScVal(),
        xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: amount })),
      ),
    )
    .setTimeout(30)
    .build()
    .toXDR();
}

describe('Round 3 Security Fixes (H8, H2, H6+M3, H9, H3, M7)', () => {
  it('H8: enforces monotonic status precedence across post-sim re-reads (revoked and intent_mismatch never downgrade)', async () => {
    const wasm = buildQuoteSwapWasm();
    const wasmHash = bytesToHex(sha256(wasm));
    const manifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: {
        swap: {
          intent: 'Swap tokens',
          auth: ['user'],
          fields: [{ path: ['spend'], label: 'Spend', format: 'amount', token: { path: ['token'] } }],
        },
      },
    });
    const manifestHash = sha256Utf8Hex(manifestJson);
    const instKey = buildContractInstanceLedgerKey(SWAP_CONTRACT);
    const codeKey = buildContractCodeLedgerKey(wasmHash);
    const attKey = buildRegistryAttestationKey(REGISTRY_ID, wasmHash, CURATOR);

    const baseStore: Record<string, string> = {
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
    };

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
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 200n })),
        ),
      )
      .setTimeout(30)
      .build()
      .toXDR();

    async function runScenario(
      initialAtt: xdr.ScVal,
      postSimAtt: xdr.ScVal | null,
    ) {
      let afterSim = false;
      const rpc: SorobanRpcClient = {
        rpcUrl: 'https://mock-rpc.local',
        getLedgerEntries: vi.fn(async (keys: xdr.LedgerKey[]) => {
          const ledger = afterSim ? 105 : 100;
          const entries: RawLedgerEntryResult[] = [];
          const byKey = new Map<string, RawLedgerEntryResult>();
          for (const k of keys) {
            const b64 = k.toXdr('base64');
            let val = baseStore[b64];
            if (b64 === attKey.toXdr('base64')) {
              const target = afterSim ? postSimAtt : initialAtt;
              val = target ? encodeContractDataEntry(attKey, target) : undefined;
            }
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
          return { latestLedger: 105, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }] };
        }),
      };
      return buildPreview({
        xdr: swapTx,
        networkPassphrase: Networks.TESTNET,
        manifest: manifestJson,
        curators: [CURATOR],
        quorum: 1,
        registryContractId: REGISTRY_ID,
        rpcClient: rpc,
      });
    }

    // 1. revoked + post-sim missing attestation -> MUST stay revoked (NOT stale)
    const revMissing = await runScenario(makeAttestationVal(manifestHash, 90, true), null);
    expect(revMissing.status).toBe('revoked');
    expect(revMissing.intent.mode).toBe('raw_fallback');

    // 2. revoked + post-sim digest mismatch -> MUST stay revoked (NOT intent_mismatch)
    const revMismatch = await runScenario(
      makeAttestationVal(manifestHash, 90, true),
      makeAttestationVal('ff'.repeat(32), 104, false),
    );
    expect(revMismatch.status).toBe('revoked');

    // 3. intent_mismatch + post-sim missing attestation -> MUST stay intent_mismatch (NOT stale)
    const misMissing = await runScenario(makeAttestationVal('ee'.repeat(32), 90, false), null);
    expect(misMissing.status).toBe('intent_mismatch');
  });

  it('H2: explicit spending semantics (quote does not inflate cap), SAC transfer debit+credit reconciliation, self & 0-value transfers, pool outflow conservatism', async () => {
    // 1. Custom descriptor with `spend` + `quote` (no explicit role) -> withholds verified on 150 debit vs 100 spend
    const wasm = buildQuoteSwapWasm();
    const wasmHash = bytesToHex(sha256(wasm));
    const manifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: {
        swap: {
          intent: 'Swap tokens',
          auth: ['user'],
          fields: [
            { path: ['spend'], label: 'Spend', format: 'amount', token: { path: ['token'] } },
            { path: ['quote'], label: 'Quote', format: 'amount', token: { path: ['token'] } },
          ],
        },
      },
    });
    const manifestHash = sha256Utf8Hex(manifestJson);
    const instKey = buildContractInstanceLedgerKey(SWAP_CONTRACT);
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
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 500n })), // quote=500 must NOT inflate cap!
        ),
      )
      .setTimeout(30)
      .build()
      .toXDR();

    const quoteNotInflated = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(store, {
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
      }),
    });
    expect(quoteNotInflated.status).not.toBe('verified');

    // Pool debit on custom contract -> conservatively unverified (NOT false intent_mismatch)
    const poolDebit = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(store, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(XLM_SAC, POOL_CONTRACT),
            before: makeSacBalanceEntry(XLM_SAC, POOL_CONTRACT, 2000n),
            after: makeSacBalanceEntry(XLM_SAC, POOL_CONTRACT, 1000n),
          },
        ],
      }),
    });
    expect(poolDebit.status).toBe('unverified');

    // 2. SAC transfer reconciliation cases
    const tx100 = makeSacTransferTx(USER, RECIPIENT, 100n);

    // Missing recipient credit (debit 100 only) -> intent_mismatch
    const missingCredit = await buildPreview({
      xdr: tx100,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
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
    expect(missingCredit.status).toBe('intent_mismatch');

    // Partial recipient credit (debit 100, credit 1) -> intent_mismatch
    const partialCredit = await buildPreview({
      xdr: tx100,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(XLM_SAC, USER),
            before: makeSacBalanceEntry(XLM_SAC, USER, 500n),
            after: makeSacBalanceEntry(XLM_SAC, USER, 400n),
          },
          {
            type: 'updated',
            key: makeSacBalanceKey(XLM_SAC, RECIPIENT),
            before: makeSacBalanceEntry(XLM_SAC, RECIPIENT, 0n),
            after: makeSacBalanceEntry(XLM_SAC, RECIPIENT, 1n),
          },
        ],
      }),
    });
    expect(partialCredit.status).toBe('intent_mismatch');

    // Wrong-recipient credit WITHOUT debit -> intent_mismatch
    const wrongCreditNoDebit = await buildPreview({
      xdr: tx100,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(XLM_SAC, WRONG_RECIPIENT),
            before: makeSacBalanceEntry(XLM_SAC, WRONG_RECIPIENT, 0n),
            after: makeSacBalanceEntry(XLM_SAC, WRONG_RECIPIENT, 100n),
          },
        ],
      }),
    });
    expect(wrongCreditNoDebit.status).toBe('intent_mismatch');

    // Absent balance evidence for non-zero transfer -> withheld (unverified)
    const absentEvidence = await buildPreview({
      xdr: tx100,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [],
      }),
    });
    expect(absentEvidence.status).toBe('unverified');

    // Self-transfer (from === to) and 0-value transfer succeed -> verified
    const selfTx = makeSacTransferTx(USER, USER, 100n);
    const selfPreview = await buildPreview({
      xdr: selfTx,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [],
      }),
    });
    expect(selfPreview.status).toBe('verified');

    const zeroTx = makeSacTransferTx(USER, RECIPIENT, 0n);
    const zeroPreview = await buildPreview({
      xdr: zeroTx,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [],
      }),
    });
    expect(zeroPreview.status).toBe('verified');
  });

  it('H6+M3: rejects invalid state-change types/shapes, flags unresolved dynamic SAC lookups, allows confirmed non-SAC, rejects temporary registry durability', async () => {
    const key = makeSacBalanceKey(XLM_SAC, USER);
    const entry = makeSacBalanceEntry(XLM_SAC, USER, 100n);

    // Unknown sc.type
    const unknownType = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [{ type: 'mutated' as unknown as RawSimulateStateChange['type'], key, before: entry, after: entry }],
      }),
    });
    expect(unknownType.ok).toBe(false);

    // `created` with both before and after
    const badCreated = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [{ type: 'created', key, before: entry, after: entry }],
      }),
    });
    expect(badCreated.ok).toBe(false);

    // `deleted` with both before and after
    const badDeleted = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [{ type: 'deleted', key, before: entry, after: entry }],
      }),
    });
    expect(badDeleted.ok).toBe(false);

    // M3: Unresolved dynamic SAC lookup (missing instance) sets unresolvedSacEvidence=true
    const unresolvedDiff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(UNRESOLVED_CONTRACT, USER),
            before: makeSacBalanceEntry(UNRESOLVED_CONTRACT, USER, 200n),
            after: makeSacBalanceEntry(UNRESOLVED_CONTRACT, USER, 100n),
          },
        ],
      }),
    });
    expect(unresolvedDiff.unresolvedSacEvidence).toBe(true);

    // M3: Confirmed non-SAC contract (valid Wasm ContractInstance) passes cleanly without unresolvedSacEvidence
    const nonSacInstKey = buildContractInstanceLedgerKey(NON_SAC_CONTRACT);
    const confirmedNonSacDiff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc(
        {
          [nonSacInstKey.toXdr('base64')]: encodeContractDataEntry(
            nonSacInstKey,
            xdr.ScVal.scvContractInstance(
              new xdr.ScContractInstance({
                executable: xdr.ContractExecutable.contractExecutableWasm(new xdr.Hash(new Uint8Array(32).fill(7))),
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
      ),
    });
    expect(confirmedNonSacDiff.ok).toBe(true);
    expect(confirmedNonSacDiff.unresolvedSacEvidence).toBe(false);

    // H6: Temporary durability entry under persistent registry key rejected in quorum.ts
    const wasmHash = '11'.repeat(32);
    const sha = '22'.repeat(32);
    const attKey = buildRegistryAttestationKey(REGISTRY_ID, wasmHash, CURATOR);
    const tempReport = await checkQuorum({
      wasmHash,
      descriptorSha256: sha,
      curators: [CURATOR],
      threshold: 1,
      registryContractId: REGISTRY_ID,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc(
        {
          [attKey.toXdr('base64')]: encodeContractDataEntry(
            attKey,
            makeAttestationVal(sha, 100),
            xdr.ContractDataDurability.temporary,
          ),
        },
        { latestLedger: 100 },
      ),
    });
    expect(tempReport.status).toBe('unverified');
    expect(tempReport.indeterminate).toBe(true);
  });

  it('H9 & H3: rejects invalid/zero chunk ledgers, zero quorum ledger, string/float latestLedger, multi-result, object results, non-iterable auth', async () => {
    // H9: Chunk returning 0 + 105 reports minLedger: 0
    let chunkCall = 0;
    const chunkClient = createSorobanRpcClient({
      networkPassphrase: Networks.TESTNET,
      fetchFn: vi.fn(async () => {
        chunkCall++;
        const ledger = chunkCall === 1 ? 0 : 105;
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: chunkCall, result: { latestLedger: ledger, entries: [] } }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });
    const keys205 = Array.from({ length: 205 }, (_, i) => {
      const b = new Uint8Array(32);
      b[0] = i & 0xff;
      b[1] = (i >> 8) & 0xff;
      return buildContractInstanceLedgerKey(StrKey.encodeContract(b));
    });
    const chunkRes = await chunkClient.getLedgerEntries(keys205);
    expect(chunkRes.minLedger).toBe(0);

    // H9: Quorum returning ledger 0 cannot return verified
    const wasmHash = '11'.repeat(32);
    const sha = '22'.repeat(32);
    const attKey = buildRegistryAttestationKey(REGISTRY_ID, wasmHash, CURATOR);
    const zeroLedgerQuorum = await checkQuorum({
      wasmHash,
      descriptorSha256: sha,
      curators: [CURATOR],
      threshold: 1,
      registryContractId: REGISTRY_ID,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc(
        { [attKey.toXdr('base64')]: encodeContractDataEntry(attKey, makeAttestationVal(sha, 10)) },
        { latestLedger: 0 },
        0,
      ),
    });
    expect(zeroLedgerQuorum.status).toBe('unverified');
    expect(zeroLedgerQuorum.indeterminate).toBe(true);

    // H3: String latestLedger, float latestLedger, results.length === 2, object results, non-iterable auth
    const badSimPayloads: RawSimulateTransactionResult[] = [
      { latestLedger: '100' as unknown as number, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }] },
      { latestLedger: 100.5, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }] },
      { latestLedger: 100, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }, { xdr: VOID_SCVAL_XDR, auth: [] }] },
      { latestLedger: 100, results: { 0: { xdr: VOID_SCVAL_XDR, auth: [] } } as unknown as RawSimulateTransactionResult['results'] },
      { latestLedger: 100, results: [{ xdr: VOID_SCVAL_XDR, auth: { bad: true } as unknown as string[] }] },
    ];

    for (const payload of badSimPayloads) {
      const diff = await simulateDiff({
        xdr: simulationEnvelope,
        networkPassphrase: Networks.TESTNET,
        rpcClient: makeSimpleRpc({}, payload),
      });
      expect(diff.hasExecutionResults).toBe(false);
    }
  });

  it('M7: 100 short-lived providers do not leak entries into global cache map while still isolating provider A from provider B', async () => {
    defaultAttestationCache.clear();
    const wasmHash = '11'.repeat(32);
    const sha = '22'.repeat(32);

    for (let i = 0; i < 100; i++) {
      const ephemeral: AttestationProvider = {
        async getAttestation() {
          return { curator: CURATOR, wasmHash, descriptorSha256: sha, uri: 'https://a', ledger: i + 1, revoked: false };
        },
        async isHashRevoked() {
          return false;
        },
      };
      const res = await verifyAttestation({
        wasmHash,
        descriptorSha256: sha,
        provider: ephemeral,
        curators: [CURATOR],
        trustedCurators: [CURATOR],
      });
      expect(res.state).toBe('TRUSTED_ATTESTATION');
    }

    // Global string-keyed Map stays at 0 (entries live in WeakMap keyed by provider instance)
    expect(defaultAttestationCache.size).toBe(0);

    // Cross-provider isolation still holds
    const revokingProvider: AttestationProvider = {
      async getAttestation() {
        return null;
      },
      async isHashRevoked() {
        return true;
      },
    };
    const revRes = await verifyAttestation({
      wasmHash,
      descriptorSha256: sha,
      provider: revokingProvider,
      curators: [CURATOR],
      trustedCurators: [CURATOR],
    });
    expect(revRes.state).toBe('REVOKED_DESCRIPTOR');
    expect(revRes.fromCache).toBe(false);
  });
});
