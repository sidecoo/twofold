import { NATIVE_ASSET_ADDRESS, NoteStatus, type Address, type Hex, type Note, type PaymentRequest } from '@0xbow/privacy-pools-v2-sdk';
import type { RecipientIdentifier } from '@0xbow/privacy-pools-v2-sdk/stealth';
import { privateKeyToAccount } from 'viem/accounts';
import { formatEther, parseEther } from 'viem';

import { BSC_MAINNET_PPUSDT_YIELD, BSC_MAINNET_READONLY_PROFILE, EPOCH_BLOCKS, createBscTestnetProfile, type ChainProfile } from '@twofold/core/profiles.ts';
import { createProfileEgressPolicy } from '@twofold/core/egress.ts';
import { ExitIpCollisionError, InvalidPaymentRequestError } from '@twofold/core/errors.ts';
import {
  LOCAL_YIELD_SELECTORS,
  calcVettingFee,
  erc4626PreviewDeposit,
  erc4626PreviewRedeem,
  routerQuote,
  routerQuoteWithdraw,
  zapQuoteBuy,
  type VaultMathState,
} from '@twofold/core/yield-math.ts';
import {
  ShapeTracker,
  countDistinctLabels,
  formatShape,
  selectNotesForSpend,
  type SpendShapeRecord,
} from '@twofold/core/shape.ts';
import {
  signPaymentRequest,
  verifySignedPaymentRequest,
  type SignedPaymentRequest,
  type VerifiedPaymentRequest,
} from '@twofold/core/payment-request.ts';
import { deriveStealthPaymentTarget } from '@twofold/core/stealth.ts';
import {
  SwapLocalRpcInteractor,
  createChain97MockSwapQuoteProvider,
  decodeMockRouterCalldata,
  type DecodedMockSwapCalldata,
} from '@twofold/core/swaps.ts';
import {
  decodeReceiptFragment,
  encodeReceiptFragment,
  exportPaymentReceipt,
  verifyPaymentReceipt,
  type PaymentReceiptV1,
  type ReceiptVerificationResult,
} from '@twofold/core/receipt.ts';
import {
  createEip1193WalletSigner,
  createEphemeralWalletSigner,
  deriveTwofoldKeys,
  type EphemeralWalletHandle,
  type WalletSigner,
} from '@twofold/core/signer.ts';
import type { MainnetReadonlyOverview } from '@twofold/core/mainnet.ts';
import {
  BOUND_PAYOUT_ROUTING_LENGTH,
  PAYOUT_ROUTING_LENGTH,
  PR10_ERROR_SELECTORS,
  PR10_ERROR_SIGNATURES,
  WRONG_EPHEMERAL_PUBKEY,
  checkPr10RelayCall,
  computeAnnouncementHash,
  decodePayoutData,
  encodeBoundPayoutData,
  encodePlainPayoutData,
  simulateIntL06aAttack,
  type BoundAnnouncement,
  type IntL06aAttackId,
  type IntL06aSimulationResult,
  type PayoutRouting,
} from '@twofold/core/announcement-binding.ts';
import {
  MAX_RELAY_BATCH,
  POOL_ROOT_HISTORY_SIZE,
  planBatchWithdrawal,
  type BatchWithdrawalPlan,
} from '@twofold/core/batch-planner.ts';
import {
  computeEffectiveAnonymitySet,
  evaluateSpendPrivacyAdvisory,
  type AnonymityMonitorReport,
  type SpendPrivacyAdvisory,
} from '@twofold/core/anonymity-monitor.ts';
import {
  EIP1967_IMPLEMENTATION_SLOT,
  ETHBEAT_COMPARISON_ROWS,
  OXBOW_BSC_MAINNET_PROXIES,
  checkMainnetPqaiProxies,
  getBaselinePqaiWatchReport,
  type EthbeatComparisonRow,
  type PqaiWatchReport,
} from '@twofold/core/pqai-watch.ts';

