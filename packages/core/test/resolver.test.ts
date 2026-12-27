import { sha256 } from '@noble/hashes/sha2';
import { Address, Networks, StrKey, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  ContractCodeLruCache,
  DEFAULT_RPC_URLS,
  buildContractCodeLedgerKey,
  buildContractInstanceLedgerKey,
  buildExecutableTagLedgerKey,
  bytesToHex,
  computeSacContractId,
  createSorobanRpcClient,
  fetchContractCode,
  hexToBytes,
  inferRpcUrl,
  resolveContractExecutable,
} from '../src/index.js';
import type { RawLedgerEntryResult, SorobanRpcClient } from '../src/index.js';

const CONTRACT_A = StrKey.encodeContract(new Uint8Array(32).fill(0x11));
const BEACON_OWNER = StrKey.encodeContract(new Uint8Array(32).fill(0x22));
const HASH_LIVE = 'aa'.repeat(32);
const HASH_OLD = 'bb'.repeat(32);

function makeInstanceEntryXdr(contractId: string, executable: xdr.ContractExecutable): string {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: Address.fromString(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable,
          storage: null,
        }),
      ),
    }),
  ).toXdr('base64');
}

function makeTagEntryXdr(owner: string, tag: string, wasmHashHex: string): string {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: Address.fromString(owner).toScAddress(),
      key: xdr.ScVal.scvExecutableTag(tag),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvBytes(hexToBytes(wasmHashHex)),
    }),
  ).toXdr('base64');
}

function makeCodeEntryXdr(wasmHashHex: string, code: Uint8Array): string {
  return xdr.LedgerEntryData.contractCode(
    new xdr.ContractCodeEntry({
      ext: xdr.ContractCodeEntryExt.v0(),
      hash: new xdr.Hash(hexToBytes(wasmHashHex)),
      code,
    }),
  ).toXdr('base64');
}

function makeMockRpcClient(entriesByKey: Record<string, string>, latestLedger = 500_000): SorobanRpcClient {
  return {
    rpcUrl: 'https://mock-rpc.local',
    getLedgerEntries: vi.fn(async (keys: xdr.LedgerKey[]) => {
      const entries: RawLedgerEntryResult[] = [];
      const byKey = new Map<string, RawLedgerEntryResult>();
      for (const k of keys) {
        const b64 = k.toXdr('base64');
        const valXdr = entriesByKey[b64];
        if (valXdr) {
          const item: RawLedgerEntryResult = { key: b64, xdr: valXdr };
          entries.push(item);
          byKey.set(b64, item);
        }
      }
      return { latestLedger, entries, byKey };
    }),
    simulateTransaction: vi.fn(async () => ({ latestLedger })),
  };
}

