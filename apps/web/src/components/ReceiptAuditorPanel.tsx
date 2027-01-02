import { useEffect, useState } from 'react';
import { decodeEventLog, parseAbi, toEventSelector, type Hex } from 'viem';
import {
  BSC_MAINNET_READONLY_PROFILE,
  CHAIN97_DUAL_VERIFIER_LAB,
  DEFAULT_TESTNET_PROFILE,
  DUAL_VERIFIER_LAB_DISCLAIMER,
  PR10_ERROR_SELECTORS,
  buildSampleComplianceReceipt,
  decodeReceiptFragment,
  encodeReceiptFragment,
  formatEther,
  runLiveChain97ForgeProofLab,
  simulateForgeProofLabOffline,
  simulateIntL06aAttack,
  verifyPaymentReceipt,
  type ForgeProofLabOutcome,
  type IntL06aAttackId,
  type IntL06aSimulationResult,
  type PaymentReceiptV1,
  type ReceiptVerificationResult,
} from '../lib/core-bridge.ts';
import {
  PR10_LIVE_PROOF,
  PRELOADED_LIVE_CHAIN97_RECEIPT,
  PRELOADED_LIVE_MAINNET_RECEIPT,
} from '../data/captures.ts';

interface ReceiptAuditorPanelProps {
  initialReceipt?: PaymentReceiptV1 | null;
  knownCommitments?: ReadonlyMap<bigint, bigint> | ReadonlySet<bigint>;
  liveMode?: boolean;
}

const POOL_TAIL_EVENTS_ABI = parseAbi([
  'event Deposited(uint256 outputCommitment, address indexed asset, uint256 depositedValue, address indexed caller)',
  'event Transacted(uint256[] outputCommitments, uint256[] nullifierHashes, address indexed asset, uint256 withdrawnValue, address indexed caller)',
]);
const TOPIC0_DEPOSITED = toEventSelector(POOL_TAIL_EVENTS_ABI[0]);
const TOPIC0_TRANSACTED = toEventSelector(POOL_TAIL_EVENTS_ABI[1]);

