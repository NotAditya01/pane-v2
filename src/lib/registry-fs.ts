import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { validateDescriptor, sha256Utf8Hex } from './pane-core';

export function registry(dir = join(process.cwd(), 'registry/descriptors')) {
  return readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .flatMap((file) => {
      const json = readFileSync(join(dir, file), 'utf8');
      const { document, issues } = validateDescriptor(json);
      let data: Record<string, unknown> | null = document as Record<string, unknown> | null;
      if (!data) {
        try {
          const parsed: unknown = JSON.parse(json);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            data = parsed as Record<string, unknown>;
          }
        } catch {
          data = null;
        }
      }
      const rawHashes =
        data && Array.isArray(data.wasm_hashes)
          ? data.wasm_hashes.filter((h): h is string => typeof h === 'string' && h.length > 0)
          : [];
      const meta =
        data && data.x_pane_meta && typeof data.x_pane_meta === 'object' && !Array.isArray(data.x_pane_meta)
          ? (data.x_pane_meta as Record<string, unknown>)
          : undefined;
      const descriptor_sha256 = sha256Utf8Hex(json);
      const filteredIssues = issues.filter((i) => i.layer < 3);

      if (!data || rawHashes.length === 0) {
        return [
          {
            file,
            json,
            wasmHash: '',
            name: String(meta?.name ?? file),
            status: 'invalid',
            descriptor_sha256,
            layer1: false,
            layer2: false,
            issues: filteredIssues,
          },
        ];
      }

      return rawHashes.map((wasmHash) => ({
        file,
        json,
        wasmHash,
        name: String(meta?.name ?? file),
        status: String(meta?.wasm_hash_status ?? 'unknown'),
        descriptor_sha256,
        layer1: !issues.some((i) => i.layer === 1),
        layer2: !!document,
        issues: filteredIssues,
      }));
    });
}
export type Entry = ReturnType<typeof registry>[number];
