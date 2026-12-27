import { contract, StrKey, Networks } from '@stellar/stellar-sdk';
import { createSorobanAttestationProvider, parseSep48Entries, resolveContractExecutable, fetchContractCode, ContractCodeLruCache, isValidLedgerRange, LedgerEntryNotFound } from './pane-core';
import { DEFAULT_TESTNET_PANE_REGISTRY_ID } from './testnet-registry';

export { DEFAULT_TESTNET_PANE_REGISTRY_ID };
export const DEFAULT_TESTNET_TRUSTED_CURATOR =
  'GAMVHCVOOI52NWRB5XZVEP25IDVZ6WZEAD4LEGUOS4C5B4EBVSCXJE74';
export const DEFAULT_REFLECTOR_ORACLE_TESTNET =
  'CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63';
export const DEFAULT_REFLECTOR_ORACLE_MAINNET =
  'CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN';

export const networks = {
  testnet: {
    url: process.env.STELLAR_TESTNET_RPC || 'https://soroban-testnet.stellar.org',
    passphrase: Networks.TESTNET,
    reflector:
      process.env.REFLECTOR_ORACLE_TESTNET ||
      process.env.REFLECTOR_TESTNET_ID ||
      DEFAULT_REFLECTOR_ORACLE_TESTNET,
  },
  mainnet: {
    url: process.env.STELLAR_MAINNET_RPC || 'https://mainnet.sorobanrpc.com',
    passphrase: Networks.PUBLIC,
    reflector:
      process.env.REFLECTOR_ORACLE_MAINNET ||
      process.env.REFLECTOR_MAINNET_ID ||
      DEFAULT_REFLECTOR_ORACLE_MAINNET,
  },
};
export type Network = keyof typeof networks;
export function isNetwork(n: unknown): n is Network {
  return n === 'testnet' || n === 'mainnet';
}
export function validId(id: string) {
  return /^[a-f0-9]{64}$/i.test(id) || StrKey.isValidContract(id);
}

export function getPaneRegistryContractId(network: Network): string | undefined {
  if (network === 'testnet') {
    const id =
      process.env.PANE_REGISTRY_CONTRACT_ID ||
      process.env.NEXT_PUBLIC_PANE_REGISTRY_CONTRACT_ID ||
      DEFAULT_TESTNET_PANE_REGISTRY_ID;
    return id && StrKey.isValidContract(id) ? id : undefined;
  }
  const mainnetId = process.env.PANE_REGISTRY_MAINNET_CONTRACT_ID;
  return mainnetId && StrKey.isValidContract(mainnetId) ? mainnetId : undefined;
}

export class InvalidCuratorConfiguration extends Error {}

export function getTrustedCurators(network: Network, rejectInvalid = false): string[] {
  const raw =
    network === 'mainnet'
      ? process.env.PANE_MAINNET_TRUSTED_CURATORS
      : process.env.PANE_TESTNET_TRUSTED_CURATORS !== undefined &&
          process.env.PANE_TESTNET_TRUSTED_CURATORS.trim() !== ''
        ? process.env.PANE_TESTNET_TRUSTED_CURATORS
        : process.env.PANE_TRUSTED_CURATORS;
  if (raw === undefined || raw.trim() === '') {
    return network === 'testnet' ? [DEFAULT_TESTNET_TRUSTED_CURATOR] : [];
  }
  const curators = raw.split(',').map(s => s.trim()).filter(Boolean);
  if (!curators.every(s => StrKey.isValidEd25519PublicKey(s) || StrKey.isValidContract(s))) {
    if (rejectInvalid) throw new InvalidCuratorConfiguration('Invalid trusted curator configuration.');
    return [];
  }
  return [...new Set(curators)];
}

export async function getLatestLedger(
  network: Network,
  timeoutMs = 4000,
): Promise<number | undefined> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  const timer =
    controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    const response = await fetch(networks[network].url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLatestLedger', params: null }),
      signal: controller?.signal,
    });
    if (!response.ok) return undefined;
    const payload = (await response.json()) as { result?: { sequence?: unknown } };
    const sequence = payload?.result?.sequence;
    return typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence > 0
      ? sequence
      : undefined;
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function getLiveAttestationConfig(network: Network, skipCache: boolean) {
  const contractId = getPaneRegistryContractId(network);
  const trustedCurators = getTrustedCurators(network, true);
  if (!contractId || trustedCurators.length === 0) return undefined;
  const { url, passphrase } = networks[network];
  return {
    provider: createSorobanAttestationProvider({
      rpcUrl: url,
      contractId,
      networkPassphrase: passphrase,
    }),
    curators: trustedCurators,
    trustedCurators,
    skipCache,
  };
}

export async function lookup(id: string, network: Network) {
  try {
    return await lookupOnNetwork(id, network);
  } catch (error) {
    if (error instanceof LedgerEntryNotFound) return null;
    throw error;
  }
}

async function lookupOnNetwork(id: string, network: Network) {
  const { url: rpcUrl, passphrase: networkPassphrase } = networks[network];
  let wasmHash = id.toLowerCase();
  if (StrKey.isValidContract(id)) {
    const resolved = await resolveContractExecutable({
      contractId: id, rpcUrl, networkPassphrase, requireInstance: true,
    });
    if (!isValidLedgerRange(resolved.minLedger, resolved.latestLedger)) throw Error('Invalid instance ledger.');
    if (resolved.kind === 'stellar_asset') {
      return { id, network, sep48: 'Native SAC', wasmHash: null, spec: null };
    }
    if (!resolved.effectiveWasmHash) return null;
    wasmHash = resolved.effectiveWasmHash;
  }
  // A cached digest proves content, but cannot show availability on this network.
  const { wasmBytes: bytes, minLedger, latestLedger } = await fetchContractCode({
    wasmHash, rpcUrl, networkPassphrase, cache: new ContractCodeLruCache(),
  });
  if (!isValidLedgerRange(minLedger, latestLedger)) throw Error('Invalid code ledger.');
  let spec = null;
  try {
    spec = parseSep48Entries(contract.Spec.fromWasm(bytes).entries);
  } catch {
    /* missing or unsupported contractspecv0 */
  }
  return { id, network, wasmHash, spec, sep48: spec ? 'Available' : 'Missing or unreadable' };
}
