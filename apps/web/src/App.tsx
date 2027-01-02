import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { HeaderBar, type OperatingMode, type PrimarySection } from './components/HeaderBar.tsx';
import { PrivacyPoolsPanel } from './components/PrivacyPoolsPanel.tsx';
import { ReceiptAuditorPanel } from './components/ReceiptAuditorPanel.tsx';
import { MainnetWatchPanel } from './components/MainnetWatchPanel.tsx';
import { VisibilityEvidencePanel } from './components/VisibilityEvidencePanel.tsx';
import {
  BSC_MAINNET_READONLY_PROFILE,
  DEFAULT_TESTNET_PROFILE,
  armBrowserLeakGuard,
  runLiveEgressPolicyProbes,
  setBrowserGuardTestnetAllowlist,
  type PaymentReceiptV1,
  type ContextRole,
  type GuardViolation,
  type PlantedProbeResult,
} from './lib/core-bridge.ts';
import type { LiveSessionFactory } from './lib/live-session.ts';
import { installFormValidationA11y } from './lib/form-a11y.ts';
import { BROWSER_VERIFY, LIVE_TWO_CONTEXTS, MAINNET_ANONYMITY_SNAPSHOT, MAINNET_AUDIT } from './data/captures.ts';

function initialSectionFromLocation(): PrimarySection {
  if (typeof window !== 'undefined') {
    if (window.location.hash.startsWith('#receipt=') || window.location.pathname.endsWith('/verify')) {
      return 'verify';
    }
    if (window.location.hash.startsWith('#pay=')) {
      return 'pay';
    }
  }
  return 'pay';
}

function initialPaymentLinkFromLocation(): string | null {
  if (typeof window !== 'undefined' && window.location.hash.startsWith('#pay=')) {
    return window.location.href;
  }
  return null;
}

type ProofsTabId = 'proofs-k-eff' | 'oxide-ethbeat' | 'egress-visibility' | 'evidence';

const PROOFS_TABS: ReadonlyArray<{ id: ProofsTabId; label: string }> = [
  { id: 'proofs-k-eff', label: 'Mainnet Proofs & k_eff' },
  { id: 'oxide-ethbeat', label: 'Oxide Watch & ETHBEAT' },
  { id: 'egress-visibility', label: 'Leak Self-Test & Visibility' },
  { id: 'evidence', label: 'Evidence Ledger' },
];

export interface AppProps {
  sessionFactory?: LiveSessionFactory;
}

