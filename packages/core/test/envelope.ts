import { Account, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';

// Valid envelope without a declared contract invocation. Tests supply declaredCalls explicitly.
export const simulationEnvelope = new TransactionBuilder(new Account(Keypair.random().publicKey(), '1'), {
  fee: '100', networkPassphrase: Networks.TESTNET,
}).addOperation(Operation.manageData({ name: 'fixture', value: null })).setTimeout(60).build().toXDR();
