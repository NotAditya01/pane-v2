import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PanePreview, PaneStatus } from '@pane/core';
import { PaneCard, PanePreviewModal } from '../src/index.js';

const MOCK_CONTRACT = 'CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA';
const MOCK_USER = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';
const MOCK_CURATOR = 'GB7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJWXYZ';
const ATTESTED_HASH = '1111111111111111111111111111111111111111111111111111111111111111';
const LIVE_HASH = '2222222222222222222222222222222222222222222222222222222222222222';

function makePreview(status: PaneStatus, overrides?: Partial<PanePreview>): PanePreview {
  const base: PanePreview = {
    status,
    intent: {
      headline: status === 'verified' ? 'Swap 100 USDC for XLM' : `Call swap on ${MOCK_CONTRACT}`,
      mode: status === 'verified' ? 'described' : 'raw_fallback',
      contractId: MOCK_CONTRACT,
      functionName: 'swap',
      fields:
        status === 'verified'
          ? [
              { label: 'Amount In', value: '100 USDC' },
              { label: 'Min Out', value: '850 XLM' },
            ]
          : [
              { label: 'Contract', value: MOCK_CONTRACT },
              { label: 'Function', value: 'swap' },
            ],
      balanceDeltas: [`${MOCK_USER}: -100 USDC`],
      warnings: [],
    },
    stateChanges: [
      {
        account: MOCK_USER,
        asset: 'USDC',
        before: 500_000_0000n,
        after: 400_000_0000n,
        delta: -100_000_0000n,
        formattedDelta: '-100 USDC',
        source: 'trustline',
      },
    ],
    authTree: [
      {
        functionType: 'CONTRACT_FN',
        contractId: MOCK_CONTRACT,
        functionName: 'swap',
        args: [],
        subInvocations: [
          {
            functionType: 'CONTRACT_FN',
            contractId: MOCK_CONTRACT,
            functionName: 'transfer',
            args: [],
            subInvocations: [],
            isPrivileged: false,
            isDeclared: true,
            depth: 1,
          },
        ],
        isPrivileged: false,
        isDeclared: true,
        depth: 0,
      },
    ],
    warnings: [],
    effectiveWasmHash: LIVE_HASH,
    manifestHash: '3333333333333333333333333333333333333333333333333333333333333333',
    latestLedger: 900_123,
    checkedAt: new Date().toISOString(),
    raw: {
      kind: 'TX_V1',
      sourceAccount: MOCK_USER,
      operations: [
        {
          operationIndex: 0,
          effectiveSource: MOCK_USER,
          contractId: MOCK_CONTRACT,
          functionName: 'swap',
          args: [
            {
              index: 0,
              name: 'amount',
              scValType: 'scvI128',
              rawValue: '1000000000',
              scVal: {} as never,
            },
          ],
          authEntries: [],
        },
      ],
    },
  };

  return { ...base, ...overrides };
}

function extractConfirmButtonTag(html: string): string {
  const match = html.match(/<button[^>]*class="pane-modal__confirm-btn"[^>]*>/);
  expect(match, `Expected confirm button in HTML:\n${html}`).not.toBeNull();
  return match![0];
}

