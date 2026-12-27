import { buildPreview } from './preview.js';
import type {
  DescriptorDocument,
  PanePreview,
  PaneStatus,
  PaneWarning,
  RiskSeverity,
  SorobanRpcClient,
} from './types.js';

export type PanePreviewStatus = PaneStatus;

export const DEFAULT_BLOCK_ON: readonly PanePreviewStatus[] = [
  'intent_mismatch',
  'revoked',
  'stale',
  'unverified',
] as const;

export const PREVIEW_MAX_AGE_SECONDS = 30;

export function requiresRestoration(preview: PanePreview): boolean {
  return Boolean(preview.simulation?.restorePreamble) || preview.warnings.some(
    w => w.code === 'RESTORE_PREAMBLE' || w.code === 'RESTORE_PREAMBLE_REQUIRED',
  );
}

/** Always check wall time again at the point of consent, including after an async prompt. */
export function isPreviewFresh(preview: PanePreview, limit = PREVIEW_MAX_AGE_SECONDS): boolean {
  const now = Date.now();
  const elapsed = now - Date.parse(preview.checkedAt);
  const { maxTime, maxLedger } = preview.raw;
  const ledger = preview.latestLedger;
  const expired = (bound?: number) => bound !== undefined &&
    (!Number.isSafeInteger(bound) || !Number.isSafeInteger(ledger) || !ledger || ledger < 0 || ledger >= bound);
  return Number.isFinite(limit) && elapsed >= 0 &&
    elapsed < Math.min(limit, PREVIEW_MAX_AGE_SECONDS) * 1000 &&
    (maxTime === undefined || (/^\d+$/.test(maxTime) && BigInt(Math.floor(now / 1000)) < BigInt(maxTime))) &&
    !expired(maxLedger) &&
    !preview.authTree.some(root => expired(root.signatureExpirationLedger)) &&
    !preview.raw.operations.some(op => op.authEntries.some(entry => expired(entry.signatureExpirationLedger)));
}

export function isPreviewApprovable(preview: PanePreview, blockOn: readonly PaneStatus[] = []): boolean {
  return preview.status === 'verified' && !blockOn.includes(preview.status) &&
    preview.intent.mode === 'described' && !requiresRestoration(preview) && isPreviewFresh(preview);
}

// Preserve typed XDR, including non-display arguments, across the approval callback.
function approvalSnapshot(preview: PanePreview): string {
  return JSON.stringify(preview, function (key, value) {
    if (key === 'scVal' && typeof this[key]?.toXdr === 'function') return this[key].toXdr('base64');
    return typeof value === 'bigint' ? value.toString() : value;
  });
}

const SEVERITY_RANK: Readonly<Record<RiskSeverity, number>> = {
  HIGH: 3,
  MEDIUM: 2,
  INFO: 1,
};

function selectHighestSeverityWarning(warnings: readonly PaneWarning[]): PaneWarning | undefined {
  let best: PaneWarning | undefined;
  let bestRank = 0;
  for (const warning of warnings) {
    const rank = SEVERITY_RANK[warning.severity] ?? 0;
    if (rank > bestRank) {
      best = warning;
      bestRank = rank;
    }
  }
  return best;
}

function defaultBlockReason(preview: PanePreview): string {
  const topWarning = selectHighestSeverityWarning(preview.warnings);
  if (topWarning) {
    return `[${topWarning.code}] ${topWarning.message}`;
  }
  if (preview.status === 'revoked') {
    const curator = preview.quorumReport?.revokingCurator;
    const ledger = preview.quorumReport?.revokingLedger;
    if (curator) {
      return `Descriptor attestation revoked by ${curator}${ledger !== undefined ? ` at ledger #${ledger}` : ''}.`;
    }
    return 'Descriptor attestation has been revoked.';
  }
  if (preview.status === 'intent_mismatch') {
    return 'Simulated transaction effects contradict the declared intent.';
  }
  if (preview.status === 'stale') {
    return 'Contract executable or attestation snapshot is stale.';
  }
  if (preview.status === 'unverified') {
    return 'Transaction lacks a verified clear-signing attestation.';
  }
  return `Signing blocked by policy for status "${preview.status}".`;
}

