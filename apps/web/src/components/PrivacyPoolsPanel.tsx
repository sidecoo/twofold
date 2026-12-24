import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Address, Hex } from 'viem';
import {
  BSC_MAINNET_PPUSDT_YIELD,
  DEFAULT_STEALTH_META_URI,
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
  evaluateSpendPrivacyAdvisory,
  formatEther,
  formatShape,
  parseEther,
  parseStealthMetaUri,
  planBatchWithdrawal,
  selectNotesForSpend,
  verifyDemoPaymentRequest,
  type BatchWithdrawalPlan,
  type ContextRole,
  type DecodedMockSwapCalldata,
  type Note,
  type PaymentReceiptV1,
  type SignedPaymentRequest,
  type SpendShapeRecord,
  type VerifiedPaymentRequest,
} from '../lib/core-bridge.ts';
import {
  claimTestnetFaucet,
  connectMetaMaskBrowserSession,
  fetchLiveAspLeaves,
  fetchLiveAspStatus,
  fetchLiveRelayerStatus,
  initEphemeralBrowserSession,
  readChain97PublicBalances,
  type BrowserWalletSession,
  type LiveAspStatus,
  type LiveRelayerStatus,
} from '../lib/live-wallet.ts';
import type { ProvingProgressEvent } from '../lib/worker-prover.ts';
import {
  FORK_E2E_SUMMARY,
  LIVE_CHAIN97_DEPLOYMENT,
  MAINNET_ANONYMITY_SNAPSHOT,
  MAINNET_AUDIT,
  MAINNET_LIVE_PROOF,
  MAINNET_YIELD_STEALTH_PROOF,
  PR10_LIVE_PROOF,
} from '../data/captures.ts';
import type { OperatingMode } from './HeaderBar.tsx';

type FlowTabId = 'deposit' | 'send' | 'swap' | 'withdraw';
type SendSubMode = 'transfer' | 'stealth' | 'invoice';

const WALLET_FLOWS: ReadonlyArray<{ id: FlowTabId; label: string; tone: 'emerald' | 'amber' }> = [
  { id: 'deposit', label: '1. Deposit & Shield', tone: 'emerald' },
  { id: 'send', label: '2. Private Send & Stealth', tone: 'amber' },
  { id: 'swap', label: '3. Swap & Yield', tone: 'amber' },
  { id: 'withdraw', label: '4. Withdraw & Privacy Guard', tone: 'amber' },
];

interface PrivacyPoolsPanelProps {
  mode: OperatingMode;
  activeRole: ContextRole;
  onSwitchContext: (next: 'deposit' | 'spend') => void;
  onExportReceipt: (receipt: PaymentReceiptV1) => void;
  onOpenVerify?: () => void;
  onOpenMainnetWatch?: () => void;
}

const RECORDED_I1_ASP_LEAF_HEX =
  '0x1f529bedcc8fac70742c2679ed70778674f57a7d4a7ef70b7a21c776a85ee174';
const RECORDED_I1_ASP_LEAF_DEC =
  '13933418529376280620099527631426241628042429385084338146723850133792074670457';
const RECORDED_I1_ASP_ROOT_HEX =
  '0x1ece091117b7a38a374497b9aa4d1e38ac89cde35484f8a4631691cfa8d6a179';

function formatFieldHex(raw: string | null | undefined): string {
  if (!raw) return RECORDED_I1_ASP_ROOT_HEX;
  const trimmed = raw.trim();
  if (/^0x[0-9a-fA-F]+$/.test(trimmed)) return trimmed.toLowerCase();
  try {
    return `0x${BigInt(trimmed).toString(16).padStart(64, '0')}`;
  } catch {
    return trimmed;
  }
}

function normalizeFieldDecimal(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return BigInt(trimmed).toString(10);
  } catch {
    return null;
  }
}

function formatBatchCadence(aspStatus: LiveAspStatus | null): string {
  if (aspStatus?.batchIntervalSeconds && aspStatus.batchIntervalSeconds < 3600) {
    const mins = Math.max(1, Math.round(aspStatus.batchIntervalSeconds / 60));
    return `${mins}-min testnet batch`;
  }
  return 'Hourly UTC batch';
}

