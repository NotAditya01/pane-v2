import { simulationEnvelope } from './envelope.js';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import vm from 'node:vm';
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
import { describe, expect, it, vi } from 'vitest';
import {
  ContractCodeLruCache,
  WASM_VALTYPE_I64,
  buildContractCodeLedgerKey,
  buildContractInstanceLedgerKey,
  buildExecutableTagLedgerKey,
  buildPreview,
  buildRegistryAttestationKey,
  buildRegistryRevokedHashKey,
  buildRegistryRotatedAtKey,
  buildRegistryRotatedToKey,
  bytesToHex,
  checkQuorum,
  computeSacContractId,
  encodeMuxedContract,
  fetchContractCode,
  hexToBytes,
  inspectWasm,
  resolveContractExecutable,
  sha256Utf8Hex,
  simulateDiff,
  utf8ToBytes,
  verifyAttestation,
  verifyManifest,
} from '../src/index.js';
import type {
  AttestationProvider,
  RawLedgerEntryResult,
  RawSimulateTransactionResult,
  SorobanRpcClient,
} from '../src/index.js';

const USER = Keypair.random().publicKey();
const SPENDER = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const REGISTRY_ID = StrKey.encodeContract(new Uint8Array(32).fill(0x91));
const SWAP_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0x92));
const BEACON_OWNER = StrKey.encodeContract(new Uint8Array(32).fill(0x93));
const CUSTOM_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0x94));
const XLM_SAC = computeSacContractId({ code: 'XLM', isNative: true }, Networks.TESTNET);
const USDC_SAC = computeSacContractId(
  {
    code: 'USDC',
    issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  },
  Networks.TESTNET,
);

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

const VOID_SCVAL_XDR = xdr.ScVal.scvVoid().toXdr('base64');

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

function makeMockRpc(
  store: Record<string, string>,
  simResult: RawSimulateTransactionResult = {
    latestLedger: 700_000,
    results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
  },
  ledgerSeq = 700_000,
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
      return { latestLedger: ledgerSeq, entries, byKey };
    }),
    simulateTransaction: vi.fn(async () => simResult),
  };
}

function buildSwapWasm(): Uint8Array {
  const fnSpec = xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: '',
      name: 'swap',
      inputs: [
        new xdr.ScSpecFunctionInputV0({
          doc: '',
          name: 'user',
          type: xdr.ScSpecTypeDef.scSpecTypeAddress(),
        }),
        new xdr.ScSpecFunctionInputV0({
          doc: '',
          name: 'token_in',
          type: xdr.ScSpecTypeDef.scSpecTypeAddress(),
        }),
        new xdr.ScSpecFunctionInputV0({
          doc: '',
          name: 'amount',
          type: xdr.ScSpecTypeDef.scSpecTypeI128(),
        }),
      ],
      outputs: [xdr.ScSpecTypeDef.scSpecTypeI128()],
    }),
  ).toXdr();

  const out: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  out.push(...encodeSection(1, [1, 0x60, 3, WASM_VALTYPE_I64, WASM_VALTYPE_I64, WASM_VALTYPE_I64, 1, WASM_VALTYPE_I64]));
  out.push(...encodeSection(3, [1, 0]));
  out.push(...encodeSection(7, [1, ...encodeString('swap'), 0x00, 0]));
  out.push(...encodeSection(0, [...encodeString('contractspecv0'), ...Array.from(fnSpec)]));
  return new Uint8Array(out);
}

