import { useEffect, useMemo, useRef, useState } from 'react';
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
import { installFormValidationA11y } from './lib/form-a11y.ts';
import { BROWSER_VERIFY, LIVE_TWO_CONTEXTS, MAINNET_AUDIT } from './data/captures.ts';

function initialSectionFromLocation(): PrimarySection {
  if (typeof window !== 'undefined') {
    if (window.location.hash.startsWith('#receipt=') || window.location.pathname.endsWith('/verify')) {
      return 'receipt-auditor';
    }
  }
  return 'privacy-pools';
}

export function App() {
  const [mode, setMode] = useState<OperatingMode>('bsc-testnet-live');
  const [section, setSection] = useState<PrimarySection>(initialSectionFromLocation);
  const [activeRole, setActiveRole] = useState<ContextRole>('deposit');
  const [guardViolations, setGuardViolations] = useState<GuardViolation[]>([]);
  const [exportedReceipt, setExportedReceipt] = useState<PaymentReceiptV1 | null>(null);
  const [probeResults, setProbeResults] = useState<PlantedProbeResult[] | null>(null);
  const guardArmedRef = useRef(false);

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
    setBrowserGuardTestnetAllowlist(mode === 'bsc-testnet-live');
  }, [mode]);

  const handleSwitchContext = (next: 'deposit' | 'spend') => {
    setActiveRole(next);
  };

  const handleExportReceipt = (receipt: PaymentReceiptV1) => {
    setExportedReceipt(receipt);
    setSection('receipt-auditor');
  };

  const activeContextBanner = useMemo(() => {
    if (mode === 'mainnet-readonly') {
      return {
        role: 'readonly' as const,
        clientId: 'twofold-readonly-chain56',
        gateway: 'dynamic-nym-gateway:9001',
        exitIp: '94.16.119.148 (nym-node 2683)',
        rpcUrl: BSC_MAINNET_READONLY_PROFILE.rpcUrl,
        guardViolations: guardViolations.length,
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
      };
    }
    return {
      role: 'spend' as const,
      clientId: BROWSER_VERIFY.V2.spend.clientId,
      gateway: `${LIVE_TWO_CONTEXTS.gateways[1]!.host}:9001`,
      exitIp: LIVE_TWO_CONTEXTS.b.exitIp,
      rpcUrl: DEFAULT_TESTNET_PROFILE.fallbackRpcUrls?.[0] ?? DEFAULT_TESTNET_PROFILE.rpcUrl,
      guardViolations: guardViolations.length,
    };
  }, [mode, activeRole, guardViolations.length]);

  return (
    <div className="app-shell">
      <HeaderBar
        mode={mode}
        onModeChange={(nextMode) => {
          setMode(nextMode);
          if (nextMode === 'mainnet-readonly') {
            setActiveRole('readonly');
          } else if (activeRole === 'readonly') {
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
              <strong>BSC Testnet Live (Chain 97):</strong> Instant in-browser ephemeral wallet + 1-click free tBNB faucet connected to live Privacy Pools v2 contracts, ASP, and Relayer.
            </span>
            <button
              type="button"
              className="badge badge--mainnet badge-link"
              onClick={() => setSection('visibility-evidence')}
            >
              Verified BSC Mainnet Receipts ↗
            </button>
          </div>
        )}
        {mode === 'mainnet-readonly' && (
          <div className="mode-banner mode-banner--mainnet" role="note">
            <span>
              <strong>BNB Mainnet Read-Only (0xbow Chain 56):</strong> Observing live pool{' '}
              <code>0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed</code> ({MAINNET_AUDIT.deposits} / {MAINNET_AUDIT.withdrawals} / {MAINNET_AUDIT.ragequits} deposits/withdrawals/ragequits, {MAINNET_AUDIT.relayerSignerSharePct.toFixed(1)}% relayer share). Zero keys loaded in browser.
            </span>
            <span className="badge badge--mainnet">Read-Only · 0 Browser Funds</span>
          </div>
        )}
        {mode === 'fork-evidence' && (
          <div className="mode-banner mode-banner--fork" role="note">
            <span>
              <strong>Recorded Evidence (Zero-Network Mode):</strong> Offline inspection of verified Privacy Pools v2 captures (17 fork txs + live Chain-97 &amp; BSC Mainnet receipts, 14 Groth16 proofs, 0 targeted RPC leaks).
            </span>
            <span className="badge badge--spend">Offline Evidence</span>
          </div>
        )}

        {section === 'privacy-pools' && (
          <PrivacyPoolsPanel
            mode={mode}
            activeRole={activeRole}
            onSwitchContext={handleSwitchContext}
            onExportReceipt={handleExportReceipt}
            onOpenVerify={() => setSection('receipt-auditor')}
            onOpenMainnetWatch={() => setSection('visibility-evidence')}
          />
        )}

        {section === 'receipt-auditor' && (
          <ReceiptAuditorPanel
            initialReceipt={exportedReceipt}
            liveTestnetMode={mode === 'bsc-testnet-live'}
          />
        )}

        {section === 'visibility-evidence' && (
          <>
            <MainnetWatchPanel />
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
            <VisibilityEvidencePanel />
          </>
        )}
      </main>

      <footer className="app-footer">
        <div className="app-footer-inner">
          <span>
            Twofold · Privacy Pools v2 Wallet for BNB Smart Chain (Private Payments, Swaps &amp; Yield) ·{' '}
            <a
              href="https://github.com/sidecoo/twofold"
              target="_blank"
              rel="noopener noreferrer"
            >
              github.com/sidecoo/twofold
            </a>
          </span>
          <span className="mono">
            0 Targeted RPC Leaks · SHA-256 Pinned Circuits · Zero External CDNs
          </span>
        </div>
      </footer>
    </div>
  );
}
