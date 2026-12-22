import { resolveContractExecutable } from './resolver.js';
import { createSorobanRpcClient } from './rpc.js';
import { SAC_BUILTIN_FUNCTIONS } from './sac.js';
import { simulateDiff } from './simulate.js';
import type {
  BuildPreviewOptions,
  DeclaredCallRef,
  DecodedXdrPayload,
  DescriptorDocument,
  FormattedIntentSummary,
  PanePreview,
  PaneStatus,
  PaneWarning,
  SimulateDiffResult,
  VerifyManifestResult,
} from './types.js';
import { validateDescriptor } from './validator.js';
import { verifyManifest } from './verify-manifest.js';
import { decodeXdr } from './xdr.js';

export interface FormatIntentOptions {
  contractId?: string;
  functionName?: string;
  decoded?: DecodedXdrPayload;
  isSac?: boolean;
}

function parseManifestDoc(
  manifest: string | DescriptorDocument | null | undefined,
): DescriptorDocument | null {
  if (!manifest) return null;
  if (typeof manifest !== 'string') return manifest;
  const res = validateDescriptor(manifest);
  return res.document ?? null;
}

/**
 * Pure offline intent formatter combining a descriptor manifest (or SAC built-in)
 * with optional simulation diff results. Performs zero network calls.
 */
export function formatIntent(
  manifest: string | DescriptorDocument | null | undefined,
  diff?: SimulateDiffResult | null,
  options?: FormatIntentOptions,
): FormattedIntentSummary {
  const doc = parseManifestDoc(manifest);
  const firstOp = options?.decoded?.operations[0];
  const preimageInv = options?.decoded?.preimageAuth?.invocation;

  const contractId =
    options?.contractId ?? firstOp?.contractId ?? preimageInv?.contractId;
  const functionName =
    options?.functionName ?? firstOp?.functionName ?? preimageInv?.functionName;

  const fnDescriptor =
    (functionName ? doc?.functions[functionName] : undefined) ??
    (options?.isSac && functionName ? SAC_BUILTIN_FUNCTIONS[functionName] : undefined);

  const headline = fnDescriptor?.intent
    ? fnDescriptor.intent
    : functionName
      ? `Call ${functionName}${contractId ? ` on ${contractId}` : ''}`
      : 'Soroban contract interaction';

  const fields: Array<{ label: string; value: string }> = [];
  if (contractId) {
    fields.push({ label: 'Contract', value: contractId });
  }
  if (functionName) {
    fields.push({ label: 'Function', value: functionName });
  }

  const rawArgs = firstOp?.args ?? preimageInv?.args ?? [];
  if (fnDescriptor?.fields && rawArgs.length > 0) {
    for (let i = 0; i < fnDescriptor.fields.length; i++) {
      const f = fnDescriptor.fields[i]!;
      const matchingArg = rawArgs[i];
      if (matchingArg) {
        fields.push({ label: f.label, value: matchingArg.rawValue });
      }
    }
  } else if (rawArgs.length > 0) {
    for (const arg of rawArgs) {
      fields.push({
        label: arg.name ?? `arg[${arg.index}]`,
        value: arg.rawValue,
      });
    }
  }

  const balanceDeltas = (diff?.stateChanges ?? []).map((sc) => {
    const deltaText = sc.formattedDelta ?? `${sc.delta >= 0n ? '+' : ''}${sc.delta.toString(10)} ${sc.asset}`;
    return `${sc.account}: ${deltaText}`;
  });

  const warnings = (diff?.warnings ?? []).map((w) => `[${w.code}] ${w.message}`);

  return {
    headline,
    contractId,
    functionName,
    fields,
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
 * Full Pane v2 clear-signing preview pipeline (`buildPreview`):
 *  1. Decodes base64 XDR (`TransactionEnvelope`, `FeeBump`, or SEP-43 `HashIDPreimage`).
 *  2. Resolves primary contract executable (§4.1 Wasm / SAC / CAP-85 ExternalRef).
 *  3. Fetches/verifies manifest (Wasm inspector + 3-layer validator + M-of-N quorum / 1-veto revocation).
 *  4. Simulates transaction with `authMode: 'record'` and reconciles reality against declared intent.
 *  5. Outputs a single deterministic `PaneStatus`:
 *     `revoked` > `intent_mismatch` > `stale` > `verified` > `unverified`.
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

  // Resolve manifest source: explicit manifest arg or registryUrl fetch by effectiveWasmHash
  let manifestInput: string | DescriptorDocument | undefined = explicitManifest;
  if (!manifestInput && registryUrl && resolvedContract?.effectiveWasmHash) {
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

  // Verify manifest if present
  let verification: VerifyManifestResult | undefined;
  if (manifestInput && primaryContractId) {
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
      resolvedContract?.kind === 'stellar_asset' && primaryContractId
        ? [primaryContractId]
        : [];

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

  // Reconcile simulation reality vs declared intent
  let intentMismatch = false;
  if (simulation) {
    if (simulation.unexpectedCalls.length > 0) {
      intentMismatch = true;
      warnings.push({
        code: 'INTENT_MISMATCH',
        severity: 'HIGH',
        message: `Simulation detected ${simulation.unexpectedCalls.length} undeclared privileged authorization call(s).`,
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
  }

  // Compute deterministic PaneStatus: revoked > intent_mismatch > stale > verified > unverified
  let status: PaneStatus;
  if (verification?.status === 'revoked') {
    status = 'revoked';
  } else if (intentMismatch || verification?.status === 'mismatch') {
    status = 'intent_mismatch';
  } else if (verification?.status === 'stale' || resolvedContract?.stale) {
    status = 'stale';
  } else if (
    verification?.status === 'verified' ||
    (!verification && resolvedContract?.kind === 'stellar_asset' && simulation?.ok !== false)
  ) {
    status = 'verified';
  } else {
    status = 'unverified';
  }

  const latestLedger =
    simulation?.latestLedger ||
    verification?.latestLedger ||
    resolvedContract?.latestLedger ||
    undefined;

  const intent = formatIntent(manifestInput, simulation, {
    contractId: primaryContractId,
    functionName: primaryFunctionName,
    decoded: raw,
    isSac: resolvedContract?.kind === 'stellar_asset',
  });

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