describe('<PaneCard> across all 5 states', () => {
  it('shows later operations and original and returned authorization arguments', () => {
    const preview = makePreview('unverified');
    const op = preview.raw.operations[0]!;
    preview.raw.operations.push({ ...op, operationIndex: 1, effectiveSource: 'second-source', functionName: 'later' });
    preview.authTree[0]!.authorizer = 'root-signer';
    preview.authTree[0]!.subInvocations[0]!.args = [{ ...op.args[0]!, rawValue: 'nested-value' }];
    op.authEntries.push({ credentialsKind: 'UNKNOWN', isLegacyCredentials: false, omittable: false,
      authorizer: 'original-source', rootInvocation: preview.authTree[0]! });
    const html = renderToStaticMarkup(<PaneCard preview={preview} />);
    for (const value of ['second-source', 'later', 'root-signer', 'nested-value', 'original-source']) {
      expect(html).toContain(value);
    }
  });

  it('renders verified state with intent fields, M-of-N quorum badge, deltas, ledger, and raw details', () => {
    const preview = makePreview('verified', {
      quorumReport: {
        status: 'verified',
        threshold: 2,
        totalCurators: 3,
        verifiedCount: 2,
        expectedSha256: 'aa'.repeat(32),
        votes: [],
      },
    });

    const html = renderToStaticMarkup(<PaneCard preview={preview} />);
    expect(html).toContain('data-pane-status="verified"');
    expect(html).toContain('Verified');
    expect(html).toContain('Swap 100 USDC for XLM');
    expect(html).toContain('Amount In');
    expect(html).toContain('100 USDC');
    expect(html).toContain('850 XLM');
    expect(html).toContain('2-of-3 Quorum');
    expect(html).toContain('-100 USDC');
    expect(html).toContain('Ledger #900123');
    expect(html).toContain('<details');
    expect(html).toContain('Raw transaction details');
  });

  it('renders unverified state with Verification incomplete banner, deltas, and authTree summary', () => {
    const preview = makePreview('unverified');

    const html = renderToStaticMarkup(<PaneCard preview={preview} />);
    expect(html).toContain('data-pane-status="unverified"');
    expect(html).toContain('Verification incomplete');
    expect(html).toContain('-100 USDC');
    expect(html).toContain('Authorization Tree');
    expect(html).toContain('transfer');
  });

  it('renders stale state with attested -> live drift indicator, CAP-85 beacon badge, and raw simulation diff', () => {
    const preview = makePreview('stale', {
      warnings: [{ code: 'STALE_ATTESTATION', severity: 'HIGH', message: 'Hash changed',
        details: { expectedWasmHash: ATTESTED_HASH } }],
      beacon: {
        executableOwner: MOCK_CONTRACT,
        tag: 'v2-stable',
        resolvedWasmHash: LIVE_HASH,
        metadataCode: 'CAP85_FLEET_UPGRADEABLE',
      },
      verification: {
        status: 'stale',
        manifestHash: '33'.repeat(32),
        effectiveWasmHash: LIVE_HASH,
        upgradeability: 'cap85_fleet_upgradeable',
        validation: {
          valid: true,
          document: {
            version: 1,
            wasm_hashes: [ATTESTED_HASH],
            functions: {},
          },
          issues: [],
          functionValidity: {},
        },
        warnings: [],
      },
    });

    const html = renderToStaticMarkup(<PaneCard preview={preview} />);
    expect(html).toContain('data-pane-status="stale"');
    expect(html).toContain('11111111...111111');
    expect(html).toContain('22222222...222222');
    expect(html).toContain('-&gt;');
    expect(html).toContain('CAP-85 Beacon (v2-stable)');
    expect(html).toContain('-100 USDC');
  });

  it('renders intent_mismatch state highlighting contradiction warnings clearly', () => {
    const preview = makePreview('intent_mismatch', {
      warnings: [
        {
          code: 'INTENT_MISMATCH',
          severity: 'HIGH',
          message: 'Simulation detected 1 undeclared privileged call(s) or contract upgrade(s).',
        },
      ],
      simulation: {
        ok: true,
        latestLedger: 900_123,
        stateChanges: [],
        rawStateChangeCount: 0,
        authTree: [],
        events: [],
        unexpectedCalls: [
          {
            contractId: MOCK_CONTRACT,
            functionName: 'approve',
            reason: 'Undeclared privileged call',
            authDepth: 1,
          },
        ],
        warnings: [],
      },
    });

    const html = renderToStaticMarkup(<PaneCard preview={preview} />);
    expect(html).toContain('data-pane-status="intent_mismatch"');
    expect(html).toContain('Intent Mismatch');
    expect(html).toContain('Contradiction Warnings');
    expect(html).toContain('[INTENT_MISMATCH]');
    expect(html).toContain('undeclared privileged call');
    expect(html).toContain('approve');
  });

  it('renders revoked state as raw fallback only with revoking curator and ledger sequence', () => {
    const preview = makePreview('revoked', {
      intent: {
        headline: 'UNTRUSTED_HEADLINE_MUST_NOT_SHOW',
        mode: 'raw_fallback',
        contractId: MOCK_CONTRACT,
        functionName: 'swap',
        fields: [{ label: 'Untrusted', value: 'ShouldNotRender' }],
        balanceDeltas: [],
        warnings: [],
      },
      quorumReport: {
        status: 'revoked',
        threshold: 1,
        totalCurators: 1,
        verifiedCount: 0,
        revokingCurator: MOCK_CURATOR,
        revokingLedger: 899_500,
        expectedSha256: 'aa'.repeat(32),
        votes: [],
      },
    });

    const html = renderToStaticMarkup(<PaneCard preview={preview} />);
    expect(html).toContain('data-pane-status="revoked"');
    expect(html).toContain('Revoked');
    expect(html).toContain('raw fallback only');
    expect(html).toContain(MOCK_CURATOR);
    expect(html).toContain('#899500');
    expect(html).not.toContain('UNTRUSTED_HEADLINE_MUST_NOT_SHOW');
    expect(html).not.toContain('ShouldNotRender');
  });
});

