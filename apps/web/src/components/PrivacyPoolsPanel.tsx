import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Address, Hex } from 'viem';
import {
  BSC_MAINNET_PPUSDT_YIELD,
  BSC_MAINNET_READONLY_PROFILE,
  CHAIN97_REGISTERED_RECIPIENT,
  DEFAULT_TESTNET_PROFILE,
  DEMO_RECIPIENT_ACCOUNT,
  DEMO_RECIPIENT_VIEWING_KEY,
  LOCAL_YIELD_SELECTORS,
  LocalKeystoreDirectory,
  MAX_RELAY_BATCH,
  NATIVE_ASSET_ADDRESS,
  POOL_ROOT_HISTORY_SIZE,
  PRIVACY_POINTS_TIERS,
  ShapeTracker,
  buildSampleComplianceReceipt,
  checkLabelReuseForRecipient,
  computeAnnouncementHash,
  computeApprovalLeaf,
  computeLocalYieldQuote,
  countDistinctLabels,
  createChain97MockSwapQuoteProvider,
  createDemoActiveNotes,
  createDemoSignedPaymentRequest,
  decodeMockRouterCalldata,
  deriveStealthPaymentTarget,
  encodeCheckedPaymentLink,
  estimatePrivacyPoints,
  evaluateSpendPrivacyAdvisory,
  formatEther,
  formatShape,
  generateFreshSessionRecipient,
  parseEther,
  parseStealthMetaUri,
  planBatchWithdrawal,
  precheckBrowserPaymentLink,
  selectNotesForSpend,
  verifyDemoPaymentRequest,
  type BatchWithdrawalPlan,
  type CheckedPaymentLinkReport,
  type ContextRole,
  type DecodedMockSwapCalldata,
  type EncodedCheckedPaymentLink,
  type Note,
  type PaymentReceiptV1,
  type SignedPaymentRequest,
  type SpendShapeRecord,
  type VerifiedPaymentRequest,
} from '../lib/core-bridge.ts';
import {
  MAINNET_SAFE_RECOMMENDED_MAX_BNB,
  claimTestnetFaucet,
  connectMetaMaskBrowserSession,
  fetchLiveAspLeaves,
  fetchLiveAspStatus,
  fetchLiveFaucetCapacity,
  fetchLiveRelayerStatus,
  initEphemeralBrowserSession,
  readPublicWalletBalances,
  waitForTxReceipt,
  type BrowserWalletSession,
  type LiveAspStatus,
  type LiveFaucetCapacity,
  type LiveRelayerStatus,
} from '../lib/live-wallet.ts';
import {
  BrowserLiveSession,
  defaultLiveSessionFactory,
  explorerTxUrl,
  runAliceToBobPrivatePaymentFlow,
  type AliceBobFlowResult,
  type AliceBobStepUpdate,
  type LiveSessionFactory,
} from '../lib/live-session.ts';
import type { ProvingProgressEvent } from '../lib/worker-prover.ts';
import {
  FORK_E2E_SUMMARY,
  LIVE_CHAIN97_DEPLOYMENT,
  MAINNET_5OF5_PROOF,
  MAINNET_ANONYMITY_SNAPSHOT,
  MAINNET_AUDIT,
  MAINNET_LIVE_PROOF,
  MAINNET_YIELD_STEALTH_PROOF,
  PR10_LIVE_PROOF,
  PRELOADED_LIVE_MAINNET_RECEIPT,
} from '../data/captures.ts';
import type { OperatingMode } from './HeaderBar.tsx';
import { PqaiOxidePosturePanel } from './PqaiOxidePosturePanel.tsx';

type FlowTabId = 'deposit' | 'send' | 'swap' | 'withdraw';
type SendSubMode = 'transfer' | 'stealth' | 'invoice';

const WALLET_FLOWS: ReadonlyArray<{ id: FlowTabId; label: string; tone: 'emerald' | 'amber' }> = [
  { id: 'deposit', label: '1. Deposit & Shield', tone: 'emerald' },
  { id: 'send', label: '2. Private Send & Stealth', tone: 'amber' },
  { id: 'swap', label: '3. Swap & Earn (Yield)', tone: 'amber' },
  { id: 'withdraw', label: '4. Withdraw & 5-Guard Shield', tone: 'amber' },
];

