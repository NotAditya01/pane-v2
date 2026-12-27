import { simulationEnvelope } from './envelope.js';
import { Address, Keypair, Networks, StrKey, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  computeSacContractId,
  encodeMuxedContract,
  simulateDiff,
} from '../src/index.js';
import type { RawSimulateTransactionResult, SorobanRpcClient } from '../src/index.js';

const USER = Keypair.random().publicKey();
const ROUTER_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0x33));
const SPOOF_CONTRACT = StrKey.encodeContract(new Uint8Array(32).fill(0x44));
const XLM_SAC = computeSacContractId({ code: 'XLM', isNative: true }, Networks.TESTNET);

function makeSacBalanceKey(contractId: string, holder: string): string {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol('Balance'),
        Address.fromString(holder).toScVal(),
      ]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  ).toXdr('base64');
}

function makeSacBalanceLedgerEntry(contractId: string, holder: string, amount: bigint): string {
  const entry = new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 100,
    data: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: Address.fromString(contractId).toScAddress(),
        key: xdr.ScVal.scvVec([
          xdr.ScVal.scvSymbol('Balance'),
          Address.fromString(holder).toScVal(),
        ]),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvMap([
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('amount'),
            val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: amount })),
          }),
        ]),
      }),
    ),
    ext: xdr.LedgerEntryExt.v0(),
  });
  return entry.toXdr('base64');
}

function makeContractEvent(
  contractId: string,
  eventType: xdr.ContractEventType,
  topics: xdr.ScVal[],
  data: xdr.ScVal,
  inSuccessfulContractCall = true,
): string {
  const diag = new xdr.DiagnosticEvent({
    inSuccessfulContractCall,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: new xdr.ContractId(StrKey.decodeContract(contractId)),
      type: eventType,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
    }),
  });
  return diag.toXdr('base64');
}

function makeAuthEntry(
  rootInvocation: xdr.SorobanAuthorizedInvocation,
  signatureExpirationLedger?: number,
): string {
  const credentials =
    signatureExpirationLedger !== undefined
      ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(
          new xdr.SorobanAddressCredentials({
            address: Address.fromString(USER).toScAddress(),
            nonce: 1n,
            signatureExpirationLedger,
            signature: xdr.ScVal.scvVoid(),
          }),
        )
      : xdr.SorobanCredentials.sorobanCredentialsSourceAccount();

  return new xdr.SorobanAuthorizationEntry({
    credentials,
    rootInvocation,
  }).toXdr('base64');
}

function makeContractFnInv(
  contractId: string,
  functionName: string,
  args: xdr.ScVal[] = [],
  subInvocations: xdr.SorobanAuthorizedInvocation[] = [],
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(contractId).toScAddress(),
        functionName,
        args,
      }),
    ),
    subInvocations,
  });
}

function makeMockSimRpc(simResult: RawSimulateTransactionResult): SorobanRpcClient {
  return {
    rpcUrl: 'https://mock-rpc.local',
    getLedgerEntries: vi.fn(async () => ({ latestLedger: simResult.latestLedger, entries: [], byKey: new Map() })),
    simulateTransaction: vi.fn(async () => simResult),
  };
}

