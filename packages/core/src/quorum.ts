import { Address, xdr } from '@stellar/stellar-sdk';
import { hexToBytes } from './bytes.js';
import { createSorobanRpcClient } from './rpc.js';
import { decodeAttestationScVal, decodeBoolScVal } from './soroban-attestation.js';
import type {
  CheckQuorumOptions,
  CuratorVote,
  OnChainAttestation,
  QuorumReport,
  RawLedgerEntryResult,
} from './types.js';
import { scAddressToStrKey } from './xdr.js';

export const DEFAULT_MAX_ROTATION_HOPS = 8;

/**
 * Builds the persistent `LedgerKey` for `pane-registry` `DataKey::Attestation(wasm_hash, curator)`.
 */
export function buildRegistryAttestationKey(
  registryContractId: string,
  wasmHash: string,
  curator: string,
): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(registryContractId).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol('Attestation'),
        xdr.ScVal.scvBytes(hexToBytes(wasmHash)),
        Address.fromString(curator).toScVal(),
      ]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

/**
 * Builds the persistent `LedgerKey` for `pane-registry` `DataKey::RevokedHash(curator, descriptor_sha256)`.
 */
export function buildRegistryRevokedHashKey(
  registryContractId: string,
  curator: string,
  descriptorSha256: string,
): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(registryContractId).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol('RevokedHash'),
        Address.fromString(curator).toScVal(),
        xdr.ScVal.scvBytes(hexToBytes(descriptorSha256)),
      ]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

/**
 * Builds the persistent `LedgerKey` for `pane-registry` `DataKey::RotatedTo(curator)`.
 */
export function buildRegistryRotatedToKey(
  registryContractId: string,
  curator: string,
): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(registryContractId).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol('RotatedTo'),
        Address.fromString(curator).toScVal(),
      ]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

function decodeContractDataVal(entry: RawLedgerEntryResult | undefined): xdr.ScVal | null {
  if (!entry) return null;
  try {
    const data = xdr.LedgerEntryData.fromXdr(entry.xdr, 'base64');
    if (data.type !== 'contractData') return null;
    return data.contractData.val;
  } catch {
    return null;
  }
}

function decodeRotatedToAddress(val: xdr.ScVal | null): string | null {
  if (!val || val.type !== 'scvAddress') return null;
  return scAddressToStrKey(val.address);
}

interface CuratorRawState {
  attestation: OnChainAttestation | null;
  revokedHash: boolean;
  rotatedTo: string | null;
}

/**
 * Multi-curator quorum & 1-veto revocation engine against `pane-registry`.
 *
 * Uses a single batched `getLedgerEntries` call across `{C_1..C_N}` (plus batched
 * follow-up hops only if `RotatedTo` pointers exist, up to `maxRotationHops` = 8).
 *
 * Enforces strict precedence:
 *   1. **1-veto revocation** (any curator or rotated ancestor has `revoked === true` or `RevokedHash === true`)
 *   2. **Digest mismatch** (any curator attests a different `descriptor_sha256` for this `wasmHash`)
 *   3. **M-of-N distinct curator quorum** (`verifiedCount >= threshold`)
 */
