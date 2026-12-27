import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Networks, StrKey } from '@stellar/stellar-sdk';
import { resolveVerifiedSacAsset, validateDescriptor } from '@pane/core';
import {
  DESCRIPTORS,
  MAINNET_DEPLOYMENTS,
  TESTNET_DEPLOYMENTS,
  getDescriptorById,
  type DeploymentCatalog,
} from './index';

const REGISTRY_DIR = dirname(fileURLToPath(import.meta.url));
const DESCRIPTORS_DIR = join(REGISTRY_DIR, 'descriptors');
const DEPLOYMENTS_DIR = join(REGISTRY_DIR, 'deployments');

const PRINTABLE_ASCII_JSON_RE = /^[\x09\x0A\x0D\x20-\x7E]*$/;
const CONTRACT_ID_RE = /^C[A-Z2-7]{55}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const VALID_AMOUNT_ROLES = new Set(['spend', 'output', 'info']);

const STARTER_TEMPLATE_FILES = [
  'blend-pool.json',
  'soroswap-router.json',
  'reflector-oracle.json',
  'defindex-vault.json',
];

const descriptorFiles = readdirSync(DESCRIPTORS_DIR)
  .filter((f) => f.endsWith('.json'))
  .sort();

describe('registry/descriptors', () => {
  it('contains all expected existing and Draft SEP starter descriptors', () => {
    expect(descriptorFiles).toEqual([
      'aquarius-amm-front.json',
      'aquarius-amm-router.json',
      'blend-pool.json',
      'defindex-vault.json',
      'pane-registry-v2.json',
      'pane-registry.json',
      'reflector-oracle.json',
      'soroswap-router.json',
      'trustless-work-escrow.json',
    ]);
  });

  for (const file of descriptorFiles) {
    it(`validates ${file} with @pane/core validateDescriptor() and enforces pure ASCII`, () => {
      const raw = readFileSync(join(DESCRIPTORS_DIR, file), 'utf8');
      expect(PRINTABLE_ASCII_JSON_RE.test(raw)).toBe(true);

      const result = validateDescriptor(raw);
      expect(result.issues).toEqual([]);
      expect(result.valid).toBe(true);
      expect(result.document).toBeDefined();
      expect(result.descriptorSha256).toMatch(HEX64_RE);
    });
  }

  it('tracks every historical template with unclassified amounts separately from starters', () => {
    const unclassified = descriptorFiles.filter(file =>
      Object.values(getDescriptorById(file)!.functions).some(fn =>
        fn.fields?.some(field => field.format === 'amount' && !field.role)));
    expect(unclassified).toEqual([
      'aquarius-amm-front.json', 'aquarius-amm-router.json', 'trustless-work-escrow.json',
    ]);
  });

  for (const file of STARTER_TEMPLATE_FILES) {
    it(`enforces explicit role on every amount field in starter descriptor ${file}`, () => {
      const raw = readFileSync(join(DESCRIPTORS_DIR, file), 'utf8');
      const result = validateDescriptor(raw);
      expect(result.valid).toBe(true);
      const doc = result.document!;

      for (const [fnName, fnDesc] of Object.entries(doc.functions)) {
        for (const field of fnDesc.fields ?? []) {
          if (field.format === 'amount') {
            expect(
              field.role !== undefined && VALID_AMOUNT_ROLES.has(field.role),
              `${file} -> functions.${fnName} -> "${field.label}" must declare role: spend | output | info`,
            ).toBe(true);
          }
        }
      }
    });
  }
});

