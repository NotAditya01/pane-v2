import { simulationEnvelope } from './envelope.js';
import { sha256 } from '@noble/hashes/sha2';
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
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
  buildPreview,
  buildRegistryAttestationKey,
  buildRegistryRotatedAtKey,
  bytesToHex,
  checkQuorum,
  computeSacContractId,
  createSorobanRpcClient,
  formatIntent,
  hexToBytes,
  sha256Utf8Hex,
  simulateDiff,
  utf8ToBytes,
  validateDescriptor,
  verifyAttestation,
} from '../src/index.js';
import type {
  AttestationProvider,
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
const OTHER_USER = Keypair.random().publicKey();
const WRONG_RECIPIENT = Keypair.random().publicKey();
const CURATOR = Keypair.random().publicKey();
const REGISTRY_ID = StrKey.encodeContract(new Uint8Array(32).fill(0xa1));
const SWAP_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xa2));
const POOL_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0xa3));
const FAKE_SAC = StrKey.encodeContract(new Uint8Array(32).fill(0xa4));
const XLM_SAC = computeSacContractId({ code: 'XLM', isNative: true }, Networks.TESTNET);
const USDC_SAC = computeSacContractId(
  {
    code: 'USDC',
    issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  },
  Networks.TESTNET,
);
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

function makeAttestationVal(sha256Hex: string, ledger: number, revoked = false): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('descriptor_sha256'),
      val: xdr.ScVal.scvBytes(hexToBytes(sha256Hex)),
    }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('ledger'), val: xdr.ScVal.scvU32(ledger) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('revoked'), val: xdr.ScVal.scvBool(revoked) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('uri'), val: xdr.ScVal.scvString('https://pane.dev/d.json') }),
  ]);
}

