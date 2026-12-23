import { useState } from 'react';
import {
  BSC_MAINNET_READONLY_PROFILE,
  DEFAULT_DOH_ENDPOINTS,
  DEFAULT_TESTNET_PROFILE,
  EPOCH_BLOCKS,
  assertContextsDistinct,
  formatEther,
  probeMainnetOverNym,
  type ContextRole,
  type MainnetReadonlyOverview,
} from '../lib/core-bridge.ts';
import {
  BROWSER_VERIFY,
  FORK_E2E_SUMMARY,
  LIVE_CHAIN97_DEPLOYMENT,
  LIVE_TWO_CONTEXTS,
  MAINNET_AUDIT,
} from '../data/captures.ts';
import type { OperatingMode } from './HeaderBar.tsx';

export interface ContextProfileState {
  role: 'deposit' | 'spend';
  clientId: string;
  indexedDbStore: string;
  gateway: string;
  exitIp: string;
  rpcProvider: string;
  relayerPolicy: string;
  broadcastPolicy: string;
}

interface ContextConsoleProps {
  mode: OperatingMode;
  activeRole: ContextRole;
  depositCtx: ContextProfileState;
  spendCtx: ContextProfileState;
  onSwitchContext: (next: 'deposit' | 'spend') => void;
  onRotateIdentities: () => void;
  switchLog: readonly string[];
}

