import { useEffect, useState } from 'react';
import {
  DEFAULT_TESTNET_PROFILE,
  PR10_ERROR_SELECTORS,
  buildSampleComplianceReceipt,
  decodeReceiptFragment,
  encodeReceiptFragment,
  formatEther,
  simulateIntL06aAttack,
  verifyPaymentReceipt,
  type IntL06aAttackId,
  type IntL06aSimulationResult,
  type PaymentReceiptV1,
  type ReceiptVerificationResult,
} from '../lib/core-bridge.ts';
import { PR10_LIVE_PROOF } from '../data/captures.ts';

interface ReceiptAuditorPanelProps {
  initialReceipt?: PaymentReceiptV1 | null;
  knownCommitments?: ReadonlySet<bigint>;
  liveTestnetMode?: boolean;
}

async function fetchLiveSnapshotCommitments(aspUrl: string): Promise<Set<bigint>> {
  const res = await fetch(`${aspUrl.replace(/\/$/, '')}/97/public/event-snapshot/payload`, {
    cache: 'no-store',
  });
  if (!res.ok) return new Set();
  const json = (await res.json()) as {
    leaves?: Array<string | { commitment?: string }>;
    deposits?: Array<{ commitment?: string }>;
  };
  const out = new Set<bigint>();
  for (const leaf of json.leaves ?? []) {
    const raw = typeof leaf === 'string' ? leaf : leaf?.commitment;
    if (raw) {
      try {
        out.add(BigInt(raw));
      } catch {}
    }
  }
  for (const dep of json.deposits ?? []) {
    if (dep?.commitment) {
      try {
        out.add(BigInt(dep.commitment));
      } catch {}
    }
  }
  return out;
}