function buildSwapWithMinOutWasm(): Uint8Array {
  const fnSpec = xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: '',
      name: 'swap',
      inputs: [
        new xdr.ScSpecFunctionInputV0({ doc: '', name: 'user', type: xdr.ScSpecTypeDef.scSpecTypeAddress() }),
        new xdr.ScSpecFunctionInputV0({ doc: '', name: 'token_in', type: xdr.ScSpecTypeDef.scSpecTypeAddress() }),
        new xdr.ScSpecFunctionInputV0({ doc: '', name: 'amount_in', type: xdr.ScSpecTypeDef.scSpecTypeI128() }),
        new xdr.ScSpecFunctionInputV0({ doc: '', name: 'min_out', type: xdr.ScSpecTypeDef.scSpecTypeI128() }),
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

function makeSwapFixture(wasm: Uint8Array, manifestJson: string, ledgerSeq = 100) {
  const wasmHash = bytesToHex(sha256(wasm));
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
    [attKey.toXdr('base64')]: encodeContractDataEntry(attKey, makeAttestationVal(manifestHash, ledgerSeq)),
  };
  return { wasmHash, manifestHash, store, instKey, attKey };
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

describe('Round 2 Security Fixes (H2, H3, H6, H8, H9 + C3, H4, M3, M6, M7)', () => {
  it('H2: catches two payers debited 80 each vs 100 cap, unexpected contract debit, wrong SAC transfer recipient, and output amount not inflating spend cap', async () => {
    const wasm = buildSwapWithMinOutWasm();
    const wasmHash = bytesToHex(sha256(wasm));
    const manifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: {
        swap: {
          intent: 'Swap tokens',
          auth: ['user'],
          fields: [
            { path: ['amount_in'], label: 'Spend', format: 'amount', token: { path: ['token_in'] } },
            { path: ['min_out'], label: 'Min Out', format: 'amount', token: { path: ['token_in'] } },
            { path: ['user'], label: 'User' },
            { path: ['token_in'], label: 'Token' },
          ],
        },
      },
    });
    const { store } = makeSwapFixture(wasm, manifestJson);

    const swapTx = new TransactionBuilder(new Account(OTHER_USER, '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        new Contract(SWAP_CONTRACT).call(
          'swap',
          Address.fromString(USER).toScVal(),
          Address.fromString(XLM_SAC).toScVal(),
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 100n })), // spend cap 100
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 500n })), // min_out 500 (MUST NOT inflate spend cap!)
        ),
      )
      .setTimeout(30)
      .build()
      .toXDR();

    // 1. Two payers debited 80 each (USER -80, OTHER_USER -80) vs 100 cap -> intent_mismatch
    const twoPayers = await buildPreview({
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
            before: makeSacBalanceEntry(XLM_SAC, USER, 200n),
            after: makeSacBalanceEntry(XLM_SAC, USER, 120n),
          },
          {
            type: 'updated',
            key: makeSacBalanceKey(XLM_SAC, OTHER_USER),
            before: makeSacBalanceEntry(XLM_SAC, OTHER_USER, 200n),
            after: makeSacBalanceEntry(XLM_SAC, OTHER_USER, 120n),
          },
        ],
      }),
    });
    expect(twoPayers.status).toBe('intent_mismatch');

    // 2. Output amount (min_out=500) must NOT inflate spend cap (withholds verified!)
    const inflatedCap = await buildPreview({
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
            after: makeSacBalanceEntry(XLM_SAC, USER, 350n), // -150 > 100
          },
        ],
      }),
    });
    expect(inflatedCap.status).not.toBe('verified');

    // 3. Third-party contract-account debit of 1,000 -> conservatively withholds verified (not falsely verified!)
    const contractDebit = await buildPreview({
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
    expect(contractDebit.status).toBe('unverified');
    expect(contractDebit.warnings.some((w) => w.code === 'COUNTERPARTY_CONTRACT_DEBIT')).toBe(true);

    // 4. SAC transfer crediting wrong recipient -> intent_mismatch
    const sacTx = new TransactionBuilder(new Account(USER, '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        new Contract(XLM_SAC).call(
          'transfer',
          Address.fromString(USER).toScVal(),
          Address.fromString(OTHER_USER).toScVal(),
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 100n })),
        ),
      )
      .setTimeout(30)
      .build()
      .toXDR();

    const wrongRecipient = await buildPreview({
      xdr: sacTx,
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
            key: makeSacBalanceKey(XLM_SAC, WRONG_RECIPIENT),
            before: makeSacBalanceEntry(XLM_SAC, WRONG_RECIPIENT, 0n),
            after: makeSacBalanceEntry(XLM_SAC, WRONG_RECIPIENT, 100n),
          },
        ],
      }),
    });
    expect(wrongRecipient.status).toBe('intent_mismatch');
  });

  it('H3: rejects incomplete results: [{}] and malformed results: [{ xdr: "AAAA" }] (never verified)', async () => {
    const sacTx = new TransactionBuilder(new Account(USER, '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        new Contract(XLM_SAC).call(
          'approve',
          Address.fromString(USER).toScVal(),
          Address.fromString(OTHER_USER).toScVal(),
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 100n })),
          xdr.ScVal.scvU32(200),
        ),
      )
      .setTimeout(30)
      .build()
      .toXDR();

    const emptyResult = await buildPreview({
      xdr: sacTx,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, { latestLedger: 100, results: [{}] }),
    });
    expect(emptyResult.status).not.toBe('verified');

    const badScVal = await buildPreview({
      xdr: sacTx,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, { latestLedger: 100, results: [{ xdr: 'AAAA', auth: [] }] }),
    });
    expect(badScVal.status).not.toBe('verified');
  });

  it('H6: rejects missing/invalid ledger key, mismatched before/after account, non-canonical i64 SAC before-value, and orphan RotatedAt', async () => {
    // 1. Missing/invalid ledger key rejected
    const badKey = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: 'NOT_A_LEDGER_KEY',
            before: makeSacBalanceEntry(XLM_SAC, USER, 200n),
            after: makeSacBalanceEntry(XLM_SAC, USER, 100n),
          },
        ],
      }),
    });
    expect(badKey.ok).toBe(false);
    expect(badKey.malformedEvidence).toBe(true);

    // 2. Mismatched before/after account rejected
    const acctKey = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({
        accountId: xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(USER)),
      }),
    ).toXdr('base64');
    const makeAcct = (pub: string, bal: bigint) =>
      new xdr.LedgerEntry({
        lastModifiedLedgerSeq: 100,
        data: xdr.LedgerEntryData.account(
          new xdr.AccountEntry({
            accountId: xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(pub)),
            balance: bal,
            seqNum: 1n,
            numSubEntries: 0,
            inflationDest: null,
            flags: 0,
            homeDomain: '',
            thresholds: new Uint8Array(4),
            signers: [],
            ext: xdr.AccountEntryExt.v0(),
          }),
        ),
        ext: xdr.LedgerEntryExt.v0(),
      }).toXdr('base64');

    const mismatchedAcct = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: acctKey,
            before: makeAcct(USER, 200n),
            after: makeAcct(OTHER_USER, 100n),
          },
        ],
      }),
    });
    expect(mismatchedAcct.ok).toBe(false);
    expect(mismatchedAcct.malformedEvidence).toBe(true);

    // 3. Invalid i64 before-value on verified SAC balance update rejected (not coerced to 0)
    const badBeforeSac = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 100,
      data: xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.v0(),
          contract: Address.fromString(XLM_SAC).toScAddress(),
          key: xdr.ScVal.scvVec([
            xdr.ScVal.scvSymbol('Balance'),
            Address.fromString(USER).toScVal(),
          ]),
          durability: xdr.ContractDataDurability.persistent,
          val: xdr.ScVal.scvMap([
            new xdr.ScMapEntry({
              key: xdr.ScVal.scvSymbol('amount'),
              val: xdr.ScVal.scvI64(200n), // wrong type: i64 instead of i128
            }),
          ]),
        }),
      ),
      ext: xdr.LedgerEntryExt.v0(),
    }).toXdr('base64');

    const badSacVal = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(XLM_SAC, USER),
            before: badBeforeSac,
            after: makeSacBalanceEntry(XLM_SAC, USER, 100n),
          },
        ],
      }),
    });
    expect(badSacVal.ok).toBe(false);
    expect(badSacVal.malformedEvidence).toBe(true);

    // 4. Orphan RotatedAt(A) without RotatedTo(A) treated as indeterminate
    const wasmHash = '11'.repeat(32);
    const sha = '22'.repeat(32);
    const attKey = buildRegistryAttestationKey(REGISTRY_ID, wasmHash, CURATOR);
    const rotAtKey = buildRegistryRotatedAtKey(REGISTRY_ID, CURATOR);
    const qReport = await checkQuorum({
      wasmHash,
      descriptorSha256: sha,
      curators: [CURATOR],
      threshold: 1,
      registryContractId: REGISTRY_ID,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc(
        {
          [attKey.toXdr('base64')]: encodeContractDataEntry(attKey, makeAttestationVal(sha, 90)),
          [rotAtKey.toXdr('base64')]: encodeContractDataEntry(rotAtKey, xdr.ScVal.scvU32(95)),
        },
        { latestLedger: 100 },
      ),
    });
    expect(qReport.status).toBe('unverified');
    expect(qReport.indeterminate).toBe(true);
  });

  it('H8 & H9: post-sim mismatch forces raw fallback & syncs verification; rejects regressing/stale recheck ledgers & intermediate hash drift; chunked RPC preserves min+max ledger', async () => {
    const wasm = buildSwapWithMinOutWasm();
    const wasmHash = bytesToHex(sha256(wasm));
    const manifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: {
        swap: {
          intent: 'Swap tokens safely',
          auth: ['user'],
          fields: [{ path: ['amount_in'], label: 'Spend', format: 'amount', token: { path: ['token_in'] } }],
        },
      },
    });
    const { store, attKey, instKey } = makeSwapFixture(wasm, manifestJson, 100);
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
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 50n })),
        ),
      )
      .setTimeout(30)
      .build()
      .toXDR();

    // H8: Post-simulation quorum re-read finds digest mismatch -> forces raw_fallback, syncs verification.status, emits warning
    let afterSimulation = false;
    const postSimMismatchRpc: SorobanRpcClient = {
      rpcUrl: 'https://mock-rpc.local',
      getLedgerEntries: vi.fn(async (keys: xdr.LedgerKey[]) => {
        const entries: RawLedgerEntryResult[] = [];
        const byKey = new Map<string, RawLedgerEntryResult>();
        const ledger = afterSimulation ? 105 : 100;
        for (const k of keys) {
          const b64 = k.toXdr('base64');
          let val = store[b64];
          if (afterSimulation && b64 === attKey.toXdr('base64')) {
            val = encodeContractDataEntry(attKey, makeAttestationVal('ff'.repeat(32), 104));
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
        afterSimulation = true;
        return {
          latestLedger: 105,
          results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        };
      }),
    };

    const h8Preview = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: postSimMismatchRpc,
    });
    expect(h8Preview.status).toBe('intent_mismatch');
    expect(h8Preview.intent.mode).toBe('raw_fallback');
    expect(h8Preview.intent.headline).not.toBe('Swap tokens safely');
    expect(h8Preview.verification?.status).toBe('mismatch');
    expect(h8Preview.warnings.some((w) => w.code === 'DESCRIPTOR_HASH_MISMATCH')).toBe(true);

    // H9 (a): Verification at ledger 100, simulation at regressing ledger 99 -> stale!
    const regressingPreview = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(store, { latestLedger: 99, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }] }, 100),
    });
    expect(regressingPreview.status).toBe('stale');

    // H9 (b): Simulation at ledger 101, post-sim recheck returns ledger 100 (< 101) -> stale!
    const staleRecheckPreview = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeSimpleRpc(store, { latestLedger: 101, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }] }, 100),
    });
    expect(staleRecheckPreview.status).toBe('stale');

    // H9 (c): Initial resolve returns hash A, verifyManifest resolve returns hash B -> stale!
    let resolveCalls = 0;
    const driftBetweenReadsRpc: SorobanRpcClient = {
      rpcUrl: 'https://mock-rpc.local',
      getLedgerEntries: vi.fn(async (keys: xdr.LedgerKey[]) => {
        const entries: RawLedgerEntryResult[] = [];
        const byKey = new Map<string, RawLedgerEntryResult>();
        for (const k of keys) {
          const b64 = k.toXdr('base64');
          let val = store[b64];
          if (b64 === instKey.toXdr('base64')) {
            resolveCalls++;
            if (resolveCalls === 1) {
              val = encodeContractDataEntry(
                instKey,
                xdr.ScVal.scvContractInstance(
                  new xdr.ScContractInstance({
                    executable: xdr.ContractExecutable.contractExecutableWasm(new xdr.Hash(new Uint8Array(32).fill(0xee))),
                    storage: null,
                  }),
                ),
              );
            }
          }
          if (val) {
            const item: RawLedgerEntryResult = { key: b64, xdr: val };
            entries.push(item);
            byKey.set(b64, item);
          }
        }
        return { latestLedger: 100, minLedger: 100, entries, byKey };
      }),
      simulateTransaction: vi.fn(async () => ({
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
      })),
    };
    const driftPreview = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: driftBetweenReadsRpc,
    });
    expect(driftPreview.status).toBe('stale');

    // H9 (d): Chunked RPC preserves both minLedger and latestLedger across >200 keys
    let chunkCall = 0;
    const chunkedClient = createSorobanRpcClient({
      networkPassphrase: Networks.TESTNET,
      fetchFn: vi.fn(async () => {
        chunkCall++;
        const ledger = chunkCall === 1 ? 100 : 105;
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
    const chunkedRes = await chunkedClient.getLedgerEntries(keys205);
    expect(chunkedRes.minLedger).toBe(100);
    expect(chunkedRes.latestLedger).toBe(105);
  });

  it('C3, H4, M3, M6, M7: 0-arg approve fails arity, preimage forwards currentLedger, spoofed SAC instance rejected, empty bool labels rejected (Ajv differential), provider cache isolated', async () => {
    // C3: 0-arg `approve` fails arity check -> raw_fallback
    const zeroArgApprove = formatIntent(null, null, {
      contractId: XLM_SAC,
      functionName: 'approve',
      isSac: true,
    });
    expect(zeroArgApprove.mode).toBe('raw_fallback');
    expect(zeroArgApprove.fallbackReason).toContain('Argument count mismatch');

    // H4: Standalone SEP-43 preimage expiry warning surfaced via buildPreview() with currentLedger
    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
      new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
        networkId: new xdr.Hash(hexToBytes(sha256Utf8Hex(Networks.TESTNET))),
        address: Address.fromString(USER).toScAddress(),
        nonce: 1n,
        signatureExpirationLedger: 2_000_000,
        invocation: new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
            new xdr.InvokeContractArgs({
              contractAddress: Address.fromString(XLM_SAC).toScAddress(),
              functionName: 'approve',
              args: [],
            }),
          ),
          subInvocations: [],
        }),
      }),
    ).toXdr('base64');

    const prePreview = await buildPreview({
      xdr: preimage,
      networkPassphrase: Networks.TESTNET,
      currentLedger: 1_000_000,
      rpcClient: makeSimpleRpc({}, { latestLedger: 1_000_000 }),
    });
    expect(prePreview.warnings.some((w) => w.code === 'DISTANT_EXPIRY')).toBe(true);

    // M3: Spoofed SAC instance returned under a DIFFERENT contract address key is rejected
    const fakeKey = buildContractInstanceLedgerKey(FAKE_SAC);
    const spoofedInstance = xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: Address.fromString(XLM_SAC).toScAddress(), // mismatched contract!
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
            storage: null,
          }),
        ),
      }),
    ).toXdr('base64');

    const spoofBalDiff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeSimpleRpc(
        { [fakeKey.toXdr('base64')]: spoofedInstance },
        {
          latestLedger: 100,
          results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
          stateChanges: [
            {
              type: 'updated',
              key: makeSacBalanceKey(FAKE_SAC, USER),
              before: makeSacBalanceEntry(FAKE_SAC, USER, 200n),
              after: makeSacBalanceEntry(FAKE_SAC, USER, 100n),
            },
          ],
        },
      ),
    });
    expect(spoofBalDiff.stateChanges).toHaveLength(0);

    // M6: Empty bool labels (`true: ""`, `false: ""`) rejected & matches Ajv Draft 2020-12
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    const ajvValidate = ajv.compile(schema);
    const emptyBoolDoc = {
      version: 1,
      wasm_hashes: ['aa'.repeat(32)],
      functions: {
        f: {
          intent: 'Toggle',
          fields: [{ path: ['flag'], label: 'Flag', format: 'bool', true: '', false: '' }],
        },
      },
    };
    expect(validateDescriptor(JSON.stringify(emptyBoolDoc)).valid).toBe(false);
    expect(ajvValidate(emptyBoolDoc)).toBe(false);

    // M7: Cache entry from provider A is NOT reused for provider B returning revocation
    const wasmHash = '11'.repeat(32);
    const sha = '22'.repeat(32);
    const providerA: AttestationProvider = {
      async getAttestation() {
        return { curator: CURATOR, wasmHash, descriptorSha256: sha, uri: 'https://a', ledger: 10, revoked: false };
      },
      async isHashRevoked() {
        return false;
      },
    };
    const providerB: AttestationProvider = {
      async getAttestation() {
        return { curator: CURATOR, wasmHash, descriptorSha256: sha, uri: 'https://b', ledger: 11, revoked: true };
      },
      async isHashRevoked() {
        return true;
      },
    };
    const resA = await verifyAttestation({
      wasmHash,
      descriptorSha256: sha,
      provider: providerA,
      curators: [CURATOR],
      trustedCurators: [CURATOR],
    });
    expect(resA.state).toBe('TRUSTED_ATTESTATION');

    const resB = await verifyAttestation({
      wasmHash,
      descriptorSha256: sha,
      provider: providerB,
      curators: [CURATOR],
      trustedCurators: [CURATOR],
    });
    expect(resB.state).toBe('REVOKED_DESCRIPTOR');
    expect(resB.fromCache).toBe(false);
  });
});
