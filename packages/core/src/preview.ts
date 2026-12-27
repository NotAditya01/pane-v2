import { ownMethod } from './sac.js';
import { Networks, extractBaseAddress } from '@stellar/stellar-sdk';
import { decodeMuxedContract } from './cap84.js';
import {
  formatAmount,
  formatBool,
  formatDuration,
  formatEnum,
  formatPercent,
  formatTimestamp,
} from './format.js';
import { authMismatchFreighter2196Flag, checkDistantExpiryFlag, checkInfiniteAllowanceFlag } from './risks.js';
import { checkQuorum } from './quorum.js';
import { resolveContractExecutable } from './resolver.js';
import { createSorobanRpcClient, isValidLedgerRange, isValidPositiveLedger } from './rpc.js';
import {
  SAC_BUILTIN_FUNCTIONS,
  SAC_POSITIONAL_SPECS,
  computeSacContractId,
  resolveVerifiedSacAsset,
} from './sac.js';
import { simulateDiff } from './simulate.js';
import type {
  BalanceDelta,
  BuildPreviewOptions,
  DecodedRawArg,
  DecodedXdrPayload,
  DescriptorDocument,
  FormattedIntentSummary,
  FunctionDescriptor,
  PanePreview,
  PaneStatus,
  PaneWarning,
  Sep48FunctionSpec,
  Sep48Spec,
  SimulateDiffResult,
  TokenMetadata,
  VerifyManifestResult,
  VerifyManifestStatus,
} from './types.js';
import { validateDescriptor } from './validator.js';
import { verifyManifest } from './verify-manifest.js';
import {
  checkScValMatchesType,
  assertPreimageNetwork,
  decodeXdr,
  extractValueAtPath,
  formatScValRaw,
  scAddressToAuthorizerBase,
  scAddressToStrKey,
  scValToBigIntSafe,
} from './xdr.js';

export interface FormatIntentOptions {
  contractId?: string;
  functionName?: string;
  decoded?: DecodedXdrPayload;
  isSac?: boolean;
  sacMetadata?: TokenMetadata;
  sep48Spec?: Sep48Spec;
  networkPassphrase?: string;
  extraSacAssets?: Array<{ code: string; issuer?: string; isNative?: boolean }>;
}

const VERIFY_STATUS_RANK: Readonly<Record<VerifyManifestStatus, number>> = {
  revoked: 5,
  mismatch: 4,
  stale: 3,
  unverified: 2,
  verified: 1,
};

function combineVerifyStatus(
  a: VerifyManifestStatus,
  b: VerifyManifestStatus,
): VerifyManifestStatus {
  return VERIFY_STATUS_RANK[a] >= VERIFY_STATUS_RANK[b] ? a : b;
}

function normalizeRecipientAddress(addr: string): string {
  if (addr.startsWith('M')) {
    try {
      return extractBaseAddress(addr);
    } catch {
      return addr;
    }
  }
  if (addr.startsWith('W')) {
    const dec = decodeMuxedContract(addr);
    if (dec) return dec.contractId;
  }
  return addr;
}

function parseManifestDoc(
  manifest: string | DescriptorDocument | null | undefined,
): DescriptorDocument | null {
  if (!manifest) return null;
  if (typeof manifest !== 'string') return manifest;
  const res = validateDescriptor(manifest);
  return res.document ?? null;
}

function buildRawFallbackSummary(params: {
  contractId?: string;
  functionName?: string;
  rawArgs: DecodedRawArg[];
  diff?: SimulateDiffResult | null;
  fallbackReason?: string;
}): FormattedIntentSummary {
  const { contractId, functionName, rawArgs, diff, fallbackReason } = params;
  const fields: Array<{ label: string; value: string }> = [];
  if (contractId) fields.push({ label: 'Contract', value: contractId });
  if (functionName) fields.push({ label: 'Function', value: functionName });
  for (const arg of rawArgs) {
    fields.push({
      label: arg.name ?? `arg[${arg.index}]`,
      value: arg.rawValue,
    });
  }
  const balanceDeltas = (diff?.stateChanges ?? []).map((sc) => {
    const deltaText =
      sc.formattedDelta ?? `${sc.delta >= 0n ? '+' : ''}${sc.delta.toString(10)} ${sc.asset}`;
    return `${sc.account}: ${deltaText}`;
  });
  const warnings = (diff?.warnings ?? []).map((w) => `[${w.code}] ${w.message}`);
  return {
    headline: functionName
      ? `Call ${functionName}${contractId ? ` on ${contractId}` : ''}`
      : 'Soroban contract interaction',
    mode: 'raw_fallback',
    contractId,
    functionName,
    fields,
    omittedParameterCount: 0,
    fallbackReason,
    balanceDeltas,
    warnings,
  };
}

/**
 * Pure offline intent formatter (C3):
 * Resolves every descriptor field strictly through `field.path` + verified `Sep48FunctionSpec`
 * (or `SAC_POSITIONAL_SPECS` for built-in SAC functions), validates arity including 0-arg calls,
 * enforces runtime types, applies formatters, exposes omitted parameter counts, and falls back
 * to raw arguments on ANY extraction or type failure. Performs zero network calls.
 */
