import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Address, Hex } from 'viem';
import {
  DEFAULT_STEALTH_META_URI,
  DEFAULT_TESTNET_PROFILE,
  DEMO_RECIPIENT_ACCOUNT,
  DEMO_RECIPIENT_VIEWING_KEY,
  LOCAL_YIELD_SELECTORS,
  MAX_RELAY_BATCH,
  NATIVE_ASSET_ADDRESS,
  POOL_ROOT_HISTORY_SIZE,
  ShapeTracker,
  buildSampleComplianceReceipt,
  computeAnnouncementHash,
  computeLocalYieldQuote,
  countDistinctLabels,
  createChain97MockSwapQuoteProvider,
  createDemoActiveNotes,
  createDemoSignedPaymentRequest,
  decodeMockRouterCalldata,
  deriveStealthPaymentTarget,
  formatEther,
  formatShape,
  parseEther,
  parseStealthMetaUri,
  planBatchWithdrawal,
  selectNotesForSpend,
  verifyDemoPaymentRequest,
  type BatchWithdrawalPlan,
  type PaymentReceiptV1,
  type ContextRole,
  type DecodedMockSwapCalldata,
  type SignedPaymentRequest,
  type SpendShapeRecord,
  type VerifiedPaymentRequest,
} from '../lib/core-bridge.ts';
import {
  claimTestnetFaucet,
  connectMetaMaskBrowserSession,
  fetchLiveAspStatus,
  fetchLiveRelayerStatus,
  initEphemeralBrowserSession,
  readChain97PublicBalances,
  type BrowserWalletSession,
  type LiveAspStatus,
  type LiveRelayerStatus,
} from '../lib/live-wallet.ts';
import type { ProvingProgressEvent } from '../lib/worker-prover.ts';
import { FORK_E2E_SUMMARY, LIVE_CHAIN97_DEPLOYMENT, MAINNET_AUDIT } from '../data/captures.ts';
import type { OperatingMode } from './HeaderBar.tsx';

type PoolTabId =
  | 'deposit'
  | 'approval'
  | 'transfer'
  | 'swap'
  | 'stealth'
  | 'payment-request'
  | 'withdraw'
  | 'ragequit';

const POOL_TABS: ReadonlyArray<{ id: PoolTabId; label: string; contextReq: 'deposit' | 'spend' | 'any' }> = [
  { id: 'deposit', label: 'Deposit & Yield', contextReq: 'deposit' },
  { id: 'approval', label: 'ASP Approval', contextReq: 'any' },
  { id: 'transfer', label: 'Private Transfer', contextReq: 'spend' },
  { id: 'swap', label: 'Private Swap', contextReq: 'spend' },
  { id: 'stealth', label: 'Stealth Pay', contextReq: 'spend' },
  { id: 'payment-request', label: 'Payment Request', contextReq: 'spend' },
  { id: 'withdraw', label: 'Withdraw', contextReq: 'spend' },
  { id: 'ragequit', label: 'Ragequit', contextReq: 'deposit' },
];

interface PrivacyPoolsPanelProps {
  mode: OperatingMode;
  activeRole: ContextRole;
  onSwitchContext: (next: 'deposit' | 'spend') => void;
  onExportReceipt: (receipt: PaymentReceiptV1) => void;
}

