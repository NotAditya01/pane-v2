import { getPaneRegistryContractId } from '../../lib/contracts';
export const dynamic = 'force-dynamic';
import { StudioWorkbench } from '../../components/StudioWorkbench';
import { registry } from '../../lib/registry-fs';

export default async function Studio({
  searchParams,
}: {
  searchParams: Promise<{ hash?: string | string[] }>;
}) {
  const entries = registry();
  const { hash } = await searchParams;
  const rawHash = Array.isArray(hash) ? hash[0] : hash;
  const normalizedHash = typeof rawHash === 'string' ? rawHash.trim().toLowerCase() : undefined;
  return (
    <StudioWorkbench
      entries={entries}
      registries={{ testnet: getPaneRegistryContractId('testnet'), mainnet: getPaneRegistryContractId('mainnet') }}
      initial={
        (normalizedHash
          ? entries.find((e) => e.wasmHash.toLowerCase() === normalizedHash)
          : undefined) ?? entries.find((e) => e.file === 'pane-registry.json')!
      }
    />
  );
}
