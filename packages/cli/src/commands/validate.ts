import { readDescriptor } from '../utils/paths.js';
import {
  validateDescriptor,
  type DescriptorDocument,
  type ValidationIssue,
} from '@pane/core';
import type { CliIo, ExitCode } from '../types.js';
import { resolveInputPaths } from '../utils/paths.js';

export interface ValidateWarning {
  code: string;
  message: string;
  path?: string;
  functionName?: string;
}

export interface ValidateFileReport {
  path: string;
  valid: boolean;
  ok: boolean;
  sha256?: string;
  wasmHashes: string[];
  functionCount: number;
  issues: ValidationIssue[];
  warnings: ValidateWarning[];
}

export interface ValidateSummary {
  total: number;
  passed: number;
  failed: number;
  warnings: number;
}

export interface ValidateReport {
  command: 'validate';
  ok: boolean;
  strict: boolean;
  summary: ValidateSummary;
  files: ValidateFileReport[];
}

export interface ValidateCommandOptions {
  paths: string[];
  json?: boolean;
  strict?: boolean;
}

const KNOWN_TOP_LEVEL_KEYS = new Set(['version', 'wasm_hashes', 'functions']);

/**
 * Checks non-fatal policy/lint warnings on a schema-valid descriptor document.
 * In `--strict` mode, any warning causes validation to exit with code 1.
 */
export function collectDescriptorWarnings(doc: DescriptorDocument): ValidateWarning[] {
  const warnings: ValidateWarning[] = [];

  for (const key of Object.keys(doc)) {
    if (!KNOWN_TOP_LEVEL_KEYS.has(key) && !key.startsWith('x_')) {
      warnings.push({
        code: 'UNKNOWN_TOP_LEVEL_KEY',
        message: `Top-level extension key "${key}" does not use the recommended "x_" prefix.`,
        path: key,
      });
    }
  }

  const seenHashes = new Set<string>();
  for (let i = 0; i < doc.wasm_hashes.length; i++) {
    const hash = doc.wasm_hashes[i]!.toLowerCase();
    if (seenHashes.has(hash)) {
      warnings.push({
        code: 'DUPLICATE_WASM_HASH',
        message: `Duplicate Wasm hash "${hash}" in wasm_hashes[${i}].`,
        path: `wasm_hashes[${i}]`,
      });
    }
    seenHashes.add(hash);
  }

  const fnEntries = Object.entries(doc.functions);
  if (fnEntries.length === 0) {
    warnings.push({
      code: 'EMPTY_FUNCTIONS',
      message: 'Descriptor defines zero functions.',
      path: 'functions',
    });
  }

  for (const [fnName, fnDesc] of fnEntries) {
    if (!fnDesc.fields || fnDesc.fields.length === 0) {
      warnings.push({
        code: 'NO_FIELDS',
        message: `Function "${fnName}" declares no display fields.`,
        path: `functions.${fnName}.fields`,
        functionName: fnName,
      });
    }
  }

  return warnings;
}

export async function runValidateCommand(
  options: ValidateCommandOptions,
  io: CliIo,
): Promise<{ exitCode: ExitCode; report: ValidateReport }> {
  const cwd = io.cwd ?? process.cwd();
  const strict = Boolean(options.strict);
  const resolvedFiles = await resolveInputPaths(options.paths, cwd);

  const fileReports: ValidateFileReport[] = [];

  for (const file of resolvedFiles) {
    const raw = await readDescriptor(file.absolutePath);
    const result = validateDescriptor(raw);
    const warnings =
      result.valid && result.document ? collectDescriptorWarnings(result.document) : [];
    const ok = result.valid && (!strict || warnings.length === 0);

    fileReports.push({
      path: file.displayPath,
      valid: result.valid,
      ok,
      sha256: result.descriptorSha256,
      wasmHashes: result.document?.wasm_hashes ?? [],
      functionCount: result.document ? Object.keys(result.document.functions).length : 0,
      issues: result.issues,
      warnings,
    });
  }

  const passed = fileReports.filter((f) => f.ok).length;
  const failed = fileReports.length - passed;
  const warningCount = fileReports.reduce((acc, f) => acc + f.warnings.length, 0);
  const allOk = failed === 0;

  const report: ValidateReport = {
    command: 'validate',
    ok: allOk,
    strict,
    summary: {
      total: fileReports.length,
      passed,
      failed,
      warnings: warningCount,
    },
    files: fileReports,
  };

  if (options.json) {
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const file of fileReports) {
      const hashPreview = file.sha256 ? ` sha256:${file.sha256.slice(0, 12)}` : '';
      if (file.ok) {
        io.stdout(
          `PASS ${file.path} (${file.functionCount} function(s)${hashPreview})\n`,
        );
      } else {
        io.stdout(`FAIL ${file.path}\n`);
      }

      for (const issue of file.issues) {
        const loc = issue.path ? ` (${issue.path})` : '';
        io.stdout(`  [ERROR L${issue.layer} ${issue.code}]${loc} ${issue.message}\n`);
      }

      for (const warning of file.warnings) {
        const loc = warning.path ? ` (${warning.path})` : '';
        const tag = strict ? 'STRICT-WARN' : 'WARN';
        io.stdout(`  [${tag} ${warning.code}]${loc} ${warning.message}\n`);
      }
    }

    io.stdout(
      `Validated ${report.summary.total} file(s): ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.warnings} warning(s)${strict ? ' (strict)' : ''}.\n`,
    );
  }

  return {
    exitCode: allOk ? 0 : 1,
    report,
  };
}
