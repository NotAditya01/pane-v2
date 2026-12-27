import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import {
  Account,
  Address,
  Asset,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import { PaneCard } from '@pane/react';
import { decodeXdr, type PanePreview } from '@pane/core';
import { POST as previewPost } from '../app/api/preview/route';
import { POST as describePost } from '../app/api/describe/route';
import { validate } from '../app/studio/validate';
import { demos, localHash } from './demos';
import { parsePanePreview, stringifyPanePreview } from './preview-wire';
import {
  DEFAULT_TESTNET_PANE_REGISTRY_ID,
  DEFAULT_TESTNET_TRUSTED_CURATOR,
  getTrustedCurators,
} from './contracts';
import {
  formatReflectorUsdDisplay,
  getContractPlainSummary,
  resolvePaneTestnetRegistryId,
  stellarExpertContractUrl,
} from './display';
import { registry } from './registry-fs';
import { landingSample } from './demos';

describe('M4 preview wire codec & /api/preview', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { results: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('losslessly round-trips positive, negative, zero, and huge bigint values for PaneCard', () => {
    const raw = decodeXdr(demos[0]!);
    const sample: PanePreview = {
      status: 'verified',
      intent: {
        headline: 'Swap tokens',
        mode: 'described',
        contractId: raw.operations[0]!.contractId,
        functionName: 'swap',
        fields: [{ label: 'Amount', value: '100 USDC' }],
        balanceDeltas: ['-100 USDC', '+99.5 XLM'],
        warnings: [],
      },
      stateChanges: [
        {
          account: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1)),
          asset: 'USDC',
          before: 1_000_000_000n,
          after: 0n,
          delta: -1_000_000_000n,
          formattedDelta: '-100 USDC',
          source: 'sac_balance',
          muxedRecipient: {
            kind: 'muxed_contract',
            muxedId: 9007199254740993n,
            muxedIdType: 'u64',
            rawMuxedId: '9007199254740993',
            amount: (1n << 127n) - 1n,
          },
        },
        {
          account: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2)),
          asset: 'XLM',
          before: 0n,
          after: 995_000_000n,
          delta: 995_000_000n,
          source: 'account',
        },
      ],
      authTree: [],
      warnings: [],
      latestLedger: 123456,
      checkedAt: '2026-12-25T00:00:00.000Z',
      raw,
    };

    const wire = stringifyPanePreview(sample);
    const revived = parsePanePreview<PanePreview>(wire);

    expect(typeof revived.stateChanges[0]!.delta).toBe('bigint');
    expect(revived.stateChanges[0]!.delta).toBe(-1_000_000_000n);
    expect(revived.stateChanges[0]!.after).toBe(0n);
    expect(revived.stateChanges[0]!.muxedRecipient?.muxedId).toBe(9007199254740993n);
    expect(revived.stateChanges[0]!.muxedRecipient?.amount).toBe((1n << 127n) - 1n);
    expect(revived.stateChanges[1]!.delta).toBe(995_000_000n);

    // PaneCard compares sc.delta < 0n — ensure revived preview renders cleanly
    const html = renderToStaticMarkup(createElement(PaneCard, { preview: revived }));
    expect(html).toContain('Swap tokens');
    expect(html).toContain('-100 USDC');
    expect(html).toContain('+995000000 XLM');
  });

  it('validates /api/preview inputs and serves deterministic offline demo previews', async () => {
    for (const badBody of [
      { txXdr: 'not-valid-base64!!!' },
      { txXdr: demos[0], network: 'futurenet' },
      { txXdr: demos[0], skipSimulation: 'yes' },
      { txXdr: demos[0], skipWasmInspect: 1 },
      { txXdr: demos[0], demoRevoked: 'true' },
      { txXdr: demos[0], descriptorJson: '{}' },
      { txXdr: 'A'.repeat(200_001) },
    ]) {
      const resp = await previewPost(
        new Request('http://localhost/api/preview', {
          method: 'POST',
          body: JSON.stringify(badBody),
        }),
      );
      expect(resp.status).toBe(400);
    }

    // Demo 0: verified
    const r0 = await previewPost(
      new Request('http://localhost/api/preview', {
        method: 'POST',
        body: JSON.stringify({ txXdr: demos[0], network: 'testnet' }),
      }),
    );
    expect(r0.status).toBe(200);
    const d0 = parsePanePreview<{ preview: PanePreview; simulatedFixture: boolean }>(await r0.text());
    expect(d0.simulatedFixture).toBe(true);
    expect(d0.preview.status).toBe('verified');
    expect(renderToStaticMarkup(createElement(PaneCard, { preview: d0.preview }))).toContain('Verified');

    // Demo 1: built-in SAC with INFINITE_ALLOWANCE + DISTANT_EXPIRY warnings
    const r1 = await previewPost(
      new Request('http://localhost/api/preview', {
        method: 'POST',
        body: JSON.stringify({ txXdr: demos[1], network: 'testnet' }),
      }),
    );
    const d1 = parsePanePreview<{ preview: PanePreview }>(await r1.text());
    expect(d1.preview.status).toBe('verified');
    expect(d1.preview.warnings.map((w) => w.code)).toContain('INFINITE_ALLOWANCE');
    expect(d1.preview.warnings.map((w) => w.code)).toContain('DISTANT_EXPIRY');

    // Demo 2: intent_mismatch
    const r2 = await previewPost(
      new Request('http://localhost/api/preview', {
        method: 'POST',
        body: JSON.stringify({ txXdr: demos[2], network: 'testnet' }),
      }),
    );
    const d2 = parsePanePreview<{ preview: PanePreview }>(await r2.text());
    expect(d2.preview.status).toBe('intent_mismatch');
    expect(renderToStaticMarkup(createElement(PaneCard, { preview: d2.preview }))).toContain('Intent Mismatch');

    // Demo 3: revoked toggle
    const r3 = await previewPost(
      new Request('http://localhost/api/preview', {
        method: 'POST',
        body: JSON.stringify({ txXdr: demos[3], network: 'testnet', demoRevoked: true }),
      }),
    );
    const d3 = parsePanePreview<{ preview: PanePreview }>(await r3.text());
    expect(d3.preview.status).toBe('revoked');
    expect(renderToStaticMarkup(createElement(PaneCard, { preview: d3.preview }))).toContain('Revoked');

    // Zero network calls for built-in demo fixtures
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe('B-053: getTrustedCurators fail-closed & mainnet isolation', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('fails closed when configured curator env has zero valid StrKeys and never leaks testnet curators to mainnet', () => {
    delete process.env.PANE_TRUSTED_CURATORS;
    delete process.env.PANE_TESTNET_TRUSTED_CURATORS;
    delete process.env.PANE_MAINNET_TRUSTED_CURATORS;

    expect(getTrustedCurators('testnet')).toEqual([DEFAULT_TESTNET_TRUSTED_CURATOR]);
    expect(getTrustedCurators('mainnet')).toEqual([]);

    // Non-empty invalid value on testnet MUST fail closed (return []), not fall back to default
    process.env.PANE_TRUSTED_CURATORS = 'not-a-strkey,also-invalid';
    expect(getTrustedCurators('testnet')).toEqual([]);
    expect(getTrustedCurators('mainnet')).toEqual([]);

    // Valid testnet curator MUST NOT leak into mainnet
    const validKey = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));
    process.env.PANE_TRUSTED_CURATORS = validKey;
    expect(getTrustedCurators('testnet')).toEqual([validKey]);
    expect(getTrustedCurators('mainnet')).toEqual([]);

    // Network-scoped mainnet curator works independently and fails closed when invalid
    process.env.PANE_MAINNET_TRUSTED_CURATORS = 'bad-mainnet-key';
    expect(getTrustedCurators('mainnet')).toEqual([]);
    process.env.PANE_MAINNET_TRUSTED_CURATORS = `${validKey},bad`;
    process.env.PANE_TESTNET_TRUSTED_CURATORS = `bad,${validKey}`;
    expect(getTrustedCurators('mainnet')).toEqual([]);
    expect(getTrustedCurators('testnet')).toEqual([]);
    process.env.PANE_MAINNET_TRUSTED_CURATORS = validKey;
    expect(getTrustedCurators('mainnet')).toEqual([validKey]);
  });
});

