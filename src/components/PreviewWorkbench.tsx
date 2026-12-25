'use client';

import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Braces,
  CircleCheck,
  CodeXml,
  ExternalLink,
  Globe2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  Wallet,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Address, Networks, xdr } from '@stellar/stellar-sdk';
import { PaneCard, PanePreviewModal } from '@pane/react';
import { languages, translate, type Lang } from '../lib/i18n';
import {
  buildContractInstanceLedgerKey,
  buildRegistryRevokedHashKey,
  createGuardedSigner,
  hexToBytes,
  isInfiniteAllowance,
  PaneBlockedError,
  type DescribeResult,
  type DescribedField,
  type DescribedInvocation,
  type PanePreview,
  type RiskFlag,
  type SorobanRpcClient,
} from '../lib/pane-core';
import {
  PANE_TESTNET_REGISTRY_ID,
  formatReflectorUsdDisplay,
  formatRiskFlagPlain,
  shortContractId,
  stellarExpertContractUrl,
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
import { ScrollReveal } from './ui/scroll-reveal';

const EASE: [number, number, number, number] = [0.16, 1, 0.3, 1];

type ViewMode = 'plain' | 'v2';

const viewModeOptions: readonly SegmentedOption<ViewMode>[] = [
  { id: 'plain', label: 'Plain-English view' },
  { id: 'v2', label: 'v2 Clear-Signing Card' },
];
const viewModeOrder: readonly ViewMode[] = ['plain', 'v2'];

const presets = [
  ['Verified contract call', 'Active, verified label', 'good'],
  ['Unlimited token access', 'Flags open-ended USDC spending', 'warn'],
  ['Hidden extra action', 'Catches a sneaky nested call', 'warn'],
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
  | { kind: 'cancelled'; reason: string }
  | { kind: 'error'; message: string };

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
  try {
    if (!isInfiniteAllowance(BigInt(rawTrimmed))) return false;
  } catch {
    return false;
  }
  const matchingFlags = riskFlags.filter((f) => f.code === 'INFINITE_ALLOWANCE');
  if (matchingFlags.length === 0) return false;
  return matchingFlags.some((f) => {
    const flagContract = f.details?.contractId;
    if (typeof flagContract === 'string' && flagContract !== call.contractId) {
      return false;
    }
    return true;
  });
}

function buildSimulatedGateRpcClient(
  preview: PanePreview,
  registryId: string,
): {
  rpcClient: SorobanRpcClient;
  manifest?: { version: 1; wasm_hashes: string[]; functions: Record<string, { intent: string }> };
  curators?: string[];
  registryContractId?: string;
  skipSimulation: boolean;
} {
  const primaryContractId =
    preview.raw.operations[0]?.contractId ??
    preview.raw.preimageAuth?.invocation.contractId ??
    preview.intent.contractId;
  const primaryFn =
    preview.raw.operations[0]?.functionName ??
    preview.raw.preimageAuth?.invocation.functionName ??
    preview.intent.functionName ??
    'invoke';

  if (preview.status === 'revoked' && primaryContractId && preview.effectiveWasmHash) {
    const wasmHash = preview.effectiveWasmHash;
    const revokingCurator = preview.quorumReport?.revokingCurator;
    const manifestDoc = {
      version: 1 as const,
      wasm_hashes: [wasmHash],
      functions: {
        [primaryFn]: { intent: preview.intent.headline || `Call ${primaryFn}` },
      },
    };
    const instanceKey = buildContractInstanceLedgerKey(primaryContractId);
    const instanceData = xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: Address.fromString(primaryContractId).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(hexToBytes(wasmHash)),
            storage: [],
          }),
        ),
      }),
    );

    const entriesMap = new Map<string, string>();
    entriesMap.set(instanceKey.toXdr('base64'), instanceData.toXdr('base64'));

    const curators = revokingCurator ? [revokingCurator] : undefined;
    const effectiveRegistryId = registryId || primaryContractId;

    const rpcClient: SorobanRpcClient = {
      rpcUrl: 'fixture://pane-sign-gate',
      async getLedgerEntries(keys) {
        const entries = [];
        const byKey = new Map();
        for (const k of keys) {
          const b64 = k.toXdr('base64');
          const matchedXdr = entriesMap.get(b64);
          if (matchedXdr) {
            const item = { key: b64, xdr: matchedXdr, lastModifiedLedgerSeq: 1 };
            entries.push(item);
            byKey.set(b64, item);
            continue;
          }
          // Match any RevokedHash lookup for the revoking curator during simulated dry-run
          if (
            revokingCurator &&
            k.type === 'contractData' &&
            k.contractData.key.type === 'scvVec' &&
            k.contractData.key.vec?.[0]?.type === 'scvSymbol' &&
            k.contractData.key.vec[0].sym.toString() === 'RevokedHash'
          ) {
            const revokedEntry = xdr.LedgerEntryData.contractData(
              new xdr.ContractDataEntry({
                ext: xdr.ExtensionPoint.v0(),
                contract: Address.fromString(effectiveRegistryId).toScAddress(),
                key: k.contractData.key,
                durability: xdr.ContractDataDurability.persistent,
                val: xdr.ScVal.scvBool(true),
              }),
            );
            const item = { key: b64, xdr: revokedEntry.toXdr('base64'), lastModifiedLedgerSeq: 1 };
            entries.push(item);
            byKey.set(b64, item);
          }
        }
        return { latestLedger: 1, minLedger: 1, entries, byKey };
      },
      async simulateTransaction() {
        return { latestLedger: 1, results: [], events: [], stateChanges: [] };
      },
    };

    // Keep buildRegistryRevokedHashKey referenced for structural parity
    void buildRegistryRevokedHashKey;

    return {
      rpcClient,
      manifest: manifestDoc,
      curators,
      registryContractId: effectiveRegistryId,
      skipSimulation: true,
    };
  }

  if (preview.status === 'intent_mismatch' && primaryContractId) {
    const unexpectedAuth = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(primaryContractId).toScAddress(),
            functionName: 'set_admin',
            args: [],
          }),
        ),
        subInvocations: [],
      }),
    }).toXdr('base64');

    const rpcClient: SorobanRpcClient = {
      rpcUrl: 'fixture://pane-sign-gate',
      async getLedgerEntries() {
        return { latestLedger: 1, minLedger: 1, entries: [], byKey: new Map() };
      },
      async simulateTransaction() {
        return {
          latestLedger: 1,
          minResourceFee: '100',
          results: [{ auth: [unexpectedAuth], xdr: xdr.ScVal.scvVoid().toXdr('base64') }],
          events: [],
          stateChanges: [],
        };
      },
    };
    return { rpcClient, skipSimulation: false };
  }

  const rpcClient: SorobanRpcClient = {
    rpcUrl: 'fixture://pane-sign-gate',
    async getLedgerEntries() {
      return { latestLedger: 1, minLedger: 1, entries: [], byKey: new Map() };
    },
    async simulateTransaction() {
      return {
        latestLedger: 1,
        minResourceFee: '100',
        results: [{ auth: [], xdr: xdr.ScVal.scvVoid().toXdr('base64') }],
        events: [],
        stateChanges: [],
      };
    },
  };
  return { rpcClient, skipSimulation: true };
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
  const [viewMode, setViewMode] = useState<ViewMode>('plain');
  const t = (s: string) => translate(lang, s);
  const [tx, setTx] = useState(demos[safeInitial]!);
  const [network, setNetwork] = useState<'testnet' | 'mainnet'>('testnet');
  const [revoked, setRevoked] = useState(false);
  const [result, setResult] = useState<DescribeResult>();
  const [v2Result, setV2Result] = useState<V2Envelope>();
  const [error, setError] = useState('');
  const [v2Error, setV2Error] = useState('');
  const [busy, setBusy] = useState(false);
  const [v2Busy, setV2Busy] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);

  const [gateModalOpen, setGateModalOpen] = useState(false);
  const [gateModalPreview, setGateModalPreview] = useState<PanePreview | null>(null);
  const [gateBusy, setGateBusy] = useState(false);
  const [gateOutcome, setGateOutcome] = useState<SignGateOutcome | null>(null);
  const gateDecisionRef = useRef<((approved: boolean) => void) | null>(null);

  const current = useRef(0);
  const v2Current = useRef(0);

  const selected = network === 'testnet' ? demos.indexOf(tx.replace(/\s/g, '')) : -1;
  const resultKey = `${selected}-${network}-${revoked}-${result?.trust?.state ?? 'none'}-${getResultKey(result)}`;

  function closeGateModal(decision?: boolean) {
    setGateModalOpen(false);
    const resolver = gateDecisionRef.current;
    gateDecisionRef.current = null;
    if (resolver && decision !== undefined) {
      resolver(decision);
    }
  }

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
    closeGateModal(false);
  }

  async function runV1(txXdr: string, net: 'testnet' | 'mainnet', skipCache = false, demoRevoked = false) {
    const id = ++current.current;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/describe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ txXdr, network: net, skipCache, demoRevoked }),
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

  async function runV2(txXdr: string, net: 'testnet' | 'mainnet', demoRevoked = false) {
    const id = ++v2Current.current;
    setV2Busy(true);
    setV2Error('');
    try {
      const response = await fetch('/api/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ txXdr, network: net, demoRevoked }),
      });
      const text = await response.text();
      if (v2Current.current === id) {
        if (response.ok) {
          setV2Result(parsePanePreview<V2Envelope>(text));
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
  ) {
    setGateOutcome(null);
    void runV1(txXdr, net, skipCache, demoRevoked);
    if (includeV2) {
      void runV2(txXdr, net, demoRevoked);
    }
  }

  useEffect(() => {
    const nextTx = demos[safeInitial]!;
    reset();
    setTx(nextTx);
    setNetwork('testnet');
    setRevoked(false);
    void runV1(nextTx, 'testnet', false, false);
    if (viewMode === 'v2') {
      void runV2(nextTx, 'testnet', false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [demos, safeInitial]);

  async function handleTrySignGate() {
    if (!v2Result?.preview || gateBusy) return;
    const activePreview = v2Result.preview;
    setGateBusy(true);
    setGateOutcome(null);

    const networkPassphrase = network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET;
    const simulatedGate = buildSimulatedGateRpcClient(activePreview, PANE_TESTNET_REGISTRY_ID);

    // Explicitly simulated dry-run wallet signer: zero real keys, zero signatures, zero broadcasts.
    const simulatedWalletSign = async (signedXdr: string) => ({
      simulated: true as const,
      txPreview: `${signedXdr.slice(0, 20)}…${signedXdr.slice(-12)}`,
    });

    const guardedSign = createGuardedSigner(simulatedWalletSign, {
      networkPassphrase,
      rpcClient: simulatedGate.rpcClient,
      manifest: simulatedGate.manifest,
      curators: simulatedGate.curators,
      registryContractId: simulatedGate.registryContractId,
      skipWasmInspect: true,
      skipSimulation: simulatedGate.skipSimulation,
      onPreview: async () =>
        new Promise<boolean>((resolve) => {
          gateDecisionRef.current = resolve;
          setGateModalPreview(activePreview);
          setGateModalOpen(true);
        }),
    });

    try {
      const signed = await guardedSign(tx.replace(/\s/g, ''));
      setGateOutcome({ kind: 'approved', txPreview: signed.txPreview });
    } catch (err) {
      if (err instanceof PaneBlockedError) {
        if (err.reason === 'cancelled') {
          setGateOutcome({
            kind: 'cancelled',
            reason: 'Simulated signing cancelled before reaching the wallet signer.',
          });
        } else {
          setGateOutcome({
            kind: 'blocked',
            status: activePreview.status,
            reason: err.reason,
          });
          setGateModalPreview(activePreview);
          setGateModalOpen(true);
        }
      } else {
        setGateOutcome({
          kind: 'error',
          message: err instanceof Error ? err.message : 'Sign gate check failed.',
        });
      }
    } finally {
      setGateBusy(false);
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

  const verdictTone: 'good' | 'warn' | 'bad' | 'neutral' = isRevokedOrMismatch
    ? 'bad'
    : hasInfiniteAllowance || hasAuthMismatch
      ? 'warn'
      : result?.trust?.state === 'TRUSTED_ATTESTATION'
        ? 'good'
        : 'neutral';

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
    <div className="page-wrap" lang={lang.toLowerCase()}>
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
          <SegmentedControl
            options={languageOptions}
            value={lang}
            onChange={setLang}
            ariaLabel={t('Display language')}
          />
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
              runAll(demos[i]!, 'testnet', true, false);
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

      {/* Primary Answer First: Signing Sheet */}
      <ScrollReveal>
        <div className="panel" aria-live="polite">
          <SegmentedPanel activeKey={viewMode} order={viewModeOrder}>
            {viewMode === 'v2' ? (
              <div className="panel-section">
                {selected >= 0 && (
                  <div className="fixture-strip">
                    <span>
                      <strong>{t('Sample transaction')}</strong> ·{' '}
                      {t('Simulated demo fixture (mocked registry state)')}
                    </span>
                    <a
                      href={stellarExpertContractUrl(PANE_TESTNET_REGISTRY_ID, 'testnet')}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <span className="mono">{shortContractId(PANE_TESTNET_REGISTRY_ID)}</span>
                      <ExternalLink className="icon-xs" aria-hidden="true" />
                    </a>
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
                  <div className="grid gap-4">
                    <PaneCard preview={v2Result.preview} />

                    <div className="line pt-2 border-t border-[var(--border)]">
                      <div className="flex items-center gap-2 flex-wrap">
                        <button
                          type="button"
                          className="primary"
                          disabled={gateBusy || v2Busy}
                          onClick={() => void handleTrySignGate()}
                        >
                          <Wallet className="icon-sm" aria-hidden="true" />
                          <span>Try Wallet Sign Gate</span>
                        </button>
                        <span className="text-[14px] text-[var(--muted)]">
                          Simulated dry-run via <code className="mono">createGuardedSigner()</code> —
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
                              Signing blocked by PaneBlockedError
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
                            Guarded signer passed the preview gate for{' '}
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

                    {gateOutcome?.kind === 'error' && (
                      <div role="alert" className="risk-notice tone-bad mt-0">
                        <ShieldAlert className="icon-sm mt-0.5 shrink-0" aria-hidden="true" />
                        <div className="risk-notice-body">{gateOutcome.message}</div>
                      </div>
                    )}
                  </div>
                ) : (
                  <p>{t('Run preview to inspect the transaction.')}</p>
                )}
              </div>
            ) : (
              <SegmentedPanel activeKey={lang} order={languages}>
                <div className={`verdict-banner tone-${verdictTone}`}>
                  <span className="verdict-banner-left">
                    {verdictTone === 'good' && <ShieldCheck className="icon-md" aria-hidden="true" />}
                    {verdictTone === 'warn' && <TriangleAlert className="icon-md" aria-hidden="true" />}
                    {verdictTone === 'bad' && <ShieldAlert className="icon-md" aria-hidden="true" />}
                    {verdictTone === 'neutral' && <CodeXml className="icon-md" aria-hidden="true" />}
                    <span>{verdictLabel}</span>
                  </span>

                  {result && !!calls?.length && (
                    <TrustBadge
                      state={result.trust?.state}
                      sac={calls.every((c) => c.isSacBuiltIn)}
                      translate={t}
                    />
                  )}
                </div>

                <div className="panel-section">
                  {selected >= 0 && (
                    <div className="fixture-strip">
                      <span>
                        <strong>{t('Sample transaction')}</strong> ·{' '}
                        {t('Simulated demo fixture (mocked registry state)')}
                      </span>
                      <a
                        href={stellarExpertContractUrl(PANE_TESTNET_REGISTRY_ID, 'testnet')}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <span className="mono">{shortContractId(PANE_TESTNET_REGISTRY_ID)}</span>
                        <ExternalLink className="icon-xs" aria-hidden="true" />
                      </a>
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

                            {call.omittedParameterCount > 0 && (
                              <p className="mt-3 text-[14px]">
                                {call.omittedParameterCount} extra argument(s) hidden from summary.
                                Open raw XDR below to inspect.
                              </p>
                            )}
                          </div>
                        ))}
                      </motion.div>
                    ) : (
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
                    )}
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

                      {!rawOpen && (
                        <button
                          type="button"
                          className="inline-link"
                          onClick={() => setRawOpen(true)}
                        >
                          <span>{t('Paste your own transaction XDR')}</span>
                          <ArrowRight className="icon-xs" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </SegmentedPanel>
            )}
          </SegmentedPanel>

          {/* Progressive Disclosure: Raw XDR input, decoded ScVal args & Auth tree */}
          <Disclosure open={rawOpen} onOpenChange={setRawOpen}>
            <DisclosureTrigger>
              <CodeXml className="icon-sm text-[var(--accent-ink)]" aria-hidden="true" />
              <span>{t('View raw XDR & auth tree')}</span>
            </DisclosureTrigger>
            <DisclosureContent>
              <div className="grid gap-6">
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
        </div>
      </ScrollReveal>

      <PanePreviewModal
        open={gateModalOpen}
        preview={gateModalPreview}
        title="Simulated Wallet Sign Gate (Dry-Run)"
        confirmLabel="Simulate Sign"
        cancelLabel="Close"
        onConfirm={() => closeGateModal(true)}
        onCancel={() => closeGateModal(false)}
      />
    </div>
  );
}
