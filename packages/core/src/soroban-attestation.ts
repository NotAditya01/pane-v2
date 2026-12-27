import {
  Account,
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { bytesToHex, hexToBytes } from './bytes.js';
import type { AttestationProvider, OnChainAttestation } from './types.js';

export interface SorobanAttestationProviderOptions {
  rpcUrl: string;
  contractId: string;
  networkPassphrase: string;
  timeoutMs?: number;
  /** Optional simulation override for deterministic unit tests. */
  simulate?: (tx: ReturnType<TransactionBuilder['build']>) => Promise<xdr.ScVal | null>;
}

/**
 * Decodes `Option<Attestation>` returned by `pane-registry::get(wasm_hash, curator)`.
 * Soroban encodes `Option::None` as `scvVoid` and `Option::Some(Attestation)` as a struct map.
 */
export function decodeAttestationScVal(
  retval: xdr.ScVal | null | undefined,
  wasmHash: string,
  curator: string,
): OnChainAttestation | null {
  if (!retval || retval.type === 'scvVoid') {
    return null;
  }
  if (retval.type !== 'scvMap' || retval.map?.length !== 4) {
    return null;
  }

  let descriptorSha256: string | null = null;
  let uri: string | null = null;
  let ledger: number | null = null;
  let revoked: boolean | null = null;

  for (const entry of retval.map ?? []) {
    if (entry.key.type !== 'scvSymbol') continue;
    const key = entry.key.sym.toString();
    const val = entry.val;
    if (key === 'descriptor_sha256' && val.type === 'scvBytes') {
      descriptorSha256 = bytesToHex(val.bytes.toBytes()).toLowerCase();
    } else if (key === 'uri' && val.type === 'scvString') {
      uri = val.str.toString();
    } else if (key === 'ledger' && val.type === 'scvU32') {
      ledger = val.u32;
    } else if (key === 'revoked' && val.type === 'scvBool') {
      revoked = val.b;
    }
  }

  if (descriptorSha256?.length !== 64 || uri === null || ledger === null || ledger < 1 || revoked === null) {
    return null;
  }

  return {
    curator,
    wasmHash: wasmHash.toLowerCase(),
    descriptorSha256,
    uri,
    ledger,
    revoked,
  };
}

/**
 * Decodes `bool` returned by `pane-registry::is_hash_revoked(curator, descriptor_sha256)`.
 */
export function decodeBoolScVal(retval: xdr.ScVal | null | undefined): boolean {
  if (!retval || retval.type !== 'scvBool') {
    return false;
  }
  return retval.b;
}

function isHex32(value: string): boolean {
  return /^[a-f0-9]{64}$/i.test(value);
}

/**
 * Read-only Soroban RPC `AttestationProvider` backed by a deployed `pane-registry` contract.
 * Uses `simulateTransaction` only (never signs or submits transactions).
 */
export function createSorobanAttestationProvider(
  opts: SorobanAttestationProviderOptions,
): AttestationProvider {
  const { rpcUrl, contractId, networkPassphrase, timeoutMs = 6000, simulate } = opts;

  async function callReadOnly(fn: string, ...args: xdr.ScVal[]) {
    const contract = new Contract(contractId);
    const dummy = Keypair.random();
    const tx = new TransactionBuilder(new Account(dummy.publicKey(), '0'), {
      fee: '100',
      networkPassphrase,
    })
      .addOperation(contract.call(fn, ...args))
      .setTimeout(30)
      .build();

    if (simulate) {
      return { retval: await simulate(tx), latestLedger: undefined };
    }

    const server = new rpc.Server(rpcUrl, { timeout: timeoutMs });
    const sim = await server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result?.retval) {
      throw new Error(`Soroban RPC simulation failed for ${fn} on ${contractId}.`);
    }
    if (!Number.isSafeInteger(sim.latestLedger) || sim.latestLedger < 1) {
      throw new Error('Invalid simulation ledger.');
    }
    return { retval: sim.result.retval, latestLedger: sim.latestLedger };
  }

  return {
    cacheScope: `${networkPassphrase}:${contractId}:${rpcUrl}`,

    async getAttestation(wasmHash: string, curator: string): Promise<OnChainAttestation | null> {
      if (!isHex32(wasmHash)) return null;
      const { retval, latestLedger } = await callReadOnly(
        'get',
        xdr.ScVal.scvBytes(hexToBytes(wasmHash)),
        Address.fromString(curator).toScVal(),
      );
      if (retval?.type === 'scvVoid') return null;
      const attestation = decodeAttestationScVal(retval, wasmHash, curator);
      if (!attestation || (latestLedger !== undefined && attestation.ledger > latestLedger)) throw new Error('Malformed registry attestation.');
      return attestation;
    },

    async isHashRevoked(curator: string, descriptorSha256: string): Promise<boolean> {
      if (!isHex32(descriptorSha256)) throw new Error('Invalid revocation digest.');
      const { retval } = await callReadOnly(
        'is_hash_revoked',
        Address.fromString(curator).toScVal(),
        xdr.ScVal.scvBytes(hexToBytes(descriptorSha256)),
      );
      if (retval?.type !== 'scvBool') throw new Error('Unreadable registry revocation.');
      return retval.b;
    },
  };
}
