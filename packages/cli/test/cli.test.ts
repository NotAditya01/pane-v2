import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sha256Utf8Hex,
  validateDescriptor,
  type Sep48Spec,
  type VerifyManifestOptions,
  type VerifyManifestResult,
  type VerifyManifestStatus,
} from '@pane/core';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli, type HashReport, type ValidateReport, type VerifyReport } from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const DIST_CLI_PATH = path.resolve(REPO_ROOT, 'packages/cli/dist/cli.js');
const PANE_REGISTRY_DESCRIPTOR = 'registry/descriptors/pane-registry.json';
const DESCRIPTOR_COUNT = 9;

const VALID_CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 0x11));
const VALID_REGISTRY_ID = StrKey.encodeContract(Buffer.alloc(32, 0x22));
const VALID_CURATOR_1 = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 0x33)).publicKey();
const VALID_CURATOR_2 = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 0x44)).publicKey();
const SAMPLE_WASM_HASH = '3a9c0106f473d3e28e9d64a18ab73141fcc3862d673b75ee7067ef8696d7ff3d';

function makeMockVerifyResult(
  status: VerifyManifestStatus,
  overrides: Partial<VerifyManifestResult> = {},
): VerifyManifestResult {
  return {
    status,
    manifestHash: 'a'.repeat(64),
    effectiveWasmHash: SAMPLE_WASM_HASH,
    upgradeability: 'immutable',
    validation: {
      valid: status !== 'mismatch',
      issues: [],
      functionValidity: { register: true, revoke: true },
    },
    warnings: [],
    latestLedger: 123456,
    minLedger: 123456,
    ...overrides,
  };
}

