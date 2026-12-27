import {
  Account,
  Address,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { describe as suite, expect, it, vi } from 'vitest';
import {
  AttestationCache,
  DEFAULT_ATTESTATION_CACHE_MAX_ENTRIES,
  buildPreview,
  checkDistantExpiryFlag,
  computeSacContractId,
  decodeXdr,
  dedupeRiskFlags,
  describe,
  extractValueAtPath,
  formatAmount,
  getReflectorUsdEstimate,
  isDistantExpiryLedger,
  legacyAuthCredentialsFlag,
  parseSep48Entries,
  resolveSpecPath,
  hexToBytes,
  sha256Utf8Hex,
  validateDescriptor,
} from '../src/index.js';
import type {
  AttestationProvider,
  AttestationVerificationResult,
  OnChainAttestation,
  Sep48Spec,
  SorobanRpcClient,
} from '../src/index.js';

const USER = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const CURATOR_TRUSTED = Keypair.random().publicKey();
const CURATOR_UNTRUSTED = Keypair.random().publicKey();
const CONTRACT_A = StrKey.encodeContract(new Uint8Array(32).fill(0x11));
const CONTRACT_B = StrKey.encodeContract(new Uint8Array(32).fill(0x22));
const TOKEN_FAKE = StrKey.encodeContract(new Uint8Array(32).fill(0x33));
const WASM_A = 'a'.repeat(64);
const WASM_B = 'b'.repeat(64);
const XLM_SAC = computeSacContractId({ code: 'XLM', isNative: true }, Networks.TESTNET);

function buildInvokeTxXdr(
  calls: Array<{
    contractId: string;
    fnName: string;
    args?: xdr.ScVal[];
    auth?: xdr.SorobanAuthorizationEntry[];
  }>,
  extraOps?: xdr.Operation[],
): string {
  const account = new Account(USER, '100');
  const builder = new TransactionBuilder(account, {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  });
  for (const op of extraOps ?? []) {
    builder.addOperation(op);
  }
  for (const call of calls) {
    const invokeOp = Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeInvokeContract(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(call.contractId).toScAddress(),
          functionName: call.fnName,
          args: call.args ?? [],
        }),
      ),
      auth: call.auth ?? [],
    });
    builder.addOperation(invokeOp);
  }
  return builder.setTimeout(30).build().toXDR();
}

function makeContractAuthEntry(params: {
  authorizer: string;
  contractId: string;
  fnName: string;
  args: xdr.ScVal[];
  subInvocations?: xdr.SorobanAuthorizedInvocation[];
}): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(params.authorizer).toScAddress(),
        nonce: 1n,
        signatureExpirationLedger: 500,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(params.contractId).toScAddress(),
          functionName: params.fnName,
          args: params.args,
        }),
      ),
      subInvocations: params.subInvocations ?? [],
    }),
  });
}

function makeDummyTrustResult(
  state: AttestationVerificationResult['state'],
  sha = 'f'.repeat(64),
): AttestationVerificationResult {
  return {
    state,
    forceRawFallback: state === 'REVOKED_DESCRIPTOR' || state === 'DESCRIPTOR_HASH_MISMATCH',
    expectedSha256: sha,
    fromCache: false,
  };
}

