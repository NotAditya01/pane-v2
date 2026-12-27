import type { CSSProperties, ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { isPreviewApprovable, isPreviewFresh, PREVIEW_MAX_AGE_SECONDS, requiresRestoration } from '@pane/core';
import type { PanePreview, PanePreviewStatus } from '@pane/core';
import { PaneCard } from './PaneCard.js';

export const DEFAULT_STALE_AFTER_SECONDS = PREVIEW_MAX_AGE_SECONDS;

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
  const [, tick] = useState(0);
  useEffect(() => {
    if (!open || !preview) return;
    const timer = setInterval(() => tick(t => t + 1), 1000);
    return () => clearInterval(timer);
  }, [open, preview]);
  if (!open) return null;

  const limit = Math.min(staleAfterSeconds, DEFAULT_STALE_AFTER_SECONDS);
  const isBlocked = preview && (preview.status !== 'verified' || blockOn?.includes(preview.status));
  const hasRestorePreamble = preview && requiresRestoration(preview);
  const age = preview ? Math.max(ageSeconds, Math.floor((Date.now() - Date.parse(preview.checkedAt)) / 1000)) : 0;
  const isAgedOut = preview && (!isPreviewFresh(preview, limit) || !Number.isFinite(age) ||
    ageSeconds < 0 || age >= limit);
  const needsResimulate = Boolean(isAgedOut || hasRestorePreamble);
  const confirmDisabled = loading || !!error || !preview || needsResimulate ||
    !isPreviewApprovable(preview, blockOn);

  const freshnessText = !Number.isFinite(age) ? 'Freshness unknown' : preview
    ? preview.simulation?.ok && !preview.simulation.offlinePreimage && preview.simulation.latestLedger > 0
      ? `Simulated at ledger #${preview.simulation.latestLedger} • ${age}s ago`
      : `Checked • ${age}s ago`
    : loading
      ? 'Simulating transaction...'
      : 'No preview available';

  const handleConfirmClick = () => {
    if (!confirmDisabled && preview && isPreviewFresh(preview, limit) && isPreviewApprovable(preview, blockOn)) {
      onConfirm(preview);
    }
  };

  return (
    <div
      className={['pane-modal-backdrop', className].filter(Boolean).join(' ')}
      role="dialog"
      aria-modal="true"
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onCancel();
        } else if (event.key === 'Tab') {
          const focusable = event.currentTarget.querySelectorAll<HTMLElement>(
            '[tabindex="0"], summary, button:enabled, a[href]',
          );
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (event.target === (event.shiftKey ? first : last)) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
          }
        }
      }}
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
          display: 'flex',
          flexDirection: 'column',
          width: '100%',
          maxWidth: 540,
          maxHeight: 'min(90vh, 100%)',
          overflowY: 'auto',
          overflowWrap: 'anywhere',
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

        <div
          className="pane-modal__body"
          role="region"
          aria-label="Transaction preview"
          tabIndex={0}
          style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}
        >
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
        </div>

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
                : 'Preview expired or freshness unknown. Re-simulate before signing.'}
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
            flexShrink: 0,
            flexWrap: 'wrap',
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
            autoFocus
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
