import {
  Account, Address, Asset, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, xdr,
} from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildContractInstanceLedgerKey, buildPreview, createGuardedSigner, describe as describeTx, hexToBytes, sha256Utf8Hex, simulateDiff,
  type GuardedSignerOptions, type SorobanRpcClient,
} from '../src/index.js';

const networkPassphrase = Networks.TESTNET;
const owner = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(1));
const other = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(2));
const token = Asset.native().contractId(networkPassphrase);
const address = (id: string) => Address.fromString(id);
const amount = (value: bigint) => nativeToScVal(value, { type: 'i128' });
const args = [address(owner).toScVal(), address(other).toScVal(), amount(10n), xdr.ScVal.scvU32(1100)];
const call = (values = args, name = 'approve', id = token) => new xdr.InvokeContractArgs({
  contractAddress: address(id).toScAddress(), functionName: name, args: values,
});
const invocation = (values = args, children: xdr.SorobanAuthorizedInvocation[] = [], name = 'approve', id = token) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call(values, name, id)),
    subInvocations: children,
  });
const credentials = (id: string, expiry = 1500) => xdr.SorobanCredentials.sorobanCredentialsAddressV2(
  new xdr.SorobanAddressCredentials({
    address: address(id).toScAddress(), nonce: 1n, signatureExpirationLedger: expiry,
    signature: xdr.ScVal.scvVoid(),
  }),
);
const entry = (rootInvocation = invocation(), creds = xdr.SorobanCredentials.sorobanCredentialsSourceAccount()) =>
  new xdr.SorobanAuthorizationEntry({ rootInvocation, credentials: creds });
function tx(auth: xdr.SorobanAuthorizationEntry[] = [], values = args, source?: string, maxLedger = 0, timeout = 0) {
  return new TransactionBuilder(new Account(owner, '1'), { fee: '100', networkPassphrase })
    .addOperation(Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeInvokeContract(call(values)), auth, source,
    })).setLedgerbounds(0, maxLedger).setTimeout(timeout).build().toXDR();
}
function rpc(entries: xdr.SorobanAuthorizationEntry[] = []): SorobanRpcClient {
  return {
    rpcUrl: 'fixture://local',
    getLedgerEntries: vi.fn(async () => ({ latestLedger: 1000, entries: [], byKey: new Map() })),
    simulateTransaction: vi.fn(async () => ({
      latestLedger: 1000, stateChanges: [], events: [],
      results: [{ auth: entries.map(e => e.toXdr('base64')), xdr: xdr.ScVal.scvVoid().toXdr('base64') }],
    })),
  };
}
const preview = (xdr: string, entries: xdr.SorobanAuthorizationEntry[] = []) =>
  buildPreview({ xdr, networkPassphrase, rpcClient: rpc(entries) });

