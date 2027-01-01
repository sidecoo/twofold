export {
  TwofoldCoreError,
  ReadOnlyWalletError,
  ContextRoleError,
  InvalidPaymentRequestError,
  InsufficientBalanceError,
  ExitIpCollisionError,
  YieldMathError,
  ApprovalVerificationError,
  RelayQuoteError,
} from './errors.ts';

export { SILENT_LOGGER } from './logger.ts';

export {
  EPOCH_BLOCKS,
  BSC_MAINNET_PPUSDT_YIELD,
  BSC_MAINNET_READONLY_PROFILE,
  createBscMainnetProfile,
  createBscTestnetProfile,
} from './profiles.ts';
export {
  TARGETED_POOL_SELECTORS,
  countTargetedPoolReads,
  createProfileEgressPolicy,
} from './egress.ts';
export type {
  ChainProfileId,
  ChainProfile,
  CoreDeploymentAddresses,
  NativeYieldConfig,
  SwapTestnetConfig,
  BscTestnetProfileOverrides,
} from './profiles.ts';

export {
  KEY_DERIVATION_TYPES,
  deriveTwofoldKeys,
  createViemWalletSigner,
  createEip1193WalletSigner,
  createEphemeralWalletSigner,
} from './signer.ts';
export type {
  WalletSigner,
  TypedDataDomain,
  TypedDataParams,
  Eip1193ProviderLike,
  EphemeralWalletHandle,
} from './signer.ts';

export {
  MAX_FEE_BPS,
  SUPPLY_ROUNDING_BUFFER,
  LOCAL_YIELD_SELECTORS,
  mulDivFloor,
  mulDivCeil,
  calcVettingFee,
  erc4626PreviewDeposit,
  erc4626PreviewMint,
  erc4626PreviewRedeem,
  erc4626PreviewWithdraw,
  zapQuoteBuy,
  routerQuote,
  routerQuoteWithdraw,
  readVaultMathState,
  readVettingFeeBps,
  YieldLocalRpcInteractor,
} from './yield-math.ts';
export type { VaultMathState, YieldContractsConfig } from './yield-math.ts';

export {
  computeApprovalLeaf,
  fetchVerifiedAssociationSet,
  checkLocalApprovalStatus,
  checkLocalApprovalStatusWithRetry,
  isTransientAspRootMismatch,
} from './approval.ts';
export type { VerifiedAssociationSet, LocalApprovalResult } from './approval.ts';

export {
  CHECKED_PAYMENT_LINK_VERSION,
  PAYMENT_REQUEST_EIP712_TYPES,
  computePaymentLinkChecksum,
  encodeCheckedPaymentLink,
  parseCheckedPaymentLink,
  precheckCheckedPaymentLink,
  signPaymentRequest,
  verifySignedPaymentRequest,
} from './payment-request.ts';
export type {
  CheckedPaymentLinkEnvelope,
  CheckedPaymentLinkReport,
  CheckedPaymentLinkStatus,
  EncodedCheckedPaymentLink,
  KeystoreMirrorReader,
  ParsedCheckedPaymentLink,
  PaymentLinkCheckItem,
  SignedPaymentRequest,
  VerifiedPaymentRequest,
} from './payment-request.ts';

export {
  LocalKeystoreDirectory,
  isValidEvmAddress,
} from './keystore-directory.ts';
export type {
  KeystoreEntrySource,
  KeystoreLookupResult,
  KeystoreLookupStatus,
  LocalKeystoreEntry,
  MirrorKeystoreSnapshotLike,
} from './keystore-directory.ts';

export {
  PRIVACY_POINTS_TIERS,
  resolvePrivacyPointsTier,
  estimatePrivacyPoints,
} from './privacy-points.ts';
export type {
  PrivacyPointsEstimate,
  PrivacyPointsPositionEstimate,
  PrivacyPointsPositionInput,
  PrivacyPointsTier,
} from './privacy-points.ts';

export {
  formatShape,
  ShapeTracker,
  selectNotesForSpend,
  countDistinctLabels,
  checkLabelReuseForRecipient,
} from './shape.ts';
export type { SpendFlowKind, SpendShapeRecord, ShapeHistogram, SelectNotesOptions } from './shape.ts';

export {
  ERC5564_ANNOUNCEMENT_EVENT,
  deriveStealthPaymentTarget,
  createStealthRelayerInteractor,
  scanStealthAnnouncements,
} from './stealth.ts';
export type { StealthTarget, StealthRelayerHandle, DiscoveredStealthPayment } from './stealth.ts';

export {
  EXTRACT_GENERIC_SWAP_PARAMS_ABI,
  LIFI_DIAMOND_BSC_MAINNET,
  MOCK_ROUTER_ABI,
  SELECTOR_EXTRACT_GENERIC_SWAP_PARAMS,
  decodeLiFiGenericSwapCalldata,
  decodeMockRouterCalldata,
  SwapLocalRpcInteractor,
  createChain97MockSwapQuoteProvider,
} from './swaps.ts';
export type {
  DecodedLiFiGenericSwapCalldata,
  DecodedMockSwapCalldata,
  Chain97MockSwapProviderConfig,
} from './swaps.ts';

