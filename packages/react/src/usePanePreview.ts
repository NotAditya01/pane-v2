import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  const {
    xdr,
    networkPassphrase,
    rpcUrl,
    rpcClient,
    fetchFn,
    manifest,
    registryUrl,
    curators,
    quorum,
    registryContractId,
    skipSimulation,
    skipWasmInspect,
    extraSacAssets,
    currentLedger,
    distantExpiryLedgers,
    enabled = true,
  } = options;

  const [preview, setPreview] = useState<PanePreview | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<Error | null>(null);
  const [ageSeconds, setAgeSeconds] = useState<number>(0);
  const [refreshTick, setRefreshTick] = useState<number>(0);

  const requestIdRef = useRef<number>(0);

  // Stabilize array/object dependencies so inline literals do not trigger infinite loops.
  const curatorsKey = useMemo(() => (curators ? curators.join('\u0000') : ''), [curators]);
  const manifestKey = useMemo(() => {
    if (!manifest) return '';
    return typeof manifest === 'string' ? manifest : JSON.stringify(manifest);
  }, [manifest]);
  const extraSacKey = useMemo(
    () => (extraSacAssets ? JSON.stringify(extraSacAssets) : ''),
    [extraSacAssets],
  );

  const latestRef = useRef({
    manifest,
    curators,
    extraSacAssets,
    rpcClient,
    fetchFn,
  });
  latestRef.current = {
    manifest,
    curators,
    extraSacAssets,
    rpcClient,
    fetchFn,
  };

  const refresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!enabled || !xdr) {
      requestIdRef.current += 1;
      setLoading(false);
      if (!xdr) {
        setPreview(null);
        setError(null);
        setAgeSeconds(0);
      }
      return;
    }

    let cancelled = false;
    const requestId = ++requestIdRef.current;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;

    setLoading(true);
    setError(null);

    const {
      manifest: currentManifest,
      curators: currentCurators,
      extraSacAssets: currentExtraSac,
      rpcClient: currentRpcClient,
      fetchFn: currentFetchFn,
    } = latestRef.current;

    const abortAwareFetch = controller
      ? createAbortAwareFetch(currentFetchFn, controller.signal)
      : currentFetchFn;

    buildPreview({
      xdr,
      networkPassphrase,
      rpcUrl,
      rpcClient: currentRpcClient,
      fetchFn: abortAwareFetch,
      manifest: currentManifest,
      registryUrl,
      curators: currentCurators,
      quorum,
      registryContractId,
      skipSimulation,
      skipWasmInspect,
      extraSacAssets: currentExtraSac,
      currentLedger,
      distantExpiryLedgers,
    })
      .then((result) => {
        if (cancelled || requestId !== requestIdRef.current) return;
        setPreview(result);
        setError(null);
        setAgeSeconds(computeAgeSeconds(result.checkedAt));
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled || requestId !== requestIdRef.current) return;
        setError(err instanceof Error ? err : new Error(String(err)));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [
    enabled,
    xdr,
    networkPassphrase,
    rpcUrl,
    rpcClient,
    registryUrl,
    quorum,
    registryContractId,
    skipSimulation,
    skipWasmInspect,
    currentLedger,
    distantExpiryLedgers,
    curatorsKey,
    manifestKey,
    extraSacKey,
    refreshTick,
  ]);

  useEffect(() => {
    const checkedAt = preview?.checkedAt;
    if (!checkedAt) {
      setAgeSeconds(0);
      return;
    }

    setAgeSeconds(computeAgeSeconds(checkedAt));
    const timer = setInterval(() => {
      setAgeSeconds(computeAgeSeconds(checkedAt));
    }, 1000);

    return () => {
      clearInterval(timer);
    };
  }, [preview?.checkedAt]);

  return {
    preview,
    loading,
    error,
    refresh,
    ageSeconds,
  };
}
