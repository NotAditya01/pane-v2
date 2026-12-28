'use client';

import { useState, type ReactNode } from 'react';

const filters = [
  ['all', 'All'],
  ['attested', 'Attested on Testnet'],
  ['reference', 'Reference only'],
] as const;

export function CatalogFilter({ children }: { children: ReactNode }) {
  const [filter, setFilter] = useState('all');
  return (
    <div data-catalog-filter={filter}>
      <div className="flex flex-wrap gap-2 mb-4" role="group" aria-label="Filter by attestation">
        {filters.map(([id, label]) => (
          <button key={id} className="fn-tab" type="button" data-active={id === filter}
            aria-pressed={id === filter} onClick={() => setFilter(id)}>
            {label}
          </button>
        ))}
      </div>
      {children}
    </div>
  );
}