import { DENIED_SELECTORS } from '@twofold/nym-transport/egress.ts';
import { EgressRefused } from '@twofold/nym-transport/errors.ts';
import { installBrowserGuard } from '@twofold/nym-transport/guard-browser.ts';
import type { Guard, GuardViolation } from '@twofold/nym-transport/guard-common.ts';
import { MemoryRouteLog } from '@twofold/nym-transport/routelog.ts';
import type { ContextRole } from '@twofold/nym-transport/types.ts';

const DEFAULT_DOH_ENDPOINTS: readonly string[] = ['https://9.9.9.9/dns-query'];

import { LIVE_CHAIN97_DEPLOYMENT } from '../data/captures.ts';

export {
  BSC_MAINNET_PPUSDT_YIELD,
  BSC_MAINNET_READONLY_PROFILE,
  DEFAULT_DOH_ENDPOINTS,
  DENIED_SELECTORS,
  EPOCH_BLOCKS,
  EgressRefused,
  ExitIpCollisionError,
  InvalidPaymentRequestError,
  LOCAL_YIELD_SELECTORS,
  NATIVE_ASSET_ADDRESS,
  ShapeTracker,
  SwapLocalRpcInteractor,
  calcVettingFee,
  countDistinctLabels,
  createBscTestnetProfile,
  createChain97MockSwapQuoteProvider,
  createEip1193WalletSigner,
  createEphemeralWalletSigner,
  createProfileEgressPolicy,
  decodeMockRouterCalldata,
  decodeReceiptFragment,
  deriveStealthPaymentTarget,
  deriveTwofoldKeys,
  encodeReceiptFragment,
  erc4626PreviewDeposit,
  erc4626PreviewRedeem,
  exportPaymentReceipt,
  formatEther,
  formatShape,
  parseEther,
  routerQuote,
  routerQuoteWithdraw,
  selectNotesForSpend,
  signPaymentRequest,
  verifyPaymentReceipt,
  verifySignedPaymentRequest,
  zapQuoteBuy,
  BOUND_PAYOUT_ROUTING_LENGTH,
  PAYOUT_ROUTING_LENGTH,
  PR10_ERROR_SELECTORS,
  PR10_ERROR_SIGNATURES,
  WRONG_EPHEMERAL_PUBKEY,
  checkPr10RelayCall,
  computeAnnouncementHash,
  decodePayoutData,
  encodeBoundPayoutData,
  encodePlainPayoutData,
  simulateIntL06aAttack,
  MAX_RELAY_BATCH,
  POOL_ROOT_HISTORY_SIZE,
  planBatchWithdrawal,
  computeEffectiveAnonymitySet,
  evaluateSpendPrivacyAdvisory,
  EIP1967_IMPLEMENTATION_SLOT,
  ETHBEAT_COMPARISON_ROWS,
  OXBOW_BSC_MAINNET_PROXIES,
  checkMainnetPqaiProxies,
  getBaselinePqaiWatchReport,
};

export type {
  AnonymityMonitorReport,
  BatchWithdrawalPlan,
  BoundAnnouncement,
  ChainProfile,
  ContextRole,
  DecodedMockSwapCalldata,
  EphemeralWalletHandle,
  EthbeatComparisonRow,
  Guard,
  GuardViolation,
  IntL06aAttackId,
  IntL06aSimulationResult,
  MainnetReadonlyOverview,
  Note,
  PaymentReceiptV1,
  PayoutRouting,
  PqaiWatchReport,
  ReceiptVerificationResult,
  SignedPaymentRequest,
  SpendPrivacyAdvisory,
  SpendShapeRecord,
  VaultMathState,
  VerifiedPaymentRequest,
  WalletSigner,
};

