import { NATIVE_ASSET_ADDRESS, NoteStatus, type Address, type Hex, type Note, type PaymentRequest } from '@0xbow/privacy-pools-v2-sdk';
import type { RecipientIdentifier } from '@0xbow/privacy-pools-v2-sdk/stealth';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { formatEther, parseEther } from 'viem';

import {
  BSC_MAINNET_PPUSDT_YIELD,
  BSC_MAINNET_READONLY_PROFILE,
  EPOCH_BLOCKS,
  createBscMainnetProfile,
  createBscTestnetProfile,
  type ChainProfile,
} from '@twofold/core/profiles.ts';
import {
  TARGETED_POOL_SELECTORS,
  countTargetedPoolReads,
  createProfileEgressPolicy,
} from '@twofold/core/egress.ts';
import {
  computeApprovalLeaf,
  isTransientAspRootMismatch,
} from '@twofold/core/approval.ts';
import {
  assertRelayQuoteAcceptable,
  clearRelayerDetailsCache,
  fetchRelayerDetailsWithRetry,
} from '@twofold/core/wallet.ts';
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
  checkLabelReuseForRecipient,
  countDistinctLabels,
  formatShape,
  selectNotesForSpend,
  type SpendShapeRecord,
} from '@twofold/core/shape.ts';
import {
  CHECKED_PAYMENT_LINK_VERSION,
  computePaymentLinkChecksum,
  encodeCheckedPaymentLink,
  parseCheckedPaymentLink,
  precheckCheckedPaymentLink,
  signPaymentRequest,
  verifySignedPaymentRequest,
  type CheckedPaymentLinkReport,
  type EncodedCheckedPaymentLink,
  type SignedPaymentRequest,
  type VerifiedPaymentRequest,
} from '@twofold/core/payment-request.ts';
import {
  LocalKeystoreDirectory,
  isValidEvmAddress,
  type KeystoreLookupResult,
  type LocalKeystoreEntry,
} from '@twofold/core/keystore-directory.ts';
import {
  PRIVACY_POINTS_TIERS,
  estimatePrivacyPoints,
  resolvePrivacyPointsTier,
  type PrivacyPointsEstimate,
  type PrivacyPointsPositionInput,
  type PrivacyPointsTier,
} from '@twofold/core/privacy-points.ts';
import { deriveStealthPaymentTarget } from '@twofold/core/stealth.ts';
import {
  LIFI_DIAMOND_BSC_MAINNET,
  SwapLocalRpcInteractor,
  createChain97MockSwapQuoteProvider,
  decodeLiFiGenericSwapCalldata,
  decodeMockRouterCalldata,
  type DecodedLiFiGenericSwapCalldata,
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
  DEFAULT_RELAYER_TRANSFER_CALLERS,
  computeAnonymityReportFromSnapshot,
  computeEffectiveAnonymitySet,
  evaluateSpendPrivacyAdvisory,
  type AnonymityMonitorReport,
  type RawPublicEventSnapshot,
  type SpendPrivacyAdvisory,
} from '@twofold/core/anonymity-monitor.ts';
import {
  EIP1967_IMPLEMENTATION_SLOT,
  ETHBEAT_COMPARISON_ROWS,
  OXBOW_BSC_MAINNET_PROXIES,
  OXBOW_PQAI_DEC31_ADVISORY,
  VERIFIED_OXIDE_POOL_VAULT_IMPLEMENTATIONS,
  checkMainnetPqaiProxies,
  evaluatePqaiOperationalPosture,
  getBaselinePqaiWatchReport,
  type EthbeatComparisonRow,
  type OxbowPqaiAdvisory,
  type PqaiOperationalPosture,
  type PqaiWatchReport,
  type PqaiWatchState,
} from '@twofold/core/pqai-watch.ts';
import {
  CHAIN97_DUAL_VERIFIER_LAB,
  DUAL_VERIFIER_LAB_DISCLAIMER,
  DUAL_VERIFIER_LAB_ERROR_SELECTOR,
  SecondVerifierRefusalError,
  assertSecondVerifierEndpointAllowed,
  prepareWitnessForSecondVerifier,
  runLiveChain97ForgeProofLab,
  simulateForgeProofLabOffline,
  verifyRemoteAttestation,
  type ForgeProofLabOutcome,
  type SecondVerifierAttestation,
  type VerifiedSecondVerifierEnvelope,
} from '@twofold/core/second-verifier.ts';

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
  CHECKED_PAYMENT_LINK_VERSION,
  DEFAULT_DOH_ENDPOINTS,
  DEFAULT_RELAYER_TRANSFER_CALLERS,
  DENIED_SELECTORS,
  EPOCH_BLOCKS,
  EgressRefused,
  ExitIpCollisionError,
  InvalidPaymentRequestError,
  LIFI_DIAMOND_BSC_MAINNET,
  LOCAL_YIELD_SELECTORS,
  LocalKeystoreDirectory,
  NATIVE_ASSET_ADDRESS,
  PRIVACY_POINTS_TIERS,
  ShapeTracker,
  SwapLocalRpcInteractor,
  TARGETED_POOL_SELECTORS,
  assertRelayQuoteAcceptable,
  clearRelayerDetailsCache,
  fetchRelayerDetailsWithRetry,
  calcVettingFee,
  checkLabelReuseForRecipient,
  computeApprovalLeaf,
  computePaymentLinkChecksum,
  countDistinctLabels,
  countTargetedPoolReads,
  createBscMainnetProfile,
  createBscTestnetProfile,
  createChain97MockSwapQuoteProvider,
  createEip1193WalletSigner,
  createEphemeralWalletSigner,
  createProfileEgressPolicy,
  isTransientAspRootMismatch,
  isValidEvmAddress,
  decodeLiFiGenericSwapCalldata,
  decodeMockRouterCalldata,
  decodeReceiptFragment,
  deriveStealthPaymentTarget,
  deriveTwofoldKeys,
  encodeCheckedPaymentLink,
  encodeReceiptFragment,
  erc4626PreviewDeposit,
  erc4626PreviewRedeem,
  estimatePrivacyPoints,
  exportPaymentReceipt,
  formatEther,
  formatShape,
  parseCheckedPaymentLink,
  parseEther,
  precheckCheckedPaymentLink,
  resolvePrivacyPointsTier,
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
  computeAnonymityReportFromSnapshot,
  computeEffectiveAnonymitySet,
  evaluateSpendPrivacyAdvisory,
  EIP1967_IMPLEMENTATION_SLOT,
  ETHBEAT_COMPARISON_ROWS,
  OXBOW_BSC_MAINNET_PROXIES,
  OXBOW_PQAI_DEC31_ADVISORY,
  VERIFIED_OXIDE_POOL_VAULT_IMPLEMENTATIONS,
  checkMainnetPqaiProxies,
  evaluatePqaiOperationalPosture,
  getBaselinePqaiWatchReport,
  CHAIN97_DUAL_VERIFIER_LAB,
  DUAL_VERIFIER_LAB_DISCLAIMER,
  DUAL_VERIFIER_LAB_ERROR_SELECTOR,
  SecondVerifierRefusalError,
  assertSecondVerifierEndpointAllowed,
  prepareWitnessForSecondVerifier,
  runLiveChain97ForgeProofLab,
  simulateForgeProofLabOffline,
  verifyRemoteAttestation,
};