describe('B-036: validate() Server Action runtime input guards', () => {
  it('rejects non-string, oversized, and malformed remote inputs safely without throwing', async () => {
    const nonString = await validate(null as unknown as string);
    expect(nonString.issues[0]?.code).toBe('INVALID_INPUT');
    expect(nonString.hash).toBe('');
    expect(nonString.source).toBeNull();

    const oversized = await validate(' '.repeat(200_001));
    expect(oversized.issues[0]?.code).toBe('INVALID_INPUT');

    const badRemoteHash = await validate('{}', {
      wasmHash: 'not-64-hex',
      spec: { functions: [] },
    });
    expect(badRemoteHash.issues[0]?.code).toBe('INVALID_REMOTE_SPEC');
    expect(badRemoteHash.source).toBeNull();

    const badRemoteSpec = await validate('{}', {
      wasmHash: localHash,
      spec: { functions: 'nope' } as unknown as { functions: [] },
    });
    expect(badRemoteSpec.issues[0]?.code).toBe('INVALID_REMOTE_SPEC');
    const nested = await validate('{}', { wasmHash: 'ab'.repeat(32),
      spec: { functions: [{ name: 'f', inputs: [{ name: 'x', type: { kind: 'vec' } as never }] }] } });
    expect(nested.issues[0]?.code).toBe('INVALID_REMOTE_SPEC');
  });
});

