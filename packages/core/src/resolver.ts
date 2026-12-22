import { Address, xdr } from '@stellar/stellar-sdk';
import { bytesToHex, hexToBytes, toUint8Array } from './bytes.js';
import { createSorobanRpcClient } from './rpc.js';
import { resolveVerifiedSacAsset } from './sac.js';
import type {
  Cap85BeaconInfo,
  PaneWarning,
  ResolvedContractExecutable,
  SorobanRpcClient,
} from './types.js';
import { scAddressToStrKey } from './xdr.js';

export const DEFAULT_CONTRACT_CODE_LRU_CAPACITY = 64;

/**
 * In-memory LRU cache for immutable `ContractCode` Wasm bytes keyed by 64-hex Wasm hash.
 */
export class ContractCodeLruCache {
  private readonly store = new Map<string, Uint8Array>();

  constructor(private readonly maxEntries: number = DEFAULT_CONTRACT_CODE_LRU_CAPACITY) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('ContractCodeLruCache maxEntries must be a positive integer.');
    }
  }

  get(wasmHash: string): Uint8Array | null {
    const key = wasmHash.toLowerCase();
    const hit = this.store.get(key);
    if (!hit) return null;
    // Refresh recency
    this.store.delete(key);
    this.store.set(key, hit);
    return hit;
  }

  set(wasmHash: string, wasmBytes: Uint8Array): void {
    const key = wasmHash.toLowerCase();
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, toUint8Array(wasmBytes));
  }

  has(wasmHash: string): boolean {
    return this.store.has(wasmHash.toLowerCase());
  }

  get size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }
}

export const defaultContractCodeCache = new ContractCodeLruCache();

/**
 * Builds the persistent `LedgerKey` for a contract's `ContractInstance` entry.
 */
export function buildContractInstanceLedgerKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

/**
 * Builds the persistent `LedgerKey` for a CAP-85 `SCV_EXECUTABLE_TAG(tag)` entry on the beacon owner.
 */
export function buildExecutableTagLedgerKey(
  executableOwner: xdr.ScAddress | string,
  tag: string,
): xdr.LedgerKey {
  const ownerScAddr =
    typeof executableOwner === 'string'
      ? Address.fromString(executableOwner).toScAddress()
      : executableOwner;
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: ownerScAddr,
      key: xdr.ScVal.scvExecutableTag(tag),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

/**
 * Builds the `LedgerKey` for immutable `ContractCode` by 32-byte Wasm hash.
 */
export function buildContractCodeLedgerKey(wasmHash: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({
      hash: new xdr.Hash(hexToBytes(wasmHash)),
    }),
  );
}

export interface ResolveContractExecutableOptions {
  contractId: string;
  networkPassphrase: string;
  rpcUrl?: string;
  rpcClient?: SorobanRpcClient;
  fetchFn?: typeof fetch;
  expectedWasmHash?: string;
  extraSacAssets?: Array<{ code: string; issuer?: string; isNative?: boolean }>;
}

function extractWasmHashFromTagVal(val: xdr.ScVal): string | null {
  if (val.type === 'scvBytes') {
    const bytes = toUint8Array(val.bytes.toBytes());
    if (bytes.length === 32) {
      return bytesToHex(bytes).toLowerCase();
    }
  }
  if (val.type === 'scvContractInstance') {
    const exec = val.instance.executable;
    if (exec.type === 'contractExecutableWasm') {
      return bytesToHex(exec.wasmHash.toBytes()).toLowerCase();
    }
  }
  return null;
}

/**
 * Resolves a contract's §4.1 effective executable:
 *  1. Offline curated/supplied SAC verification first (zero RPC).
 *  2. `getLedgerEntries` for `ContractInstance` -> `Wasm(hash)` | `StellarAsset` |
 *     two-step CAP-85 `ExternalRef({ executableOwner, tag }) -> SCV_EXECUTABLE_TAG(tag) -> effectiveWasmHash`.
 *  3. Detects hash drift against `expectedWasmHash` (`stale: true`, `STALE_ATTESTATION`)
 *     and annotates CAP-85 beacons with `CAP85_FLEET_UPGRADEABLE`.
 */