/**
 * Thrown by `createGuardedSigner` when a transaction preview hits a blocked status
 * or is rejected by `onPreview`.
 */
export class PaneBlockedError extends Error {
  readonly code = 'PANE_BLOCKED' as const;
  readonly preview: PanePreview;
  readonly reason: string;

  constructor(preview: PanePreview, reason?: string) {
    const resolvedReason = reason ?? defaultBlockReason(preview);
    const message =
      reason === 'cancelled'
        ? `Signing cancelled by user (status: ${preview.status}).`
        : `Pane blocked signing (status: ${preview.status}): ${resolvedReason}`;
    super(message);
    this.name = 'PaneBlockedError';
    this.preview = preview;
    this.reason = resolvedReason;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface GuardedSignerOptions {
  networkPassphrase: string;
  rpcUrl?: string;
  rpcClient?: SorobanRpcClient;
  fetchFn?: typeof fetch;
  registryUrl?: string;
  manifest?: string | DescriptorDocument;
  curators?: string[];
  quorum?: number;
  registryContractId?: string;
  blockOn?: PanePreviewStatus[];
  onPreview?: (preview: PanePreview) => boolean | void | Promise<boolean | void>;
  skipSimulation?: boolean;
  skipWasmInspect?: boolean;
  extraSacAssets?: Array<{ code: string; issuer?: string; isNative?: boolean }>;
  currentLedger?: number;
  distantExpiryLedgers?: number;
}

export type SignTransactionFn<TOpts = unknown, TRes = unknown> = (
  xdr: string,
  opts?: TOpts,
) => Promise<TRes> | TRes;

export type GuardedSigner<TOpts = unknown, TRes = unknown> = (
  xdr: string,
  opts?: TOpts,
) => Promise<TRes>;

/**
 * Wraps any Stellar wallet signing function (Freighter, Varial SDK, Stellar Wallets Kit)
 * with mandatory Pane v2 clear-signing verification prior to signing.
 */
export function createGuardedSigner<TOpts = unknown, TRes = unknown>(
  signFn: SignTransactionFn<TOpts, TRes>,
  options: GuardedSignerOptions,
): GuardedSigner<TOpts, TRes> {
  const blockOn = [...(options.blockOn ?? [])];
  const { networkPassphrase, onPreview } = options;

  return async function guardedSign(xdr: string, opts?: TOpts): Promise<TRes> {
    const wallet = opts as { networkPassphrase?: string; address?: string } | undefined;
    const currentLedger = options.currentLedger;
    const address = wallet?.address;
    const network = wallet?.networkPassphrase;
    const preview = await buildPreview({
      xdr,
      networkPassphrase,
      rpcUrl: options.rpcUrl,
      rpcClient: options.rpcClient,
      fetchFn: options.fetchFn,
      registryUrl: options.registryUrl,
      manifest: options.manifest,
      curators: options.curators,
      quorum: options.quorum,
      registryContractId: options.registryContractId,
      skipSimulation: options.skipSimulation,
      skipWasmInspect: options.skipWasmInspect,
      extraSacAssets: options.extraSacAssets,
      currentLedger,
      distantExpiryLedgers: options.distantExpiryLedgers,
    });

    function checkApprovalInputs() {
      if (!isPreviewApprovable(preview, blockOn)) throw new PaneBlockedError(preview);
      if (options.currentLedger !== currentLedger) {
        throw new PaneBlockedError(preview, 'Ledger changed during approval. Re-simulate before signing.');
      }
      if (!networkPassphrase || options.networkPassphrase !== networkPassphrase ||
          (network !== undefined && network !== networkPassphrase) ||
          wallet?.networkPassphrase !== network || wallet?.address !== address) {
        throw new PaneBlockedError(preview, 'Wallet inputs do not match the preview.');
      }
    }

    checkApprovalInputs();
    const snapshot = approvalSnapshot(preview);
    if (!onPreview || (await onPreview(preview)) !== true) {
      throw new PaneBlockedError(preview, 'cancelled');
    }
    if (snapshot !== approvalSnapshot(preview)) {
      throw new PaneBlockedError(preview, 'Preview changed during approval.');
    }
    checkApprovalInputs();

    if (arguments.length >= 2) {
      return await signFn(xdr, opts);
    }
    return await signFn(xdr);
  };
}
