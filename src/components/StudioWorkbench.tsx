'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Braces,
  Check,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  Eye,
  Loader2,
  Search,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import type { Entry } from '../lib/registry-fs';
import type { Sep48Spec } from '../lib/pane-core';
import { validate } from '../app/studio/validate';
import {
  TRUSTLESS_WORK_TESTNET_ESCROW_ID,
  shortContractId,
  shortWasmHash,
  stellarExpertContractUrl,
} from '../lib/display';
import { CopyButton } from './CopyButton';
import { SegmentedControl, SegmentedPanel, type SegmentedOption } from './ui/animated-background';
import { Disclosure, DisclosureContent, DisclosureTrigger } from './ui/disclosure';
import { Terminal, TerminalLine } from './ui/terminal';
import { ScrollReveal } from './ui/scroll-reveal';

type EditorMode = 'simple' | 'json';

const editorModeOptions: readonly SegmentedOption<EditorMode>[] = [
  { id: 'simple', label: 'Simple form' },
  { id: 'json', label: 'Raw JSON' },
];
const editorModeOrder = editorModeOptions.map(option => option.id);

type DescriptorField = {
  path: Array<string | number>;
  label: string;
  format?: string;
  [key: string]: unknown;
};

type DescriptorFn = {
  intent: string;
  auth?: Array<string | number>;
  fields?: DescriptorField[];
};

type ParsedDescriptor = {
  version?: number;
  wasm_hashes?: unknown;
  functions?: Record<string, unknown>;
  x_pane_meta?: Record<string, unknown>;
  [key: string]: unknown;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function getSafeFields(fn?: DescriptorFn) {
  if (!Array.isArray(fn?.fields)) return [];
  return fn.fields.flatMap((field, idx) =>
    isPlainRecord(field) && Array.isArray(field.path) &&
      field.path.every(seg => typeof seg === 'string' || typeof seg === 'number')
      ? [{ field: field as DescriptorField, idx }] : []);
}

function safeParseDescriptor(raw: string): ParsedDescriptor | null {
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return null;
    return parsed as ParsedDescriptor;
  } catch {
    return null;
  }
}