/** Default chain-97 profile wired to the live BSC Testnet deployment addresses. */
export const DEFAULT_TESTNET_PROFILE: ChainProfile = createBscTestnetProfile({
  name: 'BNB Smart Chain Testnet (chain 97 · Live Deployment)',
  aspUrl: 'https://twofold-asp.sidecoo.com',
  relayerUrl: 'https://twofold-relay.sidecoo.com',
  deployment: {
    poolVault: LIVE_CHAIN97_DEPLOYMENT.contracts.poolVault,
    entrypoint: LIVE_CHAIN97_DEPLOYMENT.contracts.entrypoint,
    keystore: LIVE_CHAIN97_DEPLOYMENT.contracts.keystore,
    aspRegistry: LIVE_CHAIN97_DEPLOYMENT.contracts.aspRegistry,
    privacyPoolRelay: LIVE_CHAIN97_DEPLOYMENT.contracts.privacyPoolRelay,
    relaySwaps: LIVE_CHAIN97_DEPLOYMENT.contracts.relaySwaps,
    announcer: LIVE_CHAIN97_DEPLOYMENT.contracts.erc5564Announcer,
  },
  deploymentBlock: BigInt(LIVE_CHAIN97_DEPLOYMENT.deploymentBlock),
  epochBlocks: EPOCH_BLOCKS,
  yieldNative: {
    share: LIVE_CHAIN97_DEPLOYMENT.contracts.yieldShare,
    zap: LIVE_CHAIN97_DEPLOYMENT.contracts.yieldZap,
    router: LIVE_CHAIN97_DEPLOYMENT.contracts.yieldRouter,
    underlying: LIVE_CHAIN97_DEPLOYMENT.contracts.mockWeth9,
    shareDecimals: 18,
    underlyingDecimals: 18,
    underlyingSymbol: 'WBNB (MockWETH9)',
  },
  swaps: {
    mockRouter: LIVE_CHAIN97_DEPLOYMENT.contracts.mockRouter,
    outputToken: LIVE_CHAIN97_DEPLOYMENT.contracts.mockErc20,
    outputSymbol: 'mUSD',
    outputDecimals: 18,
  },
});

/**
 * Hardhat / Anvil well-known public test account #1 (FORK DEMO FIXTURE ONLY — NOT A SECRET, zero real funds).
 * Used strictly for local offline EIP-712 payment-request sign/verify demonstration in Recorded Fork Evidence mode.
 */
const BOB_DEMO_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const BOB_DEMO_VIEWING_KEY = '0x8b4c9e21f7a304d6c85e2a1904b7d2e5f81a3c6d9e0f1a2b3c4d5e6f7a8b9c0d' as Hex;
const BOB_DEMO_NULLIFYING_HASH = 0x4a2f7c8d9e1b3a5c7d9e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2cn;

export const DEMO_RECIPIENT_ACCOUNT = privateKeyToAccount(BOB_DEMO_PK);
export const DEMO_RECIPIENT_VIEWING_KEY = BOB_DEMO_VIEWING_KEY;

/** Valid canonical ERC-5564 stealth meta-address (secp256k1 G || 2G compressed, testnet demo fixture). */
export const DEFAULT_STEALTH_META_URI =
  'st:eth:0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f8179802c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';

/** Parses a canonical `st:eth:0x<33B spending><33B viewing>` URI into SDK RecipientIdentifier. */
export function parseStealthMetaUri(uri: string): RecipientIdentifier {
  const cleaned = uri.trim();
  const match = /^st:[a-z0-9]+:0x([0-9a-fA-F]{66})([0-9a-fA-F]{66})$/.exec(cleaned);
  if (!match) {
    throw new Error('Invalid ERC-5564 stealth meta-address URI (expected st:eth:0x<66-hex-spending><66-hex-viewing>)');
  }
  return {
    kind: 'canonical',
    spendingPubKey: `0x${match[1]!.toLowerCase()}` as never,
    viewingPubKey: `0x${match[2]!.toLowerCase()}` as never,
  };
}

