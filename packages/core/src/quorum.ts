import { Address, xdr } from '@stellar/stellar-sdk';
import { hexToBytes } from './bytes.js';
import { createSorobanRpcClient, indexLedgerEntries, InvalidLedgerResponse, isValidLedgerRange, isValidPositiveLedger } from './rpc.js';
import { decodeAttestationScVal } from './soroban-attestation.js';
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

/**
 * Builds the persistent `LedgerKey` for `pane-registry` `DataKey::RotatedAt(curator)`.
 */
export function buildRegistryRotatedAtKey(
  registryContractId: string,
  curator: string,
): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(registryContractId).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol('RotatedAt'),
        Address.fromString(curator).toScVal(),
      ]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

type DecodedEntryResult =
  | { state: 'absent' }
  | { state: 'ok'; val: xdr.ScVal }
  | { state: 'malformed' };

function decodeContractDataValStrict(
  entry: RawLedgerEntryResult | undefined,
  expectedKey: xdr.LedgerKey,
): DecodedEntryResult {
  if (!entry) return { state: 'absent' };
  try {
    const data = xdr.LedgerEntryData.fromXdr(entry.xdr, 'base64');
    if (data.type !== 'contractData' || expectedKey.type !== 'contractData') {
      return { state: 'malformed' };
    }
    // Validate decoded ledger entry identity matches requested key (H6)
    const actualContract = scAddressToStrKey(data.contractData.contract);
    const expectedContract = scAddressToStrKey(expectedKey.contractData.contract);
    if (actualContract !== expectedContract) {
      return { state: 'malformed' };
    }
    if (data.contractData.key.toXdr('base64') !== expectedKey.contractData.key.toXdr('base64')) {
      return { state: 'malformed' };
    }
    // H6: Enforce exact durability match (reject temporary entries under a persistent registry key)
    if (data.contractData.durability !== expectedKey.contractData.durability) {
      return { state: 'malformed' };
    }
    return { state: 'ok', val: data.contractData.val };
  } catch {
    return { state: 'malformed' };
  }
}

interface CuratorRawState {
  attestation: OnChainAttestation | null;
  revokedHash: boolean;
  rotatedTo: string | null;
  rotatedAt: number | null;
  malformed: boolean;
}