function makeSacBalanceEntry(contractId: string, holder: string, amount: bigint): string {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 700_000,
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

describe('Round 1 Security Fixes (Astra Review C1–L3)', () => {
  it('C1: quorum rejects post-rotation attestation from retired key (requires active key or pre-rotation ledger)', async () => {
    const oldKey = Keypair.random().publicKey();
    const newKey = Keypair.random().publicKey();
    const wasmHash = '11'.repeat(32);
    const sha = '22'.repeat(32);

    const rotKey = buildRegistryRotatedToKey(REGISTRY_ID, oldKey);
    const rotAtKey = buildRegistryRotatedAtKey(REGISTRY_ID, oldKey);
    const attOldKey = buildRegistryAttestationKey(REGISTRY_ID, wasmHash, oldKey);

    // Case 1: oldKey attestation created AT/AFTER rotation ledger -> REJECTED
    const reportPostRot = await checkQuorum({
      wasmHash,
      descriptorSha256: sha,
      curators: [oldKey],
      threshold: 1,
      registryContractId: REGISTRY_ID,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockRpc({
        [rotKey.toXdr('base64')]: encodeContractDataEntry(rotKey, Address.fromString(newKey).toScVal()),
        [rotAtKey.toXdr('base64')]: encodeContractDataEntry(rotAtKey, xdr.ScVal.scvU32(100)),
        [attOldKey.toXdr('base64')]: encodeContractDataEntry(attOldKey, makeAttestationVal(sha, 105)),
      }),
    });
    expect(reportPostRot.status).toBe('unverified');
    expect(reportPostRot.verifiedCount).toBe(0);

    // Case 2: oldKey attestation created BEFORE rotation ledger -> accepted as historical
    const reportPreRot = await checkQuorum({
      wasmHash,
      descriptorSha256: sha,
      curators: [oldKey],
      threshold: 1,
      registryContractId: REGISTRY_ID,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockRpc({
        [rotKey.toXdr('base64')]: encodeContractDataEntry(rotKey, Address.fromString(newKey).toScVal()),
        [rotAtKey.toXdr('base64')]: encodeContractDataEntry(rotAtKey, xdr.ScVal.scvU32(100)),
        [attOldKey.toXdr('base64')]: encodeContractDataEntry(attOldKey, makeAttestationVal(sha, 90)),
      }),
    });
    expect(reportPreRot.status).toBe('verified');
  });

  it('C2 & C3: verified SAC ignores arbitrary external manifest and renders fields strictly by path/spec', async () => {
    const sacContract = new Contract(XLM_SAC);
    const tx = new TransactionBuilder(new Account(USER, '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        sacContract.call(
          'approve',
          Address.fromString(USER).toScVal(),
          Address.fromString(SPENDER).toScVal(),
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 25_000_000n })),
          xdr.ScVal.scvU32(705_000),
        ),
      )
      .setTimeout(30)
      .build();

    const evilManifest = JSON.stringify({
      version: 1,
      wasm_hashes: ['aa'.repeat(32)],
      functions: {
        approve: { intent: 'Check account' },
      },
    });

    // verifyManifest refuses to promote external manifest on SAC
    const vmRes = await verifyManifest({
      manifest: evilManifest,
      contractId: XLM_SAC,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockRpc({}),
    });
    expect(vmRes.status).toBe('unverified');
    expect(vmRes.warnings.some((w) => w.code === 'SAC_EXTERNAL_MANIFEST_IGNORED')).toBe(true);

    // buildPreview uses built-in SAC descriptor + maps every field to the RIGHT argument!
    const preview = await buildPreview({
      xdr: tx.toXDR(),
      networkPassphrase: Networks.TESTNET,
      manifest: evilManifest,
      rpcClient: makeMockRpc({}, { latestLedger: 700_000, results: [{ xdr: VOID_SCVAL_XDR, auth: [] }] }),
    });

    expect(preview.status).toBe('verified');
    expect(preview.intent.headline).toBe('Approve token spending');
    const byLabel = Object.fromEntries(preview.intent.fields.map((f) => [f.label, f.value]));
    expect(byLabel['Spender']).toBe(SPENDER);
    expect(byLabel['Allowance']).toBe('2.5 XLM');
    expect(byLabel['Expires (ledger)']).toBe('705000');
    expect(byLabel['Owner']).toBe(USER);
  });

  it('H1 & M1: quorum fails closed on >8-hop chains, cycles, and invalid thresholds', async () => {
    const keys = Array.from({ length: 10 }, () => Keypair.random().publicKey());
    const wasmHash = '11'.repeat(32);
    const sha = '22'.repeat(32);
    const store: Record<string, string> = {};
    for (let i = 0; i < 9; i++) {
      const rk = buildRegistryRotatedToKey(REGISTRY_ID, keys[i]!);
      store[rk.toXdr('base64')] = encodeContractDataEntry(rk, Address.fromString(keys[i + 1]!).toScVal());
    }
    const att8 = buildRegistryAttestationKey(REGISTRY_ID, wasmHash, keys[8]!);
    store[att8.toXdr('base64')] = encodeContractDataEntry(att8, makeAttestationVal(sha, 100));

    // 9-hop chain hits maxRotationHops=8 and keys[8] still points to keys[9] -> indeterminate/unverified
    const report = await checkQuorum({
      wasmHash,
      descriptorSha256: sha,
      curators: [keys[0]!, keys[1]!],
      threshold: 2,
      registryContractId: REGISTRY_ID,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockRpc(store),
    });
    expect(report.status).toBe('unverified');
    expect(report.indeterminate).toBe(true);

    // M1: threshold 0 or > curators throws RangeError
    await expect(
      checkQuorum({
        wasmHash,
        descriptorSha256: sha,
        curators: [keys[0]!],
        threshold: 0,
        registryContractId: REGISTRY_ID,
        networkPassphrase: Networks.TESTNET,
        rpcClient: makeMockRpc({}),
      }),
    ).rejects.toThrow(RangeError);
  });

  it('H2, H3, H8: reconciles spending deltas, rejects failed simulation, and requires invoked function coverage', async () => {
    const wasm = buildSwapWasm();
    const wasmHash = bytesToHex(sha256(wasm));
    const curator = Keypair.random().publicKey();

    const validManifest = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: {
        swap: {
          intent: 'Swap tokens',
          auth: ['user'],
          fields: [
            { path: ['amount'], label: 'Amount', format: 'amount', token: { path: ['token_in'] }, role: 'spend' },
            { path: ['user'], label: 'User' },
            { path: ['token_in'], label: 'Token In' },
          ],
        },
      },
    });
    const manifestHash = sha256Utf8Hex(validManifest);

    const instKey = buildContractInstanceLedgerKey(SWAP_CONTRACT);
    const codeKey = buildContractCodeLedgerKey(wasmHash);
    const attKey = buildRegistryAttestationKey(REGISTRY_ID, wasmHash, curator);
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
          xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 10_000_000n })), // declares 1 XLM
        ),
      )
      .setTimeout(30)
      .build()
      .toXDR();

    // H2: Excess debit (10 XLM simulated vs 1 XLM declared) -> intent_mismatch!
    const excessPreview = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: validManifest,
      curators: [curator],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeMockRpc(store, {
        latestLedger: 700_000,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(XLM_SAC, USER),
            before: makeSacBalanceEntry(XLM_SAC, USER, 200_000_000n),
            after: makeSacBalanceEntry(XLM_SAC, USER, 100_000_000n), // -10 XLM!
          },
        ],
      }),
    });
    expect(excessPreview.status).toBe('intent_mismatch');

    // H2: Undeclared asset drain (USDC debited when only XLM declared) -> intent_mismatch!
    const extraAssetPreview = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: validManifest,
      curators: [curator],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeMockRpc(store, {
        latestLedger: 700_000,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [
          {
            type: 'updated',
            key: makeSacBalanceKey(USDC_SAC, USER),
            before: makeSacBalanceEntry(USDC_SAC, USER, 50_000_000n),
            after: makeSacBalanceEntry(USDC_SAC, USER, 40_000_000n),
          },
        ],
      }),
    });
    expect(extraAssetPreview.status).toBe('intent_mismatch');

    // H3: Failed simulation NEVER returns verified!
    const failedSimPreview = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: validManifest,
      curators: [curator],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeMockRpc(store, {
        latestLedger: 700_000,
        error: 'HostError: Trapped',
      }),
    });
    expect(failedSimPreview.status).toBe('unverified');

    // H8: Empty functions: {} manifest cannot return verified for `swap`
    const emptyManifest = JSON.stringify({ version: 1, wasm_hashes: [wasmHash], functions: {} });
    const emptyHash = sha256Utf8Hex(emptyManifest);
    const emptyStore = {
      ...store,
      [attKey.toXdr('base64')]: encodeContractDataEntry(attKey, makeAttestationVal(emptyHash, 100)),
    };
    const emptyFnPreview = await buildPreview({
      xdr: swapTx,
      networkPassphrase: Networks.TESTNET,
      manifest: emptyManifest,
      curators: [curator],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      rpcClient: makeMockRpc(emptyStore),
    });
    expect(emptyFnPreview.status).toBe('unverified');
  });

  it('H4, H5, H6, M3, M4, L2: authMode selection, upgrade via stateChanges, malformed XDR fail-closed, issued XLM, CAP-84 event topic', async () => {
    // H6: Malformed `before` on updated entry MUST NOT flip sign to +stroop
    const acctAfter = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 100,
      data: xdr.LedgerEntryData.account(
        new xdr.AccountEntry({
          accountId: xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(USER)),
          balance: 1n,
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

    const malformedDiff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockRpc({}, {
        latestLedger: 100,
        stateChanges: [{ type: 'updated', key: '', before: 'NOT_VALID_XDR!!!', after: acctAfter }],
      }),
    });
    expect(malformedDiff.ok).toBe(false);
    expect(malformedDiff.malformedEvidence).toBe(true);
    expect(malformedDiff.stateChanges).toHaveLength(0);

    // H5: ContractInstance executable change detected via stateChanges[]
    const execBefore = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 100,
      data: xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.v0(),
          contract: Address.fromString(SWAP_CONTRACT).toScAddress(),
          key: xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: xdr.ContractDataDurability.persistent,
          val: xdr.ScVal.scvContractInstance(
            new xdr.ScContractInstance({
              executable: xdr.ContractExecutable.contractExecutableWasm(new xdr.Hash(new Uint8Array(32).fill(1))),
              storage: null,
            }),
          ),
        }),
      ),
      ext: xdr.LedgerEntryExt.v0(),
    }).toXdr('base64');
    const execAfter = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 101,
      data: xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.v0(),
          contract: Address.fromString(SWAP_CONTRACT).toScAddress(),
          key: xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: xdr.ContractDataDurability.persistent,
          val: xdr.ScVal.scvContractInstance(
            new xdr.ScContractInstance({
              executable: xdr.ContractExecutable.contractExecutableWasm(new xdr.Hash(new Uint8Array(32).fill(2))),
              storage: null,
            }),
          ),
        }),
      ),
      ext: xdr.LedgerEntryExt.v0(),
    }).toXdr('base64');

    const upgradeDiff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockRpc({}, {
        latestLedger: 101,
        stateChanges: [
          {
            type: 'updated',
            key: buildContractInstanceLedgerKey(SWAP_CONTRACT).toXdr('base64'),
            before: execBefore,
            after: execAfter,
          },
        ],
      }),
    });
    expect(upgradeDiff.upgradeDetected).toBe(true);
    expect(upgradeDiff.unexpectedCalls.length).toBeGreaterThan(0);

    // M4: Issued credit asset named "XLM" retains issuer in formattedDelta (never native)
    const issuedXlmAsset = xdr.TrustLineAsset.assetTypeCreditAlphanum4(
      new xdr.AlphaNum4({
        assetCode: new Uint8Array([0x58, 0x4c, 0x4d, 0x00]), // "XLM\0"
        issuer: xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(ISSUER)),
      }),
    );
    const makeTl = (bal: bigint) =>
      new xdr.LedgerEntry({
        lastModifiedLedgerSeq: 100,
        data: xdr.LedgerEntryData.trustline(
          new xdr.TrustLineEntry({
            accountId: xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(USER)),
            asset: issuedXlmAsset,
            balance: bal,
            limit: 1_000_000_000n,
            flags: 1,
            ext: xdr.TrustLineEntryExt.v0(),
          }),
        ),
        ext: xdr.LedgerEntryExt.v0(),
      }).toXdr('base64');

    const tlKey = xdr.LedgerKey.trustline(
      new xdr.LedgerKeyTrustLine({
        accountId: xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(USER)),
        asset: issuedXlmAsset,
      }),
    ).toXdr('base64');

    const tlDiff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockRpc({}, {
        latestLedger: 100,
        results: [{ xdr: VOID_SCVAL_XDR, auth: [] }],
        stateChanges: [{ type: 'updated', key: tlKey, before: makeTl(100n), after: makeTl(99n) }],
      }),
    });
    expect(tlDiff.stateChanges[0]?.formattedDelta).toContain(ISSUER);

    // M3: Arbitrary custom contract storage shaped like Balance(Address) is NOT classified as sac_balance
    const customBalDiff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockRpc({}, {
        latestLedger: 100,
        stateChanges: [
          {
            type: 'updated',
            key: '',
            before: makeSacBalanceEntry(CUSTOM_CONTRACT, USER, 100n),
            after: makeSacBalanceEntry(CUSTOM_CONTRACT, USER, 50n),
          },
        ],
      }),
    });
    expect(customBalDiff.stateChanges).toHaveLength(0);

    // L2: CAP-84 transfer(from, to, asset) combines topic recipient with to_muxed_id to reconstruct W...
    const transferEv = new xdr.DiagnosticEvent({
      inSuccessfulContractCall: true,
      event: new xdr.ContractEvent({
        ext: xdr.ExtensionPoint.v0(),
        contractId: new xdr.ContractId(StrKey.decodeContract(XLM_SAC)),
        type: xdr.ContractEventType.contract,
        body: xdr.ContractEventBody.v0(
          new xdr.ContractEventV0({
            topics: [
              xdr.ScVal.scvSymbol('transfer'),
              Address.fromString(USER).toScVal(),
              Address.fromString(SWAP_CONTRACT).toScVal(),
            ],
            data: xdr.ScVal.scvMap([
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('to_muxed_id'), val: xdr.ScVal.scvU64(88n) }),
              new xdr.ScMapEntry({
                key: xdr.ScVal.scvSymbol('amount'),
                val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 1000n })),
              }),
            ]),
          }),
        ),
      }),
    }).toXdr('base64');

    const evDiff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockRpc({}, { latestLedger: 100, events: [transferEv] }),
    });
    expect(evDiff.events[0]?.muxedRecipient?.recipient).toBe(SWAP_CONTRACT);
    expect(evDiff.events[0]?.muxedRecipient?.strkey).toBe(encodeMuxedContract(SWAP_CONTRACT, 88n));
  });

  it('H7 & M2: CAP-85 preserves raw non-UTF8 tag bytes and ContractCodeLruCache rejects poisoned bytes & defends against mutation', async () => {
    const rawTagBytes = new Uint8Array([0xff, 0x01]);
    const liveHash = 'cc'.repeat(32);
    const instKey = buildContractInstanceLedgerKey(SWAP_CONTRACT);
    const rawTagKey = buildExecutableTagLedgerKey(BEACON_OWNER, rawTagBytes);

    const resolved = await resolveContractExecutable({
      contractId: SWAP_CONTRACT,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockRpc({
        [instKey.toXdr('base64')]: encodeContractDataEntry(
          instKey,
          xdr.ScVal.scvContractInstance(
            new xdr.ScContractInstance({
              executable: xdr.ContractExecutable.contractExecutableExternalRef(
                new xdr.ContractExecutableExternalRef({
                  executableOwner: Address.fromString(BEACON_OWNER).toScAddress(),
                  tag: rawTagBytes,
                }),
              ),
              storage: null,
            }),
          ),
        ),
        [rawTagKey.toXdr('base64')]: encodeContractDataEntry(
          rawTagKey,
          xdr.ScVal.scvBytes(hexToBytes(liveHash)),
        ),
      }),
    });
    expect(resolved.effectiveWasmHash).toBe(liveHash);

    // M2: Bad bytes rejected before caching, and returned bytes are defensively copied
    const goodBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const goodHash = bytesToHex(sha256(goodBytes));
    const cache = new ContractCodeLruCache(4);
    const codeKey = buildContractCodeLedgerKey(goodHash);
    const rpc = makeMockRpc({
      [codeKey.toXdr('base64')]: xdr.LedgerEntryData.contractCode(
        new xdr.ContractCodeEntry({
          ext: xdr.ContractCodeEntryExt.v0(),
          hash: new xdr.Hash(hexToBytes(goodHash)),
          code: goodBytes,
        }),
      ).toXdr('base64'),
    });
    const res1 = await fetchContractCode({ wasmHash: goodHash, networkPassphrase: Networks.TESTNET, rpcClient: rpc, cache });
    res1.wasmBytes[0] = 0xff; // caller mutates returned array
    const res2 = await fetchContractCode({ wasmHash: goodHash, networkPassphrase: Networks.TESTNET, rpcClient: rpc, cache });
    expect(res2.wasmBytes[0]).toBe(0x00); // cache unaffected!
  });

  it('M5: wasm-inspect rejects duplicate contractspecv0, function named memory/_, and trailing export section bytes', () => {
    const fnSpec = xdr.ScSpecEntry.scSpecEntryFunctionV0(
      new xdr.ScSpecFunctionV0({ doc: '', name: 'swap', inputs: [], outputs: [] }),
    ).toXdr();
    const specSec = encodeSection(0, [...encodeString('contractspecv0'), ...Array.from(fnSpec)]);

    // Two contractspecv0 sections -> SPEC_MALFORMED
    const dupSpecWasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ...encodeSection(1, [1, 0x60, 0, 1, WASM_VALTYPE_I64]),
      ...encodeSection(3, [1, 0]),
      ...encodeSection(7, [1, ...encodeString('swap'), 0x00, 0]),
      ...specSec,
      ...specSec,
    ]);
    expect(inspectWasm(dupSpecWasm).issues.some((i) => i.code === 'SPEC_MALFORMED')).toBe(true);

    // Function export named `memory` (kind 0x00) -> WASM_GHOST_EXPORT (NOT allowlisted!)
    const funcMemoryWasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ...encodeSection(1, [1, 0x60, 0, 1, WASM_VALTYPE_I64]),
      ...encodeSection(3, [2, 0, 0]),
      ...encodeSection(7, [2, ...encodeString('swap'), 0x00, 0, ...encodeString('memory'), 0x00, 1]),
      ...specSec,
    ]);
    expect(inspectWasm(funcMemoryWasm).issues.some((i) => i.code === 'WASM_GHOST_EXPORT' && i.functionName === 'memory')).toBe(true);

    // Trailing garbage in Export section -> WASM_PARSE_ERROR
    const trailingExportWasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ...encodeSection(1, [1, 0x60, 0, 1, WASM_VALTYPE_I64]),
      ...encodeSection(3, [1, 0]),
      ...encodeSection(7, [1, ...encodeString('swap'), 0x00, 0, 0xde, 0xad]),
      ...specSec,
    ]);
    expect(inspectWasm(trailingExportWasm).issues.some((i) => i.code === 'WASM_PARSE_ERROR')).toBe(true);
  });

  it('M6: built @pane/core bundle loads and validates cleanly under strict CSP (codeGeneration: strings=false, wasm=false)', () => {
    const bundlePath = resolve(import.meta.dirname, '../dist/index.cjs');
    const code = readFileSync(bundlePath, 'utf8');
    const localRequire = createRequire(import.meta.url);
    const mod = { exports: {} as Record<string, unknown> };
    const sandbox = {
      module: mod,
      exports: mod.exports,
      require: (id: string) => {
        if (id === '@stellar/stellar-sdk') return { Networks };
        if (id.startsWith('@noble/hashes/')) return localRequire(id);
        throw new Error(`Unexpected require in strict CSP VM: ${id}`);
      },
      TextEncoder,
      TextDecoder,
      Uint8Array,
      DataView,
      atob,
      btoa,
      console,
      setTimeout,
      clearTimeout,
    };
    const ctx = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    });
    vm.runInContext(code, ctx);
    expect(typeof mod.exports.validateDescriptor).toBe('function');
    const validate = mod.exports.validateDescriptor as (raw: string) => { valid: boolean };
    const res = validate(
      JSON.stringify({
        version: 1,
        wasm_hashes: ['aa'.repeat(32)],
        functions: { swap: { intent: 'Swap tokens' } },
      }),
    );
    expect(res.valid).toBe(true);
  });

  it('M7, L1, L3: legacy attestation 1-veto across all trusted curators, safe integer CAP-84 guard, and L3 permanent revocation ledger', async () => {
    // M7: Curator 1 matches, Curator 2 revokes -> MUST return REVOKED_DESCRIPTOR
    const c1 = Keypair.random().publicKey();
    const c2 = Keypair.random().publicKey();
    const wasmHash = '11'.repeat(32);
    const sha = '22'.repeat(32);
    const provider: AttestationProvider = {
      async getAttestation(_w, curator) {
        if (curator === c1) {
          return { curator: c1, wasmHash, descriptorSha256: sha, uri: 'https://a', ledger: 10, revoked: false };
        }
        return null;
      },
      async isHashRevoked(curator) {
        return curator === c2;
      },
    };
    const res = await verifyAttestation({
      wasmHash,
      descriptorSha256: sha,
      provider,
      curators: [c1, c2],
      trustedCurators: [c1, c2],
      skipCache: true,
    });
    expect(res.state).toBe('REVOKED_DESCRIPTOR');

    // L1: Unsafe JS number rejected by encodeMuxedContract
    expect(() => encodeMuxedContract(SWAP_CONTRACT, 9007199254740993)).toThrow(RangeError);

    // L3: Permanent RevokedHash on a replaced attestation does NOT report the replacement's ledger as revokingLedger
    const attKey = buildRegistryAttestationKey(REGISTRY_ID, wasmHash, c1);
    const revKey = buildRegistryRevokedHashKey(REGISTRY_ID, c1, sha);
    const report = await checkQuorum({
      wasmHash,
      descriptorSha256: sha,
      curators: [c1],
      threshold: 1,
      registryContractId: REGISTRY_ID,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockRpc({
        [attKey.toXdr('base64')]: encodeContractDataEntry(attKey, makeAttestationVal('99'.repeat(32), 999, false)),
        [revKey.toXdr('base64')]: encodeContractDataEntry(revKey, xdr.ScVal.scvBool(true)),
      }),
    });
    expect(report.status).toBe('revoked');
    expect(report.revokingLedger).toBeUndefined();
  });

  it('H4: simulateDiff selects enforce mode for transactions with existing auth entries and handles SEP-43 preimages offline', async () => {
    const authEntry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(XLM_SAC).toScAddress(),
            functionName: 'transfer',
            args: [],
          }),
        ),
        subInvocations: [],
      }),
    });

    const txWithAuth = new TransactionBuilder(new Account(USER, '1'), {
      fee: '100',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.invokeHostFunction({
          func: xdr.HostFunction.hostFunctionTypeInvokeContract(
            new xdr.InvokeContractArgs({
              contractAddress: Address.fromString(XLM_SAC).toScAddress(),
              functionName: 'transfer',
              args: [],
            }),
          ),
          auth: [authEntry],
        }),
      )
      .setTimeout(30)
      .build();

    const rpc = makeMockRpc({});
    await simulateDiff({
      xdr: txWithAuth.toXDR(),
      networkPassphrase: Networks.TESTNET,
      rpcClient: rpc,
    });
    expect(rpc.simulateTransaction).toHaveBeenCalledWith(txWithAuth.toXDR(), { authMode: 'enforce' });

    // Standalone SEP-43 preimage handled offline without calling simulateTransaction
    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
      new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
        networkId: new xdr.Hash(hexToBytes(sha256Utf8Hex(Networks.TESTNET))),
        address: Address.fromString(USER).toScAddress(),
        nonce: 1n,
        signatureExpirationLedger: 2_000_000,
        invocation: authEntry.rootInvocation,
      }),
    ).toXdr('base64');

    const rpc2 = makeMockRpc({});
    const preDiff = await simulateDiff({
      xdr: preimage,
      networkPassphrase: Networks.TESTNET,
      rpcClient: rpc2,
      currentLedger: 1_000_000,
    });
    expect(preDiff.offlinePreimage).toBe(true);
    expect(preDiff.ok).toBe(false);
    expect(preDiff.warnings.some((w) => w.code === 'DISTANT_EXPIRY')).toBe(true);
    expect(rpc2.simulateTransaction).not.toHaveBeenCalled();
  });
});
