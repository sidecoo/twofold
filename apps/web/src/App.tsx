import { useEffect, useMemo, useState } from 'react';
import { HeaderBar, type OperatingMode, type PrimarySection } from './components/HeaderBar.tsx';
import { ContextConsole, type ContextProfileState } from './components/ContextConsole.tsx';
import { PrivacyPoolsPanel } from './components/PrivacyPoolsPanel.tsx';
import { RoutingAuditPanel } from './components/RoutingAuditPanel.tsx';
import { VisibilityEvidencePanel } from './components/VisibilityEvidencePanel.tsx';
import {
  BSC_MAINNET_READONLY_PROFILE,
  DEFAULT_TESTNET_PROFILE,
  armBrowserLeakGuard,
  type ContextRole,
  type GuardViolation,
} from './lib/core-bridge.ts';
import { installFormValidationA11y } from './lib/form-a11y.ts';
import { BROWSER_VERIFY, LIVE_TWO_CONTEXTS } from './data/captures.ts';

function randomHex12(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const INITIAL_DEPOSIT_CTX: ContextProfileState = {
  role: 'deposit',
  clientId: BROWSER_VERIFY.V2.deposit.clientId,
  indexedDbStore: BROWSER_VERIFY.V2.deposit.dbsAfter[0]!,
  gateway: `${LIVE_TWO_CONTEXTS.gateways[0]!.host}:9001`,
  exitIp: LIVE_TWO_CONTEXTS.a.exitIp,
  rpcProvider: DEFAULT_TESTNET_PROFILE.rpcUrl,
  relayerPolicy: 'BLOCKED (0 relayer calls in deposit context · G3)',
  broadcastPolicy: 'Entrypoint.deposit / Keystore / Ragequit allowed via mixnet',
};

const INITIAL_SPEND_CTX: ContextProfileState = {
  role: 'spend',
  clientId: BROWSER_VERIFY.V2.spend.clientId,
  indexedDbStore: BROWSER_VERIFY.V2.spend.dbsAfter[0]!,
  gateway: `${LIVE_TWO_CONTEXTS.gateways[1]!.host}:9001`,
  exitIp: LIVE_TWO_CONTEXTS.b.exitIp,
  rpcProvider: DEFAULT_TESTNET_PROFILE.fallbackRpcUrls?.[0] ?? DEFAULT_TESTNET_PROFILE.rpcUrl,
  relayerPolicy: 'ALLOWED (relayed transfer, stealth, cold withdraw, yield withdraw)',
  broadcastPolicy: 'REFUSED (eth_sendRawTransaction & eth_fillTransaction blocked · G7)',
};

export function App() {
  const [mode, setMode] = useState<OperatingMode>('fork-evidence');
  const [section, setSection] = useState<PrimarySection>('contexts');
  const [activeRole, setActiveRole] = useState<ContextRole>('deposit');
  const [depositCtx, setDepositCtx] = useState<ContextProfileState>(INITIAL_DEPOSIT_CTX);
  const [spendCtx, setSpendCtx] = useState<ContextProfileState>(INITIAL_SPEND_CTX);
  const [guardViolations, setGuardViolations] = useState<GuardViolation[]>([]);
  const [switchLog, setSwitchLog] = useState<string[]>([
    '[boot] Browser leak guard armed & sealed (allowSameOrigin: true; cross-origin fetch, XHR, WebSocket, EventSource, sendBeacon blocked)',
    '[boot] CSP active: 0 external CDNs, 0 Google Fonts, 0 third-party scripts',
  ]);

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

  const handleSwitchContext = (next: 'deposit' | 'spend') => {
    const nextStore = next === 'deposit' ? depositCtx.indexedDbStore : spendCtx.indexedDbStore;
    const nextExit = next === 'deposit' ? depositCtx.exitIp : spendCtx.exitIp;
    setActiveRole(next);
    setSwitchLog((prev) => [
      ...prev.slice(-6),
      `[view -> ${next}] Switched inspected console profile to "${next}" (recorded store "${nextStore}", exit ${nextExit}). Real context isolation runs in separate CLI processes or a fresh page reload.`,
    ]);
  };

  const handleRotateIdentities = () => {
    const depId = `twofold-deposit-${randomHex12()}${randomHex12()}`;
    const spId = `twofold-spend-${randomHex12()}${randomHex12()}`;
    setDepositCtx((prev) => ({
      ...prev,
      clientId: depId,
      indexedDbStore: `wasm-client-storage-${depId}`,
    }));
    setSpendCtx((prev) => ({
      ...prev,
      clientId: spId,
      indexedDbStore: `wasm-client-storage-${spId}`,
    }));
    setSwitchLog((prev) => [
      ...prev.slice(-6),
      `[preview-ids] Generated fresh preview clientIds (${depId.slice(0, 26)}… / ${spId.slice(0, 24)}…) in local UI state (no live IndexedDB stores touched).`,
    ]);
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
    const current = activeRole === 'deposit' ? depositCtx : spendCtx;
    return {
      role: current.role,
      clientId: current.clientId,
      gateway: current.gateway,
      exitIp: current.exitIp,
      rpcUrl: current.rpcProvider,
      guardViolations: guardViolations.length,
    };
  }, [mode, activeRole, depositCtx, spendCtx, guardViolations.length]);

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
              <strong>Recorded Fork Evidence (anvil-fork-97-i1):</strong> Inspecting verified I1 captures (17 txs, 14 Groth16 proofs, 1,054 wire requests, 0 leaks) + live in-browser <code>@twofold/core</code> cryptography. Zero external network calls on load.
            </span>
            <span className="badge badge--spend">Recorded Fork Evidence</span>
          </div>
        )}
        {mode === 'bsc-testnet-live' && (
          <div className="mode-banner mode-banner--testnet" role="note">
            <span>
              <strong>BSC Testnet Mode (Chain 97):</strong> Self-operated Twofold ASP &amp; Relayer, simulated yield pool (<code>MockAavePool</code>), Quad9 DoH pinned to <code>9.9.9.9</code> inside Nym mixnet.
            </span>
            <span className="badge badge--deposit">Testnet · Self-Operated</span>
          </div>
        )}
        {mode === 'mainnet-readonly' && (
          <div className="mode-banner mode-banner--mainnet" role="note">
            <span>
              <strong>BNB Mainnet Read-Only Mode (Chain 56):</strong> Observing 0xbow Privacy Pools v2 live pool &amp; 106-day empirical leak dataset through Nym mixnet. Zero keys, zero funds moved.
            </span>
            <span className="badge badge--mainnet">Mainnet Read-Only · 0 Funds</span>
          </div>
        )}

        {section === 'contexts' && (
          <ContextConsole
            mode={mode}
            activeRole={activeRole}
            depositCtx={depositCtx}
            spendCtx={spendCtx}
            onSwitchContext={handleSwitchContext}
            onRotateIdentities={handleRotateIdentities}
            switchLog={switchLog}
          />
        )}

        {section === 'privacy-pools' && (
          <PrivacyPoolsPanel activeRole={activeRole} onSwitchContext={handleSwitchContext} />
        )}

        {section === 'routing-audit' && <RoutingAuditPanel activeRole={activeRole} />}

        {section === 'visibility-evidence' && <VisibilityEvidencePanel />}
      </main>

      <footer className="app-footer">
        <div className="app-footer-inner">
          <span>
            Twofold · Nym Mixnet + Privacy Pools v2 · Testnet / Self-Operated / Simulated Yield explicitly labelled ·{' '}
            <a
              href="https://github.com/boowenchen/twofold"
              target="_blank"
              rel="noopener noreferrer"
            >
              github.com/boowenchen/twofold
            </a>
            {' · '}
            <a
              href="https://youtu.be/uxHpnAKH4jk"
              target="_blank"
              rel="noopener noreferrer"
            >
              Demo Video ↗
            </a>
          </span>
          <span className="mono">
            EPOCH_BLOCKS=10,000 · DoH=9.9.9.9 · Zero External Assets
          </span>
        </div>
      </footer>
    </div>
  );
}
