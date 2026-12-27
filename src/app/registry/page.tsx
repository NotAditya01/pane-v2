import { ExternalLink } from 'lucide-react';
import { registry } from '../../lib/registry-fs';
import { RegistryList } from '../../components/RegistryList';
import {
  shortContractId,
  stellarExpertContractUrl,
} from '../../lib/display';

import { getPaneRegistryContractId } from '../../lib/contracts';

export const dynamic = 'force-dynamic';

export default function RegistryPage() {
  const registryId = getPaneRegistryContractId('testnet');
  const entries = registry();

  return (
    <div className="page-wrap">
      <div className="page-header">
        <div>
          <h1>Contract catalog</h1>
          <p>
            Browse example descriptors and check the source of each code hash. Catalog inclusion does not establish live trust.
          </p>
        </div>

        {registryId && <a
          className="testnet-pill"
          href={stellarExpertContractUrl(registryId, 'testnet')}
          target="_blank"
          rel="noreferrer"
        >
          <span className="status-dot" aria-hidden="true" />
          <span>Testnet registry · {shortContractId(registryId)}</span>
          <ExternalLink className="icon-xs" aria-hidden="true" />
        </a>}
      </div>

      <RegistryList entries={entries} />
    </div>
  );
}
