import { LandingPage } from '../components/LandingPage';
import { demos, landingSample } from '../lib/demos';

import { getPaneRegistryContractId } from '../lib/contracts';

export const dynamic = 'force-dynamic';

export default function HomePage() {
  return <LandingPage mismatchXdr={demos[2]!} sample={landingSample()} registryId={getPaneRegistryContractId('testnet')} />;
}
