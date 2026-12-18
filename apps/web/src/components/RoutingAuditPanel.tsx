import { useMemo, useState, type KeyboardEvent } from 'react';
import {
  DOH_QUAD9,
  EXIT_ATTRIBUTION,
  FORK_E2E_SUMMARY,
  LIVE_TWO_CONTEXTS,
  MAINNET_AUDIT,
  MIRROR_COMPARISON,
  OUTBOUND_FLOWS,
  RPC_LATENCY_BASELINE,
} from '../data/captures.ts';
import {
  runLiveEgressPolicyProbes,
  type ContextRole,
  type PlantedProbeResult,
} from '../lib/core-bridge.ts';

type RoutingTabId = 'flows' | 'source-ip' | 'bypass' | 'latency';

const ROUTING_TABS: ReadonlyArray<{ id: RoutingTabId; label: string }> = [
  { id: 'flows', label: 'Part 1 · Outbound Flows' },
  { id: 'source-ip', label: 'Part 2 · Source IP & Exits' },
  { id: 'bypass', label: 'Part 3 · Bypass Checks (3 Layers)' },
  { id: 'latency', label: 'Part 4 · Latency & Quad9 DoH' },
];

interface RoutingAuditPanelProps {
  activeRole: ContextRole;
}

export function RoutingAuditPanel({ activeRole }: RoutingAuditPanelProps) {
  const [activeTab, setActiveTab] = useState<RoutingTabId>('flows');
  const [compMode, setCompMode] = useState<'i1Full' | 'l2Run1'>('i1Full');
  const [probeResults, setProbeResults] = useState<PlantedProbeResult[] | null>(null);
  const [probeRole, setProbeRole] = useState<ContextRole>(activeRole);

  const comparison = MIRROR_COMPARISON[compMode];

  const handleRunProbes = () => {
    setProbeResults(runLiveEgressPolicyProbes(probeRole));
  };

  const handleTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const idx = ROUTING_TABS.findIndex((t) => t.id === activeTab);
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setActiveTab(ROUTING_TABS[(idx + 1) % ROUTING_TABS.length]!.id);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setActiveTab(ROUTING_TABS[(idx - 1 + ROUTING_TABS.length) % ROUTING_TABS.length]!.id);
    }
  };

  const maxDohMs = useMemo(() => {
    return Math.max(15000, ...DOH_QUAD9.runs.map((r) => r.setupMs));
  }, []);

  return (
    <div className="tabpanel-inner">
      {/* Interactive SDK Default vs Twofold Local Mirror Comparator */}
      <section className="panel" aria-labelledby="mirror-comp-heading">
        <div className="panel-header">
          <div>
            <h2 id="mirror-comp-heading" className="panel-title">
              Interactive Comparator — SDK Default Wiring vs Twofold Local Chain Mirror
            </h2>
            <p className="panel-subtitle">
              Hiding your IP is necessary but insufficient: default <code>@0xbow/privacy-pools-v2-sdk@1.1.0</code> leaks commitments, nullifiers, owner/recipient addresses, and cursors directly to RPC &amp; ASP.
            </p>
          </div>
          <div className="btn-row" role="group" aria-label="Comparison dataset">
            <button
              type="button"
              className={`btn ${compMode === 'i1Full' ? 'btn--deposit' : ''}`}
              aria-pressed={compMode === 'i1Full'}
              onClick={() => setCompMode('i1Full')}
            >
              I1 Full Audit (1,054 Wire Reqs)
            </button>
            <button
              type="button"
              className={`btn ${compMode === 'l2Run1' ? 'btn--deposit' : ''}`}
              aria-pressed={compMode === 'l2Run1'}
              onClick={() => setCompMode('l2Run1')}
            >
              L2 Controlled Fork (Run 1)
            </button>
          </div>
        </div>

        <div className="grid-2">
          <div className="chart-box">
            <h3 className="panel-title">Targeted User-Specific Leaks ({comparison.label})</h3>
            <p className="panel-subtitle">
              Default SDK exposes <strong className="mono">{comparison.sdkLeaks}</strong> targeted RPC reads +{' '}
              <strong className="mono">{comparison.sdkAspCursors}</strong> ASP cursor reads +{' '}
              <code>ppWETH.allowance</code>. Twofold emits <strong className="mono">0</strong>.
            </p>
            <svg
              className="chart-svg"
              viewBox="0 0 480 120"
              role="img"
              aria-label="SDK default leaks versus Twofold zero leaks bar comparison"
            >
              <text x="6" y="34" fill="#fca5a5" fontSize="12" fontFamily="monospace">
                SDK Default
              </text>
              <rect x="115" y="18" width="290" height="24" rx="3" fill="#141a24" stroke="#1f2837" />
              <rect x="115" y="18" width="290" height="24" rx="3" fill="#ef4444" />
              <text x="414" y="35" fill="#fca5a5" fontSize="12" fontFamily="monospace">
                53+ leaks
              </text>

              <text x="6" y="84" fill="#6ee7b7" fontSize="12" fontFamily="monospace">
                Twofold Mirror
              </text>
              <rect x="115" y="68" width="290" height="24" rx="3" fill="#141a24" stroke="#1f2837" />
              <rect x="115" y="68" width="6" height="24" rx="3" fill="#10b981" />
              <text x="414" y="85" fill="#6ee7b7" fontSize="12" fontFamily="monospace">
                0 leaks
              </text>
            </svg>
          </div>

          <div className="ctx-card ctx-card--spend">
            <span className="badge badge--spend">BNB Mainnet Empirical Proof ({MAINNET_AUDIT.window})</span>
            <dl className="kv-list">
              <dt>Pool Activity</dt>
              <dd className="mono">
                {MAINNET_AUDIT.deposits} deposits · {MAINNET_AUDIT.withdrawals} withdrawals · {MAINNET_AUDIT.inPoolTransfers} in-pool transfers
              </dd>
              <dt>Single Relayer Exposure</dt>
              <dd className="mono">
                {MAINNET_AUDIT.relayerSignerSharePct.toFixed(1)}% ({MAINNET_AUDIT.relayerSignerCount}) via 1 0xbow signer
              </dd>
              <dt>Approval Timing Exposure</dt>
              <dd className="mono">
                {MAINNET_AUDIT.singleDepositRootUpdatesPct}% ({MAINNET_AUDIT.singleDepositRootUpdatesCount}) sole deposit between root updates
              </dd>
              <dt>Recipient 0–1 Hop Link</dt>
              <dd className="mono">
                {MAINNET_AUDIT.zeroOrOneHopRecipientPct}% ({MAINNET_AUDIT.zeroOrOneHopCount}) tied to a depositor EOA
              </dd>
              <dt>SDK 1.1.0 Allowance Fix</dt>
              <dd>
                Caught <code>ppWETH.allowance(owner, entrypoint)</code> during I1 yield testing; answered locally without upstream RPC.
              </dd>
            </dl>
          </div>
        </div>

        <div tabIndex={0} role="region" aria-labelledby="mirror-table-caption" className="table-wrapper">
          <table className="data-table data-table--stackable">
            <caption id="mirror-table-caption">
              Call-by-call leak comparison across default SDK wiring and Twofold local chain mirror
            </caption>
            <thead>
              <tr>
                <th>RPC / HTTP Call</th>
                <th>Selector</th>
                <th>Default SDK</th>
                <th>Twofold</th>
                <th>Privacy Consequence / Fix</th>
              </tr>
            </thead>
            <tbody>
              {comparison.breakdown.map((row) => (
                <tr key={row.call}>
                  <th className="mono">{row.call}</th>
                  <td data-label="Selector" className="mono">{row.selector}</td>
                  <td data-label="Default SDK">
                    <span className="badge badge--danger">{row.sdkCount} leaked</span>
                  </td>
                  <td data-label="Twofold">
                    <span className="badge badge--deposit">{row.twofoldCount} leaked</span>
                  </td>
                  <td data-label="Privacy Fix">{row.leak}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Official 4-Part Nym Routing Report Viewer */}
      <section className="panel" aria-labelledby="rr-heading">
        <div className="panel-header">
          <div>
            <h2 id="rr-heading" className="panel-title">
              Nym Routing Report (<code>docs/ROUTING-REPORT.md</code>)
            </h2>
            <p className="panel-subtitle">
              Structured 1:1 with the official Nym Routing Report template. All direct host IPs redacted to RFC 5737{' '}
              <code>203.0.113.7</code>.
            </p>
          </div>
          <span className="badge badge--deposit">4 / 4 Template Parts Verified</span>
        </div>

        <div
          className="tablist"
          role="tablist"
          aria-label="Routing report sections"
          onKeyDown={handleTabKeyDown}
        >
          {ROUTING_TABS.map((tab) => (
            <button
              key={tab.id}
              id={`rr-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className="tab-btn"
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* PART 1: Outbound Flows */}
        <div role="tabpanel" aria-labelledby="rr-tab-flows" hidden={activeTab !== 'flows'}>
          <div tabIndex={0} role="region" aria-labelledby="flows-caption" className="table-wrapper">
            <table className="data-table data-table--stackable">
              <caption id="flows-caption">
                Part 1 — Complete outbound flow table (Mixnet vs documented Clearnet bootstrap exceptions)
              </caption>
              <thead>
                <tr>
                  <th>Flow</th>
                  <th>Destination Host</th>
                  <th>Route</th>
                  <th>Context</th>
                  <th>Purpose</th>
                  <th>Clearnet Reason</th>
                </tr>
              </thead>
              <tbody>
                {OUTBOUND_FLOWS.map((row) => (
                  <tr key={row.flow}>
                    <th>{row.flow}</th>
                    <td data-label="Destination" className="mono">{row.host}</td>
                    <td data-label="Route">
                      <span className={`badge ${row.route === 'mixnet' ? 'badge--deposit' : 'badge--spend'}`}>
                        {row.route}
                      </span>
                    </td>
                    <td data-label="Context" className="mono">{row.context}</td>
                    <td data-label="Purpose">{row.purpose}</td>
                    <td data-label="Clearnet Reason">{row.clearnetReason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* PART 2: Source IP */}
        <div role="tabpanel" aria-labelledby="rr-tab-source-ip" hidden={activeTab !== 'source-ip'}>
          <div className="tabpanel-inner">
            <div className="grid-2">
              <div className="ctx-card ctx-card--deposit">
                <span className="badge badge--deposit">Live Node Dual-Context Capture</span>
                <dl className="kv-list">
                  <dt>Direct IP (Redacted)</dt>
                  <dd className="mono">203.0.113.7 (RFC 5737)</dd>
                  <dt>Deposit Context Exit</dt>
                  <dd className="mono">
                    {LIVE_TWO_CONTEXTS.a.exitIp} via {LIVE_TWO_CONTEXTS.gateways[0]!.host}
                  </dd>
                  <dt>Spend Context Exit</dt>
                  <dd className="mono">
                    {LIVE_TWO_CONTEXTS.b.exitIp} via {LIVE_TWO_CONTEXTS.gateways[1]!.host}
                  </dd>
                  <dt>Outer Sockets Only</dt>
                  <dd className="mono">92.39.63.14:443 (nym-api) + entry gateway :9001</dd>
                </dl>
              </div>
              <div className="ctx-card ctx-card--spend">
                <span className="badge badge--spend">Quad9 Live Exit Diversity (9 / 9 Distinct)</span>
                <p className="field-hint">
                  Every successful live Quad9 DoH session exited through a distinct Nym IPR node:
                </p>
                <pre className="code-block">
                  {DOH_QUAD9.runs
                    .filter((r) => r.ok && r.exitIp)
                    .map((r) => `Run #${String(r.n).padStart(2, '0')}: ${r.exitIp}`)
                    .join('\n')}
                </pre>
              </div>
            </div>

            <div tabIndex={0} role="region" aria-labelledby="attr-caption" className="table-wrapper">
              <table className="data-table data-table--stackable">
                <caption id="attr-caption">
                  Exit IP attribution verified against validator.nymtech.net/api/v1/nym-nodes/described (exit_ipr = true)
                </caption>
                <thead>
                  <tr>
                    <th>Run</th>
                    <th>Observed Exit IP</th>
                    <th>Nym Node ID</th>
                    <th>Declared Hostname</th>
                    <th>exit_ipr</th>
                  </tr>
                </thead>
                <tbody>
                  {EXIT_ATTRIBUTION.map((row) => (
                    <tr key={row.run}>
                      <th className="mono">{row.run}</th>
                      <td data-label="Exit IP" className="mono">{row.ip}</td>
                      <td data-label="Node ID" className="mono">{row.nodeId}</td>
                      <td data-label="Hostname" className="mono">{row.host}</td>
                      <td data-label="exit_ipr">
                        <span className="badge badge--deposit">{String(row.exitIpr)} · Attributed</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* PART 3: Bypass Checks + Live Egress Policy Probe */}
        <div role="tabpanel" aria-labelledby="rr-tab-bypass" hidden={activeTab !== 'bypass'}>
          <div className="tabpanel-inner">
            <div className="callout callout--deposit">
              <strong>Live In-Browser EgressPolicy Audit:</strong> Execute the 4 I1 planted leaks plus the SDK 1.1.0{' '}
              <code>ppWETH.allowance</code> leak directly against the real <code>createProfileEgressPolicy()</code> from{' '}
              <code>@twofold/core</code> right now. Zero packets leave your browser.
            </div>

            <div className="btn-row">
              <label htmlFor="probe-role-select" className="field-hint">
                Test policy role:
              </label>
              <select
                id="probe-role-select"
                value={probeRole}
                onChange={(e) => setProbeRole(e.target.value as ContextRole)}
                className="btn"
              >
                <option value="spend">spend (relayed only)</option>
                <option value="deposit">deposit (broadcast allowed, relayer blocked)</option>
                <option value="readonly">readonly (mainnet inspection)</option>
              </select>
              <button type="button" className="btn btn--danger" onClick={handleRunProbes}>
                Fire 5 Planted Targeted Leaks Against Strict EgressPolicy
              </button>
            </div>

            {probeResults && (
              <div tabIndex={0} role="region" aria-labelledby="live-probe-caption" className="table-wrapper">
                <table className="data-table data-table--stackable">
                  <caption id="live-probe-caption">
                    Live in-browser EgressPolicy refusal results (role: {probeRole})
                  </caption>
                  <thead>
                    <tr>
                      <th>Planted Leak Probe</th>
                      <th>RPC Method</th>
                      <th>Selector / Param</th>
                      <th>Result</th>
                      <th>Exact Refusal Error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {probeResults.map((p) => (
                      <tr key={p.id}>
                        <th>{p.label}</th>
                        <td data-label="Method" className="mono">{p.method}</td>
                        <td data-label="Selector" className="mono">{p.selectorOrParam}</td>
                        <td data-label="Result">
                          <span className={`badge ${p.refused ? 'badge--deposit' : 'badge--danger'}`}>
                            {p.refused ? 'REFUSED (EgressRefused)' : 'FAILED'}
                          </span>
                        </td>
                        <td data-label="Error" className="mono">{p.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div tabIndex={0} role="region" aria-labelledby="bypass-layers-caption" className="table-wrapper">
              <table className="data-table data-table--stackable">
                <caption id="bypass-layers-caption">
                  3-Layer Bypass Defense Matrix (<code>docs/ROUTING-REPORT.md</code> Part 3)
                </caption>
                <thead>
                  <tr>
                    <th>Layer</th>
                    <th>Enforcement Mechanism</th>
                    <th>Recorded Proof</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <th>Layer 1 · Mirror + EgressPolicy</th>
                    <td data-label="Mechanism">
                      <code>@twofold/chain-mirror</code> + <code>YieldLocalRpcInteractor</code> + strict <code>createEgressPolicy</code>
                    </td>
                    <td data-label="Proof">
                      1,054 wire requests, <strong>0</strong> targeted reads, <strong>4/4</strong> planted probes refused, ASP{' '}
                      <code>/labels/:n/status</code> HTTP 404.
                    </td>
                  </tr>
                  <tr>
                    <th>Layer 2 · Runtime Guard + Browser CSP</th>
                    <td data-label="Mechanism">
                      Node <code>installNodeGuard()</code> (sealed post-ready) + Browser <code>installBrowserGuard()</code> + strict{' '}
                      <code>Content-Security-Policy</code>
                    </td>
                    <td data-label="Proof">
                      <strong>2/2</strong> live Node planted clearnet <code>fetch()</code> calls refused; static dist audit confirms{' '}
                      <strong>0</strong> external CDN/font/script URLs.
                    </td>
                  </tr>
                  <tr>
                    <th>Layer 3 · NetLog + Outer Socket Audit</th>
                    <td data-label="Mechanism">
                      Chrome <code>--log-net-log</code> (<code>browser-probe.json</code>) + Node outer socket diagnostics (<code>live-two-contexts.json</code>)
                    </td>
                    <td data-label="Proof">
                      <strong>0</strong> non-tunnel destinations after tunnel ready in Chrome NetLog; Node sockets strictly{' '}
                      <code>92.39.63.14:443</code> + gateway <code>:9001</code>.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* PART 4: Latency & Quad9 DoH */}
        <div role="tabpanel" aria-labelledby="rr-tab-latency" hidden={activeTab !== 'latency'}>
          <div className="tabpanel-inner">
            <div className="chart-box">
              <div className="panel-header">
                <div>
                  <h3 className="panel-title">Quad9 DoH (<code>https://9.9.9.9/dns-query</code>) Live Nym Setup Distribution (12 Runs)</h3>
                  <p className="panel-subtitle">
                    Handshake <strong>12/12 (100%)</strong> · End-to-end <strong>9/12 (75.0%)</strong> · Setup min{' '}
                    <strong className="mono">{DOH_QUAD9.summary.setupMs.min} ms</strong> / median{' '}
                    <strong className="mono">{DOH_QUAD9.summary.setupMs.median} ms</strong> / max{' '}
                    <strong className="mono">{DOH_QUAD9.summary.setupMs.max} ms</strong> (9 ok runs). Runs #4 &amp; #7: Quad9{' '}
                    <code>Query Refused</code>; Run #11: timeout.
                  </p>
                </div>
                <span className="badge badge--neutral">packages/nym-transport/results/doh-quad9.json</span>
              </div>

              <svg
                className="chart-svg"
                viewBox="0 0 720 220"
                role="img"
                aria-label="Quad9 DoH 12-run tunnel setup latency bar chart"
              >
                {DOH_QUAD9.runs.map((run, idx) => {
                  const x = 36 + idx * 56;
                  const maxH = 140;
                  const h = Math.max(8, Math.round((run.setupMs / maxDohMs) * maxH));
                  const y = 165 - h;
                  const fill = run.ok ? '#10b981' : '#ef4444';
                  return (
                    <g key={run.n}>
                      <rect x={x} y={y} width="32" height={h} rx="3" fill={fill} />
                      <text x={x + 16} y={y - 6} textAnchor="middle" fill="#98a6bc" fontSize="10" fontFamily="monospace">
                        {(run.setupMs / 1000).toFixed(1)}s
                      </text>
                      <text x={x + 16} y="185" textAnchor="middle" fill="#eef2f7" fontSize="11" fontFamily="monospace">
                        #{run.n}
                      </text>
                      <text x={x + 16} y="202" textAnchor="middle" fill={run.ok ? '#6ee7b7' : '#fca5a5'} fontSize="10" fontFamily="monospace">
                        {run.ok ? 'OK' : 'FAIL'}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>

            <div className="grid-2">
              <div tabIndex={0} role="region" aria-labelledby="rpc-lat-caption" className="table-wrapper">
                <table className="data-table data-table--stackable">
                  <caption id="rpc-lat-caption">Mixnet vs Direct RPC latency baseline (Day-1 &amp; L1 live)</caption>
                  <thead>
                    <tr>
                      <th>Endpoint</th>
                      <th>Cold Mixnet</th>
                      <th>Warm Mixnet</th>
                      <th>Direct</th>
                    </tr>
                  </thead>
                  <tbody>
                    {RPC_LATENCY_BASELINE.map((r) => (
                      <tr key={r.endpoint}>
                        <th className="mono">{r.endpoint}</th>
                        <td data-label="Cold" className="mono">{(r.coldMs / 1000).toFixed(1)} s</td>
                        <td data-label="Warm" className="mono">{r.warmMixnetMs} ms</td>
                        <td data-label="Direct" className="mono">{r.directMs ? `${r.directMs} ms` : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div tabIndex={0} role="region" aria-labelledby="proof-lat-caption" className="table-wrapper">
                <table className="data-table data-table--stackable">
                  <caption id="proof-lat-caption">Local Groth16 proving time (CPU-only, identical in mixnet &amp; direct)</caption>
                  <thead>
                    <tr>
                      <th>Circuit</th>
                      <th>Runs</th>
                      <th>Min</th>
                      <th>Median</th>
                      <th>Max</th>
                    </tr>
                  </thead>
                  <tbody>
                    {FORK_E2E_SUMMARY.proofTimings.map((p) => (
                      <tr key={p.circuit}>
                        <th className="mono">{p.circuit}</th>
                        <td data-label="Runs" className="mono">{p.runs}</td>
                        <td data-label="Min" className="mono">{p.minMs} ms</td>
                        <td data-label="Median" className="mono">{p.medianMs} ms</td>
                        <td data-label="Max" className="mono">{p.maxMs} ms</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
