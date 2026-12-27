'use client';

import { Shield, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { TrustState } from '../lib/pane-core';

const TRUST_LABELS: Record<TrustState, string> = {
  TRUSTED_ATTESTATION: 'Descriptor digest matched · rotation unchecked',
  REVOKED_DESCRIPTOR: 'Label revoked',
  DESCRIPTOR_HASH_MISMATCH: 'Label hash mismatch',
  ATTESTED_UNTRUSTED_CURATOR: 'Unverified curator',
  UNATTESTED_DESCRIPTOR: 'No on-chain label',
};

export function TrustBadge({
  state,
  sac,
  translate = (s: string) => s,
}: {
  state?: TrustState;
  sac: boolean;
  translate?: (s: string) => string;
}) {
  const danger = !sac && (state === 'REVOKED_DESCRIPTOR' || state === 'DESCRIPTOR_HASH_MISMATCH');

  const rawLabel = sac
    ? 'Built-in Stellar token'
    : state
      ? TRUST_LABELS[state] ?? state
      : 'Trust unchecked';

  const toneClass = danger ? 'tone-bad' : 'tone-neutral';

  return (
    <span className={`status-pill ${toneClass}`} title={sac ? 'Built-in Stellar token (SAC)' : state}>
      {danger ? (
        <ShieldAlert className="icon-xs" aria-hidden="true" />
      ) : sac ? (
        <ShieldCheck className="icon-xs" aria-hidden="true" />
      ) : (
        <Shield className="icon-xs" aria-hidden="true" />
      )}
      <span>{translate(rawLabel)}</span>
    </span>
  );
}
