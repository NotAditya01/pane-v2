import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  bytesToUtf8,
  hexToBytes,
  sha256Utf8Hex,
  utf8ToBytes,
} from '../src/index.js';

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      files.push(...collectTsFiles(full));
    } else if (entry.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

describe('@pane/core browser purity', () => {
  it('contains zero Buffer or node:crypto references in packages/core/src', () => {
    const srcDir = resolve(import.meta.dirname, '../src');
    const files = collectTsFiles(srcDir);
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content, `${file} must not reference Buffer`).not.toMatch(/\bBuffer\b/);
      expect(content, `${file} must not import node:crypto`).not.toMatch(/node:crypto/);
      expect(content, `${file} must not import node:*`).not.toMatch(/from\s+['"]node:/);
    }
  });

  it('computes synchronous SHA-256 via @noble/hashes without Node crypto', () => {
    expect(sha256Utf8Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Utf8Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('round-trips UTF-8, hex, and base64 using Uint8Array helpers', () => {
    const raw = 'Pane v2 clear-signing';
    const bytes = utf8ToBytes(raw);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytesToUtf8(bytes)).toBe(raw);

    const hex = bytesToHex(bytes);
    expect(hexToBytes(hex)).toEqual(bytes);

    const b64 = bytesToBase64(bytes);
    expect(base64ToBytes(b64)).toEqual(bytes);
  });
});