export async function checkQuorum(options: CheckQuorumOptions): Promise<QuorumReport> {
  const {
    wasmHash,
    descriptorSha256,
    curators,
    registryContractId,
    networkPassphrase,
    rpcUrl,
    fetchFn,
    maxRotationHops = DEFAULT_MAX_ROTATION_HOPS,
  } = options;

  const normalizedWasm = wasmHash.toLowerCase();
  const expectedSha256 = descriptorSha256.toLowerCase();
  const uniqueConfigured = Array.from(new Set(curators));
  const threshold = options.threshold ?? Math.max(1, uniqueConfigured.length);

  if (uniqueConfigured.length === 0) {
    return {
      status: 'unverified',
      threshold,
      totalCurators: 0,
      verifiedCount: 0,
      expectedSha256,
      votes: [],
    };
  }

  const client =
    options.rpcClient ?? createSorobanRpcClient({ rpcUrl, networkPassphrase, fetchFn });

  const stateByCurator = new Map<string, CuratorRawState>();
  let latestLedger = 0;

  async function fetchBatchForCurators(batch: string[]): Promise<void> {
    const toFetch = batch.filter((c) => !stateByCurator.has(c));
    if (toFetch.length === 0) return;

    const keys: xdr.LedgerKey[] = [];
    const keyMap = new Map<string, { attKey: string; revKey: string; rotKey: string }>();

    for (const curator of toFetch) {
      const att = buildRegistryAttestationKey(registryContractId, normalizedWasm, curator);
      const rev = buildRegistryRevokedHashKey(registryContractId, curator, expectedSha256);
      const rot = buildRegistryRotatedToKey(registryContractId, curator);
      keys.push(att, rev, rot);
      keyMap.set(curator, {
        attKey: att.toXdr('base64'),
        revKey: rev.toXdr('base64'),
        rotKey: rot.toXdr('base64'),
      });
    }

    const resp = await client.getLedgerEntries(keys);
    if (resp.latestLedger > latestLedger) {
      latestLedger = resp.latestLedger;
    }

    for (const curator of toFetch) {
      const km = keyMap.get(curator)!;
      const attVal = decodeContractDataVal(resp.byKey.get(km.attKey));
      const revVal = decodeContractDataVal(resp.byKey.get(km.revKey));
      const rotVal = decodeContractDataVal(resp.byKey.get(km.rotKey));

      stateByCurator.set(curator, {
        attestation: decodeAttestationScVal(attVal, normalizedWasm, curator),
        revokedHash: decodeBoolScVal(revVal),
        rotatedTo: decodeRotatedToAddress(rotVal),
      });
    }
  }

  // Round 0: Single batched getLedgerEntries across all configured curators
  await fetchBatchForCurators(uniqueConfigured);

  // Follow RotatedTo pointers up to maxRotationHops (default 8) in batched rounds
  const chains = new Map<string, string[]>();
  for (const c of uniqueConfigured) {
    chains.set(c, [c]);
  }

  for (let hop = 0; hop < maxRotationHops; hop++) {
    const nextFrontier = new Set<string>();
    for (const chain of chains.values()) {
      const tail = chain[chain.length - 1]!;
      const st = stateByCurator.get(tail);
      if (st?.rotatedTo && !chain.includes(st.rotatedTo)) {
        nextFrontier.add(st.rotatedTo);
      }
    }
    if (nextFrontier.size === 0) break;

    await fetchBatchForCurators(Array.from(nextFrontier));

    for (const chain of chains.values()) {
      const tail = chain[chain.length - 1]!;
      const st = stateByCurator.get(tail);
      if (st?.rotatedTo && !chain.includes(st.rotatedTo)) {
        chain.push(st.rotatedTo);
      }
    }
  }

  // Evaluate each configured curator along its rotation chain
  const votes: CuratorVote[] = [];
  let revokingCurator: string | undefined;
  let revokingLedger: number | undefined;
  let mismatchCurator: string | undefined;
  let mismatchActualSha256: string | undefined;
  const verifiedActiveCurators = new Set<string>();

  for (const configuredCurator of uniqueConfigured) {
    const rotationChain = chains.get(configuredCurator) ?? [configuredCurator];
    const activeCurator = rotationChain[rotationChain.length - 1]!;

    // Check revocation across the ENTIRE rotation chain (original curator or any rotated key)
    let revokedFound = false;
    let revokedAtt: OnChainAttestation | undefined;
    let revokedBy: string | undefined;
    let revokedHashFlag = false;

    for (const member of rotationChain) {
      const st = stateByCurator.get(member);
      if (!st) continue;
      if (st.revokedHash || st.attestation?.revoked === true) {
        revokedFound = true;
        revokedAtt = st.attestation ?? undefined;
        revokedBy = member;
        revokedHashFlag = st.revokedHash;
        break;
      }
    }

    if (revokedFound) {
      if (!revokingCurator) {
        revokingCurator = revokedBy;
        revokingLedger = revokedAtt?.ledger;
      }
      votes.push({
        configuredCurator,
        activeCurator,
        rotationChain,
        status: 'revoked',
        attestation: revokedAtt,
        revokedHash: revokedHashFlag,
        ledger: revokedAtt?.ledger,
      });
      continue;
    }

    // Look up active attestation (prefer activeCurator, fall back to most recent rotated ancestor)
    let effectiveAtt: OnChainAttestation | null = null;
    for (let i = rotationChain.length - 1; i >= 0; i--) {
      const st = stateByCurator.get(rotationChain[i]!);
      if (st?.attestation) {
        effectiveAtt = st.attestation;
        break;
      }
    }

    if (!effectiveAtt) {
      votes.push({
        configuredCurator,
        activeCurator,
        rotationChain,
        status: 'missing',
      });
      continue;
    }

    const actualHex = effectiveAtt.descriptorSha256.toLowerCase();
    if (actualHex !== expectedSha256) {
      if (!mismatchCurator) {
        mismatchCurator = activeCurator;
        mismatchActualSha256 = actualHex;
      }
      votes.push({
        configuredCurator,
        activeCurator,
        rotationChain,
        status: 'mismatch',
        attestation: effectiveAtt,
        ledger: effectiveAtt.ledger,
      });
      continue;
    }

    verifiedActiveCurators.add(activeCurator);
    votes.push({
      configuredCurator,
      activeCurator,
      rotationChain,
      status: 'verified',
      attestation: effectiveAtt,
      ledger: effectiveAtt.ledger,
    });
  }

  const verifiedCount = verifiedActiveCurators.size;

  // Strict precedence: 1-veto revocation -> digest mismatch -> M-of-N distinct curator quorum
  if (revokingCurator) {
    return {
      status: 'revoked',
      threshold,
      totalCurators: uniqueConfigured.length,
      verifiedCount,
      revokingCurator,
      revokingLedger,
      expectedSha256,
      votes,
      latestLedger: latestLedger || undefined,
    };
  }

  if (mismatchCurator) {
    return {
      status: 'mismatch',
      threshold,
      totalCurators: uniqueConfigured.length,
      verifiedCount,
      mismatchCurator,
      expectedSha256,
      actualSha256: mismatchActualSha256,
      votes,
      latestLedger: latestLedger || undefined,
    };
  }

  if (verifiedCount >= threshold) {
    return {
      status: 'verified',
      threshold,
      totalCurators: uniqueConfigured.length,
      verifiedCount,
      expectedSha256,
      actualSha256: expectedSha256,
      votes,
      latestLedger: latestLedger || undefined,
    };
  }

  return {
    status: 'unverified',
    threshold,
    totalCurators: uniqueConfigured.length,
    verifiedCount,
    expectedSha256,
    votes,
    latestLedger: latestLedger || undefined,
  };
}
