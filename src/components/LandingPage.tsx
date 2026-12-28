'use client';

import { useEffect, useRef, useState } from 'react';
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
import {
  AnimatePresence,
  motion,
  useReducedMotion,
} from 'motion/react';
import { AnimatedBeam } from './ui/animated-beam';
import { Terminal, TerminalLine } from './ui/terminal';
import {
  SegmentedControl,
  SegmentedPanel,
  type SegmentedOption,
} from './ui/animated-background';
import { Disclosure, DisclosureContent, DisclosureTrigger } from './ui/disclosure';
import { TracingBeam } from './ui/tracing-beam';
import {
  shortContractId,
  shortWasmHash,
  stellarExpertContractUrl,
} from '../lib/display';
import type { landingSample } from '../lib/demos';

type RegistrySample = ReturnType<typeof landingSample>;

const EASE: [number, number, number, number] = [0.16, 1, 0.3, 1];

const TRUSTLESS_ESCROW_WASM_HASH =
  '38c42f5476192aabe5ae14aa773231a6e08c013ce4683aa387f2dc9e69376474';

type InteractiveMode = 'verified' | 'unlimited' | 'revoked' | 'raw';

const modeOptions: readonly SegmentedOption<InteractiveMode>[] = [
  { id: 'verified', label: 'Verified', dotTone: 'good' },
  { id: 'unlimited', label: 'Unlimited access', dotTone: 'warn' },
  { id: 'revoked', label: 'Revoked', dotTone: 'bad' },
  { id: 'raw', label: 'Raw XDR', dotTone: 'neutral' },
];

interface ScrollStateItem {
  id: 'verified' | 'unlimited' | 'revoked';
  tone: 'good' | 'warn' | 'bad';
  pill: string;
  intent: string;
  body: string;
  meta: string;
  linkLabel: string;
  href: string;
  previewBanner: string;
  previewContract: string;
  previewValue: string;
  previewChecks: readonly string[];
}

function sampleContent(sample: RegistrySample) {
  const SCROLL_STATES: readonly ScrollStateItem[] = [
    {
      id: 'verified',
      tone: 'good',
      pill: 'Verified call',
      intent: 'Simulate a contract label attestation on the Pane Testnet registry.',
      body: 'In this example, the descriptor covers the deployed Wasm and its digest matches a simulated curator attestation.',
      meta: 'Simulated active attestation',
      linkLabel: 'Inspect verified sample',
      href: '/preview?demo=0',
      previewBanner: 'Verified contract label',
      previewContract: `Pane Registry (${shortContractId(sample.contractId)})`,
      previewValue: 'Active attestation · 0 token spend',
      previewChecks: [
        `Wasm hash ${shortWasmHash(sample.wasmHash)} matched`,
        'Simulated active curator attestation',
        '0 hidden nested sub-invocations',
      ],
    },
    {
      id: 'unlimited',
      tone: 'warn',
      pill: 'Unlimited token access',
      intent: 'Allows a spender contract to transfer all of your USDC.',
      body: 'Flags open-ended spending caps immediately and caps extreme Reflector dollar estimates so warnings stay readable.',
      meta: 'Est. exposure: Unlimited (> $10³⁰ · Reflector)',
      linkLabel: 'Inspect unlimited sample',
      href: '/preview?demo=1',
      previewBanner: 'Warning · Unlimited USDC access',
      previewContract: 'Built-in Stellar token (USDC)',
      previewValue: 'Unlimited (> $10³⁰ · Reflector)',
      previewChecks: [
        'INFINITE_ALLOWANCE flagged on i128::MAX cap',
        'Reflector USD cap applied for readable warning',
        'Expiration ledger 5,000,000 shown clearly',
      ],
    },
    {
      id: 'revoked',
      tone: 'bad',
      pill: 'Label revoked',
      intent: 'Author withdrew this description. Showing raw call data only.',
      body: 'When a curator revokes a label or the file hash drifts, Pane blocks the copy and falls back to raw arguments.',
      meta: 'Fallback: Unlabeled action',
      linkLabel: 'Simulate revocation',
      href: '/preview?demo=3',
      previewBanner: 'Label revoked by author',
      previewContract: `Pane Registry (${shortContractId(sample.contractId)})`,
      previewValue: 'Unlabeled action · Raw args only',
      previewChecks: [
        'Simulated registry returned revoked = true',
        'Human-readable label blocked (fail closed)',
        'Raw function name and ScVal arguments exposed',
      ],
    },
  ];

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

  return { SCROLL_STATES, MODE_CONTENT };
}

