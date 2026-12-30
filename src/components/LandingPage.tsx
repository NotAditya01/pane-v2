'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowRight,
  ArrowUpRight,
  ArrowLeftRight,
  CodeXml,
  Coins,
  UserRoundCheck,
  ExternalLink,
  FileText,
  Fingerprint,
  Layers,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
  Wallet,
} from 'lucide-react';
import { AnimatedBeam } from './ui/animated-beam';
import { Terminal, TerminalLine } from './ui/terminal';
import {
  SegmentedControl,
  SegmentedPanel,
  type SegmentedOption,
} from './ui/animated-background';
import { Disclosure, DisclosureContent, DisclosureTrigger } from './ui/disclosure';
import { CopyButton } from './CopyButton';
import {
  shortContractId,
  shortWasmHash,
  stellarExpertContractUrl,
} from '../lib/display';
import type { landingSample } from '../lib/demos';

type RegistrySample = ReturnType<typeof landingSample>;

const TRUSTLESS_ESCROW_WASM_HASH =
  '38c42f5476192aabe5ae14aa773231a6e08c013ce4683aa387f2dc9e69376474';

type InteractiveMode = 'verified' | 'unlimited' | 'revoked' | 'raw';

const modeOptions: readonly SegmentedOption<InteractiveMode>[] = [
  { id: 'verified', label: 'Verified', dotTone: 'good' },
  { id: 'unlimited', label: 'Unlimited access', dotTone: 'warn' },
  { id: 'revoked', label: 'Revoked', dotTone: 'bad' },
  { id: 'raw', label: 'Raw XDR', dotTone: 'neutral' },
];

function formatXlmFromStroops(stroops: string): string {
  const num = Number(stroops);
  if (!Number.isFinite(num) || num < 0) return '';
  return `${(num / 1e7).toFixed(7).replace(/0+$/, '').replace(/\.$/, '')} XLM`;
}

function sampleContent(sample: RegistrySample) {
  const MODE_CONTENT: Record<
    InteractiveMode,
    {
      tone: 'good' | 'warn' | 'bad' | 'neutral';
      banner: string;
      intent: string;
      contract: string;
      value: string;
      valueTone?: 'warn' | 'bad';
      rawFn: string;
      authSummary: string;
      previewHref: string;
      proof: {
        attestation: string;
        wasmHash: string;
        registry: string;
        revocationPolicy: string;
      };
    }
  > = {
    verified: {
      tone: 'good',
      banner: 'Verified contract label',
      intent: 'Simulate a descriptor attestation on the Pane Testnet registry.',
      contract: `Pane Registry (${shortContractId(sample.contractId)})`,
      value: 'Active attestation · 0 token spend',
      rawFn: `register(curator: ${shortContractId(sample.curator)}, wasm_hash: ${shortWasmHash(sample.wasmHash)})`,
      authSummary: `Source account authorizes 1 call on ${shortContractId(sample.contractId)} (register).`,
      previewHref: '/preview?demo=0',
      proof: {
        attestation: 'Simulated active curator attestation',
        wasmHash: sample.wasmHash,
        registry: sample.contractId,
        revocationPolicy: 'The descriptor digest matches the simulated active attestation.',
      },
    },
    unlimited: {
      tone: 'warn',
      banner: 'Warning · Unlimited USDC access',
      intent: 'Allows spender to transfer all of your USDC.',
      contract: 'Built-in Stellar token (USDC)',
      value: 'Unlimited (> $10³⁰ · Reflector estimate)',
      valueTone: 'warn',
      rawFn:
        'approve(from: GABC…7K2M, spender: GDEF…9P4Q, amount: 170141183460469231731687303715884105727)',
      authSummary: 'Source account authorizes infinite i128::MAX allowance until ledger 5,000,000.',
      previewHref: '/preview?demo=1',
      proof: {
        attestation: 'Built-in SAC formatter · Reflector SEP-40',
        wasmHash: 'Stellar Asset Contract (protocol built-in)',
        registry: 'Protocol built-in',
        revocationPolicy: 'Risk flag INFINITE_ALLOWANCE raised directly from decoded ScVal i128::MAX.',
      },
    },
    revoked: {
      tone: 'bad',
      banner: 'Label revoked by author',
      intent: 'Author withdrew this description. Showing raw call data only.',
      contract: `Pane Registry (${shortContractId(sample.contractId)})`,
      value: 'Unlabeled action · Verify raw arguments',
      valueTone: 'bad',
      rawFn: `register(curator: ${shortContractId(sample.curator)}, wasm_hash: ${shortWasmHash(sample.wasmHash)})`,
      authSummary:
        'Simulated registry returned revoked=true. Pane blocks the label and falls back to raw args.',
      previewHref: '/preview?demo=3',
      proof: {
        attestation: 'REVOKED_DESCRIPTOR · Fail closed',
        wasmHash: sample.wasmHash,
        registry: sample.contractId,
        revocationPolicy: 'The example simulates a curator revocation. Pane renders the raw call.',
      },
    },
    raw: {
      tone: 'neutral',
      banner: 'Raw transaction envelope',
      intent: 'Inspect the exact base64 XDR and Soroban authorization tree.',
      contract: `Pane Registry (${shortContractId(sample.contractId)})`,
      value: 'Tx v1 · 1 Soroban contract call',
      rawFn: sample.xdr,
      authSummary: 'Root invocation matches top-level contract call with 0 nested sub-invocations.',
      previewHref: '/preview',
      proof: {
        attestation: 'Direct XDR decode · No external trust required',
        wasmHash: sample.wasmHash,
        registry: sample.contractId,
        revocationPolicy: 'Envelope decoded locally; auth tree checked for Freighter #2196 mismatches.',
      },
    },
  };

  return MODE_CONTENT;
}

