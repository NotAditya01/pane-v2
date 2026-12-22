import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { CliUsageError } from '../types.js';

export interface ResolvedFile {
  absolutePath: string;
  displayPath: string;
}

const GLOB_META_RE = /[*?]/;

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compiles a simple glob pattern (supporting `*`, `**`, and `?`) to a RegExp
 * matching POSIX-normalized relative paths.
 */
export function globToRegExp(pattern: string): RegExp {
  const normalized = toPosixPath(pattern).replace(/^\.\//, '');
  let regexStr = '^';
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        // Handle `**/` (zero or more directory segments) or trailing `**`
        if (normalized[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
    } else {
      regexStr += escapeRegExp(ch);
      i += 1;
    }
  }

  regexStr += '$';
  return new RegExp(regexStr);
}

async function collectFilesRecursive(
  dirAbs: string,
  filterJsonOnly: boolean,
): Promise<string[]> {
  const entries = await readdir(dirAbs, { withFileTypes: true });
  const results: string[] = [];

  for (const entry of entries) {
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      const nested = await collectFilesRecursive(full, filterJsonOnly);
      results.push(...nested);
    } else if (entry.isFile()) {
      if (!filterJsonOnly || entry.name.toLowerCase().endsWith('.json')) {
        results.push(full);
      }
    }
  }

  results.sort((a, b) => toPosixPath(a).localeCompare(toPosixPath(b)));
  return results;
}

function formatDisplayPath(absPath: string, cwd: string, preferRelative: boolean): string {
  if (preferRelative) {
    const rel = path.relative(cwd, absPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return toPosixPath(rel);
    }
  }
  return toPosixPath(absPath);
}

function splitGlobBase(rawPattern: string, cwd: string): { baseAbs: string; relativePattern: string } {
  const normalized = toPosixPath(rawPattern);
  const isAbs = path.isAbsolute(rawPattern);

  // Separate drive letter / leading root if absolute
  const segments = normalized.split('/');
  const staticSegments: string[] = [];
  let firstGlobIdx = segments.length;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (GLOB_META_RE.test(seg)) {
      firstGlobIdx = i;
      break;
    }
    staticSegments.push(seg);
  }

  const staticPrefix = staticSegments.join('/');
  const relativePattern = segments.slice(firstGlobIdx).join('/');

  let baseAbs: string;
  if (isAbs) {
    baseAbs = staticPrefix === '' ? path.parse(rawPattern).root : path.resolve(staticPrefix);
  } else {
    baseAbs = staticPrefix === '' ? path.resolve(cwd) : path.resolve(cwd, staticPrefix);
  }

  return { baseAbs, relativePattern };
}

/**
 * Resolves one or more input paths (file paths, directories, or simple globs like
 * `registry/descriptors/*.json`) to an ordered, deduplicated list of existing files.
 * Throws `CliUsageError` (exit code 2) if any input cannot be found or matches zero files.
 */
export async function resolveInputPaths(
  patterns: string[],
  cwd: string = process.cwd(),
): Promise<ResolvedFile[]> {
  if (patterns.length === 0) {
    throw new CliUsageError('At least one file path, directory, or glob pattern is required.', 'MISSING_PATH');
  }

  const resolved: ResolvedFile[] = [];
  const seen = new Set<string>();

  const addFile = (absPath: string, preferRelative: boolean): void => {
    const key = process.platform === 'win32' ? absPath.toLowerCase() : absPath;
    if (seen.has(key)) return;
    seen.add(key);
    resolved.push({
      absolutePath: absPath,
      displayPath: formatDisplayPath(absPath, cwd, preferRelative),
    });
  };

  for (const input of patterns) {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new CliUsageError('Empty path argument provided.', 'INVALID_PATH');
    }

    const preferRelative = !path.isAbsolute(trimmed);

    if (GLOB_META_RE.test(trimmed)) {
      const { baseAbs, relativePattern } = splitGlobBase(trimmed, cwd);
      let baseStat;
      try {
        baseStat = await stat(baseAbs);
      } catch {
        throw new CliUsageError(
          `Glob base directory does not exist for pattern "${trimmed}".`,
          'FILE_NOT_FOUND',
        );
      }
      if (!baseStat.isDirectory()) {
        throw new CliUsageError(
          `Glob base path is not a directory for pattern "${trimmed}".`,
          'INVALID_PATH',
        );
      }

      const matcher = globToRegExp(relativePattern);
      const candidates = await collectFilesRecursive(baseAbs, false);
      const matched = candidates.filter((fileAbs) => {
        const relToBase = toPosixPath(path.relative(baseAbs, fileAbs));
        return matcher.test(relToBase);
      });

      if (matched.length === 0) {
        throw new CliUsageError(
          `No files matched pattern "${trimmed}".`,
          'FILE_NOT_FOUND',
        );
      }

      for (const fileAbs of matched) {
        addFile(fileAbs, preferRelative);
      }
      continue;
    }

    const absPath = path.resolve(cwd, trimmed);
    let info;
    try {
      info = await stat(absPath);
    } catch {
      throw new CliUsageError(`File or directory not found: "${trimmed}".`, 'FILE_NOT_FOUND');
    }

    if (info.isFile()) {
      addFile(absPath, preferRelative);
    } else if (info.isDirectory()) {
      const dirFiles = await collectFilesRecursive(absPath, true);
      if (dirFiles.length === 0) {
        throw new CliUsageError(
          `Directory "${trimmed}" contains no .json descriptor files.`,
          'FILE_NOT_FOUND',
        );
      }
      for (const fileAbs of dirFiles) {
        addFile(fileAbs, preferRelative);
      }
    } else {
      throw new CliUsageError(`Path "${trimmed}" is neither a file nor a directory.`, 'INVALID_PATH');
    }
  }

  return resolved;
}