/** Real EIP-712 signing using @twofold/core signPaymentRequest(). */
export async function createDemoSignedPaymentRequest(args: {
  amountBnb: string;
  memo: string;
  expiresInMinutes: number;
}): Promise<SignedPaymentRequest> {
  const wei = parseEther(args.amountBnb);
  const expiresAtMs = Date.now() + Math.max(1, args.expiresInMinutes) * 60_000;
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  const randHex = ('0x' + Array.from(randomBytes, (b) => b.toString(16).padStart(2, '0')).join('')) as Hex;

  const sdkRequest: PaymentRequest<Address> = {
    version: '1',
    chainId: DEFAULT_TESTNET_PROFILE.chainId,
    tokenId: NATIVE_ASSET_ADDRESS as Address,
    amount: wei.toString(),
    paymentId: randHex,
    tag: ('0x' + randHex.slice(2, 18)) as Hex,
    paymentPubKey: BOB_DEMO_VIEWING_KEY,
    noteAddressHashes: [
      ('0x1f529bedcc8fac70742c2679ed70778674f57a7d4a7ef70b7a21c776a85ee174') as Hex,
    ],
    expiresAt: String(expiresAtMs),
  } as unknown as PaymentRequest<Address>;

  return signPaymentRequest({
    signer: {
      address: DEMO_RECIPIENT_ACCOUNT.address as Address,
      signTypedData: async (params) =>
        DEMO_RECIPIENT_ACCOUNT.signTypedData(
          params as Parameters<typeof DEMO_RECIPIENT_ACCOUNT.signTypedData>[0],
        ),
    },
    chainId: DEFAULT_TESTNET_PROFILE.chainId,
    keystoreAddress: DEFAULT_TESTNET_PROFILE.deployment.keystore,
    keystoreViewingKey: BOB_DEMO_VIEWING_KEY,
    sdkRequest,
    expiresAtMs,
    memo: args.memo,
  });
}

/** Real EIP-712 + local Keystore mirror verification using @twofold/core verifySignedPaymentRequest(). */
export async function verifyDemoPaymentRequest(
  signed: SignedPaymentRequest,
): Promise<VerifiedPaymentRequest> {
  return verifySignedPaymentRequest({
    signed,
    expectedChainId: DEFAULT_TESTNET_PROFILE.chainId,
    expectedKeystoreAddress: DEFAULT_TESTNET_PROFILE.deployment.keystore,
    mirror: {
      async nullifyingKeyHash(account: string): Promise<bigint> {
        return account.toLowerCase() === DEMO_RECIPIENT_ACCOUNT.address.toLowerCase()
          ? BOB_DEMO_NULLIFYING_HASH
          : 0n;
      },
      async viewingKey(account: string): Promise<Hex> {
        return account.toLowerCase() === DEMO_RECIPIENT_ACCOUNT.address.toLowerCase()
          ? BOB_DEMO_VIEWING_KEY
          : (('0x' + '00'.repeat(32)) as Hex);
      },
    },
  });
}

/** Simulated local vault state matching the I1 fork MockAavePool / ppWETH 1:1 seed ratio. */
export const RECORDED_YIELD_VAULT_STATE: VaultMathState = {
  totalAssets: 1_000_000_000_000_000_000n,
  totalSupply: 1_000_000_000_000_000_000n,
  decimalsOffset: 0,
};

export interface LocalYieldCalculation {
  depositWei: bigint;
  vettingFeeWei: bigint;
  netUnderlyingWei: bigint;
  sharesOut: bigint;
  redeemWorthWei: bigint;
  routerQuotedUnderlyingIn: bigint;
  routerQuotedWithdrawOut: bigint;
  upstreamAmountRpcCalls: 0;
  allowanceInterceptedLocally: true;
}

