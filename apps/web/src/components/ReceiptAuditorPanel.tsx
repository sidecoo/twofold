import { useEffect, useState } from 'react';
import {
  DEFAULT_TESTNET_PROFILE,
  buildSampleComplianceReceipt,
  decodeReceiptFragment,
  encodeReceiptFragment,
  formatEther,
  verifyPaymentReceipt,
  type PaymentReceiptV1,
  type ReceiptVerificationResult,
} from '../lib/core-bridge.ts';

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
                        <dd className="mono">{r.payment.txHash}</dd>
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
    </section>
  );
}