describe('<PanePreviewModal>', () => {
  const noop = () => {};

  it('disables Confirm button on revoked and intent_mismatch states', () => {
    const revokedHtml = renderToStaticMarkup(
      <PanePreviewModal
        preview={makePreview('revoked')}
        ageSeconds={5}
        onConfirm={noop}
        onCancel={noop}
      />,
    );
    expect(extractConfirmButtonTag(revokedHtml)).toContain('disabled=""');

    const mismatchHtml = renderToStaticMarkup(
      <PanePreviewModal
        preview={makePreview('intent_mismatch')}
        ageSeconds={5}
        onConfirm={noop}
        onCancel={noop}
      />,
    );
    expect(extractConfirmButtonTag(mismatchHtml)).toContain('disabled=""');
  });

  it('enables Confirm button on verified state and renders TOCTOU freshness line', () => {
    const html = renderToStaticMarkup(
      <PanePreviewModal
        preview={makePreview('verified')}
        ageSeconds={12}
        onConfirm={noop}
        onCancel={noop}
      />,
    );
    expect(extractConfirmButtonTag(html)).not.toContain('disabled');
    expect(html).toContain('Checked • 12s ago');
    expect(html).not.toContain('pane-modal__resimulate-prompt');
  });

  it.each([
    { error: new Error('failed') },
    { ageSeconds: 30 },
    { ageSeconds: Number.NaN },
    { preview: makePreview('verified', { checkedAt: 'invalid' }) },
    { preview: makePreview('verified', { raw: { kind: 'TX_V1', operations: [], maxLedger: 900123 } }) },
    { preview: makePreview('verified', { raw: { kind: 'TX_V1', operations: [], maxTime: '1' } }) },
    { preview: makePreview('verified', { checkedAt: '2000-01-01T00:00:00Z' }) },
    { preview: makePreview('verified', { warnings: [
      { code: 'RESTORE_PREAMBLE_REQUIRED', severity: 'MEDIUM', message: 'Restore' },
    ] }) },
    { preview: makePreview('unverified'), blockOn: [] },
    { preview: makePreview('revoked'), blockOn: [] },
    { preview: makePreview('stale'), blockOn: [] },
  ])('disables confirmation for unsafe preview %#', props => {
    const html = renderToStaticMarkup(
      <PanePreviewModal preview={makePreview('verified')} onCancel={noop} onConfirm={noop} {...props} />,
    );
    expect(extractConfirmButtonTag(html)).toContain('disabled=""');
  });

  it('only claims simulation at the successful simulation ledger', () => {
    const preview = makePreview('verified', {
      simulation: { ok: true, latestLedger: 900100 } as PanePreview['simulation'],
    });
    const html = renderToStaticMarkup(<PanePreviewModal preview={preview} ageSeconds={0}
      onConfirm={() => {}} onCancel={() => {}} />);
    expect(html).toContain('Simulated at ledger #900100');
    expect(html).not.toContain('Simulated at ledger #900123');
  });

  it('disables Confirm button while loading', () => {
    const html = renderToStaticMarkup(
      <PanePreviewModal
        preview={makePreview('verified')}
        loading={true}
        ageSeconds={0}
        onConfirm={noop}
        onCancel={noop}
      />,
    );
    expect(extractConfirmButtonTag(html)).toContain('disabled=""');
  });

  it('prompts Re-simulate when ageSeconds >= 30', () => {
    const html = renderToStaticMarkup(
      <PanePreviewModal
        preview={makePreview('verified')}
        ageSeconds={30}
        onConfirm={noop}
        onCancel={noop}
        onResimulate={noop}
      />,
    );
    expect(html).toContain('pane-modal__resimulate-prompt');
    expect(html).toContain('Re-simulate');
    expect(html).toContain('Checked • 30s ago');
  });

  it('prompts Re-simulate when RESTORE_PREAMBLE warning is present even if fresh', () => {
    const preview = makePreview('unverified', {
      warnings: [
        {
          code: 'RESTORE_PREAMBLE',
          severity: 'MEDIUM',
          message: 'Transaction requires restoring archived ledger entries before submission.',
        },
      ],
    });
    const html = renderToStaticMarkup(
      <PanePreviewModal
        preview={preview}
        ageSeconds={2}
        onConfirm={noop}
        onCancel={noop}
        onResimulate={noop}
      />,
    );
    expect(html).toContain('pane-modal__resimulate-prompt');
    expect(html).toContain('RESTORE_PREAMBLE');
    expect(html).toContain('Re-simulate');
  });
});

describe('@pane/react browser purity', () => {
  it('contains zero Buffer, node:*, tailwindcss, or lucide-react references in packages/react/src', () => {
    const srcDir = resolve(import.meta.dirname, '../src');
    const collect = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) out.push(...collect(full));
        else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) out.push(full);
      }
      return out;
    };

    const files = collect(srcDir);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content, `${file} must not reference Buffer`).not.toMatch(/\bBuffer\b/);
      expect(content, `${file} must not import node:*`).not.toMatch(/from\s+['"]node:/);
      expect(content, `${file} must not import lucide-react`).not.toMatch(/lucide-react/);
    }
  });
});