export type {
  AnonymityMonitorReport,
  BatchWithdrawalPlan,
  BoundAnnouncement,
  ChainProfile,
  CheckedPaymentLinkReport,
  ContextRole,
  DecodedLiFiGenericSwapCalldata,
  DecodedMockSwapCalldata,
  EncodedCheckedPaymentLink,
  EphemeralWalletHandle,
  EthbeatComparisonRow,
  Guard,
  GuardViolation,
  IntL06aAttackId,
  IntL06aSimulationResult,
  KeystoreLookupResult,
  LocalKeystoreEntry,
  MainnetReadonlyOverview,
  Note,
  OxbowPqaiAdvisory,
  PaymentReceiptV1,
  PayoutRouting,
  PqaiOperationalPosture,
  PqaiWatchReport,
  PqaiWatchState,
  ForgeProofLabOutcome,
  SecondVerifierAttestation,
  VerifiedSecondVerifierEnvelope,
  PrivacyPointsEstimate,
  PrivacyPointsPositionInput,
  PrivacyPointsTier,
  RawPublicEventSnapshot,
  ReceiptVerificationResult,
  SignedPaymentRequest,
  SpendPrivacyAdvisory,
  SpendShapeRecord,
  VaultMathState,
  VerifiedPaymentRequest,
  WalletSigner,
};

