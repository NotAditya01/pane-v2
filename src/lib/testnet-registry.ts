import testnet from '../../registry/deployments/testnet.json';

const registry = testnet.deployments.find((entry) => entry.id === 'pane-registry-v2');
if (!registry?.contractId || !registry.wasmHash) {
  throw new Error('Missing Testnet registry v2 contract ID or Wasm hash');
}

export const DEFAULT_TESTNET_PANE_REGISTRY_ID = registry.contractId;
export const PANE_REGISTRY_WASM_HASH = registry.wasmHash;