export function ContextConsole({
  mode,
  activeRole,
  depositCtx,
  spendCtx,
  onSwitchContext,
  onRotateIdentities,
  switchLog,
}: ContextConsoleProps) {
  const [collisionTestResult, setCollisionTestResult] = useState<string | null>(null);
  const [mainnetProbe, setMainnetProbe] = useState<{
    loading: boolean;
    overview?: MainnetReadonlyOverview;
    routeEntries?: number;
    clientId?: string;
    error?: string;
  }>({ loading: false });

  const [testnetAspUrl, setTestnetAspUrl] = useState(DEFAULT_TESTNET_PROFILE.aspUrl);
  const [testnetRelayerUrl, setTestnetRelayerUrl] = useState(DEFAULT_TESTNET_PROFILE.relayerUrl);
  const [testnetRpcUrl, setTestnetRpcUrl] = useState(DEFAULT_TESTNET_PROFILE.rpcUrl);
  const [testnetSavedNote, setTestnetSavedNote] = useState<string | null>(null);

  const handleSimulateCollision = () => {
    try {
      assertContextsDistinct(depositCtx.exitIp, depositCtx.exitIp);
      setCollisionTestResult('Unexpected pass');
    } catch (err) {
      setCollisionTestResult(err instanceof Error ? err.message : String(err));
    }
  };

  const handleVerifyDistinct = () => {
    try {
      assertContextsDistinct(depositCtx.exitIp, spendCtx.exitIp);
      setCollisionTestResult(
        `PASS (Recorded Capture Profile) — Deposit exit ${depositCtx.exitIp} ≠ Spend exit ${spendCtx.exitIp}. Recorded capture profiles pass exit-separation guard (use CLI or Mainnet Read-Only Probe for live Nym tunnel execution).`,
      );
    } catch (err) {
      setCollisionTestResult(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunMainnetProbe = async () => {
    setMainnetProbe({ loading: true });
    try {
      const res = await probeMainnetOverNym();
      setMainnetProbe({
        loading: false,
        overview: res.overview,
        routeEntries: res.routeEntries,
        clientId: res.clientId,
      });
    } catch (err) {
      setMainnetProbe({
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return (
    <div className="tabpanel-inner">
      {/* Top KPI Strip */}
      <section className="grid-4" aria-label="Key security invariants">
        <div className="kpi-card">
          <span className="kpi-label">Wire Requests Verified (I1)</span>
          <span className="kpi-value">1,054</span>
          <span className="kpi-note">0 targeted reads · 1,057 route-log entries</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">SDK Default vs Twofold Leaks</span>
          <span className="kpi-value kpi-value--deposit">53 → 0</span>
          <span className="kpi-note">Incl. ppWETH.allowance sealed locally</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Planted Leaks Refused</span>
          <span className="kpi-value kpi-value--spend">4 / 4 + 404</span>
          <span className="kpi-note">EgressPolicy + ASP /labels/:n/status 404</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Pinned DoH Over Mixnet</span>
          <span className="kpi-value">9.9.9.9</span>
          <span className="kpi-note">Quad9 · 9/9 distinct exits · 12.3s median setup</span>
        </div>
      </section>

      {/* Dual-Context Isolation Comparison */}
      <section className="panel" aria-labelledby="dual-ctx-heading">
        <div className="panel-header">
          <div>
            <h2 id="dual-ctx-heading" className="panel-title">
              Dual-Context Network Isolation (Deposit vs Spend)
            </h2>
            <p className="panel-subtitle">
              One Nym tunnel identity per process/page. The CLI runs deposit and spend in separate OS processes; in this static web console, the buttons below switch the inspected profile view (real browser context teardown wipes{' '}
              <code>wasm-client-storage-&lt;clientId&gt;</code> on close and reloads from the static origin; an offline Service Worker shell is planned for the next milestone).
            </p>
          </div>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn--deposit"
              disabled={mode === 'mainnet-readonly' || activeRole === 'deposit'}
              onClick={() => onSwitchContext('deposit')}
            >
              Switch to Deposit Context
            </button>
            <button
              type="button"
              className="btn btn--spend"
              disabled={mode === 'mainnet-readonly' || activeRole === 'spend'}
              onClick={() => onSwitchContext('spend')}
            >
              Switch to Spend Context
            </button>
            <button type="button" className="btn" onClick={onRotateIdentities}>
              Rotate Ephemeral Context IDs
            </button>
          </div>
        </div>

        <div className="grid-2">
          <article
            className={`ctx-card ctx-card--deposit ${activeRole === 'deposit' && mode !== 'mainnet-readonly' ? 'ctx-card--active' : ''}`}
          >
            <div className="btn-row">
              <span className="badge badge--deposit">◆ Deposit Context</span>
              {activeRole === 'deposit' && mode !== 'mainnet-readonly' && (
                <span className="badge badge--neutral">Preview Profile</span>
              )}
            </div>
            <dl className="kv-list">
              <dt>Nym Client ID</dt>
              <dd className="mono">{depositCtx.clientId}</dd>
              <dt>IndexedDB Store</dt>
              <dd className="mono">{depositCtx.indexedDbStore}</dd>
              <dt>Entry Gateway</dt>
              <dd className="mono">{depositCtx.gateway}</dd>
              <dt>Recorded Capture Exit IP</dt>
              <dd className="mono">{depositCtx.exitIp}</dd>
              <dt>Primary RPC</dt>
              <dd className="mono">{depositCtx.rpcProvider}</dd>
              <dt>Relayer Policy</dt>
              <dd>{depositCtx.relayerPolicy}</dd>
              <dt>Broadcast Policy</dt>
              <dd>{depositCtx.broadcastPolicy}</dd>
            </dl>
          </article>

          <article
            className={`ctx-card ctx-card--spend ${activeRole === 'spend' && mode !== 'mainnet-readonly' ? 'ctx-card--active' : ''}`}
          >
            <div className="btn-row">
              <span className="badge badge--spend">▲ Spend Context</span>
              {activeRole === 'spend' && mode !== 'mainnet-readonly' && (
                <span className="badge badge--neutral">Preview Profile</span>
              )}
            </div>
            <dl className="kv-list">
              <dt>Nym Client ID</dt>
              <dd className="mono">{spendCtx.clientId}</dd>
              <dt>IndexedDB Store</dt>
              <dd className="mono">{spendCtx.indexedDbStore}</dd>
              <dt>Entry Gateway</dt>
              <dd className="mono">{spendCtx.gateway}</dd>
              <dt>Recorded Capture Exit IP</dt>
              <dd className="mono">{spendCtx.exitIp}</dd>
              <dt>Primary RPC</dt>
              <dd className="mono">{spendCtx.rpcProvider}</dd>
              <dt>Relayer Policy</dt>
              <dd>{spendCtx.relayerPolicy}</dd>
              <dt>Broadcast Policy</dt>
              <dd>{spendCtx.broadcastPolicy}</dd>
            </dl>
          </article>
        </div>

        <div className="btn-row">
          <button type="button" className="btn btn--deposit" onClick={handleVerifyDistinct}>
            Verify Recorded Capture Isolation (assertContextsDistinct)
          </button>
          <button type="button" className="btn btn--danger" onClick={handleSimulateCollision}>
            Simulate Exit IP Collision (Trigger ExitIpCollisionError)
          </button>
        </div>

        {collisionTestResult && (
          <div
            className={`callout ${collisionTestResult.startsWith('PASS') ? 'callout--deposit' : 'callout--danger'}`}
            role="status"
          >
            <span className="mono">{collisionTestResult}</span>
          </div>
        )}

        {switchLog.length > 0 && (
          <div>
            <p className="field-hint">Console profile inspection log (0 clearnet requests):</p>
            <pre className="code-block">{switchLog.join('\n')}</pre>
          </div>
        )}
      </section>

      {/* Live BSC Testnet (Chain 97) Deployment & Smoke Test Ledger */}
      {mode !== 'mainnet-readonly' && (
        <section className="panel" aria-labelledby="live-chain97-heading">
          <div className="panel-header">
            <div>
              <h2 id="live-chain97-heading" className="panel-title">
                Live BSC Testnet Deployment (Chain 97 · Public BscScan &amp; Sourcify Verified)
              </h2>
              <p className="panel-subtitle">
                Deployed live on public BSC Testnet (blocks{' '}
                <span className="mono">
                  {LIVE_CHAIN97_DEPLOYMENT.deploymentBlock.toLocaleString()}–
                  {LIVE_CHAIN97_DEPLOYMENT.lastDeployBlock.toLocaleString()}
                </span>
                , <span className="mono">{LIVE_CHAIN97_DEPLOYMENT.totalDeployTxs}</span> txs). All 6 core contracts
                verified exact match on Sourcify + 4 live smoke transactions verified via <code>cast call</code>.
              </p>
            </div>
            <span className="badge badge--deposit">Live on BSC Testnet (97)</span>
          </div>

          <div
            tabIndex={0}
            role="region"
            aria-labelledby="live-contracts-caption"
            className="table-wrapper"
          >
            <table className="data-table data-table--stackable">
              <caption id="live-contracts-caption">
                Live Privacy Pools v2 core, swaps, and simulated yield contracts on BSC Testnet (chain 97)
              </caption>
              <thead>
                <tr>
                  <th>Contract</th>
                  <th>Live Chain-97 Address</th>
                  <th>Role</th>
                  <th>Verification</th>
                </tr>
              </thead>
              <tbody>
                {LIVE_CHAIN97_DEPLOYMENT.contractRows.map((row) => (
                  <tr key={row.name}>
                    <th>{row.name}</th>
                    <td data-label="Address" className="mono">
                      <a
                        href={`https://testnet.bscscan.com/address/${row.address}`}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {row.address}
                      </a>
                    </td>
                    <td data-label="Role">{row.role}</td>
                    <td data-label="Verification">
                      <span className="badge badge--neutral">{row.verified}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div
            tabIndex={0}
            role="region"
            aria-labelledby="live-smoke-caption"
            className="table-wrapper"
          >
            <table className="data-table data-table--stackable">
              <caption id="live-smoke-caption">
                Live Chain-97 on-chain smoke test (Keystore registration, 0.001 tBNB Groth16 deposit, ASP root update)
              </caption>
              <thead>
                <tr>
                  <th>Step</th>
                  <th>Action</th>
                  <th>Block / Gas</th>
                  <th>Live BscScan Tx</th>
                  <th>On-Chain Verification</th>
                </tr>
              </thead>
              <tbody>
                {LIVE_CHAIN97_DEPLOYMENT.smokeTxs.map((tx) => (
                  <tr key={tx.hash}>
                    <th className="mono">{tx.step}</th>
                    <td data-label="Action">{tx.action}</td>
                    <td data-label="Block / Gas" className="mono">
                      {tx.block.toLocaleString()} · {tx.gasUsed.toLocaleString()} gas
                    </td>
                    <td data-label="Tx" className="mono">
                      <a
                        href={`https://testnet.bscscan.com/tx/${tx.hash}`}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {tx.hash.slice(0, 10)}…{tx.hash.slice(-6)}
                      </a>
                    </td>
                    <td data-label="Verification">{tx.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Mode-specific Workspace Section */}
      {mode === 'fork-evidence' && (
        <section className="panel" aria-labelledby="fork-replay-heading">
          <div className="panel-header">
            <div>
              <h2 id="fork-replay-heading" className="panel-title">
                I1 Fork Verification Replay — Recorded Fork Evidence
              </h2>
              <p className="panel-subtitle">
                Network <code>{FORK_E2E_SUMMARY.network}</code> (chain 97 fork, deploy block{' '}
                <span className="mono">{FORK_E2E_SUMMARY.deployBlock.toLocaleString()}</span>,{' '}
                <code>EPOCH_BLOCKS = {EPOCH_BLOCKS.toString()}</code>). All 12 steps green in{' '}
                <span className="mono">{FORK_E2E_SUMMARY.totalWallSeconds}s</span> with 17 transactions &amp; 14 Groth16 proofs.
              </p>
            </div>
            <span className="badge badge--spend">Recorded Fork Evidence</span>
          </div>

          <div
            tabIndex={0}
            role="region"
            aria-labelledby="fork-steps-caption"
            className="table-wrapper"
          >
            <table className="data-table data-table--stackable">
              <caption id="fork-steps-caption">
                All 12 verified I1 integration steps (<code>docs/verify/I1-CORE-CLI.md</code>)
              </caption>
              <thead>
                <tr>
                  <th>Step</th>
                  <th>Flow</th>
                  <th>Context</th>
                  <th>Wall Time</th>
                  <th>Tx / Evidence</th>
                  <th>Verified Assertions</th>
                </tr>
              </thead>
              <tbody>
                {FORK_E2E_SUMMARY.recordedSteps.map((row) => (
                  <tr key={row.step}>
                    <th className="mono">#{row.step}</th>
                    <td data-label="Flow">{row.label}</td>
                    <td data-label="Context">
                      <span
                        className={`badge ${
                          row.ctx === 'deposit'
                            ? 'badge--deposit'
                            : row.ctx === 'spend'
                              ? 'badge--spend'
                              : 'badge--neutral'
                        }`}
                      >
                        {row.ctx}
                      </span>
                    </td>
                    <td data-label="Wall Time" className="mono">
                      {(row.ms / 1000).toFixed(2)} s
                    </td>
                    <td data-label="Tx / Evidence" className="mono">
                      {row.tx}
                    </td>
                    <td data-label="Verified Assertions">{row.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {mode === 'bsc-testnet-live' && (
        <section className="panel" aria-labelledby="testnet-cfg-heading">
          <div className="panel-header">
            <div>
              <h2 id="testnet-cfg-heading" className="panel-title">
                BSC Testnet (Chain 97) · Self-Operated Service Wiring
              </h2>
              <p className="panel-subtitle">
                Configure endpoints for live Nym mixnet sessions. Fail-closed policy: no tunnel, no request; DoH pinned to{' '}
                <code>{DEFAULT_DOH_ENDPOINTS[0]}</code>.
              </p>
            </div>
            <span className="badge badge--deposit">Testnet · Self-Operated</span>
          </div>

          <form
            className="tabpanel-inner"
            onSubmit={(e) => {
              e.preventDefault();
              setTestnetSavedNote(
                `Profile bound to strict EgressPolicy (chainId 97, EPOCH_BLOCKS=${EPOCH_BLOCKS.toString()}, DoH=${DEFAULT_DOH_ENDPOINTS[0]}). Zero clearnet fallback permitted.`,
              );
            }}
          >
            <div className="form-grid">
              <div className="field">
                <label htmlFor="cfg-rpc">Primary BSC Testnet RPC (HTTPS)</label>
                <span id="cfg-rpc-hint" className="field-hint">
                  Must support 10,000-block eth_getLogs &amp; accept Nym exits
                </span>
                <input
                  id="cfg-rpc"
                  type="url"
                  required
                  pattern="https://.*"
                  value={testnetRpcUrl}
                  aria-describedby="cfg-rpc-hint"
                  data-error="cfg-rpc-err"
                  onChange={(e) => setTestnetRpcUrl(e.target.value)}
                />
                <div id="cfg-rpc-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter a valid HTTPS RPC URL (plain HTTP is refused by EgressPolicy).
                </div>
              </div>

              <div className="field">
                <label htmlFor="cfg-asp">Twofold ASP Endpoint (Self-Operated)</label>
                <span id="cfg-asp-hint" className="field-hint">
                  Serves /association-set/root, /leaves, /rules, /decisions; /labels/:n/status returns 404
                </span>
                <input
                  id="cfg-asp"
                  type="url"
                  required
                  pattern="https://.*"
                  value={testnetAspUrl}
                  aria-describedby="cfg-asp-hint"
                  data-error="cfg-asp-err"
                  onChange={(e) => setTestnetAspUrl(e.target.value)}
                />
                <div id="cfg-asp-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter a valid HTTPS ASP endpoint URL.
                </div>
              </div>

              <div className="field">
                <label htmlFor="cfg-relayer">Twofold Relayer Endpoint (Spend Context Only)</label>
                <span id="cfg-relayer-hint" className="field-hint">
                  Blocked in deposit contexts (0 relayer calls during deposit)
                </span>
                <input
                  id="cfg-relayer"
                  type="url"
                  required
                  pattern="https://.*"
                  value={testnetRelayerUrl}
                  aria-describedby="cfg-relayer-hint"
                  data-error="cfg-relayer-err"
                  onChange={(e) => setTestnetRelayerUrl(e.target.value)}
                />
                <div id="cfg-relayer-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter a valid HTTPS relayer endpoint URL.
                </div>
              </div>
            </div>

            <div className="btn-row">
              <button type="submit" className="btn btn--deposit">
                Validate Profile Against Strict EgressPolicy
              </button>
            </div>
            {testnetSavedNote && (
              <div className="callout callout--deposit" role="status">
                {testnetSavedNote}
              </div>
            )}
          </form>

          <div className="callout">
            <strong>Recorded Live Browser &amp; Node Nym Proof:</strong> Browser incognito V2 run verified distinct gateways{' '}
            <code>{BROWSER_VERIFY.V2.gatewaysSeen[0]}</code> &amp; <code>{BROWSER_VERIFY.V2.gatewaysSeen[1]}</code> and exits{' '}
            <code>{BROWSER_VERIFY.V2.deposit.ip}</code> vs <code>{BROWSER_VERIFY.V2.spend.ip}</code>; Node live run verified{' '}
            <code>{LIVE_TWO_CONTEXTS.a.exitIp}</code> (BSC 97) vs <code>{LIVE_TWO_CONTEXTS.b.exitIp}</code> (opBNB 5611).
          </div>
        </section>
      )}

      {mode === 'mainnet-readonly' && (
        <section className="panel" aria-labelledby="mainnet-ro-heading">
          <div className="panel-header">
            <div>
              <h2 id="mainnet-ro-heading" className="panel-title">
                BNB Smart Chain Mainnet (Chain 56) — 0xbow Pool Read-Only Inspector
              </h2>
              <p className="panel-subtitle">
                Browser inspector is strictly read-only through Nym mixnet (zero keys loaded in browser; live BSC Mainnet Nym proof ran via <code>@twofold/core</code>). PoolVault{' '}
                <code>{BSC_MAINNET_READONLY_PROFILE.deployment.poolVault}</code> · ASP{' '}
                <code>{BSC_MAINNET_READONLY_PROFILE.aspUrl}</code>.
              </p>
            </div>
            <div className="btn-row">
              <span className="badge badge--mainnet">Mainnet Read-Only · 0 Funds</span>
              <button
                type="button"
                className="btn"
                disabled={mainnetProbe.loading}
                onClick={handleRunMainnetProbe}
              >
                {mainnetProbe.loading ? 'Bootstrapping Nym Mixnet… (10–25s)' : 'Run Live Nym Mainnet Read-Only Probe'}
              </button>
            </div>
          </div>

          <div className="grid-4">
            <div className="kpi-card">
              <span className="kpi-label">Deposits / Withdrawals / Ragequits</span>
              <span className="kpi-value">219 / 291 / 54</span>
              <span className="kpi-note">{MAINNET_AUDIT.window}</span>
            </div>
            <div className="kpi-card">
              <span className="kpi-label">Single 0xbow Relayer Share</span>
              <span className="kpi-value kpi-value--danger">{MAINNET_AUDIT.relayerSignerSharePct.toFixed(1)}%</span>
              <span className="kpi-note">{MAINNET_AUDIT.relayerSignerCount} withdrawals via 1 signer</span>
            </div>
            <div className="kpi-card">
              <span className="kpi-label">Timing-Identifiable Deposits</span>
              <span className="kpi-value kpi-value--spend">{MAINNET_AUDIT.singleDepositRootUpdatesPct}%</span>
              <span className="kpi-note">{MAINNET_AUDIT.singleDepositRootUpdatesCount} sole deposit per root update</span>
            </div>
            <div className="kpi-card">
              <span className="kpi-label">In-Pool Private Transfers</span>
              <span className="kpi-value kpi-value--danger">{MAINNET_AUDIT.inPoolTransfers}</span>
              <span className="kpi-note">ASP set size: {MAINNET_AUDIT.aspLeavesCount.toLocaleString()} leaves</span>
            </div>
          </div>

          {mainnetProbe.overview && (
            <div className="callout callout--deposit" role="status">
              <strong>Live Nym Mainnet Probe Succeeded</strong> (clientId <code>{mainnetProbe.clientId}</code>, exit{' '}
              <code>{mainnetProbe.overview.exitIp ?? 'unknown'}</code>, block{' '}
              <code>{mainnetProbe.overview.blockNumber.toString()}</code>, ASP leaves{' '}
              <code>{mainnetProbe.overview.asp.approvedSetSize}</code>, rootsMatch:{' '}
              <code>{String(mainnetProbe.overview.asp.rootsMatch)}</code>, relayer{' '}
              <code>{mainnetProbe.overview.relayer.url}</code>, native min{' '}
              <code>{formatEther(mainnetProbe.overview.pool.nativeAsset.minAmount)} BNB</code>,{' '}
              {mainnetProbe.routeEntries} mixnet route entries).
            </div>
          )}

          {mainnetProbe.error && (
            <div className="callout callout--danger" role="alert">
              <strong>Live Nym probe failed (fail-closed, zero clearnet fallback):</strong>{' '}
              <span className="mono">{mainnetProbe.error}</span>
            </div>
          )}

          <div
            tabIndex={0}
            role="region"
            aria-labelledby="mainnet-assets-caption"
            className="table-wrapper"
          >
            <table className="data-table data-table--stackable">
              <caption id="mainnet-assets-caption">
                0xbow BNB Mainnet PoolVault verified balances (exact to the wei, blocks {MAINNET_AUDIT.blocks})
              </caption>
              <thead>
                <tr>
                  <th>Asset</th>
                  <th>On-Chain Pool Balance</th>
                  <th>Deposits</th>
                  <th>Withdrawals</th>
                  <th>Ragequits</th>
                </tr>
              </thead>
              <tbody>
                {MAINNET_AUDIT.poolBalances.map((row) => (
                  <tr key={row.asset}>
                    <th className="mono">{row.asset}</th>
                    <td data-label="Pool Balance" className="mono">{row.balance}</td>
                    <td data-label="Deposits" className="mono">{row.deposits}</td>
                    <td data-label="Withdrawals" className="mono">{row.withdrawals}</td>
                    <td data-label="Ragequits" className="mono">{row.ragequits}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
