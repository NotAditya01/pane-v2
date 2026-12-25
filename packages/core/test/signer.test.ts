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
  PaneBlockedError,
  WASM_VALTYPE_I64,
  buildContractCodeLedgerKey,
  buildContractInstanceLedgerKey,
  buildRegistryAttestationKey,
  bytesToHex,
  createGuardedSigner,
  hexToBytes,
  sha256Utf8Hex,
  utf8ToBytes,
} from '../src/index.js';
import type { RawLedgerEntryResult, SorobanRpcClient } from '../src/index.js';

const SWAP_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0x55));
const REGISTRY_ID = StrKey.encodeContract(new Uint8Array(32).fill(0x66));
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

function makeChainFixture(
  wasmBytes: Uint8Array,
  manifestJson: string,
  options?: { revoked?: boolean; liveWasmHashOverride?: string; omitAttestation?: boolean },
) {
  const wasmHash = bytesToHex(sha256(wasmBytes));
  const liveWasmHash = options?.liveWasmHashOverride ?? wasmHash;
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
            new xdr.Hash(hexToBytes(liveWasmHash)),
          ),
          storage: null,
        }),
      ),
    }),
  ).toXdr('base64');

  const codeKey = buildContractCodeLedgerKey(liveWasmHash);
  const codeXdr = xdr.LedgerEntryData.contractCode(
    new xdr.ContractCodeEntry({
      ext: xdr.ContractCodeEntryExt.v0(),
      hash: new xdr.Hash(hexToBytes(liveWasmHash)),
      code: wasmBytes,
    }),
  ).toXdr('base64');

  const store: Record<string, string> = {
    [instKey.toXdr('base64')]: instXdr,
    [codeKey.toXdr('base64')]: codeXdr,
  };

  if (!options?.omitAttestation) {
    const attKey = buildRegistryAttestationKey(REGISTRY_ID, liveWasmHash, CURATOR);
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
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('revoked'),
            val: xdr.ScVal.scvBool(Boolean(options?.revoked)),
          }),
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('uri'),
            val: xdr.ScVal.scvString('https://pane.dev/swap.json'),
          }),
        ]),
      }),
    ).toXdr('base64');
    store[attKey.toXdr('base64')] = attXdr;
  }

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
      latestLedger: 700_000,
      results: [
        {
          xdr: xdr.ScVal.scvVoid().toXdr('base64'),
          auth: simAuthEntries.map((a) => a.toXdr('base64')),
        },
      ],
      stateChanges: [],
      events: [],
    })),
  };
}

