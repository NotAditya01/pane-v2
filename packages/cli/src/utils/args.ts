import { Networks, StrKey } from '@stellar/stellar-sdk';
import {
  CliUsageError,
  type CommandName,
  type NetworkName,
  type ParsedCliArgs,
} from '../types.js';

export const CLI_VERSION = '0.1.0';

const COMMANDS = new Set<CommandName>(['init', 'validate', 'verify', 'hash']);

const ALLOWED_FLAGS_BY_COMMAND: Record<CommandName, ReadonlySet<string>> = {
  hash: new Set(['--json', '--help', '-h']),
  validate: new Set(['--json', '--strict', '--help', '-h']),
  verify: new Set([
    '--contract',
    '--network',
    '--rpc-url',
    '--curator',
    '--quorum',
    '--registry',
    '--registry-contract',
    '--expected-hash',
    '--function',
    '--skip-wasm-inspect',
    '--json',
    '--strict',
    '--help',
    '-h',
  ]),
  init: new Set([
    '--contract',
    '--network',
    '--rpc-url',
    '--out',
    '--force',
    '--json',
    '--help',
    '-h',
  ]),
};

const VALUE_FLAGS = new Set([
  '--contract',
  '--network',
  '--rpc-url',
  '--out',
  '--curator',
  '--quorum',
  '--registry',
  '--registry-contract',
  '--expected-hash',
  '--function',
]);

const BOOLEAN_FLAGS = new Set([
  '--force',
  '--json',
  '--strict',
  '--help',
  '-h',
  '--version',
  '-v',
  '--skip-wasm-inspect',
]);

export function resolveNetworkPassphrase(network: string): {
  network: NetworkName;
  networkPassphrase: string;
} {
  const normalized = network.trim().toLowerCase();
  switch (normalized) {
    case 'testnet':
      return { network: 'testnet', networkPassphrase: Networks.TESTNET };
    case 'mainnet':
      return { network: 'mainnet', networkPassphrase: Networks.PUBLIC };
    case 'public':
      return { network: 'public', networkPassphrase: Networks.PUBLIC };
    case 'futurenet':
      return { network: 'futurenet', networkPassphrase: Networks.FUTURENET };
    case 'standalone':
      return { network: 'standalone', networkPassphrase: Networks.STANDALONE };
    default:
      throw new CliUsageError(
        `Invalid --network "${network}". Expected one of: testnet, mainnet, public, futurenet, standalone.`,
        'INVALID_NETWORK',
      );
  }
}

export function assertValidContractId(value: string, flagName = '--contract'): string {
  const trimmed = value.trim();
  if (!StrKey.isValidContract(trimmed)) {
    throw new CliUsageError(
      `Invalid ${flagName} "${value}". Expected a valid Stellar contract StrKey (C...).`,
      'INVALID_CONTRACT_ID',
    );
  }
  return trimmed;
}

export function assertValidCuratorKey(value: string): string {
  const trimmed = value.trim();
  if (!StrKey.isValidEd25519PublicKey(trimmed)) {
    throw new CliUsageError(
      `Invalid --curator "${value}". Expected a valid Stellar Ed25519 public key (G...).`,
      'INVALID_CURATOR',
    );
  }
  return trimmed;
}

export function assertValidRpcUrl(value: string): string {
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliUsageError(
      `Invalid --rpc-url "${value}". Expected a valid http:// or https:// URL.`,
      'INVALID_RPC_URL',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliUsageError(
      `Invalid --rpc-url "${value}". Only http:// and https:// URLs are supported.`,
      'INVALID_RPC_URL',
    );
  }
  return trimmed;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {
    positionals: [],
    json: false,
    strict: false,
    force: false,
    help: false,
    version: false,
    curators: [],
    skipWasmInspect: false,
  };

  let endOfFlags = false;
  const seenFlags: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;

    if (endOfFlags) {
      parsed.positionals.push(token);
      continue;
    }

    if (token === '--') {
      endOfFlags = true;
      continue;
    }

    if (token.startsWith('-') && token !== '-') {
      const eqIdx = token.indexOf('=');
      const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      if (BOOLEAN_FLAGS.has(flag)) {
        if (inlineValue !== undefined) {
          throw new CliUsageError(
            `Flag "${flag}" does not accept a value.`,
            'INVALID_FLAG_VALUE',
          );
        }
        seenFlags.push(flag);
        switch (flag) {
          case '--force':
            parsed.force = true;
            break;
          case '--json':
            parsed.json = true;
            break;
          case '--strict':
            parsed.strict = true;
            break;
          case '--help':
          case '-h':
            parsed.help = true;
            break;
          case '--version':
          case '-v':
            parsed.version = true;
            break;
          case '--skip-wasm-inspect':
            parsed.skipWasmInspect = true;
            break;
        }
        continue;
      }

      if (VALUE_FLAGS.has(flag)) {
        let value: string;
        if (inlineValue !== undefined) {
          value = inlineValue;
        } else {
          const next = argv[i + 1];
          if (next === undefined || (next.startsWith('-') && next !== '-')) {
            throw new CliUsageError(
              `Flag "${flag}" requires a value.`,
              'MISSING_FLAG_VALUE',
            );
          }
          value = next;
          i += 1;
        }
        if (!value.trim()) {
          throw new CliUsageError(`Flag "${flag}" requires a non-empty value.`, 'MISSING_FLAG_VALUE');
        }

        seenFlags.push(flag);
        switch (flag) {
          case '--contract':
            parsed.contract = value;
            break;
          case '--network':
            parsed.network = value;
            break;
          case '--rpc-url':
            parsed.rpcUrl = value;
            break;
          case '--out':
            parsed.out = value;
            break;
          case '--curator':
            parsed.curators.push(value);
            break;
          case '--quorum': {
            if (!/^[1-9][0-9]*$/.test(value)) {
              throw new CliUsageError(
                `Invalid --quorum "${value}". Expected a positive integer (>= 1).`,
                'INVALID_QUORUM',
              );
            }
            parsed.quorum = Number.parseInt(value, 10);
            break;
          }
          case '--registry':
          case '--registry-contract':
            parsed.registry = value;
            break;
          case '--expected-hash':
            parsed.expectedHash = value;
            break;
          case '--function':
            parsed.functionName = value;
            break;
        }
        continue;
      }

      throw new CliUsageError(`Unknown flag "${flag}". Run "pane-check --help" for usage.`, 'UNKNOWN_FLAG');
    }

    if (!parsed.command) {
      if (COMMANDS.has(token as CommandName)) {
        parsed.command = token as CommandName;
      } else {
        throw new CliUsageError(
          `Unknown command "${token}". Expected one of: init, validate, verify, hash.`,
          'UNKNOWN_COMMAND',
        );
      }
    } else {
      parsed.positionals.push(token);
    }
  }

  if (parsed.command && parsed.version) {
    throw new CliUsageError('--version cannot be combined with a command.', 'UNSUPPORTED_FLAG');
  }
  if (parsed.command && !parsed.help) {
    const allowed = ALLOWED_FLAGS_BY_COMMAND[parsed.command];
    for (const flag of seenFlags) {
      if (!allowed.has(flag)) {
        throw new CliUsageError(
          `Flag "${flag}" is not supported by command "${parsed.command}".`,
          'UNSUPPORTED_FLAG',
        );
      }
    }
  }

  return parsed;
}

