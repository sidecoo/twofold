import { useMemo, useState } from 'react';
import type { Address, Hex } from 'viem';
import {
  BSC_MAINNET_READONLY_PROFILE,
  ETHBEAT_COMPARISON_ROWS,
  OXBOW_PQAI_DEC31_ADVISORY,
  checkMainnetPqaiProxies,
  computeAnonymityReportFromSnapshot,
  evaluatePqaiOperationalPosture,
  evaluateSpendPrivacyAdvisory,
  getBaselinePqaiWatchReport,
  type AnonymityMonitorReport,
  type PqaiWatchReport,
  type RawPublicEventSnapshot,
} from '../lib/core-bridge.ts';
import {
  MAINNET_5OF5_PROOF,
  MAINNET_ANONYMITY_SNAPSHOT,
  MAINNET_AUDIT,
  MAINNET_LIVE_PROOF,
  MAINNET_YIELD_STEALTH_PROOF,
} from '../data/captures.ts';

interface DisplaySnapshot {
  readonly snapshotBlock: string;
  readonly measuredAt: string;
  readonly liveRefreshed: boolean;
  readonly overallKNominal: number;
  readonly overallKEffective: number;
  readonly overallEntropyNominalBits: number;
  readonly overallEntropyEffectiveBits: number;
  readonly overallErosionPct: number;
  readonly totalWithdrawals: number;
  readonly inPoolTransfers: number;
  readonly totalRagequits: number;
  readonly byAsset: ReadonlyArray<{
    readonly symbol: string;
    readonly kNominal: number;
    readonly kEffective: number;
    readonly entropyNominalBits: number;
    readonly entropyEffectiveBits: number;
    readonly withdrawals: number;
    readonly inPoolTransfers: number;
    readonly heuristics: {
      readonly singleDepositBatches: number;
      readonly fifoShortWindowMatches: number;
      readonly exactAmountMatches: number;
      readonly ragequitExits: number;
    };
  }>;
}

const INITIAL_SNAPSHOT: DisplaySnapshot = {
  ...MAINNET_ANONYMITY_SNAPSHOT,
  liveRefreshed: false,
};

export interface MainnetWatchPanelProps {
  readonly view?: 'all' | 'proofs-k-eff' | 'oxide-ethbeat';
}