function slugifyFilename(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${slug || 'pane-label'}.json`;
}

const CHECK_META = [
  {
    layer: 1,
    label: 'Format',
    spec: '§1',
    tooltip: 'Valid JSON with no duplicate keys and printable ASCII text (§1)',
  },
  {
    layer: 2,
    label: 'Schema',
    spec: 'Appendix A',
    tooltip: 'Matches the Contract Display Descriptor JSON Schema 2020-12 (Appendix A)',
  },
  {
    layer: 3,
    label: 'Matches contract',
    spec: '§4.3',
    tooltip: 'Function names and parameter paths match the contract SEP-48 interface (§4.3)',
  },
] as const;

export function StudioWorkbench({ entries, initial, registries }: {
  entries: Entry[];
  initial: Entry;
  registries: Partial<Record<'testnet' | 'mainnet', string>>;
}) {
  const [json, setJson] = useState(initial.json);
  const [editorMode, setEditorMode] = useState<EditorMode>('simple');
  const [selectedFn, setSelectedFn] = useState<string>('');
  const [id, setId] = useState(
    initial.file === 'trustless-work-escrow.json' ? TRUSTLESS_WORK_TESTNET_ESCROW_ID : '',
  );
  const [network, setNetwork] = useState<'testnet' | 'mainnet'>('testnet');
  const [localSample, setLocalSample] = useState(false);
  const [revision, refreshValidation] = useState(0);
  const [uri, setUri] = useState('');
  const [statusNotice, setStatusNotice] = useState<{
    tone: 'good' | 'warn';
    text: string;
    detail?: string;
  } | null>(
    initial.file === 'pane-registry.json'
      ? {
          tone: 'warn',
          text: 'Select the Pane Registry sample to use its local Testnet interface, or check a live contract.',
          detail: shortWasmHash(initial.wasmHash),
        }
      : initial.file === 'trustless-work-escrow.json'
        ? {
            tone: 'warn',
            text: 'Loaded Trustless Work Escrow · Click Check contract to verify live Testnet functions.',
            detail: shortWasmHash(initial.wasmHash),
          }
        : null,
  );
  const [remote, setRemote] = useState<{ wasmHash: string; spec: Sep48Spec }>();
  const [checking, setChecking] = useState(false);
  const [report, setReport] = useState<Awaited<ReturnType<typeof validate>>>();
  const [failed, setFailed] = useState(false);

  const parsedDoc = useMemo(() => safeParseDescriptor(json), [json]);
  const safeFunctions = useMemo(() => {
    if (!parsedDoc || !isPlainRecord(parsedDoc.functions)) return {};
    const out: Record<string, DescriptorFn> = Object.create(null);
    for (const [k, v] of Object.entries(parsedDoc.functions)) {
      if (isPlainRecord(v)) {
        out[k] = v as DescriptorFn;
      }
    }
    return out;
  }, [parsedDoc]);
  const fnNames = useMemo(() => Object.keys(safeFunctions), [safeFunctions]);

  const activeFnName = fnNames.includes(selectedFn) ? selectedFn : (fnNames[0] ?? '');
  const activeFn = activeFnName ? safeFunctions[activeFnName] : undefined;
  const activeFields = useMemo(() => getSafeFields(activeFn), [activeFn]);
  const appName =
    parsedDoc && isPlainRecord(parsedDoc.x_pane_meta) && typeof parsedDoc.x_pane_meta.name === 'string'
      ? parsedDoc.x_pane_meta.name
      : '';
  const livePreviewSentence = typeof activeFn?.intent === 'string' ? activeFn.intent : '';

  const activeEntryFile = entries.find((e) => e.json === json)?.file;
  const escrowEntry = entries.find((e) => e.file === 'trustless-work-escrow.json');
  const registryEntry = entries.find((e) => e.file === 'pane-registry.json');
  const otherEntries = useMemo(() => {
    const seen = new Set<string>();
    return entries.filter((e) => {
      if (e.file === 'trustless-work-escrow.json' || e.file === 'pane-registry.json') return false;
      if (seen.has(e.file)) return false;
      seen.add(e.file);
      return true;
    });
  }, [entries]);

  function clearRemote() {
    setStatusNotice(null);
    setRemote(undefined);
    setReport(undefined);
    setLocalSample(false);
    refreshValidation(n => n + 1);
  }

  useEffect(() => {
    let active = true;
    setFailed(false);
    const timer = setTimeout(
      () =>
        validate(json, remote, localSample && network === 'testnet' && id === '')
          .then((r) => {
            if (active) setReport(r);
          })
          .catch(() => {
            if (active) setFailed(true);
          }),
      220,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [json, remote, network, id, localSample, revision]);

  function updateDescriptor(mutator: (draft: ParsedDescriptor) => void) {
    const base = safeParseDescriptor(json);
    if (!base) return;
    mutator(base);
    setReport(undefined);
    setJson(`${JSON.stringify(base, null, 2)}\n`);
  }

  async function lookup(targetId = id, targetNetwork = network, labelName?: string) {
    const trimmed = targetId.trim();
    if (!trimmed) return;
    setChecking(true);
    clearRemote();
    try {
      const res = await fetch(
        '/api/contract/' + encodeURIComponent(trimmed) + '?network=' + targetNetwork,
      );
      const data = await res.json();
      if (res.ok && (data.id !== trimmed || data.network !== targetNetwork)) {
        throw new Error('Lookup returned a different contract or network.');
      }
      if (res.ok && Array.isArray(data.spec?.functions)) {
        const fnCount = data.spec.functions.length;
        setReport(undefined);
        setRemote({ spec: data.spec, wasmHash: data.wasmHash });
        setStatusNotice({
          tone: 'good',
          text: `${labelName ? `${labelName} loaded` : 'Contract loaded'} on ${
            targetNetwork === 'mainnet' ? 'Mainnet' : 'Testnet'
          } · ${fnCount} function${fnCount === 1 ? '' : 's'} found`,
          detail: data.wasmHash ? shortWasmHash(data.wasmHash) : undefined,
        });
      } else if (res.ok && data.sep48 === 'Native SAC') {
        setStatusNotice({
          tone: 'good',
          text: 'Built-in Stellar Asset Contract (Native SAC) · Pane formats SAC calls automatically without a custom descriptor.',
        });
      } else if (res.ok && data.spec === null) {
        setStatusNotice({
          tone: 'warn',
          text: `Contract found on ${
            targetNetwork === 'mainnet' ? 'Mainnet' : 'Testnet'
          }, but SEP-48 contractspecv0 metadata is ${String(data.sep48 || 'missing or unreadable')}.`,
          detail: data.wasmHash ? shortWasmHash(data.wasmHash) : undefined,
        });
      } else {
        setStatusNotice({
          tone: 'warn',
          text: data.error || 'Could not load that contract. Check the address and network.',
        });
      }
    } catch {
      setStatusNotice({
        tone: 'warn',
        text: 'Could not reach Stellar right now. Try again in a moment.',
      });
    } finally {
      setChecking(false);
    }
  }

  function loadSampleEscrow() {
    if (escrowEntry) {
      setJson(escrowEntry.json);
      setSelectedFn('');
      setReport(undefined);
    }
    setNetwork('testnet');
    setId(TRUSTLESS_WORK_TESTNET_ESCROW_ID);
    void lookup(TRUSTLESS_WORK_TESTNET_ESCROW_ID, 'testnet', 'Trustless Work Escrow');
  }

  function loadSampleRegistry() {
    if (!registryEntry) return;
    clearRemote();
    setLocalSample(true);
    setNetwork('testnet');
    setId('');
    setJson(registryEntry.json);
    setSelectedFn('');
    setStatusNotice({
      tone: 'good',
      text: 'Loaded Pane Registry (local Testnet build · 2 functions)',
      detail: shortWasmHash(registryEntry.wasmHash),
    });
  }

  function loadOtherSample(entry: Entry) {
    clearRemote();
    setId('');
    setJson(entry.json);
    setSelectedFn('');
    setStatusNotice({
      tone: 'warn',
      text: `Loaded ${entry.name} draft · Paste its deployed contract address above to check live functions.`,
      detail: shortWasmHash(entry.wasmHash),
    });
  }

  function downloadJson() {
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = slugifyFilename(appName || activeEntryFile?.replace(/\.json$/, '') || 'pane-label');
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  const registryFlag = registries[network];
  const uriLength = new TextEncoder().encode(uri).length;
  const validUri = uri.trim().length > 0 && uriLength <= 256 && !uri.includes('\0');
  const base = `stellar contract invoke --network ${network} --id ${registryFlag} --source "$IDENTITY" -- `;
  const args = ` --curator "$CURATOR" --wasm_hash ${report?.wasmHash ?? '<wasm_hash>'}`;
  const ready = Boolean(registryFlag && !checking && !failed && report?.wasmHash && report.source && !report.issues.length);
  const quoted = `'${uri.replaceAll("'", "'\\''")}'`;

  const registerCmd = `${base}register${args} --descriptor_sha256 ${report?.hash ?? '<sha256>'} --uri ${quoted}`;
  const revokeCmd = `${base}revoke${args}`;

  return (
    <div className="page-wrap">
      <div className="page-header">
        <div>
          <h1>Label builder</h1>
          <p>
            Describe what your Stellar contract does in plain English, check it against deployed
            code, and publish it on Testnet.
          </p>
        </div>

        {registryFlag ? <a
          className="testnet-pill"
          href={stellarExpertContractUrl(registryFlag, network)}
          target="_blank"
          rel="noreferrer"
        >
          <span className="status-dot" aria-hidden="true" />
          <span>Registry · {shortContractId(registryFlag)}</span>
          <ExternalLink className="icon-xs" aria-hidden="true" />
        </a> : <span>Registry unavailable for this network</span>}
      </div>

      <div className="step-stack">
        <form
          className="panel panel-section"
          onSubmit={(e) => {
            e.preventDefault();
            void lookup();
          }}
        >
          <div className="step-header">
            <span className="step-number">1</span>
            <div>
              <h2>Choose a contract</h2>
              <p>Start with a live sample or paste any Stellar contract address or Wasm hash.</p>
            </div>
          </div>

          <div className="sample-chips" role="group" aria-label="Sample contracts">
            <span className="sample-chips-label">Samples:</span>
            {escrowEntry && (
              <button
                type="button"
                className="sample-chip"
                data-active={activeEntryFile === 'trustless-work-escrow.json' ? 'true' : undefined}
                disabled={checking}
                onClick={loadSampleEscrow}
              >
                <Sparkles className="icon-xs" aria-hidden="true" />
                <span>Trustless Work Escrow</span>
              </button>
            )}
            {registryEntry && (
              <button
                type="button"
                className="sample-chip"
                data-active={activeEntryFile === 'pane-registry.json' ? 'true' : undefined}
                disabled={checking}
                onClick={loadSampleRegistry}
              >
                <CheckCircle2 className="icon-xs" aria-hidden="true" />
                <span>Pane Registry</span>
              </button>
            )}
            {otherEntries.map((entry) => (
              <button
                key={entry.wasmHash || entry.file}
                type="button"
                className="sample-chip"
                data-active={activeEntryFile === entry.file ? 'true' : undefined}
                disabled={checking}
                onClick={() => loadOtherSample(entry)}
              >
                <span>{entry.name}</span>
              </button>
            ))}
          </div>

          <div className="lookup-row">
            <input
              id="target"
              className="text-input"
              aria-label="Contract address or Wasm hash"
              disabled={checking}
              value={id}
              placeholder="Paste C… contract address or 64-character Wasm hash"
              onChange={(e) => {
                clearRemote();
                setId(e.target.value);
              }}
            />
            <select
              className="select-input"
              aria-label="Network"
              disabled={checking}
              value={network}
              onChange={(e) => {
                clearRemote();
                setNetwork(e.target.value === 'mainnet' ? 'mainnet' : 'testnet');
              }}
            >
              <option value="testnet">Testnet</option>
              <option value="mainnet">Mainnet</option>
            </select>
            <button type="submit" className="primary" disabled={checking || !id.trim()}>
              {checking ? (
                <Loader2 className="icon-sm spin" aria-hidden="true" />
              ) : (
                <Search className="icon-sm" aria-hidden="true" />
              )}
              <span>{checking ? 'Checking…' : 'Check contract'}</span>
            </button>
          </div>

          {statusNotice && (
            <div
              role="status"
              className={`studio-status-strip ${
                statusNotice.tone === 'good'
                  ? 'studio-status-strip-good'
                  : 'studio-status-strip-warn'
              }`}
            >
              <span className="studio-inline-status-main">
                {statusNotice.tone === 'good' ? (
                  <CheckCircle2 className="icon-sm" aria-hidden="true" />
                ) : (
                  <AlertCircle className="icon-sm" aria-hidden="true" />
                )}
                <span>{statusNotice.text}</span>
              </span>
              {statusNotice.detail && (
                <code className="mono text-sm">Wasm {statusNotice.detail}</code>
              )}
            </div>
          )}
        </form>

        <ScrollReveal>
          <section className="panel panel-section">
            <div className="step-header-bar">
              <div className="step-header mb-0">
                <span className="step-number">2</span>
                <div>
                  <h2>Write the label</h2>
                  <p>
                    Edit the plain-English text wallets show to signers, or switch to Raw JSON
                    anytime.
                  </p>
                </div>
              </div>

              <SegmentedControl
                options={editorModeOptions}
                value={editorMode}
                onChange={setEditorMode}
                ariaLabel="Label editor mode"
              />
            </div>

            <SegmentedPanel activeKey={editorMode} order={editorModeOrder}>
              {editorMode === 'simple' ? (
            parsedDoc ? (
              <div className="simple-form">
                <div className="simple-form-grid">
                  <label className="form-field">
                    <span className="form-label">Contract / app name</span>
                    <input
                      className="text-input"
                      value={appName}
                      placeholder="e.g. Trustless Work Escrow"
                      onChange={(e) => {
                        const nextName = e.target.value;
                        updateDescriptor((draft) => {
                          const prevMeta = isPlainRecord(draft.x_pane_meta) ? draft.x_pane_meta : {};
                          draft.x_pane_meta = { ...prevMeta, name: nextName };
                        });
                      }}
                    />
                  </label>

                  <div className="form-field">
                    <span className="form-label">Selected function</span>
                    {fnNames.length > 0 ? (
                      <div className="fn-tabs" role="tablist" aria-label="Contract functions">
                        {fnNames.map((fn) => {
                          const active = fn === activeFnName;
                          return (
                            <button
                              key={fn}
                              type="button"
                              role="tab"
                              aria-selected={active}
                              className="fn-tab mono"
                              data-active={active ? 'true' : undefined}
                              onClick={() => setSelectedFn(fn)}
                            >
                              {fn}()
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-[14px]">
                        No functions defined yet. Switch to Raw JSON to add one.
                      </p>
                    )}
                  </div>
                </div>

                {activeFn && (
                  <div className="simple-form-grid">
                    <label className="form-field">
                      <span className="form-label">Plain-English action title (intent)</span>
                      <input
                        className="text-input"
                        value={typeof activeFn.intent === 'string' ? activeFn.intent : ''}
                        placeholder="e.g. Fund escrow"
                        onChange={(e) => {
                          const nextIntent = e.target.value;
                          updateDescriptor((draft) => {
                            if (
                              isPlainRecord(draft.functions) &&
                              isPlainRecord(draft.functions[activeFnName])
                            ) {
                              (draft.functions[activeFnName] as DescriptorFn).intent = nextIntent;
                            }
                          });
                        }}
                      />
                    </label>

                    <div className="form-field">
                      <span className="form-label">Wallet headline source</span>
                      <p className="text-[14px] text-[var(--muted)] pt-2">
                        Derived directly from <code className="mono">functions.{activeFnName}.intent</code>{' '}
                        as literal text. The wallet shows parameter values separately.
                      </p>
                    </div>
                  </div>
                )}

                {activeFn && (
                  <div className="wallet-preview-well" aria-live="polite">
                    <span className="wallet-preview-label">
                      <Eye className="icon-xs" aria-hidden="true" />
                      <span>Wallet headline</span>
                    </span>
                    <div className="wallet-preview-main">
                      <strong className="wallet-preview-sentence">{livePreviewSentence}</strong>
                      <span className="wallet-preview-meta">
                        {appName || 'Unnamed contract'} ·{' '}
                        <code className="mono">{activeFnName}()</code>
                      </span>
                    </div>
                  </div>
                )}

                {activeFields.length > 0 && (
                  <div className="field-labels-box">
                    <span className="form-label mb-2 block">Shown parameter labels</span>
                    <div className="field-labels-grid">
                      {activeFields.map(({ field, idx }) => (
                        <label key={`${activeFnName}-${idx}`} className="field-label-item">
                          <code className="mono text-sm text-[var(--muted)]">
                            {field.path.join('.')}
                          </code>
                          <input
                            className="text-input text-input-sm"
                            value={typeof field.label === 'string' ? field.label : ''}
                            aria-label={`Label for ${field.path.join('.')}`}
                            onChange={(e) => {
                              const nextLabel = e.target.value;
                              updateDescriptor((draft) => {
                                if (
                                  isPlainRecord(draft.functions) &&
                                  isPlainRecord(draft.functions[activeFnName])
                                ) {
                                  const fnObj = draft.functions[activeFnName] as DescriptorFn;
                                  const targetField = Array.isArray(fnObj.fields)
                                    ? fnObj.fields[idx]
                                    : undefined;
                                  if (isPlainRecord(targetField)) {
                                    targetField.label = nextLabel;
                                  }
                                }
                              });
                            }}
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="studio-status-strip studio-status-strip-warn mt-4">
                <span className="studio-inline-status-main">
                  <AlertCircle className="icon-sm" aria-hidden="true" />
                  <span>Your JSON has a syntax error, so Simple form cannot parse it yet.</span>
                </span>
                <button type="button" className="secondary" onClick={() => setEditorMode('json')}>
                  Fix in Raw JSON
                </button>
              </div>
            )
          ) : (
            <div className="mt-4">
              <div className="line mb-2">
                <span className="section-heading">
                  <Braces className="icon-sm" aria-hidden="true" />
                  <span>Raw descriptor JSON</span>
                </span>
                <CopyButton value={json} label="Copy JSON" />
              </div>

              <textarea
                className="code-textarea h-[360px]"
                aria-label="Label JSON editor"
                spellCheck={false}
                value={json}
                onChange={(e) => {
                  setReport(undefined);
                  setJson(e.target.value);
                }}
              />
            </div>
          )}
            </SegmentedPanel>

          {/* Compact 3-check live bar */}
          <div className="checks-section" aria-live="polite">
            <div className="checks-bar">
              {CHECK_META.map((check) => {
                const issues = report?.issues.filter((i) => i.layer === check.layer) ?? [];
                const blocked = report?.issues.some((i) => i.layer < check.layer) ?? false;
                const unavailable = failed && !report;
                const waiting = !unavailable && (!report || blocked || (check.layer === 3 && !report.source));
                const passed = !unavailable && !issues.length && !waiting;
                const stateClass = issues.length || unavailable
                  ? 'check-item-bad'
                  : passed
                    ? 'check-item-good'
                    : 'check-item-muted';

                return (
                  <div key={check.label} className={`check-item ${stateClass}`} title={check.tooltip}>
                    <span className="inline-flex shrink-0" aria-hidden="true">
                      {passed ? (
                        <Check className="icon-xs" />
                      ) : issues.length || unavailable ? (
                        <X className="icon-xs" />
                      ) : (
                        <Clock className="icon-xs" />
                      )}
                    </span>
                    <span className="check-pill-label">{check.label}</span>
                    <span className="check-pill-state">
                      {unavailable
                        ? 'Unavailable'
                        : issues.length
                          ? 'Fix needed'
                          : passed
                            ? check.layer === 3 && report?.source
                              ? report.source
                              : 'OK'
                            : 'Waiting'}
                    </span>
                    <span className="check-pill-spec">{check.spec}</span>
                  </div>
                );
              })}
            </div>

            {failed && (
              <p className="mt-2 text-[14px] text-[var(--bad-ink)]">
                Validation unavailable right now. Edit any field to retry.
              </p>
            )}

            {report && report.issues.length > 0 && (
              <div className="mt-3 grid gap-2">
                {report.issues.map((issue, idx) => (
                  <div key={`${issue.code}-${idx}`} className="risk-notice tone-bad mt-0">
                    <ShieldAlert className="icon-sm mt-0.5 shrink-0" aria-hidden="true" />
                    <div className="risk-notice-body">
                      <strong className="mono">{issue.code}</strong>{' '}
                      {issue.path && <span className="mono">{issue.path} </span>}
                      {issue.message}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {report && (
              <div className="fingerprint-row">
                <span className="text-[14px] text-[var(--muted)]">
                  SHA-256 fingerprint:{' '}
                  <code className="mono text-[var(--ink)]">{shortWasmHash(report.hash)}</code>
                </span>
                <CopyButton value={report.hash} label="Copy full SHA-256" />
              </div>
            )}
          </div>
        </section>
        </ScrollReveal>

        <ScrollReveal delay={0.04}>
          <section className="panel">
          <div className="panel-section">
            <div className="step-header">
              <span className="step-number">3</span>
              <div>
                <h2>Publish on {network === 'testnet' ? 'Testnet' : 'Mainnet'}</h2>
                <p>Review the target and descriptor before registering a label.</p>
              </div>
            </div>

            <ol className="publish-checklist">
              <li className="publish-item">
                <div className="publish-item-head">
                  <span className="publish-item-title">1. Download or copy the JSON file</span>
                  <div className="flex items-center gap-2 flex-wrap">
                    <button type="button" className="secondary" onClick={downloadJson}>
                      <Download className="icon-sm" aria-hidden="true" />
                      <span>Download .json</span>
                    </button>
                    <CopyButton value={json} label="Copy JSON file" />
                  </div>
                </div>
              </li>

              <li className="publish-item">
                <label className="block">
                  <span className="publish-item-title block mb-2">
                    2. Host it at a public URL and paste it below
                  </span>
                  <input
                    className="text-input"
                    value={uri}
                    placeholder="https://raw.githubusercontent.com/your-org/repo/main/label.json"
                    onChange={(e) => setUri(e.target.value)}
                  />
                </label>
              </li>

              <li className="publish-item">
                <span className="publish-item-title block mb-2">
                  3. Run this command in your terminal
                </span>
                {ready && validUri ? (
                  <Terminal
                    title={`register · ${network}`}
                    copyValue={registerCmd}
                    copyLabel="Copy register command"
                  >
                    <TerminalLine>{registerCmd}</TerminalLine>
                  </Terminal>
                ) : (
                  <div className="studio-status-strip studio-status-strip-warn mt-1">
                    <span className="studio-inline-status-main">
                      <Clock className="icon-sm" aria-hidden="true" />
                      <span>
                        {ready ? 'Enter a nonempty URI of at most 256 UTF-8 bytes.' :
                          'Choose a configured registry and pass all three descriptor checks.'}
                      </span>
                    </span>
                  </div>
                )}
              </li>
            </ol>
          </div>

          {ready && (
            <Disclosure>
              <DisclosureTrigger>
                <ShieldAlert className="icon-sm text-[var(--bad-ink)]" aria-hidden="true" />
                <span>Need to withdraw this label later? View revoke command</span>
              </DisclosureTrigger>
              <DisclosureContent>
                <p className="mb-3 text-[14px]">
                  Run this command with the same curator identity to immediately revoke the label on{' '}
                  {network === 'testnet' ? 'Testnet' : 'Mainnet'}.
                </p>
                <Terminal
                  title={`revoke · ${network}`}
                  copyValue={revokeCmd}
                  copyLabel="Copy revoke command"
                >
                  <TerminalLine>{revokeCmd}</TerminalLine>
                </Terminal>
              </DisclosureContent>
            </Disclosure>
          )}
        </section>
        </ScrollReveal>
      </div>
    </div>
  );
}