export function formatIntent(
  manifest: string | DescriptorDocument | null | undefined,
  diff?: SimulateDiffResult | null,
  options?: FormatIntentOptions,
): FormattedIntentSummary {
  const firstOp = options?.decoded?.operations[0];
  const preimageInv = options?.decoded?.preimageAuth?.invocation;

  const contractId =
    options?.contractId ?? firstOp?.contractId ?? preimageInv?.contractId;
  const functionName =
    options?.functionName ?? firstOp?.functionName ?? preimageInv?.functionName;
  const rawArgs = firstOp?.args ?? preimageInv?.args ?? [];
  const hasDecodedInvocation = Boolean(firstOp || preimageInv);

  // C2: For verified SACs, ALWAYS use trusted built-in SAC descriptors and positional specs
  let fnDescriptor: FunctionDescriptor | undefined;
  let fnSpec: Sep48FunctionSpec | undefined;
  const structs = options?.sep48Spec?.structs ?? {};

  if (options?.isSac) {
    fnDescriptor = ownMethod(SAC_BUILTIN_FUNCTIONS, functionName);
    fnSpec = ownMethod(SAC_POSITIONAL_SPECS, functionName);
  } else {
    const doc = parseManifestDoc(manifest);
    fnDescriptor = ownMethod(doc?.functions, functionName);
    fnSpec = functionName
      ? options?.sep48Spec?.functions.find((f) => f.name === functionName)
      : undefined;
  }

  if (!fnDescriptor) {
    return buildRawFallbackSummary({
      contractId,
      functionName,
      rawArgs,
      diff,
      fallbackReason: functionName
        ? `No trusted descriptor available for function "${functionName}".`
        : 'No function invocation found.',
    });
  }

  const fields: Array<{ label: string; value: string }> = [];
  if (contractId) fields.push({ label: 'Contract', value: contractId });
  if (functionName) fields.push({ label: 'Function', value: functionName });

  // C3: Always validate arity when a decoded invocation or function spec is present (including 0-arg calls!)
  let omittedParameterCount = 0;
  let omittedFieldCount = 0;
  if (hasDecodedInvocation || fnSpec) {
    if (!fnSpec) {
      return buildRawFallbackSummary({
        contractId,
        functionName,
        rawArgs,
        diff,
        fallbackReason: `Missing verified SEP-48 spec for function "${functionName ?? ''}"; forced raw fallback.`,
      });
    }
    if (rawArgs.length !== fnSpec.inputs.length) {
      return buildRawFallbackSummary({
        contractId,
        functionName,
        rawArgs,
        diff,
        fallbackReason: `Argument count mismatch: expected ${fnSpec.inputs.length}, got ${rawArgs.length}.`,
      });
    }

    const scVals = rawArgs.map((a) => a.scVal);
    const displayedTopInputs = new Set<string>();
    const networkPassphrase = options?.networkPassphrase ?? Networks.TESTNET;

    for (const field of fnDescriptor.fields ?? []) {
      const extracted = extractValueAtPath(
        field.path,
        scVals,
        fnSpec.inputs,
        structs,
        true,
      );
      if (extracted.status === 'omitted') {
        omittedFieldCount++;
        continue;
      }
      if (extracted.status === 'error') {
        return buildRawFallbackSummary({
          contractId,
          functionName,
          rawArgs,
          diff,
          fallbackReason: `Field "${field.label}" path extraction failed: ${extracted.reason}`,
        });
      }
      if (!checkScValMatchesType(extracted.value, extracted.specType, 'field')) {
        return buildRawFallbackSummary({
          contractId,
          functionName,
          rawArgs,
          diff,
          fallbackReason: `Field "${field.label}" SCVal type mismatch (expected ${extracted.specType.kind}, got ${extracted.value.type}).`,
        });
      }

      displayedTopInputs.add(field.path[0]);
      let formattedValue = formatScValRaw(extracted.value);

      if (field.format === 'amount') {
        const amt = scValToBigIntSafe(extracted.value);
        if (amt === null) {
          return buildRawFallbackSummary({
            contractId,
            functionName,
            rawArgs,
            diff,
            fallbackReason: `Field "${field.label}" is not an integer SCVal for amount format.`,
          });
        }
        let tokenContractId = contractId;
        if (field.token && 'path' in field.token) {
          const tokExt = extractValueAtPath(
            field.token.path,
            scVals,
            fnSpec.inputs,
            structs,
            false,
          );
          if (
            tokExt.status !== 'ok' ||
            !checkScValMatchesType(tokExt.value, tokExt.specType, 'token') ||
            tokExt.value.type !== 'scvAddress'
          ) {
            return buildRawFallbackSummary({
              contractId,
              functionName,
              rawArgs,
              diff,
              fallbackReason: `Field "${field.label}" token.path could not be resolved to an address.`,
            });
          }
          tokenContractId = scAddressToStrKey(tokExt.value.address);
        }

        const tokenMeta =
          (tokenContractId && options?.sacMetadata?.contractId === tokenContractId
            ? options.sacMetadata
            : undefined) ??
          (tokenContractId
            ? resolveVerifiedSacAsset(tokenContractId, networkPassphrase, options?.extraSacAssets)
            : null);

        const res = formatAmount(
          amt,
          tokenMeta ??
            (tokenContractId
              ? {
                  contractId: tokenContractId,
                  symbol: '',
                  decimals: -1,
                  source: 'contract',
                }
              : null),
        );
        if (res.symbolInvalid) {
          return buildRawFallbackSummary({
            contractId,
            functionName,
            rawArgs,
            diff,
            fallbackReason: `Field "${field.label}" token symbol violates printable ASCII rule.`,
          });
        }
        formattedValue = res.formatted;
      } else if (field.format === 'percent') {
        const num = scValToBigIntSafe(extracted.value);
        if (num === null || field.decimals === undefined) {
          return buildRawFallbackSummary({
            contractId,
            functionName,
            rawArgs,
            diff,
            fallbackReason: `Field "${field.label}" invalid percent format.`,
          });
        }
        formattedValue = formatPercent(num, field.decimals);
      } else if (field.format === 'timestamp') {
        const num = scValToBigIntSafe(extracted.value);
        const ts = num !== null ? formatTimestamp(num) : null;
        if (!ts) {
          return buildRawFallbackSummary({
            contractId,
            functionName,
            rawArgs,
            diff,
            fallbackReason: `Field "${field.label}" timestamp out of RFC 3339 range.`,
          });
        }
        formattedValue = ts;
      } else if (field.format === 'duration') {
        const num = scValToBigIntSafe(extracted.value);
        if (num === null) {
          return buildRawFallbackSummary({
            contractId,
            functionName,
            rawArgs,
            diff,
            fallbackReason: `Field "${field.label}" invalid duration value.`,
          });
        }
        formattedValue = formatDuration(num);
      } else if (field.format === 'bool') {
        if (extracted.value.type !== 'scvBool') {
          return buildRawFallbackSummary({
            contractId,
            functionName,
            rawArgs,
            diff,
            fallbackReason: `Field "${field.label}" is not a boolean SCVal.`,
          });
        }
        formattedValue = formatBool(extracted.value.b, field.true ?? 'true', field.false ?? 'false');
      } else if (field.format === 'enum') {
        const num = scValToBigIntSafe(extracted.value);
        const mapped = num !== null && field.values ? formatEnum(num, field.values) : null;
        if (mapped === null) {
          return buildRawFallbackSummary({
            contractId,
            functionName,
            rawArgs,
            diff,
            fallbackReason: `Field "${field.label}" enum value is unmapped.`,
          });
        }
        formattedValue = mapped;
      }

      fields.push({ label: field.label, value: formattedValue });
    }

    // Count top-level inputs not covered by any field
    for (const inp of fnSpec.inputs) {
      if (!displayedTopInputs.has(inp.name)) {
        omittedParameterCount++;
      }
    }
  }

  const balanceDeltas = (diff?.stateChanges ?? []).map((sc) => {
    const deltaText =
      sc.formattedDelta ?? `${sc.delta >= 0n ? '+' : ''}${sc.delta.toString(10)} ${sc.asset}`;
    return `${sc.account}: ${deltaText}`;
  });
  const warnings = (diff?.warnings ?? []).map((w) => `[${w.code}] ${w.message}`);

  return {
    headline: fnDescriptor.intent,
    mode: 'described',
    contractId,
    functionName,
    fields,
    omittedParameterCount,
    omittedFieldCount,
    balanceDeltas,
    warnings,
  };
}

function normalizeDeltaAssetId(sc: BalanceDelta, networkPassphrase: string): string {
  if (sc.assetContractId) return sc.assetContractId;
  if (sc.asset === 'XLM' && !sc.assetIssuer) {
    try {
      return computeSacContractId({ code: 'XLM', isNative: true }, networkPassphrase);
    } catch {
      return 'XLM';
    }
  }
  if (sc.assetSymbol && sc.assetIssuer) {
    try {
      return computeSacContractId(
        { code: sc.assetSymbol, issuer: sc.assetIssuer },
        networkPassphrase,
      );
    } catch {
      return sc.asset;
    }
  }
  return sc.asset;
}