export function App({ sessionFactory }: AppProps = {}) {
  const [mode, setMode] = useState<OperatingMode>('bsc-testnet-live');
  const [section, setSection] = useState<PrimarySection>(initialSectionFromLocation);
  const [proofsTab, setProofsTab] = useState<ProofsTabId>('proofs-k-eff');
  const [initialPaymentLink] = useState<string | null>(initialPaymentLinkFromLocation);
  const [activeRole, setActiveRole] = useState<ContextRole>('deposit');
  const [guardViolations, setGuardViolations] = useState<GuardViolation[]>([]);
  const [liveRequests, setLiveRequests] = useState(0);
  const [exportedReceipt, setExportedReceipt] = useState<PaymentReceiptV1 | null>(null);
  const [probeResults, setProbeResults] = useState<PlantedProbeResult[] | null>(null);
  const guardArmedRef = useRef(false);

  const handleProofsTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const idx = PROOFS_TABS.findIndex((t) => t.id === proofsTab);
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % PROOFS_TABS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + PROOFS_TABS.length) % PROOFS_TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = PROOFS_TABS.length - 1;
    if (nextIdx !== null) {
      e.preventDefault();
      const next = PROOFS_TABS[nextIdx]!;
      setProofsTab(next.id);
      const el = document.getElementById(`proofs-tab-${next.id}`);
      el?.focus();
      el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  };

  useEffect(() => {
    const guard = armBrowserLeakGuard(
      (v) => {
        setGuardViolations((prev) => [...prev, v]);
      },
      { testnetLive: true },
    );
    guardArmedRef.current = true;
    const cleanupForms = installFormValidationA11y(document);
    return () => {
      guardArmedRef.current = false;
      guard.uninstall();
      cleanupForms();
    };
  }, []);

  useEffect(() => {
    if (!guardArmedRef.current) return;
    setBrowserGuardTestnetAllowlist(mode !== 'fork-evidence');
  }, [mode]);

  const handleSwitchContext = (next: 'deposit' | 'spend') => {
    setActiveRole(next);
  };

  const handleExportReceipt = (receipt: PaymentReceiptV1) => {
    setExportedReceipt(receipt);
    setSection('verify');
  };

  const activeContextBanner = useMemo(() => {
    if (mode === 'bsc-mainnet-live') {
      return {
        role: activeRole,
        clientId: 'twofold-mainnet-chain56',
        gateway: 'optional-cli-nym:9001',
        exitIp: '185.175.58.218 / 89.36.161.171 (CLI Nym verified)',
        rpcUrl: BSC_MAINNET_READONLY_PROFILE.rpcUrl,
        guardViolations: guardViolations.length,
        liveRequests,
      };
    }
    if (activeRole === 'deposit') {
      return {
        role: 'deposit' as const,
        clientId: BROWSER_VERIFY.V2.deposit.clientId,
        gateway: `${LIVE_TWO_CONTEXTS.gateways[0]!.host}:9001`,
        exitIp: LIVE_TWO_CONTEXTS.a.exitIp,
        rpcUrl: DEFAULT_TESTNET_PROFILE.rpcUrl,
        guardViolations: guardViolations.length,
        liveRequests,
      };
    }
    return {
      role: 'spend' as const,
      clientId: BROWSER_VERIFY.V2.spend.clientId,
      gateway: `${LIVE_TWO_CONTEXTS.gateways[1]!.host}:9001`,
      exitIp: LIVE_TWO_CONTEXTS.b.exitIp,
      rpcUrl: DEFAULT_TESTNET_PROFILE.fallbackRpcUrls?.[0] ?? DEFAULT_TESTNET_PROFILE.rpcUrl,
      guardViolations: guardViolations.length,
      liveRequests,
    };
  }, [mode, activeRole, guardViolations.length, liveRequests]);

  return (
    <div className="app-shell">
      <HeaderBar
        mode={mode}
        onModeChange={(nextMode) => {
          setMode(nextMode);
          if (activeRole === 'readonly') {
            setActiveRole('deposit');
          }
        }}
        section={section}
        onSectionChange={setSection}
        activeContext={activeContextBanner}
      />

      <main className="main-content">
        {mode === 'bsc-testnet-live' && (
          <div className="mode-banner mode-banner--testnet" role="note">
            <span>
              <strong>BSC Testnet Live (Chain 97):</strong> Instant zero-MetaMask ephemeral wallet + 0.005 tBNB faucet connected to live Privacy Pools v2 contracts, ASP (2-min batches), and Relayer via allowlisted HTTPS.
            </span>
            <button
              type="button"
              className="badge badge--mainnet badge-link"
              onClick={() => setSection('audit-evidence')}
            >
              Mainnet 5/5 · 14 Verified Txs ↗
            </button>
          </div>
        )}
        {mode === 'bsc-mainnet-live' && (
          <div className="mode-banner mode-banner--mainnet" role="note">
            <span>
              <strong>BSC Mainnet (0xbow Live · Chain 56):</strong> Official pool{' '}
              <code>0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed</code> ({MAINNET_ANONYMITY_SNAPSHOT.overallKNominal} deposits · {MAINNET_ANONYMITY_SNAPSHOT.inPoolTransfers} in-pool transfers · {MAINNET_ANONYMITY_SNAPSHOT.totalWithdrawals} withdrawals · {MAINNET_AUDIT.relayerSignerSharePct.toFixed(1)}% relayer share). Read-only until you opt-in with MetaMask (&le; 0.05 BNB recommended).
            </span>
            <span className="badge badge--mainnet">Opt-In MetaMask · 0 Shielded RPC Leaks</span>
          </div>
        )}
        {mode === 'fork-evidence' && (
          <div className="mode-banner mode-banner--fork" role="note">
            <span>
              <strong>Recorded Evidence (Zero-Network Mode):</strong> Offline inspection of verified Privacy Pools v2 captures (17 fork txs + live Chain-97 &amp; BSC Mainnet receipts, 14 Groth16 proofs, 0 targeted RPC reads).
            </span>
            <button
              type="button"
              className="badge badge--deposit badge-link"
              onClick={() => setMode('bsc-testnet-live')}
            >
              Return to Live Wallet
            </button>
          </div>
        )}

        {(section === 'pay' || section === 'swap-earn') && (
          <PrivacyPoolsPanel
            mode={mode}
            activeSection={section}
            activeRole={activeRole}
            onSwitchContext={handleSwitchContext}
            onExportReceipt={handleExportReceipt}
            onOpenVerify={() => setSection('verify')}
            onOpenMainnetProofs={() => {
              setProofsTab('proofs-k-eff');
              setSection('audit-evidence');
            }}
            onOpenAuditEvidence={() => {
              setProofsTab('oxide-ethbeat');
              setSection('audit-evidence');
            }}
            onSelectMode={setMode}
            onLiveRequestsChange={setLiveRequests}
            sessionFactory={sessionFactory}
            initialPaymentLink={initialPaymentLink}
          />
        )}

        {section === 'verify' && (
          <ReceiptAuditorPanel
            initialReceipt={exportedReceipt}
            liveMode={mode !== 'fork-evidence'}
          />
        )}

        {section === 'audit-evidence' && (
          <div className="tabs" data-testid="mainnet-proofs-tabs">
            <div
              className="tablist"
              role="tablist"
              aria-label="Mainnet and Proofs sections"
              onKeyDown={handleProofsTabKeyDown}
            >
              {PROOFS_TABS.map((t) => (
                <button
                  key={t.id}
                  id={`proofs-tab-${t.id}`}
                  type="button"
                  role="tab"
                  aria-selected={proofsTab === t.id}
                  tabIndex={proofsTab === t.id ? 0 : -1}
                  className="tab-btn"
                  onClick={(e) => {
                    setProofsTab(t.id);
                    e.currentTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div
              role="tabpanel"
              aria-labelledby="proofs-tab-proofs-k-eff"
              hidden={proofsTab !== 'proofs-k-eff'}
            >
              <MainnetWatchPanel view="proofs-k-eff" />
            </div>

            <div
              role="tabpanel"
              aria-labelledby="proofs-tab-oxide-ethbeat"
              hidden={proofsTab !== 'oxide-ethbeat'}
            >
              <MainnetWatchPanel view="oxide-ethbeat" />
            </div>

            <div
              role="tabpanel"
              aria-labelledby="proofs-tab-egress-visibility"
              hidden={proofsTab !== 'egress-visibility'}
            >
              <div className="tabpanel-inner">
                <section className="panel" aria-labelledby="egress-probe-heading">
                  <div className="panel-header">
                    <div>
                      <h2 id="egress-probe-heading" className="panel-title">
                        Zero-Leak Mirror &amp; Egress Policy Self-Test
                      </h2>
                      <p className="panel-subtitle">
                        Runs Twofold&apos;s live <code>EgressPolicy</code> against 5 user-specific RPC leak vectors (including <code>PoolVault.commitments(c)</code>, <code>Keystore.nullifyingKeys</code>, and SDK 1.1.0 <code>ppWETH.allowance</code>) locally in your browser.
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn btn--deposit"
                      onClick={() => setProbeResults(runLiveEgressPolicyProbes('spend'))}
                    >
                      Fire 5 Planted Targeted Leaks
                    </button>
                  </div>
                  {probeResults && (
                    <ul className="receipt-steps">
                      {probeResults.map((r) => (
                        <li
                          key={r.id}
                          className={`receipt-step ${r.refused ? 'receipt-step--ok' : 'receipt-step--fail'}`}
                        >
                          <div>
                            <strong>{r.label}</strong>{' '}
                            <span className="mono field-hint">({r.method} · {r.selectorOrParam})</span>
                            <div className="field-hint">{r.message}</div>
                          </div>
                          <span className={`badge ${r.refused ? 'badge--deposit' : 'badge--danger'}`}>
                            {r.refused ? 'REFUSED (EgressRefused)' : 'LEAKED'}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
                <VisibilityEvidencePanel view="visibility" />
              </div>
            </div>

            <div
              role="tabpanel"
              aria-labelledby="proofs-tab-evidence"
              hidden={proofsTab !== 'evidence'}
            >
              <VisibilityEvidencePanel view="evidence" />
            </div>
          </div>
        )}
      </main>

      <footer className="app-footer">
        <div className="app-footer-inner">
          <span>
            Twofold · Privacy Pools v2 Wallet for BNB Smart Chain ·{' '}
            <a
              href="https://github.com/sidecoo/twofold"
              target="_blank"
              rel="noopener noreferrer"
            >
              github.com/sidecoo/twofold
            </a>
          </span>
          <div className="btn-row">
            <button
              type="button"
              className="link-btn"
              onClick={() => setMode(mode === 'fork-evidence' ? 'bsc-testnet-live' : 'fork-evidence')}
            >
              {mode === 'fork-evidence' ? 'Exit Recorded Evidence' : 'Inspect Recorded Evidence (Offline)'}
            </button>
            <span className="mono">
              0 Targeted Shielded-Pool RPC Leaks · SHA-256 Pinned Circuits · Zero External CDNs
            </span>
          </div>
        </div>
      </footer>
    </div>
  );
}
