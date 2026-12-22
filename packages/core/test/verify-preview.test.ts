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
  formatIntent,
  hexToBytes,
  sha256Utf8Hex,
  utf8ToBytes,
  verifyManifest,
} from '../src/index.js';
import type { RawLedgerEntryResult, SorobanRpcClient } from '../src/index.js';

const SWAP_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0x77));
const REGISTRY_ID = StrKey.encodeContract(new Uint8Array(32).fill(0x88));
const CURATOR = Keypair.random().publicKey();
const USER = Keypair.random().publicKey();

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

function buildValidSwapWasm(): Uint8Array {
  const fnSpec = xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: '',
      name: 'swap',
      inputs: [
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
  out.push(...encodeSection(1, [1, 0x60, 1, WASM_VALTYPE_I64, 1, WASM_VALTYPE_I64]));
  out.push(...encodeSection(3, [1, 0]));
  out.push(...encodeSection(7, [1, ...encodeString('swap'), 0x00, 0]));
  out.push(...encodeSection(0, [...encodeString('contractspecv0'), ...Array.from(fnSpec)]));
  return new Uint8Array(out);
}

function buildSwapTxXdr(): string {
  const contract = new Contract(SWAP_CONTRACT);
  const tx = new TransactionBuilder(new Account(USER, '1'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      contract.call(
        'swap',
        xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 50_000_000n })),
      ),
    )
    .setTimeout(30)
    .build();
  return tx.toXDR();
}

function makeChainFixture(wasmBytes: Uint8Array, manifestJson: string, revoked = false) {
  const wasmHash = bytesToHex(sha256(wasmBytes));
  const manifestHash = sha256Utf8Hex(manifestJson);

  const instKey = buildContractInstanceLedgerKey(SWAP_CONTRACT);
  const instXdr = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: Address.fromString(SWAP_CONTRACT).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(
            new xdr.Hash(hexToBytes(wasmHash)),
          ),
          storage: null,
        }),
      ),
    }),
  ).toXdr('base64');

  const codeKey = buildContractCodeLedgerKey(wasmHash);
  const codeXdr = xdr.LedgerEntryData.contractCode(
    new xdr.ContractCodeEntry({
      ext: xdr.ContractCodeEntryExt.v0(),
      hash: new xdr.Hash(hexToBytes(wasmHash)),
      code: wasmBytes,
    }),
  ).toXdr('base64');

  const attKey = buildRegistryAttestationKey(REGISTRY_ID, wasmHash, CURATOR);
  const attXdr = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: Address.fromString(REGISTRY_ID).toScAddress(),
      key: attKey.type === 'contractData' ? attKey.contractData.key : xdr.ScVal.scvVoid(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol('descriptor_sha256'),
          val: xdr.ScVal.scvBytes(hexToBytes(manifestHash)),
        }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('ledger'), val: xdr.ScVal.scvU32(555) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('revoked'), val: xdr.ScVal.scvBool(revoked) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('uri'), val: xdr.ScVal.scvString('https://pane.dev/swap.json') }),
      ]),
    }),
  ).toXdr('base64');

  const store: Record<string, string> = {
    [instKey.toXdr('base64')]: instXdr,
    [codeKey.toXdr('base64')]: codeXdr,
    [attKey.toXdr('base64')]: attXdr,
  };

  return { wasmHash, manifestHash, store };
}

function makeRpc(
  store: Record<string, string>,
  simAuthEntries: xdr.SorobanAuthorizationEntry[] = [],
): SorobanRpcClient {
  return {
    rpcUrl: 'https://mock-rpc.local',
    getLedgerEntries: vi.fn(async (keys: xdr.LedgerKey[]) => {
      const entries: RawLedgerEntryResult[] = [];
      const byKey = new Map<string, RawLedgerEntryResult>();
      for (const k of keys) {
        const b64 = k.toXdr('base64');
        const xdrVal = store[b64];
        if (xdrVal) {
          const item: RawLedgerEntryResult = { key: b64, xdr: xdrVal };
          entries.push(item);
          byKey.set(b64, item);
        }
      }
      return { latestLedger: 700_000, entries, byKey };
    }),
    simulateTransaction: vi.fn(async () => ({
      latestLedger: 700_001,
      results: [{ auth: simAuthEntries.map((a) => a.toXdr('base64')) }],
      stateChanges: [],
      events: [],
    })),
  };
}

