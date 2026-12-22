import { Networks } from '@stellar/stellar-sdk';
import {
  formatAmount,
  formatBool,
  formatDuration,
  formatEnum,
  formatPercent,
  formatTimestamp,
} from './format.js';
import { checkQuorum } from './quorum.js';
import { resolveContractExecutable } from './resolver.js';
import { createSorobanRpcClient } from './rpc.js';
import {
  SAC_BUILTIN_FUNCTIONS,
  SAC_POSITIONAL_SPECS,
  resolveVerifiedSacAsset,
} from './sac.js';
import { simulateDiff } from './simulate.js';
import type {
  BalanceDelta,
  BuildPreviewOptions,
  DeclaredCallRef,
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
} from './types.js';
import { validateDescriptor } from './validator.js';
import { verifyManifest } from './verify-manifest.js';
import {
  checkScValMatchesType,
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
 * (or `SAC_POSITIONAL_SPECS` for built-in SAC functions), enforces runtime types, applies
 * formatters, exposes omitted parameter counts, and falls back to raw arguments on ANY
 * extraction or type failure. Performs zero network calls.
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

  // C2: For verified SACs, ALWAYS use trusted built-in SAC descriptors and positional specs
  let fnDescriptor: FunctionDescriptor | undefined;
  let fnSpec: Sep48FunctionSpec | undefined;
  const structs = options?.sep48Spec?.structs ?? {};

  if (options?.isSac) {
    fnDescriptor = functionName ? SAC_BUILTIN_FUNCTIONS[functionName] : undefined;
    fnSpec = functionName ? SAC_POSITIONAL_SPECS[functionName] : undefined;
  } else {
    const doc = parseManifestDoc(manifest);
    fnDescriptor = functionName ? doc?.functions[functionName] : undefined;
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

  // When rawArgs exist, require a verified function spec and exact arity match (C3)
  let omittedParameterCount = 0;
  if (rawArgs.length > 0) {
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
        omittedParameterCount++;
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
    balanceDeltas,
    warnings,
  };
}

function collectDeclaredCalls(decoded: DecodedXdrPayload): DeclaredCallRef[] {
  const declared: DeclaredCallRef[] = [];
  for (const op of decoded.operations) {
    declared.push({ contractId: op.contractId, functionName: op.functionName });
  }
  if (decoded.preimageAuth?.invocation.functionName) {
    declared.push({
      contractId: decoded.preimageAuth.invocation.contractId,
      functionName: decoded.preimageAuth.invocation.functionName,
    });
  }
  return declared;
}

/**
 * H2: Reconciles actual normalized simulation balance deltas against expected spending intent
 * derived from the verified descriptor paths + transaction arguments (exact bigint arithmetic).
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
  sourceAccount?: string;
  networkPassphrase: string;
  extraSacAssets?: Array<{ code: string; issuer?: string; isNative?: boolean }>;
}): PaneWarning[] {
  const {
    stateChanges,
    fnDescriptor,
    fnSpec,
    structs = {},
    rawArgs,
    contractId,
    functionName,
    isSac,
    sourceAccount,
    networkPassphrase,
    extraSacAssets,
  } = params;

  const debits = stateChanges.filter((sc) => sc.delta < 0n);
  if (debits.length === 0) {
    return [];
  }

  // Non-spending built-in SAC calls (approve, trust) should not debit user balances
  if (isSac && (functionName === 'approve' || functionName === 'trust')) {
    return [
      {
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `SAC "${functionName}" unexpectedly debited ${debits.length} balance(s) during simulation.`,
        details: { debits: debits.map((d) => ({ account: d.account, asset: d.asset, delta: d.delta.toString() })) },
      },
    ];
  }

  if (!fnDescriptor || !fnSpec || rawArgs.length !== fnSpec.inputs.length) {
    return [
      {
        code: 'INTENT_UNRECONCILED_SPENDING',
        severity: 'HIGH',
        message: `Simulation debited ${debits.length} balance(s), but no verified descriptor spec was available to reconcile expected spending.`,
      },
    ];
  }

  const scVals = rawArgs.map((a) => a.scVal);
  const expectedPayers = new Set<string>();
  if (sourceAccount) expectedPayers.add(sourceAccount);
  if (fnDescriptor.auth) {
    const authExt = extractValueAtPath(fnDescriptor.auth, scVals, fnSpec.inputs, structs, false);
    if (authExt.status === 'ok' && authExt.value.type === 'scvAddress') {
      expectedPayers.add(scAddressToAuthorizerBase(authExt.value.address));
    }
  }

  // Build map of expected max outflow per asset identifier (contractId OR classic code:issuer OR XLM)
  const expectedOutflowByAsset = new Map<string, bigint>();
  let hasAmountField = false;

  for (const field of fnDescriptor.fields ?? []) {
    if (field.format !== 'amount') continue;
    hasAmountField = true;
    const ext = extractValueAtPath(field.path, scVals, fnSpec.inputs, structs, true);
    if (ext.status !== 'ok') continue;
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

    const addBound = (key: string) => {
      const prev = expectedOutflowByAsset.get(key) ?? 0n;
      expectedOutflowByAsset.set(key, prev + amount);
    };
    addBound(tokenContractId);

    const sacMeta = resolveVerifiedSacAsset(tokenContractId, networkPassphrase, extraSacAssets);
    if (sacMeta) {
      addBound(sacMeta.issuer ? `${sacMeta.symbol}:${sacMeta.issuer}` : sacMeta.symbol);
    }
  }

  if (!hasAmountField) {
    return [
      {
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `Simulation debited ${debits.length} balance(s), but descriptor for "${functionName ?? ''}" declares no spending amount fields.`,
      },
    ];
  }

  const warnings: PaneWarning[] = [];

  for (const debit of debits) {
    const outflow = -debit.delta;

    // Only check unexpected payer if we have known expected payers and the debit isn't from one of them
    // Note: ignore pool/contract outflows (C... addresses) unless the contract itself is the expected payer
    const isUserAccountDebit = debit.account.startsWith('G') || expectedPayers.has(debit.account);
    if (!isUserAccountDebit) {
      continue;
    }

    if (expectedPayers.size > 0 && !expectedPayers.has(debit.account)) {
      warnings.push({
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `Unexpected payer ${debit.account} debited ${outflow.toString(10)} of ${debit.asset}.`,
        details: { account: debit.account, asset: debit.asset, outflow: outflow.toString(10) },
      });
      continue;
    }

    const expectedMax =
      (debit.assetContractId ? expectedOutflowByAsset.get(debit.assetContractId) : undefined) ??
      expectedOutflowByAsset.get(debit.asset);

    if (expectedMax === undefined) {
      warnings.push({
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `Unexpected asset drain: ${debit.account} debited ${outflow.toString(10)} of undeclared asset ${debit.asset}.`,
        details: { account: debit.account, asset: debit.asset, outflow: outflow.toString(10) },
      });
      continue;
    }

    if (outflow > expectedMax) {
      warnings.push({
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `Excess debit detected for ${debit.asset}: simulated outflow ${outflow.toString(10)} exceeds declared maximum ${expectedMax.toString(10)}.`,
        details: {
          account: debit.account,
          asset: debit.asset,
          simulatedOutflow: outflow.toString(10),
          declaredMax: expectedMax.toString(10),
        },
      });
    }
  }

  return warnings;
}

/**
 * Full Pane v2 clear-signing preview pipeline (`buildPreview`):
 *  1. Decodes base64 XDR (`TransactionEnvelope`, `FeeBump`, or SEP-43 `HashIDPreimage`).
 *  2. Resolves primary contract executable (§4.1 Wasm / SAC / CAP-85 ExternalRef).
 *  3. C2: For verified SACs, uses trusted built-in SAC descriptors and ignores external manifests.
 *  4. Verifies manifest (Wasm inspector + 3-layer validator + invoked function coverage H8 + quorum).
 *  5. Simulates transaction (with mode selection H4), detects upgrades (H5) & malformed XDR (H6).
 *  6. H9: Re-reads executable & quorum when simulation ran at a newer ledger (bounded 1 retry).
 *  7. H2: Reconciles simulation balance deltas against declared spending intent.
 *  8. H3: Requires successful, complete simulation without restorePreamble before returning `verified`.
 *  9. C3 & H8: Renders intent strictly via path/spec extraction and forces raw fallback for
 *     revoked, mismatched, stale, or unverified manifests.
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
    distantExpiryLedgers,
  } = options;

  const checkedAt = new Date().toISOString();
  const raw = decodeXdr(txXdr);
  const warnings: PaneWarning[] = [];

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

  // Run simulation Lie Detector unless skipped
  let simulation: SimulateDiffResult | undefined;
  if (!skipSimulation) {
    const declaredCalls = collectDeclaredCalls(raw);
    const verifiedSacContractIds =
      isVerifiedSac && primaryContractId ? [primaryContractId] : [];

    simulation = await simulateDiff({
      xdr: txXdr,
      networkPassphrase,
      rpcClient: client,
      declaredCalls,
      verifiedSacContractIds,
      extraSacAssets,
      distantExpiryLedgers,
    });
    warnings.push(...simulation.warnings);
  }

  // H9: Snapshot consistency check — if simulation ran at a newer ledger than executable/quorum reads,
  // perform a bounded 1-retry re-read of executable and quorum keys!
  let snapshotStale = false;
  let postSimQuorumStatus = verification?.quorumReport?.status;
  if (
    simulation &&
    simulation.latestLedger > 0 &&
    primaryContractId &&
    !isVerifiedSac &&
    resolvedContract?.effectiveWasmHash
  ) {
    const preReadLedger = Math.min(
      resolvedContract.minLedger ?? resolvedContract.latestLedger ?? simulation.latestLedger,
      verification?.minLedger ?? simulation.latestLedger,
    );
    if (preReadLedger > 0 && simulation.latestLedger > preReadLedger) {
      try {
        const recheckExec = await resolveContractExecutable({
          contractId: primaryContractId,
          networkPassphrase,
          rpcClient: client,
          expectedWasmHash: resolvedContract.effectiveWasmHash,
          extraSacAssets,
        });
        if (recheckExec.stale || recheckExec.effectiveWasmHash !== resolvedContract.effectiveWasmHash) {
          snapshotStale = true;
          warnings.push({
            code: 'STALE_ATTESTATION',
            severity: 'MEDIUM',
            message: `Contract executable changed between verification (ledger #${preReadLedger}) and simulation (ledger #${simulation.latestLedger}).`,
          });
        } else if (
          verification?.manifestHash &&
          curators &&
          curators.length > 0 &&
          registryContractId
        ) {
          const recheckQuorum = await checkQuorum({
            wasmHash: resolvedContract.effectiveWasmHash,
            descriptorSha256: verification.manifestHash,
            curators,
            threshold: quorum,
            registryContractId,
            networkPassphrase,
            rpcClient: client,
          });
          postSimQuorumStatus = recheckQuorum.status;
          if (verification) {
            verification = { ...verification, quorumReport: recheckQuorum };
          }
          if (recheckQuorum.status === 'revoked') {
            warnings.push({
              code: 'REVOKED_DESCRIPTOR',
              severity: 'HIGH',
              message: `Descriptor was revoked by curator ${recheckQuorum.revokingCurator ?? 'unknown'} before simulation ledger #${simulation.latestLedger}.`,
            });
          } else if (recheckQuorum.status !== 'verified') {
            snapshotStale = true;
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

  // Reconcile simulation reality vs declared intent (H2 + H5 + H6)
  let intentMismatch = false;
  if (simulation) {
    if (simulation.unexpectedCalls.length > 0) {
      intentMismatch = true;
      warnings.push({
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `Simulation detected ${simulation.unexpectedCalls.length} undeclared privileged call(s) or contract upgrade(s).`,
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

    // H2: Reconcile actual balance deltas against expected spending intent
    const activeFnDescriptor = isVerifiedSac
      ? primaryFunctionName
        ? SAC_BUILTIN_FUNCTIONS[primaryFunctionName]
        : undefined
      : verification?.status === 'verified' && primaryFunctionName
        ? verification.validation.document?.functions[primaryFunctionName]
        : undefined;
    const activeFnSpec = isVerifiedSac
      ? primaryFunctionName
        ? SAC_POSITIONAL_SPECS[primaryFunctionName]
        : undefined
      : primaryFunctionName
        ? verification?.wasmInspection?.sep48Spec?.functions.find(
            (f) => f.name === primaryFunctionName,
          )
        : undefined;

    if (activeFnDescriptor && activeFnSpec) {
      const spendWarnings = reconcileSpendingIntent({
        stateChanges: simulation.stateChanges,
        fnDescriptor: activeFnDescriptor,
        fnSpec: activeFnSpec,
        structs: verification?.wasmInspection?.sep48Spec?.structs,
        rawArgs: primaryRawArgs,
        contractId: primaryContractId,
        functionName: primaryFunctionName,
        isSac: isVerifiedSac,
        sourceAccount: firstOp?.effectiveSource ?? raw.sourceAccount,
        networkPassphrase,
        extraSacAssets,
      });
      if (spendWarnings.length > 0) {
        warnings.push(...spendWarnings);
        if (spendWarnings.some((w) => w.code === 'INTENT_MISMATCH')) {
          intentMismatch = true;
        }
      }
    }
  }

  // H3: Transaction-level `verified` requires successful, complete simulation without restorePreamble or malformed XDR
  const simulationSufficientForVerified = Boolean(
    !skipSimulation &&
      simulation &&
      simulation.ok === true &&
      !simulation.malformedEvidence &&
      !simulation.offlinePreimage &&
      !simulation.restorePreamble &&
      simulation.hasExecutionResults === true,
  );

  const sacMethodSupported = Boolean(
    isVerifiedSac && primaryFunctionName && SAC_BUILTIN_FUNCTIONS[primaryFunctionName],
  );

  // Compute deterministic PaneStatus: revoked > intent_mismatch > stale > verified > unverified
  let status: PaneStatus;
  if (verification?.status === 'revoked' || postSimQuorumStatus === 'revoked') {
    status = 'revoked';
  } else if (
    intentMismatch ||
    verification?.status === 'mismatch' ||
    postSimQuorumStatus === 'mismatch'
  ) {
    status = 'intent_mismatch';
  } else if (snapshotStale || verification?.status === 'stale' || resolvedContract?.stale) {
    status = 'stale';
  } else if (
    simulationSufficientForVerified &&
    ((verification?.status === 'verified' && !verification.quorumReport?.indeterminate) ||
      sacMethodSupported)
  ) {
    status = 'verified';
  } else {
    status = 'unverified';
  }

  // C3 & H8: Only pass validated trusted manifest into formatIntent(); force raw fallback for
  // revoked, mismatched, stale, or unverified manifests!
  const trustedManifestForRender =
    !isVerifiedSac && verification?.status === 'verified' && status !== 'revoked' && status !== 'stale'
      ? verification.validation.document
      : null;

  const intent = formatIntent(trustedManifestForRender, simulation, {
    contractId: primaryContractId,
    functionName: primaryFunctionName,
    decoded: raw,
    isSac: isVerifiedSac && sacMethodSupported,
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
    effectiveWasmHash: verification?.effectiveWasmHash ?? resolvedContract?.effectiveWasmHash,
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