/**
 * Pre-registered Chain-97 Keystore recipient address (verified on-chain viewingKey != 0x0)
 * so manual Flow 2 transfers succeed out-of-the-box without hitting RecipientViewingKeyUnregistered.
 */
export const CHAIN97_REGISTERED_RECIPIENT =
  '0x3e8230F377b7216c2561f8727Bcd20489683fFF7' as Address;

/** Default chain-97 profile wired to the live BSC Testnet deployment addresses with verified ASP snapshot seeding. */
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
  seedFromSnapshot: true,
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

/** Compresses a 65-byte uncompressed secp256k1 public key (`0x04<x><y>`) to 33-byte compressed hex (`0x02/0x03<x>`). */
function compressSecp256k1PubKey(uncompressed: Hex): Hex {
  const clean = uncompressed.replace(/^0x/, '');
  if (clean.length === 66 && (clean.startsWith('02') || clean.startsWith('03'))) {
    return `0x${clean.toLowerCase()}` as Hex;
  }
  if (clean.length !== 130 || !clean.startsWith('04')) {
    throw new Error('Expected 65-byte uncompressed secp256k1 public key');
  }
  const xHex = clean.slice(2, 66);
  const yLastByte = parseInt(clean.slice(128, 130), 16);
  const prefix = yLastByte % 2 === 0 ? '02' : '03';
  return `0x${prefix}${xHex.toLowerCase()}` as Hex;
}

export interface FreshSessionRecipient {
  readonly address: Address;
  readonly payoutAddress: Address;
  readonly stealthMetaUri: string;
}

/**
 * Generates a fresh per-session CSPRNG recipient address, 0-nonce payout address,
 * and ERC-5564 canonical stealth meta-address (no static G/2G or Anvil test accounts).
 */
export function generateFreshSessionRecipient(): FreshSessionRecipient {
  const recipientAcct = privateKeyToAccount(generatePrivateKey());
  const payoutAcct = privateKeyToAccount(generatePrivateKey());
  const spendAcct = privateKeyToAccount(generatePrivateKey());
  const viewAcct = privateKeyToAccount(generatePrivateKey());
  const spendCompressed = compressSecp256k1PubKey(spendAcct.publicKey as Hex).slice(2);
  const viewCompressed = compressSecp256k1PubKey(viewAcct.publicKey as Hex).slice(2);
  return {
    address: recipientAcct.address as Address,
    payoutAddress: payoutAcct.address as Address,
    stealthMetaUri: `st:eth:0x${spendCompressed}${viewCompressed}`,
  };
}

/**
 * Ephemeral session invoice signer (fresh CSPRNG key per browser session for offline EIP-712
 * payment-request sign/verify demonstration — zero well-known Anvil private keys exposed to users).
 */
const SESSION_INVOICE_PK = generatePrivateKey();
const SESSION_INVOICE_VIEWING_KEY = generatePrivateKey();
const SESSION_INVOICE_NULLIFYING_HASH = BigInt(generatePrivateKey()) % (1n << 250n);

export const DEMO_RECIPIENT_ACCOUNT = privateKeyToAccount(SESSION_INVOICE_PK);
export const DEMO_RECIPIENT_VIEWING_KEY = SESSION_INVOICE_VIEWING_KEY;