describe('registry/deployments', () => {
  const catalogs: Array<{ filename: string; catalog: DeploymentCatalog }> = [
    { filename: 'mainnet.json', catalog: MAINNET_DEPLOYMENTS },
    { filename: 'testnet.json', catalog: TESTNET_DEPLOYMENTS },
  ];

  for (const { filename, catalog } of catalogs) {
    it(`validates ${filename} ASCII content, descriptor refs, contract IDs, and wasm hashes`, () => {
      const raw = readFileSync(join(DEPLOYMENTS_DIR, filename), 'utf8');
      expect(PRINTABLE_ASCII_JSON_RE.test(raw)).toBe(true);
      expect(catalog.version).toBe(1);
      expect(catalog.deployments.length).toBeGreaterThan(0);

      const seenIds = new Set<string>();
      for (const entry of catalog.deployments) {
        expect(seenIds.has(entry.id), `Duplicate deployment id "${entry.id}" in ${filename}`).toBe(
          false,
        );
        seenIds.add(entry.id);

        if (entry.descriptor !== undefined) {
          expect(
            descriptorFiles.includes(entry.descriptor),
            `${filename} entry "${entry.id}" references missing descriptor "${entry.descriptor}"`,
          ).toBe(true);
        }

        if (entry.contractId !== undefined) {
          expect(
            entry.contractId,
            `${filename} entry "${entry.id}" contractId must be 56-char C... StrKey`,
          ).toMatch(CONTRACT_ID_RE);
          expect(
            StrKey.isValidContract(entry.contractId),
            `${filename} entry "${entry.id}" contractId failed StrKey checksum`,
          ).toBe(true);
        }

        if (entry.wasmHash && entry.descriptor) {
          expect(getDescriptorById(entry.descriptor)?.wasm_hashes).toContain(entry.wasmHash);
        }
        if (entry.wasmHash !== undefined) {
          expect(
            entry.wasmHash,
            `${filename} entry "${entry.id}" wasmHash must be 64-char lowercase hex`,
          ).toMatch(HEX64_RE);
        }
      }
    });
  }

  it('matches verified Mainnet SAC contract IDs for USDC and EURC', () => {
    const usdc = MAINNET_DEPLOYMENTS.deployments.find((d) => d.id === 'usdc-sac');
    const eurc = MAINNET_DEPLOYMENTS.deployments.find((d) => d.id === 'eurc-sac');

    expect(usdc?.contractId).toBe('CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75');
    expect(eurc?.contractId).toBe('CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV');

    expect(resolveVerifiedSacAsset(usdc!.contractId!, Networks.PUBLIC)?.symbol).toBe('USDC');
    expect(resolveVerifiedSacAsset(eurc!.contractId!, Networks.PUBLIC)?.symbol).toBe('EURC');
  });

  it('includes live Testnet pane-registry v2 deployment', () => {
    const v2 = TESTNET_DEPLOYMENTS.deployments.find((d) => d.id === 'pane-registry-v2');
    expect(v2?.contractId).toBe('CDDYVHJQZ7LVMYD32AY3UR7DPUBZNTWCZ6GLFUOLKPGGWGG5HUSLJKQS');
    expect(v2?.wasmHash).toBe('c6390101d64a01dab1ffff10ee8fe621ee7387700e24c6c6b346d8ab9c4d03ef');
    expect(v2?.descriptor).toBe('pane-registry-v2.json');
    expect(getDescriptorById(v2!.descriptor!)?.wasm_hashes).toEqual([v2!.wasmHash]);
  });
});

describe('registry/index.ts static exports', () => {
  it('exports every descriptor file in DESCRIPTORS and resolves via getDescriptorById', () => {
    const expectedIds = descriptorFiles.map((f) => f.replace(/\.json$/, '')).sort();
    expect(Object.keys(DESCRIPTORS).sort()).toEqual(expectedIds);

    for (const id of expectedIds) {
      const byId = getDescriptorById(id);
      const byFilename = getDescriptorById(`${id}.json`);
      expect(byId).toBeDefined();
      expect(byId).toBe(byFilename);
      expect(byId).toEqual(JSON.parse(readFileSync(join(DESCRIPTORS_DIR, id + '.json'), 'utf8')));
      expect(byId?.version).toBe(1);
    }

    expect(getDescriptorById('does-not-exist')).toBeUndefined();
    expect(getDescriptorById('toString')).toBeUndefined();
    expect(getDescriptorById('__proto__')).toBeUndefined();
  });
});
