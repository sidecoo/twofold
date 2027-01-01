import { useEffect, useMemo, useState } from 'react';
import {
  OXBOW_PQAI_DEC31_ADVISORY,
  evaluatePqaiOperationalPosture,
  getBaselinePqaiWatchReport,
  type PqaiWatchReport,
} from '../lib/core-bridge.ts';
import { fetchLiveMainnetPqaiReport } from '../lib/live-wallet.ts';

interface PqaiOxidePosturePanelProps {
  report?: PqaiWatchReport;
  liveCheckOnMount?: boolean;
  onOpenWithdrawExit?: () => void;
  onOpenMainnetWatch?: () => void;
  onOpenForgeLab?: () => void;
}

export function PqaiOxidePosturePanel({
  report,
  liveCheckOnMount = true,
  onOpenWithdrawExit,
  onOpenMainnetWatch,
  onOpenForgeLab,
}: PqaiOxidePosturePanelProps) {
  const [liveReport, setLiveReport] = useState<PqaiWatchReport | null>(null);
  const [checkingLive, setCheckingLive] = useState(false);

  useEffect(() => {
    if (report || !liveCheckOnMount) return;
    let cancelled = false;
    setCheckingLive(true);
    void fetchLiveMainnetPqaiReport()
      .then((res) => {
        if (!cancelled) setLiveReport(res);
      })
      .catch(() => {
        /* graceful fallback: baseline snapshot remains visible */
      })
      .finally(() => {
        if (!cancelled) setCheckingLive(false);
      });
    return () => {
      cancelled = true;
    };
  }, [report, liveCheckOnMount]);

  const activeReport = useMemo(
    () => report ?? liveReport ?? getBaselinePqaiWatchReport(),
    [report, liveReport],
  );
  const posture = useMemo(() => evaluatePqaiOperationalPosture(activeReport), [activeReport]);

  const badgeToneClass =
    posture.state === 'OXIDE_VERIFIED'
      ? 'badge--deposit'
      : posture.state === 'RPC_UNAVAILABLE'
        ? 'badge--danger'
        : 'badge--spend';

  const checkedLabel =
    activeReport.source === 'live-rpc'
      ? `Live checked ${activeReport.checkedAt.slice(0, 19).replace('T', ' ')}Z`
      : checkingLive
        ? 'Checking 6 BSC Mainnet EIP-1967 slots…'
        : `Offline baseline (${activeReport.checkedAt.slice(0, 10)})`;

  return (
    <section
      className="panel pqai-posture-panel"
      aria-labelledby="pqai-oxide-heading"
      data-testid="pqai-oxide-panel"
    >
      <div className="panel-header">
        <div>
          <h2 id="pqai-oxide-heading" className="panel-title">
            BN254 / PQAI Security Posture &amp; Privacy Pools v2 Oxide Readiness
          </h2>
          <p className="panel-subtitle">
            Aligned with <strong>@0xbowio&apos;s Dec 31, 2026 PQAI Update</strong>: immutable Privacy Pools v1 deposits are frozen while upgradeable Privacy Pools v2 prepares <strong>Oxide (Aztec Labs TEE)</strong> as a second independent verifier alongside BN254 Groth16.
          </p>
        </div>
        <div className="btn-row">
          <span className={`badge ${badgeToneClass}`} data-testid="pqai-status-badge">
            {posture.statusBadge}
          </span>
          <span className="badge badge--neutral mono" data-testid="pqai-checked-at">
            {checkedLabel}
          </span>
          <a
            href={OXBOW_PQAI_DEC31_ADVISORY.officialBlogUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="badge badge--mainnet badge-link"
          >
            Official @0xbowio Dec 31 Notice ↗
          </a>
        </div>
      </div>

      <div className="pqai-card-grid">
        {/* Card 1: Why Upgradeable v2 (Not Frozen v1) */}
        <article className="pqai-card pqai-card--mainnet">
          <header className="pqai-card-header">
            <h3 className="pqai-card-title">1. Why Upgradeable v2 (Not Frozen v1)</h3>
            <span className="badge badge--mainnet">v1 OFF · v2 Upgradeable</span>
          </header>
          <div className="pqai-card-body">
            <p className="pqai-copy">
              Following the Ethereum Foundation&apos;s Dec 6 BN254 advisory, <strong>Privacy Pools v1</strong> froze new deposits on <strong>Dec 31, 2026</strong> because its immutable contracts cannot add a second verifier (v1 withdrawals &amp; exits stay open).
            </p>
            <dl className="kv-list">
              <dt>Twofold Target</dt>
              <dd>Upgradeable Privacy Pools v2 (BSC Mainnet)</dd>
              <dt>v2 Entrypoint</dt>
              <dd className="mono">
                <a
                  href={`https://bscscan.com/address/${OXBOW_PQAI_DEC31_ADVISORY.v2EntrypointBscMainnet}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  0xca1e…1F0C3 ↗
                </a>
              </dd>
              <dt>v2 PoolVault</dt>
              <dd className="mono">
                <a
                  href={`https://bscscan.com/address/${OXBOW_PQAI_DEC31_ADVISORY.v2PoolVaultBscMainnet}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  0x0Eb4…97ed ↗
                </a>
              </dd>
            </dl>
          </div>
          <footer className="pqai-card-footer">
            <a
              href={OXBOW_PQAI_DEC31_ADVISORY.officialBlogUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn"
            >
              Read @0xbowio PQAI Update ↗
            </a>
          </footer>
        </article>

        {/* Card 2: Dual-Verifier Defense-in-Depth (BN254 Groth16 + Aztec Oxide TEE) */}
        <article className="pqai-card pqai-card--deposit">
          <header className="pqai-card-header">
            <h3 className="pqai-card-title">2. Dual-Verifier Defense (BN254 + Oxide TEE)</h3>
            <span className="badge badge--spend">Client prep ready · TEE adapter pending</span>
          </header>
          <div className="pqai-card-body">
            <p className="pqai-copy">
              @0xbowio is auditing <strong>{OXBOW_PQAI_DEC31_ADVISORY.secondVerifierName}</strong> as an independent second verifier: the device encrypts private transaction witness details and sends them into a TEE enclave alongside BN254 Groth16 so a forged BN254 proof alone cannot move funds.
            </p>
            <p className="pqai-copy">
              <strong>TEE Trust &amp; Scope:</strong> Oxide introduces hardware TEE trust (and is <strong>NOT post-quantum</strong>). Twofold&apos;s <code>second-verifier.ts</code> gates transmission fail-closed on remote attestation measurement + <code>EgressPolicy</code> allowlist while monitoring all <strong>6 BSC Mainnet EIP-1967 slots</strong> (0 targeted user RPC reads).
            </p>
          </div>
          <footer className="pqai-card-footer">
            {onOpenForgeLab && (
              <button type="button" className="btn btn--spend" onClick={onOpenForgeLab}>
                Forge a Proof (Chain-97 Lab) ↗
              </button>
            )}
            {onOpenMainnetWatch ? (
              <button type="button" className="btn btn--deposit" onClick={onOpenMainnetWatch}>
                Inspect 6-Contract EIP-1967 Watch ↗
              </button>
            ) : (
              <span className="badge badge--deposit">6/6 Mainnet Contracts Watched</span>
            )}
          </footer>
        </article>

        {/* Card 3: Honest Risk Boundary & Emergency Exit Posture */}
        <article className="pqai-card pqai-card--spend">
          <header className="pqai-card-header">
            <h3 className="pqai-card-title">3. Honest Pre-Oxide Guidance &amp; Exit</h3>
            <span className="badge badge--spend">History Unaffected</span>
          </header>
          <div className="pqai-card-body">
            <div className={`callout ${posture.state === 'OXIDE_VERIFIED' ? 'callout--deposit' : posture.state === 'RPC_UNAVAILABLE' ? 'callout--danger' : 'callout--spend'}`}>
              <strong>
                {posture.state === 'OXIDE_VERIFIED'
                  ? 'Oxide Verified:'
                  : posture.state === 'IMPLEMENTATION_CHANGED_UNVERIFIED'
                    ? 'Unverified Proxy Change:'
                    : posture.state === 'RPC_UNAVAILABLE'
                      ? 'RPC Check Unavailable:'
                      : 'Pre-Oxide Risk Boundary:'}
              </strong>{' '}
              {posture.state === 'BASELINE_UNCHANGED'
                ? 'Until Oxide completes audit and activates on BSC Mainnet, single-curve BN254 soundness risk applies to funds parked in v2. Minimize idle parked balances — prefer short-lived shield → swap/payout flows rather than long-term vault parking.'
                : posture.recommendedVaultPosture}
            </div>
            <p className="pqai-copy">
              <strong>Privacy History Unaffected:</strong> Forged BN254 proofs risk <em>parked funds</em>, not past deposit/withdrawal unlinkability.
            </p>
          </div>
          <footer className="pqai-card-footer">
            {onOpenWithdrawExit && (
              <button type="button" className="btn btn--spend" onClick={onOpenWithdrawExit}>
                Non-Custodial Withdraw / Ragequit Exit
              </button>
            )}
          </footer>
        </article>
      </div>

      {/* Collapsible Secondary Guidance: Anti-Phishing Official Migration & Emergency Exit Links */}
      <details className="disclosure-card mt-sm">
        <summary>
          <span>v1 → v2 Migration, Anti-Phishing Links &amp; Non-Custodial Emergency Exit Checklist</span>
        </summary>
        <div className="disclosure-body">
          <div className="grid-2">
            <div className="callout callout--mainnet">
              <strong>Verified Official 0xbow Domains (Anti-Phishing):</strong>
              <ul className="pqai-list">
                <li>
                  v2 Migration &amp; App:{' '}
                  <a
                    href={OXBOW_PQAI_DEC31_ADVISORY.officialAppUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mono"
                  >
                    privacypools.com ↗
                  </a>
                </li>
                <li>
                  v1 Withdrawals &amp; Exit Only (deposits OFF Dec 31):{' '}
                  <a
                    href={OXBOW_PQAI_DEC31_ADVISORY.officialV1MigrationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mono"
                  >
                    v1.privacypools.com ↗
                  </a>
                </li>
                <li>
                  Official Dec 31 PQAI Announcement:{' '}
                  <a
                    href={OXBOW_PQAI_DEC31_ADVISORY.officialBlogUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mono"
                  >
                    0xbow.io/blog/pqai-update-privacy-pools-v1-deposits-frozen-v2-migration-live ↗
                  </a>
                </li>
              </ul>
            </div>
            <div className="callout callout--deposit">
              <strong>Twofold Built-In Non-Custodial Exit Paths:</strong>
              <ul className="pqai-list">
                <li>
                  <strong>Relayed Withdrawal (Flow 4):</strong> Exit approved v2 notes privately via relayer to a fresh 0-nonce address with 0 targeted RPC leaks.
                </li>
                <li>
                  <strong>Owner-Signed Ragequit (Flow 4 Escape Hatch):</strong> Directly exit pending/unapproved v2 commitments on Chain 97 or connected MetaMask BSC Mainnet (Chain 56) without ASP or relayer permission.
                </li>
                <li>
                  <strong>Pre-Oxide Operational Rule:</strong> Keep parked idle balances minimal until the EIP-1967 watcher confirms <code>PoolVault</code> matches 0xbow&apos;s published audited Oxide implementation address.
                </li>
              </ul>
            </div>
          </div>
        </div>
      </details>
    </section>
  );
}
