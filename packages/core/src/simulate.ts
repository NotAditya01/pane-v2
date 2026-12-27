import { StrKey, xdr } from '@stellar/stellar-sdk';
import { bytesToHex, bytesToUtf8, toUint8Array } from './bytes.js';
import { decodeToMuxedIdMap } from './cap84.js';
import { formatAmount } from './format.js';
import { buildContractInstanceLedgerKey } from './resolver.js';
import {
  DEFAULT_DISTANT_EXPIRY_LEDGERS,
  authMismatchFreighter2196Flag,
  checkDistantExpiryFlag,
  checkInfiniteAllowanceFlag,
} from './risks.js';
import { createSorobanRpcClient, isValidLedgerRange, isValidPositiveLedger } from './rpc.js';
import { resolveVerifiedSacAsset } from './sac.js';
import type {
  BalanceDelta,
  DecodedAuthEntry,
  DecodedAuthInvocation,
  DecodedMuxedRecipient,
  DecodedRawArg,
  DeclaredCallRef,
  PaneWarning,
  RawSimulateStateChange,
  SimulateDiffOptions,
  SimulateDiffResult,
  SimulatedAuthNode,
  SorobanRpcClient,
  UnexpectedCall,
  VerifiedEvent,
} from './types.js';
import { assertPreimageNetwork, decodeAuthEntries, decodeXdr, formatScValRaw, scAddressToStrKey, scValToBigIntSafe } from './xdr.js';

/**
 * Privileged Soroban contract methods that MUST NOT be silently invoked inside
 * a simulation auth tree without explicit declaration.
 */
export const PRIVILEGED_AUTH_FUNCTIONS: ReadonlySet<string> = new Set([
  'approve',
  'transfer_from',
  'burn',
  'clawback',
  'set_admin',
  'update_current_contract_wasm',
  'update_current_contract_executable_ref',
]);

type ParsedLedgerEntryData =
  | { state: 'absent' }
  | { state: 'ok'; data: xdr.LedgerEntryData }
  | { state: 'malformed' };

function isValidRestorePreamble(
  value: unknown,
): value is { minResourceFee: string; transactionData: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    Object.prototype.hasOwnProperty.call(candidate, 'minResourceFee') &&
    Object.prototype.hasOwnProperty.call(candidate, 'transactionData') &&
    typeof candidate.minResourceFee === 'string' &&
    typeof candidate.transactionData === 'string'
  );
}

function parseLedgerEntryDataStrict(
  b64: string | null | undefined,
): ParsedLedgerEntryData {
  if (b64 === null || b64 === undefined || b64 === '') {
    return { state: 'absent' };
  }
  try {
    return { state: 'ok', data: xdr.LedgerEntry.fromXdr(b64, 'base64').data };
  } catch {
    try {
      return { state: 'ok', data: xdr.LedgerEntryData.fromXdr(b64, 'base64') };
    } catch {
      return { state: 'malformed' };
    }
  }
}

function accountIdToStrKey(accountId: xdr.PublicKey): string {
  return StrKey.encodeEd25519PublicKey(toUint8Array(accountId.ed25519.toBytes()));
}

function trimAssetCode(raw: Uint8Array): string {
  let end = raw.length;
  while (end > 0 && raw[end - 1] === 0) {
    end--;
  }
  return bytesToUtf8(raw.subarray(0, end));
}

function extractTrustlineAssetInfo(asset: xdr.TrustLineAsset): {
  asset: string;
  symbol?: string;
  issuer?: string;
  isNative: boolean;
} {
  if (asset.type === 'assetTypeCreditAlphanum4') {
    const code = trimAssetCode(toUint8Array(asset.alphaNum4.assetCode.toBytes()));
    const issuer = accountIdToStrKey(asset.alphaNum4.issuer);
    // M4: Credit trustlines are NEVER native, even if their code is "XLM".
    return { asset: `${code}:${issuer}`, symbol: code, issuer, isNative: false };
  }
  if (asset.type === 'assetTypeCreditAlphanum12') {
    const code = trimAssetCode(toUint8Array(asset.alphaNum12.assetCode.toBytes()));
    const issuer = accountIdToStrKey(asset.alphaNum12.issuer);
    return { asset: `${code}:${issuer}`, symbol: code, issuer, isNative: false };
  }
  if (asset.type === 'assetTypeNative') {
    return { asset: 'XLM', symbol: 'XLM', isNative: true };
  }
  return { asset: asset.type, isNative: false };
}

/**
 * Checks whether a ContractData entry is a SAC `Balance(Address)` key,
 * returning its canonical `amount: i128` or flagging a non-canonical value shape (H6).
 */
function inspectSacBalanceEntry(data: xdr.LedgerEntryData | null):
  | { kind: 'none' }
  | { kind: 'ok'; contractId: string; holder: string; amount: bigint }
  | { kind: 'malformed'; contractId: string; reason: string } {
  if (!data || data.type !== 'contractData') return { kind: 'none' };
  const cd = data.contractData;
  const key = cd.key;
  if (key.type !== 'scvVec' || !key.vec || key.vec.length !== 2) return { kind: 'none' };
  const [tag, addrVal] = key.vec;
  if (!tag || tag.type !== 'scvSymbol' || tag.sym.toString() !== 'Balance') return { kind: 'none' };
  if (!addrVal || addrVal.type !== 'scvAddress') return { kind: 'none' };

  const contractId = scAddressToStrKey(cd.contract);
  const val = cd.val;
  if (val.type !== 'scvMap') {
    return { kind: 'malformed', contractId, reason: `Non-canonical SAC Balance value type "${val.type}" (expected scvMap).` };
  }

  let amount: bigint | null = null;
  for (const entry of val.map ?? []) {
    if (entry.key.type === 'scvSymbol' && entry.key.sym.toString() === 'amount') {
      if (entry.val.type !== 'scvI128') {
        return {
          kind: 'malformed',
          contractId,
          reason: `Non-canonical SAC Balance amount type "${entry.val.type}" (expected scvI128).`,
        };
      }
      amount = scValToBigIntSafe(entry.val);
      break;
    }
  }
  if (amount === null) {
    return { kind: 'malformed', contractId, reason: 'SAC Balance map is missing canonical "amount" i128 field.' };
  }

  return {
    kind: 'ok',
    contractId,
    holder: scAddressToStrKey(addrVal.address),
    amount,
  };
}

