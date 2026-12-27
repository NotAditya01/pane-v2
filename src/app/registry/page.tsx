import { ExternalLink } from 'lucide-react';
import { registry } from '../../lib/registry-fs';
import { RegistryList } from '../../components/RegistryList';
import {
  PANE_TESTNET_REGISTRY_ID,
  shortContractId,
  stellarExpertContractUrl,
} from '../../lib/display';

export default function RegistryPage() {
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

        <a
          className="testnet-pill"
          href={stellarExpertContractUrl(PANE_TESTNET_REGISTRY_ID, 'testnet')}
          target="_blank"
          rel="noreferrer"
        >
          <span className="status-dot" aria-hidden="true" />
          <span>Testnet registry · {shortContractId(PANE_TESTNET_REGISTRY_ID)}</span>
          <ExternalLink className="icon-xs" aria-hidden="true" />
        </a>
      </div>

      <RegistryList entries={entries} />
    </div>
  );
}
