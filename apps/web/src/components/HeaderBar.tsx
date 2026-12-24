import type { ContextRole } from '../lib/core-bridge.ts';

export type OperatingMode = 'bsc-testnet-live' | 'mainnet-readonly' | 'fork-evidence';
export type PrimarySection = 'privacy-pools' | 'receipt-auditor' | 'visibility-evidence';

export interface ActiveContextInfo {
  role: ContextRole;
  clientId: string;
  gateway: string;
  exitIp: string;
  rpcUrl: string;
  guardViolations: number;
}

interface HeaderBarProps {
  mode: OperatingMode;
  onModeChange: (mode: OperatingMode) => void;
  section: PrimarySection;
  onSectionChange: (section: PrimarySection) => void;
  activeContext: ActiveContextInfo;
}

const NAV_ITEMS: ReadonlyArray<{ id: PrimarySection; label: string }> = [
  { id: 'privacy-pools', label: 'Privacy Pools Wallet' },
  { id: 'receipt-auditor', label: 'Receipt Auditor (/verify)' },
  { id: 'visibility-evidence', label: 'Mainnet & Privacy' },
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
              <p className="brand-sub">Privacy Pools v2 Wallet — Private Payments, Swaps &amp; Yield · BNB Smart Chain</p>
            </div>
          </div>

          <div className="header-controls">
            <div className="mode-bar" role="group" aria-label="Operating Mode">
              <button
                type="button"
                className="mode-btn mode-btn--testnet"
                aria-pressed={mode === 'bsc-testnet-live'}
                onClick={() => onModeChange('bsc-testnet-live')}
              >
                BSC Testnet Live
              </button>
              <button
                type="button"
                className="mode-btn mode-btn--mainnet"
                aria-pressed={mode === 'mainnet-readonly'}
                onClick={() => onModeChange('mainnet-readonly')}
              >
                Mainnet Read-Only (0xbow)
              </button>
              <button
                type="button"
                className="mode-btn"
                aria-pressed={mode === 'fork-evidence'}
                onClick={() => onModeChange('fork-evidence')}
              >
                Recorded Evidence
              </button>
            </div>

            <details className="privacy-drawer">
              <summary className="privacy-pill">
                <span>Advanced Network Privacy</span>
                <span className="privacy-pill-meta mono">0 RPC Leaks</span>
              </summary>
              <div className="privacy-drawer-body">
                <dl className="kv-list">
                  <dt>Local Chain Mirror</dt>
                  <dd>
                    <strong>0 targeted RPC queries</strong> (epoch-aligned 10,000-block bulk logs &amp; root-verified ASP leaf sets)
                  </dd>
                  <dt>Browser Leak Guard</dt>
                  <dd className="mono">
                    {activeContext.guardViolations} violations · Strict CSP · 0 external CDNs
                  </dd>
                  <dt>Active Context</dt>
                  <dd className="mono">
                    {activeContext.role} ({activeContext.rpcUrl})
                  </dd>
                  <dt>Optional CLI Mixnet</dt>
                  <dd>
                    Run <code>apps/cli</code> for dual-exit Nym Mixnet routing (last verified exits:{' '}
                    <span className="mono">{activeContext.exitIp}</span> via <span className="mono">{activeContext.gateway}</span>)
                  </dd>
                </dl>
                <div className="btn-row mt-sm">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => onSectionChange('visibility-evidence')}
                  >
                    Open Mainnet &amp; Privacy Audit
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
        </div>
      </nav>
    </header>
  );
}