/** Fresh per-session ERC-5564 stealth meta-address URI (generated via CSPRNG, never static G || 2G). */
export const DEFAULT_STEALTH_META_URI = generateFreshSessionRecipient().stealthMetaUri;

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
  chainId?: number;
  keystoreAddress?: Address;
}): Promise<SignedPaymentRequest> {
  const targetChainId = args.chainId ?? DEFAULT_TESTNET_PROFILE.chainId;
  const targetKeystore = args.keystoreAddress ?? DEFAULT_TESTNET_PROFILE.deployment.keystore;
  const wei = parseEther(args.amountBnb);
  const expiresAtMs = Date.now() + Math.max(1, args.expiresInMinutes) * 60_000;
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  const randHex = ('0x' + Array.from(randomBytes, (b) => b.toString(16).padStart(2, '0')).join('')) as Hex;

  const sdkRequest: PaymentRequest<Address> = {
    version: '1',
    chainId: targetChainId,
    tokenId: NATIVE_ASSET_ADDRESS as Address,
    amount: wei.toString(),
    paymentId: randHex,
    tag: ('0x' + randHex.slice(2, 18)) as Hex,
    paymentPubKey: SESSION_INVOICE_VIEWING_KEY,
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
    chainId: targetChainId,
    keystoreAddress: targetKeystore,
    keystoreViewingKey: SESSION_INVOICE_VIEWING_KEY,
    sdkRequest,
    expiresAtMs,
    memo: args.memo,
  });
}

/** Real EIP-712 + local Keystore mirror verification using @twofold/core verifySignedPaymentRequest(). */
export async function verifyDemoPaymentRequest(
  signed: SignedPaymentRequest,
  opts?: { expectedChainId?: number; expectedKeystoreAddress?: Address },
): Promise<VerifiedPaymentRequest> {
  return verifySignedPaymentRequest({
    signed,
    expectedChainId: opts?.expectedChainId ?? DEFAULT_TESTNET_PROFILE.chainId,
    expectedKeystoreAddress: opts?.expectedKeystoreAddress ?? DEFAULT_TESTNET_PROFILE.deployment.keystore,
    mirror: {
      async nullifyingKeyHash(account: string): Promise<bigint> {
        return account.toLowerCase() === DEMO_RECIPIENT_ACCOUNT.address.toLowerCase()
          ? SESSION_INVOICE_NULLIFYING_HASH
          : 0n;
      },
      async viewingKey(account: string): Promise<Hex> {
        return account.toLowerCase() === DEMO_RECIPIENT_ACCOUNT.address.toLowerCase()
          ? SESSION_INVOICE_VIEWING_KEY
          : (('0x' + '00'.repeat(32)) as Hex);
      },
    },
  });
}

