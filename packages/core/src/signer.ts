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
] as const;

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
  const blockList = new Set<PanePreviewStatus>(options.blockOn ?? DEFAULT_BLOCK_ON);

  return async function guardedSign(xdr: string, opts?: TOpts): Promise<TRes> {
    const preview = await buildPreview({
      xdr,
      networkPassphrase: options.networkPassphrase,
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
      currentLedger: options.currentLedger,
      distantExpiryLedgers: options.distantExpiryLedgers,
    });

    if (blockList.has(preview.status)) {
      throw new PaneBlockedError(preview);
    }

    if (options.onPreview) {
      const approved = await options.onPreview(preview);
      if (approved === false) {
        throw new PaneBlockedError(preview, 'cancelled');
      }
    }

    if (arguments.length >= 2) {
      return await signFn(xdr, opts);
    }
    return await signFn(xdr);
  };
}