/**
 * H6: Strictly validates that `sc.key` is a valid, non-empty `xdr.LedgerKey` AND matches
 * every present side (`before` and `after`) identically. Never bypasses missing/invalid keys.
 */
function validateStateChangeKeyAndSides(
  scKeyB64: string,
  beforeData: xdr.LedgerEntryData | null,
  afterData: xdr.LedgerEntryData | null,
): string | null {
  if (!scKeyB64 || scKeyB64.trim().length === 0) {
    return 'StateChange is missing a valid LedgerKey XDR.';
  }
  let parsedKey: xdr.LedgerKey;
  try {
    parsedKey = xdr.LedgerKey.fromXdr(scKeyB64, 'base64');
  } catch {
    return 'StateChange contains malformed LedgerKey XDR.';
  }

  const checkSide = (side: xdr.LedgerEntryData, label: string): string | null => {
    if (parsedKey.type !== side.type) {
      return `StateChange ${label} entry type "${side.type}" does not match LedgerKey type "${parsedKey.type}".`;
    }
    if (parsedKey.type === 'account' && side.type === 'account') {
      if (
        accountIdToStrKey(parsedKey.account.accountId) !==
        accountIdToStrKey(side.account.accountId)
      ) {
        return `StateChange ${label} accountId does not match LedgerKey.`;
      }
    } else if (parsedKey.type === 'trustline' && side.type === 'trustline') {
      if (
        accountIdToStrKey(parsedKey.trustLine.accountId) !==
          accountIdToStrKey(side.trustLine.accountId) ||
        parsedKey.trustLine.asset.toXdr('base64') !== side.trustLine.asset.toXdr('base64')
      ) {
        return `StateChange ${label} trustline identity does not match LedgerKey.`;
      }
    } else if (parsedKey.type === 'contractData' && side.type === 'contractData') {
      if (
        scAddressToStrKey(parsedKey.contractData.contract) !==
          scAddressToStrKey(side.contractData.contract) ||
        parsedKey.contractData.key.toXdr('base64') !== side.contractData.key.toXdr('base64') ||
        parsedKey.contractData.durability !== side.contractData.durability
      ) {
        return `StateChange ${label} contractData identity does not match LedgerKey.`;
      }
    }
    return null;
  };

  if (beforeData) {
    const err = checkSide(beforeData, 'before');
    if (err) return err;
  }
  if (afterData) {
    const err = checkSide(afterData, 'after');
    if (err) return err;
  }
  return null;
}

/**
 * H5: Detects contract upgrades directly from stateChanges[] (ContractInstance executable
 * mutation or CAP-85 SCV_EXECUTABLE_TAG mutation).
 */
function detectUpgradeFromStateChange(
  beforeData: xdr.LedgerEntryData | null,
  afterData: xdr.LedgerEntryData | null,
): { contractId: string; reason: string } | null {
  const sample = afterData ?? beforeData;
  if (!sample || sample.type !== 'contractData') return null;

  const contractId = scAddressToStrKey(sample.contractData.contract);
  const key = sample.contractData.key;

  // 1. ContractInstance executable changed
  if (key.type === 'scvLedgerKeyContractInstance') {
    const beforeExec =
      beforeData?.type === 'contractData' &&
      beforeData.contractData.val.type === 'scvContractInstance'
        ? beforeData.contractData.val.instance.executable.toXdr('base64')
        : null;
    const afterExec =
      afterData?.type === 'contractData' &&
      afterData.contractData.val.type === 'scvContractInstance'
        ? afterData.contractData.val.instance.executable.toXdr('base64')
        : null;
    if (beforeExec && afterExec && beforeExec !== afterExec) {
      return {
        contractId,
        reason: `Simulation mutated ContractInstance executable on ${contractId}.`,
      };
    }
  }

  // 2. CAP-85 SCV_EXECUTABLE_TAG value changed
  if (key.type === 'scvExecutableTag') {
    const beforeVal =
      beforeData?.type === 'contractData' ? beforeData.contractData.val.toXdr('base64') : null;
    const afterVal =
      afterData?.type === 'contractData' ? afterData.contractData.val.toXdr('base64') : null;
    if (beforeVal !== afterVal) {
      return {
        contractId,
        reason: `Simulation mutated CAP-85 executable tag on beacon ${contractId}.`,
      };
    }
  }

  return null;
}

type DynamicSacStatus = 'verified_sac' | 'confirmed_non_sac' | 'unresolved';

