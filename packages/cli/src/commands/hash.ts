import { readDescriptor } from '../utils/paths.js';
import { sha256Utf8Hex, utf8ToBytes } from '@pane/core';
import type { CliIo, ExitCode } from '../types.js';
import { resolveInputPaths } from '../utils/paths.js';

export interface HashFileResult {
  path: string;
  sha256: string;
  bytes: number;
}

export interface HashReport {
  command: 'hash';
  ok: true;
  count: number;
  files: HashFileResult[];
}

export interface HashCommandOptions {
  paths: string[];
  json?: boolean;
}

/**
 * Computes the canonical §4.3 UTF-8 SHA-256 hex digest of a descriptor document.
 */
export function computeManifestHash(rawJson: string): string {
  return sha256Utf8Hex(rawJson).toLowerCase();
}

export async function runHashCommand(
  options: HashCommandOptions,
  io: CliIo,
): Promise<{ exitCode: ExitCode; report: HashReport }> {
  const cwd = io.cwd ?? process.cwd();
  const resolvedFiles = await resolveInputPaths(options.paths, cwd);

  const files: HashFileResult[] = [];
  for (const file of resolvedFiles) {
    const raw = await readDescriptor(file.absolutePath);
    const sha256 = computeManifestHash(raw);
    const bytes = utf8ToBytes(raw).byteLength;
    files.push({
      path: file.displayPath,
      sha256,
      bytes,
    });
  }

  const report: HashReport = {
    command: 'hash',
    ok: true,
    count: files.length,
    files,
  };

  if (options.json) {
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const item of files) {
      io.stdout(`${item.sha256}  ${item.path}\n`);
    }
  }

  return { exitCode: 0, report };
}
