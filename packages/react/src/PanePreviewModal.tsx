import type { CSSProperties, ReactElement } from 'react';
import { DEFAULT_BLOCK_ON } from '@pane/core';
import type { PanePreview, PanePreviewStatus } from '@pane/core';
import { PaneCard } from './PaneCard.js';

export const DEFAULT_STALE_AFTER_SECONDS = 30;

export interface PanePreviewModalProps {
  open?: boolean;
  preview: PanePreview | null;
  loading?: boolean;
  error?: Error | null;
  ageSeconds?: number;
  staleAfterSeconds?: number;
  blockOn?: PanePreviewStatus[];
  title?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  resimulateLabel?: string;
  className?: string;
  style?: CSSProperties;
  onConfirm: (preview: PanePreview) => void;
  onCancel: () => void;
  onResimulate?: () => void;
}

const FONT_SANS =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const FONT_MONO =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';

/**
 * Drop-in clear-signing gate modal wrapping `<PaneCard>`.
 * Enforces `blockOn` policy on the Confirm button, surfaces TOCTOU simulation age,
 * and prompts the user to Re-simulate on staleness or `RESTORE_PREAMBLE`.
 */
export function PanePreviewModal({
  open = true,
  preview,
  loading = false,
  error = null,
  ageSeconds = 0,
  staleAfterSeconds = DEFAULT_STALE_AFTER_SECONDS,
  blockOn,
  title = 'Review Transaction',
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  resimulateLabel = 'Re-simulate',
  className,
  style,
  onConfirm,
  onCancel,
  onResimulate,
}: PanePreviewModalProps): ReactElement | null {
  if (!open) return null;

  const effectiveBlockOn = blockOn ?? DEFAULT_BLOCK_ON;
  const isBlocked = preview ? effectiveBlockOn.includes(preview.status) : false;
  const confirmDisabled = loading || !preview || isBlocked;

  const hasRestorePreamble = Boolean(
    preview?.warnings.some(
      (w) => w.code === 'RESTORE_PREAMBLE' || w.code === 'RESTORE_PREAMBLE_REQUIRED',
    ) || preview?.simulation?.restorePreamble,
  );
  const isAgedOut = Boolean(preview && ageSeconds >= staleAfterSeconds);
  const needsResimulate = Boolean(preview && (isAgedOut || hasRestorePreamble));

  const freshnessText = preview
    ? preview.latestLedger !== undefined
      ? `Simulated at ledger #${preview.latestLedger} • ${ageSeconds}s ago`
      : `Checked • ${ageSeconds}s ago`
    : loading
      ? 'Simulating transaction...'
      : 'No preview available';

  const handleConfirmClick = () => {
    if (!confirmDisabled && preview) {
      onConfirm(preview);
    }
  };

  return (
    <div
      className={['pane-modal-backdrop', className].filter(Boolean).join(' ')}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        backgroundColor: 'rgba(15, 23, 42, 0.55)',
        fontFamily: FONT_SANS,
        ...style,
      }}
    >
      <div
        className="pane-modal"
        style={{
          width: '100%',
          maxWidth: 540,
          maxHeight: '90vh',
          overflowY: 'auto',
          backgroundColor: '#ffffff',
          borderRadius: 12,
          boxShadow: '0 20px 45px rgba(15, 23, 42, 0.25)',
          padding: 20,
          boxSizing: 'border-box',
          color: '#0f172a',
        }}
      >
        <div
          className="pane-modal__header"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            marginBottom: 12,
          }}
        >
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: '#0f172a' }}>
            {title}
          </h2>
          <span
            className="pane-modal__freshness"
            style={{
              fontFamily: FONT_MONO,
              fontSize: 12,
              color: needsResimulate ? '#b45309' : '#475569',
            }}
          >
            {freshnessText}
          </span>
        </div>

        {error && (
          <div
            role="alert"
            className="pane-modal__error"
            style={{
              marginBottom: 12,
              padding: '10px 12px',
              borderRadius: 8,
              backgroundColor: '#fff1f2',
              border: '1px solid #fda4af',
              color: '#881337',
              fontSize: 13,
            }}
          >
            Preview failed: {error.message}
          </div>
        )}

        {loading && !preview && (
          <div
            className="pane-modal__loading"
            style={{
              padding: '24px 16px',
              textAlign: 'center',
              fontSize: 14,
              color: '#475569',
              backgroundColor: '#f8fafc',
              borderRadius: 8,
              border: '1px solid #e2e8f0',
            }}
          >
            Verifying descriptor and simulating transaction...
          </div>
        )}

        {preview && <PaneCard preview={preview} />}

        {needsResimulate && (
          <div
            className="pane-modal__resimulate-prompt"
            role="status"
            style={{
              marginTop: 12,
              padding: '10px 12px',
              borderRadius: 8,
              backgroundColor: '#fffbeb',
              border: '1px solid #fcd34d',
              color: '#92400e',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 12,
              fontSize: 13,
            }}
          >
            <span>
              {hasRestorePreamble
                ? 'Archived state requires restoration (RESTORE_PREAMBLE). Re-simulate before signing.'
                : `Simulation is ${ageSeconds}s old. Re-simulate to refresh ledger state before signing.`}
            </span>
            <button
              type="button"
              className="pane-modal__resimulate-btn"
              onClick={onResimulate}
              disabled={!onResimulate || loading}
              style={{
                flexShrink: 0,
                padding: '6px 12px',
                borderRadius: 6,
                border: '1px solid #d97706',
                backgroundColor: '#fef3c7',
                color: '#92400e',
                fontWeight: 600,
                fontSize: 12.5,
                cursor: !onResimulate || loading ? 'not-allowed' : 'pointer',
              }}
            >
              {resimulateLabel}
            </button>
          </div>
        )}

        {isBlocked && preview && (
          <div
            className="pane-modal__blocked-notice"
            style={{
              marginTop: 12,
              fontSize: 12.5,
              color: '#9f1239',
              fontWeight: 600,
            }}
          >
            Signing is disabled for status &ldquo;{preview.status}&rdquo;.
          </div>
        )}

        <div
          className="pane-modal__actions"
          style={{
            marginTop: 16,
            display: 'flex',
            justifyContent: 'flex-end',
            alignItems: 'center',
            gap: 10,
          }}
        >
          {onResimulate && !needsResimulate && (
            <button
              type="button"
              className="pane-modal__refresh-btn"
              onClick={onResimulate}
              disabled={loading}
              style={{
                marginRight: 'auto',
                padding: '8px 12px',
                borderRadius: 8,
                border: '1px solid #cbd5e1',
                backgroundColor: '#ffffff',
                color: '#334155',
                fontSize: 13,
                fontWeight: 600,
                cursor: loading ? 'not-allowed' : 'pointer',
              }}
            >
              {resimulateLabel}
            </button>
          )}

          <button
            type="button"
            className="pane-modal__cancel-btn"
            onClick={onCancel}
            style={{
              padding: '8px 14px',
              borderRadius: 8,
              border: '1px solid #cbd5e1',
              backgroundColor: '#ffffff',
              color: '#0f172a',
              fontSize: 13.5,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {cancelLabel}
          </button>

          <button
            type="button"
            className="pane-modal__confirm-btn"
            onClick={handleConfirmClick}
            disabled={confirmDisabled}
            style={{
              padding: '8px 16px',
              borderRadius: 8,
              border: 'none',
              backgroundColor: confirmDisabled ? '#cbd5e1' : '#059669',
              color: confirmDisabled ? '#64748b' : '#ffffff',
              fontSize: 13.5,
              fontWeight: 600,
              cursor: confirmDisabled ? 'not-allowed' : 'pointer',
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