/**
 * Multi-curator quorum & 1-veto revocation engine against `pane-registry`.
 *
 * Uses a single batched `getLedgerEntries` call across `{C_1..C_N}` (plus batched
 * follow-up hops only if `RotatedTo` pointers exist, up to `maxRotationHops` <= 8).
 *
 * Enforces strict precedence:
 *   1. **1-veto revocation** (any curator or rotated ancestor has `revoked === true` or `RevokedHash === true`)
 *   2. **Digest mismatch** (any curator attests a different `descriptor_sha256` for this `wasmHash`)
 *   3. **Fail-closed on malformed / indeterminate rotation** (cycles, >8 hops, malformed XDR)
 *   4. **M-of-N distinct curator quorum** (`verifiedCount >= threshold`)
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

  // M1: Validate maxRotationHops in [1, DEFAULT_MAX_ROTATION_HOPS]
  if (
    !Number.isInteger(maxRotationHops) ||
    maxRotationHops < 1 ||
    maxRotationHops > DEFAULT_MAX_ROTATION_HOPS
  ) {
    throw new RangeError(
      `maxRotationHops must be an integer between 1 and ${DEFAULT_MAX_ROTATION_HOPS}, got ${maxRotationHops}.`,
    );
  }

  if (uniqueConfigured.length === 0) {
    const threshold = options.threshold ?? 1;
    if (!Number.isSafeInteger(threshold) || threshold < 1) {
      throw new RangeError(`Quorum threshold must be a positive safe integer, got ${threshold}.`);
    }
    return {
      status: 'unverified',
      threshold,
      totalCurators: 0,
      verifiedCount: 0,
      expectedSha256,
      votes: [],
    };
  }

  // M1: Require safe integer threshold in [1, distinctCuratorCount]
  const threshold = options.threshold ?? uniqueConfigured.length;
  if (
    !Number.isSafeInteger(threshold) ||
    threshold < 1 ||
    threshold > uniqueConfigured.length
  ) {
    throw new RangeError(
      `Quorum threshold must be a safe integer between 1 and ${uniqueConfigured.length}, got ${threshold}.`,
    );
  }

  const client =
    options.rpcClient ?? createSorobanRpcClient({ rpcUrl, networkPassphrase, fetchFn });

  const stateByCurator = new Map<string, CuratorRawState>();
  let latestLedger = 0;
  let minLedger = 0;
  let hasInvalidLedger = false;

  async function fetchBatchForCurators(batch: string[]): Promise<void> {
    const toFetch = batch.filter((c) => !stateByCurator.has(c));
    if (toFetch.length === 0) return;

    const keys: xdr.LedgerKey[] = [];
    const keyMap = new Map<
      string,
      {
        attKey: xdr.LedgerKey;
        attB64: string;
        revKey: xdr.LedgerKey;
        revB64: string;
        rotKey: xdr.LedgerKey;
        rotB64: string;
        rotAtKey: xdr.LedgerKey;
        rotAtB64: string;
      }
    >();

    for (const curator of toFetch) {
      const attKey = buildRegistryAttestationKey(registryContractId, normalizedWasm, curator);
      const revKey = buildRegistryRevokedHashKey(registryContractId, curator, expectedSha256);
      const rotKey = buildRegistryRotatedToKey(registryContractId, curator);
      const rotAtKey = buildRegistryRotatedAtKey(registryContractId, curator);
      keys.push(attKey, revKey, rotKey, rotAtKey);
      keyMap.set(curator, {
        attKey,
        attB64: attKey.toXdr('base64'),
        revKey,
        revB64: revKey.toXdr('base64'),
        rotKey,
        rotB64: rotKey.toXdr('base64'),
        rotAtKey,
        rotAtB64: rotAtKey.toXdr('base64'),
      });
    }

    let resp: Awaited<ReturnType<typeof client.getLedgerEntries>>;
    try {
      resp = await client.getLedgerEntries(keys);
      const index = indexLedgerEntries(keys.map(k => k.toXdr('base64')), resp?.entries);
      if (!(resp.byKey instanceof Map) || index.size !== resp.byKey.size ||
          [...index].some(([key, entry]) => {
            const indexed = resp.byKey.get(key);
            return indexed?.key !== key || indexed.xdr !== entry.xdr ||
              indexed.observedLedger !== entry.observedLedger;
          })) {
        throw new InvalidLedgerResponse('Ledger index disagrees with raw entries.');
      }
    } catch (error) {
      if (!(error instanceof InvalidLedgerResponse)) throw error;
      for (const curator of toFetch) {
        stateByCurator.set(curator, {
          attestation: null, revokedHash: false, rotatedTo: null, rotatedAt: null, malformed: true,
        });
      }
      return;
    }
    const respMax = isValidPositiveLedger(resp.latestLedger) ? resp.latestLedger : 0;
    const respMin =
      resp.minLedger !== undefined
        ? isValidPositiveLedger(resp.minLedger)
          ? resp.minLedger
          : 0
        : respMax;
    if (!isValidLedgerRange(respMin, respMax)) {
      hasInvalidLedger = true;
    } else {
      if (respMax > latestLedger) {
        latestLedger = respMax;
      }
      if (minLedger === 0 || respMin < minLedger) {
        minLedger = respMin;
      }
    }

    function observedBy(key: string, ledger: number): boolean {
      const observed = resp.byKey.get(key)?.observedLedger ?? respMin;
      return isValidPositiveLedger(observed) && observed <= respMax &&
        observed >= respMin && ledger > 0 && ledger <= observed;
    }

    for (const curator of toFetch) {
      const km = keyMap.get(curator)!;
      const attEntry = decodeContractDataValStrict(resp.byKey.get(km.attB64), km.attKey);
      const revEntry = decodeContractDataValStrict(resp.byKey.get(km.revB64), km.revKey);
      const rotEntry = decodeContractDataValStrict(resp.byKey.get(km.rotB64), km.rotKey);
      const rotAtEntry = decodeContractDataValStrict(resp.byKey.get(km.rotAtB64), km.rotAtKey);

      let malformed =
        attEntry.state === 'malformed' ||
        revEntry.state === 'malformed' ||
        rotEntry.state === 'malformed' ||
        rotAtEntry.state === 'malformed';

      let attestation: OnChainAttestation | null = null;
      if (attEntry.state === 'ok') {
        attestation = decodeAttestationScVal(attEntry.val, normalizedWasm, curator);
        if (!attestation || !observedBy(km.attB64, attestation.ledger)) {
          malformed = true;
        }
      }

      let revokedHash = false;
      if (revEntry.state === 'ok') {
        if (revEntry.val.type === 'scvBool') {
          revokedHash = revEntry.val.b;
        } else {
          // H6: Malformed RevokedHash entry MUST fail closed, never silently false!
          malformed = true;
        }
      }

      let rotatedTo: string | null = null;
      if (rotEntry.state === 'ok') {
        if (rotEntry.val.type === 'scvAddress') {
          rotatedTo = scAddressToStrKey(rotEntry.val.address);
        } else {
          malformed = true;
        }
      }

      let rotatedAt: number | null = null;
      if (rotAtEntry.state === 'ok') {
        if (rotAtEntry.val.type === 'scvU32' && observedBy(km.rotAtB64, rotAtEntry.val.u32)) {
          rotatedAt = rotAtEntry.val.u32;
        } else {
          malformed = true;
        }
      }

      // H6: Inconsistent rotation metadata (RotatedAt without RotatedTo) must fail closed as indeterminate/malformed
      if (rotatedAt !== null && rotatedTo === null) {
        malformed = true;
      }

      stateByCurator.set(curator, {
        attestation,
        revokedHash,
        rotatedTo,
        rotatedAt,
        malformed,
      });
    }
  }

  // Round 0: Single batched getLedgerEntries across all configured curators
  await fetchBatchForCurators(uniqueConfigured);

  // Follow RotatedTo pointers up to maxRotationHops (default 8) in batched rounds
  const chains = new Map<string, string[]>();
  const chainCycle = new Set<string>();
  const chainExhausted = new Set<string>();

  for (const c of uniqueConfigured) {
    chains.set(c, [c]);
  }

  for (let hop = 0; hop < maxRotationHops; hop++) {
    const nextFrontier = new Set<string>();
    for (const [configured, chain] of chains.entries()) {
      if (chainCycle.has(configured)) continue;
      const tail = chain[chain.length - 1]!;
      const st = stateByCurator.get(tail);
      if (st?.rotatedTo) {
        if (chain.includes(st.rotatedTo)) {
          chainCycle.add(configured);
        } else {
          nextFrontier.add(st.rotatedTo);
        }
      }
    }
    if (nextFrontier.size === 0) break;

    await fetchBatchForCurators(Array.from(nextFrontier));

    for (const [configured, chain] of chains.entries()) {
      if (chainCycle.has(configured)) continue;
      const tail = chain[chain.length - 1]!;
      const st = stateByCurator.get(tail);
      if (st?.rotatedTo) {
        if (chain.includes(st.rotatedTo)) {
          chainCycle.add(configured);
        } else {
          chain.push(st.rotatedTo);
        }
      }
    }
  }

  // H1: After maxRotationHops, check if any chain's tail STILL has a forward RotatedTo pointer!
  for (const [configured, chain] of chains.entries()) {
    const tail = chain[chain.length - 1]!;
    const st = stateByCurator.get(tail);
    if (st?.rotatedTo) {
      if (chain.includes(st.rotatedTo)) {
        chainCycle.add(configured);
      } else {
        chainExhausted.add(configured);
      }
    }
  }

  // Evaluate each configured curator along its rotation chain
  const votes: CuratorVote[] = [];
  let revokingCurator: string | undefined;
  let revokingLedger: number | undefined;
  let mismatchCurator: string | undefined;
  let mismatchActualSha256: string | undefined;
  let hasMalformedOrIndeterminate = false;
  const verifiedActiveCurators = new Set<string>();

  for (const configuredCurator of uniqueConfigured) {
    const rotationChain = chains.get(configuredCurator) ?? [configuredCurator];
    const activeCurator = rotationChain[rotationChain.length - 1]!;

    // 1. Check revocation across the ENTIRE rotation chain first (1-veto always wins)
    let revokedFound = false;
    let revokedAtt: OnChainAttestation | undefined;
    let revokedBy: string | undefined;
    let revokedHashFlag = false;
    let revokedLedger: number | undefined;

    for (const member of rotationChain) {
      const st = stateByCurator.get(member);
      if (!st) continue;
      if (st.revokedHash || st.attestation?.revoked === true) {
        revokedFound = true;
        revokedAtt = st.attestation ?? undefined;
        revokedBy = member;
        revokedHashFlag = st.revokedHash;
        // L3: Only report revokingLedger from a matching revoked attestation!
        if (
          st.attestation?.revoked === true &&
          st.attestation.descriptorSha256.toLowerCase() === expectedSha256
        ) {
          revokedLedger = st.attestation.ledger;
        }
        break;
      }
    }

    if (revokedFound) {
      if (!revokingCurator) {
        revokingCurator = revokedBy;
        revokingLedger = revokedLedger;
      }
      votes.push({
        configuredCurator,
        activeCurator,
        rotationChain,
        status: 'revoked',
        attestation: revokedAtt,
        revokedHash: revokedHashFlag,
        ledger: revokedLedger,
      });
      continue;
    }

    // 2. Check malformed XDR along the chain (H6)
    const chainHasMalformed = rotationChain.some((m) => stateByCurator.get(m)?.malformed);
    if (chainHasMalformed) {
      hasMalformedOrIndeterminate = true;
      votes.push({
        configuredCurator,
        activeCurator,
        rotationChain,
        status: 'malformed',
      });
      continue;
    }

    // 3. Check unresolved rotation (cycle or >maxRotationHops) (H1)
    if (chainCycle.has(configuredCurator) || chainExhausted.has(configuredCurator)) {
      hasMalformedOrIndeterminate = true;
      votes.push({
        configuredCurator,
        activeCurator,
        rotationChain,
        status: 'indeterminate',
      });
      continue;
    }

    // 4. C1: Never attribute a post-rotation attestation from a retired key to activeCurator!
    // Prefer active terminal curator's own attestation; only fall back to a retired ancestor's
    // historical attestation if its rotation ledger is known AND att.ledger < rotatedAt.
    let effectiveAtt: OnChainAttestation | null = null;
    const activeState = stateByCurator.get(activeCurator);
    if (activeState?.attestation) {
      effectiveAtt = activeState.attestation;
    } else {
      for (let i = rotationChain.length - 2; i >= 0; i--) {
        const st = stateByCurator.get(rotationChain[i]!);
        if (st?.attestation && st.rotatedAt !== null && st.attestation.ledger < st.rotatedAt) {
          effectiveAtt = st.attestation;
          break;
        }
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

  // Strict precedence: 1-veto revocation -> digest mismatch -> malformed/indeterminate -> M-of-N quorum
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
      minLedger: minLedger || undefined,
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
      minLedger: minLedger || undefined,
    };
  }

  const finalMinLedger = hasInvalidLedger ? 0 : minLedger || undefined;

  if (hasMalformedOrIndeterminate || hasInvalidLedger) {
    return {
      status: 'unverified',
      threshold,
      totalCurators: uniqueConfigured.length,
      verifiedCount,
      expectedSha256,
      votes,
      latestLedger: latestLedger || undefined,
      minLedger: finalMinLedger,
      indeterminate: true,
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
      minLedger: finalMinLedger,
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
    minLedger: finalMinLedger,
  };
}