/** Runs local 0-RPC v1.10.1 Checked Payment Link precheck against active chain/pool/keystore bindings. */
export async function precheckBrowserPaymentLink(args: {
  readonly input: string;
  readonly expectedChainId: number;
  readonly expectedPoolAddress: Address;
  readonly expectedKeystoreAddress: Address;
  readonly includeDemoMirror?: boolean;
}): Promise<CheckedPaymentLinkReport> {
  return precheckCheckedPaymentLink({
    input: args.input,
    expectedChainId: args.expectedChainId,
    expectedPoolAddress: args.expectedPoolAddress,
    expectedKeystoreAddress: args.expectedKeystoreAddress,
    mirror: args.includeDemoMirror
      ? {
          async nullifyingKeyHash(account: string): Promise<bigint> {
            return account.toLowerCase() === DEMO_RECIPIENT_ACCOUNT.address.toLowerCase()
              ? SESSION_INVOICE_NULLIFYING_HASH
              : 0n;
          },
          async viewingKey(account: string): Promise<Hex> {
            return account.toLowerCase() === DEMO_RECIPIENT_ACCOUNT.address.toLowerCase()
              ? SESSION_INVOICE_VIEWING_KEY
              : (('0x' + '00'.repeat(32)) as Hex);
          },
        }
      : undefined,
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

/** Initial recorded ACTIVE notes from I1 fork for interactive G8 note selection (Recorded Evidence mode only). */
export function createDemoActiveNotes(): Note[] {
  const labelA = '0x1f529bedcc8fac70742c2679ed70778674f57a7d4a7ef70b7a21c776a85ee174' as Hex;
  const labelB = '0x2c014964f3a8e19d7b52c04e81a6f92d34e7b5c18a2f094d6e3a17c85b423cb5' as Hex;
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
 * Builds an explicitly labelled offline Poseidon self-test receipt fixture (H2 & H3 honesty fix:
 * never attaches a live Chain-97 txHash to synthetic preimage values, and never injected into
 * live on-chain snapshot verification — only used when the auditor explicitly tests offline
 * Poseidon recomputation / tamper rejection without a live session receipt).
 */
export async function buildSampleComplianceReceipt(): Promise<{
  receipt: PaymentReceiptV1;
  mirrorCommitments: Map<bigint, bigint>;
  isOfflineFixture: true;
}> {
  const fixtureTimestamp = 1797611436n; // 2026-12-18T16:30:36Z (I1 fork capture era)
  const receipt = await exportPaymentReceipt({
    chainId: DEFAULT_TESTNET_PROFILE.chainId,
    poolAddress: DEFAULT_TESTNET_PROFILE.deployment.poolVault,
    tokenId: NATIVE_ASSET_ADDRESS as Address,
    toRecipientWallet: DEMO_RECIPIENT_ACCOUNT.address as Address,
    valueWei: parseEther('0.04'),
    amountFormatted: '0.04 tBNB',
    txHash: '0xcb6f1e0236e1684246abc66d4553c4edacafcea2c1465efb8beb386a9ee8a635' as Hex,
    memo: 'Offline I1 Fork Poseidon Self-Test Fixture (not a live Chain-97 tx claim — run live Alice -> Bob flow for an on-chain receipt)',
    label: '0x1f529bedcc8fac70742c2679ed70778674f57a7d4a7ef70b7a21c776a85ee174' as Hex,
    noteSecret: '0x4d7e8a9c1b2f305162738495a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f' as Hex,
  });
  return {
    receipt,
    mirrorCommitments: new Map([[BigInt(receipt.note.commitment), fixtureTimestamp]]),
    isOfflineFixture: true,
  };
}

let activeBrowserGuard: Guard | undefined;
let activeGuardOnViolation: ((v: GuardViolation) => void) | undefined;

const LIVE_BROWSER_ALLOWLIST_HOSTS = [
  'validator.nymtech.net',
  'twofold-asp.sidecoo.com',
  'twofold-relay.sidecoo.com',
  'bsc-testnet-rpc.publicnode.com',
  '97.rpc.thirdweb.com',
  'bsc-rpc.publicnode.com',
  'api-v2.0xbow.io',
  'v2.fastrelay.xyz',
];

/**
 * Arms and optionally seals the real @twofold/nym-transport browser leak guard on main thread.
 * Uses `allowSameOrigin: true` + `allowSameOriginWorker: true` so same-origin JS/WASM chunks
 * and the dedicated Groth16 Web Worker load cleanly while blocking all unauthorized origins.
 */
export function armBrowserLeakGuard(
  onViolation: (v: GuardViolation) => void,
  opts?: { testnetLive?: boolean },
): Guard {
  activeGuardOnViolation = onViolation;
  const liveAllowed = Boolean(opts?.testnetLive);
  const setupHosts = liveAllowed ? LIVE_BROWSER_ALLOWLIST_HOSTS : ['validator.nymtech.net'];
  const guard = installBrowserGuard({
    setupHosts,
    tunnelPorts: [9001],
    allowSameOrigin: true,
    allowSameOriginWorker: true,
    onViolation,
  });
  if (!liveAllowed) {
    guard.seal();
  }
  activeBrowserGuard = guard;
  return {
    open: () => activeBrowserGuard?.open(),
    seal: () => activeBrowserGuard?.seal(),
    allowTunnelHost: (host: string) => activeBrowserGuard?.allowTunnelHost(host),
    uninstall: () => {
      activeBrowserGuard?.uninstall();
      activeBrowserGuard = undefined;
    },
    get violations() {
      return activeBrowserGuard?.violations ?? [];
    },
  };
}

/**
 * Configures browser guard for live network modes (allowing ONLY Twofold's Chain-97 ASP/Relayer,
 * official 0xbow BSC Mainnet endpoints, and pinned BSC RPCs, still blocking all CDNs/trackers).
 */
export function setBrowserGuardTestnetAllowlist(enabled: boolean): void {
  if (!activeBrowserGuard) return;
  activeBrowserGuard.uninstall();
  const setupHosts = enabled ? LIVE_BROWSER_ALLOWLIST_HOSTS : ['validator.nymtech.net'];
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
