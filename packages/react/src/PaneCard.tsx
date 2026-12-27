import type { CSSProperties, ReactElement } from 'react';
import type {
  BalanceDelta,
  DecodedRawArg,
  PanePreview,
  PaneStatus,
  PaneWarning,
  SimulatedAuthNode,
} from '@pane/core';

export interface PaneCardProps {
  preview: PanePreview;
  className?: string;
  style?: CSSProperties;
  defaultRawExpanded?: boolean;
}

interface StatusTheme {
  label: string;
  accent: string;
  bg: string;
  border: string;
  badgeBg: string;
  badgeText: string;
  bannerBg: string;
  bannerText: string;
}

const STATUS_THEMES: Readonly<Record<PaneStatus, StatusTheme>> = {
  verified: {
    label: 'Verified',
    accent: '#059669',
    bg: '#ffffff',
    border: '#6ee7b7',
    badgeBg: '#d1fae5',
    badgeText: '#065f46',
    bannerBg: '#ecfdf5',
    bannerText: '#065f46',
  },
  unverified: {
    label: 'Unverified',
    accent: '#b45309',
    bg: '#ffffff',
    border: '#fcd34d',
    badgeBg: '#fef3c7',
    badgeText: '#92400e',
    bannerBg: '#fffbeb',
    bannerText: '#92400e',
  },
  stale: {
    label: 'Stale',
    accent: '#d97706',
    bg: '#ffffff',
    border: '#fbbf24',
    badgeBg: '#fef3c7',
    badgeText: '#92400e',
    bannerBg: '#fffbeb',
    bannerText: '#92400e',
  },
  intent_mismatch: {
    label: 'Intent Mismatch',
    accent: '#be123c',
    bg: '#ffffff',
    border: '#fda4af',
    badgeBg: '#ffe4e6',
    badgeText: '#9f1239',
    bannerBg: '#fff1f2',
    bannerText: '#881337',
  },
  revoked: {
    label: 'Revoked',
    accent: '#9f1239',
    bg: '#ffffff',
    border: '#fb7185',
    badgeBg: '#ffe4e6',
    badgeText: '#881337',
    bannerBg: '#fff1f2',
    bannerText: '#881337',
  },
};

const FONT_SANS =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const FONT_MONO =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';

function truncateMiddle(value: string, head = 8, tail = 6): string {
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}...${value.slice(-tail)}`;
}

function formatDeltaText(sc: BalanceDelta): string {
  if (sc.formattedDelta) return sc.formattedDelta;
  const sign = sc.delta >= 0n ? '+' : '';
  return `${sign}${sc.delta.toString(10)} ${sc.asset}`;
}

function renderCredentials(entries: PanePreview['raw']['operations'][number]['authEntries']) {
  return entries.map((entry, index) => (
    <div key={index}>
      Original credentials · {entry.credentialsKind} · {entry.authorizer ?? 'unknown authorizer'}
      {entry.signatureExpirationLedger !== undefined && ` · expires #${entry.signatureExpirationLedger}`}
      {renderInvocationArgs(entry.rootInvocation)}
    </div>
  ));
}

function renderInvocationArgs(node: PanePreview['raw']['operations'][number]['authEntries'][number]['rootInvocation']): ReactElement {
  return <div style={{ paddingLeft: 8, overflowWrap: 'anywhere' }}>
    {node.contractId} · {node.functionName ?? node.functionType}
    {node.args.map(arg => <div key={arg.index}>arg[{arg.index}] ({arg.scValType}) {arg.rawValue}</div>)}
    {node.subInvocations.map((child, i) => <div key={i}>{renderInvocationArgs(child)}</div>)}
  </div>;
}

function extractAttestedWasmHash(preview: PanePreview): string | undefined {
  for (const w of preview.warnings) {
    const expected = w.details?.expectedWasmHash;
    if (typeof expected === 'string' && expected.length > 0) {
      return expected;
    }
  }
  return undefined;
}