describe('createGuardedSigner & PaneBlockedError', () => {
  it('passes through verified transactions with exact xdr & opts and returns exact result', async () => {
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
    const { store } = makeChainFixture(wasm, manifestJson);
    const rpcClient = makeRpc(store);

    const expectedResult = { signedTxXdr: 'AAAA_SIGNED', signerAddress: USER };
    const signFn = vi.fn(async (_xdr: string, _opts?: { networkPassphrase: string; address: string }) => expectedResult);
    const onPreview = vi.fn(async (preview) => {
      expect(preview.status).toBe('verified');
      return true;
    });

    const guardedSign = createGuardedSigner(signFn, {
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      rpcClient,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      onPreview,
    });

    const txXdr = buildSwapTxXdr();
    const walletOpts = { networkPassphrase: Networks.TESTNET, address: USER };
    const result = await guardedSign(txXdr, walletOpts);

    expect(result).toBe(expectedResult);
    expect(onPreview).toHaveBeenCalledTimes(1);
    expect(signFn).toHaveBeenCalledTimes(1);
    expect(signFn).toHaveBeenCalledWith(txXdr, walletOpts);
  });

  it('cancels cleanly when onPreview returns false without calling signFn', async () => {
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
    const { store } = makeChainFixture(wasm, manifestJson);
    const rpcClient = makeRpc(store);

    const signFn = vi.fn(async () => 'SHOULD_NOT_SIGN');
    const guardedSign = createGuardedSigner(signFn, {
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      rpcClient,
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      onPreview: () => false,
    });

    let caught: unknown;
    try {
      await guardedSign(buildSwapTxXdr());
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PaneBlockedError);
    const blocked = caught as PaneBlockedError;
    expect(blocked.code).toBe('PANE_BLOCKED');
    expect(blocked.reason).toBe('cancelled');
    expect(blocked.preview.status).toBe('verified');
    expect(blocked.message).toContain('cancelled');
    expect(signFn).not.toHaveBeenCalled();
  });

  it('hard-blocks on intent_mismatch throwing PaneBlockedError without calling signFn', async () => {
    const wasm = buildValidSwapWasm();
    const wasmHash = bytesToHex(sha256(wasm));
    const manifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: { swap: { intent: 'Swap tokens' } },
    });
    const { store } = makeChainFixture(wasm, manifestJson);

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

    const signFn = vi.fn(async () => 'SHOULD_NOT_SIGN');
    const onPreview = vi.fn(() => true);

    const guardedSign = createGuardedSigner(signFn, {
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      rpcClient: makeRpc(store, [hiddenApprove]),
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      onPreview,
    });

    let caught: unknown;
    try {
      await guardedSign(buildSwapTxXdr());
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PaneBlockedError);
    const blocked = caught as PaneBlockedError;
    expect(blocked.code).toBe('PANE_BLOCKED');
    expect(blocked.preview.status).toBe('intent_mismatch');
    expect(blocked.message).toContain('intent_mismatch');
    expect(blocked.message).toMatch(/\[[A-Z0-9_]+\]/);
    expect(blocked.reason.length).toBeGreaterThan(0);
    expect(signFn).not.toHaveBeenCalled();
    expect(onPreview).not.toHaveBeenCalled();
  });

  it('hard-blocks on revoked throwing PaneBlockedError without calling signFn', async () => {
    const wasm = buildValidSwapWasm();
    const wasmHash = bytesToHex(sha256(wasm));
    const manifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: { swap: { intent: 'Swap tokens' } },
    });
    const { store } = makeChainFixture(wasm, manifestJson, { revoked: true });

    const signFn = vi.fn(async () => 'SHOULD_NOT_SIGN');
    const guardedSign = createGuardedSigner(signFn, {
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      rpcClient: makeRpc(store),
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
    });

    let caught: unknown;
    try {
      await guardedSign(buildSwapTxXdr());
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PaneBlockedError);
    const blocked = caught as PaneBlockedError;
    expect(blocked.code).toBe('PANE_BLOCKED');
    expect(blocked.preview.status).toBe('revoked');
    expect(blocked.message).toContain('revoked');
    expect(blocked.message).toContain('REVOKED_DESCRIPTOR');
    expect(signFn).not.toHaveBeenCalled();
  });

  it('supports custom blockOn: ["stale", "unverified"]', async () => {
    const wasm = buildValidSwapWasm();
    const wasmHash = bytesToHex(sha256(wasm));
    const manifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: [wasmHash],
      functions: { swap: { intent: 'Swap tokens' } },
    });

    // 1. Unverified (no on-chain attestation)
    const unverifiedFixture = makeChainFixture(wasm, manifestJson, { omitAttestation: true });
    const signFnUnverified = vi.fn(async () => 'SIGNED');
    const guardedUnverified = createGuardedSigner(signFnUnverified, {
      networkPassphrase: Networks.TESTNET,
      manifest: manifestJson,
      rpcClient: makeRpc(unverifiedFixture.store),
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      blockOn: ['stale', 'unverified'],
    });

    await expect(guardedUnverified(buildSwapTxXdr())).rejects.toMatchObject({
      code: 'PANE_BLOCKED',
      preview: { status: 'unverified' },
    });
    expect(signFnUnverified).not.toHaveBeenCalled();

    // 2. Stale (manifest wasm_hashes does not match live on-chain wasm hash)
    const staleManifestJson = JSON.stringify({
      version: 1,
      wasm_hashes: ['ab'.repeat(32)],
      functions: { swap: { intent: 'Swap tokens' } },
    });
    const staleFixture = makeChainFixture(wasm, staleManifestJson);
    const signFnStale = vi.fn(async () => 'SIGNED');
    const guardedStale = createGuardedSigner(signFnStale, {
      networkPassphrase: Networks.TESTNET,
      manifest: staleManifestJson,
      rpcClient: makeRpc(staleFixture.store),
      curators: [CURATOR],
      quorum: 1,
      registryContractId: REGISTRY_ID,
      blockOn: ['stale', 'unverified'],
    });

    await expect(guardedStale(buildSwapTxXdr())).rejects.toMatchObject({
      code: 'PANE_BLOCKED',
      preview: { status: 'stale' },
    });
    expect(signFnStale).not.toHaveBeenCalled();
  });
});