function extractBalanceDeltaFromStateChange(
  sc: RawSimulateStateChange,
  beforeParsed: ParsedLedgerEntryData,
  afterParsed: ParsedLedgerEntryData,
  networkPassphrase: string,
  sacStatusByContract: ReadonlyMap<string, DynamicSacStatus>,
  extraSacAssets?: Array<{ code: string; issuer?: string; isNative?: boolean }>,
): { delta?: BalanceDelta; malformed?: string; unresolvedSac?: string } {
  // H6: Reject malformed XDR on either side; never silently substitute 0!
  if (beforeParsed.state === 'malformed' || afterParsed.state === 'malformed') {
    return {
      malformed: `Malformed LedgerEntry XDR in stateChange (type=${String(sc.type)}).`,
    };
  }

  // H6: Exhaustive change-type state machine
  if (sc.type === 'created') {
    if (beforeParsed.state !== 'absent' || afterParsed.state !== 'ok') {
      return {
        malformed: 'StateChange of type "created" must have absent before and valid after LedgerEntry.',
      };
    }
  } else if (sc.type === 'updated') {
    if (beforeParsed.state !== 'ok' || afterParsed.state !== 'ok') {
      return {
        malformed: 'StateChange of type "updated" is missing before or after LedgerEntry.',
      };
    }
  } else if (sc.type === 'deleted') {
    if (beforeParsed.state !== 'ok' || afterParsed.state !== 'absent') {
      return {
        malformed: 'StateChange of type "deleted" must have valid before and absent after LedgerEntry.',
      };
    }
  } else {
    return {
      malformed: `Unknown stateChange type "${String(sc.type)}".`,
    };
  }

  const beforeData = beforeParsed.state === 'ok' ? beforeParsed.data : null;
  const afterData = afterParsed.state === 'ok' ? afterParsed.data : null;
  const sample = afterData ?? beforeData;
  if (!sample) return {};

  const identityErr = validateStateChangeKeyAndSides(sc.key, beforeData, afterData);
  if (identityErr) {
    return { malformed: identityErr };
  }

  // 1. Classic AccountEntry (native XLM)
  if (sample.type === 'account') {
    const beforeBal = beforeData?.type === 'account' ? BigInt(beforeData.account.balance) : 0n;
    const afterBal = afterData?.type === 'account' ? BigInt(afterData.account.balance) : 0n;
    const delta = afterBal - beforeBal;
    if (delta === 0n) return {};
    const account = accountIdToStrKey(sample.account.accountId);
    const formatted = formatAmount(delta, {
      contractId: 'XLM',
      symbol: 'XLM',
      decimals: 7,
      source: 'sac',
      isNative: true,
    });
    return {
      delta: {
        account,
        asset: 'XLM',
        assetSymbol: 'XLM',
        decimals: 7,
        before: beforeBal,
        after: afterBal,
        delta,
        formattedDelta: delta > 0n ? `+${formatted.formatted}` : formatted.formatted,
        source: 'account',
      },
    };
  }

  // 2. Classic TrustLineEntry
  if (sample.type === 'trustline') {
    const beforeBal =
      beforeData?.type === 'trustline' ? BigInt(beforeData.trustLine.balance) : 0n;
    const afterBal = afterData?.type === 'trustline' ? BigInt(afterData.trustLine.balance) : 0n;
    const delta = afterBal - beforeBal;
    if (delta === 0n) return {};
    const account = accountIdToStrKey(sample.trustLine.accountId);
    const assetInfo = extractTrustlineAssetInfo(sample.trustLine.asset);
    const formatted = formatAmount(delta, {
      contractId: assetInfo.asset,
      symbol: assetInfo.symbol ?? assetInfo.asset,
      decimals: 7,
      source: 'sac',
      issuer: assetInfo.issuer,
      // M4: Strictly derived from XDR discriminant, never symbol === 'XLM'
      isNative: assetInfo.isNative,
    });
    return {
      delta: {
        account,
        asset: assetInfo.asset,
        assetSymbol: assetInfo.symbol,
        assetIssuer: assetInfo.issuer,
        decimals: 7,
        before: beforeBal,
        after: afterBal,
        delta,
        formattedDelta: delta > 0n ? `+${formatted.formatted}` : formatted.formatted,
        source: 'trustline',
      },
    };
  }

  // 3. SAC ContractData Balance(Address) — M3 & H6: require verified SAC contractId + canonical shape on BOTH sides
  if (sample.type === 'contractData') {
    const beforeSac = inspectSacBalanceEntry(beforeData);
    const afterSac = inspectSacBalanceEntry(afterData);

    const cid =
      afterSac.kind !== 'none'
        ? afterSac.contractId
        : beforeSac.kind !== 'none'
          ? beforeSac.contractId
          : null;
    if (!cid) return {};

    const sacMeta = resolveVerifiedSacAsset(cid, networkPassphrase, extraSacAssets);
    const dynamicStatus = sacMeta ? 'verified_sac' : sacStatusByContract.get(cid) ?? 'unresolved';
    if (dynamicStatus === 'confirmed_non_sac') {
      // M3: Confirmed non-SAC custom contract storage; skip cleanly
      return {};
    }
    if (dynamicStatus !== 'verified_sac') {
      // M3: Unresolved dynamic SAC lookup must NOT be silently dropped; withhold verified
      return {
        unresolvedSac: `Could not confirm whether Balance(Address) storage on ${cid} belongs to a Stellar Asset Contract.`,
      };
    }

    // H6: Reject non-canonical balance value on either side of a verified SAC update
    if (beforeSac.kind === 'malformed') {
      return { malformed: `Malformed before SAC balance: ${beforeSac.reason}` };
    }
    if (afterSac.kind === 'malformed') {
      return { malformed: `Malformed after SAC balance: ${afterSac.reason}` };
    }
    if (sc.type === 'updated' && (beforeSac.kind !== 'ok' || afterSac.kind !== 'ok')) {
      return { malformed: 'Updated verified SAC balance is missing canonical before or after amount.' };
    }

    const sacRef = afterSac.kind === 'ok' ? afterSac : beforeSac.kind === 'ok' ? beforeSac : null;
    if (!sacRef) return {};

    const beforeBal = beforeSac.kind === 'ok' ? beforeSac.amount : 0n;
    const afterBal = afterSac.kind === 'ok' ? afterSac.amount : 0n;
    const delta = afterBal - beforeBal;
    if (delta === 0n) return {};

    const formatted = sacMeta
      ? formatAmount(delta, sacMeta)
      : { formatted: `${delta.toString(10)} (raw units) ${sacRef.contractId}` };

    return {
      delta: {
        account: sacRef.holder,
        asset: sacMeta
          ? sacMeta.issuer
            ? `${sacMeta.symbol}:${sacMeta.issuer}`
            : sacMeta.symbol
          : sacRef.contractId,
        assetContractId: sacRef.contractId,
        assetSymbol: sacMeta?.symbol,
        assetIssuer: sacMeta?.issuer,
        decimals: sacMeta?.decimals,
        before: beforeBal,
        after: afterBal,
        delta,
        formattedDelta: delta > 0n ? `+${formatted.formatted}` : formatted.formatted,
        source: 'sac_balance',
      },
    };
  }

  return {};
}

// Only a root can correspond to a top-level invocation. Compare wire values,
// including types and muxed IDs, without lossy display formatting.
function matchesInvocation(inv: DecodedAuthInvocation, call: DeclaredCallRef & { args?: DecodedRawArg[] }) {
  return inv.functionType === 'CONTRACT_FN' && !!inv.contractId &&
    inv.contractId === call.contractId && inv.functionName === call.functionName &&
    (!call.args || (call.args.length === inv.args.length && call.args.every(
      (arg, i) => arg.scVal.toXdr('base64') === inv.args[i]!.scVal.toXdr('base64'),
    )));
}