describe('verifyManifest, buildPreview, and offline formatIntent', () => {
  it('returns verified for a valid manifest + matching Wasm + active curator quorum', async () => {
    const wasm = buildValidSwapWasm();
    const wasmHash = bytesToHex(sha256(wasm));
    const manifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: {
        swap: {
          intent: 'Swap tokens',
          fields: [{ path: ['amount'], label: 'Amount' }],
        },
      },
    });
    const { store, manifestHash } = makeChainFixture(wasm, manifestJson, false);
    const rpcClient = makeRpc(store);

    const res = await verifyManifest({
      manifest: manifestJson,
      contractId: SWAP_CONTRACT,
      networkPassphrase: Networks.TESTNET,
      rpcClient,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
    });

    expect(res.status).toBe('verified');
    expect(res.manifestHash).toBe(manifestHash);
    expect(res.effectiveWasmHash).toBe(wasmHash);
    expect(res.wasmInspection?.ok).toBe(true);
    expect(res.quorumReport?.status).toBe('verified');
  });

  it('returns revoked in buildPreview when curator revokes the attestation', async () => {
    const wasm = buildValidSwapWasm();
    const wasmHash = bytesToHex(sha256(wasm));
    const manifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: { swap: { intent: 'Swap tokens' } },
    });
    const { store } = makeChainFixture(wasm, manifestJson, true);
    const rpcClient = makeRpc(store);

    const preview = await buildPreview({
      xdr: buildSwapTxXdr(),
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      rpcClient,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
    });

    expect(preview.status).toBe('revoked');
    expect(preview.quorumReport?.status).toBe('revoked');
  });

  it('returns intent_mismatch in buildPreview when simulation reveals hidden approve auth', async () => {
    const wasm = buildValidSwapWasm();
    const wasmHash = bytesToHex(sha256(wasm));
    const manifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: { swap: { intent: 'Swap tokens' } },
    });
    const { store } = makeChainFixture(wasm, manifestJson, false);

    const hiddenApprove = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(SWAP_CONTRACT).toScAddress(),
            functionName: 'swap',
            args: [],
          }),
        ),
        subInvocations: [
          new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString(SWAP_CONTRACT).toScAddress(),
                functionName: 'approve',
                args: [],
              }),
            ),
            subInvocations: [],
          }),
        ],
      }),
    });

    const preview = await buildPreview({
      xdr: buildSwapTxXdr(),
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      rpcClient: makeRpc(store, [hiddenApprove]),
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
    });

    expect(preview.status).toBe('intent_mismatch');
    expect(preview.warnings.some((w) => w.code === 'INTENT_MISMATCH')).toBe(true);
  });

  it('formats intent offline via formatIntent() with zero network calls', () => {
    const summary = formatIntent(
      {
        version: 1,
        wasm_hashes: ['aa'.repeat(32)],
        functions: {
          swap: {
            intent: 'Swap tokens on Soroswap',
            fields: [{ path: ['amount'], label: 'Amount' }],
          },
        },
      },
      {
        ok: true,
        latestLedger: 123,
        stateChanges: [
          {
            account: USER,
            asset: 'XLM',
            before: 100_000_000n,
            after: 50_000_000n,
            delta: -50_000_000n,
            formattedDelta: '-5 XLM',
            source: 'account',
          },
        ],
        rawStateChangeCount: 1,
        authTree: [],
        events: [],
        unexpectedCalls: [],
        warnings: [],
      },
      { contractId: SWAP_CONTRACT, functionName: 'swap' },
    );

    expect(summary.headline).toBe('Swap tokens on Soroswap');
    expect(summary.balanceDeltas).toEqual([`${USER}: -5 XLM`]);
  });
});