export function MainnetWatchPanel({ view = 'all' }: MainnetWatchPanelProps = {}) {
  const [pqaiReport, setPqaiReport] = useState<PqaiWatchReport>(() => getBaselinePqaiWatchReport());
  const [pqaiLiveRefreshed, setPqaiLiveRefreshed] = useState(false);
  const [pqaiBusy, setPqaiBusy] = useState(false);
  const [pqaiError, setPqaiError] = useState<string | null>(null);
  const pqaiPosture = useMemo(() => evaluatePqaiOperationalPosture(pqaiReport), [pqaiReport]);
  const [snapshot, setSnapshot] = useState<DisplaySnapshot>(INITIAL_SNAPSHOT);
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const handleCheckLivePqaiProxies = async () => {
    setPqaiBusy(true);
    setPqaiError(null);
    try {
      const liveReport = await checkMainnetPqaiProxies({
        async getStorageAt({ address, slot }: { address: Address; slot: Hex }): Promise<Hex | undefined> {
          const res = await fetch(BSC_MAINNET_READONLY_PROFILE.rpcUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'eth_getStorageAt',
              params: [address, slot, 'latest'],
            }),
          });
          if (!res.ok) throw new Error(`BSC Mainnet RPC HTTP ${res.status}`);
          const json = (await res.json()) as { result?: Hex; error?: { message?: string } };
          if (json.error) throw new Error(json.error.message ?? 'RPC eth_getStorageAt error');
          return json.result;
        },
      });
      setPqaiReport(liveReport);
      setPqaiLiveRefreshed(true);
    } catch (err) {
      setPqaiError(err instanceof Error ? err.message : String(err));
    } finally {
      setPqaiBusy(false);
    }
  };

  // Interactive Pre-Spend k_eff Advisory Calculator (zero network calls)
  const [selectedSymbol, setSelectedSymbol] = useState<'BNB' | 'ppUSDT'>('BNB');
  const [withdrawPct, setWithdrawPct] = useState<number>(100);
  const [holdMinutes, setHoldMinutes] = useState<number>(5);
  const [standardBucket, setStandardBucket] = useState<boolean>(false);

  const selectedPool = useMemo(
    () => snapshot.byAsset.find((a) => a.symbol === selectedSymbol) ?? snapshot.byAsset[0]!,
    [snapshot.byAsset, selectedSymbol],
  );

  const bnbPool = useMemo(
    () => snapshot.byAsset.find((a) => a.symbol === 'BNB') ?? snapshot.byAsset[0]!,
    [snapshot.byAsset],
  );
  const ppUsdtPool = useMemo(
    () => snapshot.byAsset.find((a) => a.symbol === 'ppUSDT') ?? snapshot.byAsset[1] ?? snapshot.byAsset[0]!,
    [snapshot.byAsset],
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

  const handleRefreshLiveSnapshot = async () => {
    setRefreshBusy(true);
    setRefreshError(null);
    try {
      const res = await fetch(
        `${BSC_MAINNET_READONLY_PROFILE.aspUrl.replace(/\/$/, '')}/56/public/event-snapshot/payload`,
        { cache: 'no-store' },
      );
      if (!res.ok) throw new Error(`0xbow ASP snapshot HTTP ${res.status}`);
      const raw = (await res.json()) as RawPublicEventSnapshot;
      const report: AnonymityMonitorReport & { snapshotBlock: bigint; generatedAt: string | null } =
        computeAnonymityReportFromSnapshot(raw);
      setSnapshot({
        snapshotBlock: report.snapshotBlock.toLocaleString('en-US'),
        measuredAt: report.generatedAt ?? new Date().toISOString(),
        liveRefreshed: true,
        overallKNominal: report.overallKNominal,
        overallKEffective: report.overallKEffective,
        overallEntropyNominalBits: report.overallEntropyNominalBits,
        overallEntropyEffectiveBits: report.overallEntropyEffectiveBits,
        overallErosionPct: report.overallErosionPct,
        totalWithdrawals: report.totalWithdrawals,
        inPoolTransfers: report.totalInPoolTransfers,
        totalRagequits: report.totalRagequits,
        byAsset: report.byAsset,
      });
    } catch (err) {
      setRefreshError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshBusy(false);
    }
  };

  const showProofsAndMonitor = view === 'all' || view === 'proofs-k-eff';
  const showOxideAndEthbeat = view === 'all' || view === 'oxide-ethbeat';

  return (
    <div className="tabpanel-inner">
      {showProofsAndMonitor && (
        <>
      {/* Card 0: Live BSC Mainnet (Chain 56) 0xbow 5/5 Full Slam Proofs */}
      <section className="panel" aria-labelledby="mainnet-live-proof-heading">
        <div className="panel-header">
          <div>
            <h2 id="mainnet-live-proof-heading" className="panel-title">
              Live BSC Mainnet (Chain 56) 0xbow 5/5 Proofs — Deposit, In-Pool Transfer, Withdraw, RelaySwaps &amp; ppUSDT Yield + Stealth
            </h2>
            <p className="panel-subtitle">
              All <strong>5/5 official 0xbow Privacy Pools v2 operations</strong> executed on BSC Mainnet via Twofold&apos;s root-verified Local Chain Mirror (<strong>0 targeted shielded-pool RPC leaks</strong>): Round 1 BNB deposit + relayed withdraw over dual Nym exits (<strong>{MAINNET_LIVE_PROOF.roundTripNetCostUsd}</strong>); Round 2 <code>ppUSDT</code> Aave v3 yield + atomic ERC-5564 stealth (<strong>{MAINNET_YIELD_STEALTH_PROOF.roundTripNetCostUsd}</strong>); Round 3 in-pool private transfer + cold withdraw + <code>RelaySwaps</code> BNB → USDT via LiFi Diamond (<strong>{MAINNET_5OF5_PROOF.totalRound3NetCostUsd}</strong>).
            </p>
          </div>
          <span className="badge badge--deposit">BSC Mainnet 5/5 · 14 Verified Txs</span>
        </div>

        <div className="grid-2 mb-sm">
          <div className="ctx-card ctx-card--deposit">
            <div className="btn-row">
              <span className="badge badge--deposit">Round 3 · Official Mainnet In-Pool Transfer + Receipt</span>
              <span className="badge badge--neutral">0 Targeted Pool RPC</span>
            </div>
            <dl className="kv-list mt-sm">
              <dt>0xbow Mainnet Deposit ({MAINNET_5OF5_PROOF.depositAmountBnb})</dt>
              <dd className="mono">
                <a
                  href={`https://bscscan.com/tx/${MAINNET_5OF5_PROOF.depositTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {MAINNET_5OF5_PROOF.depositTxHash} ↗
                </a>
              </dd>
              <dt>In-Pool Transfer ({MAINNET_5OF5_PROOF.transferAmountBnb} Alice → Bob)</dt>
              <dd className="mono">
                <a
                  href={`https://bscscan.com/tx/${MAINNET_5OF5_PROOF.transferTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {MAINNET_5OF5_PROOF.transferTxHash} ↗
                </a>
              </dd>
              <dt>Cold Register &amp; Withdraw ({MAINNET_5OF5_PROOF.coldWithdrawAmountBnb})</dt>
              <dd className="mono">
                <a
                  href={`https://bscscan.com/tx/${MAINNET_5OF5_PROOF.coldWithdrawTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {MAINNET_5OF5_PROOF.coldWithdrawTxHash} ↗
                </a>
              </dd>
              <dt>Blocks / ASP / Fee</dt>
              <dd className="mono">
                dep blk {MAINNET_5OF5_PROOF.depositBlock.toLocaleString()} (ASP {MAINNET_5OF5_PROOF.aspApprovedSetSize}) · tx blk{' '}
                {MAINNET_5OF5_PROOF.transferBlock.toLocaleString()} (fee {MAINNET_5OF5_PROOF.transferRelayerFeeBnb}) · wd blk{' '}
                {MAINNET_5OF5_PROOF.coldWithdrawBlock.toLocaleString()}
              </dd>
            </dl>
          </div>

          <div className="ctx-card ctx-card--spend">
            <div className="btn-row">
              <span className="badge badge--spend">Round 3 · Official Mainnet RelaySwaps (BNB → USDT)</span>
              <span className="badge badge--deposit">Local LiFi Decode · 0 RPC Leaks</span>
            </div>
            <dl className="kv-list mt-sm">
              <dt>
                RelaySwaps ({MAINNET_5OF5_PROOF.relaySwapGrossBnb} → {MAINNET_5OF5_PROOF.relaySwapOutputUsdt})
              </dt>
              <dd className="mono">
                <a
                  href={`https://bscscan.com/tx/${MAINNET_5OF5_PROOF.relaySwapTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {MAINNET_5OF5_PROOF.relaySwapTxHash} ↗
                </a>
              </dd>
              <dt>Contracts</dt>
              <dd className="mono">
                RelaySwaps {MAINNET_5OF5_PROOF.relaySwaps.slice(0, 12)}… · LiFi Diamond {MAINNET_5OF5_PROOF.lifiDiamond.slice(0, 12)}…
              </dd>
              <dt>Block / Fee / Output</dt>
              <dd className="mono">
                blk {MAINNET_5OF5_PROOF.relaySwapBlock.toLocaleString()} · {MAINNET_5OF5_PROOF.relaySwapGasUsed.toLocaleString()} gas · fee{' '}
                {MAINNET_5OF5_PROOF.relaySwapRelayerFeeBnb} ({MAINNET_5OF5_PROOF.relaySwapRelayerFeeBps} bps ≤ 600 bps) · net {MAINNET_5OF5_PROOF.totalRound3NetCostUsd}
              </dd>
            </dl>
          </div>
        </div>

        <div className="grid-2">
          <div className="ctx-card ctx-card--deposit">
            <div className="btn-row">
              <span className="badge badge--deposit">Round 1 Deposit · Nym Exit {MAINNET_LIVE_PROOF.depositExitIp}</span>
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
              <span className="badge badge--spend">Round 1 Spend · Nym Exit {MAINNET_LIVE_PROOF.spendExitIp}</span>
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
              <dt>Relayer / Fee / Net Cost</dt>
              <dd className="mono">
                {MAINNET_LIVE_PROOF.withdrawRelayerSender.slice(0, 14)}… · fee {MAINNET_LIVE_PROOF.withdrawRelayerFeeBnb} · net {MAINNET_LIVE_PROOF.roundTripNetCostUsd}
              </dd>
            </dl>
          </div>
        </div>

        <div className="grid-2 mt-sm">
          <div className="ctx-card ctx-card--deposit">
            <div className="btn-row">
              <span className="badge badge--deposit">Round 2 · BSC Mainnet Aave v3 Yield (ppUSDT)</span>
              <span className="badge badge--neutral">0 Targeted Allowance/Quote RPC</span>
            </div>
            <dl className="kv-list mt-sm">
              <dt>
                Yield Deposit ({MAINNET_YIELD_STEALTH_PROOF.yieldDepositInputUsdt} →{' '}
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
                Relayed Yield Withdraw ({MAINNET_YIELD_STEALTH_PROOF.yieldWithdrawShares} →{' '}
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
              <span className="badge badge--spend">Round 2 · Official Mainnet Relayer ERC-5564 Stealth</span>
              <span className="badge badge--deposit">Stealth Key Recovered</span>
            </div>
            <dl className="kv-list mt-sm">
              <dt>
                Stealth Withdraw ({MAINNET_YIELD_STEALTH_PROOF.stealthWithdrawAmount} · scheme{' '}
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
              <dt>One-Time Stealth / Redeem Proof</dt>
              <dd className="mono">
                {MAINNET_YIELD_STEALTH_PROOF.stealthAddress} · redeem{' '}
                <a
                  href={`https://bscscan.com/tx/${MAINNET_YIELD_STEALTH_PROOF.stealthRedeemTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {MAINNET_YIELD_STEALTH_PROOF.stealthRedeemTxHash.slice(0, 14)}… ↗
                </a>{' '}
                · Round 2 net {MAINNET_YIELD_STEALTH_PROOF.roundTripNetCostUsd} (128B official relayer; 160B PR #10 live on Chain 97)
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
              Computed locally from 0xbow&apos;s bulk public <code>EventSnapshot</code> (
              {snapshot.liveRefreshed ? 'live browser refresh' : 'recorded baseline'} at block{' '}
              <code className="mono">{snapshot.snapshotBlock}</code> · <span className="mono">{snapshot.measuredAt}</span>,{' '}
              <strong>0 targeted RPC calls</strong>). Correctly classifies Relayer-submitted direct <code>PoolVault.transact()</code> in-pool transfers separately from withdrawals.
            </p>
          </div>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn--deposit"
              disabled={refreshBusy}
              onClick={() => void handleRefreshLiveSnapshot()}
            >
              {refreshBusy ? 'Syncing Bulk Snapshot…' : 'Refresh Live Mainnet Snapshot (0 RPC)'}
            </button>
            <span className="badge badge--danger">
              k_nom {snapshot.overallKNominal} → k_eff {snapshot.overallKEffective} ({snapshot.overallErosionPct}% heuristic erosion)
            </span>
          </div>
        </div>

        {refreshError && (
          <div className="callout callout--danger mb-sm" role="alert">
            Could not refresh live 0xbow snapshot: {refreshError} (showing baseline block {snapshot.snapshotBlock}).
          </div>
        )}

        <div className="wallet-strip" aria-label="Mainnet effective anonymity summary">
          <div className="wallet-strip-cell">
            <span className="wallet-strip-label">Nominal Anonymity (k_nom)</span>
            <span className="wallet-strip-val mono">{snapshot.overallKNominal} deposits</span>
            <span className="field-hint">
              Shannon entropy {snapshot.overallEntropyNominalBits} bits ·{' '}
              <strong>{snapshot.inPoolTransfers} relayed in-pool transfers</strong>
            </span>
          </div>
          <div className="wallet-strip-cell">
            <span className="wallet-strip-label">Effective Anonymity (k_eff)</span>
            <span className="wallet-strip-val mono">{snapshot.overallKEffective} deposits</span>
            <span className="field-hint">
              Heuristic bound {snapshot.overallEntropyEffectiveBits} bits ({snapshot.totalWithdrawals} withdrawals · {snapshot.totalRagequits} ragequits)
            </span>
          </div>
          <div className="wallet-strip-cell">
            <span className="wallet-strip-label">Single-Relayer Share (12/18 Audit)</span>
            <span className="wallet-strip-val mono">{MAINNET_AUDIT.relayerSignerSharePct.toFixed(1)}%</span>
            <span className="field-hint">
              {MAINNET_AUDIT.relayerSignerCount} withdrawals via 0xbow signer · median ASP delay {MAINNET_AUDIT.medianApprovalDelaySec}s
            </span>
          </div>
          <div className="wallet-strip-cell">
            <span className="wallet-strip-label">Targeted RPC Queries Used</span>
            <span className="wallet-strip-val mono">0</span>
            <span className="field-hint">100% local calculation over bulk public EventSnapshot</span>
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
                  <th>In-Pool Txs</th>
                  <th>Withdraws</th>
                  <th>Single-Batch</th>
                  <th>FIFO ≤10m</th>
                  <th>Ragequit</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.byAsset.map((row) => (
                  <tr key={row.symbol}>
                    <th className="mono">{row.symbol}</th>
                    <td className="mono">{row.kNominal}</td>
                    <td className="mono">
                      <strong>{row.kEffective}</strong>
                    </td>
                    <td className="mono">{row.inPoolTransfers}</td>
                    <td className="mono">{row.withdrawals}</td>
                    <td className="mono">{row.heuristics.singleDepositBatches}</td>
                    <td className="mono">{row.heuristics.fifoShortWindowMatches}</td>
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
                Risk: {advisory.riskLevel.toUpperCase()} (est. k_eff ≈ {advisory.projectedKEffective})
              </span>
            </div>

            <div className="btn-row my-sm" role="group" aria-label="Select BSC mainnet pool for advisory">
              <button
                type="button"
                className={`btn ${selectedSymbol === 'BNB' ? 'btn--deposit' : ''}`}
                aria-pressed={selectedSymbol === 'BNB'}
                onClick={() => setSelectedSymbol('BNB')}
              >
                BNB Pool (k_eff={bnbPool.kEffective})
              </button>
              <button
                type="button"
                className={`btn ${selectedSymbol === 'ppUSDT' ? 'btn--deposit' : ''}`}
                aria-pressed={selectedSymbol === 'ppUSDT'}
                onClick={() => setSelectedSymbol('ppUSDT')}
              >
                ppUSDT Pool (k_eff={ppUsdtPool.kEffective})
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
        </>
      )}

      {showOxideAndEthbeat && (
        <>
      {/* Card 2: ETHBEAT 2026-12-23 0-RPC Leakage Comparison */}
      <section className="panel" aria-labelledby="ethbeat-heading">
        <div className="panel-header">
          <div>
            <h2 id="ethbeat-heading" className="panel-title">
              ETHBEAT (2026-12-23) Privacy Pools v2 Review — Controlled RPC Leakage Comparison
            </h2>
            <p className="panel-subtitle">
              In controlled identical workflows, default SDK 1.1.0 wiring emitted 49–53 targeted user RPC reads vs 0 targeted shielded-pool reads in Twofold&apos;s Local Chain Mirror (1,054 full fork wire requests). Browser mode uses allowlisted direct HTTPS; CLI mode adds dual-exit Nym Mixnet IP separation.
            </p>
          </div>
          <span className="badge badge--deposit">49–53 Targeted Reads → 0</span>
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

      {/* Card 3: 0xbow 6 BSC Mainnet Contracts PQAI / Oxide Second-Verifier Proxy Watcher */}
      <section className="panel" aria-labelledby="pqai-watch-heading">
        <div className="panel-header">
          <div>
            <h2 id="pqai-watch-heading" className="panel-title">
              0xbow BSC Mainnet PQAI / Oxide TEE Co-Verifier Proxy Watch (6 Official Contracts)
            </h2>
            <p className="panel-subtitle">
              Following <strong>@0xbowio&apos;s Dec 31, 2026 PQAI Update</strong> (immutable v1 deposits frozen; upgradeable v2 auditing <strong>{OXBOW_PQAI_DEC31_ADVISORY.secondVerifierName}</strong>), this watcher monitors all 6 official BSC Mainnet (chain 56) EIP-1967 implementation slots (<code>0x3608…2bbc</code>, <strong>0 targeted user RPC calls</strong>) to detect Oxide co-verifier activation on <code>PoolVault</code>.
            </p>
          </div>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn--deposit"
              disabled={pqaiBusy}
              onClick={() => void handleCheckLivePqaiProxies()}
            >
              {pqaiBusy ? 'Checking 6 EIP-1967 Slots…' : 'Check Live Mainnet EIP-1967 Slots (0 Targeted RPC)'}
            </button>
            <span
              className={`badge ${
                pqaiPosture.state === 'OXIDE_VERIFIED'
                  ? 'badge--deposit'
                  : pqaiPosture.state === 'RPC_UNAVAILABLE'
                    ? 'badge--danger'
                    : 'badge--spend'
              }`}
            >
              {pqaiPosture.statusBadge}
            </span>
          </div>
        </div>

        <div
          className={`callout ${
            pqaiPosture.state === 'OXIDE_VERIFIED'
              ? 'callout--deposit'
              : pqaiPosture.state === 'RPC_UNAVAILABLE'
                ? 'callout--danger'
                : 'callout--spend'
          } mb-sm`}
          role="status"
        >
          <strong>
            {pqaiPosture.state === 'OXIDE_VERIFIED'
              ? 'Oxide Verified:'
              : pqaiPosture.state === 'IMPLEMENTATION_CHANGED_UNVERIFIED'
                ? 'Unverified Proxy Upgrade:'
                : pqaiPosture.state === 'RPC_UNAVAILABLE'
                  ? 'RPC Check Unavailable:'
                  : 'Pre-Oxide Operational Guidance:'}
          </strong>{' '}
          {pqaiPosture.recommendedVaultPosture}{' '}
          <strong>Past deposit/withdrawal privacy history is NOT affected</strong> by BN254 soundness risk.{' '}
          <a
            href={OXBOW_PQAI_DEC31_ADVISORY.officialBlogUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            Official @0xbowio Dec 31 Notice ↗
          </a>{' '}
          ·{' '}
          <a
            href={OXBOW_PQAI_DEC31_ADVISORY.officialAppUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            privacypools.com ↗
          </a>{' '}
          ·{' '}
          <a
            href={OXBOW_PQAI_DEC31_ADVISORY.officialV1MigrationUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            v1.privacypools.com (v1 Exit Only) ↗
          </a>
        </div>

        {pqaiError && (
          <div className="callout callout--danger mb-sm" role="alert">
            Could not query live BSC Mainnet EIP-1967 slots: {pqaiError} (showing verified baseline).
          </div>
        )}

        <div
          tabIndex={0}
          role="region"
          aria-labelledby="pqai-watch-caption"
          className="table-wrapper"
        >
          <table className="data-table data-table--stackable">
            <caption id="pqai-watch-caption">
              6 official 0xbow BSC Mainnet contracts ({pqaiLiveRefreshed ? 'live RPC check' : 'recorded baseline'} · checked{' '}
              <span className="mono">{pqaiReport.checkedAt}</span> · targeted user RPC calls: 0)
            </caption>
            <thead>
              <tr>
                <th>Contract</th>
                <th>Mainnet Proxy / Address (Chain 56)</th>
                <th>EIP-1967 Implementation Slot</th>
                <th>Status</th>
                <th>PQAI / Oxide Relevance</th>
              </tr>
            </thead>
            <tbody>
              {pqaiReport.entries.map((entry) => (
                <tr key={entry.name}>
                  <th>{entry.name}</th>
                  <td data-label="Mainnet Address" className="mono">{entry.address}</td>
                  <td data-label="EIP-1967 Impl" className="mono">
                    {entry.status === 'RPC_UNAVAILABLE'
                      ? `Unavailable (${entry.readError ?? 'RPC error'})`
                      : entry.upgradeable
                        ? (entry.currentImplementation ?? 'Unavailable')
                        : 'Non-Proxy (Immutable)'}
                  </td>
                  <td data-label="Status">
                    <span
                      className={`badge ${
                        entry.status === 'OXIDE_VERIFIED'
                          ? 'badge--deposit'
                          : entry.status === 'RPC_UNAVAILABLE'
                            ? 'badge--danger'
                            : entry.status === 'IMPLEMENTATION_CHANGED_UNVERIFIED'
                              ? 'badge--spend'
                              : 'badge--neutral'
                      }`}
                    >
                      {entry.status}
                    </span>
                  </td>
                  <td data-label="PQAI / Oxide Relevance">{entry.pqaiImpact}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
        </>
      )}
    </div>
  );
}
