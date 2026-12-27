import type {
  AttestationProvider,
  AttestationVerificationResult,
  OnChainAttestation,
} from './types.js';

export const DEFAULT_ATTESTATION_CACHE_TTL_MS = 12_000; // 10-15s per brief
export const DEFAULT_ATTESTATION_CACHE_MAX_ENTRIES = 1024;

function cacheExpiry(now: number, ttl: number): number {
  if (!Number.isFinite(now) || !Number.isFinite(ttl) || ttl < 0 || !Number.isFinite(now + ttl)) {
    throw new RangeError('Invalid attestation cache time or lifetime.');
  }
  return now + ttl;
}

interface CacheEntry {
  expiresAt: number;
  result: AttestationVerificationResult;
}

/**
 * Short-lived TTL cache for on-chain attestation lookups so live revocation flips
 * are reflected immediately when `skipCache: true` or after the 10-15s TTL.
 */
export class AttestationCache {
  private readonly maxEntries: number;
  private readonly store = new Map<string, CacheEntry>();
  /** M7: Provider-owned WeakMap stores so short-lived providers are garbage-collected cleanly. */
  private providerStores = new WeakMap<AttestationProvider, Map<string, CacheEntry>>();

  constructor(maxEntries: number = DEFAULT_ATTESTATION_CACHE_MAX_ENTRIES) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('AttestationCache maxEntries must be a positive integer');
    }
    this.maxEntries = maxEntries;
  }

  private enforceMapCapacity(map: Map<string, CacheEntry>, key: string, now: number): void {
    if (map.has(key)) {
      map.delete(key);
      return;
    }
    if (map.size >= this.maxEntries) {
      for (const [k, entry] of map) {
        if (now >= entry.expiresAt) {
          map.delete(k);
        }
      }
    }
    while (map.size >= this.maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  get(key: string, now: number = Date.now()): AttestationVerificationResult | null {
    cacheExpiry(now, 0);
    const entry = this.store.get(key);
    if (!entry) return null;
    if (now >= entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return { ...entry.result, fromCache: true };
  }

  set(
    key: string,
    result: AttestationVerificationResult,
    ttlMs: number = DEFAULT_ATTESTATION_CACHE_TTL_MS,
    now: number = Date.now(),
  ): void {
    const expiresAt = cacheExpiry(now, ttlMs);
    this.enforceMapCapacity(this.store, key, now);
    this.store.set(key, {
      expiresAt,
      result: { ...result, fromCache: false },
    });
  }

  getForProvider(
    provider: AttestationProvider,
    key: string,
    now: number = Date.now(),
  ): AttestationVerificationResult | null {
    const map = this.providerStores.get(provider);
    if (!map) return null;
    cacheExpiry(now, 0);
    const entry = map.get(key);
    if (!entry) return null;
    if (now >= entry.expiresAt) {
      map.delete(key);
      return null;
    }
    return { ...entry.result, fromCache: true };
  }

  setForProvider(
    provider: AttestationProvider,
    key: string,
    result: AttestationVerificationResult,
    ttlMs: number = DEFAULT_ATTESTATION_CACHE_TTL_MS,
    now: number = Date.now(),
  ): void {
    let map = this.providerStores.get(provider);
    if (!map) {
      map = new Map<string, CacheEntry>();
      this.providerStores.set(provider, map);
    }
    const expiresAt = cacheExpiry(now, ttlMs);
    this.enforceMapCapacity(map, key, now);
    map.set(key, {
      expiresAt,
      result: { ...result, fromCache: false },
    });
  }

  get size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
    this.providerStores = new WeakMap<AttestationProvider, Map<string, CacheEntry>>();
  }
}

export const defaultAttestationCache = new AttestationCache();

export interface VerifyAttestationOptions {
  wasmHash: string;
  descriptorSha256: string;
  provider: AttestationProvider;
  /** Curators to query on-chain (checked in order; trusted curators prioritized). */
  curators: string[];
  /** Curators whose active matching attestations earn green TRUSTED_ATTESTATION. */
  trustedCurators: string[];
  /** Optional cache scope (e.g., networkPassphrase + registryContractId) to prevent cross-network collisions (M7). */
  cacheScope?: string;
  cache?: AttestationCache;
  cacheTtlMs?: number;
  skipCache?: boolean;
  now?: number;
}

/**
 * Verifies a descriptor against the on-chain `pane-registry` attestation layer:
 * Only allowlisted curators can veto a descriptor, even in single-curator discovery.
 * - `revoked === true` or `is_hash_revoked === true` -> `REVOKED_DESCRIPTOR` (force §6 raw fallback)
 * - `descriptor_sha256` mismatch -> `DESCRIPTOR_HASH_MISMATCH` (force §6 raw fallback)
 * - Active + hash match + curator in `trustedCurators` -> `TRUSTED_ATTESTATION`
 * - Active + hash match + curator NOT in allowlist -> `ATTESTED_UNTRUSTED_CURATOR`
 * - Not found -> `UNATTESTED_DESCRIPTOR` (renderable)
 */
export async function verifyAttestation(
  opts: VerifyAttestationOptions,
): Promise<AttestationVerificationResult> {
  const {
    wasmHash,
    descriptorSha256,
    provider,
    curators,
    trustedCurators,
    cache = defaultAttestationCache,
    cacheTtlMs = DEFAULT_ATTESTATION_CACHE_TTL_MS,
    skipCache = false,
    now = Date.now(),
  } = opts;

  cacheExpiry(now, cacheTtlMs);
  const expectedHex = descriptorSha256.toLowerCase();
  const trustedSet = new Set(trustedCurators);
  // M7: Scope cache entries inside a provider-owned WeakMap (plus explicit/provider scope string)
  // so distinct providers are isolated and short-lived providers never leak into a global Map.
  const scopeParts = [opts.cacheScope, provider.cacheScope].filter(Boolean);
  const scopePrefix = scopeParts.length > 0 ? `${scopeParts.join('|')}:` : '';
  const cacheKey = `${scopePrefix}${wasmHash.toLowerCase()}:${expectedHex}:${curators.join(',')}:${trustedCurators.join(',')}`;

  if (!skipCache) {
    const cached = cache.getForProvider(provider, cacheKey, now);
    if (cached) return cached;
  }

  // Evaluate ALL trusted curators before returning TRUSTED_ATTESTATION so 1-veto revocation always wins (M7).
  const orderedCurators = [
    ...curators.filter((c) => trustedSet.has(c)),
    ...curators.filter((c) => !trustedSet.has(c)),
  ];

  let trustedMatch: { curator: string; attestation: OnChainAttestation } | null = null;
  let untrustedMatch: { curator: string; attestation: OnChainAttestation } | null = null;
  let hashMismatch: { curator: string; attestation: OnChainAttestation } | null = null;
  let lookupFailed = false;
  let rpcError: unknown;

  for (const curator of orderedCurators) {
    const [record, veto] = await Promise.allSettled([
      Promise.resolve().then(() => provider.getAttestation(wasmHash, curator)),
      Promise.resolve().then(() => provider.isHashRevoked(curator, expectedHex)),
    ]);
    const value = record.status === 'fulfilled' ? record.value : null;
    const validRecord = value === null || Boolean(value && value.curator === curator &&
      typeof value.wasmHash === 'string' && value.wasmHash.toLowerCase() === wasmHash.toLowerCase() &&
      typeof value.descriptorSha256 === 'string' && /^[a-f0-9]{64}$/i.test(value.descriptorSha256) &&
      typeof value.uri === 'string' && typeof value.revoked === 'boolean' &&
      Number.isSafeInteger(value.ledger) && value.ledger > 0 && value.ledger <= 0xffffffff);
    const attestation = validRecord ? value : null;
    const hashRevoked = veto.status === 'fulfilled' && veto.value === true;
    if (trustedSet.has(curator) && (record.status === 'rejected' || veto.status === 'rejected' ||
        typeof veto.value !== 'boolean' || !validRecord)) {
      lookupFailed = true;
      rpcError = record.status === 'rejected' ? record.reason :
        veto.status === 'rejected' ? veto.reason : 'Malformed registry response';
    }

    // Permanent revoked-hash blocklist check (M1 RevokedHashKey)
    if (hashRevoked || value?.revoked === true) {
      if (!trustedSet.has(curator)) continue;
      const result: AttestationVerificationResult = {
        state: 'REVOKED_DESCRIPTOR',
        forceRawFallback: true,
        curator,
        attestation: attestation ?? undefined,
        expectedSha256: expectedHex,
        actualSha256: attestation?.descriptorSha256.toLowerCase(),
        fromCache: false,
        reason: hashRevoked
          ? `Descriptor hash ${expectedHex} is permanently revoked by curator ${curator}.`
          : `Attestation for wasm ${wasmHash} by curator ${curator} has been revoked.`,
      };
      cache.setForProvider(provider, cacheKey, result, cacheTtlMs, now);
      return result;
    }

    if (!attestation) {
      continue;
    }

    const actualHex = attestation.descriptorSha256.toLowerCase();
    if (actualHex !== expectedHex) {
      if (trustedSet.has(curator) && !hashMismatch) {
        hashMismatch = { curator, attestation };
      }
      continue;
    }

    // Active + hash match: defer returning TRUSTED_ATTESTATION until all trusted curators are evaluated (M7)
    if (trustedSet.has(curator)) {
      if (!trustedMatch) {
        trustedMatch = { curator, attestation };
      }
      continue;
    }

    if (!untrustedMatch) {
      untrustedMatch = { curator, attestation };
    }
  }

  if (hashMismatch) {
    const result: AttestationVerificationResult = {
      state: 'DESCRIPTOR_HASH_MISMATCH',
      forceRawFallback: true,
      curator: hashMismatch.curator,
      attestation: hashMismatch.attestation,
      expectedSha256: expectedHex,
      actualSha256: hashMismatch.attestation.descriptorSha256.toLowerCase(),
      fromCache: false,
      reason: `On-chain descriptor_sha256 (${hashMismatch.attestation.descriptorSha256}) does not match descriptor bytes (${expectedHex}).`,
    };
    cache.setForProvider(provider, cacheKey, result, cacheTtlMs, now);
    return result;
  }

  // M7: Do not return TRUSTED_ATTESTATION if any trusted curator lookup failed via RPC
  if (lookupFailed) {
    return {
      state: 'UNATTESTED_DESCRIPTOR',
      forceRawFallback: false,
      expectedSha256: expectedHex,
      fromCache: false,
      reason: `Trusted curator lookup failed: ${rpcError instanceof Error ? rpcError.message : String(rpcError)}`,
    };
  }

  if (trustedMatch) {
    const result: AttestationVerificationResult = {
      state: 'TRUSTED_ATTESTATION',
      forceRawFallback: false,
      curator: trustedMatch.curator,
      attestation: trustedMatch.attestation,
      expectedSha256: expectedHex,
      actualSha256: trustedMatch.attestation.descriptorSha256.toLowerCase(),
      fromCache: false,
    };
    cache.setForProvider(provider, cacheKey, result, cacheTtlMs, now);
    return result;
  }

  if (untrustedMatch) {
    const result: AttestationVerificationResult = {
      state: 'ATTESTED_UNTRUSTED_CURATOR',
      forceRawFallback: false,
      curator: untrustedMatch.curator,
      attestation: untrustedMatch.attestation,
      expectedSha256: expectedHex,
      actualSha256: untrustedMatch.attestation.descriptorSha256.toLowerCase(),
      fromCache: false,
      reason: `Attested by ${untrustedMatch.curator}, who is not in the trusted curator allowlist.`,
    };
    cache.setForProvider(provider, cacheKey, result, cacheTtlMs, now);
    return result;
  }

  const result: AttestationVerificationResult = {
    state: 'UNATTESTED_DESCRIPTOR',
    forceRawFallback: false,
    expectedSha256: expectedHex,
    fromCache: false,
  };
  cache.setForProvider(provider, cacheKey, result, cacheTtlMs, now);
  return result;
}