suite('Surviving v1/v2 Core Bug Regressions', () => {
  suite('B-001: Record-keyed descriptors enforce wasm_hashes ownership & Object.hasOwn', () => {
    const specA: Sep48Spec = {
      functions: [{ name: 'ping', inputs: [{ name: 'who', type: { kind: 'address' } }] }],
    };

    it('rejects record-keyed descriptor whose wasm_hashes does not contain the target wasmHash', async () => {
      const mismatchedDescriptor = JSON.stringify({
        version: 1,
        wasm_hashes: [WASM_B],
        functions: {
          ping: {
            intent: 'Ping contract',
            fields: [{ path: ['who'], label: 'Caller' }],
          },
        },
      });

      const txXdr = buildInvokeTxXdr([
        { contractId: CONTRACT_A, fnName: 'ping', args: [Address.fromString(USER).toScVal()] },
      ]);

      const result = await describe(txXdr, {
        contractWasmHashes: { [CONTRACT_A]: WASM_A },
        descriptors: { [WASM_A]: mismatchedDescriptor },
        sep48Specs: { [WASM_A]: specA },
      });

      expect(result.invocations[0]?.mode).toBe('raw_fallback');
      expect(result.invocations[0]?.fallbackReason).toContain('No descriptor available');
    });

    it('ignores inherited prototype keys on record-keyed descriptors and accepts matching wasm_hashes', async () => {
      const txXdr = buildInvokeTxXdr([
        { contractId: CONTRACT_A, fnName: 'ping', args: [Address.fromString(USER).toScVal()] },
      ]);

      // Prototype key lookup must fail safely without treating Object.prototype.toString as a descriptor
      const protoRes = await describe(txXdr, {
        contractWasmHashes: { [CONTRACT_A]: 'toString' },
        descriptors: {},
        sep48Specs: { toString: specA },
      });
      expect(protoRes.invocations[0]?.mode).toBe('raw_fallback');

      // Matching wasm_hashes succeeds even when wasmHash differs in hex casing
      const validDescriptor = JSON.stringify({
        version: 1,
        wasm_hashes: [WASM_A],
        functions: {
          ping: {
            intent: 'Ping contract',
            fields: [{ path: ['who'], label: 'Caller' }],
          },
        },
      });
      const okRes = await describe(txXdr, {
        contractWasmHashes: { [CONTRACT_A]: WASM_A.toUpperCase() },
        descriptors: { [WASM_A]: validDescriptor },
        sep48Specs: { [WASM_A.toUpperCase()]: specA },
      });
      expect(okRes.invocations[0]?.mode).toBe('described');
    });
  });

  suite('B-004: Unverified contract token symbols are never priced via Reflector', () => {
    const swapSpec: Sep48Spec = {
      functions: [
        {
          name: 'deposit',
          inputs: [
            { name: 'token', type: { kind: 'address' } },
            { name: 'amount', type: { kind: 'i128' } },
          ],
        },
      ],
    };

    const swapDesc = JSON.stringify({
      version: 1,
      wasm_hashes: [WASM_A],
      functions: {
        deposit: {
          intent: 'Deposit tokens',
          fields: [
            {
              path: ['amount'],
              label: 'Amount',
              format: 'amount',
              token: { path: ['token'] },
            },
          ],
        },
      },
    });

    it('skips Reflector pricing for unverified live contract token spoofing USDC', async () => {
      const fetchPrice = vi.fn(async () => ({
        price: 100_000_000_000_000n,
        decimals: 14,
        timestamp: 1_700_000_000,
      }));

      const txXdr = buildInvokeTxXdr([
        {
          contractId: CONTRACT_A,
          fnName: 'deposit',
          args: [
            Address.fromString(TOKEN_FAKE).toScVal(),
            xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 100_0000000n })),
          ],
        },
      ]);

      const result = await describe(txXdr, {
        contractWasmHashes: { [CONTRACT_A]: WASM_A },
        descriptors: [swapDesc],
        sep48Specs: { [WASM_A]: swapSpec },
        fetchLiveTokenMetadata: async () => ({
          symbol: 'USDC',
          decimals: 7,
          source: 'contract',
        }),
        reflector: {
          enabled: true,
          fetchPrice,
          nowSeconds: 1_700_000_010,
        },
      });

      expect(result.invocations[0]?.mode).toBe('described');
      expect(result.invocations[0]?.fields[0]?.unverifiedMetadata).toBe(true);
      expect(result.invocations[0]?.fields[0]?.usdEstimate).toBeUndefined();
      expect(fetchPrice).not.toHaveBeenCalled();
    });

    it('still prices verified curated tokens via Reflector', async () => {
      const fetchPrice = vi.fn(async () => ({
        price: 100_000_000_000_000n,
        decimals: 14,
        timestamp: 1_700_000_000,
      }));

      const txXdr = buildInvokeTxXdr([
        {
          contractId: CONTRACT_A,
          fnName: 'deposit',
          args: [
            Address.fromString(TOKEN_FAKE).toScVal(),
            xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 100_0000000n })),
          ],
        },
      ]);

      const result = await describe(txXdr, {
        contractWasmHashes: { [CONTRACT_A]: WASM_A },
        descriptors: [swapDesc],
        sep48Specs: { [WASM_A]: swapSpec },
        curatedTokens: { [TOKEN_FAKE]: { symbol: 'USDC', decimals: 7 } },
        reflector: {
          enabled: true,
          fetchPrice,
          nowSeconds: 1_700_000_010,
        },
      });

      expect(fetchPrice).toHaveBeenCalledWith('USDC');
      expect(result.invocations[0]?.fields[0]?.usdEstimate?.usdEstimate).toBe('100.00');
    });
  });

  suite('B-005: primaryTrust reflects worst trust state across operations, auth nodes, and preimages', () => {
    const spec: Sep48Spec = {
      functions: [{ name: 'act', inputs: [{ name: 'who', type: { kind: 'address' } }] }],
    };
    const descA = JSON.stringify({
      version: 1,
      wasm_hashes: [WASM_A],
      functions: {
        act: {
          intent: 'Act on A',
          auth: ['who'],
          fields: [{ path: ['who'], label: 'Caller' }],
        },
      },
    });
    const descB = JSON.stringify({
      version: 1,
      wasm_hashes: [WASM_B],
      functions: {
        act: {
          intent: 'Act on B',
          auth: ['who'],
          fields: [{ path: ['who'], label: 'Caller' }],
        },
      },
    });
    const shaA = sha256Utf8Hex(descA);
    const shaB = sha256Utf8Hex(descB);

    function makeProvider(map: Record<string, OnChainAttestation | null>): AttestationProvider {
      return {
        async getAttestation(wasmHash, curator) {
          return map[`${wasmHash}:${curator}`] ?? null;
        },
        async isHashRevoked() {
          return false;
        },
      };
    }

    it('does not let op 0 TRUSTED_ATTESTATION mask op 1 REVOKED_DESCRIPTOR', async () => {
      const txXdr = buildInvokeTxXdr([
        { contractId: CONTRACT_A, fnName: 'act', args: [Address.fromString(USER).toScVal()] },
        { contractId: CONTRACT_B, fnName: 'act', args: [Address.fromString(USER).toScVal()] },
      ]);

      const provider = makeProvider({
        [`${WASM_A}:${CURATOR_TRUSTED}`]: {
          curator: CURATOR_TRUSTED,
          wasmHash: WASM_A,
          descriptorSha256: shaA,
          uri: 'https://pane.dev/a.json',
          ledger: 10,
          revoked: false,
        },
        [`${WASM_B}:${CURATOR_TRUSTED}`]: {
          curator: CURATOR_TRUSTED,
          wasmHash: WASM_B,
          descriptorSha256: shaB,
          uri: 'https://pane.dev/b.json',
          ledger: 11,
          revoked: true,
        },
      });

      const result = await describe(txXdr, {
        contractWasmHashes: { [CONTRACT_A]: WASM_A, [CONTRACT_B]: WASM_B },
        descriptors: [descA, descB],
        sep48Specs: { [WASM_A]: spec, [WASM_B]: spec },
        attestation: {
          provider,
          curators: [CURATOR_TRUSTED],
          trustedCurators: [CURATOR_TRUSTED],
          skipCache: true,
        },
      });

      expect(result.trust?.state).toBe('REVOKED_DESCRIPTOR');
    });

    it('propagates worse trust from nested auth nodes over host TRUSTED_ATTESTATION', async () => {
      const authEntry = makeContractAuthEntry({
        authorizer: USER,
        contractId: CONTRACT_B,
        fnName: 'act',
        args: [Address.fromString(USER).toScVal()],
      });

      const txXdr = buildInvokeTxXdr([
        {
          contractId: CONTRACT_A,
          fnName: 'act',
          args: [Address.fromString(USER).toScVal()],
          auth: [authEntry],
        },
      ]);

      const provider = makeProvider({
        [`${WASM_A}:${CURATOR_TRUSTED}`]: {
          curator: CURATOR_TRUSTED,
          wasmHash: WASM_A,
          descriptorSha256: shaA,
          uri: 'https://pane.dev/a.json',
          ledger: 10,
          revoked: false,
        },
        [`${WASM_B}:${CURATOR_TRUSTED}`]: {
          curator: CURATOR_TRUSTED,
          wasmHash: WASM_B,
          descriptorSha256: '0'.repeat(64),
          uri: 'https://pane.dev/b.json',
          ledger: 12,
          revoked: false,
        },
      });

      const result = await describe(txXdr, {
        contractWasmHashes: { [CONTRACT_A]: WASM_A, [CONTRACT_B]: WASM_B },
        descriptors: [descA, descB],
        sep48Specs: { [WASM_A]: spec, [WASM_B]: spec },
        attestation: {
          provider,
          curators: [CURATOR_TRUSTED],
          trustedCurators: [CURATOR_TRUSTED],
          skipCache: true,
        },
      });

      expect(result.trust?.state).toBe('DESCRIPTOR_HASH_MISMATCH');
    });

    it('populates trust on HASH_ID_PREIMAGE_SOROBAN_AUTH path', async () => {
      const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
        new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
          networkId: hexToBytes(sha256Utf8Hex(Networks.TESTNET)),
          nonce: 7n,
          signatureExpirationLedger: 500,
          address: Address.fromString(USER).toScAddress(),
          invocation: new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString(CONTRACT_A).toScAddress(),
                functionName: 'act',
                args: [Address.fromString(USER).toScVal()],
              }),
            ),
            subInvocations: [],
          }),
        }),
      );

      const provider = makeProvider({
        [`${WASM_A}:${CURATOR_UNTRUSTED}`]: {
          curator: CURATOR_UNTRUSTED,
          wasmHash: WASM_A,
          descriptorSha256: shaA,
          uri: 'https://pane.dev/a.json',
          ledger: 10,
          revoked: false,
        },
      });

      const result = await describe(preimage.toXdr('base64'), {
        contractWasmHashes: { [CONTRACT_A]: WASM_A },
        descriptors: [descA],
        sep48Specs: { [WASM_A]: spec },
        attestation: {
          provider,
          curators: [CURATOR_TRUSTED, CURATOR_UNTRUSTED],
          trustedCurators: [CURATOR_TRUSTED],
          skipCache: true,
        },
      });

      expect(result.envelopeKind).toBe('HASH_ID_PREIMAGE_SOROBAN_AUTH');
      expect(result.trust?.state).toBe('ATTESTED_UNTRUSTED_CURATOR');
    });
  });

  suite('B-076: DISTANT_EXPIRY triggers for bigint ledgers above Number.MAX_SAFE_INTEGER', () => {
    const U64_MAX = 18446744073709551615n;

    it('evaluates bigint expiration ledgers accurately in risks helpers', () => {
      expect(isDistantExpiryLedger(U64_MAX, 1000)).toBe(true);
      expect(isDistantExpiryLedger(1000n, 1000)).toBe(false);

      const hugeFlag = checkDistantExpiryFlag(U64_MAX, 1000, 518_400, {
        source: 'field',
        label: 'Expiry',
      });
      expect(hugeFlag?.code).toBe('DISTANT_EXPIRY');
      expect(hugeFlag?.details?.expirationLedger).toBe(U64_MAX.toString(10));
      expect(hugeFlag?.details?.deltaLedgers).toBe((U64_MAX - 1000n).toString(10));

      const safeFlag = checkDistantExpiryFlag(1_000_000n, 1000);
      expect(safeFlag?.details?.expirationLedger).toBe(1_000_000);
      expect(typeof safeFlag?.details?.expirationLedger).toBe('number');
    });

    it('emits DISTANT_EXPIRY in describe() when expiration_ledger is u64::MAX', async () => {
      const spec: Sep48Spec = {
        functions: [
          {
            name: 'approve_custom',
            inputs: [{ name: 'expiration_ledger', type: { kind: 'u64' } }],
          },
        ],
      };
      const desc = JSON.stringify({
        version: 1,
        wasm_hashes: [WASM_A],
        functions: {
          approve_custom: {
            intent: 'Approve custom',
            fields: [{ path: ['expiration_ledger'], label: 'Expires at ledger' }],
          },
        },
      });

      const txXdr = buildInvokeTxXdr([
        {
          contractId: CONTRACT_A,
          fnName: 'approve_custom',
          args: [xdr.ScVal.scvU64(U64_MAX)],
        },
      ]);

      const result = await describe(txXdr, {
        currentLedger: 1000,
        contractWasmHashes: { [CONTRACT_A]: WASM_A },
        descriptors: [desc],
        sep48Specs: { [WASM_A]: spec },
      });

      const expFlag = result.riskFlags.find((f) => f.code === 'DISTANT_EXPIRY');
      expect(expFlag).toBeDefined();
      expect(expFlag?.details?.expirationLedger).toBe(U64_MAX.toString(10));
    });
  });

  suite('B-021: functionValidity uses null-prototype map so __proto__ stores boolean false', () => {
    it('records functionValidity["__proto__"] === false on invalid __proto__ function', () => {
      const desc = `{"version":1,"wasm_hashes":["${WASM_A}"],"functions":{"__proto__":{"intent":"Proto attack","fields":[{"path":["x"],"label":"X"}]}}}`;
      const spec: Sep48Spec = {
        functions: [{ name: 'legit', inputs: [] }],
      };

      const res = validateDescriptor(desc, spec);
      expect(Object.getPrototypeOf(res.functionValidity)).toBeNull();
      expect(res.functionValidity['__proto__']).toBe(false);
    });
  });

  suite('B-022: structs lookup uses null-prototype and Object.hasOwn guards', () => {
    it('creates null-prototype structs map in parseSep48Entries and avoids prototype pollution in path resolution', () => {
      const parsed = parseSep48Entries([]);
      expect(Object.getPrototypeOf(parsed.structs)).toBeNull();

      for (const badName of ['toString', 'constructor', 'valueOf', '__proto__']) {
        const inputs = [{ name: 'arg', type: { kind: 'udt' as const, name: badName } }];

        const specResStr = resolveSpecPath(['arg', 'field'], inputs, {});
        expect(specResStr.error?.code).toBe('UNKNOWN_STRUCT_UDT');

        const specResIdx = resolveSpecPath(['arg', 0], inputs, {});
        expect(specResIdx.error?.code).toBe('INTEGER_STEP_ON_NON_INDEXABLE');

        const extStr = extractValueAtPath(
          ['arg', 'field'],
          [xdr.ScVal.scvMap([])],
          inputs,
          {},
          false,
        );
        expect(extStr.status).toBe('error');

        const extIdx = extractValueAtPath(
          ['arg', 0],
          [xdr.ScVal.scvVec([])],
          inputs,
          {},
          false,
        );
        expect(extIdx.status).toBe('error');
      }
    });
  });

  suite('B-023: decodeOperations records skipped classic & non-InvokeContract ops and preview fails closed', () => {
    function makeCreateContractV2Op(auth: xdr.SorobanAuthorizationEntry[]): xdr.Operation {
      return Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeCreateContractV2(
          new xdr.CreateContractArgsV2({
            contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
              new xdr.ContractIdPreimageFromAddress({
                address: Address.fromString(USER).toScAddress(),
                salt: new Uint8Array(32).fill(7),
              }),
            ),
            executable: xdr.ContractExecutable.contractExecutableWasm(new Uint8Array(32).fill(8)),
            constructorArgs: [xdr.ScVal.scvU32(99)],
          }),
        ),
        auth,
      });
    }

    it('records classic payment and createContractV2 ops (with authEntries) in skippedOperations, and omits property when empty', () => {
      const paymentOp = Operation.payment({
        destination: DEST,
        asset: Asset.native(),
        amount: '10',
      });
      const authEntry = makeContractAuthEntry({
        authorizer: USER,
        contractId: CONTRACT_A,
        fnName: 'act',
        args: [Address.fromString(USER).toScVal()],
      });
      const createOp = makeCreateContractV2Op([authEntry]);

      const txXdr = buildInvokeTxXdr(
        [
          {
            contractId: XLM_SAC,
            fnName: 'transfer',
            args: [
              Address.fromString(USER).toScVal(),
              Address.fromString(DEST).toScVal(),
              xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 100n })),
            ],
          },
        ],
        [paymentOp, createOp],
      );

      const decoded = decodeXdr(txXdr);
      expect(decoded.operations).toHaveLength(1);
      expect(decoded.operations[0]?.operationIndex).toBe(2);
      expect(decoded.skippedOperations).toHaveLength(2);
      expect(decoded.skippedOperations?.[0]).toMatchObject({
        operationIndex: 0,
        kind: 'payment',
      });
      expect(decoded.skippedOperations?.[1]).toMatchObject({
        operationIndex: 1,
        kind: 'hostFunctionTypeCreateContractV2',
      });
      expect(decoded.skippedOperations?.[1]?.authEntries).toHaveLength(1);
      expect(decoded.skippedOperations?.[1]?.authEntries?.[0]?.omittable).toBe(false);

      // Clean invoke-only tx omits skippedOperations property
      const cleanTxXdr = buildInvokeTxXdr([
        { contractId: CONTRACT_A, fnName: 'ping', args: [] },
      ]);
      const cleanDecoded = decodeXdr(cleanTxXdr);
      expect('skippedOperations' in cleanDecoded).toBe(false);
    });

    it('emits UNSUPPORTED_OPERATION warning and fails closed in buildPreview when skipped operations exist', async () => {
      const paymentOp = Operation.payment({
        destination: DEST,
        asset: Asset.native(),
        amount: '5',
      });
      const txXdr = buildInvokeTxXdr(
        [
          {
            contractId: XLM_SAC,
            fnName: 'transfer',
            args: [
              Address.fromString(USER).toScVal(),
              Address.fromString(DEST).toScVal(),
              xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 0n })),
            ],
          },
        ],
        [paymentOp],
      );

      const rpcClient: SorobanRpcClient = {
        rpcUrl: 'https://mock.rpc',
        async getLedgerEntries() {
          return { latestLedger: 1000, minLedger: 1000, entries: [], byKey: new Map() };
        },
        async simulateTransaction() {
          return {
            latestLedger: 1000,
            results: [{ xdr: xdr.ScVal.scvVoid().toXdr('base64'), auth: [] }],
            events: [],
            stateChanges: [],
          };
        },
      };

      const preview = await buildPreview({
        xdr: txXdr,
        networkPassphrase: Networks.TESTNET,
        rpcClient,
      });

      expect(preview.status).not.toBe('verified');
      expect(preview.status).toBe('unverified');
      expect(preview.intent.mode).toBe('raw_fallback');
      expect(preview.warnings.some((w) => w.code === 'UNSUPPORTED_OPERATION')).toBe(true);
      expect(preview.raw.skippedOperations).toHaveLength(1);

      // describe() also preserves raw.skippedOperations
      const described = await describe(txXdr, { networkPassphrase: Networks.TESTNET });
      expect(described.raw.skippedOperations).toHaveLength(1);
    });
  });

  suite('B-024: decodeXdr does not swallow post-parse decoding exceptions as HashIDPreimage errors', () => {
    it('surfaces post-parse decoding errors directly instead of falling through to HashIdPreimage', () => {
      const txXdr = buildInvokeTxXdr([
        { contractId: CONTRACT_A, fnName: 'ping', args: [] },
      ]);

      const spy = vi
        .spyOn(StrKey, 'encodeEd25519PublicKey')
        .mockImplementationOnce(() => {
          throw new Error('simulated post-parse bug');
        });

      try {
        expect(() => decodeXdr(txXdr)).toThrow('simulated post-parse bug');
      } finally {
        spy.mockRestore();
      }
    });
  });

  suite('B-025: decodeAuthorizedInvocation decodes CREATE_CONTRACT_V2 constructorArgs', () => {
    it('populates decoded constructorArgs instead of hardcoding empty args', () => {
      const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
        new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
          networkId: new Uint8Array(32).fill(2),
          nonce: 42n,
          signatureExpirationLedger: 999,
          address: Address.fromString(USER).toScAddress(),
          invocation: new xdr.SorobanAuthorizedInvocation({
            function:
              xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(
                new xdr.CreateContractArgsV2({
                  contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
                    new xdr.ContractIdPreimageFromAddress({
                      address: Address.fromString(USER).toScAddress(),
                      salt: new Uint8Array(32).fill(3),
                    }),
                  ),
                  executable: xdr.ContractExecutable.contractExecutableWasm(
                    new Uint8Array(32).fill(4),
                  ),
                  constructorArgs: [xdr.ScVal.scvU32(42), xdr.ScVal.scvSymbol('init_arg')],
                }),
              ),
            subInvocations: [],
          }),
        }),
      );

      const decoded = decodeXdr(preimage.toXdr('base64'));
      const inv = decoded.preimageAuth?.invocation;
      expect(inv?.functionType).toBe('CREATE_CONTRACT_V2');
      expect(inv?.args).toHaveLength(2);
      expect(inv?.args[0]?.rawValue).toBe('42');
      expect(inv?.args[1]?.rawValue).toBe('init_arg');
    });
  });

  suite('B-026: extractValueAtPath rejects non-integer and out-of-int32 numeric segments', () => {
    const inputs = [{ name: 'items', type: { kind: 'vec' as const, elementType: { kind: 'u32' as const } } }];
    const args = [xdr.ScVal.scvVec([xdr.ScVal.scvU32(10), xdr.ScVal.scvU32(20)])];

    it('returns error on float, NaN, Infinity, and out-of-range int32 indices', () => {
      for (const badIdx of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, -2147483649]) {
        const res = extractValueAtPath(['items', badIdx], args, inputs, {}, true);
        expect(res.status).toBe('error');
      }

      const ok = extractValueAtPath(['items', 1], args, inputs, {}, true);
      expect(ok.status).toBe('ok');
    });
  });

  suite('B-060: AttestationCache enforces bounded capacity and sweeps expired entries', () => {
    it('caps store and per-provider WeakMap stores, sweeping expired entries before evicting oldest', () => {
      expect(DEFAULT_ATTESTATION_CACHE_MAX_ENTRIES).toBe(1024);

      const cache = new AttestationCache(2);
      const r1 = makeDummyTrustResult('TRUSTED_ATTESTATION', '1'.repeat(64));
      const r2 = makeDummyTrustResult('UNATTESTED_DESCRIPTOR', '2'.repeat(64));
      const r3 = makeDummyTrustResult('REVOKED_DESCRIPTOR', '3'.repeat(64));

      // Expired entry is swept before evicting live entry
      cache.set('k2', r2, 1000, 1000); // oldest entry is live
      cache.set('k1', r1, 100, 1000); // newer entry expires first
      cache.set('k3', r3, 1000, 1200); // k1 expired -> swept; k2 survives
      expect(cache.size).toBe(2);
      expect(cache.get('k1', 1200)).toBeNull();
      expect(cache.get('k2', 1200)?.state).toBe('UNATTESTED_DESCRIPTOR');
      expect(cache.get('k3', 1200)?.state).toBe('REVOKED_DESCRIPTOR');

      // Updating existing key refreshes recency so oldest un-refreshed key is evicted
      cache.set('k2', r2, 1000, 1250);
      cache.set('k4', r1, 1000, 1250); // evicts k3 (oldest), keeps k2 and k4
      expect(cache.size).toBe(2);
      expect(cache.get('k3', 1250)).toBeNull();
      expect(cache.get('k2', 1250)?.state).toBe('UNATTESTED_DESCRIPTOR');
      expect(cache.get('k4', 1250)?.state).toBe('TRUSTED_ATTESTATION');

      // Per-provider store enforces the same cap
      const provider: AttestationProvider = {
        async getAttestation() {
          return null;
        },
        async isHashRevoked() {
          return false;
        },
      };
      cache.setForProvider(provider, 'p1', r1, 1000, 1000);
      cache.setForProvider(provider, 'p2', r2, 1000, 1000);
      cache.setForProvider(provider, 'p3', r3, 1000, 1000);
      expect(cache.getForProvider(provider, 'p1', 1000)).toBeNull();
      expect(cache.getForProvider(provider, 'p2', 1000)?.state).toBe('UNATTESTED_DESCRIPTOR');
      expect(cache.getForProvider(provider, 'p3', 1000)?.state).toBe('REVOKED_DESCRIPTOR');
    });
  });

  suite('B-062: formatAmount falls back gracefully on NaN/non-integer decimals', () => {
    it('returns unscaled raw units instead of throwing RangeError', () => {
      for (const badDecimals of [Number.NaN, 1.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const res = formatAmount(12345n, {
          contractId: CONTRACT_A,
          symbol: 'TOK',
          decimals: badDecimals,
          source: 'contract',
        });
        expect(res.unscaled).toBe(true);
        expect(res.formatted).toBe('12345 (raw units) TOK');
      }
    });
  });

  suite('B-063: getReflectorUsdEstimate rejects non-finite timestamps/ages and huge decimals', () => {
    it('returns null on NaN/Infinity staleness inputs and decimals > 38', async () => {
      const validFetch = async () => ({
        price: 100_000_000_000_000n,
        decimals: 14,
        timestamp: 1_700_000_000,
      });

      // NaN / Infinity timestamp
      expect(
        await getReflectorUsdEstimate('USDC', 1_0000000n, 7, {
          fetchPrice: async () => ({
            price: 100_000_000_000_000n,
            decimals: 14,
            timestamp: Number.NaN,
          }),
          nowSeconds: 1_700_000_010,
        }),
      ).toBeNull();

      // Non-finite nowSeconds or maxAgeSeconds, or negative maxAgeSeconds
      expect(
        await getReflectorUsdEstimate('USDC', 1_0000000n, 7, {
          fetchPrice: validFetch,
          nowSeconds: Number.NaN,
        }),
      ).toBeNull();
      expect(
        await getReflectorUsdEstimate('USDC', 1_0000000n, 7, {
          fetchPrice: validFetch,
          nowSeconds: 1_700_000_010,
          maxAgeSeconds: Number.NaN,
        }),
      ).toBeNull();
      expect(
        await getReflectorUsdEstimate('USDC', 1_0000000n, 7, {
          fetchPrice: validFetch,
          nowSeconds: 1_700_000_010,
          maxAgeSeconds: -1,
        }),
      ).toBeNull();

      // Unbounded priceData.decimals > 38
      expect(
        await getReflectorUsdEstimate('USDC', 1_0000000n, 7, {
          fetchPrice: async () => ({
            price: 100_000_000_000_000n,
            decimals: 39,
            timestamp: 1_700_000_000,
          }),
          nowSeconds: 1_700_000_010,
        }),
      ).toBeNull();

      // Valid request still returns USD estimate
      const ok = await getReflectorUsdEstimate('USDC', 2_0000000n, 7, {
        fetchPrice: validFetch,
        nowSeconds: 1_700_000_010,
      });
      expect(ok?.usdEstimate).toBe('2.00');
    });
  });

  suite('B-064: dedupeRiskFlags preserves distinct details and handles bigint safely', () => {
    it('keeps flags with identical code+message when details differ, collapses reordered duplicates, and handles bigint', () => {
      const f1 = legacyAuthCredentialsFlag({
        authorizer: USER,
        signatureExpirationLedger: 100,
        rootOnlyRuleApplied: false,
      });
      const f2 = legacyAuthCredentialsFlag({
        authorizer: DEST,
        signatureExpirationLedger: 100,
        rootOnlyRuleApplied: false,
      });
      const f1Reordered = {
        code: f1.code,
        severity: f1.severity,
        message: f1.message,
        details: {
          rootOnlyRuleApplied: false,
          signatureExpirationLedger: 100,
          authorizer: USER,
        },
      };
      const fBigInt = {
        code: 'INFINITE_ALLOWANCE' as const,
        severity: 'HIGH' as const,
        message: 'Huge allowance',
        details: { amount: 2n ** 120n, contractId: CONTRACT_A },
      };
      const fBigIntDup = {
        code: 'INFINITE_ALLOWANCE' as const,
        severity: 'HIGH' as const,
        message: 'Huge allowance',
        details: { contractId: CONTRACT_A, amount: 2n ** 120n },
      };

      const deduped = dedupeRiskFlags([f1, f2, f1Reordered, fBigInt, fBigIntDup]);
      expect(deduped).toHaveLength(3);
      expect(deduped[0]?.details?.authorizer).toBe(USER);
      expect(deduped[1]?.details?.authorizer).toBe(DEST);
      expect(deduped[2]?.code).toBe('INFINITE_ALLOWANCE');
    });
  });
});