async function rpcPost<T>(rpcUrl: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC ${method} HTTP ${res.status}`);
  const json = (await res.json()) as { result?: T; error?: { message?: string } };
  if (json.error) throw new Error(`RPC ${method}: ${json.error.message ?? 'error'}`);
  return json.result as T;
}

function parseSnapshotSec(raw: string | null | undefined): bigint {
  if (!raw) return 0n;
  if (/^\d+$/.test(raw)) return BigInt(raw);
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? BigInt(Math.floor(ms / 1000)) : 0n;
}

async function fetchJsonWithRetry(url: string, retries = 1): Promise<Response | null> {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (res.ok) return res;
      if (res.status < 500 && res.status !== 429) return null;
    } catch {
      /* retry on transient network error */
    }
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
  }
  return null;
}

/**
 * Bulk public tail-sync from `fromBlock..latestBlock` using anonymous contract-wide `eth_getLogs`
 * (zero commitment arguments, zero `PoolVault.commitments(c)` targeted RPC calls).
 * Closes the 10,000-block (~75 min) epoch snapshot lag so newly mined receipts verify immediately.
 */
async function syncPublicPoolTailCommitments(args: {
  chainId: 56 | 97;
  fromBlock: bigint;
  targetMap: Map<bigint, bigint>;
}): Promise<{ syncedToBlock: bigint | null; tailAdded: number }> {
  const profile = args.chainId === 56 ? BSC_MAINNET_READONLY_PROFILE : DEFAULT_TESTNET_PROFILE;
  const latestHex = await rpcPost<string>(profile.rpcUrl, 'eth_blockNumber', []);
  if (!latestHex || !/^0x[0-9a-fA-F]+$/.test(latestHex)) {
    return { syncedToBlock: null, tailAdded: 0 };
  }
  const latestBlock = BigInt(latestHex);
  if (latestBlock < args.fromBlock) {
    return { syncedToBlock: latestBlock, tailAdded: 0 };
  }

  // Cap scan window to 20,000 blocks (> 2 full epochs) in 5,000-block bulk chunks
  const maxSpan = 20_000n;
  const scanStart = latestBlock - args.fromBlock > maxSpan ? latestBlock - maxSpan : args.fromBlock;
  const chunkSize = 5_000n;

  interface RawLog {
    topics: Hex[];
    data: Hex;
    blockNumber?: Hex | null;
  }

  const found: Array<{ commitment: bigint; blockNumber: bigint }> = [];
  for (let start = scanStart; start <= latestBlock; start += chunkSize) {
    const end = start + chunkSize - 1n < latestBlock ? start + chunkSize - 1n : latestBlock;
    const fromHex = `0x${start.toString(16)}`;
    const toHex = `0x${end.toString(16)}`;

    const [depLogs, txLogs] = await Promise.all([
      rpcPost<RawLog[]>(profile.rpcUrl, 'eth_getLogs', [
        { address: profile.deployment.poolVault, topics: [TOPIC0_DEPOSITED], fromBlock: fromHex, toBlock: toHex },
      ]),
      rpcPost<RawLog[]>(profile.rpcUrl, 'eth_getLogs', [
        { address: profile.deployment.poolVault, topics: [TOPIC0_TRANSACTED], fromBlock: fromHex, toBlock: toHex },
      ]),
    ]);

    for (const log of depLogs ?? []) {
      if (!log?.blockNumber) continue;
      try {
        const decoded = decodeEventLog({
          abi: POOL_TAIL_EVENTS_ABI,
          eventName: 'Deposited',
          data: log.data,
          topics: log.topics as [Hex, ...Hex[]],
        });
        const c = decoded.args.outputCommitment;
        if (c > 0n) found.push({ commitment: c, blockNumber: BigInt(log.blockNumber) });
      } catch {
        /* skip malformed log */
      }
    }
    for (const log of txLogs ?? []) {
      if (!log?.blockNumber) continue;
      try {
        const decoded = decodeEventLog({
          abi: POOL_TAIL_EVENTS_ABI,
          eventName: 'Transacted',
          data: log.data,
          topics: log.topics as [Hex, ...Hex[]],
        });
        const bn = BigInt(log.blockNumber);
        for (const c of decoded.args.outputCommitments) {
          if (c > 0n) found.push({ commitment: c, blockNumber: bn });
        }
      } catch {
        /* skip malformed log */
      }
    }
  }

  if (found.length === 0) {
    return { syncedToBlock: latestBlock, tailAdded: 0 };
  }

  const uniqueBlocks = [...new Set(found.map((f) => f.blockNumber))];
  const blockTs = new Map<bigint, bigint>();
  await Promise.all(
    uniqueBlocks.map(async (bn) => {
      try {
        const blk = await rpcPost<{ timestamp?: string } | null>(profile.rpcUrl, 'eth_getBlockByNumber', [
          `0x${bn.toString(16)}`,
          false,
        ]);
        if (blk?.timestamp) {
          blockTs.set(bn, BigInt(blk.timestamp));
        }
      } catch {
        /* skip block on transient RPC error */
      }
    }),
  );

  let tailAdded = 0;
  for (const item of found) {
    const ts = blockTs.get(item.blockNumber);
    if (ts && ts > 0n && !args.targetMap.has(item.commitment)) {
      args.targetMap.set(item.commitment, ts);
      tailAdded += 1;
    }
  }

  return { syncedToBlock: latestBlock, tailAdded };
}

/**
 * Fetches bulk public EventSnapshot commitments + REAL on-chain blockTimestamps AND supplements
 * the post-snapshot tail (`snapshotBlock + 1 .. latestBlock`) via bulk contract-wide `eth_getLogs`
 * with zero targeted `PoolVault.commitments(c)` RPC calls.
 */
export async function fetchLiveSnapshotCommitmentMap(
  aspUrl: string,
  chainId: 56 | 97,
): Promise<{
  map: Map<bigint, bigint>;
  snapshotBlock: string | null;
  syncedToBlock: string | null;
  tailAdded: number;
}> {
  const res = await fetchJsonWithRetry(
    `${aspUrl.replace(/\/$/, '')}/${chainId}/public/event-snapshot/payload`,
    2,
  );
  const out = new Map<bigint, bigint>();
  let snapshotBlockBig: bigint | null = null;

  if (res) {
    try {
      const json = (await res.json()) as {
        snapshotBlockNumber?: string | number | null;
        deposits?: Array<{ outputCommitment?: string | null; blockTimestamp?: string | null }>;
        transacts?: Array<{ outputCommitments?: Array<string | null> | null; blockTimestamp?: string | null }>;
      };
      if (json.snapshotBlockNumber !== undefined && json.snapshotBlockNumber !== null) {
        snapshotBlockBig = BigInt(json.snapshotBlockNumber);
      }
      for (const dep of json.deposits ?? []) {
        if (!dep?.outputCommitment) continue;
        try {
          const ts = parseSnapshotSec(dep.blockTimestamp);
          if (ts > 0n) out.set(BigInt(dep.outputCommitment), ts);
        } catch {}
      }
      for (const tx of json.transacts ?? []) {
        const ts = parseSnapshotSec(tx?.blockTimestamp);
        if (ts <= 0n) continue;
        for (const rawC of tx?.outputCommitments ?? []) {
          if (!rawC) continue;
          try {
            const c = BigInt(rawC);
            if (c > 0n) out.set(c, ts);
          } catch {}
        }
      }
    } catch {
      /* ignore malformed JSON and fall back to tail sync if possible */
    }
  }

  let syncedToBlock: string | null = snapshotBlockBig !== null ? snapshotBlockBig.toString() : null;
  let tailAdded = 0;
  if (snapshotBlockBig !== null) {
    try {
      const tail = await syncPublicPoolTailCommitments({
        chainId,
        fromBlock: snapshotBlockBig + 1n,
        targetMap: out,
      });
      if (tail.syncedToBlock !== null) {
        syncedToBlock = tail.syncedToBlock.toString();
      }
      tailAdded = tail.tailAdded;
    } catch {
      /* graceful degradation in offline/test environments */
    }
  }

  return {
    map: out,
    snapshotBlock: snapshotBlockBig !== null ? snapshotBlockBig.toString() : null,
    syncedToBlock,
    tailAdded,
  };
}

function normalizeKnownMap(input?: ReadonlyMap<bigint, bigint> | ReadonlySet<bigint>): Map<bigint, bigint> {
  const out = new Map<bigint, bigint>();
  if (!input) return out;
  if (input instanceof Map) {
    for (const [k, v] of input.entries()) out.set(k, v);
  } else {
    for (const k of input.values()) out.set(k, BigInt(Math.floor(Date.now() / 1000)));
  }
  return out;
}

export function ReceiptAuditorPanel({
  initialReceipt,
  knownCommitments,
  liveMode = false,
}: ReceiptAuditorPanelProps) {
  const [rawJson, setRawJson] = useState('');
  const [rawTouched, setRawTouched] = useState(false);
  const [mirrorMap, setMirrorMap] = useState<Map<bigint, bigint>>(() => normalizeKnownMap(knownCommitments));
  const [mirrorSourceLabel, setMirrorSourceLabel] = useState<string>(
    liveMode ? 'Live On-Chain Public Bulk Snapshot (syncing…)' : 'Offline Self-Test Fixture Mirror',
  );
  const [usingOfflineFixture, setUsingOfflineFixture] = useState(false);
  const [result, setResult] = useState<ReceiptVerificationResult | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Interactive 0xbow PR #10 (INTL-06(a)) Malicious Relayer Attack Lab
  const [labAttack, setLabAttack] = useState<IntL06aAttackId>('swap-ephemeral-key');
  const [labResult, setLabResult] = useState<IntL06aSimulationResult>(() =>
    simulateIntL06aAttack('swap-ephemeral-key'),
  );

  // Interactive "The Day BN254 Breaks" Chain-97 Forge-a-Proof Dual-Verifier Lab
  const [forgeLabOutcome, setForgeLabOutcome] = useState<ForgeProofLabOutcome>(() =>
    simulateForgeProofLabOffline('recorded-chain97-proof'),
  );
  const [forgeLabBusy, setForgeLabBusy] = useState(false);
  const [forgeLabError, setForgeLabError] = useState<string | null>(null);

  const handleRunForgeProofLab = async () => {
    setForgeLabBusy(true);
    setForgeLabError(null);
    try {
      if (!liveMode) {
        setForgeLabOutcome(simulateForgeProofLabOffline(`offline-${Date.now()}`));
        return;
      }
      const outcome = await runLiveChain97ForgeProofLab();
      setForgeLabOutcome(outcome);
    } catch (err) {
      setForgeLabError(err instanceof Error ? err.message : String(err));
      setForgeLabOutcome(simulateForgeProofLabOffline(`fallback-${Date.now()}`));
    } finally {
      setForgeLabBusy(false);
    }
  };

  const handleRunLabAttack = (next: IntL06aAttackId) => {
    setLabAttack(next);
    setLabResult(simulateIntL06aAttack(next));
  };

  const [syncedHeadByChain, setSyncedHeadByChain] = useState<{ 97?: bigint; 56?: bigint }>({});

  const runVerification = async (jsonText: string, trustedMap: ReadonlyMap<bigint, bigint>) => {
    setBusy(true);
    setParseError(null);
    try {
      const parsed = JSON.parse(jsonText) as PaymentReceiptV1;
      let activeMap: ReadonlyMap<bigint, bigint> = trustedMap;

      // If a live receipt was mined after our initial load, run a bulk public tail sync
      // (contract-wide eth_getLogs, never passing the receipt's commitment to the RPC).
      if (liveMode && !usingOfflineFixture && parsed?.note?.commitment) {
        try {
          const wanted = BigInt(parsed.note.commitment);
          const chainId = parsed.pool?.chainId === 56 ? 56 : parsed.pool?.chainId === 97 ? 97 : null;
          if (chainId !== null && !trustedMap.has(wanted)) {
            const fromBlock = syncedHeadByChain[chainId];
            if (fromBlock !== undefined) {
              const refreshed = new Map(trustedMap);
              const tail = await syncPublicPoolTailCommitments({
                chainId,
                fromBlock: fromBlock + 1n,
                targetMap: refreshed,
              });
              if (tail.syncedToBlock !== null) {
                setSyncedHeadByChain((prev) => ({ ...prev, [chainId]: tail.syncedToBlock! }));
              }
              if (tail.tailAdded > 0) {
                setMirrorMap(refreshed);
                activeMap = refreshed;
              }
            }
          }
        } catch {
          /* ignore refresh failure; Step 4 still fails closed if commitment is genuinely absent */
        }
      }

      // Security invariant: never insert the untrusted receipt's own commitment into `trustedMap`.
      // Step 4 checks strictly against real on-chain bulk EventSnapshot + public tail timestamps.
      const verified = await verifyPaymentReceipt(parsed, {
        commitmentTimestamp: (c: bigint) => activeMap.get(c) ?? 0n,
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
      const trusted = normalizeKnownMap(knownCommitments);
      let sourceLabel = 'Empty Live Snapshot (awaiting on-chain sync)';
      let offlineFixtureActive = false;

      if (liveMode) {
        // Live mode trusts ONLY real on-chain public bulk EventSnapshots + public tail logs
        // (Chain 97 + Chain 56). Never inject synthetic fixture commitments into live verification.
        const [snap97, snap56] = await Promise.all([
          fetchLiveSnapshotCommitmentMap(DEFAULT_TESTNET_PROFILE.aspUrl, 97).catch(() => ({
            map: new Map<bigint, bigint>(),
            snapshotBlock: null,
            syncedToBlock: null,
            tailAdded: 0,
          })),
          fetchLiveSnapshotCommitmentMap(BSC_MAINNET_READONLY_PROFILE.aspUrl, 56).catch(() => ({
            map: new Map<bigint, bigint>(),
            snapshotBlock: null,
            syncedToBlock: null,
            tailAdded: 0,
          })),
        ]);
        for (const [c, ts] of snap97.map) trusted.set(c, ts);
        for (const [c, ts] of snap56.map) trusted.set(c, ts);
        if (!cancelled) {
          setSyncedHeadByChain({
            ...(snap97.syncedToBlock ? { 97: BigInt(snap97.syncedToBlock) } : {}),
            ...(snap56.syncedToBlock ? { 56: BigInt(snap56.syncedToBlock) } : {}),
          });
        }
        sourceLabel = `Live On-Chain Bulk Snapshots + Public Tail Sync — Chain 97 (${snap97.map.size} commitments${snap97.syncedToBlock ? ` @ blk ${snap97.syncedToBlock}` : ''}${snap97.tailAdded > 0 ? `, +${snap97.tailAdded} tail` : ''}) + Chain 56 (${snap56.map.size} commitments${snap56.syncedToBlock ? ` @ blk ${snap56.syncedToBlock}` : ''}${snap56.tailAdded > 0 ? `, +${snap56.tailAdded} tail` : ''}) · 0 Targeted RPC`;
      } else {
        // Offline / Recorded Evidence mode: explicitly labelled Poseidon self-test fixture
        const fixture = await buildSampleComplianceReceipt();
        for (const [c, ts] of fixture.mirrorCommitments) trusted.set(c, ts);
        sourceLabel = 'Offline I1 Fork Fixture Mirror (Self-Test Only — Not On-Chain Live)';
        offlineFixtureActive = true;
      }

      if (cancelled) return;
      setMirrorMap(trusted);
      setMirrorSourceLabel(sourceLabel);

      // 1. Live receipt exported from wallet Pay / Alice->Bob flow
      if (initialReceipt) {
        setUsingOfflineFixture(false);
        const text = JSON.stringify(initialReceipt, null, 2);
        setRawJson(text);
        await runVerification(text, trusted);
        return;
      }

      // 2. Hash-fragment deep link (#receipt=<base64url>) — verified strictly against trusted on-chain snapshot
      const hash = window.location.hash;
      if (hash.startsWith('#receipt=')) {
        try {
          setUsingOfflineFixture(false);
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

      // 3. In Offline mode preload the clearly labelled offline fixture; in Live mode preload our
      // verified live on-chain BSC Mainnet (Chain 56) selective-disclosure receipt and auto-verify
      // 4/4 ON-CHAIN strictly against 0xbow's live BSC Mainnet bulk EventSnapshot + public tail sync!
      if (offlineFixtureActive) {
        const fixture = await buildSampleComplianceReceipt();
        const text = JSON.stringify(fixture.receipt, null, 2);
        setUsingOfflineFixture(true);
        setRawJson(text);
        await runVerification(text, trusted);
      } else {
        const text = JSON.stringify(PRELOADED_LIVE_MAINNET_RECEIPT, null, 2);
        setUsingOfflineFixture(false);
        setRawJson(text);
        await runVerification(text, trusted);
      }
    }

    void hydrate();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialReceipt, liveMode]);

  const handleTamperAmount = () => {
    if (!rawJson.trim()) return;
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
      void runVerification(nextText, mirrorMap);
    } catch (err) {
      setParseError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLoadOfflineFixture = async () => {
    const fixture = await buildSampleComplianceReceipt();
    const combined = new Map(mirrorMap);
    for (const [c, ts] of fixture.mirrorCommitments) combined.set(c, ts);
    setMirrorMap(combined);
    setUsingOfflineFixture(true);
    setMirrorSourceLabel('Offline I1 Fork Fixture Mirror (Self-Test Only — Not On-Chain Live)');
    const text = JSON.stringify(fixture.receipt, null, 2);
    setRawJson(text);
    await runVerification(text, combined);
  };

  const parsedReceiptForDisplay = (() => {
    if (!rawJson.trim()) return null;
    try {
      return JSON.parse(rawJson) as PaymentReceiptV1;
    } catch {
      return null;
    }
  })();

  const showEmptyError = rawTouched && rawJson.trim().length === 0;

  return (
    <section className="panel" aria-labelledby="auditor-heading">
      <div className="panel-header">
        <div>
          <h2 id="auditor-heading" className="panel-title">
            Selective-Disclosure Compliance Receipt Auditor (/verify)
          </h2>
          <p className="panel-subtitle">
            Client-side verification of <code>privacy-pools-v2-payment-receipt</code> (v1) using real Poseidon recomputation + on-chain bulk snapshot timestamps (<strong>{mirrorSourceLabel}</strong>).{' '}
            <strong>0 targeted <code>PoolVault.commitments(c)</code> RPC calls</strong> and <strong>0 viewing keys revealed</strong>.
          </p>
        </div>
        <span className="badge badge--deposit">0xbow Compatible Schema · 0 Targeted RPC</span>
      </div>

      {usingOfflineFixture && (
        <div className="callout callout--spend mb-sm" role="note">
          <strong>Offline Self-Test Fixture Loaded:</strong> This synthetic I1 fork preimage lets you test local Poseidon recomputation and tamper rejection immediately. Run the live <strong>Alice → Bob</strong> flow in <strong>Pay</strong> to export a real on-chain Chain-97 receipt verified strictly against the live snapshot.
        </div>
      )}

      <div className="grid-2">
        <form
          className="tabpanel-inner"
          onSubmit={(e) => {
            e.preventDefault();
            setRawTouched(true);
            if (!rawJson.trim()) return;
            void runVerification(rawJson, mirrorMap);
          }}
        >
          <div className="field">
            <label htmlFor="receipt-json">Compliance Receipt JSON (or #receipt= fragment)</label>
            <span id="receipt-json-hint" className="field-hint">
              Discloses only one note preimage (amount, asset, label, commitment) to an auditor. Note: the ASP knows deposit ↔ label; spending keys and other notes stay hidden. Forged commitments fail Step 4.
            </span>
            <textarea
              id="receipt-json"
              rows={13}
              required
              placeholder='Paste a live payment receipt JSON exported from Pay, or click "Load Offline Poseidon Self-Test Fixture" below.'
              className="mono"
              value={rawJson}
              aria-describedby="receipt-json-hint"
              aria-invalid={showEmptyError ? 'true' : 'false'}
              onBlur={() => setRawTouched(true)}
              onChange={(e) => setRawJson(e.target.value)}
            />
            {showEmptyError && (
              <div id="receipt-json-err" className="callout callout--danger" role="alert">
                Paste a valid JSON compliance receipt.
              </div>
            )}
          </div>

          <div className="btn-row">
            <button type="submit" className="btn btn--deposit" disabled={busy || !rawJson.trim()}>
              Verify Receipt Locally (4 Steps)
            </button>
            <button type="button" className="btn btn--danger" disabled={busy || !rawJson.trim()} onClick={handleTamperAmount}>
              Tamper Amount (+0.001 BNB) &amp; Test Rejection
            </button>
            <button
              type="button"
              className="btn btn--deposit"
              disabled={busy}
              onClick={() => {
                setUsingOfflineFixture(false);
                const text = JSON.stringify(PRELOADED_LIVE_MAINNET_RECEIPT, null, 2);
                setRawJson(text);
                void runVerification(text, mirrorMap);
              }}
            >
              Load Verified BSC Mainnet (Chain 56) Receipt
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                setUsingOfflineFixture(false);
                const text = JSON.stringify(PRELOADED_LIVE_CHAIN97_RECEIPT, null, 2);
                setRawJson(text);
                void runVerification(text, mirrorMap);
              }}
            >
              Load Verified Chain-97 Receipt
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void handleLoadOfflineFixture()}>
              Load Offline Poseidon Self-Test Fixture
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

          {!result && !parseError && (
            <div className="ctx-card">
              <span className="badge badge--deposit">Live Snapshot Strict Verification Ready</span>
              <p className="field-hint">
                Live mode trusts <strong>only</strong> real on-chain PoolVault commitments synced from the public bulk EventSnapshots (Chain 97 &amp; Chain 56) with their true block timestamps — zero synthetic commitments are pre-seeded.
              </p>
              <p className="field-hint">
                Paste a receipt JSON exported from the <strong>Pay</strong> tab (or open a <code>/verify#receipt=…</code> link), or click <strong>Load Offline Poseidon Self-Test Fixture</strong> to test tamper rejection right away.
              </p>
            </div>
          )}

          {result && (
            <>
              <div className={`callout ${result.valid ? 'callout--deposit' : 'callout--danger'}`} role="status">
                <strong>
                  {result.valid
                    ? usingOfflineFixture
                      ? 'VERIFIED (OFFLINE SELF-TEST FIXTURE) — Poseidon & fixture tree match'
                      : parsedReceiptForDisplay?.pool?.chainId === 56
                        ? 'VERIFIED ON-CHAIN (4/4 · BSC MAINNET CHAIN 56) — Receipt matches recomputed Poseidon commitment & live 0xbow snapshot'
                        : 'VERIFIED ON-CHAIN (4/4) — Receipt matches recomputed Poseidon commitment & live snapshot'
                    : 'REJECTED — Receipt failed cryptographic or inclusion verification'}
                </strong>
                <div className="field-hint">
                  Targeted RPC calls emitted: <strong className="mono">{result.targetedRpcCalls}</strong> · Recomputed commitment:{' '}
                  <code className="mono">{result.computedCommitment ?? 'N/A'}</code>
                  {result.commitmentTimestamp && result.commitmentTimestamp > 0n
                    ? ` · Block timestamp: ${new Date(Number(result.commitmentTimestamp) * 1000).toISOString()}`
                    : ''}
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

              {/* Side-by-Side Public BscScan vs Selective-Disclosure Auditor Comparison */}
              {result.valid && parsedReceiptForDisplay && (
                <div className="grid-2">
                  <div className="ctx-card">
                    <span className="badge badge--neutral">Public BscScan View (Chain Observer)</span>
                    <dl className="kv-list">
                      <dt>Sender</dt>
                      <dd className="mono">Hidden (ZK proof · tx.from = Relayer)</dd>
                      <dt>Recipient</dt>
                      <dd className="mono">Hidden (encrypted note ciphertext)</dd>
                      <dt>Payment Amount</dt>
                      <dd className="mono">Hidden (only relayer fee visible)</dd>
                      <dt>Other Wallet Notes</dt>
                      <dd className="mono">Hidden</dd>
                    </dl>
                  </div>

                  <div className="ctx-card ctx-card--deposit">
                    <span className="badge badge--deposit">Auditor Selective-Disclosure View</span>
                    <dl className="kv-list">
                      <dt>Disclosed Amount</dt>
                      <dd className="mono">
                        {parsedReceiptForDisplay.payment.amountFormatted ||
                          `${formatEther(BigInt(parsedReceiptForDisplay.payment.amount))} BNB`}
                      </dd>
                      <dt>Recipient</dt>
                      <dd className="mono">{parsedReceiptForDisplay.payment.toRecipientWallet}</dd>
                      <dt>Chain / PoolVault</dt>
                      <dd className="mono">
                        Chain {parsedReceiptForDisplay.pool.chainId} · {parsedReceiptForDisplay.pool.poolAddress.slice(0, 12)}…
                      </dd>
                      <dt>Tx Hash</dt>
                      <dd className="mono">
                        {parsedReceiptForDisplay.payment.explorerUrl ? (
                          <a href={parsedReceiptForDisplay.payment.explorerUrl} target="_blank" rel="noopener noreferrer">
                            {parsedReceiptForDisplay.payment.txHash.slice(0, 18)}… ↗
                          </a>
                        ) : (
                          `${parsedReceiptForDisplay.payment.txHash.slice(0, 18)}…`
                        )}
                      </dd>
                      <dt>Other Wallet Notes</dt>
                      <dd className="mono">Still Hidden (0 viewing keys shared)</dd>
                    </dl>
                  </div>
                </div>
              )}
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
              Upstream <code>PrivacyPoolRelay.relayAndAnnounce</code> verifies only <code>stealthAddress == recipient</code>, letting a malicious relayer swap <code>ephemeralPubKey</code> or <code>metadata</code> and trap receiver funds. Twofold independently verifies external 0xbow PR #10&apos;s 160-byte proof-context binding live on Chain-97 <code>PrivacyPoolRelayBound</code> (note: upstream Chain-97 relayer <code>0xAd81…4f9e</code> and 0xbow Mainnet <code>0x01a8…A461</code> remain 128B until upgraded).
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
                <a
                  href={`https://testnet.bscscan.com/address/${PR10_LIVE_PROOF.contractAddress}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {PR10_LIVE_PROOF.contractAddress} ↗
                </a>{' '}
                ·{' '}
                <a
                  href={`https://repo.sourcify.dev/97/${PR10_LIVE_PROOF.contractAddress}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Sourcify exact_match ↗
                </a>
              </dd>
              <dt>Live Chain-97 Bound Tx</dt>
              <dd className="mono">
                <a
                  href={`https://testnet.bscscan.com/tx/${PR10_LIVE_PROOF.boundRelayTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {PR10_LIVE_PROOF.boundRelayTxHash} ↗
                </a>
              </dd>
              <dt>Independent Check (External PR #10 open)</dt>
              <dd>
                <a
                  href={PR10_LIVE_PROOF.authorReviewUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Independently checked by PR #10&apos;s author (<strong>{PR10_LIVE_PROOF.authorReviewAuthor}</strong>), an external contributor and fellow entrant — confirmed 160B calldata, trailing word{' '}
                  <code>0xe3e4…43db</code> &amp; fail-closed client rule (2026-12-30) ↗
                </a>
              </dd>
            </dl>
          </div>
        </div>
      </div>

      {/* Killer Move #1: "The Day BN254 Breaks" Chain-97 Forge-a-Proof Dual-Verifier Lab */}
      <div className="panel mt-sm" aria-labelledby="forge-proof-lab-heading" data-testid="forge-proof-lab">
        <div className="panel-header">
          <div>
            <h3 id="forge-proof-lab-heading" className="panel-title">
              The Day BN254 Breaks: Live Chain-97 Forge-a-Proof Dual-Verifier Lab
            </h3>
            <p className="panel-subtitle">
              Side-by-side live Chain-97 contract pair demonstrating why upgradeable Privacy Pools v2 adds an independent second verifier alongside BN254 Groth16 — plus client-side remote-attestation &amp; <code>EgressPolicy</code> gating in <code>packages/core/src/second-verifier.ts</code>.
            </p>
          </div>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn--spend"
              data-testid="forge-proof-btn"
              disabled={forgeLabBusy}
              onClick={() => void handleRunForgeProofLab()}
            >
              {forgeLabBusy ? 'Executing Live Chain-97 eth_call…' : 'Forge a Proof (Compare Pool A vs Pool B)'}
            </button>
            <span className="badge badge--neutral">Chain 97 Experimental Pair</span>
          </div>
        </div>

        <div className="callout callout--spend mb-sm" role="note" data-testid="forge-proof-disclaimer">
          <strong>Lab Disclaimer:</strong> {DUAL_VERIFIER_LAB_DISCLAIMER}
        </div>

        {forgeLabError && (
          <div className="callout callout--danger mb-sm" role="alert">
            Chain-97 RPC check fallback ({forgeLabError}) — showing deterministic offline replay of deployed contract rules.
          </div>
        )}

        <div className="grid-2">
          {/* Pool A: Single Broken Verifier */}
          <div className="ctx-card">
            <div className="btn-row">
              <span className="badge badge--danger">Pool A · Single Verifier (Simulated Broken BN254)</span>
              <span className="badge badge--danger">
                {forgeLabOutcome.poolA.drained ? 'DRAINED — FORGED PROOF ACCEPTED' : 'SAFE'}
              </span>
            </div>
            <div className="callout callout--danger mt-sm" role="status">
              {forgeLabOutcome.poolA.summary}
            </div>
            <dl className="kv-list">
              <dt>Pool A Contract (Chain 97)</dt>
              <dd className="mono">
                <a
                  href={`https://testnet.bscscan.com/address/${CHAIN97_DUAL_VERIFIER_LAB.contracts.singleVerifierLabPool}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {CHAIN97_DUAL_VERIFIER_LAB.contracts.singleVerifierLabPool} ↗
                </a>
              </dd>
              <dt>Simulated Broken Verifier</dt>
              <dd className="mono">
                <a
                  href={`https://testnet.bscscan.com/address/${CHAIN97_DUAL_VERIFIER_LAB.contracts.simulatedBrokenBN254Verifier}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {CHAIN97_DUAL_VERIFIER_LAB.contracts.simulatedBrokenBN254Verifier} ↗
                </a>
              </dd>
              <dt>Live Chain-97 Forged Drain Tx</dt>
              <dd className="mono">
                <a
                  href={`https://testnet.bscscan.com/tx/${CHAIN97_DUAL_VERIFIER_LAB.liveProofs.poolA_forgedDrainTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {CHAIN97_DUAL_VERIFIER_LAB.liveProofs.poolA_forgedDrainTxHash} ↗
                </a>{' '}
                (blk {CHAIN97_DUAL_VERIFIER_LAB.liveProofs.poolA_forgedDrainBlock.toLocaleString()} · 0.0001 tBNB drained)
              </dd>
              <dt>Execution Mode / Return</dt>
              <dd className="mono">
                {forgeLabOutcome.mode} · <code>{forgeLabOutcome.poolA.rawResultOrError.slice(0, 26)}…</code>
              </dd>
            </dl>
          </div>

          {/* Pool B: Dual Verifier (Simulated BN254 + Second Co-Signer) */}
          <div className="ctx-card ctx-card--deposit">
            <div className="btn-row">
              <span className="badge badge--deposit">Pool B · Dual Verifier (Simulated BN254 + Co-Signer)</span>
              <span className="badge badge--deposit">
                {forgeLabOutcome.poolB.reverted ? `BLOCKED (${forgeLabOutcome.poolB.errorSelector})` : 'ACCEPTED'}
              </span>
            </div>
            <div className="callout callout--deposit mt-sm" role="status">
              {forgeLabOutcome.poolB.summary}
            </div>
            <dl className="kv-list">
              <dt>Pool B Contract (Chain 97)</dt>
              <dd className="mono">
                <a
                  href={`https://testnet.bscscan.com/address/${CHAIN97_DUAL_VERIFIER_LAB.contracts.dualVerifierLabPool}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {CHAIN97_DUAL_VERIFIER_LAB.contracts.dualVerifierLabPool} ↗
                </a>
              </dd>
              <dt>Forged Proof Revert Error</dt>
              <dd className="mono">
                <strong>{CHAIN97_DUAL_VERIFIER_LAB.liveProofs.poolB_forgedRevertError}</strong> ({CHAIN97_DUAL_VERIFIER_LAB.liveProofs.poolB_forgedRevertSelector})
              </dd>
              <dt>Valid Dual-Signed Tx (Legit Pass)</dt>
              <dd className="mono">
                <a
                  href={`https://testnet.bscscan.com/tx/${CHAIN97_DUAL_VERIFIER_LAB.liveProofs.poolB_validDualSignedTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {CHAIN97_DUAL_VERIFIER_LAB.liveProofs.poolB_validDualSignedTxHash} ↗
                </a>{' '}
                (blk {CHAIN97_DUAL_VERIFIER_LAB.liveProofs.poolB_validDualSignedBlock.toLocaleString()})
              </dd>
              <dt>Client Witness Guard</dt>
              <dd>
                <code>second-verifier.ts</code> refuses sending encrypted private witness unless remote attestation measurement passes AND the TEE host is allowlisted in <code>EgressPolicy</code> (hardware TEE trust; NOT post-quantum).
              </dd>
            </dl>
          </div>
        </div>
      </div>
    </section>
  );
}
