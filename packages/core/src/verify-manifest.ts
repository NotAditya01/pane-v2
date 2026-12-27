import { sha256Utf8Hex } from './format.js';
import { checkQuorum } from './quorum.js';
import { fetchContractCode, resolveContractExecutable } from './resolver.js';
import { createSorobanRpcClient, isValidLedgerRange, isValidPositiveLedger } from './rpc.js';
import type {
  PaneWarning,
  QuorumReport,
  ValidationResult,
  VerifyManifestOptions,
  VerifyManifestResult,
  VerifyManifestStatus,
  WasmInspectionResult,
} from './types.js';
import { validateDescriptor } from './validator.js';
import { inspectWasm } from './wasm-inspect.js';

/**
 * End-to-end manifest verification pipeline:
 *  1. Computes exact UTF-8 SHA-256 of the descriptor document.
 *  2. Resolves the contract's §4.1 effective executable (offline SAC / Wasm / CAP-85 ExternalRef).
 *  3. C2: Never promotes an arbitrary external manifest based solely on SAC identity.
 *  4. Fetches & inspects Wasm exports <-> `contractspecv0` (unless `skipWasmInspect` or SAC).
 *  5. Runs 3-layer descriptor validation against the verified SEP-48 spec and verifies
 *     that `functionName` (when provided) has a valid descriptor entry (H8).
 *  6. Checks multi-curator on-chain quorum + 1-veto revocation (when curators + registryContractId are provided).
 *  7. Computes deterministic status: `revoked` > `mismatch` > `stale` > `verified` > `unverified`.
 */