function walkDecodedAuthInvocation(
  inv: DecodedAuthInvocation,
  depth: number,
  declaredCalls: DeclaredCallRef[],
  unexpectedCalls: UnexpectedCall[],
  warnings: PaneWarning[],
): SimulatedAuthNode {
  const subInvocations = inv.subInvocations.map((sub) =>
    walkDecodedAuthInvocation(sub, depth + 1, declaredCalls, unexpectedCalls, warnings),
  );

  if (inv.functionType === 'CONTRACT_FN') {
    const isPrivileged = Boolean(inv.functionName && PRIVILEGED_AUTH_FUNCTIONS.has(inv.functionName));
    const isDeclared = depth === 0 && declaredCalls.some(call => matchesInvocation(inv, call));
    const muxedRecipients: DecodedMuxedRecipient[] = [];
    for (const arg of inv.args) {
      const dec = decodeToMuxedIdMap(arg.scVal);
      if (dec) muxedRecipients.push(dec);
    }

    if (isPrivileged && !isDeclared && inv.functionName) {
      const reason = `Undeclared privileged authorization "${inv.functionName}" on contract ${inv.contractId ?? '<unknown>'} at auth depth ${depth}.`;
      unexpectedCalls.push({
        contractId: inv.contractId,
        functionName: inv.functionName,
        reason,
        authDepth: depth,
      });
      warnings.push({
        code: 'UNDECLARED_PRIVILEGED_AUTH',
        severity: 'HIGH',
        message: reason,
        details: { contractId: inv.contractId, functionName: inv.functionName, authDepth: depth },
      });
    }

    return {
      functionType: 'CONTRACT_FN',
      contractId: inv.contractId,
      functionName: inv.functionName,
      args: inv.args,
      subInvocations,
      isPrivileged,
      isDeclared,
      depth,
      muxedRecipients: muxedRecipients.length > 0 ? muxedRecipients : undefined,
    };
  }

  return {
    functionType: inv.functionType,
    args: inv.args,
    subInvocations,
    isPrivileged: false,
    isDeclared: false,
    depth,
  };
}

/**
 * M3: Resolves unknown candidate contract IDs via a single batched `getLedgerEntries` call
 * into 3 explicit states: `verified_sac`, `confirmed_non_sac`, or `unresolved`.
 */
async function resolveDynamicSacContractIds(
  candidateIds: Set<string>,
  alreadyVerified: Set<string>,
  networkPassphrase: string,
  extraSacAssets: Array<{ code: string; issuer?: string; isNative?: boolean }> | undefined,
  client: SorobanRpcClient,
): Promise<{ statusMap: Map<string, DynamicSacStatus>; sacLookupLedger?: number }> {
  let sacLookupLedger: number | undefined;
  const statusMap = new Map<string, DynamicSacStatus>();
  const toQuery: Array<{ contractId: string; key: xdr.LedgerKey; b64: string }> = [];

  for (const cid of candidateIds) {
    if (alreadyVerified.has(cid) || resolveVerifiedSacAsset(cid, networkPassphrase, extraSacAssets)) {
      statusMap.set(cid, 'verified_sac');
      alreadyVerified.add(cid);
      continue;
    }
    try {
      const key = buildContractInstanceLedgerKey(cid);
      toQuery.push({ contractId: cid, key, b64: key.toXdr('base64') });
    } catch {
      statusMap.set(cid, 'unresolved');
    }
  }
  if (toQuery.length === 0) return { statusMap, sacLookupLedger };

  try {
    const resp = await client.getLedgerEntries(toQuery.map((q) => q.key));
    // H9: Validate positive ledger range (minLedger <= latestLedger) on dynamic SAC lookup
    const respMin = resp.minLedger === undefined ? resp.latestLedger : resp.minLedger;
    if (!isValidLedgerRange(respMin, resp.latestLedger)) {
      for (const q of toQuery) {
        statusMap.set(q.contractId, 'unresolved');
      }
      return { statusMap, sacLookupLedger };
    }

    sacLookupLedger = resp.latestLedger;
    for (const q of toQuery) {
      const raw = resp.byKey.get(q.b64);
      if (!raw) {
        statusMap.set(q.contractId, 'unresolved');
        continue;
      }
      try {
        const entry = xdr.LedgerEntryData.fromXdr(raw.xdr, 'base64');
        // M3: Enforce strict ContractInstance identity + persistent durability
        if (
          entry.type === 'contractData' &&
          scAddressToStrKey(entry.contractData.contract) === q.contractId &&
          entry.contractData.key.type === 'scvLedgerKeyContractInstance' &&
          entry.contractData.durability === xdr.ContractDataDurability.persistent &&
          entry.contractData.val.type === 'scvContractInstance'
        ) {
          const execType = entry.contractData.val.instance.executable.type;
          if (execType === 'contractExecutableStellarAsset') {
            statusMap.set(q.contractId, 'verified_sac');
            alreadyVerified.add(q.contractId);
          } else {
            statusMap.set(q.contractId, 'confirmed_non_sac');
          }
        } else {
          statusMap.set(q.contractId, 'unresolved');
        }
      } catch {
        statusMap.set(q.contractId, 'unresolved');
      }
    }
  } catch {
    for (const q of toQuery) {
      statusMap.set(q.contractId, 'unresolved');
    }
  }
  return { statusMap, sacLookupLedger };
}

/**
 * Simulation Lie Detector (`simulateDiff`):
 *  - Inspects decoded XDR before selecting `authMode`: uses `'record'` for unsigned invocations
 *    without auth entries, `'enforce'` when existing auth entries are present, and handles
 *    standalone SEP-43 preimages offline without submitting them as transactions (H4).
 *  - Extracts ground-truth `stateChanges[]` balance deltas strictly without substituting 0 on malformed XDR (H6).
 *  - Detects contract upgrades via `stateChanges[]` and system events (H5).
 *  - Verifies SAC identity dynamically before classifying `sac_balance` or trusting `"transfer"` events (M3).
 *  - Derives `isNative` strictly from XDR asset discriminant (M4).
 *  - Combines CAP-84 transfer/mint recipient topics with `to_muxed_id` data (L2).
 */
