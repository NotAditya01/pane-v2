import { Address, Keypair, Networks, StrKey, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  buildRegistryAttestationKey,
  buildRegistryRevokedHashKey,
  buildRegistryRotatedToKey,
  checkQuorum,
  createSorobanAttestationProvider,
  createSorobanRpcClient,
  verifyAttestation,
  hexToBytes,
} from '../src/index.js';
import type { RawLedgerEntryResult, SorobanRpcClient } from '../src/index.js';

const REGISTRY_ID = StrKey.encodeContract(new Uint8Array(32).fill(0x55));
const WASM_HASH = '11'.repeat(32);
const GOOD_SHA = '22'.repeat(32);
const BAD_SHA = '33'.repeat(32);

const C1 = Keypair.random().publicKey();
const C2 = Keypair.random().publicKey();
const C3 = Keypair.random().publicKey();
const C1_NEW = Keypair.random().publicKey();
const C1_NEWER = Keypair.random().publicKey();

function encodeContractDataEntry(key: xdr.LedgerKey, val: xdr.ScVal): string {
  if (key.type !== 'contractData') throw new Error('expected contractData key');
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
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('ledger'),
      val: xdr.ScVal.scvU32(ledger),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('revoked'),
      val: xdr.ScVal.scvBool(revoked),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('uri'),
      val: xdr.ScVal.scvString('https://pane.dev/d.json'),
    }),
  ]);
}

function makeRegistryMockRpc(store: Record<string, string>, latestLedger = 6_400_000): SorobanRpcClient {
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
      return { latestLedger, entries, byKey };
    }),
    simulateTransaction: vi.fn(async () => ({ latestLedger })),
  };
}

