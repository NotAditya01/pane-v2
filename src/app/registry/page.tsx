import { ExternalLink } from 'lucide-react';
import { registry } from '../../lib/registry-fs';
import { RegistryList } from '../../components/RegistryList';
import { CopyButton } from '../../components/CopyButton';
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
            Attestations reflect the bundled Testnet records. Catalog inclusion does not establish live trust.
          </p>
        </div>

        {registryId && (
          <div className="flex items-center flex-wrap gap-2 text-[14px] text-[var(--muted)]">
            <span>Registry contract</span>
            <a
              className="inline-flex items-center gap-1.5 font-mono text-[var(--ink-secondary)] hover:text-[var(--accent-ink)] hover:underline underline-offset-[3px]"
              href={stellarExpertContractUrl(registryId, 'testnet')}
              target="_blank"
              rel="noreferrer"
              title={registryId}
            >
              <span>{shortContractId(registryId)}</span>
              <ExternalLink className="icon-xs" aria-hidden="true" />
            </a>
            <CopyButton value={registryId} label="Copy Testnet registry contract ID" />
          </div>
        )}
      </div>

      <RegistryList entries={entries} />
    </div>
  );
}
