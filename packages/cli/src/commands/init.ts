import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  fetchContractCode as defaultFetchContractCode,
  inspectWasm as defaultInspectWasm,
  resolveContractExecutable as defaultResolveContractExecutable,
  sha256Utf8Hex,
  validateDescriptor,
  type DescriptorDocument,
  type FieldDescriptor,
  type FunctionDescriptor,
  type Sep48FunctionInput,
  type Sep48Spec,
  type UpgradeabilityKind,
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
  assertValidRpcUrl,
  resolveNetworkPassphrase,
} from '../utils/args.js';

export interface InitCommandOptions {
  contract?: string;
  network?: string;
  rpcUrl?: string;
  out?: string;
  force?: boolean;
  json?: boolean;
}

export interface InitReport {
  command: 'init';
  ok: true;
  contractId: string;
  network: NetworkName;
  wasmHash: string;
  upgradeability: UpgradeabilityKind;
  functionCount: number;
  sha256: string;
  out?: string;
  descriptor: DescriptorDocument;
}

const FN_NAME_RE = /^[A-Za-z0-9_]{1,32}$/;
const AUTH_CANDIDATE_NAMES = new Set([
  'from',
  'user',
  'signer',
  'owner',
  'admin',
  'curator',
  'caller',
  'source',
  'sender',
  'approver',
  'release_signer',
]);

