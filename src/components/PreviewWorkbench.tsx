'use client';

import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Braces,
  CircleCheck,
  CodeXml,
  Globe2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  Wallet,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { PaneCard, PanePreviewModal } from '@pane/react';
import { languages, translate, type Lang } from '../lib/i18n';
import {
  isPreviewApprovable,
  isInfiniteAllowance,
  PaneBlockedError,
  type DescribeResult,
  type DescribedField,
  type DescribedInvocation,
  type PanePreview,
  type RiskFlag,
} from '../lib/pane-core';
import {
  formatReflectorUsdDisplay,
  formatRiskFlagPlain,
} from '../lib/display';
import { parsePanePreview } from '../lib/preview-wire';
import { AuthTree, Args } from './AuthTree';
import { TrustBadge } from './TrustBadge';
import { CopyButton } from './CopyButton';
import {
  SegmentedControl,
  SegmentedPanel,
  type SegmentedOption,
} from './ui/animated-background';
import { Disclosure, DisclosureContent, DisclosureTrigger } from './ui/disclosure';

const EASE: [number, number, number, number] = [0.16, 1, 0.3, 1];

type ViewMode = 'plain' | 'v2';

const viewModeOptions: readonly SegmentedOption<ViewMode>[] = [
  { id: 'v2', label: 'v2 Clear-Signing Card' },
  { id: 'plain', label: 'Plain-English view' },
];
const viewModeOrder = viewModeOptions.map(option => option.id);

const presets = [
  ['Verified contract call', 'Active, verified label', 'good'],
  ['Unlimited token access', 'Flags open-ended USDC spending', 'warn'],
  ['Hidden extra action', 'The authorized curator differs from the call', 'warn'],
  ['Revoked label demo', 'Simulates pulling a label live', 'bad'],
] as const;

const languageOptions = languages.map((id) => ({ id, label: id }));

type V2Envelope = {
  preview: PanePreview;
  demo: number | null;
  simulatedFixture: boolean;
};

type SignGateOutcome =
  | { kind: 'approved'; txPreview: string }
  | { kind: 'blocked'; status: PanePreview['status']; reason: string }
  | { kind: 'cancelled'; reason: string };

function getResultKey(r?: DescribeResult) {
  const first = r?.invocations[0] ?? r?.authEntries[0]?.root.invocation;
  return first ? `${first.contractId}:${first.functionName}:${first.mode}` : 'empty';
}

function isFieldInfiniteAllowance(
  call: DescribedInvocation,
  field: DescribedField,
  riskFlags: RiskFlag[],
): boolean {
  if (field.format !== 'amount') return false;
  const rawTrimmed = field.rawValue.trim();
  if (!/^-?\d+$/.test(rawTrimmed)) return false;
  if (!isInfiniteAllowance(BigInt(rawTrimmed))) return false;
  const matchingFlags = riskFlags.filter((f) => f.code === 'INFINITE_ALLOWANCE');
  return matchingFlags.some((f) => {
    const flagContract = f.details?.contractId;
    if (typeof flagContract === 'string' && flagContract !== call.contractId) {
      return false;
    }
    return true;
  });
}