export function ReceiptAuditorPanel({
  initialReceipt,
  knownCommitments,
  liveTestnetMode = false,
}: ReceiptAuditorPanelProps) {
  const [rawJson, setRawJson] = useState('');
  const [mirrorSet, setMirrorSet] = useState<Set<bigint>>(() => new Set(knownCommitments ?? []));
  const [mirrorSourceLabel, setMirrorSourceLabel] = useState<string>('Local Verified Sample Mirror');
  const [result, setResult] = useState<ReceiptVerificationResult | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Interactive 0xbow PR #10 (INTL-06(a)) Malicious Relayer Attack Lab
  const [labAttack, setLabAttack] = useState<IntL06aAttackId>('swap-ephemeral-key');
  const [labResult, setLabResult] = useState<IntL06aSimulationResult>(() =>
    simulateIntL06aAttack('swap-ephemeral-key'),
  );

  const handleRunLabAttack = (next: IntL06aAttackId) => {
    setLabAttack(next);
    setLabResult(simulateIntL06aAttack(next));
  };

  const runVerification = async (jsonText: string, commitments: ReadonlySet<bigint>) => {
    setBusy(true);
    setParseError(null);
    try {
      const parsed = JSON.parse(jsonText) as PaymentReceiptV1;
      // SECURITY (C1): NEVER add the untrusted receipt's own claimed commitment to `commitments`.
      // Step 4 checks strictly against the trusted local mirror / bulk public event-snapshot set.
      const verified = await verifyPaymentReceipt(parsed, {
        commitmentTimestamp: (c: bigint) => (commitments.has(c) ? 1766100000n : 0n),
      });
      setResult(verified);
      if (verified.valid) {
        const frag = encodeReceiptFragment(parsed);
        setShareUrl(`${window.location.origin}${window.location.pathname}#receipt=${frag}`);
      } else {
        setShareUrl(null);
      }
    } catch (err) {
      setResult(null);
      setShareUrl(null);
      setParseError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    let cancelled = false;

    async function hydrate() {
      // Build trusted commitment set ONLY from trusted sources (never from untrusted receipt input).
      const sample = await buildSampleComplianceReceipt();
      const trusted = new Set<bigint>([...sample.mirrorCommitments, ...(knownCommitments ?? [])]);
      let sourceLabel = 'Recorded Sample Mirror (1 verified commitment)';

      if (liveTestnetMode) {
        try {
          const liveSet = await fetchLiveSnapshotCommitments(DEFAULT_TESTNET_PROFILE.aspUrl);
          for (const c of liveSet) trusted.add(c);
          if (liveSet.size > 0) {
            sourceLabel = `Live Chain-97 Bulk Snapshot (${liveSet.size} pool commitments + sample)`;
          }
        } catch {
          // Keep local trusted set on snapshot fetch failure (fail closed for unknown commitments).
        }
      }

      if (cancelled) return;
      setMirrorSet(trusted);
      setMirrorSourceLabel(sourceLabel);

      // 1. Receipt exported directly from wallet Private Transfer tab
      if (initialReceipt) {
        const text = JSON.stringify(initialReceipt, null, 2);
        setRawJson(text);
        await runVerification(text, trusted);
        return;
      }

      // 2. Hash-fragment deep link (#receipt=<base64url>) — verified strictly against trusted set
      const hash = window.location.hash;
      if (hash.startsWith('#receipt=')) {
        try {
          const decoded = decodeReceiptFragment(hash.slice('#receipt='.length)) as PaymentReceiptV1;
          const text = JSON.stringify(decoded, null, 2);
          if (!cancelled) {
            setRawJson(text);
            await runVerification(text, trusted);
          }
          return;
        } catch (err) {
          if (!cancelled) {
            setParseError(err instanceof Error ? err.message : String(err));
          }
        }
      }

      // 3. Default pre-loaded real Poseidon sample receipt for instant 1-click audit
      const text = JSON.stringify(sample.receipt, null, 2);
      setRawJson(text);
      await runVerification(text, trusted);
    }

    void hydrate();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialReceipt, liveTestnetMode]);

  const handleTamperAmount = () => {
    try {
      const parsed = JSON.parse(rawJson) as PaymentReceiptV1;
      const bumped = BigInt(parsed.payment.amount) + 1_000_000_000_000_000n;
      const hex = `0x${bumped.toString(16)}`;
      const tampered = {
        ...parsed,
        payment: { ...parsed.payment, amount: hex },
        note: { ...parsed.note, value: hex },
      };
      const nextText = JSON.stringify(tampered, null, 2);
      setRawJson(nextText);
      void runVerification(nextText, mirrorSet);
    } catch (err) {
      setParseError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetSample = async () => {
    const sample = await buildSampleComplianceReceipt();
    const text = JSON.stringify(sample.receipt, null, 2);
    setRawJson(text);
    await runVerification(text, mirrorSet);
  };

  return (
    <section className="panel" aria-labelledby="auditor-heading">
      <div className="panel-header">
        <div>
          <h2 id="auditor-heading" className="panel-title">
            Selective-Disclosure Compliance Receipt Auditor (/verify)
          </h2>
          <p className="panel-subtitle">
            Client-side verification of <code>privacy-pools-v2-payment-receipt</code> (v1) using real Poseidon recomputation + trusted local/snapshot commitment lookup (<strong>{mirrorSourceLabel}</strong>).{' '}
            <strong>0 targeted <code>PoolVault.commitments(c)</code> RPC calls</strong> and <strong>0 keys revealed</strong>.
          </p>
        </div>
        <span className="badge badge--deposit">0xbow Compatible Schema · 0 RPC Leaks</span>
      </div>

      <div className="grid-2">
        <form
          className="tabpanel-inner"
          onSubmit={(e) => {
            e.preventDefault();
            void runVerification(rawJson, mirrorSet);
          }}
        >
          <div className="field">
            <label htmlFor="receipt-json">Compliance Receipt JSON (or #receipt= fragment)</label>
            <span id="receipt-json-hint" className="field-hint">
              Discloses only one note preimage (amount, asset, label, commitment) to an auditor — never exposes spending keys or other notes. Forged commitments fail Step 4.
            </span>
            <textarea
              id="receipt-json"
              rows={14}
              required
              className="mono"
              value={rawJson}
              aria-describedby="receipt-json-hint"
              data-error="receipt-json-err"
              onChange={(e) => setRawJson(e.target.value)}
            />
            <div id="receipt-json-err" className="error-msg">
              <span role="img" aria-label="Error">✕</span> Paste a valid JSON compliance receipt.
            </div>
          </div>

          <div className="btn-row">
            <button type="submit" className="btn btn--deposit" disabled={busy}>
              Verify Receipt Locally (4 Steps)
            </button>
            <button type="button" className="btn btn--danger" disabled={busy} onClick={handleTamperAmount}>
              Tamper Amount (+0.001 BNB) &amp; Test Rejection
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void handleResetSample()}>
              Reload Verified Sample
            </button>
          </div>

          {shareUrl && result?.valid && (
            <div className="callout callout--deposit" role="status">
              <strong>Shareable Auditor Link (hash fragment never leaves browser):</strong>
              <div className="mono evidence-ref">{shareUrl}</div>
            </div>
          )}
        </form>

        <div className="tabpanel-inner">
          {parseError && (
            <div className="callout callout--danger" role="alert">
              <strong>Invalid JSON:</strong> {parseError}
            </div>
          )}

          {result && (
            <>
              <div className={`callout ${result.valid ? 'callout--deposit' : 'callout--danger'}`} role="status">
                <strong>
                  {result.valid
                    ? 'VERIFIED — Receipt matches recomputed Poseidon commitment & trusted state-tree set'
                    : 'REJECTED — Receipt failed cryptographic or inclusion verification'}
                </strong>
                <div className="field-hint">
                  Targeted RPC calls emitted: <strong className="mono">{result.targetedRpcCalls}</strong> · Recomputed commitment:{' '}
                  <code className="mono">{result.computedCommitment ?? 'N/A'}</code>
                </div>
              </div>

              <ul className="receipt-steps">
                {result.steps.map((s) => (
                  <li key={s.step} className={`receipt-step ${s.ok ? 'receipt-step--ok' : 'receipt-step--fail'}`}>
                    <div>
                      <strong>
                        Step {s.step}: {s.name}
                      </strong>
                      <div className="field-hint">{s.detail}</div>
                    </div>
                    <span className={`badge ${s.ok ? 'badge--deposit' : 'badge--danger'}`}>
                      {s.ok ? 'PASS' : 'FAIL'}
                    </span>
                  </li>
                ))}
              </ul>

              {result.valid && rawJson && (() => {
                try {
                  const r = JSON.parse(rawJson) as PaymentReceiptV1;
                  return (
                    <div className="ctx-card">
                      <span className="badge badge--neutral">Disclosed Payment Summary</span>
                      <dl className="kv-list">
                        <dt>Amount</dt>
                        <dd className="mono">
                          {r.payment.amountFormatted || `${formatEther(BigInt(r.payment.amount))} tBNB`}
                        </dd>
                        <dt>Chain / PoolVault</dt>
                        <dd className="mono">
                          Chain {r.pool.chainId} · {r.pool.poolAddress}
                        </dd>
                        <dt>Tx Hash</dt>
                        <dd className="mono">
                          {r.payment.explorerUrl ? (
                            <a href={r.payment.explorerUrl} target="_blank" rel="noopener noreferrer">
                              {r.payment.txHash} ↗
                            </a>
                          ) : (
                            r.payment.txHash
                          )}
                        </dd>
                        <dt>Deposit Label</dt>
                        <dd className="mono">{r.note.label}</dd>
                        {r.payment.memo && (
                          <>
                            <dt>Memo</dt>
                            <dd>{r.payment.memo}</dd>
                          </>
                        )}
                      </dl>
                    </div>
                  );
                } catch {
                  return null;
                }
              })()}
            </>
          )}
        </div>
      </div>

      {/* 0xbow PR #10 (INTL-06(a)) Interactive Malicious Relayer Attack Lab */}
      <div className="panel mt-sm" aria-labelledby="pr10-lab-heading">
        <div className="panel-header">
          <div>
            <h3 id="pr10-lab-heading" className="panel-title">
              Interactive Attack Lab: Malicious Relayer Swapping ERC-5564 Announcement (0xbow PR #10 / INTL-06(a))
            </h3>
            <p className="panel-subtitle">
              Upstream <code>PrivacyPoolRelay.relayAndAnnounce</code> verifies only <code>stealthAddress == recipient</code>, letting a malicious relayer or front-runner swap <code>ephemeralPubKey</code> or <code>metadata</code> and render receiver funds undiscoverable (permanently locked if the sender discards the ephemeral key). Twofold ships 0xbow PR #10&apos;s 160-byte proof-context binding (<code>abi.encode(PayoutRouting, keccak256(abi.encode(announcement)))</code>) — zero Groth16 circuit changes required.
            </p>
          </div>
          <span className="badge badge--deposit">Chain-97 Live · Sourcify exact_match</span>
        </div>

        <div className="btn-row my-sm" role="group" aria-label="INTL-06(a) attack scenarios">
          {(
            [
              ['swap-ephemeral-key', 'Simulate Swap ephemeralPubKey (INTL-06(a))'],
              ['swap-metadata', 'Corrupt View Tag (metadata)'],
              ['swap-scheme', 'Mutate schemeId (1 → 2)'],
              ['skip-announcement', 'Skip Announcement via relay()'],
              ['strip-commitment', 'Strip 32B Commitment'],
              ['honest', 'Honest Bound Stealth Relay'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`btn ${labAttack === id ? (id === 'honest' ? 'btn--deposit' : 'btn--danger') : ''}`}
              aria-pressed={labAttack === id}
              onClick={() => handleRunLabAttack(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="grid-2">
          <div className="ctx-card">
            <div className="btn-row">
              <span className="badge badge--danger">Upstream PrivacyPoolRelay (128B Plain)</span>
              <span className={`badge ${labResult.upstreamOutcome.fundsLocked ? 'badge--danger' : 'badge--deposit'}`}>
                {labResult.upstreamOutcome.fundsLocked
                  ? 'ACCEPTED — FUNDS UNDISCOVERABLE'
                  : labResult.upstreamOutcome.accepted
                    ? 'ACCEPTED'
                    : 'REVERTED'}
              </span>
            </div>
            <p className="field-hint mt-sm">{labResult.description}</p>
            <div className={`callout ${labResult.upstreamOutcome.fundsLocked ? 'callout--danger' : 'callout--deposit'}`}>
              {labResult.upstreamOutcome.summary}
            </div>
            <dl className="kv-list">
              <dt>Committed Hash (in Proof Context)</dt>
              <dd className="mono">{labResult.committedHash}</dd>
              <dt>Submitted Announcement Hash</dt>
              <dd className="mono">{labResult.submittedHash ?? 'NONE (called plain relay())'}</dd>
            </dl>
          </div>

          <div className="ctx-card ctx-card--deposit">
            <div className="btn-row">
              <span className="badge badge--deposit">Twofold PR #10 PrivacyPoolRelayBound (160B)</span>
              <span className={`badge ${labResult.twofoldPr10Outcome.accepted ? 'badge--deposit' : 'badge--spend'}`}>
                {labResult.twofoldPr10Outcome.accepted
                  ? 'VERIFIED & ANNOUNCED'
                  : `BLOCKED (${labResult.twofoldPr10Outcome.errorSignature})`}
              </span>
            </div>
            <div className={`callout ${labResult.twofoldPr10Outcome.accepted ? 'callout--deposit' : 'callout--spend'} mt-sm`}>
              <strong>{labResult.title}:</strong> {labResult.twofoldPr10Outcome.detail}
            </div>
            <dl className="kv-list">
              <dt>Receiver Funds Locked?</dt>
              <dd className="mono">
                <strong>{labResult.twofoldPr10Outcome.fundsLocked ? 'YES' : 'NO (Protected)'}</strong> · Nullifier spent:{' '}
                {String(labResult.twofoldPr10Outcome.nullifierSpent)}
              </dd>
              <dt>Revert Selector</dt>
              <dd className="mono">
                {labResult.twofoldPr10Outcome.errorSelector ?? 'None (success)'} (NotBound{' '}
                {PR10_ERROR_SELECTORS.announcementNotBound} / Required {PR10_ERROR_SELECTORS.announcementRequired})
              </dd>
              <dt>Live Chain-97 Contract</dt>
              <dd className="mono">
                {PR10_LIVE_PROOF.contractAddress} ({PR10_LIVE_PROOF.sourcifyMatch})
              </dd>
              <dt>Live Chain-97 Bound Tx</dt>
              <dd className="mono">{PR10_LIVE_PROOF.boundRelayTxHash}</dd>
            </dl>
          </div>
        </div>
      </div>
    </section>
  );
}