describe('quorum multi-curator & 1-veto revocation engine', () => {
  it('passes 2-of-3 quorum in a single batched getLedgerEntries call', async () => {
    const k1 = buildRegistryAttestationKey(REGISTRY_ID, WASM_HASH, C1);
    const k2 = buildRegistryAttestationKey(REGISTRY_ID, WASM_HASH, C2);

    const rpcClient = makeRegistryMockRpc({
      [k1.toXdr('base64')]: encodeContractDataEntry(k1, makeAttestationVal(GOOD_SHA, 100)),
      [k2.toXdr('base64')]: encodeContractDataEntry(k2, makeAttestationVal(GOOD_SHA, 101)),
    });

    const report = await checkQuorum({
      wasmHash: WASM_HASH,
      descriptorSha256: GOOD_SHA,
      curators: [C1, C2, C3],
      threshold: 2,
      registryContractId: REGISTRY_ID,
      networkPassphrase: Networks.TESTNET,
      rpcClient,
    });

    expect(report.status).toBe('verified');
    expect(report.verifiedCount).toBe(2);
    expect(report.threshold).toBe(2);
    expect(rpcClient.getLedgerEntries).toHaveBeenCalledTimes(1);
  });

  it('enforces 1-veto revocation override even when M-of-N other curators verified', async () => {
    const k1 = buildRegistryAttestationKey(REGISTRY_ID, WASM_HASH, C1);
    const k2 = buildRegistryAttestationKey(REGISTRY_ID, WASM_HASH, C2);
    const k3 = buildRegistryAttestationKey(REGISTRY_ID, WASM_HASH, C3);

    const rpcClient = makeRegistryMockRpc({
      [k1.toXdr('base64')]: encodeContractDataEntry(k1, makeAttestationVal(GOOD_SHA, 100, false)),
      [k2.toXdr('base64')]: encodeContractDataEntry(k2, makeAttestationVal(GOOD_SHA, 101, false)),
      [k3.toXdr('base64')]: encodeContractDataEntry(k3, makeAttestationVal(GOOD_SHA, 105, true)),
    });

    const report = await checkQuorum({
      wasmHash: WASM_HASH,
      descriptorSha256: GOOD_SHA,
      curators: [C1, C2, C3],
      threshold: 2,
      registryContractId: REGISTRY_ID,
      networkPassphrase: Networks.TESTNET,
      rpcClient,
    });

    expect(report.status).toBe('revoked');
    expect(report.revokingCurator).toBe(C3);
    expect(report.revokingLedger).toBe(105);
  });

  it('enforces permanent RevokedHash 1-veto even without an Attestation entry', async () => {
    const k1 = buildRegistryAttestationKey(REGISTRY_ID, WASM_HASH, C1);
    const rev2 = buildRegistryRevokedHashKey(REGISTRY_ID, C2, GOOD_SHA);

    const rpcClient = makeRegistryMockRpc({
      [k1.toXdr('base64')]: encodeContractDataEntry(k1, makeAttestationVal(GOOD_SHA, 100)),
      [rev2.toXdr('base64')]: encodeContractDataEntry(rev2, xdr.ScVal.scvBool(true)),
    });

    const report = await checkQuorum({
      wasmHash: WASM_HASH,
      descriptorSha256: GOOD_SHA,
      curators: [C1, C2],
      threshold: 1,
      registryContractId: REGISTRY_ID,
      networkPassphrase: Networks.TESTNET,
      rpcClient,
    });

    expect(report.status).toBe('revoked');
    expect(report.revokingCurator).toBe(C2);
  });

  it('prioritizes digest mismatch over M-of-N quorum', async () => {
    const k1 = buildRegistryAttestationKey(REGISTRY_ID, WASM_HASH, C1);
    const k2 = buildRegistryAttestationKey(REGISTRY_ID, WASM_HASH, C2);
    const k3 = buildRegistryAttestationKey(REGISTRY_ID, WASM_HASH, C3);

    const rpcClient = makeRegistryMockRpc({
      [k1.toXdr('base64')]: encodeContractDataEntry(k1, makeAttestationVal(GOOD_SHA, 100)),
      [k2.toXdr('base64')]: encodeContractDataEntry(k2, makeAttestationVal(GOOD_SHA, 101)),
      [k3.toXdr('base64')]: encodeContractDataEntry(k3, makeAttestationVal(BAD_SHA, 102)),
    });

    const report = await checkQuorum({
      wasmHash: WASM_HASH,
      descriptorSha256: GOOD_SHA,
      curators: [C1, C2, C3],
      threshold: 2,
      registryContractId: REGISTRY_ID,
      networkPassphrase: Networks.TESTNET,
      rpcClient,
    });

    expect(report.status).toBe('mismatch');
    expect(report.mismatchCurator).toBe(C3);
    expect(report.actualSha256).toBe(BAD_SHA);
  });

  it('follows RotatedTo chains (multi-hop up to 8) and deduplicates distinct active curators', async () => {
    const rot1 = buildRegistryRotatedToKey(REGISTRY_ID, C1);
    const rot2 = buildRegistryRotatedToKey(REGISTRY_ID, C1_NEW);
    const attActive = buildRegistryAttestationKey(REGISTRY_ID, WASM_HASH, C1_NEWER);

    const rpcClient = makeRegistryMockRpc({
      [rot1.toXdr('base64')]: encodeContractDataEntry(rot1, Address.fromString(C1_NEW).toScVal()),
      [rot2.toXdr('base64')]: encodeContractDataEntry(rot2, Address.fromString(C1_NEWER).toScVal()),
      [attActive.toXdr('base64')]: encodeContractDataEntry(attActive, makeAttestationVal(GOOD_SHA, 200)),
    });

    // Passing both C1 and C1_NEW (which both rotate to C1_NEWER) must only count as 1 distinct curator!
    const report = await checkQuorum({
      wasmHash: WASM_HASH,
      descriptorSha256: GOOD_SHA,
      curators: [C1, C1_NEW],
      threshold: 2,
      registryContractId: REGISTRY_ID,
      networkPassphrase: Networks.TESTNET,
      rpcClient,
    });

    expect(report.status).toBe('unverified');
    expect(report.verifiedCount).toBe(1);
    expect(report.votes[0]?.rotationChain).toEqual([C1, C1_NEW, C1_NEWER]);
    expect(report.votes[0]?.activeCurator).toBe(C1_NEWER);
  });
});