describe('rpc & resolver', () => {
  it('infers default Soroban RPC URLs from networkPassphrase', () => {
    expect(inferRpcUrl(Networks.PUBLIC)).toBe(DEFAULT_RPC_URLS[Networks.PUBLIC]);
    expect(inferRpcUrl(Networks.TESTNET)).toBe(DEFAULT_RPC_URLS[Networks.TESTNET]);
    expect(inferRpcUrl(Networks.TESTNET, 'https://custom.rpc')).toBe('https://custom.rpc');
    expect(() => inferRpcUrl('Unknown Custom Network')).toThrow();
  });

  it('sends batched getLedgerEntries and authMode: record via JSON-RPC', async () => {
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> };
      if (body.method === 'getLedgerEntries') {
        expect(body.params.keys).toEqual([k1.toXdr('base64')]);
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { latestLedger: 123, entries: [] } }),
          { status: 200 },
        );
      }
      expect(body.params.authMode).toBe('record');
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 2, result: { latestLedger: 124 } }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const client = createSorobanRpcClient({
      networkPassphrase: Networks.TESTNET,
      fetchFn: mockFetch,
    });
    const k1 = buildContractInstanceLedgerKey(CONTRACT_A);
    const res = await client.getLedgerEntries([k1, k1]); // deduped
    expect(res.latestLedger).toBe(123);
    const sim = await client.simulateTransaction('AAAA', { authMode: 'record' });
    expect(sim.latestLedger).toBe(124);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('resolves curated SAC assets offline with zero RPC calls', async () => {
    const xlmSac = computeSacContractId({ code: 'XLM', isNative: true }, Networks.TESTNET);
    const rpcClient = makeMockRpcClient({});
    const resolved = await resolveContractExecutable({
      contractId: xlmSac,
      networkPassphrase: Networks.TESTNET,
      rpcClient,
    });

    expect(resolved.kind).toBe('stellar_asset');
    expect(resolved.upgradeability).toBe('stellar_asset');
    expect(resolved.sacMetadata?.symbol).toBe('XLM');
    expect(resolved.stale).toBe(false);
    expect(rpcClient.getLedgerEntries).not.toHaveBeenCalled();
    await expect(resolveContractExecutable({
      contractId: xlmSac, networkPassphrase: Networks.TESTNET, rpcClient, requireInstance: true,
    })).rejects.toThrow(/not found/);
    expect(rpcClient.getLedgerEntries).toHaveBeenCalledOnce();
  });

  it('resolves direct Wasm executable and detects hash drift as stale', async () => {
    const instKey = buildContractInstanceLedgerKey(CONTRACT_A).toXdr('base64');
    const rpcClient = makeMockRpcClient({
      [instKey]: makeInstanceEntryXdr(
        CONTRACT_A,
        xdr.ContractExecutable.contractExecutableWasm(new xdr.Hash(hexToBytes(HASH_LIVE))),
      ),
    });

    const fresh = await resolveContractExecutable({
      contractId: CONTRACT_A,
      networkPassphrase: Networks.TESTNET,
      rpcClient,
      expectedWasmHash: HASH_LIVE,
    });
    expect(fresh.kind).toBe('wasm');
    expect(fresh.effectiveWasmHash).toBe(HASH_LIVE);
    expect(fresh.stale).toBe(false);
    expect(fresh.warnings).toHaveLength(0);

    const drifted = await resolveContractExecutable({
      contractId: CONTRACT_A,
      networkPassphrase: Networks.TESTNET,
      rpcClient,
      expectedWasmHash: HASH_OLD,
    });
    expect(drifted.stale).toBe(true);
    expect(drifted.warnings.some((w) => w.code === 'STALE_ATTESTATION')).toBe(true);
  });

  it('performs 2-step CAP-85 ExternalRef resolution and flags CAP85_FLEET_UPGRADEABLE', async () => {
    const instKey = buildContractInstanceLedgerKey(CONTRACT_A).toXdr('base64');
    const tagKey = buildExecutableTagLedgerKey(BEACON_OWNER, 'stable-v2').toXdr('base64');
    const rpcClient = makeMockRpcClient({
      [instKey]: makeInstanceEntryXdr(
        CONTRACT_A,
        xdr.ContractExecutable.contractExecutableExternalRef(
          new xdr.ContractExecutableExternalRef({
            executableOwner: Address.fromString(BEACON_OWNER).toScAddress(),
            tag: 'stable-v2',
          }),
        ),
      ),
      [tagKey]: makeTagEntryXdr(BEACON_OWNER, 'stable-v2', HASH_LIVE),
    });

    const resolved = await resolveContractExecutable({
      contractId: CONTRACT_A,
      networkPassphrase: Networks.TESTNET,
      rpcClient,
      expectedWasmHash: HASH_OLD,
    });

    expect(resolved.kind).toBe('external_ref');
    expect(resolved.effectiveWasmHash).toBe(HASH_LIVE);
    expect(resolved.upgradeability).toBe('cap85_fleet_upgradeable');
    expect(resolved.beacon).toEqual({
      executableOwner: BEACON_OWNER,
      tag: 'stable-v2',
      resolvedWasmHash: HASH_LIVE,
      metadataCode: 'CAP85_FLEET_UPGRADEABLE',
    });
    expect(resolved.stale).toBe(true);
    expect(resolved.warnings.map((w) => w.code)).toContain('CAP85_FLEET_UPGRADEABLE');
    expect(resolved.warnings.map((w) => w.code)).toContain('STALE_ATTESTATION');
  });

  it('caches immutable ContractCode bytes in LRU cache', async () => {
    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const realHash = bytesToHex(sha256(wasmBytes));
    const codeKey = buildContractCodeLedgerKey(realHash).toXdr('base64');
    const rpcClient = makeMockRpcClient({
      [codeKey]: makeCodeEntryXdr(realHash, wasmBytes),
    });
    const cache = new ContractCodeLruCache(2);

    const first = await fetchContractCode({
      wasmHash: realHash,
      networkPassphrase: Networks.TESTNET,
      rpcClient,
      cache,
    });
    expect(first.fromCache).toBe(false);
    expect(first.wasmBytes).toEqual(wasmBytes);

    const second = await fetchContractCode({
      wasmHash: realHash,
      networkPassphrase: Networks.TESTNET,
      rpcClient,
      cache,
    });
    expect(second.fromCache).toBe(true);
    expect(rpcClient.getLedgerEntries).toHaveBeenCalledTimes(1);

    // LRU eviction check
    cache.set('cc'.repeat(32), new Uint8Array([1]));
    cache.set('dd'.repeat(32), new Uint8Array([2]));
    expect(cache.size).toBe(2);
    expect(cache.has(realHash)).toBe(false);
  });
});