export async function simulateDiff(options: SimulateDiffOptions): Promise<SimulateDiffResult> {
  const {
    xdr: txXdr,
    networkPassphrase,
    rpcUrl,
    fetchFn,
    declaredCalls = [],
    verifiedSacContractIds = [],
    extraSacAssets,
    currentLedger,
    distantExpiryLedgers = DEFAULT_DISTANT_EXPIRY_LEDGERS,
  } = options;

  const warnings: PaneWarning[] = [];
  const unexpectedCalls: UnexpectedCall[] = [];

  // H4: Inspect decoded payload before selecting authMode
  const decodedPayload = decodeXdr(txXdr);
  const skippedAuth = decodedPayload.skippedOperations?.flatMap(op => op.authEntries ?? []) ?? [];

  // H4: Handle standalone SEP-43 HashIDPreimage offline without calling simulateTransaction
  if (decodedPayload?.kind === 'HASH_ID_PREIMAGE_SOROBAN_AUTH' && decodedPayload.preimageAuth) {
    assertPreimageNetwork(decodedPayload, networkPassphrase);
    const pre = decodedPayload.preimageAuth;
    if (currentLedger !== undefined) {
      const distFlag = checkDistantExpiryFlag(
        pre.signatureExpirationLedger,
        currentLedger,
        distantExpiryLedgers,
        { source: 'credentials' },
      );
      if (distFlag) {
        warnings.push({
          code: distFlag.code,
          severity: distFlag.severity,
          message: distFlag.message,
          details: distFlag.details,
        });
      }
    }

    const authNode = walkDecodedAuthInvocation(
      pre.invocation,
      0,
      pre.invocation.functionName ? [{ ...pre.invocation, functionName: pre.invocation.functionName }] : [],
      unexpectedCalls,
      warnings,
    );

    authNode.authorizer = pre.authorizer;
    authNode.signatureExpirationLedger = pre.signatureExpirationLedger;
    warnings.push({
      code: 'OFFLINE_PREIMAGE_ONLY',
      severity: 'INFO',
      message: 'Standalone SEP-43 authorization preimage reviewed offline; full transaction simulation is not available.',
    });

    return {
      ok: false,
      latestLedger: currentLedger ?? 0,
      stateChanges: [],
      rawStateChangeCount: 0,
      authTree: [authNode],
      events: [],
      unexpectedCalls,
      warnings,
      offlinePreimage: true,
      hasExecutionResults: false,
    };
  }

  const hasExistingAuthEntries = Boolean(
    skippedAuth.length > 0 || decodedPayload.operations.some((op) => op.authEntries.length > 0),
  );
  const selectedAuthMode: 'record' | 'enforce' = hasExistingAuthEntries ? 'enforce' : 'record';

  const client =
    options.rpcClient ?? createSorobanRpcClient({ rpcUrl, networkPassphrase, fetchFn });

  const simRaw = await client.simulateTransaction(txXdr, { authMode: selectedAuthMode });
  // H3: Guard against null or non-object simulation result before accessing any property
  if (!simRaw || typeof simRaw !== 'object' || Array.isArray(simRaw)) {
    return {
      ok: false,
      latestLedger: 0,
      stateChanges: [],
      rawStateChangeCount: 0,
      authTree: [],
      events: [],
      unexpectedCalls,
      warnings: [
        ...warnings,
        {
          code: 'MALFORMED_SIMULATION_XDR',
          severity: 'HIGH',
          message: 'Soroban simulateTransaction returned a null or non-object payload.',
        },
      ],
      malformedEvidence: true,
      hasExecutionResults: false,
      error: 'Soroban simulateTransaction returned a null or non-object payload.',
    };
  }
  const sim = simRaw;
  const latestLedgerValid = isValidPositiveLedger(sim.latestLedger);
  const latestLedger = latestLedgerValid ? sim.latestLedger : 0;

  // H3: Validate optional top-level fields before trusting simulation payload
  let optionalFieldsMalformed = false;
  if (sim.error !== undefined && typeof sim.error !== 'string') {
    optionalFieldsMalformed = true;
    warnings.push({
      code: 'MALFORMED_SIMULATION_XDR',
      severity: 'HIGH',
      message: `Simulation "error" field must be a string when present, got ${typeof sim.error}.`,
    });
  }
  const validRestorePreamble = isValidRestorePreamble(sim.restorePreamble)
    ? {
        minResourceFee: sim.restorePreamble.minResourceFee,
        transactionData: sim.restorePreamble.transactionData,
      }
    : undefined;
  if (sim.restorePreamble !== undefined && !validRestorePreamble) {
    optionalFieldsMalformed = true;
    warnings.push({
      code: 'MALFORMED_SIMULATION_XDR',
      severity: 'HIGH',
      message:
        'Simulation "restorePreamble" field must be an object with string "minResourceFee" and "transactionData" fields when present.',
    });
  }
  if (sim.minResourceFee !== undefined && typeof sim.minResourceFee !== 'string') {
    optionalFieldsMalformed = true;
    warnings.push({
      code: 'MALFORMED_SIMULATION_XDR',
      severity: 'HIGH',
      message: `Simulation "minResourceFee" field must be a string when present, got ${typeof sim.minResourceFee}.`,
    });
  }
  if (sim.transactionData !== undefined && typeof sim.transactionData !== 'string') {
    optionalFieldsMalformed = true;
    warnings.push({
      code: 'MALFORMED_SIMULATION_XDR',
      severity: 'HIGH',
      message: `Simulation "transactionData" field must be a string when present, got ${typeof sim.transactionData}.`,
    });
  }

  // H4: Always inspect original transaction auth entries & expiration ledgers independently
  const refLedger = Math.max(latestLedger, isValidPositiveLedger(currentLedger) ? currentLedger : 0);
  const operations = decodedPayload.operations;
  const primary = operations[0];
  const originalAuthNodes: SimulatedAuthNode[] = [];
  const mismatch = (reason: string) => {
    if (!primary) return;
    const { contractId, functionName } = primary;
    warnings.push(authMismatchFreighter2196Flag({ contractId, functionName, reason }));
    unexpectedCalls.push({ contractId, functionName, authDepth: 0, reason });
  };

  const verifiedSacSet = new Set(verifiedSacContractIds);
  const approvals: SimulatedAuthNode[] = [];
  function collectApprovals(node: SimulatedAuthNode) {
    if (!node.isDeclared && node.functionName === 'approve' && node.contractId) approvals.push(node);
    node.subInvocations.forEach(collectApprovals);
  }

  // Report risks from the actual authorization, even if the operation itself
  // requested a smaller amount or an earlier expiry and the preview is blocked.
  function inspectUnexpectedApproval(node: SimulatedAuthNode) {
    if (node.contractId && (verifiedSacSet.has(node.contractId) ||
        resolveVerifiedSacAsset(node.contractId, networkPassphrase, extraSacAssets))) {
      const amount = node.args[2]?.scVal;
      const expiration = node.args[3]?.scVal;
      if (amount?.type === 'scvI128') {
        const flag = checkInfiniteAllowanceFlag(scValToBigIntSafe(amount)!, {
          contractId: node.contractId, functionName: 'approve', label: 'Authorized allowance',
        });
        if (flag) warnings.push(flag);
      }
      if (expiration?.type === 'scvU32' && refLedger > 0) {
        const flag = checkDistantExpiryFlag(expiration.u32, refLedger, distantExpiryLedgers, {
          source: 'field', label: 'Authorized expiration',
        });
        if (flag) warnings.push(flag);
      }
    }
  }

  function inspectEntry(entry: DecodedAuthEntry, op: typeof primary): SimulatedAuthNode {
    const expiry = entry.signatureExpirationLedger;
    if (expiry !== undefined && refLedger > 0) {
      const flag = checkDistantExpiryFlag(expiry, refLedger, distantExpiryLedgers, { source: 'credentials' });
      if (flag) warnings.push(flag);
      if (expiry <= refLedger) mismatch('Authorization credentials have expired.');
    }

    const node = walkDecodedAuthInvocation(
      entry.rootInvocation, 0, op ? [op] : declaredCalls, unexpectedCalls, warnings,
    );
    collectApprovals(node);
    node.authorizer = entry.authorizer;
    node.signatureExpirationLedger = expiry;
    if (op) {
      if (!node.isDeclared || node.subInvocations.length) {
        mismatch('Authorization arguments, target or nested invocations differ from the operation.');
      }
      if (!entry.authorizer || entry.credentialsKind === 'UNKNOWN' ||
          entry.credentialsKind === 'SOROBAN_CREDENTIALS_ADDRESS_WITH_DELEGATES') {
        mismatch('Cannot verify the authorization credentials or delegation chain.');
      }
    }
    return node;
  }

  for (const op of operations) {
    if (op.authEntries.length > 1) mismatch('Multiple authorization roots for a single declared call.');
    for (const entry of op.authEntries) originalAuthNodes.push(inspectEntry(entry, op));
  }

  for (const entry of skippedAuth) originalAuthNodes.push(inspectEntry(entry, undefined));

  if (typeof sim.error === 'string' && sim.error.length > 0) {
    approvals.forEach(inspectUnexpectedApproval);
    return {
      ok: false,
      latestLedger,
      minResourceFee: typeof sim.minResourceFee === 'string' ? sim.minResourceFee : undefined,
      stateChanges: [],
      rawStateChangeCount: Array.isArray(sim.stateChanges) ? sim.stateChanges.length : 0,
      authTree: originalAuthNodes,
      events: [],
      restorePreamble: validRestorePreamble,
      unexpectedCalls,
      warnings: [
        ...warnings,
        {
          code: 'SIMULATION_ERROR',
          severity: 'HIGH',
          message: `Soroban simulation failed: ${sim.error}`,
        },
      ],
      malformedEvidence: optionalFieldsMalformed ? true : undefined,
      hasExecutionResults: false,
      error: sim.error,
    };
  }

  let malformedEvidence = optionalFieldsMalformed;
  let unresolvedSacEvidence = false;
  let upgradeDetected = false;

  if (!latestLedgerValid) {
    warnings.push({
      code: 'INVALID_SIMULATION_LEDGER',
      severity: 'MEDIUM',
      message: `Simulation returned invalid latestLedger (${String(sim.latestLedger)}).`,
    });
  }

  // 1. Check restorePreamble (only if valid object with string minResourceFee & transactionData)
  if (validRestorePreamble) {
    warnings.push({
      code: 'RESTORE_PREAMBLE_REQUIRED',
      severity: 'MEDIUM',
      message: `Transaction requires archived state restoration (minResourceFee: ${validRestorePreamble.minResourceFee}). Re-simulate before signing.`,
      details: { minResourceFee: validRestorePreamble.minResourceFee },
    });
  }

  // H3: Strictly validate raw sim.stateChanges and sim.events containers BEFORE iterating
  const rawStateChanges: RawSimulateStateChange[] = [];
  if (sim.stateChanges !== undefined) {
    if (!Array.isArray(sim.stateChanges)) {
      malformedEvidence = true;
      warnings.push({
        code: 'MALFORMED_SIMULATION_XDR',
        severity: 'HIGH',
        message: 'Simulation stateChanges must be an array.',
      });
    } else {
      for (const item of sim.stateChanges) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          malformedEvidence = true;
          warnings.push({
            code: 'MALFORMED_SIMULATION_XDR',
            severity: 'HIGH',
            message: 'Simulation stateChanges contains a non-object entry.',
          });
          continue;
        }
        const keyVal = (item as { key?: unknown }).key;
        if (typeof keyVal !== 'string' || keyVal.trim().length === 0) {
          malformedEvidence = true;
          warnings.push({
            code: 'MALFORMED_SIMULATION_XDR',
            severity: 'HIGH',
            message: 'Simulation stateChange entry is missing a non-empty string LedgerKey.',
          });
          continue;
        }
        rawStateChanges.push(item);
      }
    }
  }

  const parsedStateChanges = rawStateChanges.map((sc) => ({
    sc,
    before: parseLedgerEntryDataStrict(sc.before),
    after: parseLedgerEntryDataStrict(sc.after),
  }));

  const candidateSacContracts = new Set<string>();
  for (const item of parsedStateChanges) {
    const sample =
      item.after.state === 'ok'
        ? item.after.data
        : item.before.state === 'ok'
          ? item.before.data
          : null;
    if (sample?.type === 'contractData') {
      const bal = inspectSacBalanceEntry(sample);
      if (bal.kind !== 'none') candidateSacContracts.add(bal.contractId);
    }
  }

  const parsedDiagEvents: Array<{ raw: string; diag: xdr.DiagnosticEvent | null }> = [];
  if (sim.events !== undefined) {
    if (!Array.isArray(sim.events)) {
      malformedEvidence = true;
      warnings.push({
        code: 'MALFORMED_SIMULATION_XDR',
        severity: 'HIGH',
        message: 'Simulation events must be an array.',
      });
    } else {
      for (const evB64 of sim.events) {
        if (typeof evB64 !== 'string') {
          malformedEvidence = true;
          warnings.push({
            code: 'MALFORMED_SIMULATION_XDR',
            severity: 'HIGH',
            message: 'Simulation events contains a non-string entry.',
          });
          continue;
        }
        try {
          const diag = xdr.DiagnosticEvent.fromXdr(evB64, 'base64');
          parsedDiagEvents.push({ raw: evB64, diag });
          if (
            diag.inSuccessfulContractCall &&
            diag.event.type.name === 'contract' &&
            diag.event.contractId
          ) {
            const cid = StrKey.encodeContract(toUint8Array(diag.event.contractId.toBytes()));
            const t0 = diag.event.body.v0.topics[0];
            if (t0 && t0.type === 'scvSymbol' && t0.sym.toString() === 'transfer') {
              candidateSacContracts.add(cid);
            }
          }
        } catch {
          parsedDiagEvents.push({ raw: evB64, diag: null });
        }
      }
    }
  }

  // 2. H3: Strictly validate sim.results container before walking results[0].auth[*]
  const authTree: SimulatedAuthNode[] = [];
  let hasExecutionResults = false;

  if (sim.results !== undefined) {
    if (!Array.isArray(sim.results)) {
      malformedEvidence = true;
      warnings.push({
        code: 'MALFORMED_SIMULATION_XDR',
        severity: 'HIGH',
        message: 'Simulation results must be an array.',
      });
    } else if (sim.results.length !== 1) {
      if (sim.results.length > 1) {
        malformedEvidence = true;
        warnings.push({
          code: 'MALFORMED_SIMULATION_XDR',
          severity: 'HIGH',
          message: `Expected exactly 1 simulation result entry, got ${sim.results.length}.`,
        });
      }
    } else {
      const firstResult = sim.results[0];
      if (!firstResult || typeof firstResult !== 'object') {
        malformedEvidence = true;
        warnings.push({
          code: 'MALFORMED_SIMULATION_XDR',
          severity: 'HIGH',
          message: 'Simulation results[0] is not an object.',
        });
      } else {
        const rawAuth = firstResult.auth;
        let authListValid = false;
        if (rawAuth === undefined) {
          authListValid = false;
        } else if (!Array.isArray(rawAuth) || !rawAuth.every((a) => typeof a === 'string')) {
          malformedEvidence = true;
          warnings.push({
            code: 'MALFORMED_SIMULATION_XDR',
            severity: 'HIGH',
            message: 'Simulation results[0].auth must be an array of base64 strings.',
          });
        } else {
          authListValid = true;
          for (const authB64 of rawAuth) {
            let authEntry: xdr.SorobanAuthorizationEntry;
            try {
              authEntry = xdr.SorobanAuthorizationEntry.fromXdr(authB64, 'base64');
            } catch {
              malformedEvidence = true;
              warnings.push({
                code: 'MALFORMED_SIMULATION_XDR',
                severity: 'HIGH',
                message: 'Failed to decode SorobanAuthorizationEntry XDR from simulation results.',
              });
              continue;
            }

            const [entry] = decodeAuthEntries(
              [authEntry], primary?.effectiveSource ?? '', Boolean(primary?.operationSource),
            );
            authTree.push(inspectEntry(entry!, primary));
            // Enforce may return no echo. When present it must describe the same credential.
            const original = primary?.authEntries[0];
            if (original && (original.credentialsKind !== entry!.credentialsKind ||
                original.authorizer !== entry!.authorizer || original.nonce !== entry!.nonce ||
                original.signatureExpirationLedger !== entry!.signatureExpirationLedger)) {
              mismatch('Simulation changed the authorization credential.');
            }
          }
          if (authTree.length > 1) mismatch('Simulation returned extra authorization roots.');
        }

        if (
          latestLedgerValid &&
          authListValid &&
          typeof firstResult.xdr === 'string' &&
          firstResult.xdr.length > 0
        ) {
          try {
            xdr.ScVal.fromXdr(firstResult.xdr, 'base64');
            hasExecutionResults = true;
          } catch {
            malformedEvidence = true;
            warnings.push({
              code: 'MALFORMED_SIMULATION_XDR',
              severity: 'HIGH',
              message: 'Simulation results[0].xdr is not a valid ScVal.',
            });
          }
        }
      }
    }
  }

  if (authTree.length === 0) authTree.push(...originalAuthNodes);
  else if (skippedAuth.length) authTree.push(...originalAuthNodes.slice(-skippedAuth.length));

  for (const approval of approvals) candidateSacContracts.add(approval.contractId!);
  const { statusMap: sacStatusByContract, sacLookupLedger } = await resolveDynamicSacContractIds(
    candidateSacContracts,
    verifiedSacSet,
    networkPassphrase,
    extraSacAssets,
    client,
  );
  approvals.forEach(inspectUnexpectedApproval);

  // 3. Ground-truth stateChanges[] balance deltas + H5 contract upgrade detection + H6 malformed check
  const stateChanges: BalanceDelta[] = [];
  for (const { sc, before, after } of parsedStateChanges) {
    const beforeData = before.state === 'ok' ? before.data : null;
    const afterData = after.state === 'ok' ? after.data : null;

    // H5: Detect ContractInstance executable or CAP-85 executable tag mutations
    const upgrade = detectUpgradeFromStateChange(beforeData, afterData);
    if (upgrade) {
      upgradeDetected = true;
      unexpectedCalls.push({
        contractId: upgrade.contractId,
        functionName: 'update_executable',
        reason: upgrade.reason,
        authDepth: 0,
      });
      warnings.push({
        code: 'UNDECLARED_CONTRACT_UPGRADE',
        severity: 'HIGH',
        message: upgrade.reason,
        details: { contractId: upgrade.contractId },
      });
    }

    const res = extractBalanceDeltaFromStateChange(
      sc,
      before,
      after,
      networkPassphrase,
      sacStatusByContract,
      extraSacAssets,
    );
    if (res.malformed) {
      malformedEvidence = true;
      warnings.push({
        code: 'MALFORMED_SIMULATION_XDR',
        severity: 'HIGH',
        message: res.malformed,
      });
    } else if (res.unresolvedSac) {
      unresolvedSacEvidence = true;
      warnings.push({
        code: 'UNRESOLVED_SAC_EVIDENCE',
        severity: 'MEDIUM',
        message: res.unresolvedSac,
      });
    } else if (res.delta) {
      stateChanges.push(res.delta);
    }
  }

  // 4. Parse events[]: process system upgrade events (H5), discard diagnostic events,
  //    verify SAC contractId for "transfer" events, combine CAP-84 recipient topic + to_muxed_id (L2)
  const events: VerifiedEvent[] = [];
  for (const { diag } of parsedDiagEvents) {
    if (!diag) {
      // H6: Malformed event XDR MUST fail closed!
      malformedEvidence = true;
      warnings.push({
        code: 'MALFORMED_SIMULATION_XDR',
        severity: 'HIGH',
        message: 'Failed to decode DiagnosticEvent XDR from simulation results.',
      });
      continue;
    }

    if (!diag.inSuccessfulContractCall) {
      continue;
    }
    const ev = diag.event;
    const contractId = ev.contractId
      ? StrKey.encodeContract(toUint8Array(ev.contractId.toBytes()))
      : undefined;
    const v0 = ev.body.v0;
    const topics = v0.topics.map(formatScValRaw);
    const data = formatScValRaw(v0.data);

    // H5: Inspect system events for CAP-85 / Soroban executable update events
    if (ev.type.name === 'system') {
      const t0 = topics[0] ?? '';
      if (t0 === 'executable_update' || t0 === 'update_executable' || t0.includes('executable')) {
        upgradeDetected = true;
        const reason = `System event "${t0}" detected contract executable update on ${contractId ?? '<unknown>'}.`;
        unexpectedCalls.push({
          contractId,
          functionName: t0,
          reason,
          authDepth: 0,
        });
        warnings.push({
          code: 'UNDECLARED_CONTRACT_UPGRADE',
          severity: 'HIGH',
          message: reason,
          details: { contractId, topics, data },
        });
      }
      continue;
    }

    // Discard diagnostic events
    if (ev.type.name !== 'contract') {
      continue;
    }

    const isTransferTopic = topics[0] === 'transfer';
    const isMintTopic = topics[0] === 'mint';
    const verifiedSac = Boolean(
      contractId &&
        (verifiedSacSet.has(contractId) ||
          resolveVerifiedSacAsset(contractId, networkPassphrase, extraSacAssets) !== null),
    );
    const spoofedTransfer = isTransferTopic && !verifiedSac;

    if (spoofedTransfer) {
      warnings.push({
        code: 'SPOOFED_TRANSFER_EVENT',
        severity: 'HIGH',
        message: `Unverified contract ${contractId ?? '<unknown>'} emitted a "transfer" event topic without a verified SAC contractId.`,
        details: { contractId, topics, data },
      });
    }

    // L2: Combine canonical transfer(from, to, ...) / mint(to, ...) recipient topic with to_muxed_id data
    let topicRecipient: string | undefined;
    if (isTransferTopic && v0.topics.length >= 3 && v0.topics[2]?.type === 'scvAddress') {
      topicRecipient = scAddressToStrKey(v0.topics[2].address);
    } else if (isMintTopic && v0.topics.length >= 2 && v0.topics[1]?.type === 'scvAddress') {
      topicRecipient = scAddressToStrKey(v0.topics[1].address);
    }

    let muxedRecipient: DecodedMuxedRecipient | undefined =
      decodeToMuxedIdMap(v0.data, topicRecipient) ?? undefined;
    if (!muxedRecipient) {
      for (const topicVal of v0.topics) {
        const decoded = decodeToMuxedIdMap(topicVal);
        if (decoded) {
          muxedRecipient = decoded;
          break;
        }
      }
    }

    if (topicRecipient && muxedRecipient?.recipient && muxedRecipient.recipient !== topicRecipient) {
      malformedEvidence = true;
      muxedRecipient = undefined;
      warnings.push({ code: 'MALFORMED_SIMULATION', severity: 'HIGH',
        message: 'Muxed recipient conflicts with the event recipient topic.' });
    }
    events.push({
      contractId,
      topics,
      data,
      verifiedSac,
      isTransferTopic,
      spoofedTransfer,
      muxedRecipient,
    });
  }

  return {
    ok: !malformedEvidence,
    latestLedger,
    sacLookupLedger,
    minResourceFee: typeof sim.minResourceFee === 'string' ? sim.minResourceFee : undefined,
    stateChanges,
    rawStateChangeCount: rawStateChanges.length,
    authTree,
    events,
    restorePreamble: validRestorePreamble,
    unexpectedCalls,
    warnings,
    malformedEvidence,
    unresolvedSacEvidence,
    upgradeDetected,
    hasExecutionResults,
    error: malformedEvidence ? 'Malformed XDR detected in simulation response.' : undefined,
  };
}
