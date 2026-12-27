import { LandingPage } from '../components/LandingPage';
import { landingSample } from '../lib/demos';

import { getPaneRegistryContractId } from '../lib/contracts';

export const dynamic = 'force-dynamic';

export default function HomePage() {
  return <LandingPage sample={landingSample()} registryId={getPaneRegistryContractId('testnet')} />;
}