const INSTALL_CMD = 'git clone https://github.com/NotAditya01/pane-v2 && cd pane-v2 && npm install';

const DEV_SNIPPET = `import { buildPreview } from "@pane/core";
import { Networks } from "@stellar/stellar-sdk";

const preview = await buildPreview({
  xdr: txXdr,
  // exact pane-registry-v2.json text
  manifest: registryDescriptorJson,
  networkPassphrase: Networks.TESTNET,
  registryContractId: registryId,
  curators: trustedCurators,
});

// Render with <PaneCard preview={preview} /> from "@pane/react"
console.log(preview.status, preview.intent.headline);
// After successful simulation and quorum: "verified", "Attest contract descriptor"`;

function WindowTitle({ title }: { title: string }) {
  return (
    <div className="request-titlebar">
      <span aria-hidden="true" data-impeccable-ignore="hard-offset-shadow" />
      {title}
    </div>
  );
}

function DemoOrigin() {
  return <span className="request-origin">soroban-dapp.example · Testnet</span>;
}

export function LandingPage({ sample, mismatchXdr, registryId }: { mismatchXdr: string; sample: RegistrySample; registryId?: string }) {
  const MODE_CONTENT = sampleContent(sample);
  const sampleRawXdr = sample.xdr;
  const feeXlm = formatXlmFromStroops(sample.fee);
  const [mode, setMode] = useState<InteractiveMode>('unlimited');
  const [rawOpen, setRawOpen] = useState(false);
  const [showProof, setShowProof] = useState(false);

  const [scenario, setScenario] = useState<'blocked' | 'verified'>('blocked');
  const blocked = scenario === 'blocked';
  const request = blocked ? mismatchXdr : sample.xdr;
  const VerdictIcon = blocked ? ShieldAlert : ShieldCheck;
  const flowContainerRef = useRef<HTMLDivElement | null>(null);
  const walletNodeRef = useRef<HTMLDivElement | null>(null);
  const paneNodeRef = useRef<HTMLDivElement | null>(null);
  const summaryNodeRef = useRef<HTMLDivElement | null>(null);

  const activeCard = MODE_CONTENT[mode];

  return (
    <>
      <section className="landing-hero" data-enter>
        <div className="landing-hero-inner">
          <h1 className="landing-h1">See what you’re signing on Stellar.</h1>
          <p className="landing-subtitle">
            Pane checks whether the wallet authorization matches the Soroban call the app declared.
          </p>
          <div className="demo-controls">
            <SegmentedControl
              options={[
                { id: 'blocked', label: 'Hidden extra action · Blocked', dotTone: 'bad' },
                { id: 'verified', label: 'Verified call · Approved', dotTone: 'good' },
              ]}
              value={scenario}
              onChange={setScenario}
              ariaLabel="Testnet signing example"
            />
            <span className="demo-note">Testnet fixture · Mock registry · Dry run only</span>
            <Link className="primary" href={blocked ? '/preview?demo=2' : '/preview?demo=0'}>
              <span>Open in Preview</span>
              <ArrowRight size={16} className="btn-arrow" aria-hidden="true" />
            </Link>
          </div>

          <div className="signing-stage">
            <div className="request-half">
              <h2>Your wallet shows this</h2>
              <div className="request-window wallet-request">
                <WindowTitle title="Wallet" />
                <div className="request-toolbar">
                  <Wallet size={21} aria-hidden="true" />
                  <span className="request-account">
                    Account 1 <code title={sample.curator}>{shortContractId(sample.curator)}</code>
                  </span>
                </div>
                <div className="request-content">
                  <DemoOrigin />
                  <h3>Transaction request</h3>
                  <div className="request-data">
                    <div>Data <span>Soroban XDR</span></div>
                    <code key={scenario} tabIndex={0} aria-label="Raw transaction XDR">{request}</code>
                  </div>
                </div>
                <div className="request-actions" aria-label="Example wallet controls" role="group">
                  <button type="button" disabled aria-disabled="true" data-mock-chrome="true">Reject</button>
                  <button type="button" disabled aria-disabled="true" data-mock-chrome="true">Confirm</button>
                </div>
              </div>
            </div>

            <div className="same-request"><span>Same request</span></div>

            <div className="request-half">
              <h2>Pane shows this</h2>
              <div className="request-window decoded-request" data-blocked={blocked} aria-live="polite">
                <WindowTitle title="Pane" />
                <div className="request-toolbar">
                  <strong>
                    <svg width="24" height="24" viewBox="0 0 28 28" fill="none" stroke="currentColor" className="brand-mark" aria-hidden="true">
                      <rect x="2.25" y="2.25" width="23.5" height="23.5" rx="5.75" strokeWidth="2.25" />
                      <path d="M13 3v22m0-11h12" strokeWidth="2.1" />
                    </svg>
                    Pane
                  </strong>
                  <DemoOrigin />
                </div>
                <div className="request-content">
                  <div className="request-panel">
                    <h3>Effects &amp; intent</h3>
                    <dl className="request-effects">
                      <div>
                        <dt><CodeXml aria-hidden="true" />Call</dt>
                        <dd>
                          Register descriptor
                          <span className="block text-xs font-normal text-[var(--muted)]">
                            Publishes a contract label on-chain
                          </span>
                        </dd>
                      </div>
                      <div className="curator-check">
                        <dt><UserRoundCheck aria-hidden="true" />Curator</dt>
                        <dd>
                          {blocked ? 'Different curator authorized' : 'Authorization matches'}
                          <span className="block text-xs font-normal text-[var(--muted)]">
                            {blocked
                              ? 'Unapproved signer requesting registry authority'
                              : 'Signer matches the declared curator'}
                          </span>
                        </dd>
                      </div>
                      <div>
                        <dt><ArrowLeftRight aria-hidden="true" />Balances</dt>
                        <dd>No changes shown</dd>
                      </div>
                      <div>
                        <dt><Coins aria-hidden="true" />Fee bid</dt>
                        <dd>
                          {sample.fee} stroops
                          {feeXlm && (
                            <span className="block text-xs font-normal text-[var(--muted)]">
                              {feeXlm}
                            </span>
                          )}
                        </dd>
                      </div>
                    </dl>
                  </div>
                  <div className="request-panel">
                    <h3>Security</h3>
                    <dl className="request-security">
                      <div>
                        <dt>Contract</dt>
                        <dd><code title={sample.contractId}>{shortContractId(sample.contractId)}</code></dd>
                      </div>
                      <div>
                        <dt>Attestation</dt>
                        <dd>{blocked ? 'Unverified' : '1 of 1 verified'}</dd>
                      </div>
                      <div>
                        <dt>Wasm hash</dt>
                        <dd><code title={sample.wasmHash}>{shortWasmHash(sample.wasmHash)}</code></dd>
                      </div>
                    </dl>
                    <div className="request-verdict">
                      <VerdictIcon size={18} aria-hidden="true" />
                      {blocked
                        ? 'Hidden authorization mismatch — signing blocked'
                        : 'Curator quorum verified — safe to review'}
                    </div>
                  </div>
                </div>
                <div className="request-actions" aria-label="Simulated decision" role="group">
                  <button type="button" disabled aria-disabled="true" data-mock-chrome="true">
                    {blocked ? 'Signing disabled' : 'Cancel'}
                  </button>
                  <button type="button" disabled aria-disabled="true" data-mock-chrome="true">
                    {blocked ? 'Reject' : 'Approve'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Signing examples */}
      <section className="landing-section landing-section-alt">
        <div className="landing-section-inner">
          <div className="landing-section-head">
            <div>
              <h2>What the wallet asks you to approve</h2>
              <p>
                Compare a verified label, unlimited token access and a revoked label in simulated Testnet examples.
              </p>
            </div>
            <Link href="/preview" className="inline-link">
              <span>Test all 4 samples</span>
              <ArrowRight className="icon-sm" aria-hidden="true" />
            </Link>
          </div>

          <div>
            <div ref={flowContainerRef} className="beam-flow">
              <div ref={walletNodeRef} className="beam-node">
                <span className="beam-node-icon tone-muted">
                  <Wallet className="icon-md" aria-hidden="true" />
                </span>
                <div>
                  <span className="beam-node-title">Wallet</span>
                  <span className="beam-node-sub">Sends raw base64 XDR</span>
                </div>
              </div>

              <div ref={paneNodeRef} className="beam-node beam-node-center">
                <span className="beam-node-icon tone-neutral">
                  <Layers className="icon-md" aria-hidden="true" />
                </span>
                <div>
                  <span className="beam-node-title">Pane</span>
                  <span className="beam-node-sub">Verifies label on Testnet</span>
                </div>
              </div>

              <div ref={summaryNodeRef} className="beam-node">
                <span className="beam-node-icon tone-good">
                  <FileText className="icon-md" aria-hidden="true" />
                </span>
                <div>
                  <span className="beam-node-title">Clear summary</span>
                  <span className="beam-node-sub">Shows intent and risk flags</span>
                </div>
              </div>

              <AnimatedBeam
                containerRef={flowContainerRef}
                fromRef={walletNodeRef}
                toRef={paneNodeRef}
                gradientStartColor="#1D57D8"
                gradientStopColor="#0EA5E9"
                duration={3.2}
              />
              <AnimatedBeam
                containerRef={flowContainerRef}
                fromRef={paneNodeRef}
                toRef={summaryNodeRef}
                gradientStartColor="#1D57D8"
                gradientStopColor="#059669"
                delay={0.6}
                duration={3.2}
              />
            </div>
          </div>

          {/* Signing summary and evidence */}
          <div className="spotlight-wrap">
            <div className="spotlight-header">
              <div>
                <h3>Inspect the signing evidence</h3>
                <p>
                  Switch states to compare the wallet summary against its simulated evidence.
                </p>
              </div>
              <SegmentedControl
                options={modeOptions}
                value={mode}
                onChange={(next) => {
                  setMode(next);
                  if (next === 'raw') {
                    setShowProof(false);
                    setRawOpen(true);
                  }
                }}
                ariaLabel="Inspect signing state"
              />
            </div>

            <SegmentedPanel activeKey={mode} order={modeOptions.map((o) => o.id)}>
              <div className="panel">
                <div className={`verdict-banner tone-${activeCard.tone}`}>
                  <span className="verdict-banner-left">
                    {showProof ? (
                      <>
                        <Fingerprint className="icon-sm" aria-hidden="true" />
                        <span>On-chain attestation &amp; SHA-256 proof</span>
                      </>
                    ) : (
                      <>
                        {activeCard.tone === 'good' && (
                          <ShieldCheck className="icon-sm" aria-hidden="true" />
                        )}
                        {activeCard.tone === 'warn' && (
                          <TriangleAlert className="icon-sm" aria-hidden="true" />
                        )}
                        {activeCard.tone === 'bad' && (
                          <ShieldAlert className="icon-sm" aria-hidden="true" />
                        )}
                        {activeCard.tone === 'neutral' && (
                          <CodeXml className="icon-sm" aria-hidden="true" />
                        )}
                        <span>{activeCard.banner}</span>
                      </>
                    )}
                  </span>

                  <div className="controls-group flex flex-wrap items-center gap-x-4 gap-y-2">
                    <button
                      type="button"
                      className="secondary flip-toggle-btn"
                      onClick={() => setShowProof((prev) => !prev)}
                      aria-pressed={showProof}
                    >
                      {showProof ? (
                        <>
                          <RotateCcw className="icon-xs" aria-hidden="true" />
                          <span>Back to summary</span>
                        </>
                      ) : (
                        <>
                          <Fingerprint className="icon-xs" aria-hidden="true" />
                          <span>Show on-chain proof</span>
                        </>
                      )}
                    </button>
                    <Link href={activeCard.previewHref} className="risk-card-link">
                      <span>Open in Preview</span>
                      <ArrowUpRight className="icon-xs" aria-hidden="true" />
                    </Link>
                  </div>
                </div>

                {!showProof ? (
                  <>
                    <div className="panel-section grid gap-4">
                      <p className="compare-intent-sentence">{activeCard.intent}</p>
                      <div className="spotlight-details">
                        <div>
                          <span className="spotlight-detail-label">Contract</span>
                          <span className="spotlight-detail-value">{activeCard.contract}</span>
                        </div>
                        <div>
                          <span className="spotlight-detail-label">Value or status</span>
                          <span
                            className={
                              activeCard.valueTone === 'warn'
                                ? 'spotlight-detail-value tabular-nums text-[var(--warn-ink)]'
                                : activeCard.valueTone === 'bad'
                                  ? 'spotlight-detail-value text-[var(--bad-ink)]'
                                  : 'spotlight-detail-value tabular-nums'
                            }
                          >
                            {activeCard.value}
                          </span>
                        </div>
                      </div>
                    </div>

                    <Disclosure open={rawOpen} onOpenChange={setRawOpen}>
                      <DisclosureTrigger>
                        <CodeXml className="icon-sm text-[var(--accent-ink)]" aria-hidden="true" />
                        <span>View raw XDR &amp; auth tree</span>
                      </DisclosureTrigger>
                      <DisclosureContent>
                        <div className="grid gap-3">
                          <div>
                            <span className="spotlight-detail-label">Decoded call</span>
                            <pre className="code-pre">
                              {mode === 'raw' ? sampleRawXdr : activeCard.rawFn}
                            </pre>
                          </div>
                          <div>
                            <span className="spotlight-detail-label">Authorization check</span>
                            <p>{activeCard.authSummary}</p>
                          </div>
                        </div>
                      </DisclosureContent>
                    </Disclosure>
                  </>
                ) : (
                  <div className="panel-section grid gap-4">
                    <div className="spotlight-details">
                      <div>
                        <span className="spotlight-detail-label">Attestation verdict</span>
                        <span className="spotlight-detail-value">
                          {activeCard.proof.attestation}
                        </span>
                      </div>
                      <div>
                        <span className="spotlight-detail-label">Sample contract</span>
                        <code className="spotlight-detail-value mono">
                          {shortContractId(activeCard.proof.registry)}
                        </code>
                      </div>
                    </div>

                    <div className="pt-3 border-t border-[var(--border)] grid gap-3">
                      <div>
                        <span className="spotlight-detail-label">
                          Bound Wasm hash / SHA-256 reference
                        </span>
                        <code className="mono text-sm text-[var(--ink)] break-all">
                          {activeCard.proof.wasmHash}
                        </code>
                      </div>
                      <div>
                        <span className="spotlight-detail-label">Revocation &amp; fallback rule</span>
                        <p>{activeCard.proof.revocationPolicy}</p>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </SegmentedPanel>
          </div>
        </div>
      </section>

      {/* For Developers + Stepped SDK Terminal + Live Testnet Proof */}
      <section className="landing-section">
        <div className="landing-section-inner">
          <div className="landing-section-head">
            <div>
              <h2>Preview a transaction in your wallet app</h2>
              <p>
                Decode Soroban XDR, verify labels against the deployed Testnet registry, and return
                structured risk flags without holding keys.
              </p>
            </div>
            <Link href="/registry" className="inline-link">
              <span>Browse contract catalog</span>
              <ArrowRight className="icon-sm" aria-hidden="true" />
            </Link>
          </div>

          <div className="dev-grid">
            <div className="grid gap-3 min-w-0 max-w-full">
              <div className="flex items-center justify-between gap-3 min-w-0 max-w-full overflow-hidden px-4 py-2.5 rounded-[12px] border border-[var(--code-border)] bg-[var(--code-bg)] text-[var(--code-ink)]">
                <code className="flex-1 min-w-0 text-sm overflow-x-auto whitespace-nowrap">
                  <span className="code-cm mr-2 select-none">$</span>
                  {INSTALL_CMD}
                </code>
                <CopyButton value={INSTALL_CMD} label="Copy install command" variant="dark" />
              </div>

              <Terminal animateLines={false} title="preview.ts" copyValue={DEV_SNIPPET} copyLabel="Copy code snippet">
                <TerminalLine>
                  <span className="code-kw">import</span> {'{ '}
                  <span className="code-fn">buildPreview</span>
                  {' } '}
                  <span className="code-kw">from</span>{' '}
                  <span className="code-str">&quot;@pane/core&quot;</span>;
                </TerminalLine>
                <TerminalLine>
                  <span className="code-kw">import</span> {'{ '}
                  <span className="code-fn">Networks</span>
                  {' } '}
                  <span className="code-kw">from</span>{' '}
                  <span className="code-str">&quot;@stellar/stellar-sdk&quot;</span>;
                </TerminalLine>
                <TerminalLine>&nbsp;</TerminalLine>
                <TerminalLine>
                  <span className="code-kw">const</span> preview ={' '}
                  <span className="code-kw">await</span> <span className="code-fn">buildPreview</span>
                  ({'{'}
                </TerminalLine>
                <TerminalLine>{'  '}xdr: txXdr,</TerminalLine>
                <TerminalLine variant="comment">{'  '}// exact pane-registry-v2.json text</TerminalLine>
                <TerminalLine>{'  '}manifest: registryDescriptorJson,</TerminalLine>
                <TerminalLine>{'  '}networkPassphrase: Networks.TESTNET,</TerminalLine>
                <TerminalLine>{'  '}registryContractId: registryId,</TerminalLine>
                <TerminalLine>{'  '}curators: trustedCurators,</TerminalLine>
                <TerminalLine>{'}'});</TerminalLine>
                <TerminalLine>&nbsp;</TerminalLine>
                <TerminalLine variant="comment">
                  {'// Render with <PaneCard preview={preview} /> from "@pane/react"'}
                </TerminalLine>
                <TerminalLine>console.log(preview.status, preview.intent.headline);</TerminalLine>
                <TerminalLine variant="output">
                  <span className="code-out-arrow">{'->'}</span>{' '}
                  <span>After successful simulation and quorum · &quot;verified&quot;, &quot;Attest contract descriptor&quot;</span>
                </TerminalLine>
              </Terminal>
            </div>

            <div className="proof-list">
              {registryId && <a
                className="proof-row"
                href={stellarExpertContractUrl(registryId, 'testnet')}
                target="_blank"
                rel="noreferrer"
              >
                <div>
                  <span className="proof-row-title">Testnet registry</span>
                  <span className="proof-row-sub">
                    Inspect deployed registry contract{' '}
                    <span className="mono">{shortContractId(registryId)}</span> on
                    Stellar Expert.
                  </span>
                </div>
                <ExternalLink className="icon-sm text-[var(--muted)]" aria-hidden="true" />
              </a>}

              <Link className="proof-row" href={`/registry/${TRUSTLESS_ESCROW_WASM_HASH}`}>
                <div>
                  <span className="proof-row-title">Trustless Work Escrow</span>
                  <span className="proof-row-sub">
                    Verified live Testnet contract lookup matched to its deployed Wasm hash.
                  </span>
                </div>
                <ArrowUpRight className="icon-sm text-[var(--muted)]" aria-hidden="true" />
              </Link>

              <Link className="proof-row" href="/preview?demo=1">
                <div>
                  <span className="proof-row-title">Reflector USD Estimates</span>
                  <span className="proof-row-sub">
                    Live dollar context on token approvals with clear warnings for unlimited caps.
                  </span>
                </div>
                <ArrowUpRight className="icon-sm text-[var(--muted)]" aria-hidden="true" />
              </Link>

              <a
                className="proof-row"
                href="https://github.com/NotAditya01/pane-v2"
                target="_blank"
                rel="noreferrer"
              >
                <div>
                  <span className="proof-row-title">Source code on GitHub</span>
                  <span className="proof-row-sub">
                    Inspect the SDK packages, Testnet registry contracts, and descriptor schema.
                  </span>
                </div>
                <ExternalLink className="icon-sm text-[var(--muted)]" aria-hidden="true" />
              </a>
            </div>
          </div>

          <div className="mt-10 pt-8 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-4">
            <div>
              <h3>Try it with a real Testnet fixture</h3>
              <p>Inspect decoded calls, risk flags, and raw XDR without connecting a wallet.</p>
            </div>
            <div className="controls-group">
              <Link href="/preview" className="primary">
                <span>Open in Preview</span>
                <ArrowRight size={16} className="btn-arrow" aria-hidden="true" />
              </Link>
              <Link href="/registry" className="secondary">
                <span>Browse Contract Catalog</span>
              </Link>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
