'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { cn } from '../lib/cn';

export function CopyButton({
  value,
  label = 'Copy',
  variant = 'default',
}: {
  value: string;
  label?: string;
  variant?: 'default' | 'dark';
}) {
  const [status, setStatus] = useState('');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copied = status === 'Copied';

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  return (
    <button
      type="button"
      className={cn('copy', variant === 'dark' && 'copy-dark')}
      data-copied={copied ? 'true' : undefined}
      data-error={status === 'Failed' ? 'true' : undefined}
      title={label}
      aria-label={label}
      onClick={async () => {
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        try {
          await navigator.clipboard.writeText(value);
          setStatus('Copied');
        } catch {
          setStatus('Failed');
        }
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setStatus('');
        }, 1600);
      }}
    >
      {copied ? (
        <Check className="icon-xs" aria-hidden="true" />
      ) : (
        <Copy className="icon-xs" aria-hidden="true" />
      )}
      <span aria-live="polite" className={status ? undefined : 'sr-only'}>
        {status}
      </span>
    </button>
  );
}
