import type { DescriptorDocument } from '@pane/core';

import mainnetDeploymentsJson from './deployments/mainnet.json';
import testnetDeploymentsJson from './deployments/testnet.json';

import aquariusAmmFrontJson from './descriptors/aquarius-amm-front.json';
import aquariusAmmRouterJson from './descriptors/aquarius-amm-router.json';
import blendPoolJson from './descriptors/blend-pool.json';
import defindexVaultJson from './descriptors/defindex-vault.json';
import paneRegistryJson from './descriptors/pane-registry.json';
import paneRegistryV2Json from './descriptors/pane-registry-v2.json';
import reflectorOracleJson from './descriptors/reflector-oracle.json';
import soroswapRouterJson from './descriptors/soroswap-router.json';
import trustlessWorkEscrowJson from './descriptors/trustless-work-escrow.json';

export type DeploymentKind = 'stellar_asset' | 'contract' | 'factory' | 'template';

export type DeploymentCategory =
  | 'sac'
  | 'lending'
  | 'dex'
  | 'oracle'
  | 'vault'
  | 'escrow'
  | 'registry';

export interface DeploymentAssetInfo {
  code: string;
  issuer?: string;
  isNative?: boolean;
}

export interface DeploymentEntry {
  id: string;
  protocol: string;
  name: string;
  category: DeploymentCategory;
  kind: DeploymentKind;
  contractId?: string;
  wasmHash?: string;
  descriptor?: string;
  asset?: DeploymentAssetInfo;
  notes?: string;
}

export interface DeploymentCatalog {
  version: 1;
  network: 'mainnet' | 'testnet';
  networkPassphrase: string;
  trustNotice: string;
  deployments: DeploymentEntry[];
}

export type DescriptorId =
  | 'aquarius-amm-front'
  | 'aquarius-amm-router'
  | 'blend-pool'
  | 'defindex-vault'
  | 'pane-registry'
  | 'pane-registry-v2'
  | 'reflector-oracle'
  | 'soroswap-router'
  | 'trustless-work-escrow';

export const MAINNET_DEPLOYMENTS: DeploymentCatalog =
  mainnetDeploymentsJson as unknown as DeploymentCatalog;

export const TESTNET_DEPLOYMENTS: DeploymentCatalog =
  testnetDeploymentsJson as unknown as DeploymentCatalog;

export const DESCRIPTORS: Readonly<Record<DescriptorId, DescriptorDocument>> = {
  'aquarius-amm-front': aquariusAmmFrontJson as unknown as DescriptorDocument,
  'aquarius-amm-router': aquariusAmmRouterJson as unknown as DescriptorDocument,
  'blend-pool': blendPoolJson as unknown as DescriptorDocument,
  'defindex-vault': defindexVaultJson as unknown as DescriptorDocument,
  'pane-registry': paneRegistryJson as unknown as DescriptorDocument,
  'pane-registry-v2': paneRegistryV2Json as unknown as DescriptorDocument,
  'reflector-oracle': reflectorOracleJson as unknown as DescriptorDocument,
  'soroswap-router': soroswapRouterJson as unknown as DescriptorDocument,
  'trustless-work-escrow': trustlessWorkEscrowJson as unknown as DescriptorDocument,
};

/**
 * Look up a static descriptor JSON document by descriptor ID (e.g. "blend-pool" or "blend-pool.json").
 */
export function getDescriptorById(id: string): DescriptorDocument | undefined {
  const normalized = id.endsWith('.json') ? id.slice(0, -5) : id;
  if (!Object.prototype.hasOwnProperty.call(DESCRIPTORS, normalized)) {
    return undefined;
  }
  return DESCRIPTORS[normalized as DescriptorId];
}
