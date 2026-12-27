import { runHashCommand } from './commands/hash.js';
import { runInitCommand } from './commands/init.js';
import { runValidateCommand } from './commands/validate.js';
import { runVerifyCommand } from './commands/verify.js';
import {
  CliRuntimeError,
  CliUsageError,
  type CliDeps,
  type CliIo,
  type CliRunResult,
  type CommandName,
  type ExitCode,
} from './types.js';
import { CLI_VERSION, formatHelpText, parseCliArgs } from './utils/args.js';

export { computeManifestHash, runHashCommand } from './commands/hash.js';
export type { HashCommandOptions, HashFileResult, HashReport } from './commands/hash.js';
export { buildStarterDescriptor, runInitCommand } from './commands/init.js';
export type { InitCommandOptions, InitReport } from './commands/init.js';
export { collectDescriptorWarnings, runValidateCommand } from './commands/validate.js';
export type {
  ValidateCommandOptions,
  ValidateFileReport,
  ValidateReport,
  ValidateSummary,
  ValidateWarning,
} from './commands/validate.js';
export { runVerifyCommand } from './commands/verify.js';
export type { VerifyCommandOptions, VerifyReport } from './commands/verify.js';
export {
  CLI_VERSION,
  assertValidContractId,
  assertValidCuratorKey,
  assertValidRpcUrl,
  formatHelpText,
  parseCliArgs,
  resolveNetworkPassphrase,
} from './utils/args.js';
export { globToRegExp, resolveInputPaths } from './utils/paths.js';
export type { ResolvedFile } from './utils/paths.js';
export { CliRuntimeError, CliUsageError } from './types.js';
export type {
  CliDeps,
  CliIo,
  CliRunResult,
  CommandName,
  ExitCode,
  NetworkName,
  ParsedCliArgs,
} from './types.js';

function emitError(
  err: unknown,
  command: CommandName | undefined,
  asJson: boolean,
  io: CliIo,
): ExitCode {
  const code =
    err instanceof CliUsageError || err instanceof CliRuntimeError
      ? err.code
      : 'CLI_RUNTIME_ERROR';
  const message = err instanceof Error ? err.message : String(err);

  if (asJson) {
    io.stdout(
      `${JSON.stringify(
        {
          command: command ?? null,
          ok: false,
          error: {
            code,
            message,
          },
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.stderr(`Error [${code}]: ${message}\n`);
  }

  return 2;
}

/**
 * Programmatic CLI entrypoint used by both `dist/cli.js` and unit tests.
 * Never calls `process.exit()`; always returns `{ exitCode, stdout, stderr }`.
 */
export async function runCli(
  argv: string[],
  options?: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    deps?: CliDeps;
    streamIo?: Pick<CliIo, 'stdout' | 'stderr'>;
  },
): Promise<CliRunResult> {
  let stdoutBuf = '';
  let stderrBuf = '';

  const io: CliIo = {
    cwd: options?.cwd ?? process.cwd(),
    env: options?.env ?? process.env,
    stdout: (text: string) => {
      stdoutBuf += text;
      options?.streamIo?.stdout(text);
    },
    stderr: (text: string) => {
      stderrBuf += text;
      options?.streamIo?.stderr(text);
    },
  };

  // Detect `--json` and command early so even parse errors honor `--json`
  const rawWantsJson = argv.includes('--json');
  const rawCommand = argv.find((a) => a === 'init' || a === 'validate' || a === 'verify' || a === 'hash') as
    | CommandName
    | undefined;

  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    const exitCode = emitError(err, rawCommand, rawWantsJson, io);
    return { exitCode, stdout: stdoutBuf, stderr: stderrBuf };
  }

  if (parsed.help) {
    io.stdout(`${formatHelpText(parsed.command)}\n`);
    return { exitCode: 0, stdout: stdoutBuf, stderr: stderrBuf };
  }

  if (parsed.version && !parsed.command) {
    if (parsed.json) {
      io.stdout(`${JSON.stringify({ name: 'pane-check', version: CLI_VERSION }, null, 2)}\n`);
    } else {
      io.stdout(`${CLI_VERSION}\n`);
    }
    return { exitCode: 0, stdout: stdoutBuf, stderr: stderrBuf };
  }

  if (!parsed.command) {
    const exitCode = emitError(
      new CliUsageError(
        'Missing command. Expected one of: init, validate, verify, hash. Run "pane-check --help" for usage.',
        'MISSING_COMMAND',
      ),
      undefined,
      parsed.json,
      io,
    );
    return { exitCode, stdout: stdoutBuf, stderr: stderrBuf };
  }

  try {
    switch (parsed.command) {
      case 'hash': {
        const res = await runHashCommand(
          { paths: parsed.positionals, json: parsed.json },
          io,
        );
        return { exitCode: res.exitCode, stdout: stdoutBuf, stderr: stderrBuf };
      }

      case 'validate': {
        const res = await runValidateCommand(
          { paths: parsed.positionals, json: parsed.json, strict: parsed.strict },
          io,
        );
        return { exitCode: res.exitCode, stdout: stdoutBuf, stderr: stderrBuf };
      }

      case 'verify': {
        if (parsed.positionals.length > 1) {
          throw new CliUsageError(
            `Command "verify" accepts at most 1 descriptor path, received ${parsed.positionals.length}.`,
            'TOO_MANY_ARGUMENTS',
          );
        }
        const res = await runVerifyCommand(
          {
            contract: parsed.contract,
            network: parsed.network,
            path: parsed.positionals[0],
            rpcUrl: parsed.rpcUrl,
            curators: parsed.curators,
            quorum: parsed.quorum,
            registryContractId: parsed.registry,
            expectedHash: parsed.expectedHash,
            functionName: parsed.functionName,
            skipWasmInspect: parsed.skipWasmInspect,
            json: parsed.json,
            strict: parsed.strict,
          },
          io,
          options?.deps,
        );
        return { exitCode: res.exitCode, stdout: stdoutBuf, stderr: stderrBuf };
      }

      case 'init': {
        if (parsed.positionals.length > 0) {
          throw new CliUsageError(
            `Command "init" does not accept positional arguments (got "${parsed.positionals[0]}"). Use --out <file> to write to a file.`,
            'UNEXPECTED_ARGUMENT',
          );
        }
        const res = await runInitCommand(
          {
            contract: parsed.contract,
            network: parsed.network,
            rpcUrl: parsed.rpcUrl,
            out: parsed.out,
            force: parsed.force,
            json: parsed.json,
          },
          io,
          options?.deps,
        );
        return { exitCode: res.exitCode, stdout: stdoutBuf, stderr: stderrBuf };
      }
    }
  } catch (err) {
    const exitCode = emitError(err, parsed.command, parsed.json, io);
    return { exitCode, stdout: stdoutBuf, stderr: stderrBuf };
  }
}
