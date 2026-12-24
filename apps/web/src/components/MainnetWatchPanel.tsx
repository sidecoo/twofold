import { useMemo, useState } from 'react';
import {
  ETHBEAT_COMPARISON_ROWS,
  evaluateSpendPrivacyAdvisory,
  getBaselinePqaiWatchReport,
} from '../lib/core-bridge.ts';
import { MAINNET_ANONYMITY_SNAPSHOT, MAINNET_AUDIT, MAINNET_LIVE_PROOF, MAINNET_YIELD_STEALTH_PROOF } from '../data/captures.ts';

export function MainnetWatchPanel() {
  const pqaiReport = useMemo(() => getBaselinePqaiWatchReport(), []);

  // Interactive Pre-Spend k_eff Advisory Calculator (zero network calls)
  const [selectedSymbol, setSelectedSymbol] = useState<'BNB' | 'ppUSDT'>('BNB');
  const [withdrawPct, setWithdrawPct] = useState<number>(100);
  const [holdMinutes, setHoldMinutes] = useState<number>(5);
  const [standardBucket, setStandardBucket] = useState<boolean>(false);

  const selectedPool = useMemo(
    () =>
      MAINNET_ANONYMITY_SNAPSHOT.byAsset.find((a) => a.symbol === selectedSymbol) ??
      MAINNET_ANONYMITY_SNAPSHOT.byAsset[0]!,
    [selectedSymbol],
  );

  const advisory = useMemo(
    () =>
      evaluateSpendPrivacyAdvisory({
        poolKEffective: selectedPool.kEffective,
        holdDurationSec: holdMinutes * 60,
        withdrawFraction: withdrawPct / 100,
        isStandardDenomination: standardBucket,
      }),
    [selectedPool.kEffective, holdMinutes, withdrawPct, standardBucket],
  );

  return (
    <div className="tabpanel-inner">
      {/* Card 0: Live BSC Mainnet (Chain 56) 0xbow Nym + 0-Targeted-RPC Proof */}
      <section className="panel" aria-labelledby="mainnet-live-proof-heading">
        <div className="panel-header">
          <div>
            <h2 id="mainnet-live-proof-heading" className="panel-title">
              Live BSC Mainnet (Chain 56) 0xbow Proof — Dual Nym Mixnet Exits &amp; 0 Targeted RPC Leaks
            </h2>
            <p className="panel-subtitle">
              Real end-to-end 0xbow Privacy Pools v2 shielded deposit ({MAINNET_LIVE_PROOF.depositAmountBnb}) + ASP approval (leaf{' '}
              <code>#{MAINNET_LIVE_PROOF.aspLeafIndex}</code>) + relayed withdrawal ({MAINNET_LIVE_PROOF.withdrawAmountBnb}) executed on BNB Smart Chain Mainnet via Twofold&apos;s root-verified Local Chain Mirror &amp; distinct Nym exits (total round-trip cost{' '}
              <strong>{MAINNET_LIVE_PROOF.roundTripNetCostUsd}</strong>).
            </p>
          </div>
          <span className="badge badge--deposit">BSC Mainnet Live · 0 Targeted RPC</span>
        </div>

        <div className="grid-2">
          <div className="ctx-card ctx-card--deposit">
            <div className="btn-row">
              <span className="badge badge--deposit">Deposit Context · Nym Exit {MAINNET_LIVE_PROOF.depositExitIp}</span>
              <span className="badge badge--neutral">{MAINNET_LIVE_PROOF.depositRelayerHits} Relayer Calls</span>
            </div>
            <dl className="kv-list mt-sm">
              <dt>0xbow Mainnet Deposit ({MAINNET_LIVE_PROOF.depositAmountBnb})</dt>
              <dd className="mono">
                <a
                  href={`https://bscscan.com/tx/${MAINNET_LIVE_PROOF.depositTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {MAINNET_LIVE_PROOF.depositTxHash} ↗
                </a>
              </dd>
              <dt>Block / Gas</dt>
              <dd className="mono">
                {MAINNET_LIVE_PROOF.depositBlock.toLocaleString()} · {MAINNET_LIVE_PROOF.depositGasUsed.toLocaleString()} gas · {MAINNET_LIVE_PROOF.depositRouteEntries} Nym route entries
              </dd>
            </dl>
          </div>

          <div className="ctx-card ctx-card--spend">
            <div className="btn-row">
              <span className="badge badge--spend">Spend Context · Nym Exit {MAINNET_LIVE_PROOF.spendExitIp}</span>
              <span className="badge badge--deposit">Distinct Exit Verified</span>
            </div>
            <dl className="kv-list mt-sm">
              <dt>0xbow Mainnet Relayed Withdraw ({MAINNET_LIVE_PROOF.withdrawAmountBnb})</dt>
              <dd className="mono">
                <a
                  href={`https://bscscan.com/tx/${MAINNET_LIVE_PROOF.withdrawTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {MAINNET_LIVE_PROOF.withdrawTxHash} ↗
                </a>
              </dd>
              <dt>Relayer Signer / Fee / Block</dt>
              <dd className="mono">
                {MAINNET_LIVE_PROOF.withdrawRelayerSender} · fee {MAINNET_LIVE_PROOF.withdrawRelayerFeeBnb} · blk {MAINNET_LIVE_PROOF.withdrawBlock.toLocaleString()}
              </dd>
            </dl>
          </div>
        </div>

        <div className="split-grid mt-sm">
          <div className="ctx-card ctx-card--deposit">
            <div className="btn-row">
              <span className="badge badge--deposit">BSC Mainnet Aave v3 Yield · ppUSDT</span>
              <span className="badge badge--neutral">0 Targeted Allowance/Quote RPC</span>
            </div>
            <dl className="kv-list mt-sm">
              <dt>
                0xbow Mainnet Yield Deposit ({MAINNET_YIELD_STEALTH_PROOF.yieldDepositInputUsdt} →{' '}
                {MAINNET_YIELD_STEALTH_PROOF.yieldDepositShares})
              </dt>
              <dd className="mono">
                <a
                  href={`https://bscscan.com/tx/${MAINNET_YIELD_STEALTH_PROOF.yieldDepositTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {MAINNET_YIELD_STEALTH_PROOF.yieldDepositTxHash} ↗
                </a>
              </dd>
              <dt>
                0xbow Mainnet Relayed Yield Withdraw ({MAINNET_YIELD_STEALTH_PROOF.yieldWithdrawShares} →{' '}
                {MAINNET_YIELD_STEALTH_PROOF.yieldWithdrawUsdtOut})
              </dt>
              <dd className="mono">
                <a
                  href={`https://bscscan.com/tx/${MAINNET_YIELD_STEALTH_PROOF.yieldWithdrawTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {MAINNET_YIELD_STEALTH_PROOF.yieldWithdrawTxHash} ↗
                </a>
              </dd>
              <dt>Blocks / Fee</dt>
              <dd className="mono">
                dep blk {MAINNET_YIELD_STEALTH_PROOF.yieldDepositBlock.toLocaleString()} · wd blk{' '}
                {MAINNET_YIELD_STEALTH_PROOF.yieldWithdrawBlock.toLocaleString()} · fee{' '}
                {MAINNET_YIELD_STEALTH_PROOF.yieldWithdrawRelayerFee}
              </dd>
            </dl>
          </div>

          <div className="ctx-card ctx-card--spend">
            <div className="btn-row">
              <span className="badge badge--spend">BSC Mainnet Atomic ERC-5564 Stealth</span>
              <span className="badge badge--deposit">Stealth Key Recovered</span>
            </div>
            <dl className="kv-list mt-sm">
              <dt>
                0xbow Mainnet Stealth Withdraw ({MAINNET_YIELD_STEALTH_PROOF.stealthWithdrawAmount} · scheme{' '}
                {MAINNET_YIELD_STEALTH_PROOF.stealthSchemeId})
              </dt>
              <dd className="mono">
                <a
                  href={`https://bscscan.com/tx/${MAINNET_YIELD_STEALTH_PROOF.stealthWithdrawTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {MAINNET_YIELD_STEALTH_PROOF.stealthWithdrawTxHash} ↗
                </a>
              </dd>
              <dt>One-Time Stealth Address / Redeem Proof</dt>
              <dd className="mono">
                {MAINNET_YIELD_STEALTH_PROOF.stealthAddress} · redeem{' '}
                <a
                  href={`https://bscscan.com/tx/${MAINNET_YIELD_STEALTH_PROOF.stealthRedeemTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {MAINNET_YIELD_STEALTH_PROOF.stealthRedeemTxHash.slice(0, 14)}… ↗
                </a>{' '}
                · net {MAINNET_YIELD_STEALTH_PROOF.roundTripNetCostUsd}
              </dd>
            </dl>
          </div>
        </div>
      </section>

      {/* Card 1: Zero-Extra-RPC Effective Anonymity Set Monitor (k_nom vs k_eff) */}
      <section className="panel" aria-labelledby="anon-monitor-heading">
        <div className="panel-header">
          <div>
            <h2 id="anon-monitor-heading" className="panel-title">
              Zero-Extra-RPC BSC Mainnet Effective Anonymity Monitor (k<sub>nom</sub> vs k<sub>eff</sub>)
            </h2>
            <p className="panel-subtitle">
              Computed locally from mirrored 0xbow BSC Mainnet bulk events (snapshot block{' '}
              <code className="mono">{MAINNET_ANONYMITY_SNAPSHOT.snapshotBlock}</code>,{' '}
              <strong>0 targeted RPC calls</strong>) applying Tutela (<code>arXiv:2201.06811</code>), Béres et al. (<code>arXiv:2005.14051</code>), and Cristodaro et al. (<code>arXiv:2510.09433</code>) heuristics.
            </p>
          </div>
          <span className="badge badge--danger">
            k_nom {MAINNET_ANONYMITY_SNAPSHOT.overallKNominal} → k_eff {MAINNET_ANONYMITY_SNAPSHOT.overallKEffective} ({MAINNET_ANONYMITY_SNAPSHOT.overallErosionPct}% eroded)
          </span>
        </div>

        <div className="wallet-strip" aria-label="Mainnet effective anonymity summary">
          <div className="wallet-strip-cell">
            <span className="wallet-strip-label">Nominal Anonymity (k_nom)</span>
            <span className="wallet-strip-val mono">{MAINNET_ANONYMITY_SNAPSHOT.overallKNominal} deposits</span>
            <span className="field-hint">
              Shannon entropy {MAINNET_ANONYMITY_SNAPSHOT.overallEntropyNominalBits} bits · 0 in-pool transfers
            </span>
          </div>
          <div className="wallet-strip-cell">
            <span className="wallet-strip-label">Effective Anonymity (k_eff)</span>
            <span className="wallet-strip-val mono">{MAINNET_ANONYMITY_SNAPSHOT.overallKEffective} deposits</span>
            <span className="field-hint">
              Entropy drops to {MAINNET_ANONYMITY_SNAPSHOT.overallEntropyEffectiveBits} bits ({MAINNET_ANONYMITY_SNAPSHOT.overallErosionPct}% heuristic erosion)
            </span>
          </div>
          <div className="wallet-strip-cell">
            <span className="wallet-strip-label">Single-Relayer Signer Share</span>
            <span className="wallet-strip-val mono">{MAINNET_AUDIT.relayerSignerSharePct.toFixed(1)}%</span>
            <span className="field-hint">
              {MAINNET_AUDIT.relayerSignerCount} withdrawals via 0xbow signer · median ASP delay {MAINNET_AUDIT.medianApprovalDelaySec}s
            </span>
          </div>
          <div className="wallet-strip-cell">
            <span className="wallet-strip-label">Targeted RPC Queries Used</span>
            <span className="wallet-strip-val mono">0</span>
            <span className="field-hint">100% local mirror / bulk EventSnapshot computation</span>
          </div>
        </div>

        <div className="grid-2 mt-sm">
          <div tabIndex={0} role="region" aria-label="Per-asset nominal vs effective anonymity table" className="table-wrapper">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Pool</th>
                  <th>k_nom</th>
                  <th>k_eff</th>
                  <th>Entropy (bits)</th>
                  <th>Single-Batch</th>
                  <th>FIFO ≤10m</th>
                  <th>Exact-Amt</th>
                  <th>Ragequit</th>
                </tr>
              </thead>
              <tbody>
                {MAINNET_ANONYMITY_SNAPSHOT.byAsset.map((row) => (
                  <tr key={row.symbol}>
                    <th className="mono">{row.symbol}</th>
                    <td className="mono">{row.kNominal}</td>
                    <td className="mono">
                      <strong>{row.kEffective}</strong>
                    </td>
                    <td className="mono">
                      {row.entropyNominalBits} → {row.entropyEffectiveBits}
                    </td>
                    <td className="mono">{row.heuristics.singleDepositBatches}</td>
                    <td className="mono">{row.heuristics.fifoShortWindowMatches}</td>
                    <td className="mono">{row.heuristics.exactAmountMatches}</td>
                    <td className="mono">{row.heuristics.ragequitExits}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Interactive Pre-Spend k_eff Advisory */}
          <div className="ctx-card ctx-card--spend">
            <div className="btn-row">
              <span className="badge badge--spend">Pre-Spend k_eff Privacy Advisory</span>
              <span className={`badge ${advisory.riskLevel === 'low' ? 'badge--deposit' : advisory.riskLevel === 'medium' ? 'badge--spend' : 'badge--danger'}`}>
                Risk: {advisory.riskLevel.toUpperCase()} (k_eff ≈ {advisory.projectedKEffective})
              </span>
            </div>

            <div className="btn-row my-sm" role="group" aria-label="Select BSC mainnet pool for advisory">
              <button
                type="button"
                className={`btn ${selectedSymbol === 'BNB' ? 'btn--deposit' : ''}`}
                aria-pressed={selectedSymbol === 'BNB'}
                onClick={() => setSelectedSymbol('BNB')}
              >
                BNB Pool (k_eff=9)
              </button>
              <button
                type="button"
                className={`btn ${selectedSymbol === 'ppUSDT' ? 'btn--deposit' : ''}`}
                aria-pressed={selectedSymbol === 'ppUSDT'}
                onClick={() => setSelectedSymbol('ppUSDT')}
              >
                ppUSDT Pool (k_eff=8)
              </button>
            </div>

            <div className="field">
              <label htmlFor="adv-pct">Withdrawal Fraction of Deposit: {withdrawPct}%</label>
              <input
                id="adv-pct"
                type="range"
                min={25}
                max={100}
                step={5}
                value={withdrawPct}
                onChange={(e) => setWithdrawPct(Number(e.target.value))}
              />
            </div>

            <div className="field">
              <label htmlFor="adv-hold">Hold Time Since Deposit: {holdMinutes} min</label>
              <input
                id="adv-hold"
                type="range"
                min={2}
                max={120}
                step={2}
                value={holdMinutes}
                onChange={(e) => setHoldMinutes(Number(e.target.value))}
              />
            </div>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={standardBucket}
                onChange={(e) => setStandardBucket(e.target.checked)}
              />
              <span>Use standard denomination bucket (e.g. 0.05 / 0.1 BNB or 50 / 100 ppUSDT)</span>
            </label>

            <div className="btn-row my-sm">
              <button
                type="button"
                className="btn btn--deposit"
                onClick={() => {
                  setWithdrawPct(75);
                  setHoldMinutes(60);
                  setStandardBucket(true);
                }}
              >
                Apply Safe Preset (75% · 60m · Standard Bucket)
              </button>
            </div>

            <div
              className={`callout ${advisory.riskLevel === 'low' ? 'callout--deposit' : advisory.riskLevel === 'medium' ? 'callout--spend' : 'callout--danger'}`}
              role="status"
            >
              <strong>Projected k_eff = {advisory.projectedKEffective}:</strong> {advisory.recommendation}
            </div>
          </div>
        </div>
      </section>

      {/* Card 2: ETHBEAT 2026-12-23 0-RPC Leakage Comparison */}
      <section className="panel" aria-labelledby="ethbeat-heading">
        <div className="panel-header">
          <div>
            <h2 id="ethbeat-heading" className="panel-title">
              ETHBEAT (2026-12-23) Privacy Pools v2 Review — 0-RPC Leakage Comparison
            </h2>
            <p className="panel-subtitle">
              ETHBEAT flagged that default Privacy Pools v2 withdrawals query Alchemy RPC with user state and IP simultaneously. Twofold eliminates targeted RPC reads completely via Local Chain Mirror + dual-context Nym Mixnet.
            </p>
          </div>
          <span className="badge badge--deposit">53+ Targeted RPC Leaks → 0</span>
        </div>

        <div tabIndex={0} role="region" aria-label="ETHBEAT comparison table" className="table-wrapper">
          <table className="data-table">
            <thead>
              <tr>
                <th>Risk Dimension</th>
                <th>ETHBEAT / Audit Finding</th>
                <th>Default Privacy Pools v2</th>
                <th>Twofold Architecture</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {ETHBEAT_COMPARISON_ROWS.map((row) => (
                <tr key={row.dimension}>
                  <th>{row.dimension}</th>
                  <td>{row.ethbeatFinding}</td>
                  <td>{row.defaultPrivacyPoolsV2}</td>
                  <td>{row.twofoldMitigation}</td>
                  <td>
                    <span
                      className={`badge ${
                        row.status === 'CLOSED'
                          ? 'badge--deposit'
                          : row.status === 'MITIGATED'
                            ? 'badge--spend'
                            : 'badge--neutral'
                      }`}
                    >
                      {row.status}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Card 3: 0xbow 6 BSC Mainnet Contracts PQAI Second-Verifier Proxy Watcher */}
      <section className="panel" aria-labelledby="pqai-watch-heading">
        <div className="panel-header">
          <div>
            <h2 id="pqai-watch-heading" className="panel-title">
              0xbow BSC Mainnet PQAI Second-Verifier Proxy Watch (6 Official Contracts)
            </h2>
            <p className="panel-subtitle">
              Monitors all 6 official 0xbow BSC Mainnet (chain 56) EIP-1967 implementation slots (<code>0x3608…2bbc</code>,{' '}
              <strong>0 targeted user RPC calls</strong>) to detect when 0xbow&apos;s 2026-12-18 BN254 PQAI second-verifier upgrade lands on BNB Smart Chain.
            </p>
          </div>
          <span className={`badge ${pqaiReport.pqaiSecondVerifierLive ? 'badge--deposit' : 'badge--spend'}`}>
            {pqaiReport.pqaiSecondVerifierLive ? 'PQAI UPGRADE DETECTED' : 'Watching · BN254 Baseline Active'}
          </span>
        </div>

        <div tabIndex={0} role="region" aria-label="0xbow BSC mainnet proxy watcher table" className="table-wrapper">
          <table className="data-table">
            <thead>
              <tr>
                <th>Contract</th>
                <th>Mainnet Proxy / Address (Chain 56)</th>
                <th>EIP-1967 Implementation Slot</th>
                <th>Status</th>
                <th>PQAI / Upgrade Relevance</th>
              </tr>
            </thead>
            <tbody>
              {pqaiReport.entries.map((entry) => (
                <tr key={entry.name}>
                  <th>{entry.name}</th>
                  <td className="mono">{entry.address}</td>
                  <td className="mono">
                    {entry.upgradeable ? entry.currentImplementation : 'Non-Proxy (Immutable)'}
                  </td>
                  <td>
                    <span
                      className={`badge ${
                        entry.status === 'UPGRADE_DETECTED'
                          ? 'badge--spend'
                          : entry.status === 'IMMUTABLE_NON_PROXY'
                            ? 'badge--neutral'
                            : 'badge--deposit'
                      }`}
                    >
                      {entry.status}
                    </span>
                  </td>
                  <td>{entry.pqaiImpact}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