describe('simulateDiff Lie Detector', () => {
  it('stops at local decode failure before any RPC request', async () => {
    const rpcClient = makeMockSimRpc({ latestLedger: 1 });
    await expect(simulateDiff({ xdr: 'invalid', networkPassphrase: Networks.TESTNET, rpcClient })).rejects.toThrow();
    expect(rpcClient.simulateTransaction).not.toHaveBeenCalled();
  });

  it('verifies an honest swap with SAC balance deltas, verified SAC transfer event, and CAP-84 to_muxed_id', async () => {
    const muxedW = encodeMuxedContract(ROUTER_CONTRACT, 4242n);
    const beforeSac = makeSacBalanceLedgerEntry(XLM_SAC, USER, 100_000_000n);
    const afterSac = makeSacBalanceLedgerEntry(XLM_SAC, USER, 50_000_000n);

    const verifiedTransferEvent = makeContractEvent(
      XLM_SAC,
      xdr.ContractEventType.contract,
      [xdr.ScVal.scvSymbol('transfer'), Address.fromString(USER).toScVal()],
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('to_muxed_id'), val: xdr.ScVal.scvU64(4242n) }),
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol('amount'),
          val: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 50_000_000n })),
        }),
      ]),
    );
    const diagnosticNoise = makeContractEvent(
      ROUTER_CONTRACT,
      xdr.ContractEventType.diagnostic,
      [xdr.ScVal.scvSymbol('transfer')],
      xdr.ScVal.scvU32(1),
    );

    const swapAuth = makeAuthEntry(
      makeContractFnInv(ROUTER_CONTRACT, 'swap', [Address.fromString(muxedW).toScVal()], [
        makeContractFnInv(XLM_SAC, 'transfer', [Address.fromString(USER).toScVal()]),
      ]),
    );

    const rpcClient = makeMockSimRpc({
      latestLedger: 1_000_000,
      minResourceFee: '12345',
      stateChanges: [
        {
          type: 'updated',
          key: makeSacBalanceKey(XLM_SAC, USER),
          before: beforeSac,
          after: afterSac,
        },
      ],
      results: [{ xdr: xdr.ScVal.scvVoid().toXdr('base64'), auth: [swapAuth] }],
      events: [verifiedTransferEvent, diagnosticNoise],
    });

    const diff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient,
      declaredCalls: [{ contractId: ROUTER_CONTRACT, functionName: 'swap' }],
    });

    expect(diff.ok).toBe(true);
    expect(diff.unexpectedCalls).toHaveLength(0);
    expect(diff.stateChanges).toHaveLength(1);
    expect(diff.stateChanges[0]).toMatchObject({
      account: USER,
      assetSymbol: 'XLM',
      delta: -50_000_000n,
      formattedDelta: '-5 XLM',
      source: 'sac_balance',
    });
    // Diagnostic event discarded; only the verified SAC transfer event remains
    expect(diff.events).toHaveLength(1);
    expect(diff.events[0]!.verifiedSac).toBe(true);
    expect(diff.events[0]!.spoofedTransfer).toBe(false);
    expect(diff.events[0]!.muxedRecipient?.muxedId).toBe(4242n);
    // CAP-84 W... arg decoded in authTree
    expect(diff.authTree[0]?.muxedRecipients?.[0]?.strkey).toBe(muxedW);
    expect(rpcClient.simulateTransaction).toHaveBeenCalledWith(simulationEnvelope, { authMode: 'record' });
  });

  it('flags spoofed "transfer" event from unverified contract', async () => {
    const spoofEvent = makeContractEvent(
      SPOOF_CONTRACT,
      xdr.ContractEventType.contract,
      [xdr.ScVal.scvSymbol('transfer')],
      xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: 1_000_000n })),
    );

    const diff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockSimRpc({
        latestLedger: 1_000_000,
        events: [spoofEvent],
      }),
    });

    expect(diff.events).toHaveLength(1);
    expect(diff.events[0]!.spoofedTransfer).toBe(true);
    expect(diff.warnings.some((w) => w.code === 'SPOOFED_TRANSFER_EVENT')).toBe(true);
  });

  it('flags hidden approve and update_current_contract_wasm in recursive auth tree plus restorePreamble & distant expiry', async () => {
    const hiddenAuth = makeAuthEntry(
      makeContractFnInv(ROUTER_CONTRACT, 'swap', [], [
        makeContractFnInv(XLM_SAC, 'approve', []),
        makeContractFnInv(ROUTER_CONTRACT, 'update_current_contract_wasm', []),
      ]),
      2_000_000, // 1,000,000 ledgers beyond latestLedger 1,000,000 -> DISTANT_EXPIRY
    );

    const diff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockSimRpc({
        latestLedger: 1_000_000,
        results: [{ auth: [hiddenAuth] }],
        restorePreamble: { minResourceFee: '50000', transactionData: 'AAAA' },
      }),
      declaredCalls: [{ contractId: ROUTER_CONTRACT, functionName: 'swap' }],
    });

    expect(diff.unexpectedCalls.map((c) => c.functionName)).toEqual([
      'approve',
      'update_current_contract_wasm',
    ]);
    expect(diff.warnings.map((w) => w.code)).toContain('UNDECLARED_PRIVILEGED_AUTH');
    expect(diff.warnings.map((w) => w.code)).toContain('RESTORE_PREAMBLE_REQUIRED');
    expect(diff.warnings.map((w) => w.code)).toContain('DISTANT_EXPIRY');
  });

  it('does NOT flag a privileged call when it is explicitly declared at top level', async () => {
    const declaredApprove = makeAuthEntry(makeContractFnInv(XLM_SAC, 'approve', []));
    const diff = await simulateDiff({
      xdr: simulationEnvelope,
      networkPassphrase: Networks.TESTNET,
      rpcClient: makeMockSimRpc({
        latestLedger: 1_000_000,
        results: [{ auth: [declaredApprove] }],
      }),
      declaredCalls: [{ contractId: XLM_SAC, functionName: 'approve' }],
    });

    expect(diff.unexpectedCalls).toHaveLength(0);
    expect(diff.authTree[0]).toMatchObject({ functionName: 'approve', isDeclared: true });
  });
});
