import { Networks } from '@stellar/stellar-sdk';
import { expect, it } from 'vitest';
import { AttestationCache } from '../src/attestation.js';
import { createSorobanRpcClient, inferRpcUrl } from '../src/rpc.js';
import { validateDescriptor } from '../src/validator.js';

it('rejects clocks and TTLs that make expiry unreliable', () => {
  const cache = new AttestationCache();
  for (const ttl of [Infinity, NaN, -1]) {
    expect(() => cache.set('x', {} as never, ttl)).toThrow();
  }
  expect(() => cache.get('x', NaN)).toThrow();
  expect(() => cache.set('x', {} as never, Number.MAX_VALUE, Number.MAX_VALUE)).toThrow();
});

it('never infers RPC from the prototype or an empty override', () => {
  expect(() => inferRpcUrl('constructor')).toThrow();
  expect(createSorobanRpcClient({ networkPassphrase: Networks.TESTNET, rpcUrl: '  ' }).rpcUrl)
    .toBe(inferRpcUrl(Networks.TESTNET));
});

it('rejects repeated input and struct member names', () => {
  const json = JSON.stringify({ version: 1, wasm_hashes: ['11'.repeat(32)],
    functions: { call: { intent: 'Call', fields: [{ path: ['a'], label: 'Input' }] } } });
  const a = { name: 'a', type: { kind: 'u32' as const } };
  const call = { name: 'call', inputs: [a] };
  for (const spec of [{ functions: [{ ...call, inputs: [a, a] }] },
    { functions: [call], structs: { X: { name: 'X', fields: [a, a] } } }]) {
    const result = validateDescriptor(json, spec);
    expect(result.functionValidity.call).toBe(false);
    expect(result.issues.map(i => i.code)).toContain('DUPLICATE_SPEC_MEMBER');
  }
});