export {
  RECEIPT_TYPE,
  RECEIPT_VERSION,
  exportPaymentReceipt,
  verifyPaymentReceipt,
  encodeReceiptFragment,
  decodeReceiptFragment,
} from './receipt.ts';
export type {
  PaymentReceiptV1,
  ReceiptMirrorLookup,
  ReceiptVerificationStep,
  ReceiptVerificationResult,
} from './receipt.ts';

export { readMainnetOverview } from './mainnet.ts';
export type { MainnetReadonlyOverview, MainnetOverviewOptions } from './mainnet.ts';
export {
  MAINNET_APPROVE_GAS,
  MAINNET_YIELD_DEPOSIT_GAS,
  MAINNET_KEYSTORE_SETUP_GAS,
  DEFAULT_MAX_MAINNET_NET_COST_USD,
  evaluateMainnetYieldStealthQuote,
} from './mainnet-yield-quote.ts';
export type {
  MainnetYieldStealthQuoteInput,
  MainnetYieldStealthQuoteSummary,
} from './mainnet-yield-quote.ts';

export {
  TwofoldWallet,
  createTwofoldWallet,
  DEFAULT_MAX_RELAY_FEE_BPS,
  MAX_CONFIGURABLE_RELAY_FEE_BPS,
  assertRelayQuoteAcceptable,
  clearRelayerDetailsCache,
  fetchRelayerDetailsWithRetry,
} from './wallet.ts';
export type {
  CreateTwofoldWalletOptions,
  FetchRelayerDetailsOptions,
  RelayFeeCapOptions,
  RelayerQuoteLike,
  WalletBalanceSummary,
  DepositResult,
  TransferResult,
  StealthPayResult,
  WithdrawResult,
  YieldDepositResult,
  YieldWithdrawResult,
  RagequitResult,
  WithdrawAndSwapResult,
} from './wallet.ts';

export {
  PAYOUT_ROUTING_LENGTH,
  BOUND_PAYOUT_ROUTING_LENGTH,
  PR10_ERROR_SIGNATURES,
  PR10_ERROR_SELECTORS,
  WRONG_EPHEMERAL_PUBKEY,
  hexByteLength,
  computeAnnouncementHash,
  encodePlainPayoutData,
  encodeBoundPayoutData,
  decodePayoutData,
  checkPr10RelayCall,
  simulateIntL06aAttack,
} from './announcement-binding.ts';
export type {
  PayoutRouting,
  BoundAnnouncement,
  RelayEntryFunction,
  DecodedPayoutData,
  RelayCheckOutcome,
  IntL06aAttackId,
  IntL06aSimulationResult,
} from './announcement-binding.ts';

export {
  MAX_RELAY_BATCH,
  POOL_ROOT_HISTORY_SIZE,
  planBatchWithdrawal,
} from './batch-planner.ts';
export type {
  BatchProofSlice,
  RelayBatchWave,
  BatchWithdrawalPlan,
  PlanBatchWithdrawalOptions,
} from './batch-planner.ts';

export {
  DEFAULT_RELAYER_TRANSFER_CALLERS,
  isInPoolTransferEvent,
  computeEffectiveAnonymitySet,
  computeAnonymityReportFromSnapshot,
  evaluateSpendPrivacyAdvisory,
} from './anonymity-monitor.ts';
export type {
  MirrorDepositEvent,
  MirrorTransactEvent,
  MirrorRagequitEvent,
  AnonymityMonitorInput,
  AssetAnonymityMetrics,
  AnonymityMonitorReport,
  SpendPrivacyAdvisory,
  RawPublicEventSnapshot,
} from './anonymity-monitor.ts';

export {
  EIP1967_IMPLEMENTATION_SLOT,
  ZERO_IMPL_ADDRESS,
  VERIFIED_OXIDE_POOL_VAULT_IMPLEMENTATIONS,
  OXBOW_PQAI_DEC31_ADVISORY,
  OXBOW_BSC_MAINNET_PROXIES,
  ETHBEAT_COMPARISON_ROWS,
  evaluatePqaiOperationalPosture,
  parseEip1967Implementation,
  checkMainnetPqaiProxies,
  getBaselinePqaiWatchReport,
} from './pqai-watch.ts';
export type {
  OxbowPqaiAdvisory,
  PqaiOperationalPosture,
  PqaiWatchState,
  MainnetProxyBaseline,
  ProxyWatchEntry,
  ProxyWatchEntryStatus,
  PqaiWatchReport,
  StorageSlotReader,
  CheckMainnetPqaiOptions,
  EthbeatComparisonRow,
} from './pqai-watch.ts';

export {
  DUAL_VERIFIER_LAB_DISCLAIMER,
  DUAL_VERIFIER_LAB_ERROR_SELECTOR,
  CHAIN97_DUAL_VERIFIER_LAB,
  DUAL_VERIFIER_LAB_ABI,
  SecondVerifierRefusalError,
  verifyRemoteAttestation,
  assertSecondVerifierEndpointAllowed,
  prepareWitnessForSecondVerifier,
  simulateForgeProofLabOffline,
  runLiveChain97ForgeProofLab,
} from './second-verifier.ts';
export type {
  SecondVerifierRefusalReason,
  SecondVerifierAttestation,
  VerifiedSecondVerifierEnvelope,
  ForgeProofLabOutcome,
} from './second-verifier.ts';