function toPrintableAscii(input: string, fallback: string): string {
  const cleaned = input.replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

function humanizeIdentifier(name: string, fallback = 'Value'): string {
  const spaced = name
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim();
  const ascii = toPrintableAscii(spaced, fallback);
  return ascii.charAt(0).toUpperCase() + ascii.slice(1);
}

function buildFieldDescriptor(input: Sep48FunctionInput): FieldDescriptor | null {
  if (input.name.length === 0 || input.name.length > 30) {
    return null;
  }

  const label = humanizeIdentifier(input.name, 'Parameter');
  const field: FieldDescriptor = {
    path: [input.name],
    label,
  };

  switch (input.type.kind) {
    case 'timepoint':
      field.format = 'timestamp';
      break;
    case 'duration':
      field.format = 'duration';
      break;
    case 'bool':
      field.format = 'bool';
      field.true = 'Yes';
      field.false = 'No';
      break;
    default:
      break;
  }

  return field;
}

function pickAuthInput(inputs: Sep48FunctionInput[]): string | undefined {
  const validAddressInputs = inputs.filter(
    (inp) => inp.type.kind === 'address' && inp.name.length > 0 && inp.name.length <= 30,
  );
  if (validAddressInputs.length === 0) {
    return undefined;
  }
  const preferred = validAddressInputs.find((inp) =>
    AUTH_CANDIDATE_NAMES.has(inp.name.toLowerCase()),
  );
  return preferred?.name;
}

/**
 * Generates a starter Draft SEP v1 descriptor document from a verified Wasm hash
 * and SEP-48 spec that conforms to Appendix A schema and passes `validateDescriptor()`.
 */
export function buildStarterDescriptor(params: {
  wasmHash: string;
  spec: Sep48Spec;
  contractId: string;
  network: NetworkName;
  upgradeability: UpgradeabilityKind;
}): DescriptorDocument {
  const functions: Record<string, FunctionDescriptor> = Object.create(null);

  for (const fnSpec of params.spec.functions) {
    if (!FN_NAME_RE.test(fnSpec.name)) {
      continue;
    }

    const fnDesc: FunctionDescriptor = {
      intent: humanizeIdentifier(fnSpec.name, `Call ${fnSpec.name}`),
    };

    const authParam = pickAuthInput(fnSpec.inputs);
    if (authParam) {
      fnDesc.auth = [authParam];
    }

    const fields: FieldDescriptor[] = [];
    const seenPaths = new Set<string>();
    for (const inp of fnSpec.inputs) {
      const field = buildFieldDescriptor(inp);
      if (!field) continue;
      const key = JSON.stringify(field.path);
      if (seenPaths.has(key)) continue;
      seenPaths.add(key);
      fields.push(field);
    }

    if (fields.length > 0) {
      fnDesc.fields = fields;
    }

    functions[fnSpec.name] = fnDesc;
  }

  return {
    version: 1,
    wasm_hashes: [params.wasmHash.toLowerCase()],
    functions,
    x_pane_meta: {
      generated_by: 'pane-check init',
      contract_id: params.contractId,
      network: params.network,
      upgradeability: params.upgradeability,
    },
  };
}

export async function runInitCommand(
  options: InitCommandOptions,
  io: CliIo,
  deps: CliDeps = {},
): Promise<{ exitCode: ExitCode; report: InitReport }> {
  if (!options.contract) {
    throw new CliUsageError(
      'Missing required flag --contract <C...>. Usage: pane-check init --contract <C...> --network <testnet|mainnet> [--rpc-url <url>] [--out <file> [--force]]',
      'MISSING_CONTRACT',
    );
  }
  if (!options.network) {
    throw new CliUsageError(
      'Missing required flag --network <testnet|mainnet>. Usage: pane-check init --contract <C...> --network <testnet|mainnet> [--rpc-url <url>] [--out <file> [--force]]',
      'MISSING_NETWORK',
    );
  }

  const contractId = assertValidContractId(options.contract, '--contract');
  const { network, networkPassphrase } = resolveNetworkPassphrase(options.network);
  const rpcUrl = options.rpcUrl ? assertValidRpcUrl(options.rpcUrl) : undefined;

  const resolveExecutableFn = deps.resolveContractExecutable ?? defaultResolveContractExecutable;
  const fetchCodeFn = deps.fetchContractCode ?? defaultFetchContractCode;
  const inspectWasmFn = deps.inspectWasm ?? defaultInspectWasm;

  let resolved;
  try {
    resolved = await resolveExecutableFn({
      contractId,
      networkPassphrase,
      rpcUrl,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliRuntimeError(
      `Failed to resolve contract executable for ${contractId}: ${message}`,
      'RESOLVE_CONTRACT_FAILED',
    );
  }

  if (resolved.kind === 'stellar_asset') {
    throw new CliRuntimeError(
      `Contract ${contractId} is a Stellar Asset Contract (SAC); SACs use built-in descriptors rather than custom Wasm descriptors.`,
      'SAC_NOT_SUPPORTED',
    );
  }

  if (!resolved.effectiveWasmHash) {
    throw new CliRuntimeError(
      `Contract ${contractId} did not resolve to an effective Wasm hash.`,
      'MISSING_WASM_HASH',
    );
  }

  let code;
  try {
    code = await fetchCodeFn({
      wasmHash: resolved.effectiveWasmHash,
      networkPassphrase,
      rpcUrl,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new CliRuntimeError(
      `Failed to fetch Wasm binary ${resolved.effectiveWasmHash}: ${message}`,
      'FETCH_WASM_FAILED',
    );
  }

  const inspection = inspectWasmFn(code.wasmBytes, {
    expectedWasmHash: resolved.effectiveWasmHash,
  });

  if (!inspection.sep48Spec || inspection.issues.length > 0 || !inspection.ok || !inspection.hashVerified) {
    const issues = inspection.issues.map((i) => `[${i.code}] ${i.message}`).join('; ');
    const reason = inspection.sep48Spec
      ? 'Wasm inspection failed'
      : 'No valid SEP-48 contractspecv0 section found in Wasm';
    throw new CliRuntimeError(
      `${reason} ${resolved.effectiveWasmHash}${issues ? `: ${issues}` : ''}`,
      inspection.sep48Spec ? 'WASM_INSPECTION_FAILED' : 'MISSING_SEP48_SPEC',
    );
  }

  const descriptor = buildStarterDescriptor({
    wasmHash: resolved.effectiveWasmHash,
    spec: inspection.sep48Spec,
    contractId,
    network,
    upgradeability: resolved.upgradeability,
  });

  const formattedJson = `${JSON.stringify(descriptor, null, 2)}\n`;
  const selfCheck = validateDescriptor(formattedJson, inspection.sep48Spec);
  if (!selfCheck.valid) {
    throw new CliRuntimeError(
      `Generated descriptor failed internal validation: ${selfCheck.issues.map((i) => i.message).join('; ')}`,
      'SCAFFOLD_VALIDATION_FAILED',
    );
  }

  const sha256 = sha256Utf8Hex(formattedJson).toLowerCase();
  const functionCount = Object.keys(descriptor.functions).length;

  let outDisplay: string | undefined;
  if (options.out) {
    const cwd = io.cwd ?? process.cwd();
    const outAbs = path.resolve(cwd, options.out);
    await mkdir(path.dirname(outAbs), { recursive: true });
    try {
      await writeFile(outAbs, formattedJson, { flag: options.force ? 'w' : 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new CliRuntimeError(
          `Output file "${options.out}" already exists. Use --force to overwrite it.`,
          'OUTPUT_EXISTS',
        );
      }
      throw err;
    }
    outDisplay = options.out;
  }

  const report: InitReport = {
    command: 'init',
    ok: true,
    contractId,
    network,
    wasmHash: resolved.effectiveWasmHash,
    upgradeability: resolved.upgradeability,
    functionCount,
    sha256,
    out: outDisplay,
    descriptor,
  };

  if (options.out) {
    if (options.json) {
      io.stdout(
        `${JSON.stringify(
          {
            command: 'init',
            ok: true,
            out: outDisplay,
            contractId,
            network,
            wasmHash: resolved.effectiveWasmHash,
            upgradeability: resolved.upgradeability,
            functionCount,
            sha256,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      io.stdout(
        `Wrote starter descriptor for ${contractId} (${functionCount} function(s), sha256:${sha256.slice(0, 12)}) to ${outDisplay}\n`,
      );
    }
  } else {
    io.stdout(formattedJson);
  }

  return { exitCode: 0, report };
}
