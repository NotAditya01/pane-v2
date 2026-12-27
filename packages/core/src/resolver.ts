import { sha256 } from '@noble/hashes/sha2';
import { Address, xdr } from '@stellar/stellar-sdk';
import { bytesToHex, hexToBytes, toUint8Array } from './bytes.js';
import { createSorobanRpcClient, isValidLedgerRange, isValidPositiveLedger } from './rpc.js';
import { resolveVerifiedSacAsset } from './sac.js';
import type {
  Cap85BeaconInfo,
  GetLedgerEntriesResponse,
  PaneWarning,
  ResolvedContractExecutable,
  SorobanRpcClient,
} from './types.js';
import { scAddressToStrKey } from './xdr.js';

export const DEFAULT_CONTRACT_CODE_LRU_CAPACITY = 64;

/**
 * In-memory LRU cache for immutable `ContractCode` Wasm bytes keyed by 64-hex Wasm hash.
 * Copies bytes on both insertion and retrieval so callers cannot mutate cached entries (M2).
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
    // Refresh recency and return a defensive copy
    this.store.delete(key);
    this.store.set(key, hit);
    return new Uint8Array(hit);
  }

  set(wasmHash: string, wasmBytes: Uint8Array): void {
    const key = wasmHash.toLowerCase();
    const copy = new Uint8Array(toUint8Array(wasmBytes));
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, copy);
  }

  delete(wasmHash: string): boolean {
    return this.store.delete(wasmHash.toLowerCase());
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
 * Accepts raw `XdrString` / `Uint8Array` or `string` to preserve exact raw tag bytes (H7).
 */
export function buildExecutableTagLedgerKey(
  executableOwner: xdr.ScAddress | string,
  tag: string | Uint8Array | xdr.XdrString,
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

function formatTagForDisplay(tag: xdr.XdrString): string {
  const bytes = toUint8Array(tag.bytes);
  let printable = true;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b < 0x20 || b > 0x7e) {
      printable = false;
      break;
    }
  }
  return printable ? tag.toString() : `0x${bytesToHex(bytes)}`;
}

export class LedgerEntryNotFound extends Error {}

export interface ResolveContractExecutableOptions {
  /** Require network evidence even for locally recognized asset contracts. */
  requireInstance?: boolean;
  contractId: string;
  networkPassphrase: string;
  rpcUrl?: string;
  rpcClient?: SorobanRpcClient;
  fetchFn?: typeof fetch;
  expectedWasmHash?: string;
  extraSacAssets?: Array<{ code: string; issuer?: string; isNative?: boolean }>;
}

/**
 * CAP-85 specifies persistent 32-byte `scvBytes` for `SCV_EXECUTABLE_TAG` entries (H7).
 */
function extractWasmHashFromTagVal(val: xdr.ScVal): string | null {
  if (val.type === 'scvBytes') {
    const bytes = toUint8Array(val.bytes.toBytes());
    if (bytes.length === 32) {
      return bytesToHex(bytes).toLowerCase();
    }
  }
  return null;
}

/**
 * H9: Extracts strict minLedger provenance from a getLedgerEntries response.
 * Never replaces an explicit `minLedger: 0` with `latestLedger`, and rejects inverted bounds (`minLedger > latestLedger`).
 */