/**
 * H2: Explicit spending & SAC transfer reconciliation (no heuristic regexes):
 *  - Built-in SAC `transfer(from, to, amount)`: reconciles BOTH expected payer debit AND expected
 *    destination credit amounts (handling self-transfer `from === to` and `amount === 0n` cleanly).
 *  - Custom descriptors: uses explicit `field.role === 'spend'` (or a single unambiguous `amount`
 *    field); if multiple `amount` fields exist without explicit roles, withholds `verified` as
 *    ambiguous (`unreconciled = true`) instead of summing informational fields into the spend cap.
 *  - Aggregates all debits per `(account, normalizedAsset)` before checking bounds.
 *  - Flags unauthorized user (`G...`) debits as `intent_mismatch`, and conservatively withholds
 *    `verified` (`unreconciled = true`) on ambiguous third-party contract (`C...`) pool outflows.
 */
function reconcileSpendingIntent(params: {
  stateChanges: BalanceDelta[];
  fnDescriptor?: FunctionDescriptor;
  fnSpec?: Sep48FunctionSpec;
  structs: Sep48Spec['structs'];
  rawArgs: DecodedRawArg[];
  contractId?: string;
  functionName?: string;
  isSac: boolean;
  sacMetadata?: TokenMetadata;
  networkPassphrase: string;
  extraSacAssets?: Array<{ code: string; issuer?: string; isNative?: boolean }>;
}): { warnings: PaneWarning[]; intentMismatch: boolean; unreconciled: boolean } {
  const {
    stateChanges,
    fnDescriptor,
    fnSpec,
    structs = {},
    rawArgs,
    contractId,
    functionName,
    isSac,
    sacMetadata,
    networkPassphrase,
    extraSacAssets,
  } = params;

  const debits = stateChanges.filter((sc) => sc.delta < 0n);
  const credits = stateChanges.filter((sc) => sc.delta > 0n);

  if (isSac && functionName === 'burn') {
    const from = rawArgs[0]?.scVal;
    const amount = rawArgs[1]?.scVal;
    const expected = amount?.type === 'scvI128' ? scValToBigIntSafe(amount) : null;
    const mismatch = (message: string) => ({
      warnings: [{ code: 'INTENT_MISMATCH', severity: 'HIGH', message }] as PaneWarning[],
      intentMismatch: true,
      unreconciled: false,
    });
    if (!contractId || rawArgs.length !== 2 || from?.type !== 'scvAddress' ||
        !['scAddressTypeAccount', 'scAddressTypeContract'].includes(from.address.type) ||
        expected === null || expected < 0n) {
      return mismatch('Invalid SAC burn source or amount.');
    }
    const holder = scAddressToAuthorizerBase(from.address);
    let burned = 0n;
    for (const change of stateChanges) {
      if (change.delta === 0n) continue;
      const sameAsset = normalizeDeltaAssetId(change, networkPassphrase) === contractId;
      if (change.delta > 0n && !sameAsset) continue;
      if (!sameAsset || normalizeRecipientAddress(change.account) !== holder || change.delta > 0n) {
        return mismatch('SAC burn produced an unexpected asset, account or credit.');
      }
      if (burned !== 0n || holder === sacMetadata?.issuer) {
        return mismatch('SAC burn reported duplicate or impossible issuer debits.');
      }
      burned = -change.delta;
    }
    if (expected > 0n && burned === 0n) {
      return {
        warnings: [{ code: 'INTENT_UNRECONCILED_SPENDING', severity: 'HIGH',
          message: 'Missing sender debit evidence for SAC burn.' }],
        intentMismatch: false,
        unreconciled: true,
      };
    }
    if (burned !== expected) return mismatch('SAC burn debit differs from the declared amount.');
    return { warnings: [], intentMismatch: false, unreconciled: false };
  }

  // Built-in SAC `transfer(from, to, amount)` full debit + credit reconciliation (even when debits is empty!)
  if (isSac && functionName === 'transfer' && contractId && fnSpec && rawArgs.length === fnSpec.inputs.length) {
    const scVals = rawArgs.map((a) => a.scVal);
    const fromExt = extractValueAtPath(['from'], scVals, fnSpec.inputs, structs, false);
    const toExt = extractValueAtPath(['to'], scVals, fnSpec.inputs, structs, false);
    const amtExt = extractValueAtPath(['amount'], scVals, fnSpec.inputs, structs, false);

    if (
      fromExt.status !== 'ok' ||
      fromExt.value.type !== 'scvAddress' ||
      toExt.status !== 'ok' ||
      toExt.value.type !== 'scvAddress' ||
      amtExt.status !== 'ok'
    ) {
      return {
        warnings: [
          {
            code: 'INTENT_UNRECONCILED_SPENDING',
            severity: 'HIGH',
            message: 'Could not extract from/to/amount arguments for SAC transfer reconciliation.',
          },
        ],
        intentMismatch: false,
        unreconciled: true,
      };
    }

    const expectedFrom = normalizeRecipientAddress(scAddressToAuthorizerBase(fromExt.value.address));
    const expectedTo = normalizeRecipientAddress(scAddressToStrKey(toExt.value.address));
    const expectedAmount = scValToBigIntSafe(amtExt.value);
    if (expectedAmount === null || expectedAmount < 0n) {
      return {
        warnings: [
          {
            code: 'INTENT_MISMATCH',
            severity: 'HIGH',
            message: 'SAC transfer amount is negative or non-integer.',
          },
        ],
        intentMismatch: true,
        unreconciled: false,
      };
    }

    const warnings: PaneWarning[] = [];
    let intentMismatch = false;
    let unreconciled = false;

    // Any debit on a DIFFERENT asset is an unexpected asset drain
    for (const d of debits) {
      if (normalizeDeltaAssetId(d, networkPassphrase) !== contractId) {
        intentMismatch = true;
        warnings.push({
          code: 'INTENT_MISMATCH',
          severity: 'HIGH',
          message: `SAC transfer unexpectedly debited unrelated asset ${d.asset}.`,
        });
      }
    }

    const assetDebits = debits.filter(
      (d) => normalizeDeltaAssetId(d, networkPassphrase) === contractId,
    );
    const assetCredits = credits.filter(
      (c) => normalizeDeltaAssetId(c, networkPassphrase) === contractId,
    );

    let fromDebitTotal = 0n;
    for (const d of assetDebits) {
      const acct = normalizeRecipientAddress(d.account);
      if (acct !== expectedFrom) {
        intentMismatch = true;
        warnings.push({
          code: 'INTENT_MISMATCH',
          severity: 'HIGH',
          message: `SAC transfer debited unexpected account ${d.account} (expected ${expectedFrom}).`,
        });
      } else {
        fromDebitTotal += -d.delta;
      }
    }

    let toCreditTotal = 0n;
    for (const c of assetCredits) {
      const acct = normalizeRecipientAddress(c.account);
      if (acct !== expectedTo) {
        intentMismatch = true;
        warnings.push({
          code: 'INTENT_MISMATCH',
          severity: 'HIGH',
          message: `SAC transfer credited unexpected recipient ${c.account} instead of declared recipient ${expectedTo}.`,
        });
      } else {
        toCreditTotal += c.delta;
      }
    }

    if (expectedAmount === 0n || expectedFrom === expectedTo) {
      if (fromDebitTotal > 0n || toCreditTotal > 0n) {
        intentMismatch = true;
        warnings.push({
          code: 'INTENT_MISMATCH',
          severity: 'HIGH',
          message: `SAC ${expectedAmount === 0n ? 'zero-value' : 'self'} transfer produced unexpected net balance movement.`,
        });
      }
      return { warnings, intentMismatch, unreconciled };
    }

    // H2: Issuer-aware SAC transfer reconciliation for non-native issued assets
    const resolvedSacMeta =
      sacMetadata ?? resolveVerifiedSacAsset(contractId, networkPassphrase, extraSacAssets);
    const assetIssuer =
      resolvedSacMeta && !resolvedSacMeta.isNative && resolvedSacMeta.issuer
        ? resolvedSacMeta.issuer
        : undefined;

    if (assetIssuer && expectedFrom === assetIssuer) {
      // H2: Issuer distribution / mint: no debit from issuer expected; reject any unexpected issuer debit!
      if (fromDebitTotal > 0n) {
        intentMismatch = true;
        warnings.push({
          code: 'INTENT_MISMATCH',
          severity: 'HIGH',
          message: `SAC issuer distribution unexpectedly debited issuer ${assetIssuer} by ${fromDebitTotal.toString(10)}.`,
        });
      }
      if (toCreditTotal !== expectedAmount) {
        if (toCreditTotal === 0n) {
          unreconciled = true;
          warnings.push({
            code: 'INTENT_UNRECONCILED_SPENDING',
            severity: 'MEDIUM',
            message: `SAC issuer distribution of ${expectedAmount.toString(10)} produced no recipient credit evidence.`,
          });
        } else {
          intentMismatch = true;
          warnings.push({
            code: 'INTENT_MISMATCH',
            severity: 'HIGH',
            message: `SAC issuer distribution recipient credit ${toCreditTotal.toString(10)} does not match declared amount ${expectedAmount.toString(10)}.`,
          });
        }
      }
      return { warnings, intentMismatch, unreconciled };
    }

    if (assetIssuer && expectedTo === assetIssuer) {
      // H2: Return / burn to issuer: no credit on issuer expected; reject any unexpected issuer credit!
      if (toCreditTotal > 0n) {
        intentMismatch = true;
        warnings.push({
          code: 'INTENT_MISMATCH',
          severity: 'HIGH',
          message: `SAC return to issuer unexpectedly credited issuer ${assetIssuer} by ${toCreditTotal.toString(10)}.`,
        });
      }
      if (fromDebitTotal !== expectedAmount) {
        if (fromDebitTotal === 0n) {
          unreconciled = true;
          warnings.push({
            code: 'INTENT_UNRECONCILED_SPENDING',
            severity: 'MEDIUM',
            message: `SAC return to issuer of ${expectedAmount.toString(10)} produced no sender debit evidence.`,
          });
        } else {
          intentMismatch = true;
          warnings.push({
            code: 'INTENT_MISMATCH',
            severity: 'HIGH',
            message: `SAC return to issuer sender debit ${fromDebitTotal.toString(10)} does not match declared amount ${expectedAmount.toString(10)}.`,
          });
        }
      }
      return { warnings, intentMismatch, unreconciled };
    }

    // Standard non-zero, non-issuer transfer where from !== to:
    if (fromDebitTotal > expectedAmount) {
      intentMismatch = true;
      warnings.push({
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `SAC transfer debited ${fromDebitTotal.toString(10)} exceeding declared amount ${expectedAmount.toString(10)}.`,
      });
    } else if (fromDebitTotal === 0n && toCreditTotal === 0n) {
      unreconciled = true;
      warnings.push({
        code: 'INTENT_UNRECONCILED_SPENDING',
        severity: 'MEDIUM',
        message: `SAC transfer of ${expectedAmount.toString(10)} produced no balance delta evidence in simulation.`,
      });
    } else if (fromDebitTotal !== expectedAmount) {
      intentMismatch = true;
      warnings.push({
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `SAC transfer payer debit ${fromDebitTotal.toString(10)} does not match declared amount ${expectedAmount.toString(10)}.`,
      });
    }

    if (toCreditTotal !== expectedAmount && (fromDebitTotal > 0n || toCreditTotal > 0n)) {
      intentMismatch = true;
      warnings.push({
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `SAC transfer recipient credit ${toCreditTotal.toString(10)} does not match declared amount ${expectedAmount.toString(10)}.`,
      });
    }

    return { warnings, intentMismatch, unreconciled };
  }

  if (debits.length === 0) {
    return { warnings: [], intentMismatch: false, unreconciled: false };
  }

  // Non-spending built-in SAC calls (approve, trust) should not debit balances
  if (isSac && (functionName === 'approve' || functionName === 'trust')) {
    return {
      warnings: [
        {
          code: 'INTENT_MISMATCH',
          severity: 'HIGH',
          message: `SAC "${functionName}" unexpectedly debited ${debits.length} balance(s) during simulation.`,
          details: {
            debits: debits.map((d) => ({
              account: d.account,
              asset: d.asset,
              delta: d.delta.toString(),
            })),
          },
        },
      ],
      intentMismatch: true,
      unreconciled: false,
    };
  }

  if (!fnDescriptor || !fnSpec || rawArgs.length !== fnSpec.inputs.length) {
    return {
      warnings: [
        {
          code: 'INTENT_UNRECONCILED_SPENDING',
          severity: 'HIGH',
          message: `Simulation debited ${debits.length} balance(s), but no verified descriptor spec was available to reconcile expected spending.`,
        },
      ],
      intentMismatch: false,
      unreconciled: true,
    };
  }

  const scVals = rawArgs.map((a) => a.scVal);

  // H2: Bind expected spending strictly to the descriptor's `auth` payer; if absent, withhold verified
  let expectedPayer: string | null = null;
  if (fnDescriptor.auth) {
    const authExt = extractValueAtPath(fnDescriptor.auth, scVals, fnSpec.inputs, structs, false);
    if (authExt.status === 'ok' && authExt.value.type === 'scvAddress') {
      expectedPayer = scAddressToAuthorizerBase(authExt.value.address);
    }
  }
  if (!expectedPayer) {
    return {
      warnings: [
        {
          code: 'INTENT_UNRECONCILED_SPENDING',
          severity: 'HIGH',
          message: `Spending authority could not be established for "${functionName ?? ''}" (missing or unresolvable descriptor auth path).`,
        },
      ],
      intentMismatch: false,
      unreconciled: true,
    };
  }

  // H2: Aggregate ALL debits per (account, normalizedAsset) FIRST so counterparty contract debits
  // are classified conservatively BEFORE checking whether the descriptor declares spending fields!
  const aggregatedDebits = new Map<
    string,
    { account: string; assetKey: string; assetLabel: string; totalOutflow: bigint }
  >();

  for (const debit of debits) {
    const assetKey = normalizeDeltaAssetId(debit, networkPassphrase);
    const mapKey = `${debit.account}::${assetKey}`;
    const existing = aggregatedDebits.get(mapKey);
    const outflow = -debit.delta;
    if (existing) {
      existing.totalOutflow += outflow;
    } else {
      aggregatedDebits.set(mapKey, {
        account: debit.account,
        assetKey,
        assetLabel: debit.asset,
        totalOutflow: outflow,
      });
    }
  }

  const warnings: PaneWarning[] = [];
  let intentMismatch = false;
  let unreconciled = false;

  const payerDebits: Array<{ account: string; assetKey: string; assetLabel: string; totalOutflow: bigint }> = [];

  for (const agg of aggregatedDebits.values()) {
    if (agg.account !== expectedPayer) {
      // H2: Distinguish unauthorized user account (`G...`) debits from ambiguous third-party contract (`C...`) pool outflows
      if (!isSac && agg.account.startsWith('C')) {
        unreconciled = true;
        warnings.push({
          code: 'COUNTERPARTY_CONTRACT_DEBIT',
          severity: 'MEDIUM',
          message: `Third-party contract ${agg.account} debited ${agg.totalOutflow.toString(10)} of ${agg.assetLabel}; withholding verified status.`,
          details: {
            account: agg.account,
            expectedPayer,
            asset: agg.assetLabel,
            outflow: agg.totalOutflow.toString(10),
          },
        });
      } else {
        intentMismatch = true;
        warnings.push({
          code: 'INTENT_MISMATCH',
          severity: 'HIGH',
          message: `Unexpected payer ${agg.account} debited ${agg.totalOutflow.toString(10)} of ${agg.assetLabel} (expected payer ${expectedPayer}).`,
          details: {
            account: agg.account,
            expectedPayer,
            asset: agg.assetLabel,
            outflow: agg.totalOutflow.toString(10),
          },
        });
      }
      continue;
    }
    payerDebits.push(agg);
  }

  if (payerDebits.length === 0) {
    return { warnings, intentMismatch, unreconciled };
  }

  // H2: Explicit spending semantics:
  //  - Built-in SAC spend methods (e.g. `burn`) use their trusted `format: 'amount'` field.
  //  - Custom (non-SAC) descriptors ONLY accept fields explicitly marked `role: 'spend'`!
  //    Never treat an untagged `format: 'amount'` field as spending authority.
  const amountFields = (fnDescriptor.fields ?? []).filter((f) => f.format === 'amount');
  const spendingFields = isSac
    ? amountFields
    : amountFields.filter((f) => f.role === 'spend');

  if (spendingFields.length === 0) {
    unreconciled = true;
    warnings.push({
      code: 'INTENT_UNRECONCILED_SPENDING',
      severity: 'MEDIUM',
      message: `Simulation debited payer ${expectedPayer}, but descriptor for "${functionName ?? ''}" has no explicit role="spend" amount field authorizing spending.`,
    });
    return { warnings, intentMismatch, unreconciled };
  }

  const expectedSpendByAsset = new Map<string, bigint>();
  const seenCanonicalSpendPaths = new Set<string>();

  for (const field of spendingFields) {
    const ext = extractValueAtPath(field.path, scVals, fnSpec.inputs, structs, true);
    if (ext.status !== 'ok') continue;

    // H2: Deduplicate aliased runtime paths (e.g. [0] and [-1] on a 1-element vector) so spend caps cannot be double-counted!
    const canonicalKey = JSON.stringify(ext.canonicalPath);
    if (seenCanonicalSpendPaths.has(canonicalKey)) {
      unreconciled = true;
      warnings.push({
        code: 'INTENT_ALIASED_SPEND_PATH',
        severity: 'MEDIUM',
        message: `Multiple role="spend" fields alias the same runtime argument location ${canonicalKey}; withholding verified status.`,
      });
      continue;
    }
    seenCanonicalSpendPaths.add(canonicalKey);

    const amount = scValToBigIntSafe(ext.value);
    if (amount === null || amount < 0n) continue;

    let tokenContractId = contractId;
    if (field.token && 'path' in field.token) {
      const tokExt = extractValueAtPath(field.token.path, scVals, fnSpec.inputs, structs, false);
      if (tokExt.status === 'ok' && tokExt.value.type === 'scvAddress') {
        tokenContractId = scAddressToStrKey(tokExt.value.address);
      }
    }
    if (!tokenContractId) continue;

    const prev = expectedSpendByAsset.get(tokenContractId) ?? 0n;
    expectedSpendByAsset.set(tokenContractId, prev + amount);
  }

  for (const agg of payerDebits) {
    const expectedMax = expectedSpendByAsset.get(agg.assetKey);
    if (expectedMax === undefined) {
      intentMismatch = true;
      warnings.push({
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `Unexpected asset drain: ${agg.account} debited ${agg.totalOutflow.toString(10)} of undeclared asset ${agg.assetLabel}.`,
        details: {
          account: agg.account,
          asset: agg.assetLabel,
          outflow: agg.totalOutflow.toString(10),
        },
      });
      continue;
    }

    if (agg.totalOutflow > expectedMax) {
      intentMismatch = true;
      warnings.push({
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `Excess debit detected for ${agg.assetLabel}: aggregated outflow ${agg.totalOutflow.toString(10)} exceeds declared maximum ${expectedMax.toString(10)}.`,
        details: {
          account: agg.account,
          asset: agg.assetLabel,
          simulatedOutflow: agg.totalOutflow.toString(10),
          declaredMax: expectedMax.toString(10),
        },
      });
    }
  }

  return { warnings, intentMismatch, unreconciled };
}

