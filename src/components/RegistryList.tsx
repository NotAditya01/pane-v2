import Link from 'next/link';
import {
  AlertTriangle,
  ArrowUpRight,
  Braces,
  CheckCircle2,
  ShieldCheck,
} from 'lucide-react';
import type { Entry } from '../lib/registry-fs';
import {
  formatPlainProvenanceStatus,
  getContractPlainSummary,
  shortWasmHash,
} from '../lib/display';
import { CopyButton } from './CopyButton';
import { CatalogFilter } from './CatalogFilter';
import testnet from '../../registry/deployments/testnet.json';

export function Status({ entry: e }: { entry: Entry }) {
  const provenance = formatPlainProvenanceStatus(e.status);
  return (
    <div className="flex flex-wrap gap-2">
      <span className={`status-pill tone-${provenance.tone}`} title={e.status}>
        {provenance.tone === 'good' && <ShieldCheck className="icon-xs" aria-hidden="true" />}
        {provenance.tone === 'warn' && <AlertTriangle className="icon-xs" aria-hidden="true" />}
        <span>{provenance.label}</span>
      </span>
      <span className={`status-pill ${e.layer2 ? 'tone-good' : 'tone-bad'}`}>
        {e.layer2 && <CheckCircle2 className="icon-xs" aria-hidden="true" />}
        <span>{e.layer2 ? 'Format valid' : 'Invalid file'}</span>
      </span>
    </div>
  );
}

// Pin the two documented Testnet attestations to the exact bundled bytes.
// A deployment alone (including the old registry) is not an attestation.
const attestedDigests: Record<string, string> = {
  'pane-registry-v2.json': '377dfd06a21323660bdc7dc2e77bc3cab2b3e8e600551fe56c379d2d6e3f9627',
  'trustless-work-escrow.json': '66c3ac622a2e39ec452fb5205a60ba66e67de678c512f6afffa23fdc986eee44',
};

export function RegistryList({ entries }: { entries: Entry[] }) {
  const rows = entries.map(entry => {
    const deployed = testnet.deployments.some(d =>
      d.descriptor === entry.file && d.wasmHash === entry.wasmHash);
    const attested = deployed && attestedDigests[entry.file] === entry.descriptor_sha256;
    const network = deployed ? 'Testnet' : entry.status.includes('mainnet') ? 'Mainnet' : 'Unspecified';
    const functions = entry.layer2 ? Object.keys(JSON.parse(entry.json).functions ?? {}) : [];
    return { entry, network, functions, attested };
  }).sort((a, b) => Number(b.attested) - Number(a.attested));

  return (
    <CatalogFilter>
      <div className="overflow-x-auto">
      <table className="catalog">
        <thead>
          <tr>
            <th>Contract / Protocol</th>
            <th>Network</th>
            <th>Functions</th>
            <th>Attestation status</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ entry, network, functions, attested }) => (
            <tr key={entry.wasmHash || entry.file} data-attested={attested}>
              <th scope="row">
                <span className="registry-row-title">{entry.name}</span>
                <p className="registry-row-summary">{getContractPlainSummary(entry.file)}</p>
                <div className="registry-hash-line">
                  Wasm <code title={entry.wasmHash}>{shortWasmHash(entry.wasmHash)}</code>
                  <CopyButton value={entry.wasmHash} label={`Copy Wasm hash for ${entry.name}`} />
                </div>
              </th>
              <td data-label="Network">{network}</td>
              <td data-label="Functions"><code>{functions.join(', ') || 'None'}</code></td>
              <td data-label="Status">
                <span className={`status-pill tone-${attested ? 'good' : 'neutral'}`}>
                  {attested && <ShieldCheck className="icon-xs" aria-hidden="true" />}
                  {attested ? 'Attested on Testnet' : 'Reference only'}
                </span>
                <small>{entry.layer2 ? formatPlainProvenanceStatus(entry.status).label : 'Invalid file'}</small>
              </td>
              <td>
                {entry.wasmHash ? (
                  <div className="flex flex-wrap gap-2">
                    <Link className="secondary" href={`/registry/${entry.wasmHash}`} aria-label={`Inspect ${entry.name}`}>
                      Details <ArrowUpRight className="icon-xs" aria-hidden="true" />
                    </Link>
                    <Link
                      className="secondary"
                      href={`/studio?hash=${entry.wasmHash}`}
                      aria-label={`Open ${entry.name} in Label Builder`}
                      title="Open in Label Builder"
                    >
                      <Braces className="icon-sm" aria-hidden="true" />
                      <span>Builder</span>
                    </Link>
                  </div>
                ) : (
                  <span className="text-[var(--muted)]">Unavailable</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </CatalogFilter>
  );
}
