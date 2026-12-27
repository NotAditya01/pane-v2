import {
  Account,
  Address,
  Asset,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import {
  AttestationCache,
  authMismatchFreighter2196Flag,
  buildPreview,
  checkDistantExpiryFlag,
  checkInfiniteAllowanceFlag,
  decodeXdr,
  formatIntent,
  parseSep48Entries,
  sha256Utf8Hex,
  type DescribeOptions,
  type PanePreview,
  type PaneWarning,
  type SimulatedAuthNode,
  type SorobanRpcClient,
} from './pane-core';
import { registry } from './registry-fs';
import entries from './m1-spec.json';

// contract.Spec.fromWasm(M1 release bytes).entries, encoded individually as base64.
export const localSpec = parseSep48Entries(
  entries.map((e) => xdr.ScSpecEntry.fromXDR(e, 'base64')),
);
const local = registry().find((e) => e.file === 'pane-registry.json')!;
export const localHash = local.wasmHash;
const user = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
const other = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const instance = StrKey.encodeContract(Buffer.alloc(32, 3));
const sac = new Asset(
  'USDC',
  'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
).contractId(Networks.TESTNET);
const uri = 'git:registry/descriptors/pane-registry.json';
const address = (id: string) => Address.fromString(id).toScVal();
const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, 'hex'));
const args = [
  address(user),
  bytes(localHash),
  bytes(local.descriptor_sha256),
  xdr.ScVal.scvString(uri),
];