describe('B-054: registry() survives malformed descriptor files', () => {
  it('returns safe invalid entries instead of crashing on malformed JSON or missing wasm_hashes', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pane-registry-test-'));
    try {
      writeFileSync(join(tempDir, 'broken.json'), '{not valid json', 'utf8');
      writeFileSync(join(tempDir, 'no-hashes.json'), JSON.stringify({ version: 1, functions: {} }), 'utf8');

      const entries = registry(tempDir);
      expect(entries).toHaveLength(2);
      for (const entry of entries) {
        expect(entry.layer1).toBe(false);
        expect(entry.layer2).toBe(false);
        expect(entry.wasmHash).toBe('');
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('B-034: /api/describe wires currentLedger for non-demo live transactions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches getLatestLedger for non-demo SAC approve and raises DISTANT_EXPIRY', async () => {
    const user = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));
    const spender = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 8));
    const sacId = new Asset(
      'USDC',
      'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    ).contractId(Networks.TESTNET);

    const op = Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeInvokeContract(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(sacId).toScAddress(),
          functionName: 'approve',
          args: [
            Address.fromString(user).toScVal(),
            Address.fromString(spender).toScVal(),
            nativeToScVal(1_000_000n, { type: 'i128' }),
            xdr.ScVal.scvU32(2_000_000),
          ],
        }),
      ),
      auth: [],
    });
    const liveTxXdr = new TransactionBuilder(new Account(user, '42'), {
      fee: '1000',
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(op)
      .setTimeout(0)
      .build()
      .toXDR();

    const seenMethods: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const parsed =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as { method?: string })
          : undefined;
      if (parsed?.method) seenMethods.push(parsed.method);
      if (parsed?.method === 'getLatestLedger') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { sequence: 1_000_000 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { results: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const resp = await describePost(
      new Request('http://localhost/api/describe', {
        method: 'POST',
        body: JSON.stringify({ txXdr: liveTxXdr, network: 'testnet' }),
      }),
    );
    expect(resp.status).toBe(200);
    const data = await resp.json();
    expect(seenMethods).toContain('getLatestLedger');
    expect(data.riskFlags.map((f: { code: string }) => f.code)).toContain('DISTANT_EXPIRY');
  });
});

