import { useMemo, useState } from 'react';
import { EVIDENCE, VISIBILITY, type EvidenceEntry, type VisibilityFact } from '../data/captures.ts';

const ACTOR_LABELS: Record<string, string> = {
  public: 'Public',
  counterparty: 'Counterparty',
  operator: 'ASP / Relayer',
  rpc_provider: 'RPC',
  nym_exit: 'Nym Exit',
  doh_resolver: 'Quad9 DoH',
  nym_bootstrap: 'Nym Setup',
  app_origin: 'App Origin',
  auditor: 'Auditor',
};

const EVIDENCE_KINDS: ReadonlyArray<'all' | EvidenceEntry['kind']> = [
  'all',
  'route',
  'audit',
  'benchmark',
  'test',
  'proof',
  'tx',
];

export function VisibilityEvidencePanel() {
  const [selectedFact, setSelectedFact] = useState<{ fact: VisibilityFact; actor: string } | null>(null);
  const [kindFilter, setKindFilter] = useState<'all' | EvidenceEntry['kind']>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const filteredEvidence = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return EVIDENCE.filter((item) => {
      if (kindFilter !== 'all' && item.kind !== kindFilter) return false;
      if (!q) return true;
      return (
        item.what.toLowerCase().includes(q) ||
        item.ref.toLowerCase().includes(q) ||
        (item.chain ?? '').toLowerCase().includes(q)
      );
    });
  }, [kindFilter, searchQuery]);

  const countsByKind = useMemo(() => {
    const map: Record<string, number> = { all: EVIDENCE.length };
    for (const item of EVIDENCE) {
      map[item.kind] = (map[item.kind] ?? 0) + 1;
    }
    return map;
  }, []);

  return (
    <div className="tabpanel-inner">
      {/* Visibility Matrix directly reading visibility.json */}
      <section className="panel" aria-labelledby="vis-heading">
        <div className="panel-header">
          <div>
            <h2 id="vis-heading" className="panel-title">
              Selective Visibility Matrix — Who Sees What (<code>visibility.json</code>)
            </h2>
            <p className="panel-subtitle">{VISIBILITY.notes}</p>
          </div>
          <div className="btn-row" aria-label="Legend">
            <span className="badge badge--danger">● Visible</span>
            <span className="badge badge--spend">◐ Granted (Opt-In)</span>
            <span className="badge badge--deposit">○ Hidden</span>
          </div>
        </div>

        <div tabIndex={0} role="region" aria-labelledby="vis-table-caption" className="table-wrapper">
          <table className="data-table">
            <caption id="vis-table-caption">
              Click or focus any cell to inspect the cryptographic or network mechanism (<code>how</code>) from <code>visibility.json</code>
            </caption>
            <thead>
              <tr>
                <th>Fact ({VISIBILITY.facts.length})</th>
                {VISIBILITY.actors.map((actor) => (
                  <th key={actor}>{ACTOR_LABELS[actor] ?? actor}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {VISIBILITY.facts.map((fact) => {
                const isPublic = fact.visible_to.includes('public');
                return (
                  <tr key={fact.fact}>
                    <th>{fact.fact}</th>
                    {VISIBILITY.actors.map((actor) => {
                      const visible = isPublic || fact.visible_to.includes(actor);
                      const granted = !visible && (fact.granted_to ?? []).includes(actor);
                      const stateClass = visible
                        ? 'vis-cell--visible'
                        : granted
                          ? 'vis-cell--granted'
                          : 'vis-cell--hidden';
                      const label = visible ? '● Visible' : granted ? '◐ Granted' : '○ Hidden';
                      return (
                        <td key={actor}>
                          <button
                            type="button"
                            className={`vis-cell-btn ${stateClass}`}
                            aria-label={`${fact.fact} — ${ACTOR_LABELS[actor] ?? actor}: ${label}. ${fact.how}`}
                            onClick={() => setSelectedFact({ fact, actor })}
                          >
                            {label}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {selectedFact && (
          <div className="callout" role="status">
            <strong>{selectedFact.fact.fact}</strong> ({ACTOR_LABELS[selectedFact.actor] ?? selectedFact.actor}):{' '}
            {selectedFact.fact.how}
          </div>
        )}
      </section>

      {/* Verifiable Evidence Ledger directly reading evidence.json */}
      <section className="panel" aria-labelledby="ev-heading">
        <div className="panel-header">
          <div>
            <h2 id="ev-heading" className="panel-title">
              Verifiable Evidence Ledger (<code>evidence.json</code>)
            </h2>
            <p className="panel-subtitle">
              Every L1–L4 &amp; I1 test run, 11 live BSC Testnet deployment/smoke transactions, 17 fork transactions, 15 Groth16 proofs, Quad9 DoH captures, mainnet empirical audit, and static web CSP audit.
            </p>
          </div>
          <span className="badge badge--neutral">{filteredEvidence.length} / {EVIDENCE.length} records</span>
        </div>

        <div className="btn-row">
          {EVIDENCE_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              className={`btn ${kindFilter === kind ? 'btn--deposit' : ''}`}
              aria-pressed={kindFilter === kind}
              onClick={() => setKindFilter(kind)}
            >
              {kind.toUpperCase()} ({countsByKind[kind] ?? 0})
            </button>
          ))}
        </div>

        <div className="field">
          <label htmlFor="ev-search">Filter Evidence Records</label>
          <span id="ev-search-hint" className="field-hint">
            Search by transaction hash, contract flow, file path, or verification metric
          </span>
          <input
            id="ev-search"
            type="search"
            placeholder="e.g. ragequit, doh-quad9, 0xffe8, allowance..."
            value={searchQuery}
            aria-describedby="ev-search-hint"
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>

        <ul className="evidence-list" aria-label="Filtered evidence records">
          {filteredEvidence.map((item, idx) => (
            <li key={`${item.kind}-${item.ref}-${idx}`} className="evidence-item">
              <div className="btn-row">
                <span
                  className={`badge ${
                    item.kind === 'route' || item.kind === 'audit'
                      ? 'badge--deposit'
                      : item.kind === 'tx' || item.kind === 'proof'
                        ? 'badge--spend'
                        : 'badge--neutral'
                  }`}
                >
                  {item.kind}
                </span>
                {item.chain && <span className="badge badge--neutral">{item.chain}</span>}
              </div>
              <div>
                <div>{item.what}</div>
                <div className="evidence-ref">{item.ref}</div>
              </div>
              <time className="evidence-time" dateTime={item.at}>
                {item.at.replace('T', ' ').replace('Z', 'Z')}
              </time>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
