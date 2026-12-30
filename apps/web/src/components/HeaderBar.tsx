import type { ContextRole } from '../lib/core-bridge.ts';

export type OperatingMode = 'bsc-testnet-live' | 'bsc-mainnet-live' | 'fork-evidence';
export type PrimarySection = 'pay' | 'swap-earn' | 'verify' | 'audit-evidence';

export interface ActiveContextInfo {
  role: ContextRole;
  clientId: string;
  gateway: string;
  exitIp: string;
  rpcUrl: string;
  guardViolations: number;
  liveRequests: number;
}

interface HeaderBarProps {
  mode: OperatingMode;
  onModeChange: (mode: OperatingMode) => void;
  section: PrimarySection;
  onSectionChange: (section: PrimarySection) => void;
  activeContext: ActiveContextInfo;
}

const NAV_ITEMS: ReadonlyArray<{ id: 'pay' | 'swap-earn' | 'verify'; label: string }> = [
  { id: 'pay', label: 'Pay' },
  { id: 'swap-earn', label: 'Swap & Earn' },
  { id: 'verify', label: 'Verify' },
];

export function HeaderBar({
  mode,
  onModeChange,
  section,
  onSectionChange,
  activeContext,
}: HeaderBarProps) {
  return (
    <header className="site-header">
      <div className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <div className="brand-mark" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <rect x="2" y="3" width="6.5" height="14" stroke="#10b981" strokeWidth="1.6" />
                <rect x="11.5" y="3" width="6.5" height="14" stroke="#f59e0b" strokeWidth="1.6" />
                <line x1="10" y1="2" x2="10" y2="18" stroke="#6c7a91" strokeWidth="1" strokeDasharray="2 2" />
              </svg>
            </div>
            <div>
              <h1 className="brand-title">Twofold</h1>
              <p className="brand-sub">Private payments, swaps &amp; yield on BNB Chain — Privacy Pools v2</p>
            </div>
          </div>

          <div className="header-controls">
            <div className="mode-bar" role="group" aria-label="Network mode">
              <button
                type="button"
                className="mode-btn mode-btn--testnet"
                aria-pressed={mode === 'bsc-testnet-live'}
                onClick={() => onModeChange('bsc-testnet-live')}
              >
                BSC Testnet (Live)
              </button>
              <button
                type="button"
                className="mode-btn mode-btn--mainnet"
                aria-pressed={mode === 'bsc-mainnet-live'}
                onClick={() => onModeChange('bsc-mainnet-live')}
              >
                BSC Mainnet (0xbow Live)
              </button>
            </div>

            <details className="privacy-drawer">
              <summary className="privacy-pill">
                <span>Network Privacy</span>
                <span className="privacy-pill-meta mono">0 Shielded RPC Leaks</span>
              </summary>
              <div className="privacy-drawer-body">
                <dl className="kv-list">
                  <dt>Transport Mode</dt>
                  <dd>
                    {mode === 'fork-evidence'
                      ? 'Offline Recorded Evidence (0 network requests)'
                      : 'Browser Direct Allowlisted HTTPS (IP visible to RPC/ASP/Relayer; 0 external CDNs)'}
                  </dd>
                  <dt>Shielded Pool Reads</dt>
                  <dd>
                    <strong>0 targeted pool/Keystore RPC queries</strong> ({activeContext.liveRequests} bulk mirror calls this session; notes, nullifiers &amp; viewing keys answered locally)
                  </dd>
                  <dt>Browser Leak Guard</dt>
                  <dd className="mono">
                    {activeContext.guardViolations} violations · Strict CSP · SHA-256 Pinned Circuits
                  </dd>
                  <dt>IP-Level Mixnet (CLI)</dt>
                  <dd>
                    Run <code>apps/cli</code> for dual-exit Nym Mixnet IP separation (last verified exits:{' '}
                    <span className="mono">{activeContext.exitIp}</span> via <span className="mono">{activeContext.gateway}</span>)
                  </dd>
                </dl>
                <div className="btn-row mt-sm">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => onSectionChange('audit-evidence')}
                  >
                    Mainnet Watch &amp; Audit Ledger
                  </button>
                  <a
                    href="https://github.com/sidecoo/twofold"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn"
                  >
                    GitHub Source ↗
                  </a>
                </div>
              </div>
            </details>
          </div>
        </div>
      </div>

      <nav className="primary-nav" aria-label="Primary sections">
        <div className="primary-nav-inner">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="nav-link"
              aria-current={section === item.id ? 'page' : undefined}
              onClick={() => onSectionChange(item.id)}
            >
              {item.label}
            </button>
          ))}
          <button
            type="button"
            className="nav-link"
            aria-current={section === 'audit-evidence' ? 'page' : undefined}
            onClick={() => onSectionChange('audit-evidence')}
          >
            Mainnet &amp; Proofs
          </button>
        </div>
      </nav>
    </header>
  );
}