function formatCountdown(targetIso: string | null, nowMs: number, intervalSec?: number | null): string {
  if (!targetIso) {
    if (intervalSec && intervalSec < 3600) {
      return `${Math.max(1, Math.round(intervalSec / 60))}-min testnet batch`;
    }
    return 'Hourly UTC (00–23h)';
  }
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
  onOpenVerify,
  onOpenMainnetWatch,
}: PrivacyPoolsPanelProps) {
  const [activeTab, setActiveTab] = useState<FlowTabId>('deposit');
  const [sendSubMode, setSendSubMode] = useState<SendSubMode>('transfer');
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Live Chain-97 browser wallet session (instant ephemeral wallet default, optional MetaMask)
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

  // Groth16 Web Worker proving progress bar
  const [proving, setProving] = useState<ProvingProgressEvent>({
    phase: 'idle',
    message: 'Ready — 6 Groth16 circuits SHA-256 pinned in same-origin Web Worker',
    elapsedMs: 0,
    progressFraction: 0,
  });

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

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
    let cancelled = false;
    if (!sessionRef.current) {
      const s = initEphemeralBrowserSession({ onProgress: setProving });
      sessionRef.current = s;
      setWalletKind('ephemeral');
      setWalletAddress(s.address);
    }
    const addr = sessionRef.current.address;
    void Promise.all([
      fetchLiveAspStatus().then((res) => {
        if (!cancelled) setAspStatus(res);
      }),
      fetchLiveRelayerStatus().then((res) => {
        if (!cancelled) setRelayerStatus(res);
      }),
      readChain97PublicBalances(addr)
        .then((res) => {
          if (!cancelled) setPublicBalances(res);
        })
        .catch(() => {}),
    ]);
    return () => {
      cancelled = true;
    };
  }, [mode]);

  const handleConnectMetaMask = async () => {
    setWalletNotice(null);
    try {
      sessionRef.current?.wipe();
      const s = await connectMetaMaskBrowserSession({ onProgress: setProving });
      sessionRef.current = s;
      setWalletKind('metamask');
      setWalletAddress(s.address);
      setLiveNotes([]);
      setLiveShapeRecords([]);
      const bals = await readChain97PublicBalances(s.address).catch(() => ({ tBnb: '0.0000', mUsd: '0.0000' }));
      setPublicBalances(bals);
      setWalletNotice(
        `Connected EIP-1193 wallet ${s.address} on BSC Testnet (Chain 97). Public deposits broadcast via your wallet; private spends, swaps & withdrawals submit through Twofold Relayer.`,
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
    setLiveNotes([]);
    setLiveShapeRecords([]);
    setPublicBalances({ tBnb: '0.0000', mUsd: '0.0000' });
    setWalletNotice(`Generated fresh in-browser ephemeral Chain-97 wallet ${s.address} (memory-only, wiped on Clear Session or tab close).`);
  };

  const handleClearSession = () => {
    sessionRef.current?.wipe();
    sessionRef.current = null;
    setWalletAddress(null);
    setLiveNotes([]);
    setLiveShapeRecords([]);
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

  // Active shielded notes: strictly separated between live Chain-97 session (0 notes until user deposits)
  // and Recorded Fork Evidence mode (3 recorded I1 notes = 0.1500 tBNB).
  const recordedForkNotes = useMemo(() => createDemoActiveNotes(), []);
  const [liveNotes, setLiveNotes] = useState<Note[]>([]);
  const activeNotes = mode === 'fork-evidence' ? recordedForkNotes : mode === 'bsc-testnet-live' ? liveNotes : [];
  const shieldedTotalWei = useMemo(
    () => activeNotes.reduce((acc, n) => acc + BigInt(n.value), 0n),
    [activeNotes],
  );
  const shieldedTotalBnb = Number(formatEther(shieldedTotalWei));

  // Flow 1: Deposit & Shield + ASP Check
  const [depositMode, setDepositMode] = useState<'native' | 'yield'>('native');
  const [depositAmount, setDepositAmount] = useState('0.05');
  const [depositLog, setDepositLog] = useState<string | null>(null);
  const labelUserEditedRef = useRef(false);
  const [labelInput, setLabelInput] = useState(RECORDED_I1_ASP_LEAF_HEX);
  const [aspCheckBusy, setAspCheckBusy] = useState(false);
  const [approvalResult, setApprovalResult] = useState<{
    checked: boolean;
    approved: boolean;
    leaf: string;
    onchainRoot: string;
    setSize: number;
  }>({
    checked: false,
    approved: false,
    leaf: 'Paste a Chain-97 deposit label or click Check Local LeanIMT Membership',
    onchainRoot: RECORDED_I1_ASP_ROOT_HEX,
    setSize: 0,
  });

  useEffect(() => {
    if (mode === 'bsc-testnet-live' && aspStatus?.online && aspStatus.leaves.length > 0) {
      const firstHex = formatFieldHex(aspStatus.leaves[0]);
      if (!labelUserEditedRef.current) {
        setLabelInput(firstHex);
      }
      const targetDec = normalizeFieldDecimal(labelUserEditedRef.current ? labelInput : firstHex);
      const leafSet = new Set(
        aspStatus.leaves.map((l) => normalizeFieldDecimal(l)).filter((v): v is string => v !== null),
      );
      const matched = targetDec !== null && leafSet.has(targetDec);
      setApprovalResult({
        checked: true,
        approved: matched,
        leaf: matched && targetDec ? targetDec : `Not present in live Chain-97 LeanIMT leaf set (${leafSet.size} approved leaves)`,
        onchainRoot: formatFieldHex(aspStatus.root),
        setSize: leafSet.size,
      });
    } else if (mode === 'fork-evidence') {
      if (!labelUserEditedRef.current) {
        setLabelInput(RECORDED_I1_ASP_LEAF_HEX);
      }
      const targetDec = normalizeFieldDecimal(labelUserEditedRef.current ? labelInput : RECORDED_I1_ASP_LEAF_HEX);
      const matched = targetDec === RECORDED_I1_ASP_LEAF_DEC;
      setApprovalResult({
        checked: true,
        approved: matched,
        leaf: matched ? RECORDED_I1_ASP_LEAF_DEC : 'Not present in recorded I1 LeanIMT leaf set',
        onchainRoot: RECORDED_I1_ASP_ROOT_HEX,
        setSize: 1,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, aspStatus]);

  const yieldCalc = useMemo(() => {
    try {
      const n = Number(depositAmount);
      if (!Number.isFinite(n) || n <= 0 || n > 1000) return null;
      return computeLocalYieldQuote(depositAmount, 10n);
    } catch {
      return null;
    }
  }, [depositAmount]);

  // Flow 2: Private Send & Stealth (Transfer + Stealth PR #10 + EIP-712 Invoice)
  const [transferAmount, setTransferAmount] = useState('0.04');
  const [transferRecipient, setTransferRecipient] = useState<string>(DEMO_RECIPIENT_ACCOUNT.address);
  const [liveShapeRecords, setLiveShapeRecords] = useState<SpendShapeRecord[]>([]);
  const [forkShapeRecords, setForkShapeRecords] = useState<SpendShapeRecord[]>([...FORK_E2E_SUMMARY.initialShapes]);
  const shapeRecords = mode === 'fork-evidence' ? forkShapeRecords : liveShapeRecords;
  const appendShapeRecord = (rec: SpendShapeRecord) => {
    if (mode === 'fork-evidence') {
      setForkShapeRecords((prev) => [...prev, rec]);
    } else {
      setLiveShapeRecords((prev) => [...prev, rec]);
    }
  };
  const [transferPreview, setTransferPreview] = useState<string | null>(null);
  const [exportedReceiptReady, setExportedReceiptReady] = useState(false);

  const shapeHistogram = useMemo(() => {
    const tracker = new ShapeTracker(shapeRecords);
    return tracker.histogram();
  }, [shapeRecords]);

  const [stealthUri, setStealthUri] = useState(DEFAULT_STEALTH_META_URI);
  const [stealthResult, setStealthResult] = useState<{
    stealthAddress: string;
    ephemeralPubKey: string;
    viewTag: string;
    schemeId: string;
    announcementHash: string;
  } | null>(null);
  const [stealthError, setStealthError] = useState<string | null>(null);

  const [reqAmount, setReqAmount] = useState('0.01');
  const [reqMemo, setReqMemo] = useState('Milestone 2 design invoice #402');
  const [signedReq, setSignedReq] = useState<SignedPaymentRequest | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [verifyOutcome, setVerifyOutcome] = useState<{
    ok: boolean;
    message: string;
    verified?: VerifiedPaymentRequest;
  } | null>(null);

  // Flow 3: Swap & Yield (RelaySwaps + ppUSDT Aave v3 preview)
  const [swapInputKind, setSwapInputKind] = useState<'native' | 'yield-unwrap'>('native');
  const [swapAmount, setSwapAmount] = useState('0.025');
  const [swapRecipient, setSwapRecipient] = useState('0xFf0F77B92F662e071b7Da4d8e13aA412e94e6820');
  const [swapFullAck, setSwapFullAck] = useState(false);
  const [swapQuoteExpiresAt, setSwapQuoteExpiresAt] = useState<number>(() => Date.now() + 120_000);
  const [swapDecoded, setSwapDecoded] = useState<DecodedMockSwapCalldata | null>(null);
  const [swapPreview, setSwapPreview] = useState<string | null>(null);
  const [ppUsdtPreviewAmt, setPpUsdtPreviewAmt] = useState('10.5');

  const ppUsdtCalc = useMemo(() => {
    try {
      const n = Number(ppUsdtPreviewAmt);
      if (!Number.isFinite(n) || n <= 0 || n > 100_000) return null;
      return computeLocalYieldQuote(ppUsdtPreviewAmt, 0n);
    } catch {
      return null;
    }
  }, [ppUsdtPreviewAmt]);

  const swapNum = Number(swapAmount);
  const isSwapFullExit = Number.isFinite(swapNum) && shieldedTotalBnb > 0 && swapNum / shieldedTotalBnb >= 0.95;
  const swapQuoteRemainingSec = Math.max(0, Math.floor((swapQuoteExpiresAt - nowMs) / 1000));

  // Flow 4: Withdraw & 3-Habit Privacy Guard + Live k_eff Monitor
  const [withdrawKind, setWithdrawKind] = useState<'standard' | 'cold'>('cold');
  const [withdrawAmount, setWithdrawAmount] = useState('0.015');
  const [withdrawRecipient, setWithdrawRecipient] = useState('0xFf0F77B92F662e071b7Da4d8e13aA412e94e6820');
  const [exactRecipientPayout, setExactRecipientPayout] = useState(true);
  const [withdrawFullAck, setWithdrawFullAck] = useState(false);
  const [withdrawQuoteExpiresAt, setWithdrawQuoteExpiresAt] = useState<number>(() => Date.now() + 120_000);
  const [withdrawSummary, setWithdrawSummary] = useState<string | null>(null);
  const [batchPlan, setBatchPlan] = useState<BatchWithdrawalPlan | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [holdMinutes, setHoldMinutes] = useState<number>(60);
  const [guardPoolSymbol, setGuardPoolSymbol] = useState<'BNB' | 'ppUSDT'>('BNB');

  const withdrawNum = Number(withdrawAmount);
  const withdrawFraction =
    Number.isFinite(withdrawNum) && shieldedTotalBnb > 0
      ? Math.min(1, Math.max(0.05, withdrawNum / shieldedTotalBnb))
      : 0.1;
  const isWithdrawFullExit =
    Number.isFinite(withdrawNum) && shieldedTotalBnb > 0 && withdrawNum / shieldedTotalBnb >= 0.95;
  const withdrawQuoteRemainingSec = Math.max(0, Math.floor((withdrawQuoteExpiresAt - nowMs) / 1000));

  const feeBps = relayerStatus?.feeBps ?? 10;
  const withdrawFeeEstimateBnb =
    Number.isFinite(withdrawNum) && withdrawNum > 0 ? (withdrawNum * feeBps) / 10_000 + 0.000021 : 0;

  const selectedMainnetPool = useMemo(
    () =>
      MAINNET_ANONYMITY_SNAPSHOT.byAsset.find((a) => a.symbol === guardPoolSymbol) ??
      MAINNET_ANONYMITY_SNAPSHOT.byAsset[0]!,
    [guardPoolSymbol],
  );

  const privacyGuardAdvisory = useMemo(
    () =>
      evaluateSpendPrivacyAdvisory({
        poolKEffective: selectedMainnetPool.kEffective,
        holdDurationSec: holdMinutes * 60,
        withdrawFraction,
        isStandardDenomination: !isWithdrawFullExit,
      }),
    [selectedMainnetPool.kEffective, holdMinutes, withdrawFraction, isWithdrawFullExit],
  );

  const handleTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const idx = WALLET_FLOWS.findIndex((t) => t.id === activeTab);
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setActiveTab(WALLET_FLOWS[(idx + 1) % WALLET_FLOWS.length]!.id);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setActiveTab(WALLET_FLOWS[(idx - 1 + WALLET_FLOWS.length) % WALLET_FLOWS.length]!.id);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveTab(WALLET_FLOWS[0]!.id);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveTab(WALLET_FLOWS[WALLET_FLOWS.length - 1]!.id);
    }
  };

  const handleSimulateTransfer = () => {
    if (activeNotes.length === 0) {
      setTransferPreview(
        'No active shielded notes in this wallet (0.0000 tBNB). Deposit & shield tBNB on Chain 97 first, or switch to Recorded Evidence mode to simulate with the 3 recorded I1 notes (0.1500 tBNB).',
      );
      return;
    }
    try {
      const targetWei = parseEther(transferAmount);
      const selected = selectNotesForSpend(activeNotes, NATIVE_ASSET_ADDRESS, targetWei);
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
      appendShapeRecord(nextRec);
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
      appendShapeRecord({
        at: new Date().toISOString(),
        kind: 'swap',
        inputs: 1,
        outputs: 1,
        shape: '1x1',
        distinctLabels: 1,
      });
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
            Shield BNB or yield shares, send privately with ERC-5564 stealth &amp; PR #10 protection, swap via RelaySwaps, and withdraw with 0xbow&apos;s 3-Habit Privacy Guard — all with 0 targeted RPC leaks.
          </p>
        </div>
        {mode === 'bsc-testnet-live' && (
          <div className="ribbon-group">
            <button type="button" className="btn btn--danger" onClick={handleClearSession}>
              Clear Session &amp; Wipe Keys
            </button>
          </div>
        )}
      </div>

      {/* Wallet Balance & Live Network Strip */}
      <div className="wallet-strip" aria-label="Wallet balance and ASP batch status">
        <div className="wallet-strip-cell">
          <span className="wallet-strip-label">
            Public Wallet ({mode === 'bsc-testnet-live' ? (walletKind === 'metamask' ? 'MetaMask' : 'Ephemeral') : mode === 'mainnet-readonly' ? 'Mainnet Read-Only' : 'Offline Snapshot'})
          </span>
          <span className="wallet-strip-val mono">
            {mode === 'bsc-testnet-live' ? `${publicBalances.tBnb} tBNB` : mode === 'mainnet-readonly' ? '0.0000 BNB' : '0.1500 tBNB'}
          </span>
          <span className="field-hint mono">
            {mode === 'bsc-testnet-live'
              ? walletAddress
                ? `${walletAddress.slice(0, 10)}…${walletAddress.slice(-6)} · ${publicBalances.mUsd} mUSD`
                : 'Session wiped'
              : mode === 'mainnet-readonly'
                ? '0xbow Pool 0x0Eb4…97ed'
                : 'Recorded I1 Fork Snapshot'}
          </span>
        </div>

        <div className="wallet-strip-cell">
          <span className="wallet-strip-label">
            {mode === 'fork-evidence'
              ? 'Shielded Pool Balance (Recorded I1)'
              : 'Shielded Pool Balance (Private)'}
          </span>
          <span className="wallet-strip-val mono">
            {shieldedTotalBnb.toFixed(4)} {mode === 'mainnet-readonly' ? 'BNB' : 'tBNB'}
          </span>
          <span className="field-hint">
            {mode === 'fork-evidence'
              ? `${activeNotes.length} recorded I1 note(s) · G8 single-label default`
              : mode === 'mainnet-readonly'
                ? '0 active note(s) · Read-only (0 keys loaded)'
                : activeNotes.length > 0
                  ? `${activeNotes.length} active note(s) · G8 single-label default`
                  : '0 active note(s) · Shield tBNB to create private notes'}
          </span>
        </div>

        <div className="wallet-strip-cell">
          <span className="wallet-strip-label">ASP Association Set</span>
          <span className="wallet-strip-val mono">
            {aspStatus?.online
              ? `${aspStatus.leafCount} approved`
              : mode === 'mainnet-readonly'
                ? `${MAINNET_AUDIT.aspLeavesCount} leaves`
                : formatCountdown(aspStatus?.nextBatchAt ?? null, nowMs, aspStatus?.batchIntervalSeconds)}
          </span>
          <span className="field-hint">
            {aspStatus?.online
              ? `Next batch ${formatCountdown(aspStatus.nextBatchAt, nowMs, aspStatus.batchIntervalSeconds)} · ${aspStatus.pendingCount} pending`
              : 'Root-verified locally (/labels = 404)'}
          </span>
        </div>

        <div className="wallet-strip-cell">
          <span className="wallet-strip-label">Relayer &amp; ZK Prover</span>
          <span className="wallet-strip-val mono">
            {feeBps} bps + 21k wei
          </span>
          <span className="field-hint">
            {proving.phase === 'idle' ? 'Web Worker Ready · 6 Circuits Pinned' : proving.phase}
          </span>
        </div>
      </div>

      {/* Live Chain-97 Instant Wallet & Faucet Controls */}
      {mode === 'bsc-testnet-live' && (
        <div className="btn-row my-sm">
          <button
            type="button"
            className="btn btn--deposit"
            disabled={faucetBusy || !walletAddress}
            onClick={() => void handleClaimFaucet()}
          >
            {faucetBusy ? 'Claiming tBNB…' : '1-Click Free Testnet tBNB (Faucet)'}
          </button>
          <button
            type="button"
            className={`btn ${walletKind === 'ephemeral' ? 'btn--deposit' : ''}`}
            onClick={handleUseEphemeral}
          >
            New Ephemeral Wallet
          </button>
          <button
            type="button"
            className={`btn ${walletKind === 'metamask' ? 'btn--spend' : ''}`}
            onClick={() => void handleConnectMetaMask()}
          >
            Connect MetaMask (Chain 97)
          </button>
          <span className="badge badge--deposit">Zero Setup · Instant Chain-97 Wallet</span>
        </div>
      )}

      {walletNotice && (
        <div className="callout callout--deposit mb-sm" role="status">
          {walletNotice}
        </div>
      )}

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

      {/* 4 Clean Consumer Wallet Flows */}
      <div
        className="tablist mt-sm"
        role="tablist"
        aria-label="Privacy Pools wallet flows"
        onKeyDown={handleTabKeyDown}
      >
        {WALLET_FLOWS.map((flow) => (
          <button
            key={flow.id}
            id={`pp-tab-${flow.id}`}
            type="button"
            role="tab"
            aria-selected={activeTab === flow.id}
            className={`tab-btn ${flow.tone === 'amber' ? 'tab-btn--amber' : ''}`}
            onClick={() => setActiveTab(flow.id)}
          >
            {flow.label}
          </button>
        ))}
      </div>

      {/* FLOW 1: Deposit & Shield + Live ASP Status */}
      <div role="tabpanel" aria-labelledby="pp-tab-deposit" hidden={activeTab !== 'deposit'}>
        <div className="tabpanel-inner">
          {activeRole === 'spend' && (
            <div className="callout callout--spend">
              <strong>Deposit / Spend Separation:</strong> Deposits run in the Deposit Context so relayer metadata never mixes with funding.{' '}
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
              Yield Pool (BNB → ppWETH · Local ERC-4626)
            </button>
            <span className="badge badge--neutral">112/112 Fork Math Match · 0 RPC Leaks</span>
          </div>

          <div className="grid-2">
            <form
              className="tabpanel-inner"
              onSubmit={(e) => {
                e.preventDefault();
                setDepositLog(
                  depositMode === 'yield' && yieldCalc
                    ? `Prepared yield deposit (${depositAmount} BNB -> ${formatEther(yieldCalc.sharesOut)} ppWETH shares). Local YieldLocalRpcInteractor computed previewDeposit, routerQuote, and ppWETH.allowance with 0 amount-bearing RPC calls.`
                    : `Prepared native BNB deposit (${depositAmount} BNB). Encrypted ASP vetting payload built locally; Groth16 deposit proof runs inside Web Worker.`,
                );
              }}
            >
              <div className="field">
                <label htmlFor="dep-amt">Deposit Amount (BNB)</label>
                <span id="dep-amt-hint" className="field-hint">
                  BSC Testnet (min 0.001 tBNB) · BSC Mainnet 0xbow pool (min 0.02 BNB / 10 ppUSDT)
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

              {depositMode === 'yield' && yieldCalc && (
                <div className="callout callout--deposit">
                  <strong>Local ERC-4626 / PPRouter Math (0 RPC Leaks):</strong>{' '}
                  {formatEther(yieldCalc.depositWei)} BNB →{' '}
                  <span className="mono">{formatEther(yieldCalc.sharesOut)} ppWETH</span> (10 bps vetting fee{' '}
                  <span className="mono">{formatEther(yieldCalc.vettingFeeWei)}</span> · {LOCAL_YIELD_SELECTORS.size} yield selectors +{' '}
                  <code>ppWETH.allowance</code> answered locally).
                </div>
              )}

              <div className="btn-row">
                <button type="submit" className="btn btn--deposit">
                  {depositMode === 'yield' ? 'Shield into Yield Pool (ppWETH)' : 'Shield Native BNB into Pool'}
                </button>
              </div>
              {depositLog && (
                <div className="callout callout--deposit" role="status">
                  {depositLog}
                </div>
              )}
            </form>

            {/* Live ASP Status & Local Merkle Inclusion Check */}
            <div className="ctx-card ctx-card--deposit">
              <div className="btn-row">
                <span className="badge badge--deposit">Live ASP Status &amp; Local Merkle Check</span>
                <span className="badge badge--neutral">0 Single-Label Queries</span>
              </div>
              <dl className="kv-list">
                <dt>ASP Public Rules</dt>
                <dd>R1 ≥15 confs · R2 public denylist · R3 minAmount · {formatBatchCadence(aspStatus)}</dd>
                <dt>Next Batch</dt>
                <dd className="mono">
                  {formatCountdown(aspStatus?.nextBatchAt ?? null, nowMs, aspStatus?.batchIntervalSeconds)} ({aspStatus?.pendingCount ?? 0} pending)
                </dd>
                <dt>Status</dt>
                <dd>
                  <span className={`badge ${approvalResult.approved ? 'badge--deposit' : 'badge--spend'}`}>
                    {approvalResult.approved ? 'APPROVED IN VERIFIED SET' : 'PENDING / UNAPPROVED'}
                  </span>{' '}
                  {approvalResult.checked && (
                    <span className="field-hint mono">({approvalResult.setSize} leaves)</span>
                  )}
                </dd>
                <dt>On-Chain Root</dt>
                <dd className="mono">{formatFieldHex(aspStatus?.root ?? approvalResult.onchainRoot).slice(0, 26)}…</dd>
                <dt>Matched Leaf</dt>
                <dd className="mono">{approvalResult.leaf}</dd>
              </dl>

              <form
                className="tabpanel-inner"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const targetDec = normalizeFieldDecimal(labelInput);
                  if (!targetDec) {
                    setApprovalResult({
                      checked: true,
                      approved: false,
                      leaf: 'Invalid label format (expected 0x hex or decimal uint256)',
                      onchainRoot: formatFieldHex(aspStatus?.root),
                      setSize: aspStatus?.leafCount ?? 0,
                    });
                    return;
                  }
                  if (mode === 'bsc-testnet-live') {
                    setAspCheckBusy(true);
                    try {
                      const liveLeaves =
                        aspStatus?.leaves && aspStatus.leaves.length > 0
                          ? aspStatus.leaves
                          : await fetchLiveAspLeaves();
                      const leafSet = new Set(
                        liveLeaves.map((l) => normalizeFieldDecimal(l)).filter((v): v is string => v !== null),
                      );
                      const matched = leafSet.has(targetDec);
                      setApprovalResult({
                        checked: true,
                        approved: matched,
                        leaf: matched
                          ? targetDec
                          : `Not present in live Chain-97 LeanIMT leaf set (${leafSet.size} approved leaves)`,
                        onchainRoot: formatFieldHex(aspStatus?.root),
                        setSize: leafSet.size,
                      });
                    } finally {
                      setAspCheckBusy(false);
                    }
                    return;
                  }
                  const isKnown = targetDec === RECORDED_I1_ASP_LEAF_DEC;
                  setApprovalResult({
                    checked: true,
                    approved: isKnown,
                    leaf: isKnown
                      ? RECORDED_I1_ASP_LEAF_DEC
                      : 'Not present in recorded I1 LeanIMT leaf set',
                    onchainRoot: RECORDED_I1_ASP_ROOT_HEX,
                    setSize: 1,
                  });
                }}
              >
                <div className="field">
                  <label htmlFor="asp-label">Verify Deposit Label Locally (bytes32 hex or decimal)</label>
                  <input
                    id="asp-label"
                    type="text"
                    required
                    pattern="^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$"
                    className="mono"
                    value={labelInput}
                    data-error="asp-label-err"
                    onChange={(e) => {
                      labelUserEditedRef.current = true;
                      setLabelInput(e.target.value);
                    }}
                  />
                  <div id="asp-label-err" className="error-msg">
                    <span role="img" aria-label="Error">✕</span> Enter a bytes32 hex label (0x + up to 64 hex chars) or decimal uint256 leaf.
                  </div>
                </div>
                <button type="submit" className="btn" disabled={aspCheckBusy}>
                  {aspCheckBusy
                    ? 'Checking Live ASP Leaves…'
                    : 'Check Local LeanIMT Membership (/labels/:n/status = 404)'}
                </button>
              </form>
            </div>
          </div>
        </div>
      </div>

      {/* FLOW 2: Private Send & Stealth (Internal Transfer + ERC-5564 PR #10 + Signed Invoice) */}
      <div role="tabpanel" aria-labelledby="pp-tab-send" hidden={activeTab !== 'send'}>
        <div className="tabpanel-inner">
          <div className="subflow-bar" role="group" aria-label="Private send method">
            <button
              type="button"
              className={`btn ${sendSubMode === 'transfer' ? 'btn--spend' : ''}`}
              aria-pressed={sendSubMode === 'transfer'}
              onClick={() => setSendSubMode('transfer')}
            >
              Shielded Transfer (In-Pool)
            </button>
            <button
              type="button"
              className={`btn ${sendSubMode === 'stealth' ? 'btn--spend' : ''}`}
              aria-pressed={sendSubMode === 'stealth'}
              onClick={() => setSendSubMode('stealth')}
            >
              ERC-5564 Stealth Pay (PR #10 Protected)
            </button>
            <button
              type="button"
              className={`btn ${sendSubMode === 'invoice' ? 'btn--spend' : ''}`}
              aria-pressed={sendSubMode === 'invoice'}
              onClick={() => setSendSubMode('invoice')}
            >
              Signed Payment Request (EIP-712)
            </button>
          </div>

          {sendSubMode === 'transfer' && (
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
                  <label htmlFor="tx-amt">Shielded Transfer Amount (BNB)</label>
                  <span id="tx-amt-hint" className="field-hint">
                    {activeNotes.length > 0
                      ? mode === 'fork-evidence'
                        ? 'Recorded I1 notes: 0.085 BNB (Label A), 0.04 BNB (Label A), 0.025 BNB (Label B)'
                        : `${activeNotes.length} active shielded note(s) totaling ${shieldedTotalBnb.toFixed(4)} tBNB`
                      : '0 active shielded notes in this live wallet — deposit on Chain 97 or switch to Recorded Evidence mode (0.15 tBNB)'}
                  </span>
                  <input
                    id="tx-amt"
                    type="number"
                    step="0.005"
                    min="0.005"
                    max={shieldedTotalBnb > 0 ? shieldedTotalBnb : 100}
                    required
                    value={transferAmount}
                    aria-describedby="tx-amt-hint"
                    data-error="tx-amt-err"
                    onChange={(e) => setTransferAmount(e.target.value)}
                  />
                  <div id="tx-amt-err" className="error-msg">
                    <span role="img" aria-label="Error">✕</span> Enter a valid transfer amount (≥ 0.005 BNB).
                  </div>
                </div>

                <div className="btn-row">
                  <button type="submit" className="btn btn--spend">
                    Prepare Private Transfer (G8 Single-Label)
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

              <div className="chart-box">
                <div className="panel-header">
                  <div>
                    <h3 className="panel-title">Personal G8 Circuit Shape Histogram</h3>
                    <p className="panel-subtitle">
                      Total spends: <strong className="mono">{shapeHistogram.totalSpends}</strong> · Single-label share:{' '}
                      <strong className="mono">
                        {shapeHistogram.totalSpends > 0 ? Math.round(shapeHistogram.singleLabelShare * 100) : 0}%
                      </strong>{' '}
                      ({shapeHistogram.singleLabelSpends}/{shapeHistogram.totalSpends})
                    </p>
                  </div>
                  <span className="badge badge--deposit">G8 Single-Label Policy</span>
                </div>

                {shapeEntries.length > 0 ? (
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
                ) : (
                  <div className="callout callout--neutral" role="status">
                    0 spends executed in this live session. Shield tBNB and execute a private spend, or switch to Recorded Evidence mode to view the 6 recorded I1 spends.
                  </div>
                )}
                <p className="field-hint">
                  Default 1x1/1x2 single-label selection avoids cross-deposit label merging and exports 0xbow-compatible selective-disclosure receipts.
                </p>
              </div>
            </div>
          )}

          {sendSubMode === 'stealth' && (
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
                    CSPRNG ephemeral keypair + secp256k1 stealth address &amp; PR #10 160-byte announcement hash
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
                    Derive One-Time Stealth Address + PR #10 Hash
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
                      <dt>Ephemeral PubKey</dt>
                      <dd className="mono">{stealthResult.ephemeralPubKey}</dd>
                      <dt>View Tag / Metadata</dt>
                      <dd className="mono">{stealthResult.viewTag}</dd>
                      <dt>PR #10 Bound Hash (160B)</dt>
                      <dd className="mono">{stealthResult.announcementHash}</dd>
                    </dl>
                  </div>
                )}
              </form>

              <div className="ctx-card ctx-card--deposit">
                <div className="btn-row">
                  <span className="badge badge--deposit">PR #10 (INTL-06(a)) Proof-Context Protection</span>
                  <span className="badge badge--neutral">4/4 Live Reverts Verified</span>
                </div>
                <p className="field-hint">
                  Upstream <code>relayAndAnnounce()</code> only checks <code>stealthAddress == recipient</code>, letting a malicious relayer swap <code>ephemeralPubKey</code> or <code>metadata</code> and trap funds. Twofold binds <code>keccak256(abi.encode(announcement))</code> into the 160-byte proof context (zero circuit changes).
                </p>
                <dl className="kv-list">
                  <dt>Live Contract (Chain 97)</dt>
                  <dd className="mono">{PR10_LIVE_PROOF.contractAddress} ({PR10_LIVE_PROOF.sourcifyMatch})</dd>
                  <dt>Live Bound Stealth Tx</dt>
                  <dd className="mono">{PR10_LIVE_PROOF.boundRelayTxHash}</dd>
                  <dt>On-Chain Reverts</dt>
                  <dd>Swapped pubkey, corrupted view tag, plain relay(), stripped 128B — all 4 reverted on-chain.</dd>
                </dl>
                {onOpenVerify && (
                  <div className="btn-row">
                    <button type="button" className="btn btn--spend" onClick={onOpenVerify}>
                      Open Interactive PR #10 Attack Lab (/verify) ↗
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {sendSubMode === 'invoice' && (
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
                    EIP-712 signed by recipient ({DEMO_RECIPIENT_ACCOUNT.address.slice(0, 10)}…) bound to Keystore viewing key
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
                  <input
                    id="req-memo"
                    type="text"
                    required
                    value={reqMemo}
                    data-error="req-memo-err"
                    onChange={(e) => setReqMemo(e.target.value)}
                  />
                  <div id="req-memo-err" className="error-msg">
                    <span role="img" aria-label="Error">✕</span> Enter a memo string to sign.
                  </div>
                </div>

                <div className="btn-row">
                  <button type="submit" className="btn btn--deposit">
                    1. Sign EIP-712 Invoice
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
                    3. Tamper Test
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
                <span className="badge badge--neutral">Signed EIP-712 Invoice (Off-Chain Backup)</span>
                {signedReq ? (
                  <pre className="code-block">
                    {JSON.stringify(
                      {
                        version: signedReq.version,
                        chainId: signedReq.chainId,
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
                    Sign an EIP-712 invoice bound to mirrored Keystore key <code>{DEMO_RECIPIENT_VIEWING_KEY.slice(0, 14)}…</code> and test instant tamper rejection (0 RPC reads).
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* FLOW 3: Swap & Yield (RelaySwaps + ppUSDT Aave v3 Yield) */}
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
              ppWETH Yield → mUSD (executeUnwrapped)
            </button>
            <span className="badge badge--neutral">1:1 Simulated Testnet Liquidity (MockRouter)</span>
            <span className={`quote-timer ${swapQuoteRemainingSec === 0 ? 'quote-timer--expired' : ''}`}>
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
                  Verified locally by SwapLocalRpcInteractor (0 upstream calldata RPC leaks)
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
                <input
                  id="swap-amt"
                  type="number"
                  step="0.0001"
                  min="0.005"
                  max="0.15"
                  required
                  value={swapAmount}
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
                    Swapping your full balance exposes deposit-to-swap amount linkage. Leave a shielded change note instead.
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

            {/* ppUSDT Aave v3 Mainnet Yield & Local Math Card */}
            <div className="ctx-card ctx-card--deposit">
              <div className="btn-row">
                <span className="badge badge--deposit">ppUSDT Aave v3 Yield (0xbow Mainnet)</span>
                <span className="badge badge--neutral">SwapLocalRpcInteractor · 0 RPC Leaks</span>
              </div>
              <div className="field">
                <label htmlFor="ppusdt-amt">Preview USDT → ppUSDT Shielded Yield (BSC Mainnet, min 10 USDT)</label>
                <input
                  id="ppusdt-amt"
                  type="number"
                  step="0.5"
                  min="10"
                  max="10000"
                  value={ppUsdtPreviewAmt}
                  onChange={(e) => setPpUsdtPreviewAmt(e.target.value)}
                />
              </div>
              <dl className="kv-list">
                <dt>ppUSDT Share Vault</dt>
                <dd className="mono">{BSC_MAINNET_PPUSDT_YIELD.share}</dd>
                <dt>PPRouter (Chain 56)</dt>
                <dd className="mono">{BSC_MAINNET_PPUSDT_YIELD.router}</dd>
                <dt>Vetting / Relayer Fee</dt>
                <dd className="mono">0 bps vetting · ~0.033 ppUSDT (~$0.033) live relayer quote</dd>
                <dt>Local ERC-4626 Output</dt>
                <dd className="mono">
                  {ppUsdtCalc
                    ? `${formatEther(ppUsdtCalc.sharesOut)} ppUSDT shares (0 amount RPC calls)`
                    : 'Enter ≥ 10 USDT'}
                </dd>
                <dt>Swap Calldata Decode</dt>
                <dd className="mono">
                  {swapDecoded
                    ? `${swapDecoded.fn} -> ${swapDecoded.receiver.slice(0, 10)}… (0 RPC leaks)`
                    : `RelaySwaps ${LIVE_CHAIN97_DEPLOYMENT.contracts.relaySwaps.slice(0, 14)}…`}
                </dd>
              </dl>
            </div>
          </div>
        </div>
      </div>

      {/* FLOW 4: Withdraw & 3-Habit Privacy Guard + Live k_eff Monitor */}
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
            <span className={`quote-timer ${withdrawQuoteRemainingSec === 0 ? 'quote-timer--expired' : ''}`}>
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
                  Relayer fee ({feeBps} bps + 21k wei ≈ {withdrawFeeEstimateBnb.toFixed(6)} BNB) settled atomically inside ZK proof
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

              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn--deposit"
                  onClick={() => {
                    setWithdrawAmount((shieldedTotalBnb * 0.75).toFixed(4));
                    setWithdrawFullAck(false);
                  }}
                >
                  75% Safe Split ({(shieldedTotalBnb * 0.75).toFixed(4)} BNB)
                </button>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={exactRecipientPayout}
                    onChange={(e) => setExactRecipientPayout(e.target.checked)}
                  />
                  <span>Exact recipient payout (+{feeBps} bps fee on top)</span>
                </label>
              </div>

              {isWithdrawFullExit && (
                <div className="warning-box" role="alert">
                  <strong>Full-Withdrawal Privacy Warning (≥ 95% of shielded balance):</strong>
                  <span>
                    Withdrawing the exact full balance links your withdrawal to your deposit. Leave a shielded change note instead.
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
                  Prepare Relayed Withdrawal
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setBatchError(null);
                    if (activeNotes.length === 0) {
                      setBatchPlan(null);
                      setBatchError(
                        `No active shielded notes in this wallet (0.0000 tBNB). Deposit & shield tBNB first, or switch to Recorded Evidence mode to run SDK 1.2.0 relayBatch planning (MAX_BATCH=${MAX_RELAY_BATCH} < rootHistorySize=${POOL_ROOT_HISTORY_SIZE}) against the 3 recorded I1 notes.`,
                      );
                      return;
                    }
                    try {
                      const plan = planBatchWithdrawal({
                        notes: activeNotes,
                        tokenId: NATIVE_ASSET_ADDRESS as Address,
                        targetAmountWei: parseEther(withdrawAmount || '0.015'),
                        maxInputsPerProof: 2,
                        relayerFeeBps: feeBps,
                      });
                      setBatchPlan(plan);
                    } catch (err) {
                      setBatchPlan(null);
                      setBatchError(err instanceof Error ? err.message : String(err));
                    }
                  }}
                >
                  Plan SDK 1.2.0 Batch (MAX_BATCH={MAX_RELAY_BATCH})
                </button>
              </div>
              {batchError && (
                <div className="callout callout--spend" role="status">
                  {batchError}
                </div>
              )}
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

            {/* 0xbow 3-Habit Privacy Guard + Live k_eff Monitor + Verified Mainnet Receipts */}
            <div className="ctx-card ctx-card--spend">
              <div className="btn-row">
                <span className="badge badge--spend">0xbow 3-Habit Privacy Guard</span>
                <span
                  className={`badge ${
                    privacyGuardAdvisory.riskLevel === 'low'
                      ? 'badge--deposit'
                      : privacyGuardAdvisory.riskLevel === 'medium'
                        ? 'badge--spend'
                        : 'badge--danger'
                  }`}
                >
                  Live k_eff ≈ {privacyGuardAdvisory.projectedKEffective} ({privacyGuardAdvisory.riskLevel.toUpperCase()})
                </span>
              </div>

              <div className="habit-grid">
                <div className="habit-item">
                  <div className="habit-header">
                    <strong>1. Timing Guard</strong>
                    <span className={`badge ${holdMinutes >= 60 ? 'badge--deposit' : 'badge--spend'}`}>
                      {holdMinutes >= 60 ? 'Safe Wait' : 'Wait Longer'}
                    </span>
                  </div>
                  <label htmlFor="guard-hold" className="field-hint">
                    Hold time since deposit: <strong className="mono">{holdMinutes} min</strong> (avoid withdrawing within minutes)
                  </label>
                  <input
                    id="guard-hold"
                    type="range"
                    min={5}
                    max={120}
                    step={5}
                    value={holdMinutes}
                    onChange={(e) => setHoldMinutes(Number(e.target.value))}
                  />
                </div>

                <div className="habit-item">
                  <div className="habit-header">
                    <strong>2. Non-Exact Amount Guard</strong>
                    <span className={`badge ${!isWithdrawFullExit ? 'badge--deposit' : 'badge--danger'}`}>
                      {!isWithdrawFullExit ? `${Math.round(withdrawFraction * 100)}% Split` : 'Exact Exit Risk'}
                    </span>
                  </div>
                  <span className="field-hint">
                    Never withdraw the exact deposit sum — split with the <strong>75% Safe Split</strong> button to retain a change note.
                  </span>
                </div>

                <div className="habit-item">
                  <div className="habit-header">
                    <strong>3. Relayer Gas Guard</strong>
                    <span className="badge badge--deposit">0 Gas From Wallet</span>
                  </div>
                  <span className="field-hint">
                    Relayer pays gas (<code>tx.from = Relayer</code>; cold EOA stays nonce 0). Never send gas from your deposit wallet.
                  </span>
                </div>
              </div>

              <div className="btn-row" role="group" aria-label="Mainnet anonymity pool">
                <button
                  type="button"
                  className={`btn ${guardPoolSymbol === 'BNB' ? 'btn--deposit' : ''}`}
                  aria-pressed={guardPoolSymbol === 'BNB'}
                  onClick={() => setGuardPoolSymbol('BNB')}
                >
                  BNB Mainnet (k_eff=9)
                </button>
                <button
                  type="button"
                  className={`btn ${guardPoolSymbol === 'ppUSDT' ? 'btn--deposit' : ''}`}
                  aria-pressed={guardPoolSymbol === 'ppUSDT'}
                  onClick={() => setGuardPoolSymbol('ppUSDT')}
                >
                  ppUSDT Mainnet (k_eff=8)
                </button>
              </div>

              <div
                className={`callout ${
                  privacyGuardAdvisory.riskLevel === 'low'
                    ? 'callout--deposit'
                    : privacyGuardAdvisory.riskLevel === 'medium'
                      ? 'callout--spend'
                      : 'callout--danger'
                }`}
                role="status"
              >
                <strong>BSC Mainnet k_nom {MAINNET_ANONYMITY_SNAPSHOT.overallKNominal} → k_eff {MAINNET_ANONYMITY_SNAPSHOT.overallKEffective}:</strong>{' '}
                {privacyGuardAdvisory.recommendation}
              </div>

              <div className="btn-row">
                <a
                  href={`https://bscscan.com/tx/${MAINNET_LIVE_PROOF.depositTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn"
                >
                  Mainnet Deposit Tx ↗
                </a>
                <a
                  href={`https://bscscan.com/tx/${MAINNET_LIVE_PROOF.withdrawTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn"
                >
                  Mainnet BNB Withdraw ↗
                </a>
                <a
                  href={`https://bscscan.com/tx/${MAINNET_YIELD_STEALTH_PROOF.yieldDepositTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn"
                >
                  Mainnet ppUSDT Yield ↗
                </a>
                <a
                  href={`https://bscscan.com/tx/${MAINNET_YIELD_STEALTH_PROOF.stealthWithdrawTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn"
                >
                  Mainnet ERC-5564 Stealth ↗
                </a>
                {onOpenMainnetWatch && (
                  <button type="button" className="btn btn--deposit" onClick={onOpenMainnetWatch}>
                    Full Mainnet Receipts
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Ragequit Escape Hatch — Collapsed Secondary Disclosure */}
          <details className="disclosure-card">
            <summary>
              <span>Ragequit Escape Hatch (Unapproved Deposits Only · Public Exit)</span>
            </summary>
            <div className="disclosure-body">
              <div className="callout callout--danger mb-sm">
                <strong>Honest Privacy Boundary:</strong> Ragequit is an owner-signed public exit for unapproved deposits. On BSC Mainnet,{' '}
                <strong>{MAINNET_AUDIT.ragequitMatched}</strong> ragequits directly link back to their originating deposit.
              </div>
              <dl className="kv-list">
                <dt>I1 Verified Ragequit Tx</dt>
                <dd className="mono">0x19d77391ce58b722533527e3e583f5cd487a3205ad87b7286e86bc878a15ddae</dd>
                <dt>Proof &amp; Gas</dt>
                <dd className="mono">ragequit proof 1.35 s · 481,968 gas · final note status EXITED</dd>
              </dl>
            </div>
          </details>
        </div>
      </div>
    </section>
  );
}
