import { useEffect, useMemo, useState } from 'react';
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
  const [mode, setMode] = useState<OperatingMode>('fork-evidence');
  const [section, setSection] = useState<PrimarySection>(initialSectionFromLocation);
  const [activeRole, setActiveRole] = useState<ContextRole>('deposit');
  const [guardViolations, setGuardViolations] = useState<GuardViolation[]>([]);
  const [exportedReceipt, setExportedReceipt] = useState<PaymentReceiptV1 | null>(null);
  const [probeResults, setProbeResults] = useState<PlantedProbeResult[] | null>(null);

  useEffect(() => {
    const guard = armBrowserLeakGuard((v) => {
      setGuardViolations((prev) => [...prev, v]);
    });
    const cleanupForms = installFormValidationA11y(document);
    return () => {
      guard.uninstall();
      cleanupForms();
    };
  }, []);

  useEffect(() => {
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
        {mode === 'fork-evidence' && (
          <div className="mode-banner mode-banner--fork" role="note">
            <span>
              <strong>Recorded Fork Evidence (anvil-fork-97-i1):</strong> Instant inspection of verified Privacy Pools v2 captures (17 fork txs + live Chain-97 txs, 14 Groth16 proofs, 0 user-specific RPC leaks) + live in-browser <code>@twofold/core</code> cryptography. Zero external network calls on load.
            </span>
            <span className="badge badge--spend">Recorded Fork Evidence</span>
          </div>
        )}
        {mode === 'bsc-testnet-live' && (
          <div className="mode-banner mode-banner--testnet" role="note">
            <span>
              <strong>BSC Testnet Live (Chain 97):</strong> Browser live testnet mode sends direct HTTPS requests strictly to Twofold&apos;s allowlisted self-operated ASP (<code>twofold-asp.sidecoo.com</code>), Relayer (<code>twofold-relay.sidecoo.com</code>), and public Chain-97 RPC (simulated yield <code>MockAavePool</code> &amp; 1:1 <code>MockRouter</code> swaps). For mixnet-routed RPC/ASP/Relayer traffic, use <code>apps/cli</code> or <code>@twofold/core</code> over Nym.
            </span>
            <span className="badge badge--deposit">Testnet · Direct Allowlisted HTTPS</span>
          </div>
        )}
        {mode === 'mainnet-readonly' && (
          <div className="mode-banner mode-banner--mainnet" role="note">
            <span>
              <strong>BNB Mainnet Read-Only Inspector (Chain 56):</strong> Observing 0xbow Privacy Pools v2 live pool (<code>0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed</code>, {MAINNET_AUDIT.deposits} / {MAINNET_AUDIT.withdrawals} / {MAINNET_AUDIT.ragequits} deposits/withdrawals/ragequits, {MAINNET_AUDIT.relayerSignerSharePct.toFixed(1)}% relayer share). Zero keys loaded in browser (live BSC Mainnet Nym proof executed via <code>@twofold/core</code>).
            </span>
            <span className="badge badge--mainnet">Mainnet Read-Only · 0 Funds</span>
          </div>
        )}

        {section === 'privacy-pools' && (
          <PrivacyPoolsPanel
            mode={mode}
            activeRole={activeRole}
            onSwitchContext={handleSwitchContext}
            onExportReceipt={handleExportReceipt}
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
            <MainnetWatchPanel />
            <VisibilityEvidencePanel />
          </>
        )}
      </main>

      <footer className="app-footer">
        <div className="app-footer-inner">
          <span>
            Twofold · Privacy Pools v2 Wallet (Private Payments, Swaps &amp; Yield) · Testnet / Self-Operated / Simulated Yield &amp; Swaps explicitly labelled ·{' '}
            <a
              href="https://github.com/sidecoo/twofold"
              target="_blank"
              rel="noopener noreferrer"
            >
              github.com/sidecoo/twofold
            </a>
          </span>
          <span className="mono">
            EPOCH_BLOCKS=10,000 · SHA-256 Pinned Circuits · Zero External Assets
          </span>
        </div>
      </footer>
    </div>
  );
}
