import { Address, Keypair, StrKey, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import {
  decodeMuxedContract,
  decodeMuxedScAddress,
  decodeToMuxedIdMap,
  encodeMuxedContract,
  isMuxedContractStrKey,
} from '../src/index.js';

const SAMPLE_CONTRACT_ID = StrKey.encodeContract(new Uint8Array(32).fill(0xab));

describe('cap84 decoder', () => {
  it('encodes and decodes W... muxed contract strkeys across uint64 boundaries', () => {
    for (const id of [0n, 42n, 987654321012345n, 0xffff_ffff_ffff_ffffn]) {
      const wStr = encodeMuxedContract(SAMPLE_CONTRACT_ID, id);
      expect(wStr.startsWith('W')).toBe(true);
      expect(isMuxedContractStrKey(wStr)).toBe(true);

      const decoded = decodeMuxedContract(wStr);
      expect(decoded).toEqual({
        strkey: wStr,
        contractId: SAMPLE_CONTRACT_ID,
        muxedId: id,
      });
    }
  });

  it('rejects non-muxed or malformed strkeys', () => {
    expect(isMuxedContractStrKey(SAMPLE_CONTRACT_ID)).toBe(false);
    expect(decodeMuxedContract(SAMPLE_CONTRACT_ID)).toBeNull();
    expect(decodeMuxedContract(Keypair.random().publicKey())).toBeNull();
    expect(decodeMuxedContract('WINVALID')).toBeNull();
    expect(() => encodeMuxedContract('INVALID', 1n)).toThrow();
    expect(() => encodeMuxedContract(SAMPLE_CONTRACT_ID, -1n)).toThrow(RangeError);
  });

  it('decodes xdr.ScAddressMuxedContract and ignores regular ScAddress', () => {
    const wStr = encodeMuxedContract(SAMPLE_CONTRACT_ID, 123456n);
    const scAddr = Address.fromString(wStr).toScAddress();
    expect(decodeMuxedScAddress(scAddr)).toEqual({
      strkey: wStr,
      contractId: SAMPLE_CONTRACT_ID,
      muxedId: 123456n,
    });

    const regularAddr = Address.fromString(SAMPLE_CONTRACT_ID).toScAddress();
    expect(decodeMuxedScAddress(regularAddr)).toBeNull();
  });

  it('decodes CAP-84 to_muxed_id maps (u64, bytes, string) and W... scvAddress', () => {
    const wStr = encodeMuxedContract(SAMPLE_CONTRACT_ID, 777n);
    const fromAddrVal = decodeToMuxedIdMap(Address.fromString(wStr).toScVal());
    expect(fromAddrVal).toEqual({
      kind: 'muxed_contract',
      strkey: wStr,
      contractId: SAMPLE_CONTRACT_ID,
      recipient: SAMPLE_CONTRACT_ID,
      muxedId: 777n,
      muxedIdType: 'u64',
      rawMuxedId: '777',
    });

    const mapU64 = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('to'),
        val: Address.fromString(SAMPLE_CONTRACT_ID).toScVal(),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('to_muxed_id'),
        val: xdr.ScVal.scvU64(999n),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('amount'),
        val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 50_000_000n })),
      }),
    ]);
    const decU64 = decodeToMuxedIdMap(mapU64);
    expect(decU64).toEqual({
      kind: 'muxed_map',
      strkey: encodeMuxedContract(SAMPLE_CONTRACT_ID, 999n),
      contractId: SAMPLE_CONTRACT_ID,
      recipient: SAMPLE_CONTRACT_ID,
      muxedId: 999n,
      muxedIdType: 'u64',
      rawMuxedId: '999',
      amount: 50_000_000n,
    });

    const account = 'GAMVHCVOOI52NWRB5XZVEP25IDVZ6WZEAD4LEGUOS4C5B4EBVSCXJE74';
    const selected = decodeToMuxedIdMap(xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('to'), val: Address.fromString(account).toScVal() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('to_muxed_id'), val: xdr.ScVal.scvU64(9n) }),
    ]), SAMPLE_CONTRACT_ID);
    expect(selected?.recipient).toBe(account);
    expect(selected?.contractId).toBeUndefined();
    expect(selected?.strkey).toBeUndefined();

    const mapBytes = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('to_muxed_id'),
        val: xdr.ScVal.scvBytes(new Uint8Array([0xde, 0xad, 0xbe, 0xef])),
      }),
    ]);
    expect(decodeToMuxedIdMap(mapBytes)).toMatchObject({
      kind: 'muxed_map',
      muxedIdType: 'bytes',
      rawMuxedId: '0xdeadbeef',
    });

    const mapString = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('to_muxed_id'),
        val: xdr.ScVal.scvString('memo-42'),
      }),
    ]);
    expect(decodeToMuxedIdMap(mapString)).toMatchObject({
      kind: 'muxed_map',
      muxedIdType: 'string',
      rawMuxedId: 'memo-42',
    });

    const nonMuxedMap = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('amount'),
        val: xdr.ScVal.scvU32(10),
      }),
    ]);
    expect(decodeToMuxedIdMap(nonMuxedMap)).toBeNull();
  });
});