export async function resolveContractExecutable(
  options: ResolveContractExecutableOptions,
): Promise<ResolvedContractExecutable> {
  const {
    contractId,
    networkPassphrase,
    rpcUrl,
    fetchFn,
    expectedWasmHash,
    extraSacAssets,
  } = options;

  // 1. Offline SAC verification first
  const sacMeta = resolveVerifiedSacAsset(contractId, networkPassphrase, extraSacAssets);
  if (sacMeta) {
    return {
      contractId,
      kind: 'stellar_asset',
      sacMetadata: sacMeta,
      upgradeability: 'stellar_asset',
      stale: false,
      expectedWasmHash: expectedWasmHash?.toLowerCase(),
      warnings: [],
    };
  }

  const client =
    options.rpcClient ?? createSorobanRpcClient({ rpcUrl, networkPassphrase, fetchFn });

  const instanceKey = buildContractInstanceLedgerKey(contractId);
  const instanceKeyB64 = instanceKey.toXdr('base64');
  const instanceResp = await client.getLedgerEntries([instanceKey]);
  const rawInstance = instanceResp.byKey.get(instanceKeyB64);

  if (!rawInstance) {
    throw new Error(`ContractInstance not found on-chain for contract ${contractId}.`);
  }

  const entryData = xdr.LedgerEntryData.fromXdr(rawInstance.xdr, 'base64');
  if (entryData.type !== 'contractData') {
    throw new Error(`Unexpected ledger entry type "${entryData.type}" for ContractInstance.`);
  }

  const instanceVal = entryData.contractData.val;
  if (instanceVal.type !== 'scvContractInstance') {
    throw new Error(`Expected scvContractInstance, got "${instanceVal.type}".`);
  }

  const executable = instanceVal.instance.executable;
  const warnings: PaneWarning[] = [];
  let latestLedger = instanceResp.latestLedger;

  if (executable.type === 'contractExecutableStellarAsset') {
    return {
      contractId,
      kind: 'stellar_asset',
      upgradeability: 'stellar_asset',
      latestLedger,
      stale: false,
      expectedWasmHash: expectedWasmHash?.toLowerCase(),
      warnings,
    };
  }

  let effectiveWasmHash: string;
  let kind: ResolvedContractExecutable['kind'];
  let upgradeability: ResolvedContractExecutable['upgradeability'];
  let beacon: Cap85BeaconInfo | undefined;

  if (executable.type === 'contractExecutableWasm') {
    effectiveWasmHash = bytesToHex(executable.wasmHash.toBytes()).toLowerCase();
    kind = 'wasm';
    upgradeability = 'upgradeable';
  } else if (executable.type === 'contractExecutableExternalRef') {
    const extRef = executable.externalRef;
    const ownerStr = scAddressToStrKey(extRef.executableOwner);
    const tag = extRef.tag.toString();

    // Step 2: Query owner persistent SCV_EXECUTABLE_TAG(tag)
    const tagKey = buildExecutableTagLedgerKey(extRef.executableOwner, tag);
    const tagKeyB64 = tagKey.toXdr('base64');
    const tagResp = await client.getLedgerEntries([tagKey]);
    if (tagResp.latestLedger > latestLedger) {
      latestLedger = tagResp.latestLedger;
    }

    const rawTag = tagResp.byKey.get(tagKeyB64);
    if (!rawTag) {
      throw new Error(
        `CAP-85 ExternalRef target tag "${tag}" not found on beacon owner ${ownerStr}.`,
      );
    }

    const tagEntry = xdr.LedgerEntryData.fromXdr(rawTag.xdr, 'base64');
    if (tagEntry.type !== 'contractData') {
      throw new Error(`Unexpected ledger entry type "${tagEntry.type}" for CAP-85 executable tag.`);
    }

    const resolvedHash = extractWasmHashFromTagVal(tagEntry.contractData.val);
    if (!resolvedHash) {
      throw new Error(
        `CAP-85 executable tag "${tag}" on ${ownerStr} did not contain a 32-byte Wasm hash.`,
      );
    }

    effectiveWasmHash = resolvedHash;
    kind = 'external_ref';
    upgradeability = 'cap85_fleet_upgradeable';
    beacon = {
      executableOwner: ownerStr,
      tag,
      resolvedWasmHash: effectiveWasmHash,
      metadataCode: 'CAP85_FLEET_UPGRADEABLE',
    };
    warnings.push({
      code: 'CAP85_FLEET_UPGRADEABLE',
      severity: 'INFO',
      message: `Contract uses CAP-85 ExternalRef beacon ${ownerStr} (tag "${tag}"); fleet upgrades can change executable code without modifying this instance.`,
      details: {
        executableOwner: ownerStr,
        tag,
        resolvedWasmHash: effectiveWasmHash,
      },
    });
  } else {
    throw new Error(`Unsupported ContractExecutable type: ${String((executable as { type?: string }).type)}`);
  }

  const normalizedExpected = expectedWasmHash?.toLowerCase();
  const stale = Boolean(normalizedExpected && effectiveWasmHash !== normalizedExpected);
  if (stale && normalizedExpected) {
    warnings.push({
      code: 'STALE_ATTESTATION',
      severity: 'MEDIUM',
      message: `Contract executable hash drifted from expected ${normalizedExpected} to live ${effectiveWasmHash}.`,
      details: {
        expectedWasmHash: normalizedExpected,
        effectiveWasmHash,
        contractId,
      },
    });
  }

  return {
    contractId,
    kind,
    effectiveWasmHash,
    beacon,
    upgradeability,
    latestLedger,
    stale,
    expectedWasmHash: normalizedExpected,
    warnings,
  };
}

