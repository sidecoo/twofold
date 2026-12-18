import type { ContextRole } from '../lib/core-bridge.ts';

export type OperatingMode = 'fork-evidence' | 'bsc-testnet-live' | 'mainnet-readonly';
export type PrimarySection = 'contexts' | 'privacy-pools' | 'routing-audit' | 'visibility-evidence';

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
  { id: 'contexts', label: 'Dual-Context Console' },
  { id: 'privacy-pools', label: 'Privacy Pools v2' },
  { id: 'routing-audit', label: 'Nym Routing & Mirror Audit' },
  { id: 'visibility-evidence', label: 'Visibility & Evidence' },
];

export function HeaderBar({
  mode,
  onModeChange,
  section,
  onSectionChange,
  activeContext,
}: HeaderBarProps) {
  const ribbonClass =
    mode === 'mainnet-readonly'
      ? 'context-ribbon context-ribbon--readonly'
      : activeContext.role === 'deposit'
        ? 'context-ribbon context-ribbon--deposit'
        : 'context-ribbon context-ribbon--spend';

  return (
    <header>
      <div className={ribbonClass} role="status" aria-live="polite">
        <div className="ribbon-group">
          {mode === 'mainnet-readonly' ? (
            <span className="badge badge--mainnet">● Mainnet Read-Only · Chain 56</span>
          ) : activeContext.role === 'deposit' ? (
            <span className="badge badge--deposit">◆ Deposit Context Active</span>
          ) : (
            <span className="badge badge--spend">▲ Spend Context Active</span>
          )}
          <span className="ribbon-kv">
            <span>Client ID</span>
            <strong className="mono">{activeContext.clientId}</strong>
          </span>
          <span className="ribbon-kv">
            <span>Gateway</span>
            <strong className="mono">{activeContext.gateway}</strong>
          </span>
          <span className="ribbon-kv">
            <span>Exit IP</span>
            <strong className="mono">{activeContext.exitIp}</strong>
          </span>
        </div>
        <div className="ribbon-group">
          <span className="badge badge--deposit">CSP Enforced · 0 External CDNs</span>
          <span className="badge badge--neutral">
            Browser Guard: {activeContext.guardViolations} Leaks
          </span>
          <a
            href="https://github.com/boowenchen/twofold"
            target="_blank"
            rel="noopener noreferrer"
            className="badge badge--neutral"
          >
            GitHub ↗
          </a>
          <a
            href="https://youtu.be/uxHpnAKH4jk"
            target="_blank"
            rel="noopener noreferrer"
            className="badge badge--neutral"
          >
            Demo Video ↗
          </a>
        </div>
      </div>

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
              <p className="brand-sub">Nym Mixnet Transport × Privacy Pools v2 · BNB Smart Chain</p>
            </div>
          </div>

          <div className="mode-bar" role="group" aria-label="Operating Mode">
            <button
              type="button"
              className="mode-btn"
              aria-pressed={mode === 'fork-evidence'}
              onClick={() => onModeChange('fork-evidence')}
            >
              Recorded Fork Evidence (I1)
            </button>
            <button
              type="button"
              className="mode-btn"
              aria-pressed={mode === 'bsc-testnet-live'}
              onClick={() => onModeChange('bsc-testnet-live')}
            >
              BSC Testnet (Chain 97)
            </button>
            <button
              type="button"
              className="mode-btn mode-btn--mainnet"
              aria-pressed={mode === 'mainnet-readonly'}
              onClick={() => onModeChange('mainnet-readonly')}
            >
              BNB Mainnet Read-Only (0xbow)
            </button>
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
