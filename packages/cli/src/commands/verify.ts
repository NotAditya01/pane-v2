import { readDescriptor } from '../utils/paths.js';
import {
  verifyManifest as defaultVerifyManifest,
  type VerifyManifestResult,
} from '@pane/core';
import {
  CliRuntimeError,
  CliUsageError,
  type CliDeps,
  type CliIo,
  type ExitCode,
  type NetworkName,
} from '../types.js';
import {
  assertValidContractId,
  assertValidCuratorKey,
  assertValidRpcUrl,
  resolveNetworkPassphrase,
} from '../utils/args.js';
import { resolveInputPaths } from '../utils/paths.js';

export interface VerifyCommandOptions {
  contract?: string;
  network?: string;
  path?: string;
  rpcUrl?: string;
  curators?: string[];
  quorum?: number;
  registryContractId?: string;
  expectedHash?: string;
  functionName?: string;
  skipWasmInspect?: boolean;
  json?: boolean;
  strict?: boolean;
}

export interface VerifyReport extends VerifyManifestResult {
  command: 'verify';
  ok: boolean;
  strict: boolean;
  contractId: string;
  network: NetworkName;
  path: string;
}

function jsonSafeStringify(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, val) => (typeof val === 'bigint' ? val.toString(10) : val),
    2,
  );
}

export async function runVerifyCommand(
  options: VerifyCommandOptions,
  io: CliIo,
  deps: CliDeps = {},
): Promise<{ exitCode: ExitCode; report: VerifyReport }> {
  if (!options.contract) {
    throw new CliUsageError(
      'Missing required flag --contract <C...>. Usage: pane-check verify --contract <C...> --network <testnet|mainnet> <path>',
      'MISSING_CONTRACT',
    );
  }
  if (!options.network) {
    throw new CliUsageError(
      'Missing required flag --network <testnet|mainnet>. Usage: pane-check verify --contract <C...> --network <testnet|mainnet> <path>',
      'MISSING_NETWORK',
    );
  }
  if (!options.path) {
    throw new CliUsageError(
      'Missing descriptor file path. Usage: pane-check verify --contract <C...> --network <testnet|mainnet> <path>',
      'MISSING_PATH',
    );
  }

  const contractId = assertValidContractId(options.contract, '--contract');
  const { network, networkPassphrase } = resolveNetworkPassphrase(options.network);
  const rpcUrl = options.rpcUrl ? assertValidRpcUrl(options.rpcUrl) : undefined;

  if (options.functionName !== undefined && !options.functionName.trim()) {
    throw new CliUsageError('A nonblank function name is required.', 'MISSING_FLAG_VALUE');
  }
  const curators = [...new Set((options.curators ?? []).map(assertValidCuratorKey))];
  if (options.quorum !== undefined) {
    if (!Number.isSafeInteger(options.quorum) || options.quorum < 1) {
      throw new CliUsageError(
        `Invalid --quorum "${String(options.quorum)}". Expected a positive integer (>= 1).`,
        'INVALID_QUORUM',
      );
    }
    if (options.quorum > curators.length) {
      throw new CliUsageError(
        `Invalid --quorum (${options.quorum}): exceeds number of configured curators (${curators.length}).`,
        'INVALID_QUORUM',
      );
    }
  }

  const env = io.env ?? process.env;
  const suffix = network === 'public' ? 'MAINNET' : network.toUpperCase();
  const envRegistry = env[`PANE_REGISTRY_${suffix}_CONTRACT_ID`] ??
    (network === 'testnet' ? env.PANE_REGISTRY_CONTRACT_ID : undefined);
  const rawRegistry = options.registryContractId ?? (curators.length > 0 ? envRegistry : undefined);
  const registryContractId = rawRegistry
    ? assertValidContractId(rawRegistry, '--registry')
    : undefined;

  if (options.expectedHash !== undefined && !/^[0-9a-fA-F]{64}$/.test(options.expectedHash)) {
    throw new CliUsageError(
      `Invalid --expected-hash "${options.expectedHash}". Expected a 64-character hex SHA-256 digest.`,
      'INVALID_EXPECTED_HASH',
    );
  }

  const cwd = io.cwd ?? process.cwd();
  const resolvedFiles = await resolveInputPaths([options.path], cwd);
  if (resolvedFiles.length !== 1) {
    throw new CliUsageError(
      `Expected exactly 1 descriptor file for verify, got ${resolvedFiles.length} from "${options.path}".`,
      'MULTIPLE_PATHS',
    );
  }
  const targetFile = resolvedFiles[0]!;
  const rawJson = await readDescriptor(targetFile.absolutePath);

  const verifyFn = deps.verifyManifest ?? defaultVerifyManifest;
  let result: VerifyManifestResult;
  try {
    result = await verifyFn({
      manifest: rawJson,
      contractId,
      networkPassphrase,
      rpcUrl,
      expectedHash: options.expectedHash,
      curators: curators.length > 0 ? curators : undefined,
      quorum: options.quorum,
      registryContractId,
      skipWasmInspect: options.skipWasmInspect,
      functionName: options.functionName,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliRuntimeError(`Verification failed: ${message}`, 'VERIFY_RUNTIME_ERROR');
  }

  const strict = Boolean(options.strict);
  const ok = result.status === 'verified' && (!strict || result.warnings.length === 0);
  const exitCode: ExitCode = ok ? 0 : 1;

  const report: VerifyReport = {
    command: 'verify',
    ok,
    strict,
    contractId,
    network,
    path: targetFile.displayPath,
    ...result,
  };

  if (options.json) {
    io.stdout(`${jsonSafeStringify(report)}\n`);
  } else {
    io.stdout(`Status:        ${result.status.toUpperCase()}${ok ? '' : ' (FAILED)'}\n`);
    io.stdout(`Contract:      ${contractId}\n`);
    io.stdout(`Network:       ${network}\n`);
    io.stdout(`Descriptor:    ${targetFile.displayPath}\n`);
    io.stdout(`Manifest Hash: ${result.manifestHash}\n`);
    if (result.effectiveWasmHash) {
      io.stdout(`Wasm Hash:     ${result.effectiveWasmHash}\n`);
    }
    io.stdout(`Upgradeable:   ${result.upgradeability}\n`);
    if (result.quorumReport) {
      io.stdout(
        `Quorum:        ${result.quorumReport.status} (${result.quorumReport.verifiedCount}/${result.quorumReport.totalCurators}, threshold ${result.quorumReport.threshold})\n`,
      );
    }
    if (result.latestLedger !== undefined) {
      io.stdout(`Latest Ledger: ${result.latestLedger}\n`);
    }
    if (!result.validation.valid) {
      io.stdout(`Validation Issues (${result.validation.issues.length}):\n`);
      for (const issue of result.validation.issues) {
        io.stdout(`  [L${issue.layer} ${issue.code}] ${issue.message}\n`);
      }
    }
    if (result.warnings.length > 0) {
      io.stdout(`Warnings (${result.warnings.length}):\n`);
      for (const warn of result.warnings) {
        io.stdout(`  [${warn.severity} ${warn.code}] ${warn.message}\n`);
      }
    }
  }

  return { exitCode, report };
}