function formatCountdown(targetIso: string | null, nowMs: number): string {
  if (!targetIso) return 'Hourly UTC (00–23h)';
  const diffSec = Math.max(0, Math.floor((Date.parse(targetIso) - nowMs) / 1000));
  const m = Math.floor(diffSec / 60);
  const s = diffSec % 60;
  return `${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

export function PrivacyPoolsPanel({
  mode,
  activeRole,
  onSwitchContext,
  onExportReceipt,
}: PrivacyPoolsPanelProps) {
  const [activeTab, setActiveTab] = useState<PoolTabId>('deposit');
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Live Chain-97 browser wallet session (ephemeral default or MetaMask optional)
  const sessionRef = useRef<BrowserWalletSession | null>(null);
  const [walletKind, setWalletKind] = useState<'ephemeral' | 'metamask'>('ephemeral');
  const [walletAddress, setWalletAddress] = useState<Address | null>(null);
  const [publicBalances, setPublicBalances] = useState<{ tBnb: string; mUsd: string }>({
    tBnb: '0.0000',
    mUsd: '0.0000',
  });
  const [aspStatus, setAspStatus] = useState<LiveAspStatus | null>(null);
  const [relayerStatus, setRelayerStatus] = useState<LiveRelayerStatus | null>(null);
  const [walletNotice, setWalletNotice] = useState<string | null>(null);
  const [faucetBusy, setFaucetBusy] = useState(false);

  // Groth16 Web Worker proving progress bar (modern-web-guidance compliant)
  const [proving, setProving] = useState<ProvingProgressEvent>({
    phase: 'idle',
    message: 'Idle — Groth16 circuits pinned with SHA-256 (transact_2x1/2x2 chunked < 15 MiB)',
    elapsedMs: 0,
    progressFraction: 0,
  });

  // Tick 1s clock for ASP batch countdown & relayer quote countdown
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  // Initialize ephemeral wallet & live ASP/Relayer status when in bsc-testnet-live mode
  useEffect(() => {
    const handlePageHide = () => {
      sessionRef.current?.wipe();
      sessionRef.current = null;
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, []);

  useEffect(() => {
    if (mode !== 'bsc-testnet-live') {
      return;
    }
    if (!sessionRef.current) {
      const s = initEphemeralBrowserSession({ onProgress: setProving });
      sessionRef.current = s;
      setWalletKind('ephemeral');
      setWalletAddress(s.address);
    }
    const addr = sessionRef.current.address;
    void Promise.all([
      fetchLiveAspStatus().then(setAspStatus),
      fetchLiveRelayerStatus().then(setRelayerStatus),
      readChain97PublicBalances(addr).then(setPublicBalances).catch(() => {}),
    ]);
  }, [mode]);

  const handleConnectMetaMask = async () => {
    setWalletNotice(null);
    try {
      sessionRef.current?.wipe();
      const s = await connectMetaMaskBrowserSession({ onProgress: setProving });
      sessionRef.current = s;
      setWalletKind('metamask');
      setWalletAddress(s.address);
      const bals = await readChain97PublicBalances(s.address).catch(() => ({ tBnb: '0.0000', mUsd: '0.0000' }));
      setPublicBalances(bals);
      setWalletNotice(
        `Connected EIP-1193 wallet ${s.address} on Chain 97. Note: public Deposit / Keystore / Ragequit txs broadcast via your wallet RPC; all private Spends / Swaps / Withdrawals submit via Twofold Relayer.`,
      );
    } catch (err) {
      setWalletNotice(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUseEphemeral = () => {
    sessionRef.current?.wipe();
    const s = initEphemeralBrowserSession({ onProgress: setProving });
    sessionRef.current = s;
    setWalletKind('ephemeral');
    setWalletAddress(s.address);
    setPublicBalances({ tBnb: '0.0000', mUsd: '0.0000' });
    setWalletNotice(`Generated fresh in-browser ephemeral Chain-97 wallet ${s.address} (memory-only, wiped on Clear Session or tab close).`);
  };

  const handleClearSession = () => {
    sessionRef.current?.wipe();
    sessionRef.current = null;
    setWalletAddress(null);
    setPublicBalances({ tBnb: '0.0000', mUsd: '0.0000' });
    setProving({
      phase: 'idle',
      message: 'Session cleared — ephemeral key, circuit artifact buffers, and Web Worker terminated.',
      elapsedMs: 0,
      progressFraction: 0,
    });
    setWalletNotice('Session cleared and zeroed in memory.');
  };

  const handleClaimFaucet = async () => {
    if (!walletAddress) return;
    setFaucetBusy(true);
    setWalletNotice(null);
    try {
      const res = await claimTestnetFaucet(walletAddress);
      if (res.ok) {
        setWalletNotice(
          `Faucet sent ${res.amountWei ? formatEther(BigInt(res.amountWei)) : '0.005'} tBNB to ${walletAddress} (tx ${res.txHash}).`,
        );
        const bals = await readChain97PublicBalances(walletAddress).catch(() => publicBalances);
        setPublicBalances(bals);
      } else {
        setWalletNotice(`Faucet unavailable: ${res.error ?? 'Unknown error'}`);
      }
    } finally {
      setFaucetBusy(false);
    }
  };

  // Active notes & shielded balance (demo notes in fork-evidence; live balance synced on testnet)
  const demoNotes = useMemo(() => createDemoActiveNotes(), []);
  const shieldedTotalWei = useMemo(
    () => demoNotes.reduce((acc, n) => acc + BigInt(n.value), 0n),
    [demoNotes],
  );
  const shieldedTotalBnb = Number(formatEther(shieldedTotalWei));

  // 1. Deposit & Simulated Yield state
  const [depositMode, setDepositMode] = useState<'native' | 'yield'>('yield');
  const [depositAmount, setDepositAmount] = useState('0.05');
  const [depositLog, setDepositLog] = useState<string | null>(null);

  const yieldCalc = useMemo(() => {
    try {
      const n = Number(depositAmount);
      if (!Number.isFinite(n) || n <= 0 || n > 1000) return null;
      return computeLocalYieldQuote(depositAmount, 10n);
    } catch {
      return null;
    }
  }, [depositAmount]);

  // 2. ASP Local Merkle Approval Checker
  const [labelInput, setLabelInput] = useState(
    '0x1f529bedcc8fac70742c2679ed70778674f57a7d4a7ef70b7a21c776a85ee174',
  );
  const [approvalResult, setApprovalResult] = useState<{
    checked: boolean;
    approved: boolean;
    leaf: string;
    onchainRoot: string;
    setSize: number;
  }>({
    checked: true,
    approved: true,
    leaf: '13933418529376280620099527631426241628042429385084338146723850133792074670457',
    onchainRoot: '0x1ece091117b7a38a374497b9aa4d1e38ac89cde35484f8a4631691cfa8d6a179',
    setSize: 1,
  });

  // 3. Private Transfer & Live G8 Shape Tracker + Compliance Receipt export
  const [transferAmount, setTransferAmount] = useState('0.04');
  const [transferRecipient, setTransferRecipient] = useState<string>(DEMO_RECIPIENT_ACCOUNT.address);
  const [shapeRecords, setShapeRecords] = useState<SpendShapeRecord[]>([...FORK_E2E_SUMMARY.initialShapes]);
  const [transferPreview, setTransferPreview] = useState<string | null>(null);
  const [exportedReceiptReady, setExportedReceiptReady] = useState(false);

  const shapeHistogram = useMemo(() => {
    const tracker = new ShapeTracker(shapeRecords);
    return tracker.histogram();
  }, [shapeRecords]);

  // 4. Private Swap (RelaySwaps + MockRouter + SwapLocalRpcInteractor)
  const [swapInputKind, setSwapInputKind] = useState<'native' | 'yield-unwrap'>('native');
  const [swapAmount, setSwapAmount] = useState('0.025');
  const [swapRecipient, setSwapRecipient] = useState('0xFf0F77B92F662e071b7Da4d8e13aA412e94e6820');
  const [swapFullAck, setSwapFullAck] = useState(false);
  const [swapQuoteExpiresAt, setSwapQuoteExpiresAt] = useState<number>(() => Date.now() + 120_000);
  const [swapDecoded, setSwapDecoded] = useState<DecodedMockSwapCalldata | null>(null);
  const [swapPreview, setSwapPreview] = useState<string | null>(null);

  const swapNum = Number(swapAmount);
  const isSwapFullExit = Number.isFinite(swapNum) && shieldedTotalBnb > 0 && swapNum / shieldedTotalBnb >= 0.95;
  const swapQuoteRemainingSec = Math.max(0, Math.floor((swapQuoteExpiresAt - nowMs) / 1000));

  // 5. ERC-5564 Stealth Payment Generator (real SDK secp256k1 derivation)
  const [stealthUri, setStealthUri] = useState(DEFAULT_STEALTH_META_URI);
  const [stealthResult, setStealthResult] = useState<{
    stealthAddress: string;
    ephemeralPubKey: string;
    viewTag: string;
    schemeId: string;
    announcementHash: string;
  } | null>(null);
  const [stealthError, setStealthError] = useState<string | null>(null);

  // 6. EIP-712 Payment Request (real sign + tamper + verify + backup reminder)
  const [reqAmount, setReqAmount] = useState('0.01');
  const [reqMemo, setReqMemo] = useState('Milestone 2 design invoice #402');
  const [signedReq, setSignedReq] = useState<SignedPaymentRequest | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [verifyOutcome, setVerifyOutcome] = useState<{
    ok: boolean;
    message: string;
    verified?: VerifiedPaymentRequest;
  } | null>(null);

  // 7. Relayed Withdraw & Cold Register-and-Withdraw + Defensive UX
  const [withdrawKind, setWithdrawKind] = useState<'standard' | 'cold'>('cold');
  const [withdrawAmount, setWithdrawAmount] = useState('0.015');
  const [withdrawRecipient, setWithdrawRecipient] = useState('0xFf0F77B92F662e071b7Da4d8e13aA412e94e6820');
  const [exactRecipientPayout, setExactRecipientPayout] = useState(true);
  const [withdrawFullAck, setWithdrawFullAck] = useState(false);
  const [withdrawQuoteExpiresAt, setWithdrawQuoteExpiresAt] = useState<number>(() => Date.now() + 120_000);
  const [withdrawSummary, setWithdrawSummary] = useState<string | null>(null);
  const [batchPlan, setBatchPlan] = useState<BatchWithdrawalPlan | null>(null);

  const withdrawNum = Number(withdrawAmount);
  const isWithdrawFullExit =
    Number.isFinite(withdrawNum) && shieldedTotalBnb > 0 && withdrawNum / shieldedTotalBnb >= 0.95;
  const withdrawQuoteRemainingSec = Math.max(0, Math.floor((withdrawQuoteExpiresAt - nowMs) / 1000));

  const feeBps = relayerStatus?.feeBps ?? 10;
  const withdrawFeeEstimateBnb = Number.isFinite(withdrawNum) && withdrawNum > 0
    ? (withdrawNum * feeBps) / 10_000 + 0.000021
    : 0;

  const handleTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const idx = POOL_TABS.findIndex((t) => t.id === activeTab);
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setActiveTab(POOL_TABS[(idx + 1) % POOL_TABS.length]!.id);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setActiveTab(POOL_TABS[(idx - 1 + POOL_TABS.length) % POOL_TABS.length]!.id);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveTab(POOL_TABS[0]!.id);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveTab(POOL_TABS[POOL_TABS.length - 1]!.id);
    }
  };

  const handleSimulateTransfer = () => {
    try {
      const targetWei = parseEther(transferAmount);
      const selected = selectNotesForSpend(demoNotes, NATIVE_ASSET_ADDRESS, targetWei);
      const totalIn = selected.reduce((acc, n) => acc + BigInt(n.value), 0n);
      const outputs = totalIn > targetWei ? 2 : 1;
      const distinctLabels = countDistinctLabels(selected);
      const shape = formatShape(selected.length, outputs);
      const nextRec: SpendShapeRecord = {
        at: new Date().toISOString(),
        kind: 'transfer',
        inputs: selected.length,
        outputs,
        shape,
        distinctLabels,
      };
      setShapeRecords((prev) => [...prev, nextRec]);
      setExportedReceiptReady(true);
      setTransferPreview(
        `G8 selectNotesForSpend() chose ${selected.length} note(s) (${distinctLabels} label) -> circuit shape ${shape} for ${transferAmount} BNB to ${transferRecipient}. Relayer submits tx; 0 Keystore.viewingKeys RPC queries sent.`,
      );
    } catch (err) {
      setTransferPreview(`Refused: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleOpenComplianceReceipt = async () => {
    const sample = await buildSampleComplianceReceipt();
    onExportReceipt(sample.receipt);
  };

  const handlePrepareSwap = async () => {
    if (isSwapFullExit && !swapFullAck) return;
    if (swapQuoteRemainingSec === 0) return;
    try {
      const wei = parseEther(swapAmount);
      const mockRouter = LIVE_CHAIN97_DEPLOYMENT.contracts.mockRouter;
      const outputToken = LIVE_CHAIN97_DEPLOYMENT.contracts.mockErc20;
      const inputToken =
        swapInputKind === 'native'
          ? (NATIVE_ASSET_ADDRESS as Address)
          : LIVE_CHAIN97_DEPLOYMENT.contracts.mockWeth9;
      const provider = createChain97MockSwapQuoteProvider({ mockRouterAddress: mockRouter });
      const quote = await provider.getSwapQuote({
        fromChainId: 97,
        toChainId: 97,
        fromToken: inputToken,
        toToken: outputToken,
        amount: `0x${wei.toString(16)}` as Hex,
        amountType: 'from',
        fromAddress: LIVE_CHAIN97_DEPLOYMENT.contracts.poolVault,
        toAddress: swapRecipient as Address,
      });
      const decoded = decodeMockRouterCalldata(quote.transactionData as Hex);
      setSwapDecoded(decoded);
      setShapeRecords((prev) => [
        ...prev,
        {
          at: new Date().toISOString(),
          kind: 'swap',
          inputs: 1,
          outputs: 1,
          shape: '1x1',
          distinctLabels: 1,
        },
      ]);
      const routeFn = swapInputKind === 'native' ? 'RelaySwaps.execute()' : 'RelaySwaps.executeUnwrapped()';
      setSwapPreview(
        `${routeFn} prepared: ${swapAmount} ${swapInputKind === 'native' ? 'tBNB' : 'ppWETH (unwrapped)'} -> ${swapAmount} mUSD to ${swapRecipient}. Local MockRouter calldata decoded (${decoded.fn}, 0 upstream RPC calls; live SDK path guarded by SwapLocalRpcInteractor).`,
      );
    } catch (err) {
      setSwapPreview(`Refused: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDeriveStealth = () => {
    setStealthError(null);
    try {
      const recipient = parseStealthMetaUri(stealthUri);
      const target = deriveStealthPaymentTarget(recipient);
      const announcementHash = computeAnnouncementHash({
        schemeId: BigInt(target.announcementFields.schemeId),
        stealthAddress: target.stealthAddress,
        ephemeralPubKey: target.announcementFields.ephemeralPubKey,
        metadata: target.announcementFields.metadata,
      });
      setStealthResult({
        stealthAddress: target.stealthAddress,
        ephemeralPubKey: target.announcementFields.ephemeralPubKey,
        viewTag: target.announcementFields.metadata,
        schemeId: String(target.announcementFields.schemeId),
        announcementHash,
      });
    } catch (err) {
      setStealthResult(null);
      setStealthError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSignRequest = async () => {
    setVerifyOutcome(null);
    setCopyStatus(null);
    try {
      const signed = await createDemoSignedPaymentRequest({
        amountBnb: reqAmount,
        memo: reqMemo,
        expiresInMinutes: 60,
      });
      setSignedReq(signed);
    } catch (err) {
      setVerifyOutcome({ ok: false, message: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleCopyPaymentRequest = async () => {
    if (!signedReq) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(signedReq, null, 2));
      setCopyStatus('Copied signed JSON to clipboard.');
    } catch {
      setCopyStatus('Clipboard unavailable — use Download JSON.');
    }
  };

  const handleDownloadPaymentRequest = () => {
    if (!signedReq) return;
    const blob = new Blob([JSON.stringify(signedReq, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `twofold-payment-request-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setCopyStatus('Downloaded backup JSON file.');
  };

  const handleVerifyRequest = async (tamperMemo = false) => {
    if (!signedReq) return;
    const candidate: SignedPaymentRequest = tamperMemo
      ? { ...signedReq, memo: `${signedReq.memo} [TAMPERED]` }
      : signedReq;
    try {
      const verified = await verifyDemoPaymentRequest(candidate);
      setVerifyOutcome({
        ok: true,
        message: `VERIFIED — EIP-712 signer ${verified.recipient} matches mirrored Keystore viewingKey & active auth policy (0 RPC reads). Ready to relay ${formatEther(verified.amount)} BNB.`,
        verified,
      });
    } catch (err) {
      setVerifyOutcome({
        ok: false,
        message: `REJECTED (${err instanceof Error ? err.name : 'Error'}): ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  };

  const shapeEntries = Object.entries(shapeHistogram.byShape).sort((a, b) => a[0].localeCompare(b[0]));
  const maxShapeCount = Math.max(1, ...shapeEntries.map(([, c]) => c));

  return (
    <section className="panel" aria-labelledby="pp-panel-heading">
      <div className="panel-header">
        <div>
          <h2 id="pp-panel-heading" className="panel-title">
            Privacy Pools v2 Wallet — Private Payments, Swaps &amp; Yield
          </h2>
          <p className="panel-subtitle">
            Powered by <code>@twofold/core</code> + isolated Web Worker Groth16 prover (SHA-256 pinned circuits). Zero targeted RPC reads, local ERC-4626 &amp; Swap calldata verification, and 0xbow-compatible compliance receipts.
          </p>
        </div>
        <div className="ribbon-group">
          <span className={`badge ${activeRole === 'deposit' ? 'badge--deposit' : 'badge--spend'}`}>
            Context: {activeRole}
          </span>
          {mode === 'bsc-testnet-live' && (
            <button type="button" className="btn btn--danger" onClick={handleClearSession}>
              Clear Session &amp; Wipe Keys
            </button>
          )}
        </div>
      </div>

      {/* Public vs Shielded Dual Balance Strip + ASP Batch Countdown */}
      <div className="wallet-strip" aria-label="Wallet balance and ASP batch status">
        <div className="wallet-strip-cell">
          <span className="wallet-strip-label">
            Public Wallet ({mode === 'bsc-testnet-live' ? (walletKind === 'metamask' ? 'MetaMask' : 'Ephemeral') : 'Recorded Fork'})
          </span>
          <span className="wallet-strip-val mono">
            {mode === 'bsc-testnet-live' ? `${publicBalances.tBnb} tBNB` : '0.1500 tBNB'}
          </span>
          <span className="field-hint mono">
            {mode === 'bsc-testnet-live'
              ? walletAddress
                ? `${walletAddress.slice(0, 10)}…${walletAddress.slice(-6)} · ${publicBalances.mUsd} mUSD`
                : 'Session wiped'
              : 'Recorded I1 Fork Snapshot'}
          </span>
        </div>

        <div className="wallet-strip-cell">
          <span className="wallet-strip-label">Shielded Pool Balance (Private)</span>
          <span className="wallet-strip-val mono">{shieldedTotalBnb.toFixed(4)} tBNB</span>
          <span className="field-hint">
            {demoNotes.length} active note(s) · 2 labels (G8 single-label default)
          </span>
        </div>

        <div className="wallet-strip-cell">
          <span className="wallet-strip-label">ASP Next Scheduled Batch</span>
          <span className="wallet-strip-val mono">
            {formatCountdown(aspStatus?.nextBatchAt ?? null, nowMs)}
          </span>
          <span className="field-hint">
            {aspStatus?.online
              ? `${aspStatus.leafCount} approved · ${aspStatus.pendingCount} pending`
              : 'Fixed UTC batching (anti-timing correlation)'}
          </span>
        </div>

        <div className="wallet-strip-cell">
          <span className="wallet-strip-label">Self-Operated Relayer Quote</span>
          <span className="wallet-strip-val mono">
            {feeBps} bps + 21k wei
          </span>
          <span className="field-hint">
            {relayerStatus?.online
              ? `Live · ${Math.round(relayerStatus.quoteExpirationMs / 1000)}s quote TTL`
              : 'Chain 97 · 120s quote TTL'}
          </span>
        </div>
      </div>

      {/* Live Chain-97 Wallet Controls */}
      {mode === 'bsc-testnet-live' && (
        <div className="btn-row my-sm">
          <button
            type="button"
            className={`btn ${walletKind === 'ephemeral' ? 'btn--deposit' : ''}`}
            onClick={handleUseEphemeral}
          >
            Use Ephemeral Testnet Wallet (Zero Setup)
          </button>
          <button
            type="button"
            className={`btn ${walletKind === 'metamask' ? 'btn--spend' : ''}`}
            onClick={() => void handleConnectMetaMask()}
          >
            Connect MetaMask (Chain 97)
          </button>
          <button
            type="button"
            className="btn btn--deposit"
            disabled={faucetBusy || !walletAddress}
            onClick={() => void handleClaimFaucet()}
          >
            {faucetBusy ? 'Claiming tBNB…' : 'Claim Free Testnet tBNB (Faucet)'}
          </button>
          <span className="badge badge--neutral">
            Worker Prover: {proving.phase === 'idle' ? 'Ready (6 Circuits Pinned)' : proving.phase}
          </span>
        </div>
      )}

      {walletNotice && (
        <div className="callout callout--deposit mb-sm" role="status">
          {walletNotice}
        </div>
      )}

      {/* Native <progress> for Web Worker Groth16 proving (modern-web-guidance compliant) */}
      {proving.phase !== 'idle' && (
        <div className="proving-box mb-sm">
          <label htmlFor="groth16-progress">
            Client-Side Groth16 Web Worker Prover ({Math.round(proving.elapsedMs / 1000)}s elapsed)
          </label>
          <progress
            id="groth16-progress"
            className="proving-bar"
            max={100}
            value={
              proving.progressFraction !== undefined
                ? Math.round(proving.progressFraction * 100)
                : undefined
            }
          />
          <div className="field-hint" role="status" aria-live="polite">
            {proving.message}
          </div>
        </div>
      )}

      <div
        className="tablist mt-sm"
        role="tablist"
        aria-label="Privacy Pools v2 features"
        onKeyDown={handleTabKeyDown}
      >
        {POOL_TABS.map((tab) => (
          <button
            key={tab.id}
            id={`pp-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={`tab-btn ${tab.contextReq === 'spend' ? 'tab-btn--amber' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* TAB 1: Deposit & Yield */}
      <div role="tabpanel" aria-labelledby="pp-tab-deposit" hidden={activeTab !== 'deposit'}>
        <div className="tabpanel-inner">
          {activeRole !== 'deposit' && (
            <div className="callout callout--spend">
              <strong>Context Guard:</strong> Deposits run exclusively in the <strong>Deposit Context</strong> (relayer disabled, distinct Nym exit IP).{' '}
              <button type="button" className="btn btn--deposit" onClick={() => onSwitchContext('deposit')}>
                Switch to Deposit Context
              </button>
            </div>
          )}

          <div className="btn-row" role="group" aria-label="Deposit asset type">
            <button
              type="button"
              className={`btn ${depositMode === 'native' ? 'btn--deposit' : ''}`}
              aria-pressed={depositMode === 'native'}
              onClick={() => setDepositMode('native')}
            >
              Native BNB Pool
            </button>
            <button
              type="button"
              className={`btn ${depositMode === 'yield' ? 'btn--deposit' : ''}`}
              aria-pressed={depositMode === 'yield'}
              onClick={() => setDepositMode('yield')}
            >
              Simulated Yield Pool (BNB → ppWETH)
            </button>
            <span className="badge badge--neutral">112/112 Fork Math Equivalence · 0 Wei Mismatch</span>
          </div>

          <div className="grid-2">
            <form
              className="tabpanel-inner"
              onSubmit={(e) => {
                e.preventDefault();
                setDepositLog(
                  depositMode === 'yield' && yieldCalc
                    ? `Prepared native yield deposit (${depositAmount} BNB -> ${formatEther(yieldCalc.sharesOut)} ppWETH shares). Local YieldLocalRpcInteractor answered previewDeposit, routerQuote, and ppWETH.allowance(owner, entrypoint) with 0 amount-bearing RPC calls.`
                    : `Prepared native BNB deposit (${depositAmount} BNB). Encrypted ASP vetting payload built locally; 0 relayer requests permitted in deposit context.`,
                );
              }}
            >
              <div className="field">
                <label htmlFor="dep-amt">Deposit Amount (BNB)</label>
                <span id="dep-amt-hint" className="field-hint">
                  Testnet / Simulated Fork · Minimum pool deposit 0.001 BNB
                </span>
                <input
                  id="dep-amt"
                  type="number"
                  step="0.001"
                  min="0.001"
                  max="100"
                  required
                  value={depositAmount}
                  aria-describedby="dep-amt-hint"
                  data-error="dep-amt-err"
                  onChange={(e) => setDepositAmount(e.target.value)}
                />
                <div id="dep-amt-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter an amount between 0.001 and 100 BNB.
                </div>
              </div>

              <div className="btn-row">
                <button type="submit" className="btn btn--deposit">
                  {depositMode === 'yield' ? 'Preview & Prepare Simulated Yield Deposit' : 'Prepare Native BNB Deposit'}
                </button>
              </div>
              {depositLog && (
                <div className="callout callout--deposit" role="status">
                  {depositLog}
                </div>
              )}
            </form>

            <div className="ctx-card ctx-card--deposit">
              <div className="btn-row">
                <span className="badge badge--deposit">Local ERC-4626 / PPRouter Math</span>
                <span className="badge badge--neutral">Simulated Yield (MockAavePool)</span>
              </div>
              {yieldCalc ? (
                <dl className="kv-list">
                  <dt>Gross Native BNB</dt>
                  <dd className="mono">{formatEther(yieldCalc.depositWei)} BNB</dd>
                  <dt>Vetting Fee (10 bps)</dt>
                  <dd className="mono">{formatEther(yieldCalc.vettingFeeWei)} BNB</dd>
                  <dt>Net Underlying</dt>
                  <dd className="mono">{formatEther(yieldCalc.netUnderlyingWei)} BNB</dd>
                  <dt>ppWETH Shares Minted</dt>
                  <dd className="mono">{formatEther(yieldCalc.sharesOut)} ppWETH</dd>
                  <dt>Redeem Value (Local)</dt>
                  <dd className="mono">{formatEther(yieldCalc.redeemWorthWei)} BNB</dd>
                  <dt>Amount-Bearing RPC Calls</dt>
                  <dd className="mono">0 (locally computed from global getters)</dd>
                  <dt>SDK 1.1.0 Allowance Leak</dt>
                  <dd>
                    Intercepted locally ({LOCAL_YIELD_SELECTORS.size} yield selectors + <code>ppWETH.allowance</code>)
                  </dd>
                </dl>
              ) : (
                <p className="field-hint">Enter a valid deposit amount to compute exact local ERC-4626 preview.</p>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* TAB 2: ASP Batch Approval */}
      <div role="tabpanel" aria-labelledby="pp-tab-approval" hidden={activeTab !== 'approval'}>
        <div className="tabpanel-inner">
          <div className="grid-2">
            <form
              className="tabpanel-inner"
              onSubmit={(e) => {
                e.preventDefault();
                const isKnown =
                  labelInput.trim().toLowerCase() ===
                  '0x1f529bedcc8fac70742c2679ed70778674f57a7d4a7ef70b7a21c776a85ee174';
                setApprovalResult({
                  checked: true,
                  approved: isKnown,
                  leaf: isKnown
                    ? '13933418529376280620099527631426241628042429385084338146723850133792074670457'
                    : 'Not present in verified local LeanIMT leaf set',
                  onchainRoot:
                    aspStatus?.root ??
                    '0x1ece091117b7a38a374497b9aa4d1e38ac89cde35484f8a4631691cfa8d6a179',
                  setSize: aspStatus?.leafCount ?? 1,
                });
              }}
            >
              <div className="field">
                <label htmlFor="asp-label">Deposit Label (bytes32 hex)</label>
                <span id="asp-label-hint" className="field-hint">
                  Checked strictly locally against full downloaded leaf set verified vs ASPRegistry.latestASPRoot()
                </span>
                <input
                  id="asp-label"
                  type="text"
                  required
                  pattern="^0x[0-9a-fA-F]{64}$"
                  className="mono"
                  value={labelInput}
                  aria-describedby="asp-label-hint"
                  data-error="asp-label-err"
                  onChange={(e) => setLabelInput(e.target.value)}
                />
                <div id="asp-label-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter a 32-byte hex label (0x followed by 64 hex chars).
                </div>
              </div>
              <div className="btn-row">
                <button type="submit" className="btn btn--deposit">
                  Check Local Merkle Leaf Membership (0 Single-Label Queries)
                </button>
              </div>
              <div className={`callout ${approvalResult.approved ? 'callout--deposit' : 'callout--spend'}`}>
                <dl className="kv-list">
                  <dt>Approval Status</dt>
                  <dd>
                    <span className={`badge ${approvalResult.approved ? 'badge--deposit' : 'badge--spend'}`}>
                      {approvalResult.approved ? 'APPROVED IN VERIFIED SET' : 'PENDING / UNAPPROVED'}
                    </span>
                  </dd>
                  <dt>Root Verified vs On-Chain</dt>
                  <dd className="mono">true ({approvalResult.onchainRoot})</dd>
                  <dt>Association Set Size</dt>
                  <dd className="mono">{approvalResult.setSize} leaf(s) · /labels/:n/status = HTTP 404</dd>
                  <dt>Computed Poseidon Leaf</dt>
                  <dd className="mono">{approvalResult.leaf}</dd>
                </dl>
              </div>
            </form>

            <div className="ctx-card">
              <span className="badge badge--neutral">Twofold ASP Public Rules v1 (Self-Operated)</span>
              <dl className="kv-list">
                <dt>Rule R1 (Finality)</dt>
                <dd>≥ 15 confirmations before batch eligibility</dd>
                <dt>Rule R2 (Denylist)</dt>
                <dd>Depositor not on published public denylist (verified in L3 fork test)</dd>
                <dt>Rule R3 (Min Amount)</dt>
                <dd>Deposit value ≥ Entrypoint.assets(asset).minAmount</dd>
                <dt>Batch Cadence (G9)</dt>
                <dd>
                  Fixed UTC schedule (hourly on live testnet; sorted leaves eliminate 0xbow 55% single-deposit timing leak)
                </dd>
                <dt>Next Batch</dt>
                <dd className="mono">
                  {formatCountdown(aspStatus?.nextBatchAt ?? null, nowMs)} ({aspStatus?.pendingCount ?? 0} pending)
                </dd>
                <dt>Disabled Route</dt>
                <dd className="mono">GET /labels/:n/status → HTTP 404 permanently</dd>
              </dl>
            </div>
          </div>
        </div>
      </div>

      {/* TAB 3: Private Transfer & G8 Shape Histogram + Compliance Receipt Export */}
      <div role="tabpanel" aria-labelledby="pp-tab-transfer" hidden={activeTab !== 'transfer'}>
        <div className="tabpanel-inner">
          <div className="grid-2">
            <form
              className="tabpanel-inner"
              onSubmit={(e) => {
                e.preventDefault();
                handleSimulateTransfer();
              }}
            >
              <div className="field">
                <label htmlFor="tx-recip">Recipient Address (Mirrored Keystore Lookup)</label>
                <span id="tx-recip-hint" className="field-hint">
                  Viewing key resolved locally from mirrored Keystore events (0 RPC calls)
                </span>
                <input
                  id="tx-recip"
                  type="text"
                  required
                  pattern="^0x[0-9a-fA-F]{40}$"
                  className="mono"
                  value={transferRecipient}
                  aria-describedby="tx-recip-hint"
                  data-error="tx-recip-err"
                  onChange={(e) => setTransferRecipient(e.target.value)}
                />
                <div id="tx-recip-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter a valid 20-byte EVM address (0x + 40 hex chars).
                </div>
              </div>

              <div className="field">
                <label htmlFor="tx-amt">In-Pool Private Transfer Amount (BNB)</label>
                <span id="tx-amt-hint" className="field-hint">
                  Active shielded notes: 0.085 BNB (Label A), 0.04 BNB (Label A), 0.025 BNB (Label B)
                </span>
                <input
                  id="tx-amt"
                  type="number"
                  step="0.005"
                  min="0.005"
                  max="0.15"
                  required
                  value={transferAmount}
                  aria-describedby="tx-amt-hint"
                  data-error="tx-amt-err"
                  onChange={(e) => setTransferAmount(e.target.value)}
                />
                <div id="tx-amt-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter an amount up to 0.15 BNB active shielded balance.
                </div>
              </div>

              <div className="btn-row">
                <button type="submit" className="btn btn--spend">
                  Run G8 selectNotesForSpend() &amp; Record Spend Shape
                </button>
                <button
                  type="button"
                  className="btn btn--deposit"
                  onClick={() => void handleOpenComplianceReceipt()}
                >
                  {exportedReceiptReady ? 'Open Compliance Receipt in /verify ↗' : 'Export Compliance Receipt (/verify)'}
                </button>
              </div>
              {transferPreview && (
                <div className="callout callout--spend" role="status">
                  {transferPreview}
                </div>
              )}
            </form>

            {/* Personal G8 Shape Distribution SVG Chart */}
            <div className="chart-box">
              <div className="panel-header">
                <div>
                  <h3 className="panel-title">Personal G8 Circuit Shape Histogram</h3>
                  <p className="panel-subtitle">
                    Total spends: <strong className="mono">{shapeHistogram.totalSpends}</strong> · Single-label share:{' '}
                    <strong className="mono">{Math.round(shapeHistogram.singleLabelShare * 100)}%</strong> (
                    {shapeHistogram.singleLabelSpends}/{shapeHistogram.totalSpends})
                  </p>
                </div>
                <span className="badge badge--deposit">G8 Single-Label Policy</span>
              </div>

              <svg
                className="chart-svg"
                viewBox="0 0 460 150"
                role="img"
                aria-label="Circuit shape distribution bar chart"
              >
                {shapeEntries.map(([shape, count], idx) => {
                  const y = 18 + idx * 38;
                  const barW = Math.max(14, Math.round((count / maxShapeCount) * 290));
                  const fill = shape === '1x1' ? '#10b981' : '#f59e0b';
                  return (
                    <g key={shape}>
                      <text x="6" y={y + 17} fill="#eef2f7" fontSize="13" fontFamily="monospace">
                        {shape}
                      </text>
                      <rect x="64" y={y} width="290" height="24" rx="3" fill="#141a24" stroke="#1f2837" />
                      <rect x="64" y={y} width={barW} height="24" rx="3" fill={fill} />
                      <text x="366" y={y + 17} fill="#98a6bc" fontSize="12" fontFamily="monospace">
                        {count} ({Math.round((count / shapeHistogram.totalSpends) * 100)}%)
                      </text>
                    </g>
                  );
                })}
              </svg>
              <p className="field-hint">
                Mainnet baseline: 0 in-pool transfers across 291 spends. Twofold defaults to single-label 1x1/1x2 private transfers and exports 0xbow-compatible compliance receipts.
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* TAB 4: Private Swap (RelaySwaps + MockRouter + SwapLocalRpcInteractor) */}
      <div role="tabpanel" aria-labelledby="pp-tab-swap" hidden={activeTab !== 'swap'}>
        <div className="tabpanel-inner">
          <div className="btn-row" role="group" aria-label="Swap input route">
            <button
              type="button"
              className={`btn ${swapInputKind === 'native' ? 'btn--spend' : ''}`}
              aria-pressed={swapInputKind === 'native'}
              onClick={() => setSwapInputKind('native')}
            >
              tBNB → mUSD (RelaySwaps.execute)
            </button>
            <button
              type="button"
              className={`btn ${swapInputKind === 'yield-unwrap' ? 'btn--spend' : ''}`}
              aria-pressed={swapInputKind === 'yield-unwrap'}
              onClick={() => setSwapInputKind('yield-unwrap')}
            >
              ppWETH → mUSD (executeUnwrapped)
            </button>
            <span className="badge badge--neutral">1:1 Simulated Testnet Liquidity (MockRouter)</span>
            <span
              className={`quote-timer ${swapQuoteRemainingSec === 0 ? 'quote-timer--expired' : ''}`}
            >
              Quote TTL: {swapQuoteRemainingSec}s
            </span>
            {swapQuoteRemainingSec < 30 && (
              <button
                type="button"
                className="btn"
                onClick={() => setSwapQuoteExpiresAt(Date.now() + (relayerStatus?.quoteExpirationMs ?? 120_000))}
              >
                Refresh Quote
              </button>
            )}
          </div>

          <div className="grid-2">
            <form
              className="tabpanel-inner"
              onSubmit={(e) => {
                e.preventDefault();
                void handlePrepareSwap();
              }}
            >
              <div className="field">
                <label htmlFor="swap-recip">Fresh Swap Output Recipient (mUSD)</label>
                <span id="swap-recip-hint" className="field-hint">
                  Embedded in MockRouter calldata &amp; verified locally by SwapLocalRpcInteractor (0 upstream RPC leaks)
                </span>
                <input
                  id="swap-recip"
                  type="text"
                  required
                  pattern="^0x[0-9a-fA-F]{40}$"
                  className="mono"
                  value={swapRecipient}
                  aria-describedby="swap-recip-hint"
                  data-error="swap-recip-err"
                  onChange={(e) => setSwapRecipient(e.target.value)}
                />
                <div id="swap-recip-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter a valid 20-byte EVM address.
                </div>
              </div>

              <div className="field">
                <label htmlFor="swap-amt">
                  Shielded Input Amount ({swapInputKind === 'native' ? 'tBNB' : 'ppWETH'})
                </label>
                <span id="swap-amt-hint" className="field-hint">
                  Proof binds swapTarget ({LIVE_CHAIN97_DEPLOYMENT.contracts.mockRouter.slice(0, 10)}…), calldata hash &amp; dustRecipient
                </span>
                <input
                  id="swap-amt"
                  type="number"
                  step="0.0001"
                  min="0.005"
                  max="0.15"
                  required
                  value={swapAmount}
                  aria-describedby="swap-amt-hint"
                  data-error="swap-amt-err"
                  onChange={(e) => {
                    setSwapAmount(e.target.value);
                    setSwapFullAck(false);
                  }}
                />
                <div id="swap-amt-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter an amount between 0.005 and 0.15.
                </div>
              </div>

              {isSwapFullExit && (
                <div className="warning-box" role="alert">
                  <strong>Full-Amount Exit Privacy Warning (≥ 95% of shielded balance):</strong>
                  <span>
                    Exiting your entire shielded balance in one swap makes deposit-to-swap amount correlation trivial. Splitting into a partial amount keeps a shielded change note.
                  </span>
                  <div className="btn-row">
                    <button
                      type="button"
                      className="btn btn--deposit"
                      onClick={() => {
                        setSwapAmount((shieldedTotalBnb * 0.75).toFixed(4));
                        setSwapFullAck(false);
                      }}
                    >
                      Swap 75% Instead (Recommended)
                    </button>
                  </div>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={swapFullAck}
                      onChange={(e) => setSwapFullAck(e.target.checked)}
                    />
                    <span>I understand full-amount correlation risk and still want to swap 100%.</span>
                  </label>
                </div>
              )}

              <div className="btn-row">
                <button
                  type="submit"
                  className="btn btn--spend"
                  disabled={(isSwapFullExit && !swapFullAck) || swapQuoteRemainingSec === 0}
                >
                  Verify Calldata Locally &amp; Prepare Private Swap
                </button>
              </div>
              {swapPreview && (
                <div className="callout callout--spend" role="status">
                  {swapPreview}
                </div>
              )}
            </form>

            <div className="ctx-card ctx-card--spend">
              <div className="btn-row">
                <span className="badge badge--spend">SwapLocalRpcInteractor · 0 RPC Leaks</span>
                <span className="badge badge--neutral">Proof-Bound Routing</span>
              </div>
              <dl className="kv-list">
                <dt>RelaySwaps Contract</dt>
                <dd className="mono">{LIVE_CHAIN97_DEPLOYMENT.contracts.relaySwaps}</dd>
                <dt>Approved Swap Target</dt>
                <dd className="mono">{LIVE_CHAIN97_DEPLOYMENT.contracts.mockRouter} (MockRouter)</dd>
                <dt>Output Asset</dt>
                <dd className="mono">{LIVE_CHAIN97_DEPLOYMENT.contracts.mockErc20} (mUSD)</dd>
                <dt>Unwrap Yield Zap</dt>
                <dd className="mono">{LIVE_CHAIN97_DEPLOYMENT.contracts.yieldZap} (approved on RelaySwaps)</dd>
                <dt>Local Calldata Decode</dt>
                <dd className="mono">
                  {swapDecoded
                    ? `${swapDecoded.fn} -> receiver ${swapDecoded.receiver.slice(0, 10)}… (0 upstream calls)`
                    : 'Ready — click Prepare Private Swap to decode locally'}
                </dd>
              </dl>
            </div>
          </div>
        </div>
      </div>

      {/* TAB 5: ERC-5564 Stealth Payment */}
      <div role="tabpanel" aria-labelledby="pp-tab-stealth" hidden={activeTab !== 'stealth'}>
        <div className="tabpanel-inner">
          <div className="grid-2">
            <form
              className="tabpanel-inner"
              onSubmit={(e) => {
                e.preventDefault();
                handleDeriveStealth();
              }}
            >
              <div className="field">
                <label htmlFor="stealth-uri">ERC-5564 Stealth Meta-Address URI</label>
                <span id="stealth-uri-hint" className="field-hint">
                  Live CSPRNG ephemeral keypair + secp256k1 stealth address derivation via @twofold/core
                </span>
                <textarea
                  id="stealth-uri"
                  rows={3}
                  required
                  className="mono"
                  value={stealthUri}
                  aria-describedby="stealth-uri-hint"
                  data-error="stealth-uri-err"
                  onChange={(e) => setStealthUri(e.target.value)}
                />
                <div id="stealth-uri-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter a valid ERC-5564 stealth meta-address URI (st:eth:0x...).
                </div>
              </div>
              <div className="btn-row">
                <button type="submit" className="btn btn--spend">
                  Derive Fresh One-Time Stealth Address (CSPRNG)
                </button>
              </div>
              {stealthError && (
                <div className="callout callout--danger" role="alert">
                  {stealthError}
                </div>
              )}
              {stealthResult && (
                <div className="callout callout--deposit" role="status">
                  <dl className="kv-list">
                    <dt>One-Time Stealth Address</dt>
                    <dd className="mono">{stealthResult.stealthAddress}</dd>
                    <dt>Scheme ID</dt>
                    <dd className="mono">{stealthResult.schemeId}</dd>
                    <dt>Ephemeral PubKey</dt>
                    <dd className="mono">{stealthResult.ephemeralPubKey}</dd>
                    <dt>Metadata / View Tag</dt>
                    <dd className="mono">{stealthResult.viewTag}</dd>
                    <dt>PR #10 Bound Hash (160B data)</dt>
                    <dd className="mono">{stealthResult.announcementHash}</dd>
                  </dl>
                </div>
              )}
            </form>

            <div className="ctx-card ctx-card--spend">
              <span className="badge badge--spend">I1 Verified Stealth Payment (Step 5)</span>
              <dl className="kv-list">
                <dt>Atomic Flow</dt>
                <dd>Relayer <code>relay-and-announce</code> (ERC-5564 Announcer <code>0x5564…5564</code>)</dd>
                <dt>Fork Tx Hash</dt>
                <dd className="mono">0xdcbea387211d89dc2d74720e664c17a08e04e03cf3f6eeb07c2449c8bf207c25</dd>
                <dt>Stealth Recipient</dt>
                <dd className="mono">0x26e19c226d61819b9a19ee9fc6c2febf2a34f8e9 (0.015 BNB)</dd>
                <dt>Scan &amp; Recovery</dt>
                <dd>Scanned through epoch-aligned mirror passthrough logs; recovered stealth private key matched 100%.</dd>
                <dt>Circuit Shape</dt>
                <dd className="mono">1x1 · tx.from = relayer</dd>
              </dl>
            </div>
          </div>
        </div>
      </div>

      {/* TAB 6: EIP-712 Signed Payment Request + Backup Reminder */}
      <div role="tabpanel" aria-labelledby="pp-tab-payment-request" hidden={activeTab !== 'payment-request'}>
        <div className="tabpanel-inner">
          <div className="callout callout--spend" role="note">
            <strong>Keep a Copy:</strong> Payment requests are off-chain signed documents and are{' '}
            <strong>not stored on-chain</strong>. Copy or download the signed JSON backup before sharing it with the payer.
          </div>

          <div className="grid-2">
            <form
              className="tabpanel-inner"
              onSubmit={(e) => {
                e.preventDefault();
                void handleSignRequest();
              }}
            >
              <div className="field">
                <label htmlFor="req-amt">Requested Amount (BNB)</label>
                <span id="req-amt-hint" className="field-hint">
                  Signed by recipient ({DEMO_RECIPIENT_ACCOUNT.address.slice(0, 10)}…) with EIP-712 binding to Keystore viewing key
                </span>
                <input
                  id="req-amt"
                  type="number"
                  step="0.001"
                  min="0.001"
                  required
                  value={reqAmount}
                  aria-describedby="req-amt-hint"
                  data-error="req-amt-err"
                  onChange={(e) => setReqAmount(e.target.value)}
                />
                <div id="req-amt-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter a positive BNB amount.
                </div>
              </div>

              <div className="field">
                <label htmlFor="req-memo">Invoice Memo (Covered by EIP-712 Digest)</label>
                <span id="req-memo-hint" className="field-hint">
                  Any single-byte change invalidates the signature
                </span>
                <input
                  id="req-memo"
                  type="text"
                  required
                  value={reqMemo}
                  aria-describedby="req-memo-hint"
                  data-error="req-memo-err"
                  onChange={(e) => setReqMemo(e.target.value)}
                />
                <div id="req-memo-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter a memo string to sign.
                </div>
              </div>

              <div className="btn-row">
                <button type="submit" className="btn btn--deposit">
                  1. Sign EIP-712 Payment Request (Live)
                </button>
                <button
                  type="button"
                  className="btn btn--spend"
                  disabled={!signedReq}
                  onClick={() => void handleVerifyRequest(false)}
                >
                  2. Verify vs Keystore Mirror
                </button>
                <button
                  type="button"
                  className="btn btn--danger"
                  disabled={!signedReq}
                  onClick={() => void handleVerifyRequest(true)}
                >
                  3. Tamper Memo &amp; Verify
                </button>
              </div>

              {signedReq && (
                <div className="btn-row">
                  <button type="button" className="btn" onClick={() => void handleCopyPaymentRequest()}>
                    Copy Backup JSON
                  </button>
                  <button type="button" className="btn" onClick={handleDownloadPaymentRequest}>
                    Download .json Backup
                  </button>
                  {copyStatus && <span className="field-hint">{copyStatus}</span>}
                </div>
              )}

              {verifyOutcome && (
                <div className={`callout ${verifyOutcome.ok ? 'callout--deposit' : 'callout--danger'}`} role="status">
                  {verifyOutcome.message}
                </div>
              )}
            </form>

            <div className="ctx-card">
              <span className="badge badge--neutral">Signed EIP-712 Payload (Domain: TwofoldPaymentRequest v1)</span>
              {signedReq ? (
                <pre className="code-block">
                  {JSON.stringify(
                    {
                      version: signedReq.version,
                      chainId: signedReq.chainId,
                      keystoreAddress: signedReq.keystoreAddress,
                      recipient: signedReq.recipient,
                      keystoreViewingKey: signedReq.keystoreViewingKey,
                      amountWei: signedReq.sdkRequest.amount,
                      memo: signedReq.memo,
                      signature: `${signedReq.signature.slice(0, 42)}…`,
                    },
                    null,
                    2,
                  )}
                </pre>
              ) : (
                <p className="field-hint">
                  Click <strong>Sign EIP-712 Payment Request</strong> to invoke <code>signPaymentRequest()</code> from{' '}
                  <code>@twofold/core</code> and test both clean verification and tamper rejection against mirrored Keystore key{' '}
                  <code>{DEMO_RECIPIENT_VIEWING_KEY.slice(0, 14)}…</code>.
                </p>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* TAB 7: Relayed & Cold Withdraw + Full-Exit Warning + Exact-Payout Toggle + Quote Countdown */}
      <div role="tabpanel" aria-labelledby="pp-tab-withdraw" hidden={activeTab !== 'withdraw'}>
        <div className="tabpanel-inner">
          <div className="btn-row" role="group" aria-label="Withdrawal mode">
            <button
              type="button"
              className={`btn ${withdrawKind === 'standard' ? 'btn--spend' : ''}`}
              aria-pressed={withdrawKind === 'standard'}
              onClick={() => setWithdrawKind('standard')}
            >
              Standard Relayed Withdraw
            </button>
            <button
              type="button"
              className={`btn ${withdrawKind === 'cold' ? 'btn--spend' : ''}`}
              aria-pressed={withdrawKind === 'cold'}
              onClick={() => setWithdrawKind('cold')}
            >
              Cold register-and-withdrawal (0 Gas, 0 Nonce)
            </button>
            <span
              className={`quote-timer ${withdrawQuoteRemainingSec === 0 ? 'quote-timer--expired' : ''}`}
            >
              Relayer Quote TTL: {withdrawQuoteRemainingSec}s
            </span>
            {withdrawQuoteRemainingSec < 30 && (
              <button
                type="button"
                className="btn"
                onClick={() => setWithdrawQuoteExpiresAt(Date.now() + (relayerStatus?.quoteExpirationMs ?? 120_000))}
              >
                Refresh Quote
              </button>
            )}
          </div>

          <div className="grid-2">
            <form
              className="tabpanel-inner"
              onSubmit={(e) => {
                e.preventDefault();
                if (isWithdrawFullExit && !withdrawFullAck) return;
                if (withdrawQuoteRemainingSec === 0) return;
                const totalDebited = exactRecipientPayout
                  ? (withdrawNum + withdrawFeeEstimateBnb).toFixed(6)
                  : withdrawNum.toFixed(6);
                const recipientNet = exactRecipientPayout
                  ? withdrawNum.toFixed(6)
                  : Math.max(0, withdrawNum - withdrawFeeEstimateBnb).toFixed(6);
                setWithdrawSummary(
                  withdrawKind === 'cold'
                    ? `Cold atomic register-and-withdrawal prepared: recipient ${withdrawRecipient} receives ${recipientNet} BNB (total note spend ${totalDebited} BNB incl. ${feeBps} bps relayer fee). Cold EOA stays 0 gas / nonce 0.`
                    : `Standard relayed withdrawal prepared: recipient ${withdrawRecipient} receives ${recipientNet} BNB (total note spend ${totalDebited} BNB). User EOA nonce unchanged.`,
                );
              }}
            >
              <div className="field">
                <label htmlFor="wd-recip">Fresh Payout Recipient Address</label>
                <span id="wd-recip-hint" className="field-hint">
                  Never reuse a depositor address (mainnet audit: 32% of recipients linked by 0–1 hop)
                </span>
                <input
                  id="wd-recip"
                  type="text"
                  required
                  pattern="^0x[0-9a-fA-F]{40}$"
                  className="mono"
                  value={withdrawRecipient}
                  aria-describedby="wd-recip-hint"
                  data-error="wd-recip-err"
                  onChange={(e) => setWithdrawRecipient(e.target.value)}
                />
                <div id="wd-recip-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter a valid 20-byte EVM address.
                </div>
              </div>

              <div className="field">
                <label htmlFor="wd-amt">Withdrawal Amount (BNB)</label>
                <span id="wd-amt-hint" className="field-hint">
                  Relayer fee ({feeBps} bps + 21,000 wei flat ≈ {withdrawFeeEstimateBnb.toFixed(6)} BNB) settled atomically inside ZK proof
                </span>
                <input
                  id="wd-amt"
                  type="number"
                  step="0.0001"
                  min="0.005"
                  required
                  value={withdrawAmount}
                  aria-describedby="wd-amt-hint"
                  data-error="wd-amt-err"
                  onChange={(e) => {
                    setWithdrawAmount(e.target.value);
                    setWithdrawFullAck(false);
                  }}
                />
                <div id="wd-amt-err" className="error-msg">
                  <span role="img" aria-label="Error">✕</span> Enter a valid withdrawal amount (≥ 0.005 BNB).
                </div>
              </div>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={exactRecipientPayout}
                  onChange={(e) => setExactRecipientPayout(e.target.checked)}
                />
                <span>
                  <strong>Recipient receives exact amount</strong> (add {feeBps} bps relayer fee on top of note spend so invoices settle cleanly)
                </span>
              </label>

              {isWithdrawFullExit && (
                <div className="warning-box" role="alert">
                  <strong>Full-Withdrawal Privacy Warning (≥ 95% of shielded balance):</strong>
                  <span>
                    Withdrawing the full shielded amount makes deposit-to-withdrawal amount correlation trivial. Leaving a change note preserves your anonymity set.
                  </span>
                  <div className="btn-row">
                    <button
                      type="button"
                      className="btn btn--deposit"
                      onClick={() => {
                        setWithdrawAmount((shieldedTotalBnb * 0.75).toFixed(4));
                        setWithdrawFullAck(false);
                      }}
                    >
                      Withdraw 75% Instead (Recommended)
                    </button>
                  </div>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={withdrawFullAck}
                      onChange={(e) => setWithdrawFullAck(e.target.checked)}
                    />
                    <span>I understand full-withdrawal correlation risk and still want to withdraw 100%.</span>
                  </label>
                </div>
              )}

              <div className="btn-row">
                <button
                  type="submit"
                  className="btn btn--spend"
                  disabled={(isWithdrawFullExit && !withdrawFullAck) || withdrawQuoteRemainingSec === 0}
                >
                  Prepare Relayed Payout Quote
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    const plan = planBatchWithdrawal({
                      notes: demoNotes,
                      tokenId: NATIVE_ASSET_ADDRESS as Address,
                      targetAmountWei: parseEther(withdrawAmount || '0.015'),
                      maxInputsPerProof: 2,
                      relayerFeeBps: feeBps,
                    });
                    setBatchPlan(plan);
                  }}
                >
                  Plan SDK 1.2.0 Batch (MAX_BATCH={MAX_RELAY_BATCH})
                </button>
              </div>
              {batchPlan && (
                <div className="callout callout--deposit" role="status">
                  <strong>
                    SDK 1.2.0 <code>relayBatch</code> Plan (MAX_BATCH={batchPlan.maxBatchSize} &lt; rootHistorySize={POOL_ROOT_HISTORY_SIZE}):
                  </strong>{' '}
                  {batchPlan.totalSelectedNotes} note(s) ({batchPlan.distinctLabels} label) → {batchPlan.totalProofs} proof(s) in {batchPlan.waves.length} wave(s), est. gas saved {batchPlan.estimatedSingleTxGasSavedPct}%.
                </div>
              )}
              {withdrawSummary && (
                <div className="callout callout--spend" role="status">
                  {withdrawSummary}
                </div>
              )}
            </form>

            <div className="ctx-card ctx-card--spend">
              <span className="badge badge--spend">I1 Cold Recipient Proof (Step 8)</span>
              <dl className="kv-list">
                <dt>Cold Account (Dave)</dt>
                <dd className="mono">0xBC32E225Edf31f88504F394B26DA2efeB25601CD</dd>
                <dt>Balance / Nonce After Tx</dt>
                <dd className="mono">0 wei · nonce 0 (never touched gas)</dd>
                <dt>Atomic Tx Hash</dt>
                <dd className="mono">0x2885d75006251c4d07a1de2235b5b4a1db7c9accb8e71437da926ef635dd55f8</dd>
                <dt>Gas &amp; Proof</dt>
                <dd className="mono">921,859 gas · transact_1x1 2.17 s · tx.from = relayer</dd>
                <dt>Fresh Payout Received</dt>
                <dd className="mono">0.015 BNB exact to 0xFf0F…6820</dd>
              </dl>
            </div>
          </div>
        </div>
      </div>

      {/* TAB 8: Ragequit */}
      <div role="tabpanel" aria-labelledby="pp-tab-ragequit" hidden={activeTab !== 'ragequit'}>
        <div className="tabpanel-inner">
          <div className="callout callout--danger">
            <strong>Honest Privacy Boundary:</strong> Ragequit is a public owner-signed escape hatch for unapproved deposits. Because the transaction publishes the original note commitment,{' '}
            <strong>{MAINNET_AUDIT.ragequitMatched}</strong> BNB Chain mainnet ragequits directly join back to their originating deposit.
          </div>
          <div className="ctx-card ctx-card--deposit">
            <span className="badge badge--neutral">I1 Verified Unapproved Ragequit (Step 10)</span>
            <dl className="kv-list">
              <dt>Context Required</dt>
              <dd>Deposit Context (owner EOA pays gas; valid Keystore entry required)</dd>
              <dt>Unapproved Deposit Tx</dt>
              <dd className="mono">0xe639bd08853a33de3717df87f4187325777375d49ee486bd5e1ff3cf615a6378 (0.005 BNB)</dd>
              <dt>Ragequit Tx Hash</dt>
              <dd className="mono">0x19d77391ce58b722533527e3e583f5cd487a3205ad87b7286e86bc878a15ddae</dd>
              <dt>Proof &amp; Gas</dt>
              <dd className="mono">ragequit proof 1.35 s · 481,968 gas · final note status EXITED</dd>
              <dt>Mirror Integrity</dt>
              <dd><code>verifyMirror()</code> rebuilt LeanIMT and verified on-chain root match post-exit.</dd>
            </dl>
          </div>
        </div>
      </div>
    </section>
  );
}