const DEV_SNIPPET = `import { buildPreview } from "@pane/core";
import { Networks } from "@stellar/stellar-sdk";

const preview = await buildPreview({
  xdr: txXdr,
  manifest: registryDescriptorJson, // exact pane-registry-v2.json text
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
      <span aria-hidden="true" />
      {title}
    </div>
  );
}

function DemoOrigin() {
  return <span className="request-origin">soroban-dapp.example · Testnet</span>;
}

export function LandingPage({ sample, mismatchXdr, registryId }: { mismatchXdr: string; sample: RegistrySample; registryId?: string }) {
  const { SCROLL_STATES, MODE_CONTENT } = sampleContent(sample);
  const sampleRawXdr = sample.xdr;
  const prefersReducedMotion = useReducedMotion() ?? false;
  const [mode, setMode] = useState<InteractiveMode>('unlimited');
  const [rawOpen, setRawOpen] = useState(false);
  const [showProof, setShowProof] = useState(false);
  const [activeScrollIdx, setActiveScrollIdx] = useState(0);

  const [scenario, setScenario] = useState<'blocked' | 'verified'>('blocked');
  const blocked = scenario === 'blocked';
  const request = blocked ? mismatchXdr : sample.xdr;
  const VerdictIcon = blocked ? ShieldAlert : ShieldCheck;
  const flowContainerRef = useRef<HTMLDivElement | null>(null);
  const walletNodeRef = useRef<HTMLDivElement | null>(null);
  const paneNodeRef = useRef<HTMLDivElement | null>(null);
  const summaryNodeRef = useRef<HTMLDivElement | null>(null);
  const stepRefs = useRef<Array<HTMLElement | null>>([]);

  // Sticky Scroll Reveal observer for the 3 signing states
  useEffect(() => {
    const nodes = stepRefs.current.filter((n): n is HTMLElement => Boolean(n));
    if (!nodes.length || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const idx = Number(entry.target.getAttribute('data-step-index'));
            if (!Number.isNaN(idx)) setActiveScrollIdx(idx);
          }
        }
      },
      { rootMargin: '-32% 0px -48% 0px', threshold: 0.1 },
    );

    nodes.forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, []);

  const activeCard = MODE_CONTENT[mode];
  const activeScrollItem = SCROLL_STATES[activeScrollIdx] ?? SCROLL_STATES[0]!;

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
            <Link className="inline-link" href={blocked ? '/preview?demo=2' : '/preview?demo=0'}>
              Open in Preview <ArrowRight size={16} aria-hidden="true" />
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
                  <button type="button" disabled>Reject</button>
                  <button type="button" disabled>Confirm</button>
                </div>
              </div>
            </div>

            <div className="same-request"><span>Same request</span></div>

            <div className="request-half">
              <h2>Pane v2 shows this</h2>
              <div className="request-window decoded-request" data-blocked={blocked} aria-live="polite">
                <WindowTitle title="Pane v2" />
                <div className="request-toolbar">
                  <strong>
                    <svg width="24" height="24" viewBox="0 0 28 28" fill="none" stroke="currentColor" className="brand-mark" aria-hidden="true">
                      <rect x="2.25" y="2.25" width="23.5" height="23.5" rx="5.75" strokeWidth="2.25" />
                      <path d="M13 3v22m0-11h12" strokeWidth="2.1" />
                    </svg>
                    Pane v2
                  </strong>
                  <DemoOrigin />
                </div>
                <div className="request-content">
                  <div className="request-panel">
                    <h3>Effects &amp; intent</h3>
                    <dl className="request-effects">
                      <div>
                        <dt><CodeXml aria-hidden="true" />Call</dt>
                        <dd>Register descriptor</dd>
                      </div>
                      <div className="curator-check">
                        <dt><UserRoundCheck aria-hidden="true" />Curator</dt>
                        <dd>{blocked ? 'Different curator authorized' : 'Authorization matches'}</dd>
                      </div>
                      <div>
                        <dt><ArrowLeftRight aria-hidden="true" />Balances</dt>
                        <dd>No changes shown</dd>
                      </div>
                      <div>
                        <dt><Coins aria-hidden="true" />Fee bid</dt>
                        <dd>{sample.fee} stroops</dd>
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
                  <button type="button" disabled>{blocked ? 'Approve anyway' : 'Cancel'}</button>
                  <button type="button" disabled>{blocked ? 'Reject' : 'Approve'}</button>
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

          {/* Tracing Beam + Sticky Scroll Reveal (Desktop >= 960px sticky; Mobile < 960px stacked) */}
          <div className="sticky-reveal-grid">
            <TracingBeam>
              <div className="sticky-steps-list">
                {SCROLL_STATES.map((item, idx) => {
                  const isActive = idx === activeScrollIdx;
                  return (
                    <article
                      key={item.id}
                      ref={(el) => {
                        stepRefs.current[idx] = el;
                      }}
                      data-step-index={idx}
                      data-active={isActive ? 'true' : 'false'}
                      className="sticky-step-item"
                      onMouseEnter={() => setActiveScrollIdx(idx)}
                      onFocus={() => setActiveScrollIdx(idx)}
                    >
                      <span className={`status-pill tone-${item.tone}`}>
                        {item.tone === 'good' && (
                          <ShieldCheck className="icon-xs" aria-hidden="true" />
                        )}
                        {item.tone === 'warn' && (
                          <TriangleAlert className="icon-xs" aria-hidden="true" />
                        )}
                        {item.tone === 'bad' && (
                          <ShieldAlert className="icon-xs" aria-hidden="true" />
                        )}
                        <span>{item.pill}</span>
                      </span>

                      <p className="risk-col-intent">{item.intent}</p>
                      <p>{item.body}</p>

                      <div className="sticky-step-meta">
                        <span>{item.meta}</span>
                        <Link href={item.href} className="risk-card-link">
                          <span>{item.linkLabel}</span>
                          <ArrowUpRight className="icon-xs" aria-hidden="true" />
                        </Link>
                      </div>
                    </article>
                  );
                })}
              </div>
            </TracingBeam>

            {/* Desktop Sticky Live Preview Sheet */}
            <aside className="sticky-preview-col" aria-live="polite" aria-label="Live state preview">
              <div className="panel sticky-preview-card">
                <AnimatePresence mode="wait" initial={false}>
                  <motion.div
                    key={activeScrollItem.id}
                    initial={prefersReducedMotion ? false : { opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={prefersReducedMotion ? undefined : { opacity: 0, y: -6 }}
                    transition={{ duration: prefersReducedMotion ? 0 : 0.24, ease: EASE }}
                  >
                    <div className={`verdict-banner tone-${activeScrollItem.tone}`}>
                      <span className="verdict-banner-left">
                        {activeScrollItem.tone === 'good' && (
                          <ShieldCheck className="icon-sm" aria-hidden="true" />
                        )}
                        {activeScrollItem.tone === 'warn' && (
                          <TriangleAlert className="icon-sm" aria-hidden="true" />
                        )}
                        {activeScrollItem.tone === 'bad' && (
                          <ShieldAlert className="icon-sm" aria-hidden="true" />
                        )}
                        <span>{activeScrollItem.previewBanner}</span>
                      </span>
                      <span className="mono text-sm">
                        {activeScrollIdx + 1} / {SCROLL_STATES.length}
                      </span>
                    </div>

                    <div className="panel-section grid gap-4">
                      <p className="compare-intent-sentence">{activeScrollItem.intent}</p>

                      <div className="spotlight-details">
                        <div>
                          <span className="spotlight-detail-label">Contract</span>
                          <span className="spotlight-detail-value">
                            {activeScrollItem.previewContract}
                          </span>
                        </div>
                        <div>
                          <span className="spotlight-detail-label">Estimated impact</span>
                          <span
                            className={
                              activeScrollItem.tone === 'warn'
                                ? 'spotlight-detail-value tabular-nums text-[var(--warn-ink)]'
                                : activeScrollItem.tone === 'bad'
                                  ? 'spotlight-detail-value text-[var(--bad-ink)]'
                                  : 'spotlight-detail-value tabular-nums'
                            }
                          >
                            {activeScrollItem.previewValue}
                          </span>
                        </div>
                      </div>

                      <ul className="sticky-check-list">
                        {activeScrollItem.previewChecks.map((checkLine) => (
                          <li key={checkLine} className="sticky-check-item">
                            <span
                              className={`pane-seg-dot pane-seg-dot-${activeScrollItem.tone}`}
                              aria-hidden="true"
                            />
                            <span>{checkLine}</span>
                          </li>
                        ))}
                      </ul>

                      <div className="pt-2 border-t border-[var(--border)] flex items-center justify-between gap-3 flex-wrap">
                        <span className="text-sm text-[var(--muted)]">{activeScrollItem.meta}</span>
                        <Link href={activeScrollItem.href} className="secondary">
                          <span>{activeScrollItem.linkLabel}</span>
                          <ArrowUpRight className="icon-xs" aria-hidden="true" />
                        </Link>
                      </div>
                    </div>
                  </motion.div>
                </AnimatePresence>
              </div>
            </aside>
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
              {!showProof ? (
                <div className="panel">
                  <div className={`verdict-banner tone-${activeCard.tone}`}>
                    <span className="verdict-banner-left">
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
                    </span>

                    <div className="controls-group">
                      <button
                        type="button"
                        className="secondary flip-toggle-btn"
                        onClick={() => setShowProof(true)}
                        tabIndex={showProof ? -1 : 0}
                      >
                        <Fingerprint className="icon-xs" aria-hidden="true" />
                        <span>Show on-chain proof</span>
                      </button>
                      <Link
                        href={activeCard.previewHref}
                        className="risk-card-link"
                        tabIndex={showProof ? -1 : 0}
                      >
                        <span>Open in previewer</span>
                        <ArrowUpRight className="icon-xs" aria-hidden="true" />
                      </Link>
                    </div>
                  </div>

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
                </div>
              ) : (
                <div className="panel">
                  <div className={`verdict-banner tone-${activeCard.tone}`}>
                    <span className="verdict-banner-left">
                      <Fingerprint className="icon-sm" aria-hidden="true" />
                      <span>On-chain attestation &amp; SHA-256 proof</span>
                    </span>

                    <button
                      type="button"
                      className="secondary flip-toggle-btn"
                      onClick={() => setShowProof(false)}
                      tabIndex={showProof ? 0 : -1}
                    >
                      <RotateCcw className="icon-xs" aria-hidden="true" />
                      <span>Back to summary</span>
                    </button>
                  </div>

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
                </div>
              )}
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
              <TerminalLine>{'  '}manifest: registryDescriptorJson, // exact pane-registry-v2.json text</TerminalLine>
              <TerminalLine>{'  '}networkPassphrase: Networks.TESTNET,</TerminalLine>
              <TerminalLine>
                {'  '}registryContractId:{' '}
                <span className="code-str">registryId</span>,
              </TerminalLine>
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
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