function fixture(sequence: number, id: string, fn: string, values: xdr.ScVal[], auth = values) {
  const op = Operation.invokeHostFunction({
    func: xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(id).toScAddress(),
        functionName: fn,
        args: values,
      }),
    ),
    auth: [
      new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
            new xdr.InvokeContractArgs({
              contractAddress: Address.fromString(id).toScAddress(),
              functionName: fn,
              args: auth,
            }),
          ),
          subInvocations: [],
        }),
      }),
    ],
  });
  return new TransactionBuilder(new Account(user, String(sequence)), {
    fee: '1000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(op)
    .setTimeout(0)
    .build()
    .toXDR();
}
export const demos = [
  fixture(1, instance, 'register', args),
  fixture(2, sac, 'approve', [
    address(user),
    address(other),
    nativeToScVal((1n << 127n) - 1n, { type: 'i128' }),
    xdr.ScVal.scvU32(5000000),
  ]),
  fixture(3, instance, 'register', args, [address(other), ...args.slice(1)]),
  fixture(4, instance, 'register', args),
];
export function landingSample() {
  const xdr = demos[0]!;
  const op = decodeXdr(xdr).operations[0]!;
  const wasm = op.args[1]?.scVal;
  const digest = op.args[2]?.scVal;
  if (op.functionName !== 'register' || wasm?.type !== 'scvBytes' || digest?.type !== 'scvBytes') {
    throw new Error('Expected the registry demo.');
  }
  return {
    xdr,
    contractId: op.contractId,
    curator: op.args[0]!.rawValue,
    wasmHash: Buffer.from(wasm.bytes.toBytes()).toString('hex'),
    descriptorHash: Buffer.from(digest.bytes.toBytes()).toString('hex'),
    fee: TransactionBuilder.fromXDR(xdr, Networks.TESTNET).fee,
  };
}

export function demoOptions(
  index: number,
  revoked: boolean,
  skipCache: boolean,
  json?: string,
): DescribeOptions {
  if (index === 1) return { currentLedger: 1000000 };
  // Isolate the two fixtures and never persist per-request simulation decisions.
  const curator = index === 3 ? other : user;
  return {
    contractWasmHashes: { [instance]: localHash },
    sep48Specs: { [localHash]: localSpec },
    descriptors: [json ?? local.json],
    attestation:
      index === 2
        ? undefined
        : {
            curators: [curator],
            trustedCurators: [curator],
            skipCache,
            cache: new AttestationCache(),
            provider: {
              getAttestation: async () => ({
                wasmHash: localHash,
                curator,
                descriptorSha256: local.descriptor_sha256,
                uri,
                ledger: 1,
                revoked,
              }),
              isHashRevoked: async () => revoked,
            },
          },
  };
}

export async function buildDemoPreview(
  index: number,
  revoked: boolean,
  descriptorJson?: string,
): Promise<PanePreview> {
  const txXdr = demos[index]!;
  const raw = decodeXdr(txXdr);
  const op = raw.operations[0]!;
  const checkedAt = new Date().toISOString();

  if (index === 1) {
    const authEntryXdr = op.authEntries[0]
      ? new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
              new xdr.InvokeContractArgs({
                contractAddress: Address.fromString(sac).toScAddress(),
                functionName: 'approve',
                args: op.args.map((a) => a.scVal),
              }),
            ),
            subInvocations: [],
          }),
        }).toXdr('base64')
      : undefined;

    const fixtureClient: SorobanRpcClient = {
      rpcUrl: 'fixture://pane-demo-testnet',
      async getLedgerEntries() {
        return { latestLedger: 1_000_000, minLedger: 1_000_000, entries: [], byKey: new Map() };
      },
      async simulateTransaction() {
        return {
          latestLedger: 1_000_000,
          minResourceFee: '100',
          results: [
            {
              auth: authEntryXdr ? [authEntryXdr] : [],
              xdr: xdr.ScVal.scvVoid().toXdr('base64'),
            },
          ],
          events: [],
          stateChanges: [],
        };
      },
    };

    const preview = await buildPreview({
      xdr: txXdr,
      networkPassphrase: Networks.TESTNET,
      rpcClient: fixtureClient,
      currentLedger: 1_000_000,
      manifest: descriptorJson,
    });

    const extraWarnings: PaneWarning[] = [];
    const infFlag = checkInfiniteAllowanceFlag((1n << 127n) - 1n, {
      contractId: sac,
      functionName: 'approve',
      label: 'Allowance',
    });
    if (infFlag && !preview.warnings.some((w) => w.code === infFlag.code)) {
      extraWarnings.push(infFlag);
    }
    const expFlag = checkDistantExpiryFlag(5_000_000, 1_000_000);
    if (expFlag && !preview.warnings.some((w) => w.code === expFlag.code)) {
      extraWarnings.push(expFlag);
    }
    return {
      ...preview,
      warnings: [...preview.warnings, ...extraWarnings],
    };
  }

  if (index === 2) {
    const authInv = op.authEntries[0]?.rootInvocation;
    const authTree: SimulatedAuthNode[] = authInv
      ? [
          {
            functionType: authInv.functionType,
            contractId: authInv.contractId,
            functionName: authInv.functionName,
            args: authInv.args,
            subInvocations: [],
            isPrivileged: false,
            isDeclared: false,
            depth: 0,
          },
        ]
      : [];
    const unexpectedCalls = [
      {
        contractId: instance,
        functionName: op.functionName,
        reason:
          'Simulated demo fixture: authorization entry arguments contradict the top-level contract invocation (Freighter #2196 mismatch).',
        authDepth: 0,
      },
    ];
    const warnings: PaneWarning[] = [
      authMismatchFreighter2196Flag({
        contractId: instance,
        functionName: op.functionName,
        expectedAuthorizer: user,
        actualAuthArg: other,
        reason:
          'Simulated demo fixture: authorization entry curator argument does not match invoked curator.',
      }),
      {
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message:
          'Simulated demo fixture: authorization entry arguments differ from the declared contract invocation.',
      },
    ];
    const simulation = {
      ok: true,
      latestLedger: 1,
      stateChanges: [],
      rawStateChangeCount: 0,
      authTree,
      events: [],
      unexpectedCalls,
      warnings,
      hasExecutionResults: true,
    };
    return {
      status: 'intent_mismatch',
      intent: formatIntent(null, simulation, {
        contractId: instance,
        functionName: op.functionName,
        decoded: raw,
        networkPassphrase: Networks.TESTNET,
      }),
      stateChanges: [],
      authTree,
      warnings,
      effectiveWasmHash: localHash,
      upgradeability: 'immutable',
      simulation,
      latestLedger: 1,
      checkedAt,
      raw,
    };
  }

  const curator = index === 3 ? other : user;
  const effectiveJson = descriptorJson ?? local.json;
  const manifestHash = sha256Utf8Hex(effectiveJson);
  const hashMismatch = manifestHash !== local.descriptor_sha256;
  const isRevoked = index === 3 && revoked;
  const status = isRevoked ? 'revoked' : hashMismatch ? 'intent_mismatch' : 'verified';

  const authTree: SimulatedAuthNode[] = [
    {
      functionType: 'CONTRACT_FN',
      contractId: instance,
      functionName: op.functionName,
      args: op.args,
      subInvocations: [],
      isPrivileged: false,
      isDeclared: true,
      depth: 0,
    },
  ];

  const warnings: PaneWarning[] = [];
  if (isRevoked) {
    warnings.push({
      code: 'REVOKED_DESCRIPTOR',
      severity: 'HIGH',
      message: `Simulated demo fixture: descriptor attestation revoked by ${curator} at ledger #1.`,
      details: { revokingCurator: curator, revokingLedger: 1, simulatedFixture: true },
    });
  } else if (hashMismatch) {
    warnings.push({
      code: 'DESCRIPTOR_HASH_MISMATCH',
      severity: 'HIGH',
      message: `Descriptor SHA-256 (${manifestHash}) does not match simulated demo attestation (${local.descriptor_sha256}).`,
      details: { expectedSha256: manifestHash, actualSha256: local.descriptor_sha256 },
    });
  }

  const quorumReport = {
    status: (isRevoked ? 'revoked' : hashMismatch ? 'mismatch' : 'verified') as
      | 'revoked'
      | 'mismatch'
      | 'verified',
    threshold: 1,
    totalCurators: 1,
    verifiedCount: status === 'verified' ? 1 : 0,
    revokingCurator: isRevoked ? curator : undefined,
    revokingLedger: isRevoked ? 1 : undefined,
    mismatchCurator: hashMismatch ? curator : undefined,
    expectedSha256: manifestHash,
    actualSha256: local.descriptor_sha256,
    votes: [
      {
        configuredCurator: curator,
        activeCurator: curator,
        rotationChain: [curator],
        status: (isRevoked ? 'revoked' : hashMismatch ? 'mismatch' : 'verified') as
          | 'revoked'
          | 'mismatch'
          | 'verified',
        attestation: {
          curator,
          wasmHash: localHash,
          descriptorSha256: local.descriptor_sha256,
          uri,
          ledger: 1,
          revoked: isRevoked,
        },
        revokedHash: isRevoked,
        ledger: 1,
      },
    ],
    latestLedger: 1,
    minLedger: 1,
  };

  return {
    status,
    intent: formatIntent(status === 'verified' ? effectiveJson : null, null, {
      contractId: instance,
      functionName: op.functionName,
      decoded: raw,
      sep48Spec: localSpec,
      networkPassphrase: Networks.TESTNET,
    }),
    stateChanges: [],
    authTree,
    warnings,
    manifestHash,
    effectiveWasmHash: localHash,
    upgradeability: 'immutable',
    quorumReport,
    latestLedger: 1,
    checkedAt,
    raw,
  };
}
