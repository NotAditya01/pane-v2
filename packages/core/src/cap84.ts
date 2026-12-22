import { StrKey, xdr } from '@stellar/stellar-sdk';
import { bytesToHex, toUint8Array } from './bytes.js';
import type { DecodedMuxedContract, DecodedMuxedRecipient } from './types.js';
import { formatScValRaw, scAddressToStrKey, scValToBigIntSafe } from './xdr.js';

const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;

/**
 * Checks whether a string is a valid CAP-84 `W...` muxed contract strkey (version byte `0xb0`).
 */
export function isMuxedContractStrKey(value: string): boolean {
  return StrKey.isValidMuxedContract(value);
}

/**
 * Encodes a contract ID (`C...`) and a 64-bit unsigned muxed ID into a CAP-84 `W...` strkey.
 */
export function encodeMuxedContract(
  contractId: string,
  muxedId: bigint | number | string,
): string {
  if (!StrKey.isValidContract(contractId)) {
    throw new Error(`Invalid contract ID for CAP-84 muxed encoding: ${contractId}`);
  }
  let idBig: bigint;
  if (typeof muxedId === 'bigint') {
    idBig = muxedId;
  } else if (typeof muxedId === 'number') {
    if (!Number.isSafeInteger(muxedId) || muxedId < 0) {
      throw new RangeError(
        `CAP-84 numeric muxed ID must be a non-negative safe integer (pass bigint or decimal string for > 2^53 - 1): ${muxedId}`,
      );
    }
    idBig = BigInt(muxedId);
  } else {
    if (!/^(0|[1-9][0-9]*)$/.test(muxedId)) {
      throw new RangeError(`CAP-84 string muxed ID must be an unsigned decimal integer: "${muxedId}"`);
    }
    idBig = BigInt(muxedId);
  }
  if (idBig < 0n || idBig > MAX_UINT64) {
    throw new RangeError(`CAP-84 muxed ID must be an unsigned 64-bit integer: ${idBig.toString()}`);
  }

  const contractBytes = toUint8Array(StrKey.decodeContract(contractId));
  const payload = new Uint8Array(40);
  payload.set(contractBytes, 0);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  view.setBigUint64(32, idBig, false);
  return StrKey.encodeMuxedContract(payload);
}

/**
 * Decodes a CAP-84 `W...` muxed contract strkey into its base `C...` contract ID and `uint64` muxed ID.
 * Returns `null` if the input is not a valid `W...` muxed contract address.
 */
export function decodeMuxedContract(strkey: string): DecodedMuxedContract | null {
  if (!StrKey.isValidMuxedContract(strkey)) {
    return null;
  }
  try {
    const raw = toUint8Array(StrKey.decodeMuxedContract(strkey));
    if (raw.length !== 40) {
      return null;
    }
    const contractId = StrKey.encodeContract(raw.subarray(0, 32));
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const muxedId = view.getBigUint64(32, false);
    return {
      strkey,
      contractId,
      muxedId,
    };
  } catch {
    return null;
  }
}

/**
 * Decodes an `xdr.ScAddress` if it is a CAP-84 `ScAddressMuxedContract`.
 */
export function decodeMuxedScAddress(scAddr: xdr.ScAddress): DecodedMuxedContract | null {
  if (scAddr.type !== 'scAddressTypeMuxedContract') {
    return null;
  }
  const muxed = scAddr.muxedContract;
  const contractBytes = toUint8Array(muxed.contractId.toBytes());
  const contractId = StrKey.encodeContract(contractBytes);
  const muxedId = BigInt(muxed.id);
  const strkey = encodeMuxedContract(contractId, muxedId);
  return {
    strkey,
    contractId,
    muxedId,
  };
}

/**
 * Decodes a CAP-84 muxed recipient from either:
 *  - `scvAddress` holding a `W...` `ScAddressMuxedContract`
 *  - `scvMap` containing a `to_muxed_id` (or `muxed_id`) entry (e.g. SEP-41 transfer event data map
 *    `{ to_muxed_id: u64 | bytes | string, amount?: i128, to?: Address }`).
 */
export function decodeToMuxedIdMap(
  scVal: xdr.ScVal,
  fallbackRecipient?: string,
): DecodedMuxedRecipient | null {
  if (scVal.type === 'scvAddress') {
    const decoded = decodeMuxedScAddress(scVal.address);
    if (!decoded) return null;
    return {
      kind: 'muxed_contract',
      strkey: decoded.strkey,
      contractId: decoded.contractId,
      recipient: decoded.contractId,
      muxedId: decoded.muxedId,
      muxedIdType: 'u64',
      rawMuxedId: decoded.muxedId.toString(10),
    };
  }

  if (scVal.type !== 'scvMap') {
    return null;
  }

  let muxedVal: xdr.ScVal | undefined;
  let recipient: string | undefined = fallbackRecipient;
  let contractId: string | undefined =
    fallbackRecipient && fallbackRecipient.startsWith('C')
      ? fallbackRecipient
      : fallbackRecipient && fallbackRecipient.startsWith('W')
        ? decodeMuxedContract(fallbackRecipient)?.contractId
        : undefined;
  let amount: bigint | undefined;

  for (const entry of scVal.map ?? []) {
    const key =
      entry.key.type === 'scvSymbol'
        ? entry.key.sym.toString()
        : entry.key.type === 'scvString'
          ? entry.key.str.toString()
          : null;
    if (!key) continue;

    if (key === 'to_muxed_id' || key === 'muxed_id') {
      muxedVal = entry.val;
    } else if (key === 'to' && entry.val.type === 'scvAddress') {
      const addrStr = scAddressToStrKey(entry.val.address);
      recipient = addrStr;
      if (addrStr.startsWith('C')) {
        contractId = addrStr;
      } else if (addrStr.startsWith('W')) {
        const dec = decodeMuxedContract(addrStr);
        if (dec) contractId = dec.contractId;
      }
    } else if (key === 'amount') {
      const amt = scValToBigIntSafe(entry.val);
      if (amt !== null) amount = amt;
    }
  }

  if (!muxedVal || muxedVal.type === 'scvVoid') {
    return null;
  }

  if (muxedVal.type === 'scvU64' || muxedVal.type === 'scvU32' || muxedVal.type === 'scvI64') {
    const muxedId = scValToBigIntSafe(muxedVal) ?? 0n;
    const strkey =
      contractId && muxedId >= 0n && muxedId <= MAX_UINT64
        ? encodeMuxedContract(contractId, muxedId)
        : undefined;
    return {
      kind: 'muxed_map',
      strkey,
      contractId,
      recipient,
      muxedId,
      muxedIdType: 'u64',
      rawMuxedId: muxedId.toString(10),
      amount,
    };
  }

  if (muxedVal.type === 'scvBytes') {
    const hex = `0x${bytesToHex(muxedVal.bytes.toBytes())}`;
    return {
      kind: 'muxed_map',
      contractId,
      recipient,
      muxedIdType: 'bytes',
      rawMuxedId: hex,
      amount,
    };
  }

  if (muxedVal.type === 'scvString' || muxedVal.type === 'scvSymbol') {
    const text =
      muxedVal.type === 'scvString' ? muxedVal.str.toString() : muxedVal.sym.toString();
    return {
      kind: 'muxed_map',
      contractId,
      recipient,
      muxedIdType: 'string',
      rawMuxedId: text,
      amount,
    };
  }

  return {
    kind: 'muxed_map',
    contractId,
    recipient,
    muxedIdType: 'other',
    rawMuxedId: formatScValRaw(muxedVal),
    amount,
  };
}