export function computeLocalYieldQuote(amountBnb: string, vettingFeeBps = 10n): LocalYieldCalculation {
  const depositWei = parseEther(amountBnb);
  const vettingFeeWei = calcVettingFee(depositWei, vettingFeeBps);
  const netUnderlyingWei = depositWei > vettingFeeWei ? depositWei - vettingFeeWei : 0n;
  const sharesOut = erc4626PreviewDeposit(netUnderlyingWei, RECORDED_YIELD_VAULT_STATE);
  const redeemWorthWei = erc4626PreviewRedeem(sharesOut, RECORDED_YIELD_VAULT_STATE);
  const routerQuotedUnderlyingIn = routerQuote(sharesOut, vettingFeeBps, RECORDED_YIELD_VAULT_STATE).underlyingNeeded;
  const routerQuotedWithdrawOut = routerQuoteWithdraw(sharesOut, RECORDED_YIELD_VAULT_STATE);
  return {
    depositWei,
    vettingFeeWei,
    netUnderlyingWei,
    sharesOut,
    redeemWorthWei,
    routerQuotedUnderlyingIn,
    routerQuotedWithdrawOut,
    upstreamAmountRpcCalls: 0,
    allowanceInterceptedLocally: true,
  };
}

/** Initial recorded ACTIVE notes from I1 fork for interactive G8 note selection. */
export function createDemoActiveNotes(): Note[] {
  const labelA = '0x1f529bedcc8fac70742c2679ed70778674f57a7d4a7ef70b7a21c776a85ee174' as Hex;
  const labelB = '0x7c8e12ab34cd56ef789012ab34cd56ef789012ab34cd56ef789012ab34cd56ef' as Hex;
  return [
    {
      commitment: '0x261b14dbcf080b70094c5152cdeccae76b210ca28835778eb72abfdd5f3f6ad7' as Hex,
      label: labelA,
      value: parseEther('0.085').toString(),
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      status: NoteStatus.ACTIVE,
    } as unknown as Note,
    {
      commitment: '0x1a388bc58ed647fe4147fd395b839f41863f34c0b59c75b98491dc46ed23f6b0' as Hex,
      label: labelA,
      value: parseEther('0.04').toString(),
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      status: NoteStatus.ACTIVE,
    } as unknown as Note,
    {
      commitment: '0x1489c6fe4eb59723ffe54fe8587104b6316781c01cf4ca739b675eb94d763bb9' as Hex,
      label: labelB,
      value: parseEther('0.025').toString(),
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      status: NoteStatus.ACTIVE,
    } as unknown as Note,
  ];
}

export interface PlantedProbeResult {
  id: string;
  label: string;
  method: string;
  selectorOrParam: string;
  refused: boolean;
  message: string;
}

/**
 * Executes the real @twofold/core + @twofold/nym-transport strict EgressPolicy
 * against the 4 I1 planted targeted leaks + the SDK 1.1.0 ppWETH.allowance leak
 * directly inside the browser. Zero network traffic is emitted.
 */