describe('pane-check CLI', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pane-check-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('rejects contradictory flags and impossible thresholds before I/O', async () => {
    const args = ['verify', '--contract', VALID_CONTRACT_ID, '--network', 'testnet', 'absent.json'];
    for (const flags of [['--function', ' '], ['--function= '], ['--version'], ['--quorum', '1'],
      ['--curator', VALID_CURATOR_1, '--curator', VALID_CURATOR_1, '--quorum', '2']]) {
      const result = await runCli([...args, ...flags], { cwd: tmpDir });
      expect(result.exitCode).toBe(2);
      expect(result.stderr).not.toContain('File or directory not found');
    }
  });

  it('does not redirect a filename with leading whitespace to a different descriptor', async () => {
    await writeFile(path.join(tmpDir, 'test.json'), 'other');
    await writeFile(path.join(tmpDir, ' test.json'), 'requested');
    const result = await runCli(['hash', '--', ' test.json'], { cwd: tmpDir });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(sha256Utf8Hex('requested'));
  });

  it('rejects malformed UTF-8 and hashes a BOM as original bytes', async () => {
    const file = path.join(tmpDir, 'a b.json');
    await writeFile(file, Buffer.from([0xff]));
    for (const command of ['hash', 'validate']) {
      expect((await runCli([command, '--', file])).exitCode).toBe(2);
    }
    await writeFile(file, '\uFEFF{}');
    expect((await runCli(['hash', '--', file])).stdout).toContain(sha256Utf8Hex('\uFEFF{}'));
  });

  describe('general arg parsing & help', () => {
    it('prints help and exits 0 for --help and command --help', async () => {
      const globalHelp = await runCli(['--help'], { cwd: REPO_ROOT });
      expect(globalHelp.exitCode).toBe(0);
      expect(globalHelp.stdout).toContain('pane-check');
      expect(globalHelp.stdout).toContain('validate');
      expect(globalHelp.stdout).toContain('verify');
      expect(globalHelp.stdout).toContain('init');
      expect(globalHelp.stdout).toContain('hash');

      const verifyHelp = await runCli(['verify', '--help'], { cwd: REPO_ROOT });
      expect(verifyHelp.exitCode).toBe(0);
      expect(verifyHelp.stdout).toContain('--contract');
      expect(verifyHelp.stdout).toContain('--curator');

      const initHelp = await runCli(['init', '--help'], { cwd: REPO_ROOT });
      expect(initHelp.stdout).toContain('--force');
      expect((await runCli(['validate', '--force'])).stderr).toContain('UNSUPPORTED_FLAG');
    });

    it('prints version and exits 0 for --version', async () => {
      const res = await runCli(['--version'], { cwd: REPO_ROOT });
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe('0.1.0');
    });

    it('exits 2 on missing command, unknown command, or invalid flag', async () => {
      expect((await runCli([], { cwd: REPO_ROOT })).exitCode).toBe(2);
      expect((await runCli(['bogus'], { cwd: REPO_ROOT })).exitCode).toBe(2);
      expect((await runCli(['validate', '--unknown-flag', PANE_REGISTRY_DESCRIPTOR], { cwd: REPO_ROOT })).exitCode).toBe(2);
      expect((await runCli(['hash', '--quorum', '2', PANE_REGISTRY_DESCRIPTOR], { cwd: REPO_ROOT })).exitCode).toBe(2);
    });
  });

  describe('hash command', () => {
    it('computes exact SHA-256 hex digest and exits 0', async () => {
      const raw = await readFile(path.join(REPO_ROOT, PANE_REGISTRY_DESCRIPTOR), 'utf8');
      const expected = sha256Utf8Hex(raw).toLowerCase();

      const res = await runCli(['hash', PANE_REGISTRY_DESCRIPTOR], { cwd: REPO_ROOT });
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.stdout.trim()).toBe(`${expected}  ${PANE_REGISTRY_DESCRIPTOR}`);
    });

    it('outputs structured JSON with --json and exact digest', async () => {
      const raw = await readFile(path.join(REPO_ROOT, PANE_REGISTRY_DESCRIPTOR), 'utf8');
      const expected = sha256Utf8Hex(raw).toLowerCase();

      const res = await runCli(['hash', PANE_REGISTRY_DESCRIPTOR, '--json'], { cwd: REPO_ROOT });
      expect(res.exitCode).toBe(0);
      const report = JSON.parse(res.stdout) as HashReport;
      expect(report.command).toBe('hash');
      expect(report.ok).toBe(true);
      expect(report.count).toBe(1);
      expect(report.files[0]?.sha256).toBe(expected);
      expect(report.files[0]?.path).toBe(PANE_REGISTRY_DESCRIPTOR);
    });

    it('supports globs across multiple files', async () => {
      const res = await runCli(['hash', 'registry/descriptors/*.json', '--json'], {
        cwd: REPO_ROOT,
      });
      expect(res.exitCode).toBe(0);
      const report = JSON.parse(res.stdout) as HashReport;
      expect(report.count).toBe(DESCRIPTOR_COUNT);
      for (const file of report.files) {
        expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
      }
    });

    it('exits 2 when file is missing or no path is given', async () => {
      const missing = await runCli(['hash', 'registry/descriptors/does-not-exist.json'], {
        cwd: REPO_ROOT,
      });
      expect(missing.exitCode).toBe(2);

      const noPath = await runCli(['hash'], { cwd: REPO_ROOT });
      expect(noPath.exitCode).toBe(2);
    });
  });

  describe('validate command', () => {
    it('passes valid descriptor and exits 0', async () => {
      const res = await runCli(['validate', PANE_REGISTRY_DESCRIPTOR], { cwd: REPO_ROOT });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('PASS');
      expect(res.stdout).toContain(PANE_REGISTRY_DESCRIPTOR);
    });

    it('validates globs and directories with --json and --strict', async () => {
      const globRes = await runCli(
        ['validate', 'registry/descriptors/*.json', '--json', '--strict'],
        { cwd: REPO_ROOT },
      );
      expect(globRes.exitCode).toBe(0);
      const report = JSON.parse(globRes.stdout) as ValidateReport;
      expect(report.command).toBe('validate');
      expect(report.ok).toBe(true);
      expect(report.strict).toBe(true);
      expect(report.summary.total).toBe(DESCRIPTOR_COUNT);
      expect(report.summary.passed).toBe(DESCRIPTOR_COUNT);
      expect(report.summary.failed).toBe(0);
      expect(report.summary.warnings).toBe(0);

      const dirRes = await runCli(['validate', 'registry/descriptors', '--json'], {
        cwd: REPO_ROOT,
      });
      expect(dirRes.exitCode).toBe(0);
      const dirReport = JSON.parse(dirRes.stdout) as ValidateReport;
      expect(dirReport.summary.total).toBe(DESCRIPTOR_COUNT);
    });

    it('exits 1 on invalid JSON syntax and emits clean --json report', async () => {
      const badJsonPath = path.join(tmpDir, 'broken.json');
      await writeFile(badJsonPath, '{ "version": 1, broken }', 'utf8');

      const res = await runCli(['validate', badJsonPath, '--json'], { cwd: tmpDir });
      expect(res.exitCode).toBe(1);
      const report = JSON.parse(res.stdout) as ValidateReport;
      expect(report.ok).toBe(false);
      expect(report.summary.failed).toBe(1);
      expect(report.files[0]?.valid).toBe(false);
      expect(report.files[0]?.issues.length).toBeGreaterThan(0);
    });

    it('exits 1 on schema validation errors', async () => {
      const badSchemaPath = path.join(tmpDir, 'bad-schema.json');
      await writeFile(
        badSchemaPath,
        JSON.stringify({
          version: 1,
          wasm_hashes: ['not-a-valid-hash'],
          functions: {},
        }),
        'utf8',
      );

      const res = await runCli(['validate', badSchemaPath, '--json'], { cwd: tmpDir });
      expect(res.exitCode).toBe(1);
      const report = JSON.parse(res.stdout) as ValidateReport;
      expect(report.ok).toBe(false);
      expect(report.files[0]?.issues.some((i) => i.layer === 2)).toBe(true);
    });

    it('exits 2 on missing file and outputs structured JSON error with --json', async () => {
      const missingRes = await runCli(['validate', 'nope/missing.json', '--json'], {
        cwd: tmpDir,
      });
      expect(missingRes.exitCode).toBe(2);
      const payload = JSON.parse(missingRes.stdout) as {
        command: string;
        ok: boolean;
        error: { code: string; message: string };
      };
      expect(payload.command).toBe('validate');
      expect(payload.ok).toBe(false);
      expect(payload.error.code).toBe('FILE_NOT_FOUND');
    });

    it('passes with warnings in default mode (exit 0) and fails under --strict (exit 1)', async () => {
      const warnPath = path.join(tmpDir, 'warn-descriptor.json');
      await writeFile(
        warnPath,
        JSON.stringify(
          {
            version: 1,
            wasm_hashes: [SAMPLE_WASM_HASH, SAMPLE_WASM_HASH],
            functions: {},
            custom_meta: { note: 'missing x_ prefix' },
          },
          null,
          2,
        ),
        'utf8',
      );

      const normalRes = await runCli(['validate', warnPath, '--json'], { cwd: tmpDir });
      expect(normalRes.exitCode).toBe(0);
      const normalReport = JSON.parse(normalRes.stdout) as ValidateReport;
      expect(normalReport.ok).toBe(true);
      expect(normalReport.summary.warnings).toBe(3);

      const strictRes = await runCli(['validate', warnPath, '--strict', '--json'], {
        cwd: tmpDir,
      });
      expect(strictRes.exitCode).toBe(1);
      const strictReport = JSON.parse(strictRes.stdout) as ValidateReport;
      expect(strictReport.ok).toBe(false);
      expect(strictReport.strict).toBe(true);
      expect(strictReport.summary.failed).toBe(1);
      expect(strictReport.summary.warnings).toBe(3);
    });
  });

  describe('verify command', () => {
    it('exits 2 with structured JSON when --contract is missing', async () => {
      const res = await runCli(
        ['verify', '--network', 'testnet', PANE_REGISTRY_DESCRIPTOR, '--json'],
        { cwd: REPO_ROOT },
      );
      expect(res.exitCode).toBe(2);
      const payload = JSON.parse(res.stdout) as {
        command: string;
        ok: boolean;
        error: { code: string; message: string };
      };
      expect(payload.command).toBe('verify');
      expect(payload.ok).toBe(false);
      expect(payload.error.code).toBe('MISSING_CONTRACT');
    });

    it('exits 2 on invalid contract, invalid network, invalid curator, or invalid quorum', async () => {
      const badContract = await runCli(
        ['verify', '--contract', 'NOT_A_CONTRACT', '--network', 'testnet', PANE_REGISTRY_DESCRIPTOR],
        { cwd: REPO_ROOT },
      );
      expect(badContract.exitCode).toBe(2);

      const badNetwork = await runCli(
        ['verify', '--contract', VALID_CONTRACT_ID, '--network', 'marsnet', PANE_REGISTRY_DESCRIPTOR],
        { cwd: REPO_ROOT },
      );
      expect(badNetwork.exitCode).toBe(2);

      const badCurator = await runCli(
        [
          'verify',
          '--contract',
          VALID_CONTRACT_ID,
          '--network',
          'testnet',
          '--curator',
          'INVALID_KEY',
          PANE_REGISTRY_DESCRIPTOR,
        ],
        { cwd: REPO_ROOT },
      );
      expect(badCurator.exitCode).toBe(2);

      const badQuorum = await runCli(
        [
          'verify',
          '--contract',
          VALID_CONTRACT_ID,
          '--network',
          'testnet',
          '--curator',
          VALID_CURATOR_1,
          '--quorum',
          '2',
          PANE_REGISTRY_DESCRIPTOR,
        ],
        { cwd: REPO_ROOT },
      );
      expect(badQuorum.exitCode).toBe(2);
    });

    it('isolates injected registry settings by network', async () => {
      const mockVerify = vi.fn(async (_opts: VerifyManifestOptions) => makeMockVerifyResult('unverified'));
      for (const network of ['testnet', 'standalone', 'futurenet']) {
        await runCli(['verify', '--contract', VALID_CONTRACT_ID, '--network', network,
          '--curator', VALID_CURATOR_1, PANE_REGISTRY_DESCRIPTOR], {
          cwd: REPO_ROOT, env: { PANE_REGISTRY_CONTRACT_ID: VALID_REGISTRY_ID }, deps: { verifyManifest: mockVerify },
        });
        expect(mockVerify.mock.lastCall?.[0].registryContractId)
          .toBe(network === 'testnet' ? VALID_REGISTRY_ID : undefined);
      }
    });

    it('exits 0 on verified status and forwards flags to verifyManifest', async () => {
      const mockVerify = vi.fn(async (_opts: VerifyManifestOptions) =>
        makeMockVerifyResult('verified', {
          quorumReport: {
            status: 'verified',
            threshold: 2,
            totalCurators: 2,
            verifiedCount: 2,
            expectedSha256: 'a'.repeat(64),
            votes: [],
            latestLedger: 123456,
          },
        }),
      );

      const res = await runCli(
        [
          'verify',
          '--contract',
          VALID_CONTRACT_ID,
          '--network',
          'mainnet',
          '--rpc-url',
          'https://rpc.example.com',
          '--curator',
          VALID_CURATOR_1,
          '--curator',
          VALID_CURATOR_2,
          '--quorum',
          '2',
          '--registry',
          VALID_REGISTRY_ID,
          PANE_REGISTRY_DESCRIPTOR,
          '--json',
        ],
        {
          cwd: REPO_ROOT,
          deps: { verifyManifest: mockVerify },
        },
      );

      expect(res.exitCode).toBe(0);
      expect(mockVerify).toHaveBeenCalledTimes(1);
      const callArgs = mockVerify.mock.calls[0]![0];
      expect(callArgs.contractId).toBe(VALID_CONTRACT_ID);
      expect(callArgs.networkPassphrase).toBe(Networks.PUBLIC);
      expect(callArgs.rpcUrl).toBe('https://rpc.example.com');
      expect(callArgs.curators).toEqual([VALID_CURATOR_1, VALID_CURATOR_2]);
      expect(callArgs.quorum).toBe(2);
      expect(callArgs.registryContractId).toBe(VALID_REGISTRY_ID);

      const report = JSON.parse(res.stdout) as VerifyReport;
      expect(report.command).toBe('verify');
      expect(report.ok).toBe(true);
      expect(report.status).toBe('verified');
      expect(report.network).toBe('mainnet');
    });

    it.each<VerifyManifestStatus>(['unverified', 'stale', 'mismatch', 'revoked'])(
      'exits 1 when verifyManifest returns status "%s"',
      async (status) => {
        const mockVerify = vi.fn(async () => makeMockVerifyResult(status));

        const res = await runCli(
          [
            'verify',
            '--contract',
            VALID_CONTRACT_ID,
            '--network',
            'testnet',
            PANE_REGISTRY_DESCRIPTOR,
          ],
          {
            cwd: REPO_ROOT,
            deps: { verifyManifest: mockVerify },
          },
        );

        expect(res.exitCode).toBe(1);
        expect(res.stdout).toContain(status.toUpperCase());
      },
    );

    it('exits 1 under --strict when verified result carries warnings', async () => {
      const mockVerify = vi.fn(async () =>
        makeMockVerifyResult('verified', {
          warnings: [
            {
              code: 'CAP85_FLEET_UPGRADEABLE',
              severity: 'INFO',
              message: 'Contract uses CAP-85 ExternalRef beacon.',
            },
          ],
        }),
      );

      const nonStrict = await runCli(
        ['verify', '--contract', VALID_CONTRACT_ID, '--network', 'testnet', PANE_REGISTRY_DESCRIPTOR],
        { cwd: REPO_ROOT, deps: { verifyManifest: mockVerify } },
      );
      expect(nonStrict.exitCode).toBe(0);

      const strict = await runCli(
        [
          'verify',
          '--contract',
          VALID_CONTRACT_ID,
          '--network',
          'testnet',
          '--strict',
          PANE_REGISTRY_DESCRIPTOR,
        ],
        { cwd: REPO_ROOT, deps: { verifyManifest: mockVerify } },
      );
      expect(strict.exitCode).toBe(1);
    });

    it('exits 2 with structured JSON when verifyManifest throws a network error', async () => {
      const mockVerify = vi.fn(async () => {
        throw new Error('Soroban RPC HTTP 503: Service Unavailable');
      });

      const res = await runCli(
        [
          'verify',
          '--contract',
          VALID_CONTRACT_ID,
          '--network',
          'testnet',
          PANE_REGISTRY_DESCRIPTOR,
          '--json',
        ],
        {
          cwd: REPO_ROOT,
          deps: { verifyManifest: mockVerify },
        },
      );

      expect(res.exitCode).toBe(2);
      const payload = JSON.parse(res.stdout) as {
        command: string;
        ok: boolean;
        error: { code: string; message: string };
      };
      expect(payload.command).toBe('verify');
      expect(payload.ok).toBe(false);
      expect(payload.error.code).toBe('VERIFY_RUNTIME_ERROR');
      expect(payload.error.message).toContain('HTTP 503');
    });
  });

  describe('init command', () => {
    it('exits 2 when --contract is missing or --network is invalid', async () => {
      const noContract = await runCli(['init', '--network', 'testnet'], { cwd: REPO_ROOT });
      expect(noContract.exitCode).toBe(2);

      const badNetwork = await runCli(
        ['init', '--contract', VALID_CONTRACT_ID, '--network', 'devnet'],
        { cwd: REPO_ROOT },
      );
      expect(badNetwork.exitCode).toBe(2);
    });

    function mockInit() {
      const mockSpec: Sep48Spec = {
        functions: [
          {
            name: 'swap_tokens',
            inputs: [
              { name: 'user', type: { kind: 'address' } },
              { name: 'amount_in', type: { kind: 'i128' } },
              { name: 'deadline', type: { kind: 'timepoint' } },
              { name: 'lock_period', type: { kind: 'duration' } },
              { name: 'strict_slippage', type: { kind: 'bool' } },
            ],
          },
        ],
      };

      const deps = {
        resolveContractExecutable: vi.fn(async () => ({
          contractId: VALID_CONTRACT_ID,
          kind: 'wasm' as const,
          effectiveWasmHash: SAMPLE_WASM_HASH,
          upgradeability: 'immutable' as const,
          stale: false,
          warnings: [],
          latestLedger: 9001,
          minLedger: 9001,
        })),
        fetchContractCode: vi.fn(async () => ({
          wasmBytes: new Uint8Array([0x00, 0x61, 0x73, 0x6d]),
          fromCache: false,
          latestLedger: 9001,
          minLedger: 9001,
        })),
        inspectWasm: vi.fn(() => ({
          ok: true,
          wasmHash: SAMPLE_WASM_HASH,
          hashVerified: true,
          exports: [],
          specFunctions: mockSpec.functions,
          sep48Spec: mockSpec,
          issues: [],
        })),
      };

      return { mockSpec, deps };
    }

    const initArgs = ['init', '--contract', VALID_CONTRACT_ID, '--network', 'testnet'];

    it.each(['WASM_HASH_MISMATCH', 'SPEC_MALFORMED'] as const)(
      'rejects %s even with a partial spec and --force',
      async (code) => {
        const { deps } = mockInit();
        const out = path.join(tmpDir, 'starter.json');
        await writeFile(out, 'original');
        const result = await runCli([...initArgs, '--out', out, '--force', '--json'], {
          cwd: tmpDir,
          deps: {
            ...deps,
            inspectWasm: () => ({
              ...deps.inspectWasm(),
              ok: false,
              hashVerified: code !== 'WASM_HASH_MISMATCH',
              issues: [{ code, message: 'Invalid Wasm' }],
            }),
          },
        });
        expect(result.exitCode).toBe(2);
        expect(JSON.parse(result.stdout).error).toMatchObject({
          code: 'WASM_INSPECTION_FAILED',
          message: expect.stringContaining(code),
        });
        expect(await readFile(out, 'utf8')).toBe('original');
      },
    );

    it('preserves an existing output file unless --force is supplied', async () => {
      const { deps, mockSpec } = mockInit();
      const args = [...initArgs, '--out', 'starter.json'];
      const out = path.join(tmpDir, 'starter.json');
      await writeFile(out, 'original');
      const refused = await runCli(args, { cwd: tmpDir, deps });
      expect(refused.exitCode).toBe(2);
      expect(refused.stderr).toContain('OUTPUT_EXISTS');
      expect(refused.stderr).toContain('--force');
      expect(await readFile(out, 'utf8')).toBe('original');

      const forced = await runCli([...args, '--force'], { cwd: tmpDir, deps });
      expect(forced.exitCode).toBe(0);
      expect(validateDescriptor(await readFile(out, 'utf8'), mockSpec).valid).toBe(true);
    });

    it('generates a starter descriptor passing validateDescriptor() to stdout and --out', async () => {
      const { mockSpec, deps } = mockInit();
      // Stdout mode
      const stdoutRes = await runCli(
        initArgs,
        { cwd: tmpDir, deps },
      );
      expect(stdoutRes.exitCode).toBe(0);
      const validation = validateDescriptor(stdoutRes.stdout, mockSpec);
      expect(validation.valid).toBe(true);
      expect(validation.issues).toEqual([]);
      expect(validation.document?.wasm_hashes).toEqual([SAMPLE_WASM_HASH]);
      expect(validation.document?.functions.swap_tokens?.auth).toEqual(['user']);
      expect(validation.document?.functions.swap_tokens?.fields).toHaveLength(5);

      // --out mode + --json summary
      const outPath = path.join(tmpDir, 'nested', 'starter.json');
      const fileRes = await runCli(
        [...initArgs, '--out', outPath, '--json'],
        { cwd: tmpDir, deps },
      );
      expect(fileRes.exitCode).toBe(0);
      const summary = JSON.parse(fileRes.stdout) as {
        command: string;
        ok: boolean;
        out: string;
        functionCount: number;
      };
      expect(summary.command).toBe('init');
      expect(summary.ok).toBe(true);
      expect(summary.functionCount).toBe(1);

      const written = await readFile(outPath, 'utf8');
      expect(validateDescriptor(written, mockSpec).valid).toBe(true);
    });

    it('exits 2 when contract is a Stellar Asset Contract (SAC)', async () => {
      const deps = {
        resolveContractExecutable: vi.fn(async () => ({
          contractId: VALID_CONTRACT_ID,
          kind: 'stellar_asset' as const,
          upgradeability: 'stellar_asset' as const,
          stale: false,
          warnings: [],
        })),
      };

      const res = await runCli(
        ['init', '--contract', VALID_CONTRACT_ID, '--network', 'mainnet', '--json'],
        { cwd: tmpDir, deps },
      );
      expect(res.exitCode).toBe(2);
      const payload = JSON.parse(res.stdout) as { ok: boolean; error: { code: string } };
      expect(payload.ok).toBe(false);
      expect(payload.error.code).toBe('SAC_NOT_SUPPORTED');
    });
  });

  describe('compiled binary smoke tests (dist/cli.js)', () => {
    it('has node shebang on line 1 of dist/cli.js', async () => {
      const content = await readFile(DIST_CLI_PATH, 'utf8');
      expect(content.startsWith('#!/usr/bin/env node')).toBe(true);
    });

    it('executes dist/cli.js --help with exit code 0', () => {
      const stdout = execFileSync(process.execPath, [DIST_CLI_PATH, '--help'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      expect(stdout).toContain('pane-check');
      expect(stdout).toContain('validate');
    });

    it('executes dist/cli.js hash on pane-registry.json with exact SHA-256 and exit 0', async () => {
      const raw = await readFile(path.join(REPO_ROOT, PANE_REGISTRY_DESCRIPTOR), 'utf8');
      const expected = sha256Utf8Hex(raw).toLowerCase();

      const stdout = execFileSync(
        process.execPath,
        [DIST_CLI_PATH, 'hash', PANE_REGISTRY_DESCRIPTOR],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        },
      );
      expect(stdout.trim()).toBe(`${expected}  ${PANE_REGISTRY_DESCRIPTOR}`);
    });

    it('executes dist/cli.js validate --json on glob with exit code 0', () => {
      const stdout = execFileSync(
        process.execPath,
        [DIST_CLI_PATH, 'validate', 'registry/descriptors/*.json', '--json', '--strict'],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        },
      );
      const report = JSON.parse(stdout) as ValidateReport;
      expect(report.ok).toBe(true);
      expect(report.summary.total).toBe(DESCRIPTOR_COUNT);
    });

    it('returns exit code 2 for missing file and missing --contract', () => {
      let exitStatus = 0;
      try {
        execFileSync(process.execPath, [DIST_CLI_PATH, 'validate', 'missing-file.json'], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: 'pipe',
        });
      } catch (err) {
        exitStatus = (err as { status?: number }).status ?? 0;
      }
      expect(exitStatus).toBe(2);

      let verifyStatus = 0;
      let verifyStdout = '';
      try {
        execFileSync(
          process.execPath,
          [DIST_CLI_PATH, 'verify', '--network', 'testnet', PANE_REGISTRY_DESCRIPTOR, '--json'],
          {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            stdio: 'pipe',
          },
        );
      } catch (err) {
        const e = err as { status?: number; stdout?: string };
        verifyStatus = e.status ?? 0;
        verifyStdout = e.stdout ?? '';
      }
      expect(verifyStatus).toBe(2);
      const parsed = JSON.parse(verifyStdout) as { ok: boolean; error: { code: string } };
      expect(parsed.ok).toBe(false);
      expect(parsed.error.code).toBe('MISSING_CONTRACT');
    });
  });
});
