import { useCallback, useEffect, useMemo, useState } from 'react';
import { buildPreview } from '@pane/core';
import type {
  DescriptorDocument,
  PanePreview,
  SorobanRpcClient,
} from '@pane/core';

export interface UsePanePreviewOptions {
  xdr: string | null;
  networkPassphrase: string;
  rpcUrl?: string;
  rpcClient?: SorobanRpcClient;
  fetchFn?: typeof fetch;
  /** Optional stable identity for inline services. Change whenever their network or behavior changes. */
  serviceKey?: string;
  manifest?: string | DescriptorDocument;
  registryUrl?: string;
  curators?: string[];
  quorum?: number;
  registryContractId?: string;
  skipSimulation?: boolean;
  skipWasmInspect?: boolean;
  extraSacAssets?: Array<{ code: string; issuer?: string; isNative?: boolean }>;
  currentLedger?: number;
  distantExpiryLedgers?: number;
  enabled?: boolean;
}

export interface UsePanePreviewResult {
  preview: PanePreview | null;
  loading: boolean;
  error: Error | null;
  refresh: () => void;
  ageSeconds: number;
}

function computeAgeSeconds(checkedAt?: string): number {
  if (!checkedAt) return 0;
  const parsed = Date.parse(checkedAt);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.floor((Date.now() - parsed) / 1000));
}

function createAbortAwareFetch(
  baseFetch: typeof fetch | undefined,
  signal: AbortSignal,
): typeof fetch | undefined {
  const fn = baseFetch ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined);
  if (!fn) return undefined;
  return (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.signal) {
      return fn(input, init);
    }
    return fn(input, { ...init, signal });
  };
}

/**
 * React hook wrapping `@pane/core`'s `buildPreview()` with cancellation safety
 * and live TOCTOU freshness tracking (`ageSeconds`).
 */
export function usePanePreview(options: UsePanePreviewOptions): UsePanePreviewResult {
  const { enabled = true, xdr, rpcClient, fetchFn, serviceKey, ...inputs } = options;
  const [refreshTick, setRefreshTick] = useState(0);
  const refresh = useCallback(() => setRefreshTick(t => t + 1), []);

  // Snapshot value options (including inline arrays) separately from services.
  // Key the result during render, so a previous success is never exposed while
  // waiting for effect cleanup, even across A -> B -> A or disable -> enable.
  const invalidQuorum = inputs.quorum !== undefined &&
    (!Number.isSafeInteger(inputs.quorum) || inputs.quorum < 1);
  const key = invalidQuorum ? '' : JSON.stringify(inputs);
  const request = useMemo(() => enabled && xdr && key ? {
    ...JSON.parse(key) as typeof inputs, xdr, rpcClient, fetchFn,
  } : null, [enabled, xdr, key, serviceKey, serviceKey === undefined ? rpcClient : null,
    serviceKey === undefined ? fetchFn : null, refreshTick]);
  const [result, setResult] = useState<{
    request: typeof request;
    preview: PanePreview | null;
    error: Error | null;
  } | null>(null);

  useEffect(() => {
    setResult(null);
    if (!request) return;
    let cancelled = false;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    buildPreview({
      ...request,
      fetchFn: controller ? createAbortAwareFetch(request.fetchFn, controller.signal) : request.fetchFn,
    }).then(
      preview => {
        if (!cancelled) setResult({ request, preview, error: null });
      },
      reason => {
        const error = reason instanceof Error ? reason : new Error(String(reason));
        if (!cancelled) setResult({ request, error, preview: null });
      },
    );
    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [request]);

  const current = result?.request === request ? result : null;
  const preview = current?.preview ?? null;
  const [, tick] = useState(0);
  useEffect(() => {
    if (!preview) return;
    const timer = setInterval(() => tick(t => t + 1), 1000);
    return () => clearInterval(timer);
  }, [preview]);

  return {
    preview,
    loading: Boolean(request && !current),
    error: enabled && xdr && invalidQuorum
      ? new RangeError('Quorum must be a positive safe integer.')
      : current?.error ?? null,
    refresh,
    ageSeconds: computeAgeSeconds(preview?.checkedAt),
  };
}