export function runLiveEgressPolicyProbes(role: ContextRole = 'spend'): PlantedProbeResult[] {
  const policy = createProfileEgressPolicy(DEFAULT_TESTNET_PROFILE, role);
  const zeroWord = '00'.repeat(32);

  const probes: Array<{
    id: string;
    label: string;
    method: string;
    selectorOrParam: string;
    params: unknown[];
  }> = [
    {
      id: 'commitments',
      label: 'PoolVault.commitments(c)',
      method: 'eth_call',
      selectorOrParam: '0x49ce8997',
      params: [{ to: DEFAULT_TESTNET_PROFILE.deployment.poolVault, data: `0x49ce8997${zeroWord}` }, 'latest'],
    },
    {
      id: 'nullifyingKeys',
      label: 'Keystore.nullifyingKeys(alice)',
      method: 'eth_call',
      selectorOrParam: '0x696f0061',
      params: [{ to: DEFAULT_TESTNET_PROFILE.deployment.keystore, data: `0x696f0061${zeroWord}` }, 'latest'],
    },
    {
      id: 'previewRedeem',
      label: 'PPYieldToken.previewRedeem(amount)',
      method: 'eth_call',
      selectorOrParam: '0x4cdad506',
      params: [{ to: DEFAULT_TESTNET_PROFILE.deployment.entrypoint, data: `0x4cdad506${zeroWord}` }, 'latest'],
    },
    {
      id: 'unalignedLogs',
      label: 'Unaligned eth_getLogs (fromBlock: 0x123)',
      method: 'eth_getLogs',
      selectorOrParam: 'fromBlock: 0x123',
      params: [{ address: DEFAULT_TESTNET_PROFILE.deployment.poolVault, fromBlock: '0x123', toBlock: 'latest' }],
    },
    {
      id: 'allowanceLeak',
      label: 'ERC-20 ppWETH.allowance(owner, entrypoint)',
      method: 'eth_call',
      selectorOrParam: '0xdd62ed3e',
      params: [{ to: LIVE_CHAIN97_DEPLOYMENT.contracts.yieldShare, data: `0xdd62ed3e${zeroWord}${zeroWord}` }, 'latest'],
    },
  ];

  return probes.map((p) => {
    try {
      policy.checkRpc(p.method, p.params);
      return {
        id: p.id,
        label: p.label,
        method: p.method,
        selectorOrParam: p.selectorOrParam,
        refused: false,
        message: 'UNEXPECTED ALLOW',
      };
    } catch (err) {
      return {
        id: p.id,
        label: p.label,
        method: p.method,
        selectorOrParam: p.selectorOrParam,
        refused: err instanceof EgressRefused,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  });
}

/** Verifies exit IP separation between deposit and spend contexts. */
export function assertContextsDistinct(depositExitIp: string, spendExitIp: string): void {
  if (depositExitIp.trim() === spendExitIp.trim()) {
    throw new ExitIpCollisionError(spendExitIp, 'deposit');
  }
}

/**
 * Generates a real Poseidon-verified sample compliance receipt for instant auditing
 * and tamper-rejection testing in the `/verify` Receipt Auditor panel.
 */
export async function buildSampleComplianceReceipt(): Promise<{
  receipt: PaymentReceiptV1;
  mirrorCommitments: Set<bigint>;
}> {
  const receipt = await exportPaymentReceipt({
    chainId: DEFAULT_TESTNET_PROFILE.chainId,
    poolAddress: DEFAULT_TESTNET_PROFILE.deployment.poolVault,
    tokenId: NATIVE_ASSET_ADDRESS as Address,
    toRecipientWallet: DEMO_RECIPIENT_ACCOUNT.address as Address,
    valueWei: parseEther('0.04'),
    amountFormatted: '0.04 tBNB',
    txHash: '0x9291591f73bb22a54b1e4088aa21fc64876e997299a8861399d563b8378f8263' as Hex,
    explorerUrl:
      'https://testnet.bscscan.com/tx/0x9291591f73bb22a54b1e4088aa21fc64876e997299a8861399d563b8378f8263',
    memo: 'Twofold Private Payment #402 (Chain-97 Live Transfer · Offline Poseidon Sample Preimage)',
    label: '0x1f529bedcc8fac70742c2679ed70778674f57a7d4a7ef70b7a21c776a85ee174' as Hex,
    noteSecret: '0x99887766554433221100ffeeddccbbaa99887766554433221100ffeeddccbb01' as Hex,
  });
  return {
    receipt,
    mirrorCommitments: new Set([BigInt(receipt.note.commitment)]),
  };
}

let activeBrowserGuard: Guard | undefined;
let activeGuardOnViolation: ((v: GuardViolation) => void) | undefined;

/**
 * Arms and immediately seals the real @twofold/nym-transport browser leak guard on main thread.
 * Uses `allowSameOrigin: true` + `allowSameOriginWorker: true` so same-origin JS/WASM chunks
 * and the dedicated Groth16 Web Worker load cleanly while blocking all cross-origin clearnet traffic.
 */
export function armBrowserLeakGuard(
  onViolation: (v: GuardViolation) => void,
  opts?: { testnetLive?: boolean },
): Guard {
  activeGuardOnViolation = onViolation;
  const testnetLive = Boolean(opts?.testnetLive);
  const setupHosts = testnetLive
    ? [
        'validator.nymtech.net',
        'twofold-asp.sidecoo.com',
        'twofold-relay.sidecoo.com',
        'bsc-testnet-rpc.publicnode.com',
        '97.rpc.thirdweb.com',
      ]
    : ['validator.nymtech.net'];
  const guard = installBrowserGuard({
    setupHosts,
    tunnelPorts: [9001],
    allowSameOrigin: true,
    allowSameOriginWorker: true,
    onViolation,
  });
  if (!testnetLive) {
    guard.seal();
  }
  activeBrowserGuard = guard;
  return guard;
}

/**
 * Configures browser guard for explicit user-opted BSC Testnet live mode (allowing ONLY
 * Twofold's self-operated ASP/Relayer and pinned BSC Testnet RPCs, still blocking all CDNs/trackers).
 */
export function setBrowserGuardTestnetAllowlist(enabled: boolean): void {
  if (!activeBrowserGuard) return;
  activeBrowserGuard.uninstall();
  const setupHosts = enabled
    ? [
        'validator.nymtech.net',
        'twofold-asp.sidecoo.com',
        'twofold-relay.sidecoo.com',
        'bsc-testnet-rpc.publicnode.com',
        '97.rpc.thirdweb.com',
      ]
    : ['validator.nymtech.net'];
  const guard = installBrowserGuard({
    setupHosts,
    tunnelPorts: [9001],
    allowSameOrigin: true,
    allowSameOriginWorker: true,
    onViolation: activeGuardOnViolation,
  });
  if (!enabled) {
    guard.seal();
  }
  activeBrowserGuard = guard;
}

/** Live read-only Nym probe against 0xbow's BNB Smart Chain mainnet pool (chain 56).
 * Lazily loads the Nym mix-tunnel WASM chunk only when explicitly invoked by the user. */
export async function probeMainnetOverNym(): Promise<{
  overview: MainnetReadonlyOverview;
  routeEntries: number;
  clientId: string;
}> {
  // Temporarily allow validator.nymtech.net during Nym tunnel setup, then re-seal immediately once ready().
  const hadSealedGuard = activeBrowserGuard !== undefined;
  if (activeBrowserGuard) {
    activeBrowserGuard.uninstall();
    activeBrowserGuard = installBrowserGuard({
      setupHosts: ['validator.nymtech.net'],
      tunnelPorts: [9001],
      allowSameOrigin: true,
      onViolation: activeGuardOnViolation,
    });
  }
  const [{ createNymBackend, createTunnelContext, DEFAULT_DOH_ENDPOINTS: nymDoh }, { readMainnetOverview }] =
    await Promise.all([
      import('@twofold/nym-transport'),
      import('@twofold/core/mainnet.ts'),
    ]);
  const routeLog = new MemoryRouteLog();
  const policy = createProfileEgressPolicy(BSC_MAINNET_READONLY_PROFILE, 'readonly');
  const ctx = createTunnelContext({
    role: 'readonly',
    egress: policy,
    routeLog,
    backend: createNymBackend(),
    dohEndpoints: nymDoh,
  });
  try {
    await ctx.ready();
    activeBrowserGuard?.seal();
    const overview = await readMainnetOverview({ context: ctx });
    return {
      overview,
      routeEntries: routeLog.entries.length,
      clientId: ctx.clientId,
    };
  } finally {
    await ctx.close(true).catch(() => {});
    if (hadSealedGuard && activeBrowserGuard) {
      activeBrowserGuard.seal();
    }
  }
}