export interface FetchContractCodeOptions {
  wasmHash: string;
  networkPassphrase: string;
  rpcUrl?: string;
  rpcClient?: SorobanRpcClient;
  fetchFn?: typeof fetch;
  cache?: ContractCodeLruCache;
}

/**
 * Fetches immutable `ContractCode` Wasm bytes by 64-hex hash, using an in-memory LRU cache.
 */
export async function fetchContractCode(options: FetchContractCodeOptions): Promise<{
  wasmBytes: Uint8Array;
  fromCache: boolean;
  latestLedger?: number;
}> {
  const {
    wasmHash,
    networkPassphrase,
    rpcUrl,
    fetchFn,
    cache = defaultContractCodeCache,
  } = options;
  const normalizedHash = wasmHash.toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedHash)) {
    throw new Error(`Invalid Wasm hash: ${wasmHash}`);
  }

  const cached = cache.get(normalizedHash);
  if (cached) {
    return { wasmBytes: cached, fromCache: true };
  }

  const client =
    options.rpcClient ?? createSorobanRpcClient({ rpcUrl, networkPassphrase, fetchFn });
  const key = buildContractCodeLedgerKey(normalizedHash);
  const keyB64 = key.toXdr('base64');
  const resp = await client.getLedgerEntries([key]);
  const rawEntry = resp.byKey.get(keyB64);
  if (!rawEntry) {
    throw new Error(`ContractCode not found on-chain for Wasm hash ${normalizedHash}.`);
  }

  const data = xdr.LedgerEntryData.fromXdr(rawEntry.xdr, 'base64');
  if (data.type !== 'contractCode') {
    throw new Error(`Unexpected ledger entry type "${data.type}" for ContractCode.`);
  }

  const wasmBytes = toUint8Array(data.contractCode.code);
  cache.set(normalizedHash, wasmBytes);
  return {
    wasmBytes,
    fromCache: false,
    latestLedger: resp.latestLedger,
  };
}
