import { Networks, xdr } from '@stellar/stellar-sdk';
import type {
  GetLedgerEntriesResponse,
  RawLedgerEntryResult,
  RawSimulateTransactionResult,
  SorobanRpcClient,
} from './types.js';

export const DEFAULT_RPC_URLS: Readonly<Record<string, string>> = {
  [Networks.PUBLIC]: 'https://mainnet.sorobanrpc.com',
  [Networks.TESTNET]: 'https://soroban-testnet.stellar.org',
  [Networks.FUTURENET]: 'https://rpc-futurenet.stellar.org',
  [Networks.STANDALONE]: 'http://localhost:8000/soroban/rpc',
};

export class InvalidLedgerResponse extends Error {}

export function indexLedgerEntries(keys: string[], entries: RawLedgerEntryResult[]) {
  const pending = new Set(keys);
  const index = new Map<string, RawLedgerEntryResult>();
  if (!Array.isArray(entries)) throw new InvalidLedgerResponse('Invalid ledger entries.');
  for (const entry of entries) {
    if (!entry || typeof entry.xdr !== 'string' || !entry.xdr.trim() || !pending.delete(entry.key)) {
      throw new InvalidLedgerResponse('Malformed, duplicate or unexpected ledger entry.');
    }
    index.set(entry.key, entry);
  }
  return index;
}

const MAX_KEYS_PER_RPC_BATCH = 200;

/**
 * H9/H3: Validates that a ledger sequence number is a positive safe integer.
 */
export function isValidPositiveLedger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * H9: Validates a ledger range (`minLedger` and `latestLedger` both positive safe integers
 * with `minLedger <= latestLedger`). Rejects inverted bounds.
 */
export function isValidLedgerRange(minLedger: unknown, latestLedger: unknown): boolean {
  return (
    isValidPositiveLedger(minLedger) &&
    isValidPositiveLedger(latestLedger) &&
    minLedger <= latestLedger
  );
}

/**
 * Infers the default Soroban RPC URL from a Stellar `networkPassphrase`,
 * unless an explicit `rpcUrl` override is provided.
 */
export function inferRpcUrl(networkPassphrase: string, explicitRpcUrl?: string): string {
  if (explicitRpcUrl && explicitRpcUrl.trim().length > 0) {
    return explicitRpcUrl.trim();
  }
  const matched = DEFAULT_RPC_URLS[networkPassphrase];
  if (matched) {
    return matched;
  }
  throw new Error(
    `Cannot infer default Soroban RPC URL for unknown networkPassphrase "${networkPassphrase}". Pass rpcUrl explicitly.`,
  );
}

interface JsonRpcResponse<T> {
  jsonrpc?: string;
  id?: number | string;
  result?: T;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface CreateSorobanRpcClientOptions {
  rpcUrl?: string;
  networkPassphrase?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Creates a lightweight, browser-pure Soroban JSON-RPC client supporting
 * batched `getLedgerEntries` and `simulateTransaction` with `authMode: 'record'`.
 */
export function createSorobanRpcClient(
  options: CreateSorobanRpcClientOptions,
): SorobanRpcClient {
  const rpcUrl = options.rpcUrl
    ? options.rpcUrl.trim()
    : options.networkPassphrase
      ? inferRpcUrl(options.networkPassphrase)
      : (() => {
          throw new Error('Either rpcUrl or networkPassphrase must be provided.');
        })();

  const fetchImpl = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('Global fetch is unavailable; supply fetchFn explicitly.');
  }
  const timeoutMs = options.timeoutMs ?? 15_000;
  let nextId = 1;

  async function callRpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    const timer =
      controller && timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs)
        : undefined;

    try {
      const response = await fetchImpl(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: nextId++,
          method,
          params,
        }),
        signal: controller?.signal,
      });

      if (!response.ok) {
        throw new Error(`Soroban RPC ${method} HTTP ${response.status}: ${response.statusText}`);
      }

      const payload = (await response.json()) as JsonRpcResponse<T>;
      if (payload.error) {
        throw new Error(
          `Soroban RPC ${method} error (${payload.error.code}): ${payload.error.message}`,
        );
      }
      if (payload.result === undefined) {
        throw new Error(`Soroban RPC ${method} returned an empty result.`);
      }
      return payload.result;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  return {
    rpcUrl,

    async getLedgerEntries(keys: xdr.LedgerKey[]): Promise<GetLedgerEntriesResponse> {
      if (keys.length === 0) {
        return { latestLedger: 0, entries: [], byKey: new Map() };
      }

      // Deduplicate base64 keys while preserving order
      const uniqueBase64: string[] = [];
      const seen = new Set<string>();
      for (const key of keys) {
        const b64 = key.toXdr('base64');
        if (!seen.has(b64)) {
          seen.add(b64);
          uniqueBase64.push(b64);
        }
      }

      const allEntries: RawLedgerEntryResult[] = [];
      const byKey = new Map<string, RawLedgerEntryResult>();
      let latestLedger = 0;
      let minLedger = 0;
      let anyInvalidLedger = false;

      for (let i = 0; i < uniqueBase64.length; i += MAX_KEYS_PER_RPC_BATCH) {
        const chunk = uniqueBase64.slice(i, i + MAX_KEYS_PER_RPC_BATCH);
        const res = await callRpc<{
          latestLedger?: number;
          entries?: RawLedgerEntryResult[] | null;
        }>('getLedgerEntries', { keys: chunk });

        if (!res || typeof res !== 'object' || Array.isArray(res)) {
          throw new InvalidLedgerResponse('Malformed ledger response.');
        }
        if (isValidPositiveLedger(res.latestLedger)) {
          if (res.latestLedger > latestLedger) {
            latestLedger = res.latestLedger;
          }
          if (minLedger === 0 || res.latestLedger < minLedger) {
            minLedger = res.latestLedger;
          }
        } else {
          // H9: Never skip invalid/missing/non-positive chunk ledgers; mark minLedger indeterminate (0).
          anyInvalidLedger = true;
        }
        for (const entry of indexLedgerEntries(chunk, res.entries ?? []).values()) {
          allEntries.push(entry);
          byKey.set(entry.key, entry);
        }
      }

      return {
        latestLedger,
        minLedger: anyInvalidLedger ? 0 : minLedger,
        entries: allEntries,
        byKey,
      };
    },

    async simulateTransaction(
      txXdrBase64: string,
      simOpts?: { authMode?: 'enforce' | 'record' | 'record_allow_nonroot' },
    ): Promise<RawSimulateTransactionResult> {
      const params: Record<string, unknown> = {
        transaction: txXdrBase64,
      };
      if (simOpts?.authMode) {
        params.authMode = simOpts.authMode;
      }
      const res = await callRpc<RawSimulateTransactionResult | null>('simulateTransaction', params);
      // H3: Guard against JSON-RPC `result: null` or non-object payloads without throwing
      if (!res || typeof res !== 'object' || Array.isArray(res)) {
        return {
          latestLedger: 0,
          error: 'Soroban RPC simulateTransaction returned a non-object result.',
        };
      }
      return {
        latestLedger: res.latestLedger as number,
        error: res.error,
        minResourceFee: res.minResourceFee,
        results: res.results,
        events: res.events,
        stateChanges: res.stateChanges,
        restorePreamble: res.restorePreamble,
        transactionData: res.transactionData,
      };
    },
  };
}
