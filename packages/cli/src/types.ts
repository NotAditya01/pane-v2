import type {
  fetchContractCode,
  inspectWasm,
  resolveContractExecutable,
  verifyManifest,
} from '@pane/core';

export type ExitCode = 0 | 1 | 2;

export type CommandName = 'init' | 'validate' | 'verify' | 'hash';

export type NetworkName = 'testnet' | 'mainnet' | 'public' | 'futurenet' | 'standalone';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd?: string;
  env?: Record<string, string | undefined>;
}

export interface CliRunResult {
  exitCode: ExitCode;
  stdout: string;
  stderr: string;
}

export interface ParsedCliArgs {
  command?: CommandName;
  positionals: string[];
  json: boolean;
  strict: boolean;
  help: boolean;
  version: boolean;
  contract?: string;
  network?: string;
  rpcUrl?: string;
  out?: string;
  force: boolean;
  curators: string[];
  quorum?: number;
  registry?: string;
  expectedHash?: string;
  functionName?: string;
  skipWasmInspect: boolean;
}

export interface CliDeps {
  verifyManifest?: typeof verifyManifest;
  resolveContractExecutable?: typeof resolveContractExecutable;
  fetchContractCode?: typeof fetchContractCode;
  inspectWasm?: typeof inspectWasm;
}

export class CliUsageError extends Error {
  readonly code: string;

  constructor(message: string, code = 'CLI_USAGE_ERROR') {
    super(message);
    this.name = 'CliUsageError';
    this.code = code;
  }
}

export class CliRuntimeError extends Error {
  readonly code: string;

  constructor(message: string, code = 'CLI_RUNTIME_ERROR') {
    super(message);
    this.name = 'CliRuntimeError';
    this.code = code;
  }
}