export async function verifyManifest(
  options: VerifyManifestOptions,
): Promise<VerifyManifestResult> {
  const {
    manifest,
    contractId,
    networkPassphrase,
    rpcUrl,
    fetchFn,
    expectedHash,
    curators,
    quorum,
    registryContractId,
    skipWasmInspect = false,
    extraSacAssets,
    functionName,
  } = options;

  if (functionName !== undefined && !functionName.trim()) {
    throw new RangeError('Function name must not be blank.');
  }
  const rawJson = typeof manifest === 'string' ? manifest : JSON.stringify(manifest);
  const manifestHash = sha256Utf8Hex(rawJson).toLowerCase();
  const warnings: PaneWarning[] = [];

  // Layer 1 + 2 validation upfront so we can inspect wasm_hashes for drift detection
  let validation: ValidationResult = validateDescriptor(rawJson);

  const client =
    options.rpcClient ?? createSorobanRpcClient({ rpcUrl, networkPassphrase, fetchFn });

  const declaredHashes =
    validation.document?.wasm_hashes.map((h) => h.toLowerCase()) ?? [];

  const resolved = await resolveContractExecutable({
    contractId,
    networkPassphrase,
    rpcClient: client,
    extraSacAssets,
  });

  warnings.push(...resolved.warnings);
  let latestLedger = isValidPositiveLedger(resolved.latestLedger) ? resolved.latestLedger : 0;
  // H9: Never replace explicit minLedger: 0 with latestLedger; enforce minLedger <= latestLedger
  let minLedger =
    resolved.minLedger === undefined
      ? latestLedger
      : isValidLedgerRange(resolved.minLedger, latestLedger)
        ? resolved.minLedger
        : 0;
  let ledgerProvenanceInvalid = !isValidLedgerRange(minLedger, latestLedger);

  // C2: Verified SACs use trusted built-in SAC descriptors; never promote arbitrary external manifests.
  if (resolved.kind === 'stellar_asset') {
    warnings.push({
      code: 'SAC_EXTERNAL_MANIFEST_IGNORED',
      severity: 'MEDIUM',
      message: `Contract ${contractId} is a Stellar Asset Contract (SAC); external manifests cannot be verified against a SAC without built-in SAC handling.`,
    });
    return {
      status: 'unverified',
      manifestHash,
      upgradeability: resolved.upgradeability,
      validation,
      warnings,
      latestLedger,
      minLedger,
    };
  }

  // Drift check: does the manifest's wasm_hashes include the live effectiveWasmHash?
  let stale = resolved.stale;
  if (
    resolved.effectiveWasmHash &&
    declaredHashes.length > 0 &&
    !declaredHashes.includes(resolved.effectiveWasmHash)
  ) {
    stale = true;
    warnings.push({
      code: 'STALE_ATTESTATION',
      severity: 'MEDIUM',
      message: `Live executable hash ${resolved.effectiveWasmHash} is not in manifest wasm_hashes [${declaredHashes.join(', ')}].`,
      details: {
        effectiveWasmHash: resolved.effectiveWasmHash,
        manifestWasmHashes: declaredHashes,
      },
    });
  }

  // Optional expectedHash check
  let expectedHashMismatch = false;
  if (expectedHash && expectedHash.toLowerCase() !== manifestHash) {
    expectedHashMismatch = true;
    warnings.push({
      code: 'DESCRIPTOR_HASH_MISMATCH',
      severity: 'HIGH',
      message: `Manifest SHA-256 (${manifestHash}) does not match expectedHash (${expectedHash.toLowerCase()}).`,
      details: { expectedHash: expectedHash.toLowerCase(), manifestHash },
    });
  }

  // Wasm inspection + Layer 3 validation against verified contractspecv0
  let wasmInspection: WasmInspectionResult | undefined;
  if (resolved.effectiveWasmHash && !skipWasmInspect) {
    const code = await fetchContractCode({
      wasmHash: resolved.effectiveWasmHash,
      networkPassphrase,
      rpcClient: client,
    });
    if (!code.fromCache) {
      const codeMin =
        code.minLedger === undefined
          ? isValidPositiveLedger(code.latestLedger)
            ? code.latestLedger
            : 0
          : isValidPositiveLedger(code.minLedger)
            ? code.minLedger
            : 0;
      if (!isValidLedgerRange(codeMin, code.latestLedger)) {
        ledgerProvenanceInvalid = true;
        minLedger = 0;
      } else {
        if ((code.latestLedger as number) > latestLedger) {
          latestLedger = code.latestLedger as number;
        }
        if (!ledgerProvenanceInvalid && (minLedger === 0 || codeMin < minLedger)) {
          minLedger = codeMin;
        }
      }
    }

    wasmInspection = inspectWasm(code.wasmBytes, {
      expectedWasmHash: resolved.effectiveWasmHash,
    });

    for (const issue of wasmInspection.issues) {
      warnings.push({
        code: issue.code,
        severity: 'HIGH',
        message: issue.message,
        details: issue.details,
      });
    }

    if (wasmInspection.sep48Spec) {
      validation = validateDescriptor(rawJson, wasmInspection.sep48Spec);
    }
  }

  // H8: Verify that the invoked function (if specified) is explicitly covered by a valid descriptor entry
  let missingInvokedFunction = false;
  if (functionName) {
    const hasFn = Boolean(validation.document?.functions[functionName]);
    const fnValid = validation.functionValidity[functionName] === true;
    if (!hasFn || !fnValid) {
      missingInvokedFunction = true;
      warnings.push({
        code: 'MISSING_FUNCTION_DESCRIPTOR',
        severity: 'MEDIUM',
        message: `Manifest does not contain a valid descriptor entry for invoked function "${functionName}".`,
        details: { functionName },
      });
    }
  }

  // Multi-curator quorum + 1-veto revocation check
  let quorumReport: QuorumReport | undefined;
  if (
    resolved.effectiveWasmHash &&
    curators &&
    curators.length > 0 &&
    registryContractId
  ) {
    quorumReport = await checkQuorum({
      wasmHash: resolved.effectiveWasmHash,
      descriptorSha256: manifestHash,
      curators,
      threshold: quorum,
      registryContractId,
      networkPassphrase,
      rpcClient: client,
    });

    const qMin =
      quorumReport.minLedger === undefined
        ? isValidPositiveLedger(quorumReport.latestLedger)
          ? quorumReport.latestLedger
          : 0
        : isValidPositiveLedger(quorumReport.minLedger)
          ? quorumReport.minLedger
          : 0;
    if (quorumReport.latestLedger && (!latestLedger || quorumReport.latestLedger > latestLedger)) {
      latestLedger = quorumReport.latestLedger;
    }
    if (!isValidLedgerRange(qMin, quorumReport.latestLedger)) {
      ledgerProvenanceInvalid = true;
      minLedger = 0;
    } else if (!ledgerProvenanceInvalid && (minLedger === 0 || qMin < minLedger)) {
      minLedger = qMin;
    }

    if (quorumReport.status === 'revoked') {
      warnings.push({
        code: 'REVOKED_DESCRIPTOR',
        severity: 'HIGH',
        message: `Descriptor revoked by curator ${quorumReport.revokingCurator ?? 'unknown'}${
          quorumReport.revokingLedger ? ` at ledger #${quorumReport.revokingLedger}` : ''
        }.`,
        details: {
          revokingCurator: quorumReport.revokingCurator,
          revokingLedger: quorumReport.revokingLedger,
        },
      });
    } else if (quorumReport.status === 'mismatch') {
      warnings.push({
        code: 'DESCRIPTOR_HASH_MISMATCH',
        severity: 'HIGH',
        message: `Curator ${quorumReport.mismatchCurator ?? 'unknown'} attested a different descriptor digest (${quorumReport.actualSha256 ?? 'unknown'}).`,
        details: {
          mismatchCurator: quorumReport.mismatchCurator,
          expectedSha256: quorumReport.expectedSha256,
          actualSha256: quorumReport.actualSha256,
        },
      });
    } else if (quorumReport.indeterminate) {
      warnings.push({
        code: 'QUORUM_INDETERMINATE',
        severity: 'HIGH',
        message: 'Curator quorum could not be verified due to malformed registry entries or unresolved key rotation.',
      });
    }
  }

  // Compute deterministic VerifyManifestStatus
  let status: VerifyManifestStatus;
  if (quorumReport?.status === 'revoked') {
    status = 'revoked';
  } else if (
    expectedHashMismatch ||
    quorumReport?.status === 'mismatch' ||
    !validation.valid ||
    (wasmInspection && !wasmInspection.ok)
  ) {
    status = 'mismatch';
  } else if (stale) {
    status = 'stale';
  } else if (missingInvokedFunction || ledgerProvenanceInvalid) {
    status = 'unverified';
  } else if (quorumReport?.status === 'verified') {
    status = 'verified';
  } else {
    status = 'unverified';
  }

  return {
    status,
    manifestHash,
    effectiveWasmHash: resolved.effectiveWasmHash,
    upgradeability: resolved.upgradeability,
    beacon: resolved.beacon,
    wasmInspection,
    quorumReport,
    validation,
    warnings,
    latestLedger: latestLedger || undefined,
    minLedger: ledgerProvenanceInvalid ? 0 : minLedger || undefined,
  };
}