export function formatHelpText(command?: CommandName): string {
  switch (command) {
    case 'init':
      return [
        'Usage: pane-check init --contract <C...> --network <testnet|mainnet> [options]',
        '',
        'Fetch live contract Wasm + SEP-48 spec and generate a starter Draft SEP descriptor JSON.',
        '',
        'Options:',
        '  --contract <C...>            Target Stellar contract ID (required)',
        '  --network <name>             Network: testnet, mainnet, public, futurenet, standalone (required)',
        '  --rpc-url <url>              Custom Soroban RPC endpoint URL',
        '  --out <file>                 Write generated descriptor JSON to file instead of stdout',
        '  --force                      Overwrite an existing --out file',
        '  --json                       Emit structured JSON summary (with --out) or error output',
        '  -h, --help                   Show help for init',
      ].join('\n');

    case 'validate':
      return [
        'Usage: pane-check validate <path...> [options]',
        '',
        'Validate one or more descriptor JSON files, directories, or glob patterns.',
        '',
        'Options:',
        '  --json                       Emit structured JSON validation report',
        '  --strict                     Treat validation warnings as failures (exit 1)',
        '  -h, --help                   Show help for validate',
      ].join('\n');

    case 'verify':
      return [
        'Usage: pane-check verify --contract <C...> --network <testnet|mainnet> <path> [options]',
        '',
        'Verify a descriptor JSON against live on-chain Wasm, SEP-48 spec, and optional curator quorum.',
        '',
        'Options:',
        '  --contract <C...>            Target Stellar contract ID (required)',
        '  --network <name>             Network: testnet, mainnet, public, futurenet, standalone (required)',
        '  --rpc-url <url>              Custom Soroban RPC endpoint URL',
        '  --curator <G...>             Curator Ed25519 public key (repeatable)',
        '  --quorum <n>                 Required curator attestation threshold (>= 1)',
        '  --registry <C...>            Registry ID (PANE_REGISTRY_<NETWORK>_CONTRACT_ID, Testnet fallback PANE_REGISTRY_CONTRACT_ID)',
        '  --expected-hash <hex>        Expected 64-hex descriptor SHA-256 digest',
        '  --function <name>            Require valid descriptor coverage for this function name',
        '  --skip-wasm-inspect          Skip fetching and inspecting on-chain Wasm binary',
        '  --json                       Emit structured JSON verification report',
        '  --strict                     Fail with exit 1 if any warnings are present',
        '  -h, --help                   Show help for verify',
      ].join('\n');

    case 'hash':
      return [
        'Usage: pane-check hash <path...> [options]',
        '',
        'Compute the canonical UTF-8 SHA-256 hex digest of descriptor JSON file(s).',
        '',
        'Options:',
        '  --json                       Emit structured JSON digest output',
        '  -h, --help                   Show help for hash',
      ].join('\n');

    default:
      return [
        `pane-check v${CLI_VERSION} — Stellar Contract Display Descriptor CLI`,
        '',
        'Usage: pane-check <command> [options]',
        '',
        'Commands:',
        '  init       Fetch live contract spec and scaffold a starter descriptor JSON',
        '  validate   Validate descriptor JSON files, directories, or globs',
        '  verify     Verify a descriptor against live on-chain Wasm and curator quorum',
        '  hash       Compute canonical UTF-8 SHA-256 hex digests for descriptor files',
        '',
        'Global Options:',
        '  --json     Emit structured JSON output',
        '  --strict   Treat warnings as failures (exit 1)',
        '  -h, --help Show command help',
        '  -v, --version Show CLI version',
        '',
        'Exit Codes:',
        '  0          Pass',
        '  1          Validation, verification, or strict policy failure',
        '  2          CLI usage error, missing file, invalid flag, or network/runtime error',
      ].join('\n');
  }
}