/**
 * Full Pane v2 clear-signing preview pipeline (`buildPreview`):
 *  1. Decodes base64 XDR (`TransactionEnvelope`, `FeeBump`, or SEP-43 `HashIDPreimage`).
 *  2. Resolves primary contract executable (§4.1 Wasm / SAC / CAP-85 ExternalRef).
 *  3. C2: For verified SACs, uses trusted built-in SAC descriptors and ignores external manifests.
 *  4. Verifies manifest (Wasm inspector + 3-layer validator + invoked function coverage H8 + quorum).
 *  5. Simulates transaction (with mode selection & `currentLedger` H4), validates structural completeness (H3),
 *     detects upgrades (H5) & malformed XDR (H6).
 *  6. H9: Enforces snapshot freshness & executable consistency across initial, verification, simulation,
 *     and post-simulation reads (rejects regressing ledgers & stale rechecks).
 *  7. H2: Reconciles aggregate, payer-bound simulation balance deltas & recipients against declared intent.
 *  8. C3 & H8: Renders intent strictly via path/spec extraction only when final policy permits it;
 *     forces raw fallback on revoked, intent_mismatch, stale, or unverified states.
 */
export async function buildPreview(options: BuildPreviewOptions): Promise<PanePreview> {
  const {
    xdr: txXdr,
    networkPassphrase,
    manifest: explicitManifest,
    registryUrl,
    rpcUrl,
    fetchFn,
    curators,
    quorum,
    registryContractId,
    skipSimulation = false,
    skipWasmInspect = false,
    extraSacAssets,
    currentLedger,
    distantExpiryLedgers,
  } = options;

  const checkedAt = new Date().toISOString();
  const raw = decodeXdr(txXdr);
  assertPreimageNetwork(raw, networkPassphrase);
  const warnings: PaneWarning[] = [];

  const hasSkippedOperations = Boolean(raw.skippedOperations && raw.skippedOperations.length > 0);
  if (raw.skippedOperations && raw.skippedOperations.length > 0) {
    for (const skipped of raw.skippedOperations) {
      warnings.push({
        code: 'UNSUPPORTED_OPERATION',
        severity: 'HIGH',
        message: `Operation #${skipped.operationIndex} (${skipped.kind}) is not a supported InvokeContract operation and cannot be clear-signed: ${skipped.reason}`,
        details: {
          operationIndex: skipped.operationIndex,
          kind: skipped.kind,
          reason: skipped.reason,
          authEntryCount: skipped.authEntries?.length ?? 0,
        },
      });
    }
  }

  const firstOp = raw.operations[0];
  const primaryContractId =
    firstOp?.contractId ?? raw.preimageAuth?.invocation.contractId;
  const primaryFunctionName =
    firstOp?.functionName ?? raw.preimageAuth?.invocation.functionName;
  const primaryRawArgs = firstOp?.args ?? raw.preimageAuth?.invocation.args ?? [];

  const client =
    options.rpcClient ?? createSorobanRpcClient({ rpcUrl, networkPassphrase, fetchFn });

  let resolvedContract: Awaited<ReturnType<typeof resolveContractExecutable>> | undefined;
  if (primaryContractId) {
    try {
      resolvedContract = await resolveContractExecutable({
        contractId: primaryContractId,
        networkPassphrase,
        rpcClient: client,
        extraSacAssets,
      });
    } catch (err) {
      warnings.push({
        code: 'CONTRACT_RESOLVE_ERROR',
        severity: 'MEDIUM',
        message: `Failed to resolve contract executable for ${primaryContractId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
    }
  }

  const isVerifiedSac = resolvedContract?.kind === 'stellar_asset';

  // C2: Never fetch or trust an external manifest for a verified SAC
  let manifestInput: string | DescriptorDocument | undefined = isVerifiedSac
    ? undefined
    : explicitManifest;

  if (isVerifiedSac && explicitManifest) {
    warnings.push({
      code: 'SAC_EXTERNAL_MANIFEST_IGNORED',
      severity: 'MEDIUM',
      message: `Ignoring external manifest for verified SAC ${primaryContractId}; using trusted built-in SAC descriptor.`,
    });
  }

  if (!isVerifiedSac && !manifestInput && registryUrl && resolvedContract?.effectiveWasmHash) {
    const httpFetch = fetchFn ?? globalThis.fetch;
    if (typeof httpFetch === 'function') {
      try {
        const url = `${registryUrl.replace(/\/$/, '')}/${resolvedContract.effectiveWasmHash}.json`;
        const resp = await httpFetch(url);
        if (resp.ok) {
          manifestInput = await resp.text();
        }
      } catch {
        // Non-fatal: proceed without manifest (unverified)
      }
    }
  }

  // Verify manifest if present (and not a SAC)
  let verification: VerifyManifestResult | undefined;
  if (!isVerifiedSac && manifestInput && primaryContractId) {
    verification = await verifyManifest({
      manifest: manifestInput,
      contractId: primaryContractId,
      networkPassphrase,
      rpcClient: client,
      curators,
      quorum,
      registryContractId,
      skipWasmInspect,
      extraSacAssets,
      functionName: primaryFunctionName,
    });
    warnings.push(...verification.warnings);
  } else if (resolvedContract) {
    warnings.push(...resolvedContract.warnings);
  }

  // H9: Use verification.effectiveWasmHash as authoritative target & check consistency with initial resolve
  let snapshotStale = false;
  // Keep the simulation ledger as provenance. Expiry must also respect newer observations.
  let expiryLedger = Math.max(0, ...[
    currentLedger, resolvedContract?.latestLedger, verification?.latestLedger,
    verification?.quorumReport?.latestLedger,
  ].filter(isValidPositiveLedger));
  const authoritativeWasmHash =
    verification?.effectiveWasmHash ?? resolvedContract?.effectiveWasmHash;
  if (
    resolvedContract?.effectiveWasmHash &&
    verification?.effectiveWasmHash &&
    resolvedContract.effectiveWasmHash !== verification.effectiveWasmHash
  ) {
    snapshotStale = true;
    warnings.push({
      code: 'STALE_ATTESTATION',
      severity: 'MEDIUM',
      message: `Executable hash drifted between initial resolution (${resolvedContract.effectiveWasmHash}) and manifest verification (${verification.effectiveWasmHash}).`,
    });
  }

  // Run simulation Lie Detector unless skipped (H4: forward currentLedger for offline preimages)
  let simulation: SimulateDiffResult | undefined;
  if (!skipSimulation) {
    const verifiedSacContractIds =
      isVerifiedSac && primaryContractId ? [primaryContractId] : [];

    simulation = await simulateDiff({
      xdr: txXdr,
      networkPassphrase,
      rpcClient: client,
      verifiedSacContractIds,
      extraSacAssets,
      currentLedger: expiryLedger || undefined,
      distantExpiryLedgers,
    });
    warnings.push(...simulation.warnings);
    if (isValidPositiveLedger(simulation.sacLookupLedger)) {
      expiryLedger = Math.max(expiryLedger, simulation.sacLookupLedger);
    }
    if (isValidPositiveLedger(simulation.latestLedger)) {
      expiryLedger = Math.max(expiryLedger, simulation.latestLedger);
    }
  }

  // H8: Preserve initial verification status separately for strict monotonic precedence
  const initialVerificationStatus = verification?.status;

  // H9: Snapshot freshness & ledger monotonicity check across verification & simulation
  let postSimQuorumStatus = verification?.quorumReport?.status;
  let ledgerProvenanceValid = true;

  // Locally derived offline SACs have sacMetadata and zero RPC calls; RPC-resolved SACs & all non-SACs MUST have valid ledger range (minLedger <= latestLedger)!
  const resolvedUsedRpc = Boolean(resolvedContract && (!isVerifiedSac || !resolvedContract.sacMetadata));
  if (resolvedUsedRpc && resolvedContract) {
    const resMin =
      resolvedContract.minLedger === undefined
        ? resolvedContract.latestLedger
        : resolvedContract.minLedger;
    if (!isValidLedgerRange(resMin, resolvedContract.latestLedger)) {
      ledgerProvenanceValid = false;
    }
  }
  if (verification) {
    const verMin =
      verification.minLedger === undefined
        ? verification.latestLedger
        : verification.minLedger;
    if (!isValidLedgerRange(verMin, verification.latestLedger)) {
      ledgerProvenanceValid = false;
    }
    if (verification.quorumReport) {
      const qMin =
        verification.quorumReport.minLedger === undefined
          ? verification.quorumReport.latestLedger
          : verification.quorumReport.minLedger;
      if (!isValidLedgerRange(qMin, verification.quorumReport.latestLedger)) {
        ledgerProvenanceValid = false;
      }
    }
  }

  if (
    simulation &&
    isValidPositiveLedger(simulation.latestLedger) &&
    primaryContractId &&
    (resolvedUsedRpc || authoritativeWasmHash)
  ) {
    const preLedgers = [
      resolvedContract?.minLedger,
      resolvedContract?.latestLedger,
      verification?.minLedger,
      verification?.latestLedger,
    ].filter((n): n is number => isValidPositiveLedger(n));

    const preMinLedger = preLedgers.length > 0 ? Math.min(...preLedgers) : 0;
    const preMaxLedger = preLedgers.length > 0 ? Math.max(...preLedgers) : 0;

    // H9: Reject regressing ledger observations (simulationLedger < verificationLedger)
    if (preMaxLedger > 0 && simulation.latestLedger < preMaxLedger) {
      snapshotStale = true;
      warnings.push({
        code: 'STALE_ATTESTATION',
        severity: 'MEDIUM',
        message: `Regressing ledger observation: simulation ran at ledger #${simulation.latestLedger}, older than verification ledger #${preMaxLedger}.`,
      });
    } else if (!isVerifiedSac && authoritativeWasmHash && preMinLedger > 0 && simulation.latestLedger > preMinLedger) {
      try {
        const recheckExec = await resolveContractExecutable({
          contractId: primaryContractId,
          networkPassphrase,
          rpcClient: client,
          expectedWasmHash: authoritativeWasmHash,
          extraSacAssets,
        });
        // H9: NEVER fall back to latestLedger when minLedger is explicitly 0; enforce minLedger <= latestLedger!
        const execRecheckMin =
          recheckExec.minLedger === undefined
            ? recheckExec.latestLedger
            : recheckExec.minLedger;
        const execRecheckValid = isValidLedgerRange(execRecheckMin, recheckExec.latestLedger);

        if (execRecheckValid) expiryLedger = Math.max(expiryLedger, recheckExec.latestLedger!);
        if (
          recheckExec.stale ||
          recheckExec.effectiveWasmHash !== authoritativeWasmHash ||
          !execRecheckValid ||
          (execRecheckMin as number) < simulation.latestLedger
        ) {
          snapshotStale = true;
          warnings.push({
            code: 'STALE_ATTESTATION',
            severity: 'MEDIUM',
            message:
              !execRecheckValid || (execRecheckMin as number) < simulation.latestLedger
                ? `Post-simulation executable recheck (minLedger=#${String(execRecheckMin)}, latestLedger=#${String(recheckExec.latestLedger)}) is invalid or older than simulation ledger #${simulation.latestLedger}.`
                : `Contract executable changed between verification (ledger #${preMinLedger}) and simulation (ledger #${simulation.latestLedger}).`,
          });
        } else if (
          verification?.manifestHash &&
          curators &&
          curators.length > 0 &&
          registryContractId
        ) {
          const recheckQuorum = await checkQuorum({
            wasmHash: authoritativeWasmHash,
            descriptorSha256: verification.manifestHash,
            curators,
            threshold: quorum,
            registryContractId,
            networkPassphrase,
            rpcClient: client,
          });
          // H9: NEVER fall back to latestLedger when minLedger is explicitly 0; enforce minLedger <= latestLedger!
          const quorumRecheckMin =
            recheckQuorum.minLedger === undefined
              ? recheckQuorum.latestLedger
              : recheckQuorum.minLedger;
          const quorumRecheckValid = isValidLedgerRange(quorumRecheckMin, recheckQuorum.latestLedger);
          if (quorumRecheckValid) expiryLedger = Math.max(expiryLedger, recheckQuorum.latestLedger!);
          postSimQuorumStatus = recheckQuorum.status;

          // H8: Monotonic synchronization — NEVER downgrade a stronger negative status (e.g. revoked -> mismatch/stale)
          if (recheckQuorum.status === 'revoked') {
            verification = {
              ...verification,
              status: combineVerifyStatus(verification.status, 'revoked'),
              quorumReport: recheckQuorum,
            };
            warnings.push({
              code: 'REVOKED_DESCRIPTOR',
              severity: 'HIGH',
              message: `Descriptor was revoked by curator ${recheckQuorum.revokingCurator ?? 'unknown'} before simulation ledger #${simulation.latestLedger}.`,
            });
          } else if (recheckQuorum.status === 'mismatch') {
            verification = {
              ...verification,
              status: combineVerifyStatus(verification.status, 'mismatch'),
              quorumReport: recheckQuorum,
            };
            warnings.push({
              code: 'DESCRIPTOR_HASH_MISMATCH',
              severity: 'HIGH',
              message: `Post-simulation quorum recheck found digest mismatch from curator ${recheckQuorum.mismatchCurator ?? 'unknown'} (${recheckQuorum.actualSha256 ?? 'unknown'}).`,
            });
          } else if (!quorumRecheckValid || (quorumRecheckMin as number) < simulation.latestLedger) {
            verification = {
              ...verification,
              status: combineVerifyStatus(verification.status, 'stale'),
              quorumReport: recheckQuorum,
            };
            snapshotStale = true;
            warnings.push({
              code: 'STALE_ATTESTATION',
              severity: 'MEDIUM',
              message: `Post-simulation quorum recheck (minLedger=#${String(quorumRecheckMin)}, latestLedger=#${String(recheckQuorum.latestLedger)}) is invalid or older than simulation ledger #${simulation.latestLedger}.`,
            });
          } else if (recheckQuorum.status !== 'verified') {
            verification = {
              ...verification,
              status: combineVerifyStatus(verification.status, 'unverified'),
              quorumReport: recheckQuorum,
            };
            snapshotStale = true;
          } else {
            verification = {
              ...verification,
              status: combineVerifyStatus(verification.status, 'verified'),
              quorumReport: recheckQuorum,
            };
          }
        }
      } catch {
        snapshotStale = true;
        warnings.push({
          code: 'SNAPSHOT_CONSISTENCY_ERROR',
          severity: 'MEDIUM',
          message: 'Could not confirm executable/quorum consistency at simulation ledger.',
        });
      }
    }
  }

  if ((raw.maxLedger && expiryLedger >= raw.maxLedger) ||
      (raw.maxTime && BigInt(Math.floor(Date.now() / 1000)) >= BigInt(raw.maxTime)) ||
      simulation?.authTree.some(node => node.signatureExpirationLedger !== undefined &&
        node.signatureExpirationLedger <= expiryLedger)) {
    snapshotStale = true;
    warnings.push({
      code: 'EXPIRED_AUTHORIZATION', severity: 'HIGH',
      message: 'The transaction or authorization is past its signing window.',
    });
  }

  // Reconcile simulation reality vs declared intent (H2 + H5 + H6)
  let intentMismatch = false;
  let unreconciledSpending = false;
  let unresolvedAuth = false;
  if (simulation) {
    if (simulation.unexpectedCalls.length > 0) {
      intentMismatch = true;
      warnings.push({
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `Simulation detected ${simulation.unexpectedCalls.length} unexpected authorization(s) or contract upgrade(s).`,
        details: { unexpectedCalls: simulation.unexpectedCalls },
      });
    }
    const spoofedEvents = simulation.events.filter((e) => e.spoofedTransfer);
    if (spoofedEvents.length > 0) {
      intentMismatch = true;
      warnings.push({
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `Simulation detected ${spoofedEvents.length} spoofed "transfer" event(s) from unverified contract(s).`,
      });
    }

    // H2: Aggregate, payer-bound spending & recipient reconciliation
    const activeFnDescriptor = isVerifiedSac
      ? primaryFunctionName
        ? ownMethod(SAC_BUILTIN_FUNCTIONS, primaryFunctionName)
        : undefined
      : verification?.status === 'verified' && primaryFunctionName
        ? ownMethod(verification.validation.document?.functions, primaryFunctionName)
        : undefined;
    const activeFnSpec = isVerifiedSac
      ? primaryFunctionName
        ? ownMethod(SAC_POSITIONAL_SPECS, primaryFunctionName)
        : undefined
      : primaryFunctionName
        ? verification?.wasmInspection?.sep48Spec?.functions.find(
            (f) => f.name === primaryFunctionName,
          )
        : undefined;

    const structs = verification?.wasmInspection?.sep48Spec?.structs ?? {};
    const values = primaryRawArgs.map(arg => arg.scVal);
    if (firstOp && (activeFnDescriptor?.auth || simulation.authTree.length)) {
      // The root must already equal the operation byte-for-byte. Bind its
      // credential to the trusted descriptor's auth path, even without debits.
      const auth = activeFnDescriptor?.auth && activeFnSpec
        ? extractValueAtPath(activeFnDescriptor.auth, values, activeFnSpec.inputs, structs, false)
        : undefined;
      if (auth?.status !== 'ok' || auth.value.type !== 'scvAddress' ||
          !checkScValMatchesType(auth.value, auth.specType, 'auth')) {
        unresolvedAuth = true;
        warnings.push({
          code: 'UNRESOLVED_AUTHORIZER', severity: 'HIGH',
          message: 'No trusted authorization path identifies the credential owner.',
        });
      } else {
        const expected = scAddressToAuthorizerBase(auth.value.address);
        // Without a separate credential, only the effective source can account
        // for a declared authorizer. An empty enforce echo already uses the embedded roots.
        if (!simulation.authTree.length && firstOp.effectiveSource !== expected) {
          unresolvedAuth = true;
          warnings.push({
            code: 'UNRESOLVED_AUTHORIZER', severity: 'HIGH',
            message: 'No authorization evidence for the declared owner, who differs from the operation source.',
          });
        }
        for (const node of simulation.authTree) {
          if (node.authorizer !== expected) {
            intentMismatch = true;
            node.isDeclared = false;
            warnings.push(authMismatchFreighter2196Flag({
              contractId: firstOp.contractId, functionName: firstOp.functionName,
              expectedAuthorizer: expected, actualAuthArg: node.authorizer,
              reason: 'The credential owner differs from the declared authorizer.',
            }));
          }
        }
      }
    }

    if (activeFnDescriptor && activeFnSpec) {
      const ledger = expiryLedger;
      for (const field of activeFnDescriptor.fields ?? []) {
        const last = field.path[field.path.length - 1];
        const expiry = last === 'live_until_ledger' || last === 'expiration_ledger';
        const allowance = primaryFunctionName === 'approve' && field.format === 'amount';
        if (!expiry && !allowance) continue;
        const extracted = extractValueAtPath(field.path, values, activeFnSpec.inputs, structs, true);
        if (extracted.status !== 'ok') continue;
        const value = scValToBigIntSafe(extracted.value);
        if (value === null) continue;
        if (allowance && primaryContractId) {
          const flag = checkInfiniteAllowanceFlag(value, {
            contractId: primaryContractId, functionName: 'approve', label: field.label,
          });
          if (flag) warnings.push(flag);
        }
        if (expiry && ledger > 0) {
          const flag = checkDistantExpiryFlag(value, ledger, distantExpiryLedgers, {
            source: 'field', label: field.label,
          });
          if (flag) warnings.push(flag);
          // A zero allowance may explicitly revoke access with a past expiration.
          if (value <= ledger && !(isVerifiedSac && primaryFunctionName === 'approve' &&
              values[2] && scValToBigIntSafe(values[2]) === 0n)) {
            unresolvedAuth = true;
            warnings.push({ code: 'EXPIRED_AUTHORIZATION', severity: 'HIGH',
              message: 'Authorization expiration is at or before the current ledger.' });
          }
        }
      }

      const recon = reconcileSpendingIntent({
        stateChanges: simulation.stateChanges,
        fnDescriptor: activeFnDescriptor,
        fnSpec: activeFnSpec,
        structs: verification?.wasmInspection?.sep48Spec?.structs,
        rawArgs: primaryRawArgs,
        contractId: primaryContractId,
        functionName: primaryFunctionName,
        isSac: isVerifiedSac,
        sacMetadata: resolvedContract?.sacMetadata,
        networkPassphrase,
        extraSacAssets,
      });
      if (recon.warnings.length > 0) {
        warnings.push(...recon.warnings);
      }
      if (recon.intentMismatch) intentMismatch = true;
      if (recon.unreconciled) unreconciledSpending = true;
    }
  }

  // H3 + M3 + H9: Transaction-level `verified` requires structurally valid, successful simulation
  // with valid positive ledger provenance and no unresolved SAC evidence.
  const simulationSufficientForVerified = Boolean(
    !skipSimulation &&
      simulation &&
      simulation.ok === true &&
      isValidPositiveLedger(simulation.latestLedger) &&
      !simulation.malformedEvidence &&
      !simulation.unresolvedSacEvidence &&
      !simulation.offlinePreimage &&
      !simulation.restorePreamble &&
      simulation.hasExecutionResults === true,
  );

  const sacMethodSupported = Boolean(
    isVerifiedSac && primaryFunctionName && ownMethod(SAC_BUILTIN_FUNCTIONS, primaryFunctionName),
  );

  // H8: Strict monotonic precedence: revoked > intent_mismatch > stale > unverified > verified
  let status: PaneStatus;
  if (
    initialVerificationStatus === 'revoked' ||
    verification?.status === 'revoked' ||
    postSimQuorumStatus === 'revoked'
  ) {
    status = 'revoked';
  } else if (
    intentMismatch ||
    initialVerificationStatus === 'mismatch' ||
    verification?.status === 'mismatch' ||
    postSimQuorumStatus === 'mismatch'
  ) {
    status = 'intent_mismatch';
  } else if (
    snapshotStale ||
    initialVerificationStatus === 'stale' ||
    verification?.status === 'stale' ||
    resolvedContract?.stale
  ) {
    status = 'stale';
  } else if (
    raw.operations.length === 1 &&
    !unresolvedAuth &&
    !hasSkippedOperations &&
    ledgerProvenanceValid &&
    !unreconciledSpending &&
    simulationSufficientForVerified &&
    ((verification?.status === 'verified' && !verification.quorumReport?.indeterminate) ||
      sacMethodSupported)
  ) {
    status = 'verified';
  } else {
    status = 'unverified';
  }

  // C3 & H8: Render descriptor-derived signing content ONLY when final policy permits it.
  // Force raw fallback for revoked, intent_mismatch, stale, and unverified states!
  const finalPolicyPermitsDescribed = status === 'verified';
  const trustedManifestForRender =
    finalPolicyPermitsDescribed && !isVerifiedSac && verification?.status === 'verified'
      ? verification.validation.document
      : null;

  const intent = formatIntent(trustedManifestForRender, simulation, {
    contractId: primaryContractId,
    functionName: primaryFunctionName,
    decoded: raw,
    isSac: finalPolicyPermitsDescribed && isVerifiedSac && sacMethodSupported,
    sacMetadata: resolvedContract?.sacMetadata,
    sep48Spec: verification?.wasmInspection?.sep48Spec,
    networkPassphrase,
    extraSacAssets,
  });

  // C3: If field extraction/formatting failed and forced raw fallback, withhold `verified`
  if (status === 'verified' && intent.mode === 'raw_fallback') {
    status = 'unverified';
  }

  const latestLedger =
    simulation?.latestLedger ||
    verification?.latestLedger ||
    resolvedContract?.latestLedger ||
    undefined;

  return {
    status,
    intent,
    stateChanges: simulation?.stateChanges ?? [],
    authTree: simulation?.authTree ?? [],
    warnings,
    manifestHash: verification?.manifestHash,
    effectiveWasmHash: authoritativeWasmHash,
    upgradeability: verification?.upgradeability ?? resolvedContract?.upgradeability,
    beacon: verification?.beacon ?? resolvedContract?.beacon,
    quorumReport: verification?.quorumReport,
    wasmInspection: verification?.wasmInspection,
    verification,
    simulation,
    latestLedger,
    checkedAt,
    raw,
  };
}