describe('registry evidence boundaries', () => {
  const options = { wasmHash: WASM_HASH, descriptorSha256: GOOD_SHA, curators: [C1],
    threshold: 1, registryContractId: REGISTRY_ID, networkPassphrase: Networks.TESTNET };
  const key = buildRegistryAttestationKey(REGISTRY_ID, WASM_HASH, C1);
  const item = { key: key.toXdr('base64'), xdr: encodeContractDataEntry(key, makeAttestationVal(GOOD_SHA, 100)) };
  const revoked = { ...item, xdr: encodeContractDataEntry(key, makeAttestationVal(GOOD_SHA, 100, true)) };
  const client = (entries: unknown) => createSorobanRpcClient({
    networkPassphrase: Networks.TESTNET,
    fetchFn: async () => Response.json({ result: { latestLedger: 101, entries } }),
  });
  it.each([[item, item], [revoked, item], [item, revoked], [item, { ...item, key: 'other' }],
    [item, null]])('rejects ambiguous ledger records %#', async (a, b) => {
    expect(await checkQuorum({ ...options, rpcClient: client([a, b]) }))
      .toMatchObject({ status: 'unverified', indeterminate: true, verifiedCount: 0 });
  });
  it('rejects records requested only in a later chunk', async () => {
    const keys = Array.from({ length: 200 }, () =>
      buildRegistryRotatedToKey(REGISTRY_ID, Keypair.random().publicKey()));
    await expect(client([item]).getLedgerEntries([...keys, key])).rejects.toThrow(/unexpected/);
    expect((await checkQuorum({ ...options, rpcClient: client([item]) })).status).toBe('verified');
  });
  it('bounds votes by their own chunk rather than the newest response', async () => {
    const curators = [C1, ...Array.from({ length: 50 }, () => Keypair.random().publicKey())];
    let calls = 0;
    const rpcClient = createSorobanRpcClient({
      networkPassphrase: Networks.TESTNET,
      fetchFn: async () => Response.json({ result: ++calls === 1
        ? { latestLedger: 99, entries: [item] } : { latestLedger: 101, entries: [] } }),
    });
    expect(await checkQuorum({ ...options, curators, rpcClient })).toMatchObject({
      status: 'unverified', indeterminate: true, verifiedCount: 0, minLedger: 99, latestLedger: 101,
    });
    expect(calls).toBe(2);
  });
  it('rejects conflicting injected indexes', async () => {
    const rpcClient = makeRegistryMockRpc({});
    rpcClient.getLedgerEntries = async () => ({
      latestLedger: 101, entries: [revoked], byKey: new Map([[item.key, item]]),
    });
    expect(await checkQuorum({ ...options, rpcClient })).toMatchObject({ status: 'unverified', indeterminate: true });
  });

  const good = makeAttestationVal(GOOD_SHA, 100);
  async function verify(record: xdr.ScVal | null, veto: xdr.ScVal | null) {
    const values = [good, xdr.ScVal.scvBool(false), record, veto];
    const provider = createSorobanAttestationProvider({
      rpcUrl: 'https://mock.local', contractId: REGISTRY_ID, networkPassphrase: Networks.TESTNET,
      simulate: async () => values.shift() ?? null,
    });
    return (await verifyAttestation({ ...options, provider, curators: [C1, C2], trustedCurators: [C1, C2] })).state;
  }
  it('requires readable vetoes and real void or valid attestation alongside a matching vote', async () => {
    const no = xdr.ScVal.scvBool(false);
    expect(await verify(xdr.ScVal.scvVoid(), no)).toBe('TRUSTED_ATTESTATION');
    for (const invalid of [null, xdr.ScVal.scvVoid(), xdr.ScVal.scvU32(0)]) {
      expect(await verify(good, invalid)).toBe('UNATTESTED_DESCRIPTOR');
    }
    const fields = good.type === 'scvMap' ? good.map! : [];
    for (const invalid of [null, no, xdr.ScVal.scvMap([...fields, fields[2]!]),
      makeAttestationVal('11', 10), makeAttestationVal(GOOD_SHA, 0)]) {
      expect(await verify(invalid, no)).toBe('UNATTESTED_DESCRIPTOR');
    }
    expect(await verify(null, xdr.ScVal.scvBool(true))).toBe('REVOKED_DESCRIPTOR');
    expect(await verify(makeAttestationVal(GOOD_SHA, 1, true), null)).toBe('REVOKED_DESCRIPTOR');
  });
});

it.each([0, 102])('does not count an impossible attestation ledger %i', async ledger => {
  const k = buildRegistryAttestationKey(REGISTRY_ID, WASM_HASH, C1);
  const rpcClient = makeRegistryMockRpc({
    [k.toXdr('base64')]: encodeContractDataEntry(k, makeAttestationVal(GOOD_SHA, ledger)),
  }, 101);
  expect(await checkQuorum({ wasmHash: WASM_HASH, descriptorSha256: GOOD_SHA, curators: [C1],
    registryContractId: REGISTRY_ID, networkPassphrase: Networks.TESTNET, rpcClient }))
    .toMatchObject({ status: 'unverified', indeterminate: true, verifiedCount: 0 });
});

it('withholds trust on malformed injected evidence or falsy rejection, preserving a paired veto', async () => {
  const good = { curator: C1, wasmHash: WASM_HASH, descriptorSha256: GOOD_SHA, ledger: 1,
    uri: 'fixture', revoked: false };
  for (const veto of [false, true]) {
    for (const invalid of [() => Promise.reject(null), async () => ({ ...good, curator: C2, ledger: 0 })]) {
      const result = await verifyAttestation({ wasmHash: WASM_HASH, descriptorSha256: GOOD_SHA,
        curators: [C1, C2], trustedCurators: [C1, C2], provider: {
          getAttestation: async (_, curator) => curator === C1 ? good : invalid(),
          isHashRevoked: async curator => curator === C2 && veto,
        } });
      expect(result.state).toBe(veto ? 'REVOKED_DESCRIPTOR' : 'UNATTESTED_DESCRIPTOR');
    }
  }
});