interface PrivacyPoolsPanelProps {
  mode: OperatingMode;
  activeSection: 'pay' | 'swap-earn';
  activeRole: ContextRole;
  onSwitchContext: (next: 'deposit' | 'spend') => void;
  onExportReceipt: (receipt: PaymentReceiptV1) => void;
  onOpenVerify?: () => void;
  onOpenMainnetProofs?: () => void;
  onOpenAuditEvidence?: () => void;
  onSelectMode?: (mode: OperatingMode) => void;
  onLiveRequestsChange?: (count: number) => void;
  sessionFactory?: LiveSessionFactory;
  initialPaymentLink?: string | null;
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

/**
 * Matches a user-supplied deposit label against ASP LeanIMT leaves by computing
 * `Poseidon([label])` first, while also accepting a pre-computed leaf hash directly.
 */
async function matchAspLabelOrLeaf(
  rawInput: string,
  leafSet: ReadonlySet<string>,
): Promise<{ valid: boolean; approved: boolean; matchedLeafDec: string | null; computedLeafDec: string | null }> {
  const rawDec = normalizeFieldDecimal(rawInput);
  if (!rawDec) {
    return { valid: false, approved: false, matchedLeafDec: null, computedLeafDec: null };
  }
  const labelHex = `0x${BigInt(rawDec).toString(16)}` as Hex;
  let computedLeafDec: string | null = null;
  try {
    const computed = await computeApprovalLeaf(labelHex);
    computedLeafDec = computed.toString(10);
  } catch {
    /* fallback to raw match if Poseidon unavailable */
  }
  if (computedLeafDec && leafSet.has(computedLeafDec)) {
    return { valid: true, approved: true, matchedLeafDec: computedLeafDec, computedLeafDec };
  }
  if (leafSet.has(rawDec)) {
    return { valid: true, approved: true, matchedLeafDec: rawDec, computedLeafDec };
  }
  return { valid: true, approved: false, matchedLeafDec: null, computedLeafDec };
}

function formatBatchCadence(aspStatus: LiveAspStatus | null): string {
  if (aspStatus?.batchLabel) return aspStatus.batchLabel;
  if (aspStatus?.batchIntervalSeconds && aspStatus.batchIntervalSeconds < 3600) {
    const mins = Math.max(1, Math.round(aspStatus.batchIntervalSeconds / 60));
    return `Testnet fast batches (${mins} min)`;
  }
  return 'Scheduled UTC batches';
}

function formatCountdown(targetIso: string | null, nowMs: number, intervalSec?: number | null): string {
  if (!targetIso) {
    if (intervalSec && intervalSec < 3600) {
      return `${Math.max(1, Math.round(intervalSec / 60))}-min testnet batch`;
    }
    return 'Scheduled UTC';
  }
  const diffSec = Math.max(0, Math.floor((Date.parse(targetIso) - nowMs) / 1000));
  const m = Math.floor(diffSec / 60);
  const s = diffSec % 60;
  return `${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

/**
 * Programmatic smooth scroll returning a Promise that resolves once scrolling completes
 * (uses native scroll method Promises where supported, falling back to `scrollend` + idle timer).
 */
function scrollIntoViewAsync(
  element: HTMLElement,
  options: ScrollIntoViewOptions,
  scroller: Window = window,
): Promise<void> {
  if (typeof element.scrollIntoView !== 'function') {
    return Promise.resolve();
  }
  const result = element.scrollIntoView(options) as unknown;
  if (result instanceof Promise) {
    return result;
  }
  return new Promise((resolve) => {
    let timeoutId: ReturnType<typeof setTimeout>;
    const finish = () => {
      clearTimeout(timeoutId);
      scroller.removeEventListener('scrollend', finish);
      scroller.removeEventListener('scroll', onScroll);
      resolve();
    };
    const onScroll = () => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(finish, 100);
    };
    scroller.addEventListener('scrollend', finish, { once: true });
    scroller.addEventListener('scroll', onScroll, { passive: true });
    timeoutId = setTimeout(finish, 100);
  });
}

export function PrivacyPoolsPanel({
  mode,
  activeSection,
  activeRole,
  onSwitchContext,
  onExportReceipt,
  onOpenVerify,
  onOpenMainnetProofs,
  onOpenAuditEvidence,
  onSelectMode,
  onLiveRequestsChange,
  sessionFactory = defaultLiveSessionFactory,
  initialPaymentLink = null,
}: PrivacyPoolsPanelProps) {
  const [activeTab, setActiveTab] = useState<FlowTabId>(
    initialPaymentLink ? 'send' : activeSection === 'swap-earn' ? 'swap' : 'deposit',
  );
  const [sendSubMode, setSendSubMode] = useState<SendSubMode>(initialPaymentLink ? 'invoice' : 'transfer');
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Sync top-level nav (`Pay` vs `Swap & Earn`) with wallet flow tabs
  useEffect(() => {
    if (activeSection === 'swap-earn') {
      setActiveTab('swap');
    } else if (activeTab === 'swap') {
      setActiveTab('deposit');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSection]);

  // Fresh per-session CSPRNG recipient (never uses static generator keys or Anvil test accounts)
  const [freshRecipient, setFreshRecipient] = useState(() => generateFreshSessionRecipient());

  // Live browser wallet session + real `@twofold/core` BrowserLiveSession engine
  const sessionRef = useRef<BrowserWalletSession | null>(null);
  const liveEngineRef = useRef<BrowserLiveSession | null>(null);
  const [walletKind, setWalletKind] = useState<'ephemeral' | 'metamask'>('ephemeral');
  const [walletChainId, setWalletChainId] = useState<56 | 97>(97);
  const [walletAddress, setWalletAddress] = useState<Address | null>(null);
  const [mainnetConnected, setMainnetConnected] = useState(false);
  const [publicBalances, setPublicBalances] = useState<{ native: string; secondary: string; secondarySymbol: string }>({
    native: '0.0000',
    secondary: '0.0000',
    secondarySymbol: 'mUSD',
  });
  const [aspStatus, setAspStatus] = useState<LiveAspStatus | null>(null);
  const [relayerStatus, setRelayerStatus] = useState<LiveRelayerStatus | null>(null);
  const [faucetCapacity, setFaucetCapacity] = useState<LiveFaucetCapacity | null>(null);
  const [faucetCapacityBusy, setFaucetCapacityBusy] = useState(false);
  const [walletNotice, setWalletNotice] = useState<string | null>(null);
  const [faucetBusy, setFaucetBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [txBusy, setTxBusy] = useState<string | null>(null);

  // 1-Click Live Chain-97 Alice -> Bob Flow State
  const [abRunning, setAbRunning] = useState(false);
  const [abSteps, setAbSteps] = useState<AliceBobStepUpdate[]>([]);
  const [abResult, setAbResult] = useState<AliceBobFlowResult | null>(null);
  const [abError, setAbError] = useState<string | null>(null);
  const abAbortRef = useRef<AbortController | null>(null);

  // Groth16 Web Worker proving progress bar
  const [proving, setProving] = useState<ProvingProgressEvent>({
    phase: 'idle',
    message: 'Ready — 6 Groth16 circuits SHA-256 pinned in same-origin Web Worker',
    elapsedMs: 0,
    progressFraction: 0,
  });

  const attachLiveEngine = (walletSession: BrowserWalletSession) => {
    void liveEngineRef.current?.close();
    const engine = sessionFactory({
      profile: walletSession.profile,
      signer: walletSession.signer,
      prover: walletSession.prover,
      artifacts: walletSession.artifacts,
      onStatus: (msg) =>
        setProving((prev) => ({
          ...prev,
          phase: prev.phase === 'idle' ? 'loading-artifacts' : prev.phase,
          message: msg,
        })),
    });
    liveEngineRef.current = engine;
    return engine;
  };

  const reportEgressStats = () => {
    const engine = liveEngineRef.current;
    if (engine && onLiveRequestsChange) {
      onLiveRequestsChange(engine.getEgressStats().totalRequests);
    }
  };

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const handlePageHide = () => {
      abAbortRef.current?.abort();
      void liveEngineRef.current?.close();
      liveEngineRef.current = null;
      sessionRef.current?.wipe();
      sessionRef.current = null;
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, []);

  // Initialize Testnet Ephemeral session OR Mainnet live pool status on mode change.
  // Never fire eager `eth_getBalance` on page boot for a brand-new ephemeral wallet.
  useEffect(() => {
    let cancelled = false;
    if (mode === 'bsc-testnet-live') {
      setMainnetConnected(false);
      setWalletChainId(97);
      if (!sessionRef.current || sessionRef.current.chainId !== 97) {
        sessionRef.current?.wipe();
        const s = initEphemeralBrowserSession({ onProgress: setProving });
        sessionRef.current = s;
        attachLiveEngine(s);
        setWalletKind('ephemeral');
        setWalletAddress(s.address);
        setPublicBalances({ native: '0.0000', secondary: '0.0000', secondarySymbol: 'mUSD' });
      } else {
        // Restore active Chain-97 address after switching Testnet -> Mainnet -> Testnet
        setWalletKind(sessionRef.current.kind);
        setWalletAddress(sessionRef.current.address);
      }
      setDepositAmount('0.004');
      setTransferAmount('0.003');
      setSwapAmount('0.0026');
      setWithdrawAmount('0.0026');
      setTransferRecipient(CHAIN97_REGISTERED_RECIPIENT);
      setFaucetCapacityBusy(true);
      const aspPromise = fetchLiveAspStatus().then((res) => {
        if (!cancelled) setAspStatus(res);
        return res;
      });
      const relPromise = fetchLiveRelayerStatus(DEFAULT_TESTNET_PROFILE.relayerUrl, 97, {
        onRateLimitRetry: (sec) => {
          if (!cancelled) {
            setWalletNotice(`Relayer busy — retrying automatically in ${sec}s…`);
          }
        },
      }).then((res) => {
        if (!cancelled) setRelayerStatus(res);
        return res;
      });
      void Promise.all([aspPromise, relPromise]).then(async ([aspRes, relRes]) => {
        if (cancelled) return;
        const cap = await fetchLiveFaucetCapacity(aspRes, relRes);
        if (!cancelled) {
          setFaucetCapacity(cap);
          setFaucetCapacityBusy(false);
        }
      });
    } else if (mode === 'bsc-mainnet-live') {
      setWalletChainId(56);
      setDepositAmount('0.02');
      setTransferAmount('0.01');
      setSwapAmount('0.01');
      setWithdrawAmount('0.015');
      if (!sessionRef.current || sessionRef.current.chainId !== 56) {
        setMainnetConnected(false);
        setWalletAddress(null);
        setLiveNotes([]);
        setPublicBalances({ native: '0.0000', secondary: '0.0000', secondarySymbol: 'USDT' });
      } else {
        setMainnetConnected(true);
        setWalletKind(sessionRef.current.kind);
        setWalletAddress(sessionRef.current.address);
      }
      void fetchLiveRelayerStatus(BSC_MAINNET_READONLY_PROFILE.relayerUrl, 56).then((res) => {
        if (!cancelled) setRelayerStatus(res);
      });
    } else {
      setMainnetConnected(false);
      setDepositAmount('0.05');
      setTransferAmount('0.04');
      setSwapAmount('0.025');
      setWithdrawAmount('0.015');
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const handleConnectMetaMask = async (targetChainId: 56 | 97) => {
    setWalletNotice(null);
    try {
      // Connect MetaMask before tearing down the existing ephemeral session so cancelling preserves it
      const s = await connectMetaMaskBrowserSession({ chainId: targetChainId, onProgress: setProving });
      const prevEngine = liveEngineRef.current;
      const prevSession = sessionRef.current;
      sessionRef.current = s;
      attachLiveEngine(s);
      void prevEngine?.close();
      prevSession?.wipe();
      setWalletKind('metamask');
      setWalletChainId(targetChainId);
      setWalletAddress(s.address);
      setMainnetConnected(targetChainId === 56);
      if (targetChainId === 56) {
        setTransferRecipient(s.address);
      }
      setLiveNotes([]);
      setLiveShapeRecords([]);
      const bals = await readPublicWalletBalances(s.address, targetChainId).catch(() => ({
        native: '0.0000',
        secondaryToken: '0.0000',
        secondarySymbol: targetChainId === 56 ? 'USDT' : 'mUSD',
      }));
      setPublicBalances({
        native: bals.native,
        secondary: bals.secondaryToken,
        secondarySymbol: bals.secondarySymbol,
      });
      setWalletNotice(
        targetChainId === 56
          ? `Connected MetaMask ${s.address} on BSC Mainnet (Chain 56 · Official 0xbow Pool). Keep single transactions <= ${MAINNET_SAFE_RECOMMENDED_MAX_BNB} BNB until full third-party UI audit. Public deposits sign in MetaMask; private spends relay via v2.fastrelay.xyz.`
          : `Connected MetaMask ${s.address} on BSC Testnet (Chain 97). Public deposits broadcast via MetaMask; private spends submit through Twofold Relayer.`,
      );
    } catch (err) {
      setWalletNotice(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUseEphemeral = () => {
    void liveEngineRef.current?.close();
    sessionRef.current?.wipe();
    const s = initEphemeralBrowserSession({ onProgress: setProving });
    sessionRef.current = s;
    attachLiveEngine(s);
    setWalletKind('ephemeral');
    setWalletChainId(97);
    setMainnetConnected(false);
    setWalletAddress(s.address);
    setLiveNotes([]);
    setLiveShapeRecords([]);
    setPublicBalances({ native: '0.0000', secondary: '0.0000', secondarySymbol: 'mUSD' });
    setWalletNotice(
      `Generated fresh in-browser ephemeral Chain-97 wallet ${s.address} (memory-only, wiped on Clear Session or tab close).`,
    );
  };

  const handleClearSession = () => {
    abAbortRef.current?.abort();
    void liveEngineRef.current?.close();
    liveEngineRef.current = null;
    sessionRef.current?.wipe();
    sessionRef.current = null;
    setWalletAddress(null);
    setMainnetConnected(false);
    setLiveNotes([]);
    setLiveShapeRecords([]);
    setPublicBalances({ native: '0.0000', secondary: '0.0000', secondarySymbol: mode === 'bsc-mainnet-live' ? 'USDT' : 'mUSD' });
    setProving({
      phase: 'idle',
      message: 'Session cleared — ephemeral key, circuit artifact buffers, and Web Worker terminated.',
      elapsedMs: 0,
      progressFraction: 0,
    });
    setWalletNotice('Session cleared and zeroed in memory.');
  };

  const handleRefreshPublicBalance = async () => {
    if (!walletAddress) return;
    const bals = await readPublicWalletBalances(walletAddress, walletChainId).catch(() => null);
    if (bals) {
      setPublicBalances({
        native: bals.native,
        secondary: bals.secondaryToken,
        secondarySymbol: bals.secondarySymbol,
      });
    }
  };

  const handleSyncLiveNotes = async () => {
    const engine = liveEngineRef.current;
    if (!engine) return;
    setSyncBusy(true);
    setWalletNotice(null);
    try {
      const notes = await engine.syncNotes();
      setLiveNotes([...notes]);
      const mirroredAccounts = await engine.getMirroredKeystoreAccounts().catch(() => []);
      for (const acct of mirroredAccounts) {
        keystoreDirRef.current?.upsert({
          address: acct.address,
          hasAuthPolicy: acct.hasAuthPolicy,
          hasViewingKey: acct.hasViewingKey,
          viewingKey: acct.viewingKey,
          source: 'mirror',
        });
      }
      if (mirroredAccounts.length > 0) {
        setKeystoreDirVersion((v) => v + 1);
      }
      reportEgressStats();
      setWalletNotice(`Local Chain Mirror verified & synced: ${notes.length} shielded note(s) discovered (0 targeted pool RPC reads).`);
    } catch (err) {
      setWalletNotice(`Mirror sync error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSyncBusy(false);
      setProving((p) => (p.phase === 'loading-artifacts' ? { ...p, phase: 'idle' } : p));
    }
  };

  const handleRefreshFaucetCapacity = async () => {
    setFaucetCapacityBusy(true);
    try {
      const [aspRes, relRes] = await Promise.all([
        fetchLiveAspStatus(),
        fetchLiveRelayerStatus(DEFAULT_TESTNET_PROFILE.relayerUrl, 97, { bypassCache: true }),
      ]);
      setAspStatus(aspRes);
      setRelayerStatus(relRes);
      const cap = await fetchLiveFaucetCapacity(aspRes, relRes);
      setFaucetCapacity(cap);
    } finally {
      setFaucetCapacityBusy(false);
    }
  };

  const handleClaimFaucet = async () => {
    if (!walletAddress) return;
    setFaucetBusy(true);
    setWalletNotice(null);
    try {
      const res = await claimTestnetFaucet(walletAddress);
      if (res.ok && res.txHash) {
        const dripBnb = res.amountWei ? formatEther(BigInt(res.amountWei)) : '0.005';
        setWalletNotice(
          `Faucet broadcast ${dripBnb} tBNB (tx ${res.txHash}) — waiting for Chain-97 receipt confirmation before reading balance…`,
        );
        await waitForTxReceipt(res.txHash, 97).catch(() => {});
        const bals = await readPublicWalletBalances(walletAddress, 97).catch(() => null);
        if (bals) {
          setPublicBalances({ native: bals.native, secondary: bals.secondaryToken, secondarySymbol: bals.secondarySymbol });
        }
        setWalletNotice(
          `Confirmed! Received ${dripBnb} tBNB on Chain 97 (tx ${res.txHash}). Ready to shield 0.004 tBNB.`,
        );
        void handleRefreshFaucetCapacity();
      } else {
        setWalletNotice(`Faucet unavailable: ${res.error ?? 'Unknown error'}`);
        void handleRefreshFaucetCapacity();
      }
    } finally {
      setFaucetBusy(false);
    }
  };

  // 1-Click Live Chain-97 Alice -> Bob Payment Closed Loop
  const handleRunAliceToBob = async () => {
    if (abRunning) return;
    if (mode !== 'bsc-testnet-live' && onSelectMode) {
      onSelectMode('bsc-testnet-live');
    }
    abAbortRef.current?.abort();
    const ac = new AbortController();
    abAbortRef.current = ac;
    setAbRunning(true);
    setAbError(null);
    setAbResult(null);
    setAbSteps([]);
    try {
      const res = await runAliceToBobPrivatePaymentFlow({
        signal: ac.signal,
        onProgress: setProving,
        onAliceNotesUpdated: (notes) => setLiveNotes([...notes]),
        onStep: (u) => {
          setAbSteps((prev) => {
            const idx = prev.findIndex((x) => x.stage === u.stage);
            if (idx >= 0) {
              const copy = prev.slice();
              copy[idx] = u;
              return copy;
            }
            return [...prev, u];
          });
        },
      });
      setAbResult(res);
      onLiveRequestsChange?.(res.totalMirrorRequests);
      void handleRefreshFaucetCapacity();
    } catch (err) {
      setAbError(err instanceof Error ? err.message : String(err));
      void handleRefreshFaucetCapacity();
    } finally {
      setAbRunning(false);
    }
  };

  // Active shielded notes: strictly separated between live session (real `wallet.notes()`) and Recorded Evidence mode.
  const recordedForkNotes = useMemo(() => createDemoActiveNotes(), []);
  const [liveNotes, setLiveNotes] = useState<Note[]>([]);
  const activeNotes = mode === 'fork-evidence' ? recordedForkNotes : liveNotes;
  const shieldedTotalWei = useMemo(
    () => activeNotes.reduce((acc, n) => acc + BigInt(n.value), 0n),
    [activeNotes],
  );
  const shieldedTotalBnb = Number(formatEther(shieldedTotalWei));
  const nativeUnit = mode === 'bsc-mainnet-live' ? 'BNB' : 'tBNB';
  const isLiveWritable =
    mode === 'bsc-testnet-live' || (mode === 'bsc-mainnet-live' && mainnetConnected);

  // Local 0-RPC Keystore Registration Directory (v1.10.0 instant unregistered-recipient detection)
  const keystoreDirRef = useRef<LocalKeystoreDirectory | null>(null);
  if (!keystoreDirRef.current) {
    keystoreDirRef.current = new LocalKeystoreDirectory([
      {
        address: CHAIN97_REGISTERED_RECIPIENT,
        hasAuthPolicy: true,
        hasViewingKey: true,
        viewingKey: ('0x' + '01'.repeat(32)) as Hex,
        source: 'known-deployment',
      },
      {
        address: DEMO_RECIPIENT_ACCOUNT.address as Address,
        hasAuthPolicy: true,
        hasViewingKey: true,
        viewingKey: DEMO_RECIPIENT_VIEWING_KEY,
        source: 'session',
      },
    ]);
  }
  const [keystoreDirVersion, setKeystoreDirVersion] = useState(0);

  // Local 6x Privacy Points Estimator state (v1.10.0 — strictly on-device, 0 external APIs)
  const [pointsHoldDays, setPointsHoldDays] = useState<number>(30);
  const [pointsTvlUsd, setPointsTvlUsd] = useState<number>(4_500_000); // Under $10M -> 6x early tier
  const [pointsRefBnbUsd, setPointsRefBnbUsd] = useState<number>(600);

  const privacyPointsEstimate = useMemo(() => {
    const refUsd = Number.isFinite(pointsRefBnbUsd) && pointsRefBnbUsd > 0 ? pointsRefBnbUsd : 600;
    const positions =
      activeNotes.length > 0
        ? activeNotes.map((n, idx) => ({
            id: String(n.commitment).slice(0, 10) || `note-${idx + 1}`,
            symbol: nativeUnit,
            amount: Number(formatEther(BigInt(n.value))),
            usdPrice: refUsd,
            daysHeld: pointsHoldDays,
          }))
        : [
            {
              id: 'example-position',
              symbol: 'USD-equiv',
              amount: 1000,
              usdPrice: 1,
              daysHeld: pointsHoldDays,
            },
          ];
    return estimatePrivacyPoints({
      positions,
      poolTvlUsd: pointsTvlUsd,
    });
  }, [activeNotes, nativeUnit, pointsHoldDays, pointsTvlUsd, pointsRefBnbUsd]);

  const activeProfile = mode === 'bsc-mainnet-live' ? BSC_MAINNET_READONLY_PROFILE : DEFAULT_TESTNET_PROFILE;

  // Guard #4: Track labels already paid to a specific recipient in this session
  const [usedLabelsByRecipient, setUsedLabelsByRecipient] = useState<Map<string, Set<string>>>(() => new Map());

  // Flow 1: Deposit & Shield + ASP Check
  const [depositMode, setDepositMode] = useState<'native' | 'yield'>('native');
  const [depositAmount, setDepositAmount] = useState('0.004');
  const [mainnetSafetyAck, setMainnetSafetyAck] = useState(false);
  const [depositLog, setDepositLog] = useState<{ text: string; txHash?: Hex; explorerUrl?: string; ok: boolean } | null>(null);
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
    let cancelled = false;
    async function syncApprovalPreview() {
      if (mode === 'bsc-testnet-live' && aspStatus?.online && aspStatus.leaves.length > 0) {
        const firstHex = formatFieldHex(aspStatus.leaves[0]);
        if (!labelUserEditedRef.current) {
          setLabelInput(firstHex);
        }
        const leafSet = new Set(
          aspStatus.leaves.map((l) => normalizeFieldDecimal(l)).filter((v): v is string => v !== null),
        );
        const match = await matchAspLabelOrLeaf(labelUserEditedRef.current ? labelInput : firstHex, leafSet);
        if (cancelled) return;
        setApprovalResult({
          checked: true,
          approved: match.approved,
          leaf:
            match.approved && match.matchedLeafDec
              ? match.matchedLeafDec
              : `Not present in live Chain-97 LeanIMT leaf set (${leafSet.size} approved leaves${match.computedLeafDec ? ` · Poseidon([label])=${match.computedLeafDec.slice(0, 18)}…` : ''})`,
          onchainRoot: formatFieldHex(aspStatus.root),
          setSize: leafSet.size,
        });
      } else if (mode === 'fork-evidence') {
        if (!labelUserEditedRef.current) {
          setLabelInput(RECORDED_I1_ASP_LEAF_HEX);
        }
        const leafSet = new Set([RECORDED_I1_ASP_LEAF_DEC]);
        const match = await matchAspLabelOrLeaf(
          labelUserEditedRef.current ? labelInput : RECORDED_I1_ASP_LEAF_HEX,
          leafSet,
        );
        if (cancelled) return;
        setApprovalResult({
          checked: true,
          approved: match.approved,
          leaf: match.approved ? RECORDED_I1_ASP_LEAF_DEC : 'Not present in recorded I1 LeanIMT leaf set',
          onchainRoot: RECORDED_I1_ASP_ROOT_HEX,
          setSize: 1,
        });
      }
    }
    void syncApprovalPreview();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, aspStatus]);

  const yieldCalc = useMemo(() => {
    try {
      const n = Number(depositAmount);
      if (!Number.isFinite(n) || n <= 0 || n > 1000) return null;
      return computeLocalYieldQuote(depositAmount, mode === 'bsc-mainnet-live' ? 0n : 10n);
    } catch {
      return null;
    }
  }, [depositAmount, mode]);

  const depositExceedsMainnetSoftCap =
    mode === 'bsc-mainnet-live' &&
    depositMode === 'native' &&
    Number(depositAmount) > MAINNET_SAFE_RECOMMENDED_MAX_BNB;

  // REAL Flow 1 Deposit Execution (`createTwofoldWallet` + `BrowserWorkerProver`)
  const handleExecuteDeposit = async () => {
    if (depositExceedsMainnetSoftCap && !mainnetSafetyAck) return;
    if (mode === 'fork-evidence') {
      setDepositLog({
        ok: true,
        text:
          depositMode === 'yield' && yieldCalc
            ? `[Offline Recorded Mode] Local ERC-4626 quote: ${depositAmount} BNB -> ${formatEther(yieldCalc.sharesOut)} ppWETH shares (0 RPC calls). Switch to BSC Testnet (Live) to execute a real on-chain deposit.`
            : `[Offline Recorded Mode] Switch to BSC Testnet (Live) or BSC Mainnet (0xbow Live) to prove and broadcast a real deposit.`,
      });
      return;
    }
    if (mode === 'bsc-mainnet-live' && !mainnetConnected) {
      setDepositLog({
        ok: false,
        text: 'Connect MetaMask on BSC Mainnet (Chain 56) first to sign and broadcast a real 0xbow mainnet deposit.',
      });
      return;
    }
    const engine = liveEngineRef.current;
    if (!engine) {
      setDepositLog({ ok: false, text: 'No active wallet session. Click New Ephemeral Wallet or Connect MetaMask.' });
      return;
    }
    setTxBusy('deposit');
    setDepositLog(null);
    try {
      const amountWei = parseEther(depositAmount);
      if (depositMode === 'yield') {
        const res = await engine.depositYield(amountWei);
        setLiveNotes([...res.notes]);
        labelUserEditedRef.current = true;
        setLabelInput(res.label);
        reportEgressStats();
        setDepositLog({
          ok: true,
          txHash: res.txHash,
          explorerUrl: res.explorerUrl,
          text: `Yield deposit confirmed on-chain! Shielded ${formatEther(res.shares)} yield shares (${res.notes.length} note(s) synced in mirror). Deposit label ${res.label.slice(0, 14)}… awaits next ASP batch.`,
        });
      } else {
        const res = await engine.depositNative(amountWei);
        setLiveNotes([...res.notes]);
        labelUserEditedRef.current = true;
        setLabelInput(res.label);
        reportEgressStats();
        setDepositLog({
          ok: true,
          txHash: res.txHash,
          explorerUrl: res.explorerUrl,
          text: `Deposit confirmed on-chain! Shielded ${formatEther(res.value)} ${nativeUnit} into PoolVault (${res.notes.length} note(s) synced via Local Chain Mirror). Label ${res.label.slice(0, 14)}… enters next ASP batch.`,
        });
      }
      if (walletAddress) {
        keystoreDirRef.current?.markRegistered(walletAddress, { source: 'session' });
        setKeystoreDirVersion((v) => v + 1);
      }
      if (walletAddress) {
        void readPublicWalletBalances(walletAddress, walletChainId)
          .then((bals) => {
            setPublicBalances({
              native: bals.native,
              secondary: bals.secondaryToken,
              secondarySymbol: bals.secondarySymbol,
            });
          })
          .catch(() => {});
      }
    } catch (err) {
      setDepositLog({
        ok: false,
        text: `Deposit failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setTxBusy(null);
    }
  };

  // Flow 2: Private Send & Stealth (Transfer + Stealth PR #10 + EIP-712 Invoice)
  // Default Flow 2 recipient to a Keystore-registered Chain-97 recipient address
  // instead of an unregistered random address (which SDK rejects with RecipientViewingKeyUnregistered).
  const [transferAmount, setTransferAmount] = useState('0.003');
  const [transferRecipient, setTransferRecipient] = useState<string>(CHAIN97_REGISTERED_RECIPIENT);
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
  const [transferPreview, setTransferPreview] = useState<{ text: string; txHash?: Hex; explorerUrl?: string; ok: boolean } | null>(null);
  const [labelReuseWarning, setLabelReuseWarning] = useState<string | null>(null);

  // Instant 0-RPC Keystore registration lookup as the user edits the recipient address
  const recipientKeystoreStatus = useMemo(
    () => keystoreDirRef.current!.lookup(transferRecipient),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [transferRecipient, keystoreDirVersion],
  );

  const shapeHistogram = useMemo(() => {
    const tracker = new ShapeTracker(shapeRecords);
    return tracker.histogram();
  }, [shapeRecords]);

  const [stealthUri, setStealthUri] = useState(() => freshRecipient.stealthMetaUri);
  const [stealthResult, setStealthResult] = useState<{
    stealthAddress: string;
    ephemeralPubKey: string;
    viewTag: string;
    schemeId: string;
    announcementHash: string;
    txHash?: Hex;
    explorerUrl?: string;
  } | null>(null);
  const [stealthError, setStealthError] = useState<string | null>(null);
  const [stealthAmount, setStealthAmount] = useState('0.0005');

  const [reqAmount, setReqAmount] = useState('0.001');
  const [reqMemo, setReqMemo] = useState('Milestone 2 design invoice #402');
  const [signedReq, setSignedReq] = useState<SignedPaymentRequest | null>(null);
  const [checkedLink, setCheckedLink] = useState<EncodedCheckedPaymentLink | null>(null);
  const [pastedPayLink, setPastedPayLink] = useState<string>(initialPaymentLink ?? '');
  const [linkPrecheck, setLinkPrecheck] = useState<CheckedPaymentLinkReport | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [verifyOutcome, setVerifyOutcome] = useState<{
    ok: boolean;
    message: string;
    verified?: VerifiedPaymentRequest;
  } | null>(null);

  const runLinkPrecheck = async (rawLink: string) => {
    if (!rawLink.trim()) {
      setLinkPrecheck(null);
      return;
    }
    const report = await precheckBrowserPaymentLink({
      input: rawLink,
      expectedChainId: activeProfile.chainId,
      expectedPoolAddress: activeProfile.deployment.poolVault,
      expectedKeystoreAddress: activeProfile.deployment.keystore,
    });
    setLinkPrecheck(report);
  };

  useEffect(() => {
    if (initialPaymentLink) {
      void runLinkPrecheck(initialPaymentLink);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPaymentLink]);

  const handleRegenerateRandomBob = () => {
    const next = generateFreshSessionRecipient();
    setFreshRecipient(next);
    setStealthUri(next.stealthMetaUri);
    setWithdrawRecipient(next.payoutAddress);
    setSwapRecipient(next.payoutAddress);
  };

  // Flow 3: Swap & Yield (RelaySwaps + ppUSDT Aave v3 preview)
  const [swapInputKind, setSwapInputKind] = useState<'native' | 'yield-unwrap'>('native');
  const [swapAmount, setSwapAmount] = useState('0.0026');
  const [swapRecipient, setSwapRecipient] = useState<string>(() => freshRecipient.payoutAddress);
  const [swapFullAck, setSwapFullAck] = useState(false);
  const [swapQuoteExpiresAt, setSwapQuoteExpiresAt] = useState<number>(() => Date.now() + 120_000);
  const [swapDecoded, setSwapDecoded] = useState<DecodedMockSwapCalldata | null>(null);
  const [swapPreview, setSwapPreview] = useState<{ text: string; txHash?: Hex; explorerUrl?: string; ok: boolean } | null>(null);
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

  // Flow 4: Withdraw & 5-Guard Privacy Shield + Snapshot k_eff Monitor
  // Default to standard relayed withdrawal because Flow 1 deposit already registers Keystore;
  // cold register-and-withdraw is reserved for unregistered recipients.
  const [withdrawKind, setWithdrawKind] = useState<'standard' | 'cold'>('standard');
  const [coldRegAck, setColdRegAck] = useState(false);
  const [withdrawAmount, setWithdrawAmount] = useState('0.0026');
  const [withdrawRecipient, setWithdrawRecipient] = useState<string>(() => freshRecipient.payoutAddress);
  const [exactRecipientPayout, setExactRecipientPayout] = useState(true);
  const [withdrawFullAck, setWithdrawFullAck] = useState(false);
  const [withdrawQuoteExpiresAt, setWithdrawQuoteExpiresAt] = useState<number>(() => Date.now() + 120_000);
  const [withdrawSummary, setWithdrawSummary] = useState<{ text: string; txHash?: Hex; explorerUrl?: string; ok: boolean } | null>(null);
  const [ragequitCommitment, setRagequitCommitment] = useState('');
  const [ragequitAck, setRagequitAck] = useState(false);
  const [ragequitResult, setRagequitResult] = useState<{ text: string; txHash?: Hex; explorerUrl?: string; ok: boolean } | null>(null);
  const [batchPlan, setBatchPlan] = useState<BatchWithdrawalPlan | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [holdMinutes, setHoldMinutes] = useState<number>(60);
  const [guardPoolSymbol, setGuardPoolSymbol] = useState<'BNB' | 'ppUSDT'>('BNB');
  const ragequitDetailsRef = useRef<HTMLDetailsElement | null>(null);
  const walletPanelRef = useRef<HTMLElement | null>(null);
  const walletHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const scrollOpIdRef = useRef(0);

  const focusWalletPanelAfterScroll = async (targetTab?: FlowTabId) => {
    const scrollId = ++scrollOpIdRef.current;
    const targetEl = walletPanelRef.current;
    if (!targetEl) return;
    await scrollIntoViewAsync(targetEl, { behavior: 'smooth', block: 'start' });
    if (scrollId !== scrollOpIdRef.current) return;
    const tabBtn = targetTab ? (document.getElementById(`pp-tab-${targetTab}`) as HTMLElement | null) : null;
    (tabBtn ?? walletHeadingRef.current)?.focus({ preventScroll: true });
  };

  const handleOpenWithdrawExit = () => {
    setActiveTab('withdraw');
    if (ragequitDetailsRef.current) {
      ragequitDetailsRef.current.open = true;
    }
    void focusWalletPanelAfterScroll('withdraw');
  };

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

  const bnbMainnetPool = useMemo(
    () => MAINNET_ANONYMITY_SNAPSHOT.byAsset.find((a) => a.symbol === 'BNB') ?? MAINNET_ANONYMITY_SNAPSHOT.byAsset[0]!,
    [],
  );
  const ppUsdtMainnetPool = useMemo(
    () => MAINNET_ANONYMITY_SNAPSHOT.byAsset.find((a) => a.symbol === 'ppUSDT') ?? MAINNET_ANONYMITY_SNAPSHOT.byAsset[1]!,
    [],
  );
  const selectedMainnetPool = guardPoolSymbol === 'BNB' ? bnbMainnetPool : ppUsdtMainnetPool;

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

  // Real-World Flow Presets (smooth-scroll + focus target flow; guides zero-balance users to 1-click live run)
  const applySalaryPreset = () => {
    const fresh = generateFreshSessionRecipient();
    setFreshRecipient(fresh);
    setWithdrawRecipient(fresh.payoutAddress);
    setWithdrawKind('standard');
    setHoldMinutes(60);
    if (shieldedTotalBnb > 0) {
      setWithdrawAmount((shieldedTotalBnb * 0.75).toFixed(4));
      setWalletNotice(
        'Private Salary Payout preset loaded in Flow 4: 75% non-exact split, fresh 0-nonce recipient, 60-min hold target, and standard relayed withdraw.',
      );
    } else {
      setWithdrawAmount(mode === 'bsc-mainnet-live' ? '0.015' : '0.0026');
      setWalletNotice(
        'Private Salary Payout preset loaded in Flow 4 (75% split · fresh 0-nonce recipient). Your shielded balance is currently 0.0000 — click "Send a Private Payment (Alice → Bob)" above for a full 1-click live run, or shield tBNB in Flow 1 first.',
      );
    }
    setWithdrawFullAck(false);
    setActiveTab('withdraw');
    void focusWalletPanelAfterScroll('withdraw');
  };

  const applyYieldPreset = () => {
    setDepositMode('yield');
    setActiveTab('swap');
    setPpUsdtPreviewAmt('10.5');
    setWalletNotice(
      shieldedTotalBnb > 0
        ? 'ppUSDT Yield preset loaded in Flow 3: local Aave v3 share calculator (0 RPC leaks) and Guard #5 exact-interest fingerprint protection ready.'
        : 'ppUSDT Yield preset loaded in Flow 3: preview local Aave v3 shares (0 RPC leaks) and Guard #5 protection now, or run the 1-click Alice → Bob live flow above to fund a shielded note.',
    );
    void focusWalletPanelAfterScroll('swap');
  };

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

  // REAL Flow 2 In-Pool Transfer Execution
  const handleExecuteTransfer = async () => {
    setLabelReuseWarning(null);
    if (activeNotes.length === 0) {
      setTransferPreview({
        ok: false,
        text: `No active shielded notes in this wallet (0.0000 ${nativeUnit}). Shield ${nativeUnit} in Flow 1 (or click "Send a Private Payment (Alice → Bob)" above) first.`,
      });
      return;
    }

    const avoidLabels = new Set<string>();
    for (const [otherRecip, labels] of usedLabelsByRecipient) {
      if (otherRecip.toLowerCase() !== transferRecipient.toLowerCase()) {
        for (const l of labels) avoidLabels.add(l);
      }
    }

    try {
      const targetWei = parseEther(transferAmount);
      const selected = selectNotesForSpend(activeNotes, NATIVE_ASSET_ADDRESS as Address, targetWei, {
        avoidLabels,
      });
      const reuseCheck = checkLabelReuseForRecipient(selected, transferRecipient, usedLabelsByRecipient);
      if (reuseCheck.warning) setLabelReuseWarning(reuseCheck.warning);

      if (mode === 'fork-evidence') {
        const totalIn = selected.reduce((acc, n) => acc + BigInt(n.value), 0n);
        const outputs = totalIn > targetWei ? 2 : 1;
        const distinctLabels = countDistinctLabels(selected);
        const shape = formatShape(selected.length, outputs);
        appendShapeRecord({
          at: new Date().toISOString(),
          kind: 'transfer',
          inputs: selected.length,
          outputs,
          shape,
          distinctLabels,
        });
        setTransferPreview({
          ok: true,
          text: `[Offline Recorded Mode] G8 selectNotesForSpend() chose ${selected.length} note(s) (${distinctLabels} label) -> circuit shape ${shape} for ${transferAmount} tBNB to ${transferRecipient}.`,
        });
        return;
      }

      if (mode === 'bsc-mainnet-live' && !mainnetConnected) {
        setTransferPreview({
          ok: false,
          text: 'Connect MetaMask on BSC Mainnet (Chain 56) first to prove and relay a live mainnet transfer.',
        });
        return;
      }
      const engine = liveEngineRef.current;
      if (!engine) {
        setTransferPreview({ ok: false, text: 'No active wallet session initialized.' });
        return;
      }

      setTxBusy('transfer');
      const res = await engine.transfer({
        to: transferRecipient as Address,
        amountWei: targetWei,
        inputCommitments: selected.map((n) => n.commitment as Hex),
      });
      setLiveNotes([...res.notes]);
      appendShapeRecord(res.shape);
      setUsedLabelsByRecipient((prev) => {
        const next = new Map(prev);
        const key = transferRecipient.toLowerCase();
        const existing = new Set(next.get(key) ?? []);
        for (const n of selected) existing.add(String(n.label).toLowerCase());
        next.set(key, existing);
        return next;
      });
      reportEgressStats();
      setTransferPreview({
        ok: true,
        txHash: res.txHash,
        explorerUrl: res.explorerUrl,
        text: `Private transfer confirmed via Relayer! Sent ${formatEther(res.amount)} ${nativeUnit} (shape ${res.shape.shape}, fee ${formatEther(BigInt(res.relayerFee))} ${nativeUnit}, 0 Keystore RPC leaks).`,
      });
    } catch (err) {
      setTransferPreview({
        ok: false,
        text: `Transfer failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setTxBusy(null);
    }
  };

  const handleOpenComplianceReceipt = async () => {
    if (abResult?.receipt) {
      onExportReceipt(abResult.receipt);
      return;
    }
    if (mode === 'fork-evidence') {
      const sample = await buildSampleComplianceReceipt();
      onExportReceipt(sample.receipt);
      return;
    }
    onOpenVerify?.();
  };

  // REAL Flow 3 Swap Execution
  const handleExecuteSwap = async () => {
    if (isSwapFullExit && !swapFullAck) return;
    if (swapQuoteRemainingSec === 0) return;

    if (mode === 'bsc-mainnet-live') {
      setSwapPreview({
        ok: true,
        text: `0xbow BSC Mainnet RelaySwaps (${BSC_MAINNET_READONLY_PROFILE.deployment.relaySwaps}) is live (swapsSupported=${String(relayerStatus?.swapsSupported ?? true)}, max 0.44 BNB). Connect MetaMask + active shielded notes or use packages/core scripts for mainnet swaps.`,
      });
      return;
    }

    try {
      const wei = parseEther(swapAmount);
      const mockRouter = LIVE_CHAIN97_DEPLOYMENT.contracts.mockRouter;
      const outputToken = LIVE_CHAIN97_DEPLOYMENT.contracts.mockErc20;
      const inputToken =
        swapInputKind === 'native'
          ? (NATIVE_ASSET_ADDRESS as Address)
          : LIVE_CHAIN97_DEPLOYMENT.contracts.yieldShare;

      // Always verify calldata locally via SwapLocalRpcInteractor decoder (0 RPC leaks)
      const provider = createChain97MockSwapQuoteProvider({ mockRouterAddress: mockRouter });
      const quote = await provider.getSwapQuote({
        fromChainId: 97,
        toChainId: 97,
        fromToken:
          swapInputKind === 'native'
            ? (NATIVE_ASSET_ADDRESS as Address)
            : LIVE_CHAIN97_DEPLOYMENT.contracts.mockWeth9,
        toToken: outputToken,
        amount: `0x${wei.toString(16)}` as Hex,
        amountType: 'from',
        fromAddress: LIVE_CHAIN97_DEPLOYMENT.contracts.poolVault,
        toAddress: swapRecipient as Address,
      });
      const decoded = decodeMockRouterCalldata(quote.transactionData as Hex);
      setSwapDecoded(decoded);

      if (mode === 'fork-evidence') {
        appendShapeRecord({
          at: new Date().toISOString(),
          kind: 'swap',
          inputs: 1,
          outputs: 1,
          shape: '1x1',
          distinctLabels: 1,
        });
        setSwapPreview({
          ok: true,
          text: `[Offline Recorded Mode] Verified MockRouter calldata locally (${decoded.fn}, 0 upstream RPC leaks). Switch to BSC Testnet (Live) with active shielded notes to broadcast a real RelaySwaps tx.`,
        });
        return;
      }

      if (activeNotes.length === 0) {
        setSwapPreview({
          ok: false,
          text: `Calldata verified locally (${decoded.fn}), but wallet has 0 active shielded notes. Shield tBNB in Flow 1 first to broadcast a live RelaySwaps tx.`,
        });
        return;
      }

      const engine = liveEngineRef.current;
      if (!engine) {
        setSwapPreview({ ok: false, text: 'No active wallet session initialized.' });
        return;
      }

      setTxBusy('swap');
      const res = await engine.withdrawAndSwap({
        recipient: swapRecipient as Address,
        amountWei: wei,
        outputToken,
        tokenId: inputToken,
      });
      setLiveNotes([...res.notes]);
      appendShapeRecord(res.shape);
      reportEgressStats();
      setSwapPreview({
        ok: true,
        txHash: res.txHash,
        explorerUrl: res.explorerUrl,
        text: `Private Swap confirmed on-chain via RelaySwaps! Swapped ${formatEther(res.netSwapAmount)} -> >= ${formatEther(res.minOutputAmount)} mUSD to ${res.recipient} (${res.localDecodedCalls} calldata checks answered locally, 0 RPC leaks).`,
      });
    } catch (err) {
      setSwapPreview({
        ok: false,
        text: `Swap failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setTxBusy(null);
    }
  };

  // REAL Flow 4 Withdrawal Execution
  const handleExecuteWithdraw = async () => {
    if (isWithdrawFullExit && !withdrawFullAck) return;
    if (withdrawQuoteRemainingSec === 0) return;

    if (mode === 'fork-evidence') {
      const totalDebited = exactRecipientPayout
        ? (withdrawNum + withdrawFeeEstimateBnb).toFixed(6)
        : withdrawNum.toFixed(6);
      const recipientNet = exactRecipientPayout
        ? withdrawNum.toFixed(6)
        : Math.max(0, withdrawNum - withdrawFeeEstimateBnb).toFixed(6);
      setWithdrawSummary({
        ok: true,
        text: `[Offline Recorded Mode] ${withdrawKind === 'cold' ? 'Cold atomic register-and-withdrawal' : 'Relayed withdrawal'} preview: ${withdrawRecipient} receives ${recipientNet} tBNB (total note spend ${totalDebited} tBNB incl. ${feeBps} bps fee).`,
      });
      return;
    }

    if (mode === 'bsc-mainnet-live' && !mainnetConnected) {
      setWithdrawSummary({
        ok: false,
        text: 'Connect MetaMask on BSC Mainnet (Chain 56) first to prove and relay a live mainnet withdrawal.',
      });
      return;
    }

    if (activeNotes.length === 0) {
      setWithdrawSummary({
        ok: false,
        text: `No active shielded notes in this wallet (0.0000 ${nativeUnit}). Shield funds in Flow 1 (or run the 1-Click Alice → Bob flow) first.`,
      });
      return;
    }

    const engine = liveEngineRef.current;
    if (!engine) {
      setWithdrawSummary({ ok: false, text: 'No active wallet session initialized.' });
      return;
    }

    setTxBusy('withdraw');
    setWithdrawSummary(null);
    try {
      const amountWei = parseEther(withdrawAmount);
      const res = await engine.withdraw({
        recipient: withdrawRecipient as Address,
        amountWei,
        cold: withdrawKind === 'cold',
      });
      setLiveNotes([...res.notes]);
      appendShapeRecord(res.shape);
      reportEgressStats();
      setWithdrawSummary({
        ok: true,
        txHash: res.txHash,
        explorerUrl: res.explorerUrl,
        text: `${withdrawKind === 'cold' ? 'Cold register-and-withdrawal' : 'Relayed withdrawal'} confirmed on-chain! Recipient ${res.recipient} received ${formatEther(res.amount)} ${nativeUnit} (fee ${formatEther(BigInt(res.relayerFee))} ${nativeUnit}, shape ${res.shape.shape}).`,
      });
    } catch (err) {
      setWithdrawSummary({
        ok: false,
        text: `Withdrawal failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setTxBusy(null);
    }
  };

  // REAL Ragequit Escape Hatch (W8 fix: gives Mainnet & Testnet depositors an in-browser exit for unapproved deposits)
  const handleExecuteRagequit = async () => {
    if (!ragequitAck) return;
    const commitment = ragequitCommitment.trim() as Hex;
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(commitment)) {
      setRagequitResult({ ok: false, text: 'Enter a valid 0x note commitment hex string.' });
      return;
    }
    if (mode === 'fork-evidence') {
      setRagequitResult({
        ok: true,
        text: '[Offline Recorded Mode] Switch to BSC Testnet (Live) or BSC Mainnet (MetaMask connected) to execute an owner-signed public ragequit.',
      });
      return;
    }
    if (mode === 'bsc-mainnet-live' && !mainnetConnected) {
      setRagequitResult({
        ok: false,
        text: 'Connect MetaMask on BSC Mainnet (Chain 56) first to sign a public ragequit transaction.',
      });
      return;
    }
    const engine = liveEngineRef.current;
    if (!engine) {
      setRagequitResult({ ok: false, text: 'No active wallet session initialized.' });
      return;
    }
    setTxBusy('ragequit');
    setRagequitResult(null);
    try {
      const res = await engine.ragequit(commitment as `0x${string}`);
      setLiveNotes([...res.notes]);
      reportEgressStats();
      setRagequitResult({
        ok: true,
        txHash: res.txHash,
        explorerUrl: res.explorerUrl,
        text: `Public ragequit confirmed on-chain for commitment ${res.commitment.slice(0, 14)}…. Funds returned to the originating depositor address.`,
      });
    } catch (err) {
      setRagequitResult({
        ok: false,
        text: `Ragequit failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setTxBusy(null);
    }
  };

  const handleDeriveOrExecuteStealth = async (broadcastLive: boolean) => {
    setStealthError(null);
    try {
      const recipient = parseStealthMetaUri(stealthUri);
      if (!broadcastLive || mode === 'fork-evidence') {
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
        return;
      }
      const engine = liveEngineRef.current;
      if (!engine || activeNotes.length === 0) {
        setStealthError('Shield funds first (active shielded balance > 0) to broadcast a live stealth relay-and-announce.');
        return;
      }
      setTxBusy('stealth');
      const res = await engine.stealthPay({
        recipient,
        amountWei: parseEther(stealthAmount),
        bindAnnouncement: false,
      });
      setLiveNotes([...res.notes]);
      appendShapeRecord(res.shape);
      reportEgressStats();
      setStealthResult({
        stealthAddress: res.stealthAddress,
        ephemeralPubKey: res.ephemeralPubKey,
        viewTag: res.metadata,
        schemeId: String(res.schemeId),
        announcementHash:
          res.announcementHash ??
          computeAnnouncementHash({
            schemeId: BigInt(res.schemeId),
            stealthAddress: res.stealthAddress,
            ephemeralPubKey: res.ephemeralPubKey,
            metadata: res.metadata,
          }),
        txHash: res.txHash,
        explorerUrl: res.explorerUrl,
      });
    } catch (err) {
      setStealthResult(null);
      setStealthError(err instanceof Error ? err.message : String(err));
    } finally {
      setTxBusy(null);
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
        chainId: activeProfile.chainId,
        keystoreAddress: activeProfile.deployment.keystore,
      });
      setSignedReq(signed);
      const baseUrl =
        typeof window !== 'undefined'
          ? `${window.location.origin}${window.location.pathname}`
          : 'https://twofold.sidecoo.com/';
      const encoded = encodeCheckedPaymentLink({
        signed,
        poolAddress: activeProfile.deployment.poolVault,
        baseUrl,
      });
      setCheckedLink(encoded);
      setPastedPayLink(encoded.url);
      await runLinkPrecheck(encoded.url);
    } catch (err) {
      setVerifyOutcome({ ok: false, message: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleCopyCheckedLink = async () => {
    if (!checkedLink) return;
    try {
      await navigator.clipboard.writeText(checkedLink.url);
      setCopyStatus('Copied Checked Payment Link (#pay=…&chk=…) to clipboard.');
    } catch {
      setCopyStatus('Clipboard unavailable — copy directly from the Checked Payment Link field below.');
    }
  };

  const handleSimulateTamperedLink = () => {
    if (!checkedLink) return;
    // Flip a character in the checksum to simulate link truncation / transit corruption
    const damaged = `${checkedLink.url.slice(0, -1)}${checkedLink.url.endsWith('a') ? 'b' : 'a'}`;
    setPastedPayLink(damaged);
    void runLinkPrecheck(damaged);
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
      const verified = await verifyDemoPaymentRequest(candidate, {
        expectedChainId: activeProfile.chainId,
        expectedKeystoreAddress: activeProfile.deployment.keystore,
      });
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
  const minSpendInput = mode === 'bsc-mainnet-live' ? '0.001' : '0.0002';

  const jumpToWalletFlow = (tab: FlowTabId, preset?: 'yield') => {
    if (preset === 'yield') {
      applyYieldPreset();
      return;
    }
    setActiveTab(tab);
    void focusWalletPanelAfterScroll(tab);
  };

  return (
    <div className="tabpanel-inner">
      {/* Layer 1: 15-Second Plain-English Consumer Hero + Live Testnet Faucet Capacity Readout */}
      <section className="panel hero-panel" aria-labelledby="hero-heading">
        <div className="hero-top">
          <div>
            <div className="hero-eyebrow" aria-label="Core privacy guarantees">
              <span className="badge badge--deposit">0xbow Privacy Pools v2 · BNB Chain</span>
              <span className="badge badge--neutral">0 Targeted Shielded-Pool RPCs</span>
              <span className="badge badge--neutral">Nym Mixnet IP Isolation (CLI)</span>
              <span className="badge badge--mainnet">5/5 Mainnet Verified · 2 Open 0xbow PRs + PR #10 Review</span>
            </div>
            <h2 id="hero-heading" className="hero-title">
              Private payments on BNB Chain. Prove only what you choose.
            </h2>
            <p className="panel-subtitle hero-lead">
              One non-custodial wallet to deposit, pay privately, withdraw with zero gas, swap via <code>RelaySwaps</code>, and earn Aave v3 <code>ppUSDT</code> yield — while proving a single payment in <code>/verify</code> without exposing your wallet.
            </p>
          </div>

          {/* 5 Plain-English Capabilities: What One Wallet Can Do Privately */}
          <div className="hero-capabilities" data-testid="hero-capabilities" aria-label="What one wallet can do privately">
            <button
              type="button"
              className="hero-cap-card"
              onClick={() => jumpToWalletFlow('deposit')}
            >
              <span className="hero-cap-title">1. Shielded Deposit</span>
              <span className="hero-cap-desc">
                Move BNB or USDT into a shared Privacy Pool with a local Groth16 proof.
              </span>
            </button>
            <button
              type="button"
              className="hero-cap-card"
              onClick={() => jumpToWalletFlow('send')}
            >
              <span className="hero-cap-title">2. Private In-Pool Transfer</span>
              <span className="hero-cap-desc">
                Pay anyone inside the pool and share a single-payment <code>/verify</code> receipt.
              </span>
            </button>
            <button
              type="button"
              className="hero-cap-card"
              onClick={() => jumpToWalletFlow('withdraw')}
            >
              <span className="hero-cap-title">3. 0-Gas Cold Withdrawal</span>
              <span className="hero-cap-desc">
                Claim to a fresh 0-nonce address via relayer so the recipient spends zero gas.
              </span>
            </button>
            <button
              type="button"
              className="hero-cap-card"
              onClick={() => jumpToWalletFlow('swap')}
            >
              <span className="hero-cap-title">4. Private Swap (RelaySwaps)</span>
              <span className="hero-cap-desc">
                Swap shielded funds into USDT on-chain without linking back to your deposit.
              </span>
            </button>
            <button
              type="button"
              className="hero-cap-card"
              onClick={() => jumpToWalletFlow('swap', 'yield')}
            >
              <span className="hero-cap-title">5. Aave v3 Private Yield</span>
              <span className="hero-cap-desc">
                Earn shielded <code>ppUSDT</code> yield while keeping your position unlinkable.
              </span>
            </button>
          </div>

          <div className="btn-row">
            <button
              type="button"
              className="btn btn--deposit btn--hero"
              disabled={abRunning}
              onClick={() => void handleRunAliceToBob()}
            >
              {abRunning
                ? 'Running Live Alice → Bob Payment…'
                : 'Send a Private Payment (Alice → Bob)'}
            </button>
            <button type="button" className="btn btn--spend" onClick={applySalaryPreset}>
              1-Click: Private Salary Payout
            </button>
            <button type="button" className="btn" onClick={applyYieldPreset}>
              1-Click: Spend ppUSDT Yield
            </button>
            <button
              type="button"
              className="btn"
              data-testid="hero-verify-mainnet-btn"
              onClick={() => onExportReceipt(PRELOADED_LIVE_MAINNET_RECEIPT)}
            >
              Verify Mainnet Receipt (4/4) ↗
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => (onOpenMainnetProofs ?? onOpenAuditEvidence)?.()}
            >
              5/5 Mainnet Proof &amp; 2 PRs ↗
            </button>
          </div>

          {/* Honest Live Chain-97 Testnet Faucet Capacity Readout */}
          {mode === 'bsc-testnet-live' && (
            <div
              className={`faucet-capacity faucet-capacity--${faucetCapacity?.state ?? 'checking'}`}
              data-testid="faucet-capacity-banner"
              role="status"
            >
              <div className="faucet-capacity-head">
                <div className="btn-row">
                  <span
                    className={`badge ${
                      faucetCapacity?.state === 'healthy'
                        ? 'badge--deposit'
                        : faucetCapacity?.state === 'empty' || faucetCapacity?.state === 'disabled'
                          ? 'badge--danger'
                          : 'badge--spend'
                    }`}
                    data-testid="faucet-capacity-badge"
                  >
                    {faucetCapacityBusy && !faucetCapacity
                      ? 'Checking Live Chain-97 Faucet Balance…'
                      : faucetCapacity?.state === 'healthy'
                        ? `Live Testnet Faucet Ready · ~${faucetCapacity.supportedRuns} Sponsored Runs`
                        : faucetCapacity?.state === 'low'
                          ? `Low Testnet Faucet Capacity · ~${faucetCapacity.supportedRuns} Run${faucetCapacity.supportedRuns === 1 ? '' : 's'} Left`
                          : faucetCapacity?.state === 'empty'
                            ? 'Degraded · Testnet Faucet Empty (0 Sponsored Runs)'
                            : faucetCapacity?.state === 'disabled'
                              ? 'Degraded · Testnet Faucet Disabled (0 Sponsored Runs)'
                              : 'Degraded · Testnet Faucet RPC Unverified'}
                  </span>
                  {faucetCapacity && faucetCapacity.faucetBalanceWei !== null && (
                    <span className="field-hint mono" data-testid="faucet-balance-readout">
                      Faucet {Number(formatEther(faucetCapacity.faucetBalanceWei)).toFixed(4)} tBNB (
                      {Number(formatEther(faucetCapacity.dripWei)).toFixed(3)} tBNB/run)
                      {faucetCapacity.relayerBalanceWei !== null
                        ? ` · Relayer ${Number(formatEther(faucetCapacity.relayerBalanceWei)).toFixed(4)} tBNB`
                        : ''}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="btn btn--compact"
                  disabled={faucetCapacityBusy}
                  onClick={() => void handleRefreshFaucetCapacity()}
                >
                  {faucetCapacityBusy ? 'Checking…' : 'Refresh Capacity'}
                </button>
              </div>
              <p className="faucet-capacity-note" data-testid="faucet-capacity-notice">
                {faucetCapacity
                  ? faucetCapacity.notice
                  : 'Querying live Chain-97 faucet & relayer tBNB balances before estimating sponsored test runs (0 user RPC reads).'}
              </p>
            </div>
          )}
        </div>

        {/* Live Alice -> Bob Step-by-Step Progress & Side-by-Side Comparison */}
        {(abRunning || abSteps.length > 0 || abError || abResult) && (
          <div className="ctx-card ctx-card--deposit mt-sm">
            <div className="btn-row">
              <span className="badge badge--deposit">
                Live Zero-MetaMask Chain-97 Closed Loop (2-min ASP Batch + Web Worker Proofs)
              </span>
              <span className="badge badge--neutral">
                Fresh CSPRNG Alice, Bob &amp; 0-Nonce Payout
              </span>
              {abResult && (
                <span className="badge badge--deposit mono">
                  Measured: {(abResult.elapsedMs / 1000).toFixed(1)}s
                </span>
              )}
              {abRunning && (
                <button
                  type="button"
                  className="btn btn--danger"
                  onClick={() => abAbortRef.current?.abort()}
                >
                  Cancel
                </button>
              )}
            </div>

            {abSteps.length > 0 && (
              <ul className="receipt-steps">
                {abSteps.map((s) => (
                  <li key={s.stage} className="receipt-step receipt-step--ok">
                    <div>
                      <strong className="mono">{s.stage.toUpperCase()}</strong> — {s.message}
                      {s.txHash && s.explorerUrl && (
                        <div className="field-hint mono">
                          <a href={s.explorerUrl} target="_blank" rel="noopener noreferrer">
                            {s.txHash} ↗
                          </a>
                        </div>
                      )}
                    </div>
                    <span className="badge badge--deposit">
                      {s.stage === 'done' ? 'DONE' : s.txHash ? 'ON-CHAIN' : 'LIVE'}
                    </span>
                  </li>
                ))}
              </ul>
            )}

            {abRunning && !abResult && (
              <div className="callout callout--deposit mt-sm" role="note" data-testid="ab-wait-mainnet-proof">
                <strong>While Chain-97 proving &amp; ASP batching run — inspect our live verified BSC Mainnet (Chain 56) receipt:</strong>{' '}
                In-pool transfer{' '}
                <a
                  href={PRELOADED_LIVE_MAINNET_RECEIPT.payment.explorerUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mono"
                >
                  {MAINNET_5OF5_PROOF.transferTxHash.slice(0, 14)}…{MAINNET_5OF5_PROOF.transferTxHash.slice(-6)} ↗
                </a>{' '}
                (block <span className="mono">{MAINNET_5OF5_PROOF.transferBlock.toLocaleString()}</span> ·{' '}
                <strong>{MAINNET_5OF5_PROOF.transferAmountBnb}</strong> shielded, commitment{' '}
                <code className="mono">{MAINNET_5OF5_PROOF.transferCommitment.slice(0, 14)}…</code> · 0 targeted RPC reads).{' '}
                <a href="/verify" target="_blank" rel="noopener noreferrer">
                  Auto-verify 4/4 on-chain in /verify (new tab) ↗
                </a>
              </div>
            )}

            {abError && (
              <div className="callout callout--danger" role="alert">
                <strong>Live Alice → Bob stopped:</strong> {abError}
              </div>
            )}

            {abResult && (
              <div className="grid-2 mt-sm">
                <div className="ctx-card">
                  <span className="badge badge--neutral">BscScan Public Chain View (Observer)</span>
                  <dl className="kv-list">
                    <dt>In-Pool Transfer Tx</dt>
                    <dd className="mono">
                      <a href={explorerTxUrl(97, abResult.transferTxHash)} target="_blank" rel="noopener noreferrer">
                        {abResult.transferTxHash.slice(0, 18)}… ↗
                      </a>
                    </dd>
                    <dt>Visible Sender / Amount</dt>
                    <dd className="mono">Hidden (tx.from = Relayer · fee {formatEther(BigInt(abResult.transferRelayerFeeWei))} tBNB)</dd>
                    <dt>Bob Cold Withdraw</dt>
                    <dd className="mono">
                      <a href={explorerTxUrl(97, abResult.withdrawTxHash)} target="_blank" rel="noopener noreferrer">
                        {abResult.withdrawTxHash.slice(0, 18)}… ↗
                      </a>
                    </dd>
                    <dt>Fresh Payout Address</dt>
                    <dd className="mono">
                      {abResult.freshPayoutAddress.slice(0, 14)}… (fresh CSPRNG nonce 0 · withdrawal receipt confirmed {formatEther(abResult.freshPayoutBalanceAfterWei)} tBNB · 0 recipient RPC reads)
                    </dd>
                  </dl>
                </div>

                <div className="ctx-card ctx-card--deposit">
                  <span className="badge badge--deposit">Bob &amp; Auditor Selective-Disclosure View</span>
                  <dl className="kv-list">
                    <dt>Private Payment Received</dt>
                    <dd className="mono">{abResult.transferAmountBnb} tBNB → {abResult.bobAddress.slice(0, 14)}…</dd>
                    <dt>Mirror Requests / Leaks</dt>
                    <dd className="mono">
                      {abResult.totalMirrorRequests} bulk calls · <strong>{abResult.targetedPoolRpcReads} targeted pool RPC leaks</strong>
                    </dd>
                    <dt>Real Compliance Receipt</dt>
                    <dd>
                      {abResult.receipt ? (
                        <button
                          type="button"
                          className="btn btn--deposit"
                          onClick={() => onExportReceipt(abResult.receipt!)}
                        >
                          Verify Real On-Chain Receipt in /verify ↗
                        </button>
                      ) : (
                        'Transfer completed on-chain'
                      )}
                    </dd>
                  </dl>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Layer 2 (Collapsible): Two Views of One Live BSC Mainnet Payment */}
        <details className="disclosure-card mt-sm" data-testid="hero-dual-view-mainnet">
          <summary>
            <span>
              Two Views of One Live BSC Mainnet Payment · <strong className="mono">{MAINNET_5OF5_PROOF.transferAmountBnb}</strong> · Block{' '}
              <span className="mono">{MAINNET_5OF5_PROOF.transferBlock.toLocaleString()}</span> · 4/4 Verified On-Chain
            </span>
          </summary>
          <div className="disclosure-body">
            <div className="dual-view-grid">
              <article className="dual-view-card dual-view-card--observer" aria-label="What BscScan sees on BSC Mainnet">
                <header>
                  <span className="badge badge--neutral">What BscScan Sees (Public Observer)</span>
                  <span className="field-hint mono">Chain 56 · Relayed</span>
                </header>
                <dl className="kv-list">
                  <dt>Mainnet Tx</dt>
                  <dd className="mono">
                    <a
                      href={PRELOADED_LIVE_MAINNET_RECEIPT.payment.explorerUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {MAINNET_5OF5_PROOF.transferTxHash.slice(0, 16)}…{MAINNET_5OF5_PROOF.transferTxHash.slice(-6)} ↗
                    </a>
                  </dd>
                  <dt>tx.from (Gas Payer)</dt>
                  <dd className="mono">
                    {MAINNET_5OF5_PROOF.relayerSender.slice(0, 12)}…{MAINNET_5OF5_PROOF.relayerSender.slice(-4)} (0xbow Relayer)
                  </dd>
                  <dt>Shielded Commitment</dt>
                  <dd className="mono">
                    {MAINNET_5OF5_PROOF.transferCommitment.slice(0, 18)}…{MAINNET_5OF5_PROOF.transferCommitment.slice(-6)}
                  </dd>
                  <dt>Alice / Bob / Amount</dt>
                  <dd>
                    <strong>Zero link to Alice or Bob</strong> — amount hidden (only{' '}
                    <span className="mono">{MAINNET_5OF5_PROOF.transferRelayerFeeBnb}</span> relayer fee visible)
                  </dd>
                </dl>
                <footer>
                  <a
                    href={PRELOADED_LIVE_MAINNET_RECEIPT.payment.explorerUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn"
                  >
                    Inspect Raw Tx on BscScan ↗
                  </a>
                </footer>
              </article>

              <article className="dual-view-card dual-view-card--auditor" aria-label="What the selective-disclosure receipt reveals">
                <header>
                  <span className="badge badge--deposit">Selective-Disclosure Receipt (Auditor)</span>
                  <span className="badge badge--deposit">4/4 Verified On-Chain</span>
                </header>
                <dl className="kv-list">
                  <dt>Verified Amount</dt>
                  <dd className="mono">
                    <strong>{MAINNET_5OF5_PROOF.transferAmountBnb}</strong> · Official PoolVault <code>0x0Eb4…97ed</code>
                  </dd>
                  <dt>Recipient / Block</dt>
                  <dd className="mono">
                    {MAINNET_5OF5_PROOF.transferRecipient.slice(0, 12)}…{MAINNET_5OF5_PROOF.transferRecipient.slice(-4)} · blk{' '}
                    {MAINNET_5OF5_PROOF.transferBlock.toLocaleString()} ({MAINNET_5OF5_PROOF.transferTimestampIso})
                  </dd>
                  <dt>Poseidon Preimage</dt>
                  <dd>
                    Recomputes exact on-chain commitment locally · <strong>0 viewing keys shared</strong>
                  </dd>
                  <dt>RPC Privacy</dt>
                  <dd>
                    <strong>0 targeted pool reads</strong> (verified against live 0xbow bulk EventSnapshot)
                  </dd>
                </dl>
                <footer>
                  <button
                    type="button"
                    className="btn btn--deposit"
                    onClick={() => onExportReceipt(PRELOADED_LIVE_MAINNET_RECEIPT)}
                  >
                    Verify This BSC Mainnet Receipt in /verify (4/4) ↗
                  </button>
                </footer>
              </article>
            </div>
          </div>
        </details>

        {/* For Privacy Pools Judges (Collapsed by Default to One Crisp Line) */}
        <details className="disclosure-card mt-sm" data-testid="judge-proof-map">
          <summary>
            <span>Mainnet 5/5 · 0 targeted pool reads · Forge-a-proof lab</span>
          </summary>
          <div className="disclosure-body">
            <div className="judge-grid">
              <div className="judge-row">
                <span className="badge badge--deposit">30% Usefulness</span>
                <span>
                  1-Click live Alice→Bob private payment, Private Salary &amp; <code>ppUSDT</code> yield presets, opt-in{' '}
                  <strong>BSC Mainnet (0xbow Live)</strong> MetaMask support, and live Mainnet <code>/verify</code> receipts.
                </span>
              </div>
              <div className="judge-row">
                <span className="badge badge--deposit">25% v2 Features (5/5 BSC Mainnet · 5/5 Chain 97)</span>
                <span>
                  Official 0xbow Mainnet 5/5:{' '}
                  <a href={`https://bscscan.com/tx/${MAINNET_5OF5_PROOF.depositTxHash}`} target="_blank" rel="noopener noreferrer">
                    Deposit ↗
                  </a>{' '}
                  ·{' '}
                  <a href={`https://bscscan.com/tx/${MAINNET_5OF5_PROOF.transferTxHash}`} target="_blank" rel="noopener noreferrer">
                    In-Pool Transfer ↗
                  </a>{' '}
                  ·{' '}
                  <a href={`https://bscscan.com/tx/${MAINNET_5OF5_PROOF.coldWithdrawTxHash}`} target="_blank" rel="noopener noreferrer">
                    Cold Withdraw ↗
                  </a>{' '}
                  ·{' '}
                  <a href={`https://bscscan.com/tx/${MAINNET_5OF5_PROOF.relaySwapTxHash}`} target="_blank" rel="noopener noreferrer">
                    RelaySwaps ({MAINNET_5OF5_PROOF.relaySwapOutputUsdt}) ↗
                  </a>{' '}
                  ·{' '}
                  <a href={`https://bscscan.com/tx/${MAINNET_YIELD_STEALTH_PROOF.yieldDepositTxHash}`} target="_blank" rel="noopener noreferrer">
                    ppUSDT Yield ↗
                  </a>{' '}
                  ·{' '}
                  <a href={`https://bscscan.com/tx/${MAINNET_YIELD_STEALTH_PROOF.stealthWithdrawTxHash}`} target="_blank" rel="noopener noreferrer">
                    ERC-5564 Stealth ↗
                  </a>{' '}
                  + Chain-97 Dual-Verifier Lab.
                </span>
              </div>
              <div className="judge-row">
                <span className="badge badge--spend">20% UX</span>
                <span>
                  Zero-MetaMask ephemeral wallet + 0.005 tBNB faucet (waits for receipt) + preloaded BSC Mainnet <code>/verify</code> + non-blocking Web Worker Groth16 progress bar.
                </span>
              </div>
              <div className="judge-row">
                <span className="badge badge--mainnet">15% Privacy</span>
                <span>
                  0 targeted shielded-pool RPC reads (vs 49–53 SDK baseline), Chain-97 live verification of external PR #10 (open) 160B binding (4/4 reverts ·{' '}
                  <a href={PR10_LIVE_PROOF.authorReviewUrl} target="_blank" rel="noopener noreferrer">
                    <strong>independently checked by PR #10&apos;s author ({PR10_LIVE_PROOF.authorReviewAuthor}) ↗</strong>
                  </a>
                  ), 5-Guard Shield,{' '}
                  {onOpenVerify ? (
                    <button type="button" className="link-btn" onClick={onOpenVerify}>
                      Open /verify Attack Lab &amp; Forge-a-Proof ↗
                    </button>
                  ) : null}
                </span>
              </div>
              <div className="judge-row">
                <span className="badge badge--neutral">10% Execution</span>
                <span>
                  Aligned with <strong>@0xprivacypools v1.10.1</strong> &amp; <strong>Dec 31 PQAI / Oxide TEE readiness</strong>, 2 open upstream 0xbow PRs (
                  <a href={PR10_LIVE_PROOF.upstreamPr15Url} target="_blank" rel="noopener noreferrer">
                    PR #15 (open · Audit #011 fix) ↗
                  </a>{' '}
                  ·{' '}
                  <a href={PR10_LIVE_PROOF.upstreamPr13Url} target="_blank" rel="noopener noreferrer">
                    PR #13 (open) ↗
                  </a>
                  ) + independent review on external PR #10, self-operated Oracle ASP &amp; Relayer,{' '}
                  {onOpenAuditEvidence ? (
                    <button type="button" className="link-btn" onClick={onOpenAuditEvidence}>
                      Open Live Mainnet Monitor ({MAINNET_ANONYMITY_SNAPSHOT.inPoolTransfers} In-Pool Txs) ↗
                    </button>
                  ) : null}
                </span>
              </div>
            </div>
            <div className="callout callout--deposit mt-sm" role="note">
              <strong>Independent Check (2026-12-30):</strong> Independently checked by PR #10&apos;s author (<code>{PR10_LIVE_PROOF.authorReviewAuthor}</code>), an external contributor and fellow entrant — verified Twofold&apos;s Chain-97 Sourcify{' '}
              <code>exact_match</code> deployment (<code>0x81f4…84e5</code>), 160B calldata trailing hash{' '}
              <code>0xe3e4…43db</code>, and fail-closed client rule (external PR #10 open; our open upstream PRs: #15, #13):{' '}
              <a href={PR10_LIVE_PROOF.authorReviewUrl} target="_blank" rel="noopener noreferrer">
                Read comment on 0xbow-io/privacy-pools-v2-monorepo#10 ↗
              </a>
            </div>
          </div>
        </details>
      </section>

      {/* Main Interactive Privacy Pools v2 Wallet Panel */}
      <section ref={walletPanelRef} className="panel" aria-labelledby="pp-panel-heading">
        <div className="panel-header">
          <div>
            <h2 id="pp-panel-heading" ref={walletHeadingRef} tabIndex={-1} className="panel-title">
              Privacy Pools v2 Wallet — Live Shielded Execution
            </h2>
            <p className="panel-subtitle">
              Real <code>createTwofoldWallet</code> + Web Worker Groth16 proving across Deposit, Private Send, Swap &amp; Earn, and Withdraw — synced via root-verified Local Chain Mirror.
            </p>
          </div>
          {mode !== 'fork-evidence' && (
            <div className="ribbon-group">
              <button
                type="button"
                className="btn"
                disabled={syncBusy || !isLiveWritable}
                onClick={() => void handleSyncLiveNotes()}
              >
                {syncBusy ? 'Syncing Mirror…' : 'Sync Shielded Notes'}
              </button>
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
              Public Wallet ({mode === 'bsc-testnet-live' ? (walletKind === 'metamask' ? 'MetaMask · 97' : 'Ephemeral · 97') : mode === 'bsc-mainnet-live' ? (mainnetConnected ? 'MetaMask · 56' : 'Mainnet Read-Only') : 'Offline Snapshot'})
            </span>
            <span className="wallet-strip-val mono">
              {mode === 'fork-evidence' ? '0.1500 tBNB' : `${publicBalances.native} ${nativeUnit}`}
            </span>
            <span className="field-hint mono">
              {mode !== 'fork-evidence'
                ? walletAddress
                  ? `${walletAddress.slice(0, 10)}…${walletAddress.slice(-6)} · ${publicBalances.secondary} ${publicBalances.secondarySymbol}`
                  : mode === 'bsc-mainnet-live'
                    ? 'Connect MetaMask for opt-in Chain 56'
                    : 'Session wiped'
                : 'Recorded I1 Fork Snapshot'}
            </span>
          </div>

          <div className="wallet-strip-cell">
            <span className="wallet-strip-label">
              {mode === 'fork-evidence'
                ? 'Shielded Pool Balance (Recorded I1)'
                : 'Shielded Pool Balance (Private)'}
            </span>
            <span className="wallet-strip-val mono" data-testid="shielded-balance">
              {shieldedTotalBnb.toFixed(4)} {nativeUnit}
            </span>
            <span className="field-hint" data-testid="active-notes-count">
              {mode === 'fork-evidence'
                ? `${activeNotes.length} recorded I1 note(s) · G8 single-label default`
                : activeNotes.length > 0
                  ? `${activeNotes.length} active note(s) · synced from Local Chain Mirror`
                  : `0 active note(s) · Shield ${nativeUnit} to create private notes`}
            </span>
          </div>

          <div className="wallet-strip-cell">
            <span className="wallet-strip-label">ASP Association Set</span>
            <span className="wallet-strip-val mono">
              {mode === 'bsc-mainnet-live'
                ? `${MAINNET_AUDIT.aspLeavesCount}+ leaves (0xbow)`
                : aspStatus?.online
                  ? `${aspStatus.leafCount} approved`
                  : formatCountdown(aspStatus?.nextBatchAt ?? null, nowMs, aspStatus?.batchIntervalSeconds)}
            </span>
            <span className="field-hint">
              {mode === 'bsc-mainnet-live'
                ? 'Official 0xbow ASP (api-v2.0xbow.io)'
                : aspStatus?.online
                  ? `Next batch ${formatCountdown(aspStatus.nextBatchAt, nowMs, aspStatus.batchIntervalSeconds)} · ${aspStatus.pendingCount} pending`
                  : 'Root-verified locally (/labels = 404)'}
            </span>
          </div>

          <div className="wallet-strip-cell">
            <span className="wallet-strip-label">Relayer &amp; ZK Prover</span>
            <span className="wallet-strip-val mono">
              {relayerStatus?.online
                ? `${feeBps} bps + 21k wei`
                : relayerStatus?.rateLimited
                  ? `Busy — retry in ${relayerStatus.retryAfterSec ?? 5}s`
                  : 'Degraded / Offline'}
            </span>
            <span className="field-hint">
              {proving.phase === 'idle' ? 'Web Worker Ready · 6 Circuits Pinned' : proving.phase}
            </span>
          </div>
        </div>

        {/* Portfolio Local 6x Privacy Points Estimator (Collapsed by Default — Pre-Oxide Guidance) */}
        <details className="disclosure-card mt-sm" data-testid="points-estimator-disclosure">
          <summary>
            <span>
              Privacy Points Estimator ({privacyPointsEstimate.currentTier.multiplier}x Early Rate ·{' '}
              <strong className="mono">{privacyPointsEstimate.totalEstimatedPoints.toLocaleString('en-US')} pts</strong> ·{' '}
              Pre-Oxide: avoid parking long-term funds solely for points)
            </span>
          </summary>
          <div className="disclosure-body">
            <div className="callout callout--spend mb-sm" role="note">
              <strong>Pre-Oxide: avoid parking long-term funds solely for points.</strong> Until Oxide TEE co-verification activates on BSC Mainnet PoolVault, prefer short-lived shield → transfer / swap / payout flows over long-term idle vault parking.
            </div>
            <div className="btn-row mb-sm">
              <span className="badge badge--deposit">Local Formula Estimate</span>
              <span className="badge badge--mainnet">{privacyPointsEstimate.currentTier.label}</span>
              <span className="badge badge--neutral">0 External API Calls · Computed On-Device</span>
              {activeNotes.length === 0 && (
                <span className="badge badge--spend">Previewing $1,000 Example (0 Active Notes)</span>
              )}
            </div>
            <div className="grid-2">
              <div className="tabpanel-inner">
                <div className="field">
                  <label htmlFor="pts-days">
                    Shielded Hold Duration: <strong className="mono">{pointsHoldDays} day(s)</strong>
                  </label>
                  <input
                    id="pts-days"
                    type="range"
                    min={1}
                    max={180}
                    step={1}
                    value={pointsHoldDays}
                    onChange={(e) => setPointsHoldDays(Number(e.target.value))}
                  />
                </div>
                <div className="field">
                  <label htmlFor="pts-ref-usd">Local Reference {nativeUnit} Price (USD · Never Fetched Externally)</label>
                  <input
                    id="pts-ref-usd"
                    type="number"
                    min={1}
                    max={100000}
                    step={10}
                    value={pointsRefBnbUsd}
                    onChange={(e) => setPointsRefBnbUsd(Number(e.target.value))}
                  />
                </div>
                <div className="btn-row" role="group" aria-label="Privacy Pools v2 TVL tier">
                  {PRIVACY_POINTS_TIERS.map((t) => {
                    const representativeTvl =
                      t.id === 'early-6x'
                        ? 4_500_000
                        : t.id === 'growth-4x'
                          ? 25_000_000
                          : t.id === 'scale-2x'
                            ? 75_000_000
                            : 150_000_000;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        className={`btn ${privacyPointsEstimate.currentTier.id === t.id ? 'btn--deposit' : ''}`}
                        aria-pressed={privacyPointsEstimate.currentTier.id === t.id}
                        onClick={() => setPointsTvlUsd(representativeTvl)}
                      >
                        {t.multiplier}x
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="ctx-card ctx-card--deposit">
                <dl className="kv-list">
                  <dt>Estimated Points ({pointsHoldDays}d)</dt>
                  <dd className="mono" data-testid="points-total">
                    <strong>{privacyPointsEstimate.totalEstimatedPoints.toLocaleString('en-US')} pts</strong>
                  </dd>
                  <dt>Daily Rate</dt>
                  <dd className="mono">
                    {privacyPointsEstimate.dailyPointsRate.toLocaleString('en-US')} pts / day ({privacyPointsEstimate.currentTier.multiplier} pts / $1 / day)
                  </dd>
                  <dt>Basis ({activeNotes.length > 0 ? `${activeNotes.length} local note(s)` : '$1,000 example'})</dt>
                  <dd className="mono">${privacyPointsEstimate.totalShieldedUsd.toLocaleString('en-US')} shielded</dd>
                </dl>
                <p className="field-hint mt-sm">{privacyPointsEstimate.privacyNotice}</p>
              </div>
            </div>
          </div>
        </details>

        {/* Live Wallet Controls */}
        {mode === 'bsc-testnet-live' && (
          <div className="btn-row my-sm">
            <button
              type="button"
              className="btn btn--deposit"
              disabled={faucetBusy || !walletAddress}
              onClick={() => void handleClaimFaucet()}
            >
              {faucetBusy ? 'Claiming & Confirming tBNB…' : '1-Click Free Testnet tBNB (0.005 tBNB)'}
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
              onClick={() => void handleConnectMetaMask(97)}
            >
              Connect MetaMask (Chain 97)
            </button>
            <button
              type="button"
              className="btn"
              disabled={!walletAddress}
              onClick={() => void handleRefreshPublicBalance()}
            >
              Refresh Public Gas Balance
            </button>
          </div>
        )}

        {mode === 'bsc-mainnet-live' && (
          <div className="btn-row my-sm">
            <button
              type="button"
              className="btn btn--deposit"
              onClick={() => void handleConnectMetaMask(56)}
            >
              {mainnetConnected ? 'Reconnect MetaMask (Chain 56)' : 'Connect MetaMask (BSC Mainnet · 0xbow Live)'}
            </button>
            {!relayerStatus?.online && (
              <span className="badge badge--danger">
                v2.fastrelay.xyz unreachable — Mainnet read-only / direct deposit fallback
              </span>
            )}
            <span className="badge badge--mainnet">
              Official 0xbow Pool 0x0Eb4…97ed · Recommended single-tx cap &le; {MAINNET_SAFE_RECOMMENDED_MAX_BNB} BNB
            </span>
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
                Native {nativeUnit} Pool
              </button>
              <button
                type="button"
                className={`btn ${depositMode === 'yield' ? 'btn--deposit' : ''}`}
                aria-pressed={depositMode === 'yield'}
                onClick={() => setDepositMode('yield')}
              >
                {mode === 'bsc-mainnet-live'
                  ? 'Yield Pool (USDT → ppUSDT · Aave v3)'
                  : 'Yield Pool (tBNB → ppWETH · Simulated Local ERC-4626)'}
              </button>
              <span className="badge badge--neutral">112/112 Fork Math Match · 0 Amount RPC Leaks</span>
            </div>

            <div className="grid-2">
              <form
                className="tabpanel-inner"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleExecuteDeposit();
                }}
              >
                <div className="field">
                  <label htmlFor="dep-amt">
                    Deposit Amount ({depositMode === 'yield' && mode === 'bsc-mainnet-live' ? 'USDT' : nativeUnit})
                  </label>
                  <span id="dep-amt-hint" className="field-hint">
                    {mode === 'bsc-mainnet-live'
                      ? `0xbow BSC Mainnet minimum: 0.02 BNB / 10 USDT (recommended browser cap <= ${MAINNET_SAFE_RECOMMENDED_MAX_BNB} BNB)`
                      : 'BSC Testnet default 0.004 tBNB (min 0.001 tBNB; faucet drips 0.005 tBNB)'}
                  </span>
                  <input
                    id="dep-amt"
                    type="number"
                    step="any"
                    min={mode === 'bsc-mainnet-live' ? '0.02' : '0.001'}
                    max="100"
                    required
                    value={depositAmount}
                    aria-describedby="dep-amt-hint"
                    data-error="dep-amt-err"
                    onChange={(e) => {
                      setDepositAmount(e.target.value);
                      setMainnetSafetyAck(false);
                    }}
                  />
                  <div id="dep-amt-err" className="error-msg">
                    <span role="img" aria-label="Error">✕</span> Enter a valid deposit amount above pool minimum.
                  </div>
                </div>

                {depositExceedsMainnetSoftCap && (
                  <div className="warning-box" role="alert">
                    <strong>Mainnet Small-Amount Safety Prompt (&gt; {MAINNET_SAFE_RECOMMENDED_MAX_BNB} BNB):</strong>
                    <span>
                      Browser Mainnet mode is opt-in and non-custodial. Start with &le; {MAINNET_SAFE_RECOMMENDED_MAX_BNB} BNB on real funds.
                    </span>
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={mainnetSafetyAck}
                        onChange={(e) => setMainnetSafetyAck(e.target.checked)}
                      />
                      <span>I understand this signs a real BSC Mainnet transaction above {MAINNET_SAFE_RECOMMENDED_MAX_BNB} BNB.</span>
                    </label>
                  </div>
                )}

                {depositMode === 'yield' && yieldCalc && (
                  <div className="callout callout--deposit">
                    <strong>Local ERC-4626 / PPRouter Math (0 Amount RPC Leaks):</strong>{' '}
                    {formatEther(yieldCalc.depositWei)} →{' '}
                    <span className="mono">
                      {formatEther(yieldCalc.sharesOut)} {mode === 'bsc-mainnet-live' ? 'ppUSDT' : 'ppWETH'}
                    </span>{' '}
                    ({LOCAL_YIELD_SELECTORS.size} yield selectors + <code>allowance</code> answered locally).
                  </div>
                )}

                <div className="btn-row">
                  <button
                    type="submit"
                    className="btn btn--deposit"
                    disabled={txBusy !== null || (depositExceedsMainnetSoftCap && !mainnetSafetyAck)}
                  >
                    {txBusy === 'deposit'
                      ? 'Proving & Broadcasting Deposit…'
                      : depositMode === 'yield'
                        ? mode === 'bsc-mainnet-live'
                          ? 'Shield into Yield Pool (ppUSDT)'
                          : 'Shield into Yield Pool (ppWETH)'
                        : `Shield Native ${nativeUnit} into Pool`}
                  </button>
                </div>
                {depositLog && (
                  <div className={`callout ${depositLog.ok ? 'callout--deposit' : 'callout--danger'}`} role="status">
                    <div>{depositLog.text}</div>
                    {depositLog.txHash && depositLog.explorerUrl && (
                      <div className="mono mt-sm">
                        <a href={depositLog.explorerUrl} target="_blank" rel="noopener noreferrer">
                          View on BscScan: {depositLog.txHash} ↗
                        </a>
                      </div>
                    )}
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
                  <dd>R1 &ge;15 confs · R2 public denylist · R3 minAmount · {formatBatchCadence(aspStatus)}</dd>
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
                    if (mode !== 'fork-evidence') {
                      setAspCheckBusy(true);
                      try {
                        const liveLeaves =
                          mode === 'bsc-mainnet-live'
                            ? await fetchLiveAspLeaves(BSC_MAINNET_READONLY_PROFILE.aspUrl, 56)
                            : await fetchLiveAspLeaves(DEFAULT_TESTNET_PROFILE.aspUrl);
                        const leafSet = new Set(
                          liveLeaves.map((l) => normalizeFieldDecimal(l)).filter((v): v is string => v !== null),
                        );
                        const match = await matchAspLabelOrLeaf(labelInput, leafSet);
                        if (!match.valid) {
                          setApprovalResult({
                            checked: true,
                            approved: false,
                            leaf: 'Invalid label format (expected 0x hex or decimal uint256)',
                            onchainRoot: formatFieldHex(aspStatus?.root),
                            setSize: leafSet.size,
                          });
                          return;
                        }
                        setApprovalResult({
                          checked: true,
                          approved: match.approved,
                          leaf:
                            match.approved && match.matchedLeafDec
                              ? match.matchedLeafDec
                              : `Not present in live LeanIMT leaf set (${leafSet.size} approved leaves${match.computedLeafDec ? ` · Poseidon([label])=${match.computedLeafDec.slice(0, 18)}…` : ''})`,
                          onchainRoot: formatFieldHex(aspStatus?.root),
                          setSize: leafSet.size,
                        });
                      } finally {
                        setAspCheckBusy(false);
                      }
                      return;
                    }
                    const match = await matchAspLabelOrLeaf(labelInput, new Set([RECORDED_I1_ASP_LEAF_DEC]));
                    setApprovalResult({
                      checked: true,
                      approved: match.approved,
                      leaf: match.approved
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
                      <span role="img" aria-label="Error">✕</span> Enter a bytes32 hex label or decimal uint256 leaf.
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

        {/* FLOW 2: Private Send & Stealth */}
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
                ERC-5564 Stealth Pay (PR #10)
              </button>
              <button
                type="button"
                className={`btn ${sendSubMode === 'invoice' ? 'btn--spend' : ''}`}
                aria-pressed={sendSubMode === 'invoice'}
                onClick={() => setSendSubMode('invoice')}
              >
                Signed Payment Request (EIP-712)
              </button>
              {mode === 'bsc-testnet-live' && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setTransferRecipient(CHAIN97_REGISTERED_RECIPIENT)}
                >
                  Use Registered Chain-97 Bob
                </button>
              )}
              {walletAddress && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setTransferRecipient(walletAddress)}
                >
                  Use My Registered Address
                </button>
              )}
              <button type="button" className="btn" onClick={handleRegenerateRandomBob}>
                Rotate Stealth &amp; Payout Keys
              </button>
            </div>

            {sendSubMode === 'transfer' && (
              <div className="grid-2">
                <form
                  className="tabpanel-inner"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleExecuteTransfer();
                  }}
                >
                  <div className="field">
                    <label htmlFor="tx-recip">Recipient Address (Must Have Registered Keystore Viewing Key)</label>
                    <span id="tx-recip-hint" className="field-hint">
                      Viewing key resolved locally from mirrored Keystore events (0 targeted RPC calls). Default on Chain 97 is pre-registered Bob (0x3e82…fFF7); for an unregistered 0-gas recipient, use the 1-Click Alice → Bob flow or a Payment Request.
                    </span>
                    <input
                      id="tx-recip"
                      type="text"
                      required
                      pattern="^0x[0-9a-fA-F]{40}$"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className="mono"
                      value={transferRecipient}
                      aria-describedby="tx-recip-hint tx-recip-ks-status"
                      data-error="tx-recip-err"
                      onChange={(e) => setTransferRecipient(e.target.value)}
                    />
                    <div id="tx-recip-err" className="error-msg">
                      <span role="img" aria-label="Error">✕</span> Enter a valid 20-byte EVM address (0x + 40 hex chars).
                    </div>
                  </div>

                  {/* 0-RPC Instant Local Keystore Mirror Registration Detection (v1.10.0) */}
                  <div
                    id="tx-recip-ks-status"
                    data-testid="keystore-detect-banner"
                    className={`callout ${
                      recipientKeystoreStatus.status === 'registered'
                        ? 'callout--deposit'
                        : recipientKeystoreStatus.status === 'invalid'
                          ? 'callout--danger'
                          : 'callout--spend'
                    }`}
                    role="status"
                    aria-live="polite"
                  >
                    <strong>{recipientKeystoreStatus.headline}</strong>
                    <div className="field-hint">{recipientKeystoreStatus.detail}</div>
                    {recipientKeystoreStatus.recommendedAction === 'cold-or-payment-link' && (
                      <div className="btn-row mt-sm">
                        <button
                          type="button"
                          className="btn btn--deposit"
                          onClick={() => setSendSubMode('invoice')}
                        >
                          Request Checked Payment Link (EIP-712)
                        </button>
                        <button
                          type="button"
                          className="btn btn--spend"
                          onClick={() => {
                            setWithdrawRecipient(transferRecipient);
                            setWithdrawKind('cold');
                            setColdRegAck(false);
                            setActiveTab('withdraw');
                          }}
                        >
                          Use Gasless Cold Register-and-Withdraw (Flow 4)
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="field">
                    <label htmlFor="tx-amt">Shielded Transfer Amount ({nativeUnit})</label>
                    <span id="tx-amt-hint" className="field-hint">
                      {activeNotes.length > 0
                        ? mode === 'fork-evidence'
                          ? 'Recorded I1 notes: 0.085, 0.04, 0.025 tBNB'
                          : `${activeNotes.length} active shielded note(s) totaling ${shieldedTotalBnb.toFixed(4)} ${nativeUnit}`
                        : `0 active shielded notes — shield ${nativeUnit} in Flow 1 or run the 1-Click Alice → Bob flow above`}
                    </span>
                    <input
                      id="tx-amt"
                      type="number"
                      step="any"
                      min={minSpendInput}
                      max={shieldedTotalBnb > 0 ? shieldedTotalBnb : 100}
                      required
                      value={transferAmount}
                      aria-describedby="tx-amt-hint"
                      data-error="tx-amt-err"
                      onChange={(e) => setTransferAmount(e.target.value)}
                    />
                    <div id="tx-amt-err" className="error-msg">
                      <span role="img" aria-label="Error">✕</span> Enter a valid transfer amount (&ge; {minSpendInput} {nativeUnit}).
                    </div>
                  </div>

                  {labelReuseWarning && (
                    <div className="warning-box" role="alert">
                      <strong>Guard #4 — Single-Recipient Label Warning:</strong>
                      <span>{labelReuseWarning}</span>
                    </div>
                  )}

                  <div className="btn-row">
                    <button type="submit" className="btn btn--spend" disabled={txBusy !== null}>
                      {txBusy === 'transfer'
                        ? 'Proving & Relaying Private Transfer…'
                        : mode === 'fork-evidence'
                          ? 'Simulate G8 Note Selection (Offline)'
                          : 'Send Private Transfer via Relayer'}
                    </button>
                    <button
                      type="button"
                      className="btn btn--deposit"
                      onClick={() => void handleOpenComplianceReceipt()}
                    >
                      {abResult?.receipt ? 'Verify Live Receipt in /verify ↗' : 'Open Receipt Auditor (/verify)'}
                    </button>
                  </div>
                  {transferPreview && (
                    <div className={`callout ${transferPreview.ok ? 'callout--spend' : 'callout--danger'}`} role="status">
                      <div>{transferPreview.text}</div>
                      {transferPreview.txHash && transferPreview.explorerUrl && (
                        <div className="mono mt-sm">
                          <a href={transferPreview.explorerUrl} target="_blank" rel="noopener noreferrer">
                            View on BscScan: {transferPreview.txHash} ↗
                          </a>
                        </div>
                      )}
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
                    <span className="badge badge--deposit">G8 + Guard #4 Label Policy</span>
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
                      0 spends executed in this live session. Shield {nativeUnit} and execute a private transfer, or open Recorded Evidence in the footer to inspect the 6 recorded I1 spends.
                    </div>
                  )}
                  <p className="field-hint">
                    Default single-label selection avoids merging distinct deposits and prioritizes fresh labels not previously exposed to another recipient.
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
                    void handleDeriveOrExecuteStealth(false);
                  }}
                >
                  <div className="field">
                    <label htmlFor="stealth-uri">ERC-5564 Stealth Meta-Address URI (Random CSPRNG Session Key)</label>
                    <span id="stealth-uri-hint" className="field-hint">
                      Fresh secp256k1 spending/viewing keys generated per session (never G / 2G)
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
                  <div className="field">
                    <label htmlFor="stealth-amt">Stealth Payment Amount ({nativeUnit})</label>
                    <input
                      id="stealth-amt"
                      type="number"
                      step="any"
                      min={minSpendInput}
                      value={stealthAmount}
                      onChange={(e) => setStealthAmount(e.target.value)}
                    />
                  </div>
                  <div className="btn-row">
                    <button type="submit" className="btn">
                      Derive One-Time Stealth Address + PR #10 Hash
                    </button>
                    {mode !== 'fork-evidence' && (
                      <button
                        type="button"
                        className="btn btn--spend"
                        disabled={txBusy !== null}
                        onClick={() => void handleDeriveOrExecuteStealth(true)}
                      >
                        {txBusy === 'stealth' ? 'Relaying Stealth Payment…' : 'Send Live Stealth Payment'}
                      </button>
                    )}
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
                        {stealthResult.txHash && stealthResult.explorerUrl && (
                          <>
                            <dt>Live Stealth Tx</dt>
                            <dd className="mono">
                              <a href={stealthResult.explorerUrl} target="_blank" rel="noopener noreferrer">
                                {stealthResult.txHash} ↗
                              </a>
                            </dd>
                          </>
                        )}
                      </dl>
                    </div>
                  )}
                </form>

                <div className="ctx-card ctx-card--deposit">
                  <div className="btn-row">
                    <span className="badge badge--deposit">PR #10 (INTL-06(a)) · Chain-97 Live</span>
                    <span className="badge badge--neutral">4/4 Live Reverts Verified</span>
                  </div>
                  <p className="field-hint">
                    Twofold deployed and independently verified external 0xbow PR #10&apos;s 160B announcement binding on Chain-97 <code>PrivacyPoolRelayBound</code> ({PR10_LIVE_PROOF.contractAddress}). Note: upstream Chain-97 relayer (<code>0xAd81…4f9e</code>) and 0xbow Mainnet relayer (<code>0x01a8…A461</code>) currently quote 128B payloads until upgraded upstream.
                  </p>
                  <div className="callout callout--spend">
                    <strong>Zero-BNB Last-Mile Claim Safety:</strong> Never send BNB gas from your primary wallet to a one-time stealth address (that links your wallets). For zero-gas receipt, prefer in-pool transfer + <code>coldRegisterAndWithdraw</code> (0 gas / nonce 0), or use sponsored EIP-7702 / EIP-2612 claims for external BEP-20 stealth payouts.
                  </div>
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
                    <label htmlFor="req-amt">Requested Amount ({nativeUnit})</label>
                    <span id="req-amt-hint" className="field-hint">
                      EIP-712 signed by session key ({DEMO_RECIPIENT_ACCOUNT.address.slice(0, 10)}…) bound to Keystore viewing key
                    </span>
                    <input
                      id="req-amt"
                      type="number"
                      step="any"
                      min="0.0002"
                      required
                      value={reqAmount}
                      aria-describedby="req-amt-hint"
                      data-error="req-amt-err"
                      onChange={(e) => setReqAmount(e.target.value)}
                    />
                    <div id="req-amt-err" className="error-msg">
                      <span role="img" aria-label="Error">✕</span> Enter a positive amount.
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
                      1. Sign Checked Payment Link (EIP-712)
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
                      3. Tamper Memo Test
                    </button>
                  </div>

                  {signedReq && (
                    <div className="btn-row">
                      <button type="button" className="btn btn--deposit" onClick={() => void handleCopyCheckedLink()}>
                        Copy Checked Payment Link
                      </button>
                      <button type="button" className="btn btn--danger" onClick={handleSimulateTamperedLink}>
                        Simulate Damaged Link
                      </button>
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
                  <div className="btn-row">
                    <span className="badge badge--deposit">v1.10.1 Checked Payment Link Inspector (0 Targeted RPC)</span>
                    {linkPrecheck && (
                      <span
                        data-testid="payment-link-badge"
                        className={`badge ${linkPrecheck.valid ? 'badge--deposit' : 'badge--danger'}`}
                      >
                        {linkPrecheck.badge}
                      </span>
                    )}
                  </div>
                  <div className="field mt-sm">
                    <label htmlFor="checked-pay-link">Paste or Inspect Checked Payment Link (#pay=…&amp;chk=…)</label>
                    <span id="checked-pay-link-hint" className="field-hint">
                      Locally verifies checksum, Chain ID ({activeProfile.chainId}), PoolVault, Keystore, amount, expiry, and EIP-712 signature with 0 RPC calls.
                    </span>
                    <textarea
                      id="checked-pay-link"
                      rows={3}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className="mono"
                      placeholder="https://twofold.sidecoo.com/#pay=...&chk=... or SignedPaymentRequest JSON"
                      value={pastedPayLink}
                      aria-describedby="checked-pay-link-hint"
                      aria-invalid={linkPrecheck && !linkPrecheck.valid ? 'true' : 'false'}
                      onChange={(e) => {
                        setPastedPayLink(e.target.value);
                        void runLinkPrecheck(e.target.value);
                      }}
                    />
                  </div>
                  {linkPrecheck ? (
                    <>
                      <div
                        className={`callout ${linkPrecheck.valid ? 'callout--deposit' : 'callout--danger'}`}
                        role={linkPrecheck.valid ? 'status' : 'alert'}
                        aria-live="polite"
                      >
                        <strong>{linkPrecheck.badge}:</strong> {linkPrecheck.summary} (Targeted RPC calls:{' '}
                        <span className="mono">{linkPrecheck.targetedRpcCalls}</span>)
                      </div>
                      <ul className="receipt-steps">
                        {linkPrecheck.checks.map((c) => (
                          <li key={c.id} className={`receipt-step ${c.ok ? 'receipt-step--ok' : 'receipt-step--fail'}`}>
                            <div>
                              <strong>{c.label}</strong>
                              <div className="field-hint">{c.detail}</div>
                            </div>
                            <span className={`badge ${c.ok ? 'badge--deposit' : 'badge--danger'}`}>
                              {c.ok ? 'PASS' : 'FAIL'}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : (
                    <p className="field-hint">
                      Generate a Checked Payment Link on the left (bound to mirrored Keystore key{' '}
                      <code>{DEMO_RECIPIENT_VIEWING_KEY.slice(0, 14)}…</code>) or paste any <code>#pay=…&amp;chk=…</code> URL to run instant 0-RPC tamper detection.
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* FLOW 3: Swap & Earn (RelaySwaps + ppUSDT Aave v3 Yield) */}
        <div role="tabpanel" aria-labelledby="pp-tab-swap" hidden={activeTab !== 'swap'}>
          <div className="tabpanel-inner">
            <div className="btn-row" role="group" aria-label="Swap input route">
              <button
                type="button"
                className={`btn ${swapInputKind === 'native' ? 'btn--spend' : ''}`}
                aria-pressed={swapInputKind === 'native'}
                onClick={() => setSwapInputKind('native')}
              >
                {nativeUnit} → mUSD (RelaySwaps.execute)
              </button>
              <button
                type="button"
                className={`btn ${swapInputKind === 'yield-unwrap' ? 'btn--spend' : ''}`}
                aria-pressed={swapInputKind === 'yield-unwrap'}
                onClick={() => setSwapInputKind('yield-unwrap')}
              >
                ppWETH Yield → mUSD (executeUnwrapped)
              </button>
              <span className="badge badge--neutral">
                {mode === 'bsc-mainnet-live'
                  ? `0xbow Mainnet RelaySwaps (${MAINNET_ANONYMITY_SNAPSHOT.relaySwapsCount} live txs)`
                  : '1:1 Simulated Testnet Liquidity (MockRouter)'}
              </span>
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
                  void handleExecuteSwap();
                }}
              >
                <div className="field">
                  <label htmlFor="swap-recip">Fresh Swap Output Recipient (0-Nonce Address)</label>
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
                    Shielded Input Amount ({swapInputKind === 'native' ? nativeUnit : 'ppWETH'})
                  </label>
                  <input
                    id="swap-amt"
                    type="number"
                    step="any"
                    min={minSpendInput}
                    max="10"
                    required
                    value={swapAmount}
                    data-error="swap-amt-err"
                    onChange={(e) => {
                      setSwapAmount(e.target.value);
                      setSwapFullAck(false);
                    }}
                  />
                  <div id="swap-amt-err" className="error-msg">
                    <span role="img" aria-label="Error">✕</span> Enter a valid swap amount (&ge; {minSpendInput}).
                  </div>
                </div>

                {isSwapFullExit && (
                  <div className="warning-box" role="alert">
                    <strong>Full-Amount Exit Privacy Warning (&ge; 95% of shielded balance):</strong>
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
                    disabled={txBusy !== null || (isSwapFullExit && !swapFullAck) || swapQuoteRemainingSec === 0}
                  >
                    {txBusy === 'swap'
                      ? 'Proving & Relaying Private Swap…'
                      : mode === 'fork-evidence'
                        ? 'Verify Calldata Locally (Offline)'
                        : 'Verify Calldata & Execute Private Swap'}
                  </button>
                </div>
                {swapPreview && (
                  <div className={`callout ${swapPreview.ok ? 'callout--spend' : 'callout--danger'}`} role="status">
                    <div>{swapPreview.text}</div>
                    {swapPreview.txHash && swapPreview.explorerUrl && (
                      <div className="mono mt-sm">
                        <a href={swapPreview.explorerUrl} target="_blank" rel="noopener noreferrer">
                          View on BscScan: {swapPreview.txHash} ↗
                        </a>
                      </div>
                    )}
                  </div>
                )}
              </form>

              {/* ppUSDT Aave v3 Mainnet Yield & Guard #5 Exact-Interest Warning */}
              <div className="ctx-card ctx-card--deposit">
                <div className="btn-row">
                  <span className="badge badge--deposit">ppUSDT Aave v3 Yield (0xbow Mainnet)</span>
                  <span className="badge badge--neutral">0 Amount RPC Leaks</span>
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
                  <dd className="mono">0 bps vetting · ~0.0323 ppUSDT live relayer fee</dd>
                  <dt>Local ERC-4626 Output</dt>
                  <dd className="mono">
                    {ppUsdtCalc
                      ? `${formatEther(ppUsdtCalc.sharesOut)} ppUSDT shares (0 amount RPC calls)`
                      : 'Enter >= 10 USDT'}
                  </dd>
                  <dt>Swap Calldata Decode</dt>
                  <dd className="mono">
                    {swapDecoded
                      ? `${swapDecoded.fn} -> ${swapDecoded.receiver.slice(0, 10)}… (0 RPC leaks)`
                      : `RelaySwaps ${LIVE_CHAIN97_DEPLOYMENT.contracts.relaySwaps.slice(0, 14)}…`}
                  </dd>
                </dl>
                <div className="callout callout--spend">
                  <strong>Guard #5 — ppUSDT Exact-Interest Fingerprint Warning:</strong> Never withdraw the exact fractional yield accrued on a <code>ppUSDT</code> note — public Aave v3 share-rate growth can narrow an exact-interest exit to a single deposit timestamp. Pay bills via in-pool transfer or round-bucket amounts instead.
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* FLOW 4: Withdraw & 5-Guard Privacy Shield */}
        <div role="tabpanel" aria-labelledby="pp-tab-withdraw" hidden={activeTab !== 'withdraw'}>
          <div className="tabpanel-inner">
            <div className="btn-row" role="group" aria-label="Withdrawal mode">
              <button
                type="button"
                className={`btn ${withdrawKind === 'standard' ? 'btn--spend' : ''}`}
                aria-pressed={withdrawKind === 'standard'}
                onClick={() => setWithdrawKind('standard')}
              >
                Standard Relayed Withdraw (Registered Wallets · Default)
              </button>
              <button
                type="button"
                className={`btn ${withdrawKind === 'cold' ? 'btn--spend' : ''}`}
                aria-pressed={withdrawKind === 'cold'}
                onClick={() => {
                  setWithdrawKind('cold');
                  setColdRegAck(false);
                }}
              >
                Cold register-and-withdrawal (Unregistered 0-Gas Recipients Only)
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
                  void handleExecuteWithdraw();
                }}
              >
                <div className="field">
                  <label htmlFor="wd-recip">Fresh Payout Recipient Address (0-Nonce CSPRNG)</label>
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
                  <label htmlFor="wd-amt">Withdrawal Amount ({nativeUnit})</label>
                  <span id="wd-amt-hint" className="field-hint">
                    Relayer fee ({feeBps} bps + 21k wei ≈ {withdrawFeeEstimateBnb.toFixed(6)} {nativeUnit}) settled atomically inside ZK proof
                  </span>
                  <input
                    id="wd-amt"
                    type="number"
                    step="any"
                    min={minSpendInput}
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
                    <span role="img" aria-label="Error">✕</span> Enter a valid withdrawal amount (&ge; {minSpendInput} {nativeUnit}).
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
                    75% Safe Split ({(shieldedTotalBnb * 0.75).toFixed(4)} {nativeUnit})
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
                    <strong>Full-Withdrawal Privacy Warning (&ge; 95% of shielded balance):</strong>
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

                {withdrawKind === 'cold' && (
                  <div className="warning-box" data-testid="cold-registration-boundary" role="note">
                    <strong>v1.10.1 Public Registration Boundary (Gasless Cold Claim):</strong>
                    <span>
                      First-time gasless Cold claim atomically writes a <strong>public on-chain <code>Keystore.AuthPolicySet</code> registration event</strong> for this one-time address, and a small portion of the payment covers relayer gas for both registration and withdrawal. Treat this address as single-use and <strong>do not reuse it</strong> after claiming.
                    </span>
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={coldRegAck}
                        onChange={(e) => setColdRegAck(e.target.checked)}
                      />
                      <span>I understand Cold Register-and-Withdraw publishes an on-chain Keystore registration event for this address and will not reuse it.</span>
                    </label>
                  </div>
                )}

                <div className="btn-row">
                  <button
                    type="submit"
                    className="btn btn--spend"
                    disabled={
                      txBusy !== null ||
                      (isWithdrawFullExit && !withdrawFullAck) ||
                      (withdrawKind === 'cold' && mode !== 'fork-evidence' && !coldRegAck) ||
                      withdrawQuoteRemainingSec === 0
                    }
                  >
                    {txBusy === 'withdraw'
                      ? 'Proving & Relaying Withdrawal…'
                      : mode === 'fork-evidence'
                        ? 'Preview Relayed Withdrawal (Offline)'
                        : withdrawKind === 'cold'
                          ? 'Execute Cold Register & Withdraw'
                          : 'Execute Relayed Withdrawal'}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setBatchError(null);
                      if (activeNotes.length === 0) {
                        setBatchPlan(null);
                        setBatchError(
                          `No active shielded notes in this wallet (0.0000 ${nativeUnit}). Shield funds first, or inspect Recorded Evidence in the footer to test SDK 1.2.0 relayBatch planning (MAX_BATCH=${MAX_RELAY_BATCH} < rootHistorySize=${POOL_ROOT_HISTORY_SIZE}).`,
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
                  <div className={`callout ${withdrawSummary.ok ? 'callout--spend' : 'callout--danger'}`} role="status">
                    <div>{withdrawSummary.text}</div>
                    {withdrawSummary.txHash && withdrawSummary.explorerUrl && (
                      <div className="mono mt-sm">
                        <a href={withdrawSummary.explorerUrl} target="_blank" rel="noopener noreferrer">
                          View on BscScan: {withdrawSummary.txHash} ↗
                        </a>
                      </div>
                    )}
                  </div>
                )}
              </form>

              {/* 5-Guard Privacy Shield + Mainnet Snapshot k_eff Monitor */}
              <div className="ctx-card ctx-card--spend">
                <div className="btn-row">
                  <span className="badge badge--spend">5-Guard Privacy Shield</span>
                  <span
                    className={`badge ${
                      privacyGuardAdvisory.riskLevel === 'low'
                        ? 'badge--deposit'
                        : privacyGuardAdvisory.riskLevel === 'medium'
                          ? 'badge--spend'
                          : 'badge--danger'
                    }`}
                  >
                    Est. k_eff ≈ {privacyGuardAdvisory.projectedKEffective} ({privacyGuardAdvisory.riskLevel.toUpperCase()})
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
                      Hold time since deposit: <strong className="mono">{holdMinutes} min</strong>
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
                      Leave a shielded change note using <strong>75% Safe Split</strong>.
                    </span>
                  </div>

                  <div className="habit-item">
                    <div className="habit-header">
                      <strong>3. Relayer Gas Guard + 4. Single-Recipient Label + 5. Yield Guard</strong>
                      <span className="badge badge--deposit">Active</span>
                    </div>
                    <span className="field-hint">
                      Relayer pays gas (cold EOA stays nonce 0), notes avoid cross-payee label reuse, and <code>ppUSDT</code> warns against exact-interest exits.
                    </span>
                  </div>
                </div>

                <div className="btn-row" role="group" aria-label="Mainnet snapshot anonymity pool">
                  <button
                    type="button"
                    className={`btn ${guardPoolSymbol === 'BNB' ? 'btn--deposit' : ''}`}
                    aria-pressed={guardPoolSymbol === 'BNB'}
                    onClick={() => setGuardPoolSymbol('BNB')}
                  >
                    BNB Snapshot (k_eff={bnbMainnetPool.kEffective})
                  </button>
                  <button
                    type="button"
                    className={`btn ${guardPoolSymbol === 'ppUSDT' ? 'btn--deposit' : ''}`}
                    aria-pressed={guardPoolSymbol === 'ppUSDT'}
                    onClick={() => setGuardPoolSymbol('ppUSDT')}
                  >
                    ppUSDT Snapshot (k_eff={ppUsdtMainnetPool.kEffective})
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
                  <strong>
                    Mainnet Snapshot (blk {MAINNET_ANONYMITY_SNAPSHOT.snapshotBlock}): k_nom {MAINNET_ANONYMITY_SNAPSHOT.overallKNominal} → k_eff {MAINNET_ANONYMITY_SNAPSHOT.overallKEffective} ({MAINNET_ANONYMITY_SNAPSHOT.inPoolTransfers} in-pool txs):
                  </strong>{' '}
                  {privacyGuardAdvisory.recommendation}
                </div>

                <div className="btn-row">
                  <a
                    href={`https://bscscan.com/tx/${MAINNET_LIVE_PROOF.depositTxHash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn"
                  >
                    Mainnet Deposit ↗
                  </a>
                  <a
                    href={`https://bscscan.com/tx/${MAINNET_LIVE_PROOF.withdrawTxHash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn"
                  >
                    Mainnet Withdraw ↗
                  </a>
                  <a
                    href={`https://bscscan.com/tx/${MAINNET_YIELD_STEALTH_PROOF.yieldDepositTxHash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn"
                  >
                    Mainnet ppUSDT ↗
                  </a>
                  <a
                    href={`https://bscscan.com/tx/${MAINNET_YIELD_STEALTH_PROOF.stealthWithdrawTxHash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn"
                  >
                    Mainnet Stealth ↗
                  </a>
                  {onOpenAuditEvidence && (
                    <button type="button" className="btn btn--deposit" onClick={onOpenAuditEvidence}>
                      Live Mainnet Watch
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Ragequit Escape Hatch — Interactive Owner-Signed Public Exit (W8 fix) */}
            <details ref={ragequitDetailsRef} className="disclosure-card">
              <summary>
                <span>Ragequit Escape Hatch (Unapproved Deposits Only · Public Exit)</span>
              </summary>
              <div className="disclosure-body">
                <div className="callout callout--danger mb-sm">
                  <strong>Honest Privacy Boundary:</strong> Ragequit is an owner-signed public exit for unapproved or pending deposits. It publicly links the exited note back to the original depositor address (on BSC Mainnet,{' '}
                  <strong>{MAINNET_AUDIT.ragequitMatched}</strong> ragequits directly link to their deposit).
                </div>

                <form
                  className="tabpanel-inner mb-sm"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleExecuteRagequit();
                  }}
                >
                  <div className="field">
                    <label htmlFor="rq-commitment">Note Commitment to Ragequit (bytes32 hex)</label>
                    <span id="rq-commitment-hint" className="field-hint">
                      Pick a synced note below or paste your deposit commitment. Works on both BSC Testnet (Chain 97) and connected MetaMask BSC Mainnet (Chain 56). CLI alternative: <code>twofold ragequit --commitment &lt;0x…&gt;</code>.
                    </span>
                    <input
                      id="rq-commitment"
                      type="text"
                      required
                      pattern="^0x[0-9a-fA-F]{1,64}$"
                      placeholder="0x…"
                      className="mono"
                      value={ragequitCommitment}
                      aria-describedby="rq-commitment-hint"
                      onChange={(e) => setRagequitCommitment(e.target.value)}
                    />
                  </div>

                  {liveNotes.length > 0 && (
                    <div className="btn-row">
                      {liveNotes.slice(0, 4).map((n) => (
                        <button
                          key={String(n.commitment)}
                          type="button"
                          className="btn"
                          onClick={() => setRagequitCommitment(String(n.commitment))}
                        >
                          Use {n.status} note ({formatEther(BigInt(n.value))} {nativeUnit} · {String(n.commitment).slice(0, 10)}…)
                        </button>
                      ))}
                    </div>
                  )}

                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={ragequitAck}
                      onChange={(e) => setRagequitAck(e.target.checked)}
                    />
                    <span>I understand this public exit names my original deposit address on chain and requires owner gas.</span>
                  </label>

                  <div className="btn-row">
                    <button
                      type="submit"
                      className="btn btn--danger"
                      disabled={txBusy !== null || !ragequitAck || !ragequitCommitment.trim()}
                    >
                      {txBusy === 'ragequit'
                        ? 'Proving & Broadcasting Public Ragequit…'
                        : `Execute Public Ragequit (${mode === 'bsc-mainnet-live' ? 'Chain 56' : 'Chain 97'})`}
                    </button>
                  </div>

                  {ragequitResult && (
                    <div className={`callout ${ragequitResult.ok ? 'callout--spend' : 'callout--danger'}`} role="status">
                      <div>{ragequitResult.text}</div>
                      {ragequitResult.txHash && ragequitResult.explorerUrl && (
                        <div className="mono mt-sm">
                          <a href={ragequitResult.explorerUrl} target="_blank" rel="noopener noreferrer">
                            View on BscScan: {ragequitResult.txHash} ↗
                          </a>
                        </div>
                      )}
                    </div>
                  )}
                </form>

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

      {/* Layer 2: Dec 31, 2026 @0xbowio BN254 / PQAI Security Posture & Privacy Pools v2 Oxide Readiness */}
      <PqaiOxidePosturePanel
        liveCheckOnMount={mode !== 'fork-evidence'}
        onOpenWithdrawExit={handleOpenWithdrawExit}
        onOpenMainnetWatch={onOpenAuditEvidence}
        onOpenForgeLab={onOpenVerify}
      />
    </div>
  );
}