describe('wallet evidence', () => {
  it('preserves matching record and enforce auth, empty enforce echo and no-auth flows', async () => {
    for (const result of await Promise.all([
      preview(tx(), [entry()]), preview(tx([entry()]), [entry()]), preview(tx([entry()])), preview(tx()),
      preview(tx([entry(invocation(), credentials(owner))])),
    ])) expect(result.status).toBe('verified');
  });

  it.each([
    ['amount', entry(invocation([...args.slice(0, 2), amount(11n), args[3]!]))],
    ['typed value', entry(invocation([...args.slice(0, 2), xdr.ScVal.scvU32(10), args[3]!]))],
    ['expiration', entry(invocation([...args.slice(0, 3), xdr.ScVal.scvU32(1200)]))],
    ['nested same call', entry(invocation(args, [invocation()]))],
    ['nested transfer', entry(invocation(args, [invocation([], [], 'transfer')]))],
    ['authorizer', entry(invocation(), credentials(other))],
  ] as const)('denies changed %s in either source even with empty custom policy', async (_, bad) => {
    for (const [input, echo] of [[tx([bad]), [entry()]], [tx(), [bad]]] as const) {
      const sign = vi.fn();
      const onPreview = vi.fn(() => true);
      const guarded = createGuardedSigner(sign, {
        networkPassphrase, rpcClient: rpc([...echo]), onPreview, blockOn: [],
      });
      await expect(guarded(input)).rejects.toMatchObject({
        code: 'PANE_BLOCKED', preview: { status: 'intent_mismatch', intent: { mode: 'raw_fallback' } },
      });
      expect(onPreview).not.toHaveBeenCalled();
      expect(sign).not.toHaveBeenCalled();
    }
  });

  it('rejects duplicate roots, credential substitution, wrong operation source and expired credentials', async () => {
    for (const result of await Promise.all([
      preview(tx(), [entry(), entry()]), preview(tx([entry()]), [entry(invocation(), credentials(owner))]),
      preview(tx([entry()], args, other)), preview(tx([entry(invocation(), credentials(owner, 999))])),
    ])) expect(result.status).not.toBe('verified');
  });

  it.each([
    ['missing owner evidence', tx([], args, other)],
    ['ledger bound behind currentLedger', tx([], args, undefined, 1001)],
  ])('blocks %s before requesting approval', async (_, input) => {
    const sign = vi.fn();
    const onPreview = vi.fn(() => true);
    const options = { networkPassphrase, rpcClient: rpc(), currentLedger: 1002, onPreview };
    await expect(createGuardedSigner(sign, options)(input)).rejects.toMatchObject({ code: 'PANE_BLOCKED' });
    expect(onPreview).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
  });

  it('denies an approval if the ledger progresses beyond the transaction bound', async () => {
    const sign = vi.fn();
    const options = {
      networkPassphrase, rpcClient: rpc(), currentLedger: 1000,
      onPreview: vi.fn(() => { options.currentLedger = 1002; return true; }),
    };
    await expect(createGuardedSigner(sign, options)(tx([], args, undefined, 1001)))
      .rejects.toMatchObject({ code: 'PANE_BLOCKED' });
    expect(options.onPreview).toHaveBeenCalledOnce();
    expect(sign).not.toHaveBeenCalled();
  });

  it.each([true, false])('reports secondary SAC approval risks, embedded = %s', async embedded => {
    const id = StrKey.encodeContract(new Uint8Array(32).fill(3));
    const key = buildContractInstanceLedgerKey(id).toXdr('base64');
    const instance = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(), contract: address(id).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableStellarAsset(), storage: null,
      })),
    })).toXdr('base64');
    const values = [...args.slice(0, 2), amount(1n << 120n), xdr.ScVal.scvU32(900000)];
    const hidden = entry(invocation(args, [invocation(values, [], 'approve', id)]));
    const rpcClient = rpc(embedded ? [] : [hidden]);
    const item = { key, xdr: instance };
    rpcClient.getLedgerEntries = async () => ({
      latestLedger: 1002, entries: [item], byKey: new Map([[key, item]]),
    });
    const result = await buildPreview({
      xdr: tx(embedded ? [hidden] : [], args, undefined, 1001), networkPassphrase, rpcClient,
    });
    expect(result.status).toBe('intent_mismatch');
    expect(result.latestLedger).toBe(1000);
    expect(result.warnings.map(w => w.code)).toEqual(expect.arrayContaining([
      'EXPIRED_AUTHORIZATION', 'INFINITE_ALLOWANCE', 'DISTANT_EXPIRY',
    ]));
  });

  it('checks transaction time bounds after approval even within the freshness window', async () => {
    vi.useFakeTimers();
    try {
      const sign = vi.fn();
      const onPreview = vi.fn(() => { vi.advanceTimersByTime(5000); return true; });
      const guarded = createGuardedSigner(sign, { networkPassphrase, rpcClient: rpc(), onPreview });
      await expect(guarded(tx([], args, undefined, 0, 3))).rejects.toMatchObject({ code: 'PANE_BLOCKED' });
      expect(onPreview).toHaveBeenCalledOnce();
      expect(sign).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains a valid zero revocation and denies an expired positive approval', async () => {
    const expired = [...args.slice(0, 3), xdr.ScVal.scvU32(999)];
    const revoke = [...args.slice(0, 2), amount(0n), xdr.ScVal.scvU32(0)];
    expect((await preview(tx([], expired))).status).not.toBe('verified');
    expect((await preview(tx([], revoke))).status).toBe('verified');
  });

  it('surfaces unlimited allowance and field expiry independently of debits', async () => {
    const values = [...args.slice(0, 2), amount(1n << 120n), xdr.ScVal.scvU32(900000)];
    const result = await preview(tx([], values), [entry(invocation(values))]);
    expect(result.warnings.map(w => w.code)).toEqual(expect.arrayContaining(['INFINITE_ALLOWANCE', 'DISTANT_EXPIRY']));
    expect(result.warnings.find(w => w.code === 'DISTANT_EXPIRY')?.details?.source).toBe('field');
    const hidden = await preview(tx(), [entry(invocation(args, [invocation(values)]))]);
    expect(hidden.status).toBe('intent_mismatch');
    expect(hidden.warnings.map(w => w.code)).toEqual(expect.arrayContaining(['INFINITE_ALLOWANCE', 'DISTANT_EXPIRY']));
  });

  it.each([false, true])('checks SEP-43 network before provider access, with address = %s', async withAddress => {
    const common = {
      networkId: new xdr.Hash(hexToBytes(sha256Utf8Hex(networkPassphrase))),
      nonce: 1n, signatureExpirationLedger: 1200, invocation: invocation(),
    };
    const pre = withAddress
      ? xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
          new xdr.HashIdPreimageSorobanAuthorizationWithAddress({ ...common, address: address(owner).toScAddress() }))
      : xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(new xdr.HashIdPreimageSorobanAuthorization(common));
    const input = pre.toXdr('base64');
    const rpcClient = rpc();
    const opts = { xdr: input, networkPassphrase: 'different network', rpcClient };
    await expect(describeTx(input, opts)).rejects.toThrow(/network/i);
    await expect(buildPreview({ ...opts, skipSimulation: true })).rejects.toThrow(/network/i);
    await expect(simulateDiff(opts)).rejects.toThrow(/network/i);
    expect(rpcClient.getLedgerEntries).not.toHaveBeenCalled();
    expect(rpcClient.simulateTransaction).not.toHaveBeenCalled();
    expect((await preview(input)).status).not.toBe('verified');
  });
});

describe('wallet approval', () => {
  afterEach(() => vi.useRealTimers());
  it.each(['missing', 'void', 'late', 'changed network', 'changed address', 'changed review', 'conflict', 'unverified', 'extra block'])(
    'never forwards %s approval', async kind => {
      vi.useFakeTimers();
      const sign = vi.fn();
      const wallet = { networkPassphrase: kind === 'conflict' ? 'wrong' : networkPassphrase, address: owner };
      const options: GuardedSignerOptions = {
        networkPassphrase, rpcClient: rpc(), blockOn: kind === 'extra block' ? ['verified'] : [],
        skipSimulation: kind === 'unverified',
        onPreview: kind === 'missing' ? undefined : async review => {
          if (kind === 'changed review') review.intent.headline = 'changed';
          if (kind === 'void') return;
          if (kind === 'late') vi.advanceTimersByTime(30_000);
          if (kind === 'changed network') wallet.networkPassphrase = 'wrong';
          if (kind === 'changed address') wallet.address = other;
          return true;
        },
      };
      await expect(createGuardedSigner(sign, options)(tx(), wallet)).rejects.toMatchObject({ code: 'PANE_BLOCKED' });
      expect(sign).not.toHaveBeenCalled();
    },
  );
});