export function PreviewWorkbench({
  demos,
  initialDemo = 0,
}: {
  demos: string[];
  initialDemo?: number;
}) {
  const prefersReducedMotion = useReducedMotion() ?? false;
  const safeInitial = initialDemo >= 0 && initialDemo < demos.length ? initialDemo : 0;
  const [lang, setLang] = useState<Lang>('EN');
  const [viewMode, setViewMode] = useState<ViewMode>('v2');
  const activeLang: Lang = viewMode === 'plain' ? lang : 'EN';
  const t = (s: string) => translate(activeLang, s);
  const [tx, setTx] = useState(demos[safeInitial]!);
  const [network, setNetwork] = useState<'testnet' | 'mainnet'>('testnet');
  const [revoked, setRevoked] = useState(false);
  const [result, setResult] = useState<DescribeResult>();
  const [v2Result, setV2Result] = useState<V2Envelope & { id: number; input: string }>();
  const [error, setError] = useState('');
  const [v2Error, setV2Error] = useState('');
  const [busy, setBusy] = useState(false);
  const [v2Busy, setV2Busy] = useState(false);
  const [descriptor, setDescriptor] = useState('');
  const [rawOpen, setRawOpen] = useState(false);

  const [gatePreview, setGatePreview] = useState<PanePreview | null>(null);
  const [gateOutcome, setGateOutcome] = useState<SignGateOutcome | null>(null);

  const current = useRef(0);
  const v2Current = useRef(0);

  const selected = network === 'testnet' ? demos.indexOf(tx.replace(/\s/g, '')) : -1;
  const resultKey = `${selected}-${network}-${revoked}-${result?.trust?.state ?? 'none'}-${getResultKey(result)}`;

  const gateInput = JSON.stringify([tx, network, revoked, descriptor]);
  const currentPreview = v2Result?.input === gateInput && v2Result.id === v2Current.current &&
    !v2Error && !v2Busy ? v2Result.preview : null;

  function reset() {
    current.current++;
    v2Current.current++;
    setResult(undefined);
    setV2Result(undefined);
    setBusy(false);
    setV2Busy(false);
    setError('');
    setV2Error('');
    setRevoked(false);
    setGateOutcome(null);
    setGatePreview(null);
  }

  async function runV1(txXdr: string, net: 'testnet' | 'mainnet', skipCache = false, demoRevoked = false, json = descriptor) {
    const id = ++current.current;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/describe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ txXdr, network: net, skipCache, demoRevoked, descriptorJson: json || undefined }),
      });
      const data = await response.json();
      if (current.current === id) {
        if (response.ok) setResult(data);
        else {
          setResult(undefined);
          setError(data.error || 'Preview unavailable.');
        }
      }
    } catch {
      if (current.current === id) {
        setResult(undefined);
        setError('Unable to reach the preview service.');
      }
    } finally {
      if (current.current === id) setBusy(false);
    }
  }

  async function runV2(txXdr: string, net: 'testnet' | 'mainnet', demoRevoked = false, json = descriptor) {
    const id = ++v2Current.current;
    setV2Result(undefined);
    setGatePreview(null);
    setGateOutcome(null);
    setV2Busy(true);
    setV2Error('');
    try {
      const response = await fetch('/api/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ txXdr, network: net, demoRevoked, descriptorJson: json || undefined }),
      });
      const text = await response.text();
      if (v2Current.current === id) {
        if (response.ok) {
          setV2Result({
            ...parsePanePreview<V2Envelope>(text),
            id, input: JSON.stringify([txXdr, net, demoRevoked, json]),
          });
        } else {
          setV2Result(undefined);
          let errMsg = 'v2 preview unavailable.';
          try {
            const parsedErr = JSON.parse(text) as { error?: string };
            if (parsedErr.error) errMsg = parsedErr.error;
          } catch {
            // keep default
          }
          setV2Error(errMsg);
        }
      }
    } catch {
      if (v2Current.current === id) {
        setV2Result(undefined);
        setV2Error('Unable to reach the v2 preview service.');
      }
    } finally {
      if (v2Current.current === id) setV2Busy(false);
    }
  }

  function runAll(
    txXdr: string,
    net: 'testnet' | 'mainnet',
    skipCache = false,
    demoRevoked = false,
    includeV2 = viewMode === 'v2',
    json = descriptor,
  ) {
    setGateOutcome(null);
    void runV1(txXdr, net, skipCache, demoRevoked, json);
    if (includeV2) {
      void runV2(txXdr, net, demoRevoked, json);
    } else {
      v2Current.current++;
      setV2Result(undefined);
      setV2Busy(false);
      setGatePreview(null);
    }
  }

  useEffect(() => {
    const nextTx = demos[safeInitial]!;
    reset();
    setTx(nextTx);
    setNetwork('testnet');
    setDescriptor('');
    setRawOpen(false);
    runAll(nextTx, 'testnet', false, false, viewMode === 'v2', '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [demos, safeInitial]);

  // Dry run only. Apply the signer's policy to the exact API result on screen.
  // Rebuilding with a synthetic RPC would approve a different transaction review.
  function handleTrySignGate() {
    if (!currentPreview) return;
    setGatePreview(currentPreview);
    setGateOutcome(isPreviewApprovable(currentPreview) ? null : {
      kind: 'blocked',
      status: currentPreview.status,
      reason: currentPreview.status === 'verified'
        ? 'Re-simulate before signing.'
        : new PaneBlockedError(currentPreview).reason,
    });
  }

  function finishDryRun(approved?: PanePreview) {
    setGatePreview(null);
    if (!currentPreview || currentPreview !== gatePreview || v2Result?.id !== v2Current.current) return;
    if (!isPreviewApprovable(currentPreview)) return;
    if (!approved) {
      setGateOutcome({ kind: 'cancelled', reason: 'Simulated signing cancelled before reaching the wallet signer.' });
    } else if (approved === currentPreview) {
      const input = tx.replace(/\s/g, '');
      setGateOutcome({ kind: 'approved', txPreview: input.slice(0, 20) + '…' + input.slice(-12) });
    }
  }

  const hasAuthMismatch =
    result?.riskFlags.some((f) => f.code === 'AUTH_MISMATCH_FREIGHTER_2196') ?? false;
  const hasInfiniteAllowance =
    result?.riskFlags.some((f) => f.code === 'INFINITE_ALLOWANCE') ?? false;
  const isRevoked = result?.trust?.state === 'REVOKED_DESCRIPTOR';
  const isHashMismatch = result?.trust?.state === 'DESCRIPTOR_HASH_MISMATCH';
  const isRevokedOrMismatch = isRevoked || isHashMismatch;

  const calls = result?.invocations.length
    ? result.invocations
    : result?.authEntries.map((e) => e.root.invocation);

  const skipped = result?.raw.skippedOperations ?? [];
  const partial = skipped.length > 0 || calls?.some(call => call.mode !== 'described') ||
    result?.authEntries.some(entry => entry.root.invocation.mode !== 'described' ||
      entry.root.subInvocations.length > 0);
  const verdictTone: 'good' | 'warn' | 'bad' | 'neutral' = isRevokedOrMismatch
    ? 'bad'
    : hasInfiniteAllowance || hasAuthMismatch || partial ? 'warn' : 'neutral';

  const verdictLabel = isRevoked
    ? t('Label revoked')
    : isHashMismatch
      ? t('Label hash mismatch')
      : hasInfiniteAllowance
        ? t('Unlimited spending permission')
        : hasAuthMismatch
          ? t('Hidden action mismatch')
          : t('What this transaction does');

  return (
    <div className="page-wrap preview-page" lang={activeLang.toLowerCase()}>
      <div className="page-header">
        <div>
          <h1>{t('Transaction preview')}</h1>
          <p>{t('See what a Stellar transaction does in plain English before you sign.')}</p>
        </div>

        <div className="controls-group">
          <SegmentedControl
            options={viewModeOptions}
            value={viewMode}
            onChange={(nextMode) => {
              setViewMode(nextMode);
              if (nextMode === 'v2' && !v2Result && !v2Busy && tx.trim()) {
                void runV2(tx, network, revoked);
              }
            }}
            ariaLabel="Preview mode"
          />
        </div>
      </div>

      {/* Plain-English Sample Picker */}
      <div className="scenario-grid" role="group" aria-label={t('Sample transactions')}>
        {presets.map(([name, note, tone], i) => (
          <button
            key={name}
            type="button"
            className="scenario-btn"
            aria-pressed={selected === i}
            onClick={() => {
              reset();
              setNetwork('testnet');
              setTx(demos[i]!);
              setRawOpen(false);
              setDescriptor('');
              runAll(demos[i]!, 'testnet', true, false, viewMode === 'v2', '');
            }}
          >
            <span className={`scenario-dot scenario-dot-${tone}`} aria-hidden="true" />
            <span>
              <span className="scenario-title">{t(name)}</span>
              <span className="scenario-sub">{t(note)}</span>
            </span>
          </button>
        ))}
      </div>

      <div className="panel preview-sheet">
        {/* Progressive Disclosure: Network, Raw XDR input, decoded ScVal args & Auth tree */}
        <Disclosure open={rawOpen} onOpenChange={setRawOpen}>
          <DisclosureTrigger>
            <CodeXml className="icon-sm text-[var(--accent-ink)]" aria-hidden="true" />
            <span>Options &amp; raw XDR</span>
            <span className="font-normal text-[14px] text-[var(--muted)]">
              · {network === 'mainnet' ? 'Mainnet' : 'Testnet'}
            </span>
          </DisclosureTrigger>
          <DisclosureContent>
            <div className="grid gap-6">
              <div className="flex flex-wrap items-center justify-between gap-3 pb-5 border-b border-[var(--border)]">
                <div>
                  <span className="section-heading">Network</span>
                  <p className="text-[14px] text-[var(--muted)] mt-1">
                    Choose which Stellar network to inspect and simulate against.
                  </p>
                </div>
                <label className="network-select-wrap">
                  <Globe2 className="icon-sm" aria-hidden="true" />
                  <select
                    aria-label="Network"
                    value={network}
                    onChange={(e) => {
                      const nextNet = e.target.value === 'mainnet' ? 'mainnet' : 'testnet';
                      reset();
                      setNetwork(nextNet);
                      if (tx.trim()) {
                        runAll(tx, nextNet, true, false);
                      }
                    }}
                  >
                    <option value="testnet">Testnet</option>
                    <option value="mainnet">Mainnet</option>
                  </select>
                </label>
              </div>
              <div>
                <div className="line mb-2">
                  <label htmlFor="tx-xdr-input" className="section-heading">
                    <CodeXml className="icon-sm" aria-hidden="true" />
                    <span>{t('Transaction XDR')}</span>
                  </label>
                  <div className="flex items-center gap-1">
                    <CopyButton value={tx} label="Copy XDR" />
                    <button
                      type="button"
                      className="copy"
                      aria-label="Clear XDR"
                      title="Clear XDR"
                      onClick={() => {
                        reset();
                        setTx('');
                      }}
                    >
                      <Trash2 className="icon-xs" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <textarea
                  id="tx-xdr-input"
                  className="code-textarea h-36"
                  placeholder="Paste base64 Stellar transaction XDR (Tx v0, v1, FeeBump, or SEP-43)"
                  value={tx}
                  spellCheck={false}
                  onChange={(e) => {
                    reset();
                    setTx(e.target.value);
                  }}
                />

                <label className="section-heading mt-3" htmlFor="custom-descriptor">
                  {t('Descriptor JSON (optional)')}
                </label>
                <textarea
                  id="custom-descriptor"
                  className="code-textarea h-24"
                  value={descriptor}
                  spellCheck={false}
                  onChange={(event) => {
                    reset();
                    setDescriptor(event.target.value);
                  }}
                />
                <div className="line mt-3">
                  <span className="text-[14px] text-[var(--muted)]">
                    Supports Tx v0, Tx v1, FeeBump, and SEP-43 payloads.
                  </span>
                  <button
                    type="button"
                    className="primary"
                    disabled={!tx.trim() || busy || v2Busy}
                    onClick={() => runAll(tx, network, true, revoked)}
                  >
                    <span>{t('Preview transaction')}</span>
                    <ArrowRight className="icon-sm btn-arrow" aria-hidden="true" />
                  </button>
                </div>
              </div>

              {result && (
                <>
                  <div className="pt-5 border-t border-[var(--border)]">
                    <span className="section-heading mb-2">
                      <Braces className="icon-sm" aria-hidden="true" />
                      <span>{t('Raw arguments & source')}</span>
                    </span>

                    <div className="mt-2">
                      <div className="raw-row">
                        <span className="field-label">{t('Envelope')}</span>
                        <code className="field-value">{result.envelopeKind}</code>
                      </div>
                      {result.sourceAccount && (
                        <div className="raw-row">
                          <span className="field-label">{t('Source')}</span>
                          <code className="field-value">{result.sourceAccount}</code>
                        </div>
                      )}
                      {result.feeSourceAccount && (
                        <div className="raw-row">
                          <span className="field-label">{t('Fee source')}</span>
                          <code className="field-value">{result.feeSourceAccount}</code>
                        </div>
                      )}
                      {calls?.map((call, i) => (
                        <div key={i} className="mt-3">
                          {result.raw.operations[i]?.operationSource && (
                            <div className="raw-row">
                              <span className="field-label">{t('Op source')}</span>
                              <code className="field-value">
                                {result.raw.operations[i]?.effectiveSource}
                              </code>
                            </div>
                          )}
                          <div className="raw-row">
                            <span className="field-label">{t('Contract')}</span>
                            <code className="field-value">{call.contractId}</code>
                          </div>
                          <div className="raw-row">
                            <span className="field-label">{t('Function')}</span>
                            <code className="field-value">{call.functionName}</code>
                          </div>
                          <Args args={call.rawArgs} />
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="pt-5 border-t border-[var(--border)]">
                    <AuthTree
                      entries={result.authEntries}
                      title={t('Authorization tree')}
                      emptyLabel={t('No authorization entries')}
                    />
                  </div>
                </>
              )}
            </div>
          </DisclosureContent>
        </Disclosure>
        <div aria-live="polite">
          <SegmentedPanel activeKey={viewMode} order={viewModeOrder}>
            {viewMode === 'v2' ? (
              <div className="panel-section">
                <div className="flex flex-wrap items-baseline justify-between gap-2 pb-3 mb-4 border-b border-[var(--border)]">
                  <h2 className="text-[1.25rem] font-semibold tracking-[-0.02em] leading-[1.3] text-[var(--ink)]">
                    What this transaction does
                  </h2>
                  {selected >= 0 && (
                    <span className="text-[14px] text-[var(--muted)]">
                      <strong className="font-semibold text-[var(--ink-secondary)]">
                        Sample transaction
                      </strong>{' '}
                      · Simulated demo fixture (mocked registry state)
                    </span>
                  )}
                </div>

                {selected === 3 && (
                  <div className={`revoke-strip ${revoked ? 'tone-bad' : 'tone-neutral'}`}>
                    <div>
                      <span className="revoke-bar-title">{t('Simulate revocation')}</span>
                      <span className="revoke-bar-sub">
                        {t('Test what a wallet shows if the author revokes this label.')}
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={revoked}
                      className="toggle-switch"
                      disabled={v2Busy}
                      onClick={() => {
                        const next = !revoked;
                        setRevoked(next);
                        runAll(tx, network, true, next, true);
                      }}
                    >
                      <span className="toggle-knob" aria-hidden="true" />
                      <span>{revoked ? t('Revoked') : t('Active')}</span>
                    </button>
                  </div>
                )}

                {v2Error && (
                  <div role="alert" className="risk-notice tone-bad mb-4">
                    <ShieldAlert className="icon-sm mt-0.5 shrink-0" aria-hidden="true" />
                    <div className="risk-notice-body">{v2Error}</div>
                  </div>
                )}

                {v2Busy && !v2Result ? (
                  <p>{t('Decoding transaction…')}</p>
                ) : v2Result ? (
                  <div className="grid min-w-0 gap-4">
                    {hasInfiniteAllowance && (
                      <div className="risk-notice tone-warn mt-0">
                        <TriangleAlert className="icon-sm" aria-hidden="true" />
                        <strong>{t('Unlimited spending permission')}</strong>
                      </div>
                    )}
                    <PaneCard preview={v2Result.preview} />
                    <div className="line">
                      <div className="flex items-center gap-2 flex-wrap">
                        <button
                          type="button"
                          className="primary"
                          disabled={!currentPreview}
                          onClick={handleTrySignGate}
                        >
                          <Wallet className="icon-sm" aria-hidden="true" />
                          <span>Try Wallet Sign Gate</span>
                        </button>
                        <span className="text-[14px] text-[var(--muted)]">
                          Simulated dry-run using the guarded signer policy —
                          no real wallet keys, signatures, or broadcasts.
                        </span>
                      </div>
                      <button
                        type="button"
                        className="secondary"
                        disabled={v2Busy}
                        onClick={() => void runV2(tx, network, revoked)}
                      >
                        <RefreshCw className={v2Busy ? 'icon-sm spin' : 'icon-sm'} aria-hidden="true" />
                        <span>Refresh v2 preview</span>
                      </button>
                    </div>

                    {gateOutcome?.kind === 'blocked' && (
                      <div role="alert" className="risk-notice tone-bad mt-0">
                        <ShieldAlert className="icon-sm mt-0.5 shrink-0" aria-hidden="true" />
                        <div className="risk-notice-body">
                          <div className="risk-notice-head">
                            <span className="risk-notice-title">
                              Signing blocked by Pane
                            </span>
                            <span className="risk-notice-code">{gateOutcome.status}</span>
                          </div>
                          <div>{gateOutcome.reason}</div>
                        </div>
                      </div>
                    )}

                    {gateOutcome?.kind === 'approved' && (
                      <div role="status" className="risk-notice tone-good mt-0">
                        <ShieldCheck className="icon-sm mt-0.5 shrink-0" aria-hidden="true" />
                        <div className="risk-notice-body">
                          <div className="risk-notice-head">
                            <span className="risk-notice-title">
                              Simulated dry-run approved
                            </span>
                            <span className="risk-notice-code">NO REAL SIGNATURE</span>
                          </div>
                          <div>
                            Simulated approval passed the preview gate for{' '}
                            <code className="mono">{gateOutcome.txPreview}</code>. No wallet keys
                            were touched and nothing was broadcast.
                          </div>
                        </div>
                      </div>
                    )}

                    {gateOutcome?.kind === 'cancelled' && (
                      <div role="status" className="risk-notice tone-neutral mt-0">
                        <TriangleAlert className="icon-sm mt-0.5 shrink-0" aria-hidden="true" />
                        <div className="risk-notice-body">{gateOutcome.reason}</div>
                      </div>
                    )}

                  </div>
                ) : !v2Error ? (
                  <p>{t('Run preview to inspect the transaction.')}</p>
                ) : null}
              </div>
            ) : (
              <SegmentedPanel activeKey={lang} order={languages}>
                <div className={`verdict-banner tone-${verdictTone}`}>
                  <span className="verdict-banner-left">
                    {verdictTone === 'warn' && <TriangleAlert className="icon-md" aria-hidden="true" />}
                    {verdictTone === 'bad' && <ShieldAlert className="icon-md" aria-hidden="true" />}
                    {verdictTone === 'neutral' && <CodeXml className="icon-md" aria-hidden="true" />}
                    <span>{verdictLabel}</span>
                  </span>

                  <div className="flex flex-wrap items-center gap-2">
                    {result && !!calls?.length && (!partial || isRevokedOrMismatch) && (
                      <TrustBadge
                        state={result.trust?.state}
                        sac={!isRevokedOrMismatch && calls.every((c) => c.isSacBuiltIn)}
                        translate={t}
                      />
                    )}
                    <SegmentedControl
                      options={languageOptions}
                      value={lang}
                      onChange={setLang}
                      ariaLabel={t('Display language')}
                    />
                  </div>
                </div>

                <div className="panel-section">
                  {partial && <p role="alert">Partial description. Review the raw operations and authorizations.</p>}
                  {skipped.map(op => <div key={op.operationIndex} className="risk-notice tone-warn">
                    <div className="risk-notice-body">
                      <strong>Unsupported operation #{op.operationIndex} · {op.kind}</strong>
                      <p>{op.reason}</p>
                      {op.authEntries?.map((entry, i) => <div key={i}>
                        {entry.credentialsKind} · {entry.authorizer ?? 'Unknown authorizer'} · {entry.signatureExpirationLedger}
                        <pre className="whitespace-pre-wrap break-all">{JSON.stringify(entry.rootInvocation, (key, value) =>
                          key === 'scVal' ? undefined : value, 2)}</pre>
                      </div>)}
                    </div>
                  </div>)}
                  {selected >= 0 && (
                    <div className="fixture-strip">
                      <span>
                        <strong>{t('Sample transaction')}</strong> ·{' '}
                        {t('Simulated demo fixture (mocked registry state)')}
                      </span>
                    </div>
                  )}

                  {selected === 3 && (
                    <div className={`revoke-strip ${revoked ? 'tone-bad' : 'tone-neutral'}`}>
                      <div>
                        <span className="revoke-bar-title">{t('Simulate revocation')}</span>
                        <span className="revoke-bar-sub">
                          {t('Test what a wallet shows if the author revokes this label.')}
                        </span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={revoked}
                        className="toggle-switch"
                        disabled={busy}
                        onClick={() => {
                          const next = !revoked;
                          setRevoked(next);
                          runAll(tx, network, true, next);
                        }}
                      >
                        <span className="toggle-knob" aria-hidden="true" />
                        <span>{revoked ? t('Revoked') : t('Active')}</span>
                      </button>
                    </div>
                  )}

                  {error && (
                    <div role="alert" className="risk-notice tone-bad mb-4">
                      <ShieldAlert className="icon-sm mt-0.5 shrink-0" aria-hidden="true" />
                      <div className="risk-notice-body">{error}</div>
                    </div>
                  )}

                  <AnimatePresence mode="wait" initial={false}>
                    {result ? (
                      <motion.div
                        key={resultKey}
                        initial={prefersReducedMotion ? false : { opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={prefersReducedMotion ? undefined : { opacity: 0, y: -4 }}
                        transition={{ duration: prefersReducedMotion ? 0 : 0.16, ease: EASE }}
                      >
                        {!calls?.length && <p>{t('No Soroban contract calls found.')}</p>}

                        {calls?.map((call, i) => (
                          <div
                            key={i}
                            className={i > 0 ? 'mt-6 pt-6 border-t border-[var(--border)]' : ''}
                          >
                            <h2 className="intent-headline">
                              {call.intent ? t(call.intent) : t('Unlabeled action')}
                            </h2>
                            <div className="intent-sub">
                              {!call.intent ? (
                                <span>
                                  {t('No verified description available')} ·{' '}
                                  <code className="mono">{call.functionName}()</code>
                                </span>
                              ) : (
                                <code className="mono">{call.functionName}()</code>
                              )}
                            </div>

                            {call.fallbackReason && <p className="mt-2">{call.fallbackReason}</p>}
                            {call.sacAssetDisplay && (
                              <code className="block mt-2 text-sm text-[var(--muted)]">
                                {call.sacAssetDisplay}
                              </code>
                            )}

                            <div className="field-list">
                              {call.fields.map((field, j) => {
                                const fieldInfinite = isFieldInfiniteAllowance(
                                  call,
                                  field,
                                  result.riskFlags,
                                );
                                const usd = field.usdEstimate
                                  ? formatReflectorUsdDisplay(field.usdEstimate.usdEstimate, {
                                      isInfiniteAllowance: fieldInfinite,
                                      unlimitedLabel: t('Unlimited'),
                                      estimateLabel: t('Reflector estimate'),
                                    })
                                  : null;

                                return (
                                  <div className="field-row" key={j}>
                                    <span className="field-label">{t(field.label)}</span>
                                    <div>
                                      <code className="field-value">{field.formattedValue}</code>
                                      {field.unscaled && (
                                        <span className="block text-sm text-[var(--muted)] mt-1">
                                          Unscaled raw integer
                                        </span>
                                      )}
                                      {field.unverifiedMetadata && (
                                        <span className="block text-sm text-[var(--warn-ink)] mt-1">
                                          Unverified token metadata
                                        </span>
                                      )}
                                      {field.token?.issuer && (
                                        <code className="block text-sm text-[var(--muted)] mt-1 break-all">
                                          Issuer {field.token.issuer}
                                        </code>
                                      )}
                                      {usd &&
                                        (usd.isUnlimited ? (
                                          <div
                                            className="usd-unlimited"
                                            title={`${t('Exact estimate')}: ${usd.exactFormatted}`}
                                          >
                                            {usd.headline}
                                          </div>
                                        ) : (
                                          <div className="usd-callout tabular-nums">
                                            {usd.headline}
                                          </div>
                                        ))}
                                    </div>
                                    <CopyButton
                                      label={`Copy ${field.label}`}
                                      value={field.formattedValue}
                                    />
                                  </div>
                                );
                              })}
                            </div>

                            {(call.omittedFieldCount ?? 0) > 0 && (
                              <p>{call.omittedFieldCount} nested field(s) unavailable. Inspect raw arguments.</p>
                            )}
                            {call.omittedParameterCount > 0 && (
                              <p className="mt-3 text-[14px]">
                                {call.omittedParameterCount} extra argument(s) hidden from summary.
                                Open raw XDR below to inspect.
                              </p>
                            )}
                          </div>
                        ))}
                      </motion.div>
                    ) : busy || !error ? (
                      <motion.p
                        key={busy ? 'loading' : 'idle'}
                        initial={prefersReducedMotion ? false : { opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={prefersReducedMotion ? undefined : { opacity: 0 }}
                        transition={{ duration: prefersReducedMotion ? 0 : 0.14 }}
                      >
                        {busy
                          ? t('Decoding transaction…')
                          : t('Run preview to inspect the transaction.')}
                      </motion.p>
                    ) : null}
                  </AnimatePresence>
                </div>

                {/* Risk Checks Section */}
                {result && (
                  <div className="panel-section">
                    <div className="line">
                      <span className="section-heading">
                        <TriangleAlert className="icon-sm" aria-hidden="true" />
                        <span>{t('Risk checks')}</span>
                      </span>
                      {!result.riskFlags.length && !!calls?.length && (
                        <span className="status-pill tone-good">
                          <CircleCheck className="icon-xs" aria-hidden="true" />
                          <span>{t('No risks flagged')}</span>
                        </span>
                      )}
                    </div>

                    {result.riskFlags.map((flag, i) => {
                      const plain = formatRiskFlagPlain(flag.code);
                      const toneClass =
                        flag.severity === 'HIGH'
                          ? 'tone-bad'
                          : flag.severity === 'MEDIUM'
                            ? 'tone-warn'
                            : 'tone-neutral';
                      return (
                        <div key={`${flag.code}-${i}`} className={`risk-notice ${toneClass}`}>
                          {flag.severity === 'HIGH' ? (
                            <ShieldAlert className="icon-sm mt-0.5 shrink-0" aria-hidden="true" />
                          ) : (
                            <TriangleAlert className="icon-sm mt-0.5 shrink-0" aria-hidden="true" />
                          )}
                          <div className="risk-notice-body">
                            <div className="risk-notice-head">
                              <span className="risk-notice-title">{t(plain.title)}</span>
                              <span
                                className="risk-notice-code"
                                title={`Technical code: ${plain.technicalCode}`}
                              >
                                {plain.technicalCode}
                              </span>
                            </div>
                            <div>{flag.message}</div>
                          </div>
                        </div>
                      );
                    })}

                    <div className="line mt-5">
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => runAll(tx, network, true, revoked)}
                      >
                        <RefreshCw className={busy ? 'icon-sm spin' : 'icon-sm'} aria-hidden="true" />
                        <span>{t('Refresh on-chain status')}</span>
                      </button>

                    </div>
                  </div>
                )}
              </SegmentedPanel>
            )}
          </SegmentedPanel>
        </div>
      </div>

      <PanePreviewModal
        open={!!gatePreview && currentPreview === gatePreview}
        preview={gatePreview}
        title="Simulated Wallet Sign Gate (Dry-Run)"
        confirmLabel="Simulate Sign"
        cancelLabel="Close"
        onConfirm={finishDryRun}
        onCancel={() => finishDryRun()}
        onResimulate={() => void runV2(tx, network, revoked)}
      />
    </div>
  );
}
