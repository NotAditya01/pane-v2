import { StrKey, xdr } from '@stellar/stellar-sdk';
import { bytesToUtf8, toUint8Array } from './bytes.js';
import { decodeToMuxedIdMap } from './cap84.js';
import { formatAmount } from './format.js';
import { DEFAULT_DISTANT_EXPIRY_LEDGERS, checkDistantExpiryFlag } from './risks.js';
import { createSorobanRpcClient } from './rpc.js';
import { resolveVerifiedSacAsset } from './sac.js';
import type {
  BalanceDelta,
  DecodedMuxedRecipient,
  DecodedRawArg,
  DeclaredCallRef,
  PaneWarning,
  RawSimulateStateChange,
  SimulateDiffOptions,
  SimulateDiffResult,
  SimulatedAuthNode,
  UnexpectedCall,
  VerifiedEvent,
} from './types.js';
import { formatScValRaw, scAddressToStrKey, scValToBigIntSafe } from './xdr.js';

/**
 * Privileged Soroban contract functions that MUST NOT be silently invoked inside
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

function parseLedgerEntryDataFromBase64(b64: string | null | undefined): xdr.LedgerEntryData | null {
  if (!b64) return null;
  try {
    return xdr.LedgerEntry.fromXdr(b64, 'base64').data;
  } catch {
    try {
      return xdr.LedgerEntryData.fromXdr(b64, 'base64');
    } catch {
      return null;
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
} {
  if (asset.type === 'assetTypeCreditAlphanum4') {
    const code = trimAssetCode(toUint8Array(asset.alphaNum4.assetCode.toBytes()));
    const issuer = accountIdToStrKey(asset.alphaNum4.issuer);
    return { asset: `${code}:${issuer}`, symbol: code, issuer };
  }
  if (asset.type === 'assetTypeCreditAlphanum12') {
    const code = trimAssetCode(toUint8Array(asset.alphaNum12.assetCode.toBytes()));
    const issuer = accountIdToStrKey(asset.alphaNum12.issuer);
    return { asset: `${code}:${issuer}`, symbol: code, issuer };
  }
  if (asset.type === 'assetTypeNative') {
    return { asset: 'XLM', symbol: 'XLM' };
  }
  return { asset: asset.type };
}

function extractSacBalanceEntry(data: xdr.LedgerEntryData | null): {
  contractId: string;
  holder: string;
  amount: bigint;
} | null {
  if (!data || data.type !== 'contractData') return null;
  const cd = data.contractData;
  const key = cd.key;
  if (key.type !== 'scvVec' || !key.vec || key.vec.length !== 2) return null;
  const [tag, addrVal] = key.vec;
  if (!tag || tag.type !== 'scvSymbol' || tag.sym.toString() !== 'Balance') return null;
  if (!addrVal || addrVal.type !== 'scvAddress') return null;

  const val = cd.val;
  let amount: bigint | null = null;
  if (val.type === 'scvMap') {
    for (const entry of val.map ?? []) {
      if (entry.key.type === 'scvSymbol' && entry.key.sym.toString() === 'amount') {
        amount = scValToBigIntSafe(entry.val);
        break;
      }
    }
  } else {
    amount = scValToBigIntSafe(val);
  }
  if (amount === null) return null;

  return {
    contractId: scAddressToStrKey(cd.contract),
    holder: scAddressToStrKey(addrVal.address),
    amount,
  };
}

function extractBalanceDeltaFromStateChange(
  sc: RawSimulateStateChange,
  networkPassphrase: string,
  extraSacAssets?: Array<{ code: string; issuer?: string; isNative?: boolean }>,
): BalanceDelta | null {
  const beforeData = parseLedgerEntryDataFromBase64(sc.before);
  const afterData = parseLedgerEntryDataFromBase64(sc.after);
  const sample = afterData ?? beforeData;
  if (!sample) return null;

  // 1. Classic AccountEntry (native XLM)
  if (sample.type === 'account') {
    const beforeBal = beforeData?.type === 'account' ? BigInt(beforeData.account.balance) : 0n;
    const afterBal = afterData?.type === 'account' ? BigInt(afterData.account.balance) : 0n;
    const delta = afterBal - beforeBal;
    if (delta === 0n) return null;
    const account = accountIdToStrKey(sample.account.accountId);
    const formatted = formatAmount(delta, {
      contractId: 'XLM',
      symbol: 'XLM',
      decimals: 7,
      source: 'sac',
      isNative: true,
    });
    return {
      account,
      asset: 'XLM',
      assetSymbol: 'XLM',
      decimals: 7,
      before: beforeBal,
      after: afterBal,
      delta,
      formattedDelta: delta > 0n ? `+${formatted.formatted}` : formatted.formatted,
      source: 'account',
    };
  }

  // 2. Classic TrustLineEntry
  if (sample.type === 'trustline') {
    const beforeBal =
      beforeData?.type === 'trustline' ? BigInt(beforeData.trustLine.balance) : 0n;
    const afterBal = afterData?.type === 'trustline' ? BigInt(afterData.trustLine.balance) : 0n;
    const delta = afterBal - beforeBal;
    if (delta === 0n) return null;
    const account = accountIdToStrKey(sample.trustLine.accountId);
    const assetInfo = extractTrustlineAssetInfo(sample.trustLine.asset);
    const formatted = formatAmount(delta, {
      contractId: assetInfo.asset,
      symbol: assetInfo.symbol ?? assetInfo.asset,
      decimals: 7,
      source: 'sac',
      issuer: assetInfo.issuer,
      isNative: assetInfo.symbol === 'XLM',
    });
    return {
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
    };
  }

  // 3. SAC ContractData Balance(Address)
  if (sample.type === 'contractData') {
    const beforeSac = extractSacBalanceEntry(beforeData);
    const afterSac = extractSacBalanceEntry(afterData);
    const sacRef = afterSac ?? beforeSac;
    if (!sacRef) return null;

    const beforeBal = beforeSac?.amount ?? 0n;
    const afterBal = afterSac?.amount ?? 0n;
    const delta = afterBal - beforeBal;
    if (delta === 0n) return null;

    const sacMeta = resolveVerifiedSacAsset(sacRef.contractId, networkPassphrase, extraSacAssets);
    const formatted = sacMeta
      ? formatAmount(delta, sacMeta)
      : { formatted: `${delta.toString(10)} (raw units) ${sacRef.contractId}` };

    return {
      account: sacRef.holder,
      asset: sacMeta ? (sacMeta.issuer ? `${sacMeta.symbol}:${sacMeta.issuer}` : sacMeta.symbol) : sacRef.contractId,
      assetContractId: sacRef.contractId,
      assetSymbol: sacMeta?.symbol,
      assetIssuer: sacMeta?.issuer,
      decimals: sacMeta?.decimals,
      before: beforeBal,
      after: afterBal,
      delta,
      formattedDelta: delta > 0n ? `+${formatted.formatted}` : formatted.formatted,
      source: 'sac_balance',
    };
  }

  return null;
}

function isCallDeclared(
  contractId: string | undefined,
  functionName: string | undefined,
  declaredCalls: DeclaredCallRef[],
): boolean {
  if (!functionName) return false;
  return declaredCalls.some((dc) => {
    if (dc.functionName !== functionName) return false;
    if (dc.contractId && contractId && dc.contractId !== contractId) return false;
    return true;
  });
}

function decodeRawArgsWithCap84(scVals: readonly xdr.ScVal[]): {
  args: DecodedRawArg[];
  muxedRecipients: DecodedMuxedRecipient[];
} {
  const args: DecodedRawArg[] = [];
  const muxedRecipients: DecodedMuxedRecipient[] = [];

  for (let i = 0; i < scVals.length; i++) {
    const scVal = scVals[i]!;
    args.push({
      index: i,
      scValType: scVal.type,
      rawValue: formatScValRaw(scVal),
      scVal,
    });
    const muxed = decodeToMuxedIdMap(scVal);
    if (muxed) {
      muxedRecipients.push(muxed);
    }
  }
  return { args, muxedRecipients };
}

function walkAuthorizedInvocation(
  inv: xdr.SorobanAuthorizedInvocation,
  depth: number,
  declaredCalls: DeclaredCallRef[],
  unexpectedCalls: UnexpectedCall[],
  warnings: PaneWarning[],
): SimulatedAuthNode {
  const fn = inv.function;
  const subInvocations = inv.subInvocations.map((sub) =>
    walkAuthorizedInvocation(sub, depth + 1, declaredCalls, unexpectedCalls, warnings),
  );

  if (fn.type === 'sorobanAuthorizedFunctionTypeContractFn') {
    const cfn = fn.contractFn;
    const contractId = scAddressToStrKey(cfn.contractAddress);
    const functionName = cfn.functionName.toString();
    const { args, muxedRecipients } = decodeRawArgsWithCap84(cfn.args);
    const isPrivileged = PRIVILEGED_AUTH_FUNCTIONS.has(functionName);
    const isDeclared = isCallDeclared(contractId, functionName, declaredCalls);

    if (isPrivileged && !isDeclared) {
      const reason = `Undeclared privileged authorization "${functionName}" on contract ${contractId} at auth depth ${depth}.`;
      unexpectedCalls.push({
        contractId,
        functionName,
        reason,
        authDepth: depth,
      });
      warnings.push({
        code: 'UNDECLARED_PRIVILEGED_AUTH',
        severity: 'HIGH',
        message: reason,
        details: { contractId, functionName, authDepth: depth },
      });
    }

    return {
      functionType: 'CONTRACT_FN',
      contractId,
      functionName,
      args,
      subInvocations,
      isPrivileged,
      isDeclared,
      depth,
      muxedRecipients: muxedRecipients.length > 0 ? muxedRecipients : undefined,
    };
  }

  return {
    functionType:
      fn.type === 'sorobanAuthorizedFunctionTypeCreateContractV2HostFn'
        ? 'CREATE_CONTRACT_V2'
        : 'CREATE_CONTRACT',
    args: [],
    subInvocations,
    isPrivileged: false,
    isDeclared: false,
    depth,
  };
}

/**
 * Simulation Lie Detector (`simulateDiff`):
 * Calls Soroban RPC `simulateTransaction` with `{ authMode: 'record' }`,
 * extracts ground-truth `stateChanges[]` balance deltas, discards diagnostic events,
 * verifies SAC `contractId` before trusting any `"transfer"` event topic,
 * recursively walks `results[0].auth[*]` to flag undeclared privileged calls,
 * decodes CAP-84 `W...` / `to_muxed_id`, and warns on `restorePreamble` or distant expiration.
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

  const client =
    options.rpcClient ?? createSorobanRpcClient({ rpcUrl, networkPassphrase, fetchFn });

  const sim = await client.simulateTransaction(txXdr, { authMode: 'record' });
  const latestLedger = sim.latestLedger ?? 0;

  if (sim.error) {
    return {
      ok: false,
      latestLedger,
      minResourceFee: sim.minResourceFee,
      stateChanges: [],
      rawStateChangeCount: sim.stateChanges?.length ?? 0,
      authTree: [],
      events: [],
      restorePreamble: sim.restorePreamble,
      unexpectedCalls: [],
      warnings: [
        {
          code: 'SIMULATION_ERROR',
          severity: 'HIGH',
          message: `Soroban simulation failed: ${sim.error}`,
        },
      ],
      error: sim.error,
    };
  }

  const warnings: PaneWarning[] = [];
  const unexpectedCalls: UnexpectedCall[] = [];
  const verifiedSacSet = new Set(verifiedSacContractIds);

  // 1. Check restorePreamble
  if (sim.restorePreamble) {
    warnings.push({
      code: 'RESTORE_PREAMBLE_REQUIRED',
      severity: 'MEDIUM',
      message: `Transaction requires archived state restoration (minResourceFee: ${sim.restorePreamble.minResourceFee}). Re-simulate before signing.`,
      details: { minResourceFee: sim.restorePreamble.minResourceFee },
    });
  }

  // 2. Ground-truth stateChanges[] balance deltas
  const rawStateChanges = sim.stateChanges ?? [];
  const stateChanges: BalanceDelta[] = [];
  for (const sc of rawStateChanges) {
    const delta = extractBalanceDeltaFromStateChange(sc, networkPassphrase, extraSacAssets);
    if (delta) {
      stateChanges.push(delta);
    }
  }

  // 3. Recursively walk results[0].auth[*]
  const authTree: SimulatedAuthNode[] = [];
  const refLedger = currentLedger ?? (latestLedger > 0 ? latestLedger : undefined);
  const rawAuthList = sim.results?.[0]?.auth ?? [];

  for (const authB64 of rawAuthList) {
    let authEntry: xdr.SorobanAuthorizationEntry;
    try {
      authEntry = xdr.SorobanAuthorizationEntry.fromXdr(authB64, 'base64');
    } catch {
      continue;
    }

    // Check distant signatureExpirationLedger on address credentials
    const creds = authEntry.credentials;
    let sigExpLedger: number | undefined;
    if (creds.type === 'sorobanCredentialsAddress') {
      sigExpLedger = creds.address.signatureExpirationLedger;
    } else if (creds.type === 'sorobanCredentialsAddressV2') {
      sigExpLedger = creds.addressV2.signatureExpirationLedger;
    } else if (creds.type === 'sorobanCredentialsAddressWithDelegates') {
      sigExpLedger = creds.addressWithDelegates.addressCredentials.signatureExpirationLedger;
    }

    if (sigExpLedger !== undefined && refLedger !== undefined) {
      const distFlag = checkDistantExpiryFlag(sigExpLedger, refLedger, distantExpiryLedgers, {
        source: 'credentials',
      });
      if (distFlag) {
        warnings.push({
          code: distFlag.code,
          severity: distFlag.severity,
          message: distFlag.message,
          details: distFlag.details,
        });
      }
    }

    authTree.push(
      walkAuthorizedInvocation(
        authEntry.rootInvocation,
        0,
        declaredCalls,
        unexpectedCalls,
        warnings,
      ),
    );
  }

  // 4. Parse events[]: discard diagnostic events, verify SAC contractId for "transfer" events, decode CAP-84
  const events: VerifiedEvent[] = [];
  for (const evB64 of sim.events ?? []) {
    let diag: xdr.DiagnosticEvent;
    try {
      diag = xdr.DiagnosticEvent.fromXdr(evB64, 'base64');
    } catch {
      continue;
    }

    if (!diag.inSuccessfulContractCall) {
      continue;
    }
    const ev = diag.event;
    // Discard diagnostic and system events; only inspect contract events
    if (ev.type.name !== 'contract') {
      continue;
    }

    const contractId = ev.contractId
      ? StrKey.encodeContract(toUint8Array(ev.contractId.toBytes()))
      : undefined;
    const v0 = ev.body.v0;
    const topics = v0.topics.map(formatScValRaw);
    const data = formatScValRaw(v0.data);

    const isTransferTopic = topics[0] === 'transfer';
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

    // Decode CAP-84 muxed recipient from event data map (to_muxed_id) or W... topic address
    let muxedRecipient: DecodedMuxedRecipient | undefined =
      decodeToMuxedIdMap(v0.data) ?? undefined;
    if (!muxedRecipient) {
      for (const topicVal of v0.topics) {
        const decoded = decodeToMuxedIdMap(topicVal);
        if (decoded) {
          muxedRecipient = decoded;
          break;
        }
      }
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
    ok: true,
    latestLedger,
    minResourceFee: sim.minResourceFee,
    stateChanges,
    rawStateChangeCount: rawStateChanges.length,
    authTree,
    events,
    restorePreamble: sim.restorePreamble,
    unexpectedCalls,
    warnings,
  };
}
