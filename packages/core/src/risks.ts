import type { RiskFlag, RiskFlagCode, RiskSeverity } from './types.js';

export const INFINITE_ALLOWANCE_THRESHOLD = 2n ** 120n;
/** Default ~30 days at ~5s per Stellar ledger. */
export const DEFAULT_DISTANT_EXPIRY_LEDGERS = 518_400;

export function makeRiskFlag(
  code: RiskFlagCode,
  severity: RiskSeverity,
  message: string,
  details?: Record<string, unknown>,
): RiskFlag {
  return details ? { code, severity, message, details } : { code, severity, message };
}

export function isInfiniteAllowance(amount: bigint): boolean {
  return amount >= INFINITE_ALLOWANCE_THRESHOLD;
}

export function isDistantExpiryLedger(
  expirationLedger: number | bigint,
  currentLedger: number,
  thresholdLedgers: number = DEFAULT_DISTANT_EXPIRY_LEDGERS,
): boolean {
  if (typeof expirationLedger === 'bigint') {
    if (!Number.isFinite(currentLedger) || !Number.isFinite(thresholdLedgers)) {
      return false;
    }
    const base = BigInt(Math.trunc(currentLedger)) + BigInt(Math.trunc(thresholdLedgers));
    return expirationLedger > base;
  }
  return expirationLedger > currentLedger + thresholdLedgers;
}

export function checkInfiniteAllowanceFlag(
  amount: bigint,
  context: { contractId: string; functionName: string; label?: string },
): RiskFlag | null {
  if (!isInfiniteAllowance(amount)) return null;
  return makeRiskFlag(
    'INFINITE_ALLOWANCE',
    'HIGH',
    `Unlimited or near-infinite token allowance detected (${amount.toString(10)} >= 2^120).`,
    {
      contractId: context.contractId,
      functionName: context.functionName,
      label: context.label,
      amount: amount.toString(10),
    },
  );
}

export function checkDistantExpiryFlag(
  expirationLedger: number | bigint,
  currentLedger: number | undefined,
  thresholdLedgers: number = DEFAULT_DISTANT_EXPIRY_LEDGERS,
  context?: { source: 'credentials' | 'field'; label?: string },
): RiskFlag | null {
  if (currentLedger === undefined) return null;
  if (!isDistantExpiryLedger(expirationLedger, currentLedger, thresholdLedgers)) {
    return null;
  }
  if (typeof expirationLedger === 'bigint') {
    const currentBig = BigInt(Math.trunc(currentLedger));
    const deltaBig = expirationLedger - currentBig;
    const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
    const minSafe = BigInt(Number.MIN_SAFE_INTEGER);
    const expDetail: number | string =
      expirationLedger >= minSafe && expirationLedger <= maxSafe
        ? Number(expirationLedger)
        : expirationLedger.toString(10);
    const deltaDetail: number | string =
      deltaBig >= minSafe && deltaBig <= maxSafe
        ? Number(deltaBig)
        : deltaBig.toString(10);
    return makeRiskFlag(
      'DISTANT_EXPIRY',
      'MEDIUM',
      `Expiration ledger ${expirationLedger.toString(10)} is ${deltaBig.toString(10)} ledgers beyond current ledger ${currentLedger} (threshold ${thresholdLedgers}).`,
      {
        expirationLedger: expDetail,
        currentLedger,
        deltaLedgers: deltaDetail,
        thresholdLedgers,
        source: context?.source,
        label: context?.label,
      },
    );
  }
  const delta = expirationLedger - currentLedger;
  return makeRiskFlag(
    'DISTANT_EXPIRY',
    'MEDIUM',
    `Expiration ledger ${expirationLedger} is ${delta} ledgers beyond current ledger ${currentLedger} (threshold ${thresholdLedgers}).`,
    {
      expirationLedger,
      currentLedger,
      deltaLedgers: delta,
      thresholdLedgers,
      source: context?.source,
      label: context?.label,
    },
  );
}

export function authMismatchFreighter2196Flag(details: {
  contractId: string;
  functionName: string;
  expectedAuthorizer?: string;
  actualAuthArg?: string;
  reason: string;
}): RiskFlag {
  return makeRiskFlag(
    'AUTH_MISMATCH_FREIGHTER_2196',
    'HIGH',
    `Authorization node mismatch (possible require_auth_for_args / freighter#2196 trap): ${details.reason}`,
    details,
  );
}

export function legacyAuthCredentialsFlag(details: {
  authorizer?: string;
  signatureExpirationLedger?: number;
  rootOnlyRuleApplied: boolean;
}): RiskFlag {
  return makeRiskFlag(
    'LEGACY_AUTH_CREDENTIALS',
    'MEDIUM',
    'Legacy SOROBAN_CREDENTIALS_ADDRESS does not bind the authorizing address in the signature payload (§5.2 root-only rule applies).',
    details,
  );
}

export function nonAsciiTokenSymbolFlag(details: {
  contractId: string;
  rawSymbol: string;
}): RiskFlag {
  return makeRiskFlag(
    'NON_ASCII_TOKEN_SYMBOL',
    'HIGH',
    `Token symbol for ${details.contractId} violates printable ASCII rule (§3.1); invocation forced to raw fallback.`,
    details,
  );
}

export function tokenMetadataConflictFlag(details: {
  contractId: string;
  curatedDecimals: number;
  liveDecimals: number;
}): RiskFlag {
  return makeRiskFlag(
    'TOKEN_METADATA_CONFLICT',
    'HIGH',
    `Conflicting token decimals for ${details.contractId} (curated=${details.curatedDecimals} vs live=${details.liveDecimals}); check failure per §3.1.`,
    details,
  );
}

export function revokedDescriptorFlag(details: {
  wasmHash: string;
  curator?: string;
  descriptorSha256: string;
  reason?: string;
}): RiskFlag {
  return makeRiskFlag(
    'REVOKED_DESCRIPTOR',
    'HIGH',
    details.reason ?? 'Descriptor has been revoked on-chain; forced §6 raw fallback.',
    details,
  );
}

export function descriptorHashMismatchFlag(details: {
  wasmHash: string;
  curator?: string;
  expectedSha256: string;
  actualSha256?: string;
  reason?: string;
}): RiskFlag {
  return makeRiskFlag(
    'DESCRIPTOR_HASH_MISMATCH',
    'HIGH',
    details.reason ?? 'On-chain descriptor_sha256 does not match descriptor bytes; forced §6 raw fallback.',
    details,
  );
}

function canonicalizeForKey(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return { $bigint: value.toString(10) };
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeForKey);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const out: Record<string, unknown> = {};
    for (const k of sortedKeys) {
      const v = record[k];
      if (v !== undefined) {
        out[k] = canonicalizeForKey(v);
      }
    }
    return out;
  }
  return value;
}

/**
 * Deduplicates risk flags by (code, message, canonical details) while preserving insertion order.
 */
export function dedupeRiskFlags(flags: RiskFlag[]): RiskFlag[] {
  const seen = new Set<string>();
  const out: RiskFlag[] = [];
  for (const flag of flags) {
    const detailsKey =
      flag.details !== undefined ? JSON.stringify(canonicalizeForKey(flag.details)) : '';
    const key = `${flag.code}::${flag.message}::${detailsKey}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(flag);
    }
  }
  return out;
}