function resolveResponseMinLedger(resp: GetLedgerEntriesResponse): number {
  if (!isValidPositiveLedger(resp.latestLedger)) {
    return 0;
  }
  if (resp.minLedger === undefined) {
    return resp.latestLedger;
  }
  return isValidLedgerRange(resp.minLedger, resp.latestLedger) ? resp.minLedger : 0;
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
  if (sacMeta && !options.requireInstance) {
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
    throw new LedgerEntryNotFound(`ContractInstance not found on-chain for contract ${contractId}.`);
  }

  const entryData = xdr.LedgerEntryData.fromXdr(rawInstance.xdr, 'base64');
  if (entryData.type !== 'contractData') {
    throw new Error(`Unexpected ledger entry type "${entryData.type}" for ContractInstance.`);
  }

  // Validate decoded identity and durability match requested contract & instance key (H6/M3)
  if (
    scAddressToStrKey(entryData.contractData.contract) !== contractId ||
    entryData.contractData.key.type !== 'scvLedgerKeyContractInstance' ||
    entryData.contractData.durability !== xdr.ContractDataDurability.persistent
  ) {
    throw new Error(`ContractInstance ledger entry identity mismatch for ${contractId}.`);
  }

  const instanceVal = entryData.contractData.val;
  if (instanceVal.type !== 'scvContractInstance') {
    throw new Error(`Expected scvContractInstance, got "${instanceVal.type}".`);
  }

  const executable = instanceVal.instance.executable;
  const warnings: PaneWarning[] = [];
  const instMax = isValidPositiveLedger(instanceResp.latestLedger)
    ? instanceResp.latestLedger
    : 0;
  const instMin = resolveResponseMinLedger(instanceResp);
  let latestLedger = instMax;
  let minLedger = instMin;

  if (executable.type === 'contractExecutableStellarAsset') {
    return {
      contractId,
      kind: 'stellar_asset',
      upgradeability: 'stellar_asset',
      latestLedger,
      minLedger,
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
    // H7: CAP-85 requires an owner contract address (C...)
    if (extRef.executableOwner.type !== 'scAddressTypeContract') {
      throw new Error(
        `CAP-85 ExternalRef executableOwner must be a contract address, got "${extRef.executableOwner.type}".`,
      );
    }
    const ownerStr = scAddressToStrKey(extRef.executableOwner);
    const displayTag = formatTagForDisplay(extRef.tag);

    // Step 2: Pass raw extRef.tag directly without lossy UTF-8 string conversion (H7)
    const tagKey = buildExecutableTagLedgerKey(extRef.executableOwner, extRef.tag);
    const tagKeyB64 = tagKey.toXdr('base64');
    const tagResp = await client.getLedgerEntries([tagKey]);
    const tagMax = isValidPositiveLedger(tagResp.latestLedger) ? tagResp.latestLedger : 0;
    const tagMin = resolveResponseMinLedger(tagResp);
    if (tagMax > latestLedger) {
      latestLedger = tagMax;
    }
    if (!isValidPositiveLedger(tagMin) || !isValidPositiveLedger(minLedger)) {
      minLedger = 0;
    } else if (tagMin < minLedger) {
      minLedger = tagMin;
    }

    const rawTag = tagResp.byKey.get(tagKeyB64);
    if (!rawTag) {
      throw new Error(
        `CAP-85 ExternalRef target tag "${displayTag}" not found on beacon owner ${ownerStr}.`,
      );
    }

    const tagEntry = xdr.LedgerEntryData.fromXdr(rawTag.xdr, 'base64');
    if (tagEntry.type !== 'contractData') {
      throw new Error(`Unexpected ledger entry type "${tagEntry.type}" for CAP-85 executable tag.`);
    }

    // Validate decoded tag entry identity matches owner + exact raw tag bytes
    if (
      scAddressToStrKey(tagEntry.contractData.contract) !== ownerStr ||
      tagEntry.contractData.durability !== xdr.ContractDataDurability.persistent ||
      tagEntry.contractData.key.type !== 'scvExecutableTag' ||
      bytesToHex(toUint8Array(tagEntry.contractData.key.executableTag.bytes)) !==
        bytesToHex(toUint8Array(extRef.tag.bytes))
    ) {
      throw new Error(
        `CAP-85 executable tag ledger entry identity mismatch for owner ${ownerStr}.`,
      );
    }

    const resolvedHash = extractWasmHashFromTagVal(tagEntry.contractData.val);
    if (!resolvedHash) {
      throw new Error(
        `CAP-85 executable tag "${displayTag}" on ${ownerStr} did not contain a 32-byte scvBytes Wasm hash.`,
      );
    }

    effectiveWasmHash = resolvedHash;
    kind = 'external_ref';
    upgradeability = 'cap85_fleet_upgradeable';
    beacon = {
      executableOwner: ownerStr,
      tag: displayTag,
      resolvedWasmHash: effectiveWasmHash,
      metadataCode: 'CAP85_FLEET_UPGRADEABLE',
    };
    warnings.push({
      code: 'CAP85_FLEET_UPGRADEABLE',
      severity: 'INFO',
      message: `Contract uses CAP-85 ExternalRef beacon ${ownerStr} (tag "${displayTag}"); fleet upgrades can change executable code without modifying this instance.`,
      details: {
        executableOwner: ownerStr,
        tag: displayTag,
        resolvedWasmHash: effectiveWasmHash,
      },
    });
  } else {
    throw new Error(
      `Unsupported ContractExecutable type: ${String((executable as { type?: string }).type)}`,
    );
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
    minLedger,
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
 * Fetches immutable `ContractCode` Wasm bytes by 64-hex hash, verifying BOTH
 * ledger hash and SHA-256 content integrity before caching (M2).
 */
export async function fetchContractCode(options: FetchContractCodeOptions): Promise<{
  wasmBytes: Uint8Array;
  fromCache: boolean;
  latestLedger?: number;
  minLedger?: number;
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
    // Re-verify cached bytes integrity; evict if somehow corrupted
    if (bytesToHex(sha256(cached)).toLowerCase() === normalizedHash) {
      return { wasmBytes: cached, fromCache: true };
    }
    cache.delete(normalizedHash);
  }

  const client =
    options.rpcClient ?? createSorobanRpcClient({ rpcUrl, networkPassphrase, fetchFn });
  const key = buildContractCodeLedgerKey(normalizedHash);
  const keyB64 = key.toXdr('base64');
  const resp = await client.getLedgerEntries([key]);
  const rawEntry = resp.byKey.get(keyB64);
  if (!rawEntry) {
    throw new LedgerEntryNotFound(`ContractCode not found on-chain for Wasm hash ${normalizedHash}.`);
  }

  const data = xdr.LedgerEntryData.fromXdr(rawEntry.xdr, 'base64');
  if (data.type !== 'contractCode') {
    throw new Error(`Unexpected ledger entry type "${data.type}" for ContractCode.`);
  }

  // M2: Verify returned ledger hash matches requested hash
  const entryHash = bytesToHex(toUint8Array(data.contractCode.hash.toBytes())).toLowerCase();
  if (entryHash !== normalizedHash) {
    throw new Error(
      `ContractCode ledger hash mismatch: expected ${normalizedHash}, got ${entryHash}.`,
    );
  }

  const wasmBytes = new Uint8Array(toUint8Array(data.contractCode.code));
  // M2: Verify SHA-256 content hash before caching
  const actualHash = bytesToHex(sha256(wasmBytes)).toLowerCase();
  if (actualHash !== normalizedHash) {
    throw new Error(
      `ContractCode SHA-256 content mismatch: expected ${normalizedHash}, got ${actualHash}.`,
    );
  }

  // H9: Only insert into cache AFTER confirming valid ledger range (minLedger <= latestLedger).
  // A response with latestLedger: 0 or minLedger: 0 or inverted bounds MUST NOT populate the cache!
  const codeMax = isValidPositiveLedger(resp.latestLedger) ? resp.latestLedger : 0;
  const codeMin = resolveResponseMinLedger(resp);
  if (isValidLedgerRange(codeMin, codeMax)) {
    cache.set(normalizedHash, wasmBytes);
  }

  return {
    wasmBytes: new Uint8Array(wasmBytes),
    fromCache: false,
    latestLedger: codeMax,
    minLedger: codeMin,
  };
}