describe('B-068, B-077, B-010, and 8-descriptor catalog summaries', () => {
  it('validates NEXT_PUBLIC_PANE_REGISTRY_CONTRACT_ID with StrKey and avoids invalid URLs', () => {
    expect(resolvePaneTestnetRegistryId(undefined)).toBe(DEFAULT_TESTNET_PANE_REGISTRY_ID);
    expect(resolvePaneTestnetRegistryId('')).toBe(DEFAULT_TESTNET_PANE_REGISTRY_ID);
    expect(resolvePaneTestnetRegistryId('CINVALID')).toBeUndefined();
    expect(stellarExpertContractUrl('CINVALID', 'testnet')).toBe(
      'https://stellar.expert/explorer/testnet',
    );
    expect(stellarExpertContractUrl(DEFAULT_TESTNET_PANE_REGISTRY_ID, 'testnet')).toBe(
      `https://stellar.expert/explorer/testnet/contract/${DEFAULT_TESTNET_PANE_REGISTRY_ID}`,
    );
  });

  it('does not fabricate > $10^15 on small estimates and preserves minus sign on huge negative estimates', () => {
    const smallInf = formatReflectorUsdDisplay('12.50', { isInfiniteAllowance: true });
    expect(smallInf.isUnlimited).toBe(true);
    expect(smallInf.headline).toBe('Unlimited ($12.50 · Reflector estimate)');
    expect(smallInf.headline).not.toContain('10¹⁵');
    expect(smallInf.magnitudeLabel).toBeUndefined();

    const negHuge = formatReflectorUsdDisplay('-17011860407795035084058214733738.74');
    expect(negHuge.isUnlimited).toBe(false);
    expect(negHuge.headline).not.toContain('Unlimited');
    expect(negHuge.magnitudeLabel).toBe('≤ -$10³⁰');
    expect(negHuge.exactFormatted.startsWith('-$')).toBe(true);
  });

  it('provides plain-English summaries for bundled registry descriptors', () => {
    for (const file of [
      'pane-registry.json',
      'pane-registry-v2.json',
      'trustless-work-escrow.json',
      'aquarius-amm-front.json',
      'aquarius-amm-router.json',
      'blend-pool.json',
      'defindex-vault.json',
      'reflector-oracle.json',
      'soroswap-router.json',
    ]) {
      const summary = getContractPlainSummary(file);
      expect(summary).not.toBe(
        'Defines plain-English transaction descriptions matched to this contract code.',
      );
    }
  });

  it('uses a valid decodable Stellar TransactionEnvelope XDR in LandingPage (B-010)', () => {
    const sample = landingSample();
    expect(sample.xdr).toBe(demos[0]);
    const decoded = decodeXdr(sample.xdr);
    expect(sample.contractId).toBe(decoded.operations[0]!.contractId);
    expect(sample.wasmHash).toBe(localHash);
    expect(sample.descriptorHash).toBe(registry().find(e => e.file === 'pane-registry.json')!.descriptor_sha256);
    expect(sample.fee).toBe('1000');
    expect(decoded.kind).toBe('TX_V1');
    expect(decoded.operations).toHaveLength(1);
    expect(decoded.operations[0]!.functionName).toBe('register');
  });
});

it('round trips tag-shaped extensions and own prototype keys alongside actual bigints', () => {
  const metadata = JSON.parse('{"__proto__":{"a":1},"x":{"__paneBigInt":"44"},"y":{"__paneRecord":[]}}');
  const result = parsePanePreview<{ metadata: typeof metadata; delta: bigint }>(
    stringifyPanePreview({ metadata, delta: 42n }));
  expect(result.metadata).toEqual(metadata);
  expect(Object.getPrototypeOf(result.metadata)).toBe(Object.prototype);
  expect(result.delta).toBe(42n);
});