function renderBalanceDeltas(stateChanges: BalanceDelta[]): ReactElement {
  return (
    <div className="pane-card__section" style={{ marginTop: 12 }}>
      <div
        className="pane-card__section-title"
        style={{
          fontSize: 12,
          fontWeight: 600,
          textTransform: 'uppercase',
          letterSpacing: '0.04em',
          color: '#475569',
          marginBottom: 6,
        }}
      >
        Balance Deltas
      </div>
      {stateChanges.length === 0 ? (
        <div style={{ fontSize: 13, color: '#64748b' }}>No balance changes simulated.</div>
      ) : (
        <ul
          className="pane-card__deltas"
          style={{
            listStyle: 'none',
            margin: 0,
            padding: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          {stateChanges.map((sc, idx) => {
            const isOutflow = sc.delta < 0n;
            const deltaColor = isOutflow ? '#be123c' : sc.delta > 0n ? '#047857' : '#475569';
            return (
              <li
                key={`${sc.account}-${sc.asset}-${idx}`}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 12,
                  padding: '6px 10px',
                  borderRadius: 6,
                  backgroundColor: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  fontSize: 13,
                }}
              >
                <span
                  title={sc.account}
                  style={{ fontFamily: FONT_MONO, color: '#334155', fontSize: 12 }}
                >
                  {truncateMiddle(sc.account)}
                </span>
                <span style={{ fontFamily: FONT_MONO, fontWeight: 600, color: deltaColor }}>
                  {formatDeltaText(sc)}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function renderAuthNode(node: SimulatedAuthNode, idx: number): ReactElement {
  const fnLabel = node.functionName ?? node.functionType;
  const contractLabel = node.contractId ? truncateMiddle(node.contractId) : 'host';
  return (
    <li
      key={`${node.contractId ?? 'host'}-${fnLabel}-${idx}`}
      style={{
        marginTop: 4,
        paddingLeft: node.depth > 0 ? 12 : 0,
        borderLeft: node.depth > 0 ? '2px solid #cbd5e1' : 'none',
      }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 6,
          fontSize: 12,
          fontFamily: FONT_MONO,
          color: '#1e293b',
        }}
      >
        <span style={{ fontWeight: 600 }}>{fnLabel}</span>
        <span title={node.contractId} style={{ color: '#64748b' }}>
          ({contractLabel})
        </span>
        {node.isPrivileged && (
          <span
            style={{
              fontSize: 11,
              fontFamily: FONT_SANS,
              fontWeight: 600,
              padding: '1px 6px',
              borderRadius: 999,
              backgroundColor: '#ffe4e6',
              color: '#9f1239',
            }}
          >
            Privileged
          </span>
        )}
        {node.depth === 0 && <span>
          {node.authorizer ?? 'Unknown authorizer'}
          {node.signatureExpirationLedger !== undefined && ` · expires #${node.signatureExpirationLedger}`}
        </span>}
        {node.args.map(arg => <span key={arg.index} style={{ overflowWrap: 'anywhere' }}>
          arg[{arg.index}] ({arg.scValType}) {arg.rawValue}
        </span>)}
        {!node.isDeclared && (
          <span
            style={{
              fontSize: 11,
              fontFamily: FONT_SANS,
              fontWeight: 600,
              padding: '1px 6px',
              borderRadius: 999,
              backgroundColor: '#fef3c7',
              color: '#92400e',
            }}
          >
            Undeclared
          </span>
        )}
      </div>
      {node.subInvocations.length > 0 && (
        <ul style={{ listStyle: 'none', margin: '4px 0 0 0', padding: 0 }}>
          {node.subInvocations.map((child, childIdx) => renderAuthNode(child, childIdx))}
        </ul>
      )}
    </li>
  );
}

function renderAuthTree(authTree: SimulatedAuthNode[]): ReactElement {
  return (
    <div className="pane-card__section" style={{ marginTop: 12 }}>
      <div
        className="pane-card__section-title"
        style={{
          fontSize: 12,
          fontWeight: 600,
          textTransform: 'uppercase',
          letterSpacing: '0.04em',
          color: '#475569',
          marginBottom: 6,
        }}
      >
        Authorization Tree
      </div>
      {authTree.length === 0 ? (
        <div style={{ fontSize: 13, color: '#64748b' }}>No sub-invocations recorded.</div>
      ) : (
        <ul
          className="pane-card__auth-tree"
          style={{
            listStyle: 'none',
            margin: 0,
            padding: '8px 10px',
            borderRadius: 6,
            backgroundColor: '#f8fafc',
            border: '1px solid #e2e8f0',
          }}
        >
          {authTree.map((node, idx) => renderAuthNode(node, idx))}
        </ul>
      )}
    </div>
  );
}

function renderRawInvocationBlock(preview: PanePreview): ReactElement {
  const { operations, skippedOperations, preimageAuth } = preview.raw;
  return <>
    {operations.map(op => <div key={op.operationIndex} style={{ overflowWrap: 'anywhere' }}>
      Operation #{op.operationIndex} · Source {op.effectiveSource}
      {renderInvocation(preview, op.contractId, op.functionName, op.args)}
      {renderCredentials(op.authEntries)}
    </div>)}
    {skippedOperations?.map(op => <div key={op.operationIndex}>
      Unsupported operation #{op.operationIndex} · {op.kind} · {op.reason}
      {renderCredentials(op.authEntries ?? [])}
    </div>)}
    {!operations.length && preimageAuth && renderInvocationArgs(preimageAuth.invocation)}
    {!operations.length && !preimageAuth && renderInvocation(preview, preview.intent.contractId, preview.intent.functionName, [])}
  </>;
}

function renderInvocation(preview: PanePreview, contractId: string | undefined, functionName: string | undefined, rawArgs: DecodedRawArg[]): ReactElement {
  return (
    <div
      className="pane-card__raw-block"
      style={{
        marginTop: 8,
        padding: '10px 12px',
        borderRadius: 6,
        backgroundColor: '#f8fafc',
        border: '1px solid #e2e8f0',
        fontFamily: FONT_MONO,
        fontSize: 12,
        color: '#334155',
      }}
    >
      {contractId && (
        <div style={{ marginBottom: 4 }}>
          <strong style={{ color: '#0f172a' }}>Contract:</strong>{' '}
          <span title={contractId}>{contractId}</span>
        </div>
      )}
      {functionName && (
        <div style={{ marginBottom: 4 }}>
          <strong style={{ color: '#0f172a' }}>Function:</strong> {functionName}
        </div>
      )}
      {preview.effectiveWasmHash && (
        <div style={{ marginBottom: 4 }}>
          <strong style={{ color: '#0f172a' }}>Wasm Hash:</strong>{' '}
          <span title={preview.effectiveWasmHash}>{truncateMiddle(preview.effectiveWasmHash, 10, 8)}</span>
        </div>
      )}
      {preview.manifestHash && (
        <div style={{ marginBottom: 4 }}>
          <strong style={{ color: '#0f172a' }}>Manifest Hash:</strong>{' '}
          <span title={preview.manifestHash}>{truncateMiddle(preview.manifestHash, 10, 8)}</span>
        </div>
      )}
      <div>
        <strong style={{ color: '#0f172a' }}>Arguments ({rawArgs.length}):</strong>
        {rawArgs.length === 0 ? (
          <span style={{ color: '#64748b' }}> none</span>
        ) : (
          <ul style={{ listStyle: 'none', margin: '4px 0 0 0', padding: 0 }}>
            {rawArgs.map((arg) => (
              <li key={arg.index} style={{ marginTop: 2, wordBreak: 'break-all' }}>
                {arg.name ?? `arg[${arg.index}]`} ({arg.scValType}): {arg.rawValue}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function renderWarnings(warnings: PaneWarning[], emphasizeContradictions: boolean): ReactElement | null {
  if (warnings.length === 0) return null;
  return (
    <div className="pane-card__warnings" style={{ marginTop: 12 }}>
      <div
        style={{
          fontSize: 12,
          fontWeight: 600,
          textTransform: 'uppercase',
          letterSpacing: '0.04em',
          color: emphasizeContradictions ? '#9f1239' : '#475569',
          marginBottom: 6,
        }}
      >
        {emphasizeContradictions ? 'Contradiction Warnings' : 'Warnings'}
      </div>
      <ul
        style={{
          listStyle: 'none',
          margin: 0,
          padding: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}
      >
        {warnings.map((w, idx) => {
          const isHigh = w.severity === 'HIGH' || emphasizeContradictions;
          return (
            <li
              key={`${w.code}-${idx}`}
              style={{
                padding: '8px 10px',
                borderRadius: 6,
                backgroundColor: isHigh ? '#fff1f2' : '#fffbeb',
                border: `1px solid ${isHigh ? '#fda4af' : '#fcd34d'}`,
                color: isHigh ? '#881337' : '#92400e',
                fontSize: 12.5,
                lineHeight: 1.4,
              }}
            >
              <strong style={{ fontFamily: FONT_MONO }}>[{w.code}]</strong> {w.message}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Drop-in 5-state clear-signing preview card (`verified`, `unverified`, `stale`,
 * `intent_mismatch`, `revoked`). Strictly falls back to raw simulation/invocation
 * details for all non-verified states.
 */
export function PaneCard({
  preview,
  className,
  style,
  defaultRawExpanded = false,
}: PaneCardProps): ReactElement {
  const theme = STATUS_THEMES[preview.status];
  const quorum = preview.quorumReport;
  const beacon = preview.beacon;

  const attestedHash = extractAttestedWasmHash(preview);
  const liveHash = preview.effectiveWasmHash ?? beacon?.resolvedWasmHash;

  const rootClassName = [
    'pane-card',
    `pane-card--${preview.status}`,
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <section
      className={rootClassName}
      data-pane-status={preview.status}
      style={{
        fontFamily: FONT_SANS,
        backgroundColor: theme.bg,
        border: `1px solid ${theme.border}`,
        borderTop: `4px solid ${theme.accent}`,
        borderRadius: 10,
        padding: 16,
        color: '#0f172a',
        boxSizing: 'border-box',
        ...style,
      }}
    >
      {/* Header: status badge, quorum/beacon badges, latestLedger */}
      <header
        className="pane-card__header"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 8,
          marginBottom: 12,
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          <span
            className="pane-card__status-badge"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              padding: '3px 10px',
              borderRadius: 999,
              fontSize: 12,
              fontWeight: 700,
              backgroundColor: theme.badgeBg,
              color: theme.badgeText,
            }}
          >
            {theme.label}
          </span>

          {preview.status === 'verified' && quorum && (
            <span
              className="pane-card__quorum-badge"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '3px 8px',
                borderRadius: 999,
                fontSize: 11.5,
                fontWeight: 600,
                backgroundColor: '#f0fdf4',
                color: '#166534',
                border: '1px solid #bbf7d0',
              }}
            >
              {quorum.verifiedCount}-of-{quorum.totalCurators} Quorum
            </span>
          )}

          {preview.status === 'verified' && !quorum && preview.upgradeability === 'stellar_asset' && (
            <span
              className="pane-card__sac-badge"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '3px 8px',
                borderRadius: 999,
                fontSize: 11.5,
                fontWeight: 600,
                backgroundColor: '#f0fdf4',
                color: '#166534',
                border: '1px solid #bbf7d0',
              }}
            >
              Built-in SAC
            </span>
          )}

          {beacon && (
            <span
              className="pane-card__beacon-badge"
              title={`Owner: ${beacon.executableOwner} • Tag: ${beacon.tag}`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '3px 8px',
                borderRadius: 999,
                fontSize: 11.5,
                fontWeight: 600,
                backgroundColor: '#fef3c7',
                color: '#92400e',
                border: '1px solid #fde68a',
              }}
            >
              CAP-85 Beacon ({beacon.tag})
            </span>
          )}
        </div>

        {preview.latestLedger !== undefined && (
          <span
            className="pane-card__ledger"
            style={{
              fontFamily: FONT_MONO,
              fontSize: 12,
              color: '#475569',
            }}
          >
            Ledger #{preview.latestLedger}
          </span>
        )}
      </header>

      {/* STATE 1: VERIFIED */}
      {preview.status === 'verified' && (
        <div className="pane-card__body pane-card__body--verified">
          <h3
            className="pane-card__headline"
            style={{ margin: '0 0 10px 0', fontSize: 16, fontWeight: 700, color: '#0f172a' }}
          >
            {preview.intent.headline}
          </h3>

          {preview.intent.fields.length > 0 && (
            <dl
              className="pane-card__fields"
              style={{
                margin: 0,
                display: 'grid',
                gridTemplateColumns: 'minmax(110px, auto) 1fr',
                gap: '6px 12px',
                padding: '10px 12px',
                borderRadius: 8,
                backgroundColor: '#f0fdf4',
                border: '1px solid #bbf7d0',
                fontSize: 13,
              }}
            >
              {preview.intent.fields.map((field, idx) => (
                <div key={`${field.label}-${idx}`} style={{ display: 'contents' }}>
                  <dt style={{ fontWeight: 600, color: '#166534' }}>{field.label}</dt>
                  <dd
                    style={{
                      margin: 0,
                      fontFamily: FONT_MONO,
                      color: '#0f172a',
                      wordBreak: 'break-all',
                    }}
                  >
                    {field.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}

          {Boolean(preview.intent.omittedParameterCount && preview.intent.omittedParameterCount > 0) && (
            <div style={{ marginTop: 8, fontSize: 12, color: '#475569' }}>
              {preview.intent.omittedParameterCount} parameter(s) omitted from summary — inspect raw details below.
            </div>
          )}

          {renderBalanceDeltas(preview.stateChanges)}
          {renderWarnings(preview.warnings, false)}

          <details
            className="pane-card__raw-details"
            open={defaultRawExpanded || undefined}
            style={{ marginTop: 12 }}
          >
            <summary
              style={{
                cursor: 'pointer',
                fontSize: 12.5,
                fontWeight: 600,
                color: '#334155',
                userSelect: 'none',
              }}
            >
              Raw transaction details
            </summary>
            {renderRawInvocationBlock(preview)}
            {renderAuthTree(preview.authTree)}
          </details>
        </div>
      )}

      {/* STATE 2: UNVERIFIED */}
      {preview.status === 'unverified' && (
        <div className="pane-card__body pane-card__body--unverified">
          <div
            className="pane-card__banner"
            style={{
              padding: '10px 12px',
              borderRadius: 8,
              backgroundColor: theme.bannerBg,
              border: `1px solid ${theme.border}`,
              color: theme.bannerText,
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            Verification incomplete. Showing raw evidence.
            {preview.simulation && <div>{preview.simulation.ok ? 'Simulation completed' : 'Simulation failed'} {preview.simulation.error}</div>}
            {quorum && <div>Registry quorum · {quorum.status} ({quorum.verifiedCount}/{quorum.threshold})</div>}
          </div>

          {renderBalanceDeltas(preview.stateChanges)}
          {renderAuthTree(preview.authTree)}
          {renderRawInvocationBlock(preview)}
          {renderWarnings(preview.warnings, false)}
        </div>
      )}

      {/* STATE 3: STALE */}
      {preview.status === 'stale' && (
        <div className="pane-card__body pane-card__body--stale">
          <div
            className="pane-card__banner"
            style={{
              padding: '10px 12px',
              borderRadius: 8,
              backgroundColor: theme.bannerBg,
              border: `1px solid ${theme.border}`,
              color: theme.bannerText,
              fontSize: 13,
            }}
          >
            <div style={{ fontWeight: 700, marginBottom: 4 }}>
              {preview.warnings.find(w => w.code.startsWith('STALE'))?.message ?? 'Stale evidence. Descriptor withheld.'}
            </div>
            {attestedHash && liveHash && attestedHash !== liveHash && <div
              className="pane-card__drift"
              style={{ fontFamily: FONT_MONO, fontSize: 12, wordBreak: 'break-all' }}
            >
              Drift:{' '}
              <span title={attestedHash ?? 'attested'}>
                {attestedHash ? truncateMiddle(attestedHash, 8, 6) : 'attested'}
              </span>{' '}
              {'->'}{' '}
              <span title={liveHash ?? 'live'}>
                {liveHash ? truncateMiddle(liveHash, 8, 6) : 'live'}
              </span>
            </div>}
            {beacon && (
              <div style={{ marginTop: 4, fontSize: 12 }}>
                CAP-85 Fleet Beacon owner:{' '}
                <span style={{ fontFamily: FONT_MONO }}>{truncateMiddle(beacon.executableOwner)}</span>
              </div>
            )}
          </div>

          {renderBalanceDeltas(preview.stateChanges)}
          {renderAuthTree(preview.authTree)}
          {renderRawInvocationBlock(preview)}
          {renderWarnings(preview.warnings, false)}
        </div>
      )}

      {/* STATE 4: INTENT MISMATCH */}
      {preview.status === 'intent_mismatch' && (
        <div className="pane-card__body pane-card__body--intent_mismatch">
          <div
            className="pane-card__banner"
            style={{
              padding: '10px 12px',
              borderRadius: 8,
              backgroundColor: theme.bannerBg,
              border: `1px solid ${theme.border}`,
              color: theme.bannerText,
              fontSize: 13,
              fontWeight: 700,
            }}
          >
            Simulation contradicts declared intent — signing should be blocked.
          </div>

          {renderWarnings(preview.warnings, true)}

          {preview.simulation && preview.simulation.unexpectedCalls.length > 0 && (
            <div className="pane-card__section" style={{ marginTop: 12 }}>
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  textTransform: 'uppercase',
                  letterSpacing: '0.04em',
                  color: '#9f1239',
                  marginBottom: 6,
                }}
              >
                Unexpected Calls
              </div>
              <ul
                style={{
                  listStyle: 'none',
                  margin: 0,
                  padding: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                {preview.simulation.unexpectedCalls.map((call, idx) => (
                  <li
                    key={`${call.contractId ?? 'host'}-${call.functionName}-${idx}`}
                    style={{
                      padding: '6px 10px',
                      borderRadius: 6,
                      backgroundColor: '#fff1f2',
                      border: '1px solid #fecdd3',
                      fontFamily: FONT_MONO,
                      fontSize: 12,
                      color: '#881337',
                    }}
                  >
                    <strong>{call.functionName}</strong>
                    {call.contractId ? ` on ${truncateMiddle(call.contractId)}` : ''} — {call.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {renderBalanceDeltas(preview.stateChanges)}
          {renderAuthTree(preview.authTree)}
          {renderRawInvocationBlock(preview)}
        </div>
      )}

      {/* STATE 5: REVOKED (raw fallback only) */}
      {preview.status === 'revoked' && (
        <div className="pane-card__body pane-card__body--revoked">
          <div
            className="pane-card__banner"
            style={{
              padding: '10px 12px',
              borderRadius: 8,
              backgroundColor: theme.bannerBg,
              border: `1px solid ${theme.border}`,
              color: theme.bannerText,
              fontSize: 13,
            }}
          >
            <div style={{ fontWeight: 700 }}>
              Descriptor attestation revoked — raw fallback only.
            </div>
            {(quorum?.revokingCurator || quorum?.revokingLedger !== undefined) && (
              <div
                className="pane-card__revocation-meta"
                style={{ marginTop: 6, fontSize: 12, fontFamily: FONT_MONO, wordBreak: 'break-all' }}
              >
                {quorum?.revokingCurator && (
                  <div>Revoking curator: {quorum.revokingCurator}</div>
                )}
                {quorum?.revokingLedger !== undefined && (
                  <div>Revoked at ledger: #{quorum.revokingLedger}</div>
                )}
              </div>
            )}
          </div>

          {renderWarnings(preview.warnings, true)}
          {renderBalanceDeltas(preview.stateChanges)}
          {renderAuthTree(preview.authTree)}
          {renderRawInvocationBlock(preview)}
        </div>
      )}
    </section>
  );
}
