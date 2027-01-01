import {
  AddressSchema,
  HttpASPDataProvider,
  InMemoryStorageService,
  NATIVE_ASSET_ADDRESS,
  NoteStatus,
  PoolSessionBuilder,
  RelayerInteractor,
  ViemRPCInteractor,
  bigintToHex,
  relayerInfoFromDetails,
  type Address,
  type EncryptedStorageServiceConfig,
  type Hash,
  type Hex,
  type ICircuitArtifacts,
  type IGroth16Prover,
  type IStorageService,
  type ISwapQuoteProvider,
  type Note,
  type ProtocolKeys,
  type RelayerChainDetails,
  type RelayerInfo,
  type TxReceipt,
  type YieldDeployment,
  type YieldSessions,
} from '@0xbow/privacy-pools-v2-sdk';
import type { RecipientIdentifier, ScanCredentials } from '@0xbow/privacy-pools-v2-sdk/stealth';
import { createPublicClient, defineChain, keccak256, toBytes, zeroAddress, type PublicClient } from 'viem';

import {
  MemoryStore,
  createChainMirror,
  viemBlockSource,
  type Mirror,
  type MirrorStore,
} from '../../chain-mirror/src/index.js';
import type { ContextRole, TunnelContext } from '../../nym-transport/src/index.browser.ts';

import {
  checkLocalApprovalStatus,
  checkLocalApprovalStatusWithRetry,
  type LocalApprovalResult,
} from './approval.ts';
import {
  checkPr10RelayCall,
  decodePayoutData,
  encodeBoundPayoutData,
} from './announcement-binding.ts';
import {
  ContextRoleError,
  ExitIpCollisionError,
  ReadOnlyWalletError,
  RelayQuoteError,
  TwofoldCoreError,
} from './errors.ts';
import { SILENT_LOGGER } from './logger.ts';
import { readMainnetOverview, type MainnetReadonlyOverview } from './mainnet.ts';
import {
  signPaymentRequest,
  verifySignedPaymentRequest,
  type SignedPaymentRequest,
  type VerifiedPaymentRequest,
} from './payment-request.ts';
import type { ChainProfile } from './profiles.ts';
import {
  ShapeTracker,
  countDistinctLabels,
  selectNotesForSpend,
  type ShapeHistogram,
  type SpendShapeRecord,
} from './shape.ts';
import { deriveTwofoldKeys, type WalletSigner } from './signer.ts';
import {
  createStealthRelayerInteractor,
  deriveStealthPaymentTarget,
  scanStealthAnnouncements,
  type DiscoveredStealthPayment,
  type StealthRelayerHandle,
} from './stealth.ts';
import {
  LIFI_DIAMOND_BSC_MAINNET,
  SwapLocalRpcInteractor,
  createChain97MockSwapQuoteProvider,
} from './swaps.ts';
import {
  YieldLocalRpcInteractor,
  erc4626PreviewRedeem,
  readVaultMathState,
  readVettingFeeBps,
  routerQuote,
  type YieldContractsConfig,
} from './yield-math.ts';

export const DEFAULT_MAX_RELAY_FEE_BPS = 500; // 5%
export const MAX_CONFIGURABLE_RELAY_FEE_BPS = 1000; // 10%
const RELAY_FEE_BPS_DENOMINATOR = 10_000n;

export interface RelayFeeCapOptions {
  /** Max allowed relayer fee in basis points (default: 500 = 5%, capped at <= 1000 bps unless `allowHighRelayFee` is true). */
  readonly maxRelayFeeBps?: number;
  /** Explicit caller override to permit `maxRelayFeeBps > 1000` (still strictly enforces `feeAmount < amount`). */
  readonly allowHighRelayFee?: boolean;
}

export interface RelayerQuoteLike {
  readonly feeAmount: string;
  readonly amountSent?: string;
  readonly feeCommitment?: {
    readonly feeAmount?: string;
    readonly amountSent?: string;
  };
}

function parseQuoteBigInt(raw: string | bigint | undefined, label: string): bigint {
  if (typeof raw === 'bigint') {
    if (raw < 0n) throw new RelayQuoteError(`${label} must be non-negative`);
    return raw;
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new RelayQuoteError(`${label} is missing or empty`);
  }
  try {
    const parsed = BigInt(raw);
    if (parsed < 0n) throw new RelayQuoteError(`${label} must be non-negative`);
    return parsed;
  } catch (err) {
    if (err instanceof RelayQuoteError) throw err;
    throw new RelayQuoteError(`${label} is not a valid integer: ${raw}`);
  }
}

function resolveMaxRelayFeeBps(
  requestedBps: number | undefined,
  defaultBps: number,
  allowHighRelayFee?: boolean,
): number {
  const effective = requestedBps ?? defaultBps;
  if (!Number.isInteger(effective) || effective < 0 || effective >= 10_000) {
    throw new RelayQuoteError(`maxRelayFeeBps must be an integer in [0, 9999], got ${String(effective)}`);
  }
  if (!allowHighRelayFee && effective > MAX_CONFIGURABLE_RELAY_FEE_BPS) {
    throw new RelayQuoteError(
      `maxRelayFeeBps (${effective}) exceeds maximum configurable cap (${MAX_CONFIGURABLE_RELAY_FEE_BPS} bps); pass allowHighRelayFee: true to override`,
    );
  }
  return effective;
}

/**
 * Client-side defense against malicious relayer quotes (H-01):
 * - Enforces `feeAmount < expectedAmount` and `feeAmount <= floor(expectedAmount * maxRelayFeeBps / 10_000)`.
 * - Enforces quote/commitment consistency for `feeAmount` and `amountSent`.
 * - In `gross` mode (`yieldWithdraw`), enforces `quote.amountSent === expectedAmount` (caller `shareAmount`).
 * - In `net` mode (`withdraw`, `stealthPay`, `coldRegisterAndWithdraw`), enforces `quote.amountSent === expectedAmount + feeAmount`.
 */
export function assertRelayQuoteAcceptable(
  quote: RelayerQuoteLike,
  params: {
    readonly expectedAmount: bigint;
    readonly mode: 'gross' | 'net' | 'gross-or-net' | 'swap' | 'transfer';
    readonly maxRelayFeeBps?: number;
    readonly defaultMaxRelayFeeBps?: number;
    readonly allowHighRelayFee?: boolean;
  },
): { readonly feeAmount: bigint; readonly amountSent: bigint } {
  const { expectedAmount, mode } = params;
  if (expectedAmount <= 0n) {
    throw new RelayQuoteError(`relayed amount must be positive, got ${expectedAmount}`);
  }

  const effectiveBps = resolveMaxRelayFeeBps(
    params.maxRelayFeeBps,
    params.defaultMaxRelayFeeBps ?? DEFAULT_MAX_RELAY_FEE_BPS,
    params.allowHighRelayFee,
  );

  const feeAmount = parseQuoteBigInt(quote.feeAmount, 'quote.feeAmount');
  if (quote.feeCommitment?.feeAmount !== undefined) {
    const commitmentFee = parseQuoteBigInt(quote.feeCommitment.feeAmount, 'quote.feeCommitment.feeAmount');
    if (commitmentFee !== feeAmount) {
      throw new RelayQuoteError(
        `relayer quote.feeCommitment.feeAmount (${commitmentFee}) does not match quote.feeAmount (${feeAmount})`,
      );
    }
  }

  if (feeAmount >= expectedAmount) {
    throw new RelayQuoteError(
      `relayer fee (${feeAmount}) must be strictly less than relayed amount (${expectedAmount})`,
    );
  }

  const maxAllowedFee = (expectedAmount * BigInt(effectiveBps)) / RELAY_FEE_BPS_DENOMINATOR;
  if (feeAmount > maxAllowedFee) {
    throw new RelayQuoteError(
      `relayer fee (${feeAmount}) exceeds client cap ${maxAllowedFee} (${effectiveBps} bps of ${expectedAmount})`,
    );
  }

  if (mode === 'transfer' && (quote.amountSent === undefined || quote.amountSent === '')) {
    return { feeAmount, amountSent: expectedAmount + feeAmount };
  }

  const amountSent =
    mode === 'swap' && (quote.amountSent === undefined || quote.amountSent === '')
      ? expectedAmount
      : parseQuoteBigInt(quote.amountSent, 'quote.amountSent');
  const expectedAmountSent =
    mode === 'gross' || mode === 'swap'
      ? expectedAmount
      : mode === 'gross-or-net' || mode === 'transfer'
        ? amountSent === expectedAmount
          ? expectedAmount
          : expectedAmount + feeAmount
        : expectedAmount + feeAmount;
  if (amountSent !== expectedAmountSent) {
    throw new RelayQuoteError(
      `relayer quote.amountSent (${amountSent}) does not match expected ${mode === 'gross' ? 'shareAmount' : mode === 'swap' ? 'gross swap amount' : 'amount + feeAmount'} (${expectedAmountSent})`,
    );
  }

  if (quote.feeCommitment?.amountSent !== undefined) {
    const commitmentAmountSent = parseQuoteBigInt(quote.feeCommitment.amountSent, 'quote.feeCommitment.amountSent');
    if (commitmentAmountSent !== expectedAmountSent) {
      throw new RelayQuoteError(
        `relayer quote.feeCommitment.amountSent (${commitmentAmountSent}) does not match expected ${mode === 'gross' ? 'shareAmount' : mode === 'swap' ? 'gross swap amount' : 'amount + feeAmount'} (${expectedAmountSent})`,
      );
    }
  }

  return { feeAmount, amountSent };
}

export interface WalletBalanceSummary {
  readonly tokenId: Address;
  readonly active: bigint;
  readonly pending: bigint;
  readonly spent: bigint;
  readonly exited: bigint;
  readonly rejected: bigint;
  readonly activeCount: number;
}

export interface CreateTwofoldWalletOptions {
  readonly profile: ChainProfile;
  readonly role: ContextRole;
  /** Ready (or to-be-ready) TunnelContext from @twofold/nym-transport. */
  readonly context: TunnelContext;
  /** Signer (required for non-readonly profiles; omitted in bsc-mainnet-readonly). */
  readonly signer?: WalletSigner;
  /** Pre-derived protocol keys (if omitted, derived deterministically via signer EIP-712). */
  readonly protocolKeys?: ProtocolKeys;
  /** Inner storage for the SDK's encrypted at-rest store (default: InMemoryStorageService). */
  readonly storage?: IStorageService;
  /** Passphrase for SDK at-rest XChaCha20-Poly1305 encryption. Never persisted. */
  readonly storagePassphrase?: string;
  /** Optional scrypt KDF params override (e.g. cheaper params in unit/fork tests). */
  readonly storageKdfParams?: EncryptedStorageServiceConfig['kdfParams'];
  /** Per-context mirror log store (default: MemoryStore; never share across deposit & spend contexts). */
  readonly mirrorStore?: MirrorStore;
  /** Circuit artifacts provider (browser cache/URLs) or directory path (Node/CLI). */
  readonly circuitArtifacts?: ICircuitArtifacts;
  readonly circuitArtifactsDir?: string;
  readonly circuitGatewayUrls?: string[];
  /** Optional custom Groth16 prover (e.g. timed prover in benchmarks/tests). */
  readonly prover?: IGroth16Prover;
  /** Optional pre-fetched public relayer `/v1/details` (avoids redundant GETs across sessions). */
  readonly relayerDetails?: RelayerChainDetails<Address>;
  /** Initial persisted spend-shape history (for CLI/web session continuity). */
  readonly initialShapes?: readonly SpendShapeRecord[];
  /** Callback invoked when a spend shape is recorded (for CLI/web persistence). */
  readonly onShapeRecorded?: (record: SpendShapeRecord) => void;
  /** Optional logger for mirror operational summaries (counts/ranges only). */
  readonly mirrorLogger?: (line: string) => void;
  /** Optional pre-fetched public ASP EventSnapshot for snapshot-seeded mainnet mirrors (verified on-chain via tunnel). */
  readonly preloadedSnapshot?: import('@0xbow/privacy-pools-v2-sdk').EventSnapshot;
  /** Exit IPs previously used by the opposite role (deposit vs spend); colliding operations fail closed (RT-12). */
  readonly forbiddenExitIps?: ReadonlySet<string> | readonly string[];
  /** Label of the opposite role for ExitIpCollisionError messages (default: opposite of `role`). */
  readonly forbiddenExitRole?: string;
  /** Default client-side relay fee cap in bps for withdrawals (default: 500 = 5%, max 1000). */
  readonly maxRelayFeeBps?: number;
  /** Optional swap quote provider override (e.g. LiFiSwapQuoteProvider on BSC Mainnet). */
  readonly swapQuoteProvider?: ISwapQuoteProvider;
  /** Optional allowlisted LiFi-compatible swap routers decoded locally with 0 RPC leaks. */
  readonly allowedSwapRouters?: readonly Address[];
  /** Optional callback invoked when `/v1/details` hits HTTP 429 and retries after `retry-after-relay`. */
  readonly onRelayerRateLimitRetry?: (retryAfterSec: number, attempt: number) => void;
}

const RELAYER_DETAILS_TTL_MS = 5 * 60_000;
const relayerDetailsCache = new Map<string, { value: RelayerChainDetails<Address>; expiresAt: number }>();
const relayerDetailsInflight = new Map<string, Promise<RelayerChainDetails<Address>>>();

/** Clears the in-process `/v1/details` cache (intended for tests or manual force-refresh). */
export function clearRelayerDetailsCache(): void {
  relayerDetailsCache.clear();
  relayerDetailsInflight.clear();
}

export interface FetchRelayerDetailsOptions {
  readonly maxRetries?: number;
  readonly maxWaitMs?: number;
  readonly defaultRetrySec?: number;
  readonly bypassCache?: boolean;
  readonly onRateLimitRetry?: (retryAfterSec: number, attempt: number) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

function extractHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { status?: unknown; statusCode?: unknown; message?: unknown };
  if (typeof e.status === 'number') return e.status;
  if (typeof e.statusCode === 'number') return e.statusCode;
  if (typeof e.message === 'string' && /\b429\b/.test(e.message)) return 429;
  return undefined;
}

function extractRetryAfterSec(err: unknown, fallbackSec: number): number {
  if (err && typeof err === 'object') {
    const e = err as { retryAfterSeconds?: unknown; retryAfter?: unknown; headers?: Record<string, string> };
    if (typeof e.retryAfterSeconds === 'number' && e.retryAfterSeconds > 0) return e.retryAfterSeconds;
    if (typeof e.retryAfter === 'number' && e.retryAfter > 0) return e.retryAfter;
    const h =
      e.headers?.['retry-after-relay'] ??
      e.headers?.['retry-after-details'] ??
      e.headers?.['retry-after'];
    if (h) {
      const parsed = Number.parseInt(h, 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return fallbackSec;
}

/**
 * Fetches `/v1/details/evm/:chainId` with in-process TTL caching (5 min), concurrent in-flight
 * deduplication, and automatic HTTP 429 retry honoring `retry-after-relay` / `retry-after-details`
 * so concurrent Alice/Bob or multi-visitor sessions do not abort on transient rate limits.
 */
export async function fetchRelayerDetailsWithRetry(
  httpClient: { get<T>(url: string): Promise<T> },
  url: string,
  opts: FetchRelayerDetailsOptions = {},
): Promise<RelayerChainDetails<Address>> {
  const now = Date.now();
  if (!opts.bypassCache) {
    const cached = relayerDetailsCache.get(url);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    const inflight = relayerDetailsInflight.get(url);
    if (inflight) return inflight;
  }

  const maxRetries = opts.maxRetries ?? 2;
  const maxWaitMs = opts.maxWaitMs ?? 65_000;
  const defaultRetrySec = opts.defaultRetrySec ?? 5;
  const sleepFn = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const run = (async () => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const value = await httpClient.get<RelayerChainDetails<Address>>(url);
        relayerDetailsCache.set(url, { value, expiresAt: Date.now() + RELAYER_DETAILS_TTL_MS });
        return value;
      } catch (err) {
        if (extractHttpStatus(err) === 429 && attempt < maxRetries) {
          const retrySec = extractRetryAfterSec(err, defaultRetrySec);
          const waitMs = Math.min(Math.max(1_000, retrySec * 1_000), maxWaitMs);
          opts.onRateLimitRetry?.(Math.ceil(waitMs / 1_000), attempt + 1);
          await sleepFn(waitMs);
          continue;
        }
        throw err;
      }
    }
  })();

  if (!opts.bypassCache) {
    relayerDetailsInflight.set(url, run);
  }
  try {
    return await run;
  } finally {
    if (relayerDetailsInflight.get(url) === run) {
      relayerDetailsInflight.delete(url);
    }
  }
}

export interface DepositResult {
  readonly txHash: Hash;
  readonly commitment: Hash;
  readonly label: Hex;
  readonly value: bigint;
  readonly tokenId: Address;
}

export interface TransferResult {
  readonly txHash: Hash;
  readonly amount: bigint;
  readonly relayerFee: string;
  readonly shape: SpendShapeRecord;
  readonly recipientCommitments: readonly Hash[];
}

export interface StealthPayResult {
  readonly txHash: Hash;
  readonly stealthAddress: Address;
  readonly ephemeralPubKey: Hex;
  readonly metadata: Hex;
  readonly schemeId: Hex;
  readonly amount: bigint;
  readonly relayerFee: string;
  readonly shape: SpendShapeRecord;
}

export interface WithdrawResult {
  readonly txHash: Hash;
  readonly recipient: Address;
  readonly amount: bigint;
  readonly relayerFee: string;
  readonly shape: SpendShapeRecord;
}

export interface YieldDepositResult {
  readonly txHash: Hash;
  readonly shareToken: Address;
  readonly shares: bigint;
  readonly underlyingNeeded: bigint;
  readonly maxUnderlyingIn: bigint;
  readonly commitment: Hash;
  readonly label: Hex;
}

export interface YieldWithdrawResult {
  readonly txHash: Hash;
  readonly shareToken: Address;
  readonly recipient: Address;
  readonly shareAmount: bigint;
  readonly quotedUnderlyingOut: bigint;
  readonly minUnderlyingOut: bigint;
  readonly relayerFee: string;
  readonly shape: SpendShapeRecord;
}

export interface RagequitResult {
  readonly txHash: Hash;
  readonly commitment: Hash;
}

export interface WithdrawAndSwapResult {
  readonly txHash: Hash;
  readonly recipient: Address;
  readonly tokenIn: Address;
  readonly outputToken: Address;
  readonly netSwapAmount: bigint;
  readonly minOutputAmount: bigint;
  readonly relayerFee: string;
  readonly swapTarget: Address;
  readonly dustRecipient: Address;
  readonly localDecodedCalls: number;
  readonly shape: SpendShapeRecord;
}

type SdkSession = Awaited<ReturnType<PoolSessionBuilder['create']>> & {
  yieldFor(tokenAddress: Address): YieldSessions | undefined;
};

/**
 * Single cross-environment wallet API for both the CLI and the future browser app.
 * Every network read/write goes through the supplied `TunnelContext`, every note/nullifier/Keystore
 * read is answered locally by `@twofold/chain-mirror`, and every amount-bearing yield read is
 * computed locally from global contract state.
 */
export class TwofoldWallet {
  readonly profile: ChainProfile;
  readonly role: ContextRole;
  readonly context: TunnelContext;
  readonly address?: Address;
  readonly mirror?: Mirror;
  readonly rpcInteractor?: YieldLocalRpcInteractor;
  readonly swapRpcInteractor?: SwapLocalRpcInteractor;
  readonly session?: SdkSession;

  private readonly signer?: WalletSigner;
  private readonly relayerInfo?: RelayerInfo<Address>;
  private readonly relayerDetails?: RelayerChainDetails<Address>;
  private readonly relayerHandle?: StealthRelayerHandle;
  private readonly rawAsp?: HttpASPDataProvider;
  private readonly publicClient: PublicClient;
  private readonly shapes: ShapeTracker;
  private readonly onShapeRecorded?: (record: SpendShapeRecord) => void;
  private readonly forbiddenExitIps: ReadonlySet<string>;
  private readonly forbiddenExitRole: string;
  private readonly defaultMaxRelayFeeBps: number;
  private readonly allowedSwapRouters: ReadonlySet<string>;
  private exitIsolationVerified = false;

  private constructor(init: {
    profile: ChainProfile;
    role: ContextRole;
    context: TunnelContext;
    address?: Address;
    signer?: WalletSigner;
    mirror?: Mirror;
    rpcInteractor?: YieldLocalRpcInteractor;
    swapRpcInteractor?: SwapLocalRpcInteractor;
    session?: SdkSession;
    relayerInfo?: RelayerInfo<Address>;
    relayerDetails?: RelayerChainDetails<Address>;
    relayerHandle?: StealthRelayerHandle;
    rawAsp?: HttpASPDataProvider;
    publicClient: PublicClient;
    shapes: ShapeTracker;
    onShapeRecorded?: (record: SpendShapeRecord) => void;
    forbiddenExitIps?: ReadonlySet<string>;
    forbiddenExitRole?: string;
    defaultMaxRelayFeeBps?: number;
    allowedSwapRouters?: ReadonlySet<string>;
  }) {
    this.profile = init.profile;
    this.role = init.role;
    this.context = init.context;
    this.address = init.address;
    this.signer = init.signer;
    this.mirror = init.mirror;
    this.rpcInteractor = init.rpcInteractor;
    this.swapRpcInteractor = init.swapRpcInteractor;
    this.session = init.session;
    this.relayerInfo = init.relayerInfo;
    this.relayerDetails = init.relayerDetails;
    this.relayerHandle = init.relayerHandle;
    this.rawAsp = init.rawAsp;
    this.publicClient = init.publicClient;
    this.shapes = init.shapes;
    this.onShapeRecorded = init.onShapeRecorded;
    this.forbiddenExitIps = init.forbiddenExitIps ?? new Set<string>();
    this.forbiddenExitRole =
      init.forbiddenExitRole ?? (init.role === 'deposit' ? 'spend' : init.role === 'spend' ? 'deposit' : 'other');
    this.defaultMaxRelayFeeBps = init.defaultMaxRelayFeeBps ?? DEFAULT_MAX_RELAY_FEE_BPS;
    this.allowedSwapRouters = init.allowedSwapRouters ?? new Set<string>();
  }

  static async create(options: CreateTwofoldWalletOptions): Promise<TwofoldWallet> {
    const { profile, role, context } = options;
    if (context.role !== role) {
      throw new ContextRoleError('create wallet', context.role, role);
    }
    await context.ready();

    const chain = defineChain({
      id: profile.chainId,
      name: profile.name,
      nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
      rpcUrls: { default: { http: [profile.rpcUrl] } },
    });
    const publicClient = createPublicClient({
      chain,
      transport: context.viemTransport(profile.rpcUrl),
    }) as PublicClient;

    const shapes = new ShapeTracker(options.initialShapes ?? []);

    const forbiddenExitIps = options.forbiddenExitIps
      ? new Set<string>(options.forbiddenExitIps)
      : new Set<string>();

    const defaultMaxRelayFeeBps = resolveMaxRelayFeeBps(
      options.maxRelayFeeBps,
      DEFAULT_MAX_RELAY_FEE_BPS,
      false,
    );

    // Read-only mainnet mode: no keys, no SDK session needed; all reads go through TunnelContext.
    if (profile.readOnly || role === 'readonly') {
      return new TwofoldWallet({
        profile,
        role,
        context,
        publicClient,
        shapes,
        onShapeRecorded: options.onShapeRecorded,
        forbiddenExitIps,
        forbiddenExitRole: options.forbiddenExitRole,
        defaultMaxRelayFeeBps,
      });
    }

    if (!options.signer) {
      throw new TwofoldCoreError('signer is required for non-readonly wallet profiles');
    }

    const httpClient = context.httpClient();

    // Upstream ViemRPCInteractor built on context.viemTransport() WITHOUT minFromBlock (INTERFACES.md).
    const upstreamRpc = new ViemRPCInteractor(
      {
        publicClient: publicClient as never,
        chunkSize: profile.epochBlocks,
      },
      { logger: SILENT_LOGGER },
    );

    // SDK 1.1.0's HttpASPDataProvider.getEventSnapshot() validates the snapshot envelope with a
    // schema that strips the raw `notes` array returned by 0xbow's `/public/event-snapshot/payload`.
    // Capture valid raw encrypted note rows from that exact same bulk HTTP response (0 extra calls)
    // so snapshot-seeded Local Chain Mirrors can discover pre-snapshot notes without per-client cursors.
    type RawSnapshotNote = {
      blockNumber: string;
      txHash: string;
      hint: string;
      ephemeralPubKey: string;
      encryptedPayload: string;
    };
    const snapshotNotesRef: { current?: RawSnapshotNote[] } = {};
    const readCapturedSnapshotNotes = (): RawSnapshotNote[] | undefined => snapshotNotesRef.current;
    const aspHttpClient: typeof httpClient = {
      get: async <T>(url: string, opts?: Parameters<typeof httpClient.get>[1]): Promise<T> => {
        const res = await httpClient.get<T>(url, opts);
        if (url.includes('/public/event-snapshot/payload') && res && typeof res === 'object') {
          const rawNotes = (res as { notes?: unknown }).notes;
          if (Array.isArray(rawNotes)) {
            snapshotNotesRef.current = rawNotes.filter(
              (n): n is RawSnapshotNote =>
                Boolean(n) &&
                typeof n === 'object' &&
                typeof (n as RawSnapshotNote).blockNumber === 'string' &&
                typeof (n as RawSnapshotNote).txHash === 'string' &&
                typeof (n as RawSnapshotNote).hint === 'string' &&
                typeof (n as RawSnapshotNote).ephemeralPubKey === 'string' &&
                typeof (n as RawSnapshotNote).encryptedPayload === 'string' &&
                (n as RawSnapshotNote).encryptedPayload.length > 2,
            );
          }
        }
        return res;
      },
      post: httpClient.post.bind(httpClient),
      getBinary: httpClient.getBinary.bind(httpClient),
    };

    const rawAsp = new HttpASPDataProvider(
      {
        aspUrl: profile.aspUrl,
        chainId: profile.chainId,
        entrypointAddress: profile.deployment.entrypoint,
        httpClient: aspHttpClient,
      },
      { logger: SILENT_LOGGER },
    );

    const mirrorAsp = new Proxy(rawAsp, {
      get(target, prop, receiver) {
        if (prop === 'getEventSnapshot') {
          return async () => {
            snapshotNotesRef.current = undefined;
            const snap = await target.getEventSnapshot();
            const captured = readCapturedSnapshotNotes();
            if (captured && captured.length > 0) {
              return { ...snap, notes: captured };
            }
            return snap;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const mirror = await createChainMirror({
      chainId: profile.chainId,
      deployment: {
        poolVault: profile.deployment.poolVault,
        entrypoint: profile.deployment.entrypoint,
        keystore: profile.deployment.keystore,
        aspRegistry: profile.deployment.aspRegistry,
        relay: profile.deployment.privacyPoolRelay,
      },
      deploymentBlock: profile.deploymentBlock,
      epochBlocks: profile.epochBlocks,
      maxLogRange: profile.epochBlocks < 10_000n ? profile.epochBlocks : 10_000n,
      seedFromSnapshot: profile.seedFromSnapshot,
      preloadedSnapshot: options.preloadedSnapshot,
      upstream: upstreamRpc,
      asp: mirrorAsp,
      store: options.mirrorStore ?? new MemoryStore(),
      blocks: viemBlockSource(publicClient as never),
      logger: options.mirrorLogger,
    });

    const yieldConfigs: YieldContractsConfig[] = [];
    if (profile.yieldNative) {
      yieldConfigs.push({
        vault: profile.yieldNative.share,
        router: profile.yieldNative.router,
        zap: profile.yieldNative.zap,
        entrypoint: profile.deployment.entrypoint,
      });
    }
    const yieldRpcInteractor = new YieldLocalRpcInteractor(mirror.rpcInteractor(), yieldConfigs);
    const lifiRouters: Address[] =
      options.allowedSwapRouters && options.allowedSwapRouters.length > 0
        ? [...options.allowedSwapRouters]
        : profile.chainId === 56
          ? [LIFI_DIAMOND_BSC_MAINNET]
          : [];
    const swapRpcInteractor = new SwapLocalRpcInteractor(
      yieldRpcInteractor,
      profile.swaps ? [profile.swaps.mockRouter] : [],
      lifiRouters,
    );
    const allowedSwapRouters = new Set<string>([
      ...(profile.swaps ? [profile.swaps.mockRouter.toLowerCase()] : []),
      ...lifiRouters.map((r) => r.toLowerCase()),
    ]);

    // Only `spend` contexts talk to the relayer; `deposit` contexts send 0 requests to the relayer (SPEC G3).
    let relayerDetails: RelayerChainDetails<Address> | undefined;
    let relayerInfo: RelayerInfo<Address> | undefined;
    let relayerHandle: StealthRelayerHandle | undefined;
    if (role === 'spend') {
      const detailsUrl = `${profile.relayerUrl.replace(/\/$/, '')}/v1/details/evm/${profile.chainId}`;
      relayerDetails =
        options.relayerDetails ??
        (await fetchRelayerDetailsWithRetry(httpClient, detailsUrl, {
          onRateLimitRetry: options.onRelayerRateLimitRetry,
        }));
      relayerInfo = relayerInfoFromDetails(
        { url: profile.relayerUrl, name: `twofold-${profile.chainId}` },
        relayerDetails,
      );
      const baseRelayer = new RelayerInteractor(
        { relayers: [relayerInfo], httpClient, addressSchema: AddressSchema },
        { logger: SILENT_LOGGER },
      );
      relayerHandle = createStealthRelayerInteractor(baseRelayer);
    } else {
      // Deposit-only stub IRelayerInteractor: makes 0 network calls to the relayer and refuses any relay attempt.
      const refuseDepositRelay = (method: string) => () => {
        throw new ContextRoleError(method, 'deposit', 'spend');
      };
      const depositOnlyRelayer = {
        getRelayers: async () => [],
        getChainDetails: refuseDepositRelay('getChainDetails'),
        getTransferQuote: refuseDepositRelay('getTransferQuote'),
        getWithdrawalQuote: refuseDepositRelay('getWithdrawalQuote'),
        getBatchWithdrawalQuote: refuseDepositRelay('getBatchWithdrawalQuote'),
        getSwapQuote: refuseDepositRelay('getSwapQuote'),
        relayTransfer: refuseDepositRelay('relayTransfer'),
        relayWithdrawal: refuseDepositRelay('relayWithdrawal'),
        relayBatchWithdrawal: refuseDepositRelay('relayBatchWithdrawal'),
        relaySwap: refuseDepositRelay('relaySwap'),
        submitRelayedRegistration: refuseDepositRelay('submitRelayedRegistration'),
        relayRegisterAndWithdrawal: refuseDepositRelay('relayRegisterAndWithdrawal'),
        relayWithAnnounce: refuseDepositRelay('relayWithAnnounce'),
      } as unknown as RelayerInteractor<Address>;
      relayerHandle = createStealthRelayerInteractor(depositOnlyRelayer);
    }

    const protocolKeys = options.protocolKeys ?? (await deriveTwofoldKeys(options.signer, profile.chainId));
    mirror.registerLocalAuthHint(
      options.signer.address,
      BigInt(protocolKeys.privateNullifyingKey),
      BigInt(protocolKeys.privateRevocableKey),
    );

    // At-rest encryption on: derive an ephemeral passphrase from the viewing key if caller did not supply one.
    const passphrase =
      options.storagePassphrase ??
      keccak256(toBytes(`twofold-storage-v1:${profile.chainId}:${options.signer.address}:${protocolKeys.viewingPrivateKey}`));

    const innerStorage = options.storage ?? new InMemoryStorageService();

    const baseConfig = {
      chainId: profile.chainId,
      rpcUrl: profile.rpcUrl,
      ownerAddress: options.signer.address,
      deployment: {
        poolAddress: profile.deployment.poolVault,
        entrypointAddress: profile.deployment.entrypoint,
        keystoreAddress: profile.deployment.keystore,
        aspRegistryAddress: profile.deployment.aspRegistry,
        relaySwapsAddress: profile.deployment.relaySwaps ?? (zeroAddress as Address),
      },
      deploymentBlock: bigintToHex(profile.deploymentBlock),
      protocolKeys,
      logger: SILENT_LOGGER,
      ...(options.circuitArtifactsDir ? { circuitArtifactsDir: options.circuitArtifactsDir } : {}),
      ...(options.circuitGatewayUrls ? { circuitGatewayUrls: options.circuitGatewayUrls } : {}),
      ...(options.signer.walletInteractorConfig ? { walletInteractor: options.signer.walletInteractorConfig } : {}),
    };

    let builder = PoolSessionBuilder.fromConfig(baseConfig)
      .withHttpClient(httpClient)
      .withRpcInteractor(swapRpcInteractor)
      .withAspDataProvider(mirror.aspDataProvider(rawAsp))
      .withRelayerInteractor(relayerHandle.interactor)
      .withEncryptedStorage({
        inner: innerStorage,
        passphrase,
        ...(options.storageKdfParams ? { kdfParams: options.storageKdfParams } : {}),
      });

    if (options.signer.walletInteractor && !options.signer.walletInteractorConfig) {
      builder = builder.withWalletInteractor(options.signer.walletInteractor) as typeof builder;
    }
    if (options.circuitArtifacts) {
      builder = builder.withCircuitArtifacts(options.circuitArtifacts) as typeof builder;
    }
    if (options.prover) {
      builder = builder.withGroth16Prover(options.prover);
    }

    if (profile.yieldNative) {
      const y: YieldDeployment = {
        ppRouter: profile.yieldNative.router,
        nativeMode: profile.yieldNative.nativeMode ?? true,
        zap: profile.yieldNative.zap,
        ppUSDC: profile.yieldNative.share,
        ppUSDCDecimals: profile.yieldNative.shareDecimals,
        underlying: profile.yieldNative.underlying,
        underlyingDecimals: profile.yieldNative.underlyingDecimals,
        underlyingSymbol: profile.yieldNative.underlyingSymbol ?? 'WETH',
      };
      builder = builder.withYieldDeployments([y]);
    }

    if (options.swapQuoteProvider) {
      builder = builder.withSwapQuoteProvider(options.swapQuoteProvider);
    } else if (profile.swaps) {
      builder = builder.withSwapQuoteProvider(
        createChain97MockSwapQuoteProvider({ mockRouterAddress: profile.swaps.mockRouter }),
      );
    }

    const session = (await builder.create()) as SdkSession;

    return new TwofoldWallet({
      profile,
      role,
      context,
      address: options.signer.address,
      signer: options.signer,
      mirror,
      rpcInteractor: yieldRpcInteractor,
      swapRpcInteractor,
      session,
      relayerInfo,
      relayerDetails,
      relayerHandle,
      rawAsp,
      publicClient,
      shapes,
      onShapeRecorded: options.onShapeRecorded,
      forbiddenExitIps,
      forbiddenExitRole: options.forbiddenExitRole,
      defaultMaxRelayFeeBps,
      allowedSwapRouters,
    });
  }

  // ---------------------------------------------------------------------------
  // Context & role guards

  private assertWritable(action: string, requiredRole: 'deposit' | 'spend' | 'any-writable'): {
    session: SdkSession;
    mirror: Mirror;
    rpc: YieldLocalRpcInteractor;
    relayerInfo?: RelayerInfo<Address>;
    relayerHandle: StealthRelayerHandle;
    rawAsp: HttpASPDataProvider;
    signer: WalletSigner;
  } {
    if (this.profile.readOnly) throw new ReadOnlyWalletError(action);
    if (this.role === 'readonly') throw new ContextRoleError(action, this.role, requiredRole);
    if (requiredRole !== 'any-writable' && this.role !== requiredRole) {
      throw new ContextRoleError(action, this.role, requiredRole);
    }
    if (!this.session || !this.mirror || !this.rpcInteractor || !this.relayerHandle || !this.rawAsp || !this.signer) {
      throw new TwofoldCoreError(`wallet session is not initialized for "${action}"`);
    }
    if (requiredRole === 'spend' && !this.relayerInfo) {
      throw new TwofoldCoreError(`relayer details are not initialized for "${action}"`);
    }
    return {
      session: this.session,
      mirror: this.mirror,
      rpc: this.rpcInteractor,
      relayerInfo: this.relayerInfo,
      relayerHandle: this.relayerHandle,
      rawAsp: this.rawAsp,
      signer: this.signer,
    };
  }

  /**
   * SPEC §5.2 rule 2: verifies this context's exit IP differs from the other context's last exit IP(s).
   */
  async verifyExitDiffersFrom(otherExitIp: string | ReadonlySet<string> | readonly string[] | undefined, otherRole: string): Promise<string> {
    const mine = await this.context.exitIp();
    if (!otherExitIp) return mine;
    if (typeof otherExitIp === 'string') {
      if (mine === otherExitIp) throw new ExitIpCollisionError(mine, otherRole);
    } else {
      for (const ip of otherExitIp) {
        if (mine === ip) throw new ExitIpCollisionError(mine, otherRole);
      }
    }
    return mine;
  }

  /** Internal RT-12 exit-IP isolation check enforced before sensitive write operations. */
  private async assertExitIsolation(): Promise<void> {
    if (this.forbiddenExitIps.size === 0 || this.exitIsolationVerified) return;
    await this.verifyExitDiffersFrom(this.forbiddenExitIps, this.forbiddenExitRole);
    this.exitIsolationVerified = true;
  }

  // ---------------------------------------------------------------------------
  // Sync, balance, notes, approval

  async sync(opts?: { fromBlock?: bigint; toBlock?: bigint }): Promise<{ syncedTo: bigint; discovered: number }> {
    const { session, mirror } = this.assertWritable('sync', 'any-writable');
    const { syncedTo } = await mirror.sync(opts?.toBlock !== undefined ? { toBlock: opts.toBlock } : undefined);
    // RT-06: always verify mirrored roots and ASP snapshot integrity against on-chain roots before trusting notes.
    await mirror.verify();
    const fromHex = bigintToHex(opts?.fromBlock ?? this.profile.deploymentBlock);
    const discovered = await session.discoverNotes({ fromBlock: fromHex });
    return { syncedTo, discovered: discovered.length };
  }

  async verifyMirror(): Promise<void> {
    if (!this.mirror) throw new TwofoldCoreError('no chain mirror initialized');
    await this.mirror.verify();
  }

  async notes(filter?: { tokenId?: Address; status?: NoteStatus }): Promise<Note[]> {
    const { session } = this.assertWritable('notes', 'any-writable');
    let list = (await session.exportAccount()).notes as Note[];
    if (filter?.tokenId) {
      const t = filter.tokenId.toLowerCase();
      list = list.filter((n) => String(n.tokenId).toLowerCase() === t);
    }
    if (filter?.status) {
      list = list.filter((n) => n.status === filter.status);
    }
    return list;
  }

  async balance(tokenId: Address = NATIVE_ASSET_ADDRESS as Address): Promise<WalletBalanceSummary> {
    const list = await this.notes({ tokenId });
    let active = 0n;
    let pending = 0n;
    let spent = 0n;
    let exited = 0n;
    let rejected = 0n;
    let activeCount = 0;
    for (const n of list) {
      const v = BigInt(n.value);
      switch (n.status) {
        case NoteStatus.ACTIVE:
          active += v;
          activeCount += 1;
          break;
        case NoteStatus.PENDING:
          pending += v;
          break;
        case NoteStatus.SPENT:
          spent += v;
          break;
        case NoteStatus.EXITED:
        case NoteStatus.EXIT_PENDING:
          exited += v;
          break;
        case NoteStatus.REJECTED:
          rejected += v;
          break;
      }
    }
    return { tokenId, active, pending, spent, exited, rejected, activeCount };
  }

  /**
   * Local approval status from the root-verified association-set leaf list.
   * Accepts either a note commitment (looked up in local notes) or a deposit label hex directly.
   * Never calls `GET /labels/:n/status`.
   */
  async approvalStatus(
    commitmentOrLabel: Hex,
    opts?: { maxTransientRetries?: number; retryDelayMs?: number },
  ): Promise<LocalApprovalResult> {
    const { rawAsp, rpc, session } = this.assertWritable('approvalStatus', 'any-writable');
    const allNotes = (await session.exportAccount()).notes as Note[];
    const matched = allNotes.find((n) => n.commitment.toLowerCase() === commitmentOrLabel.toLowerCase());
    const label = (matched ? matched.label : commitmentOrLabel) as Hex;
    if (opts?.maxTransientRetries !== undefined && opts.maxTransientRetries > 0) {
      return checkLocalApprovalStatusWithRetry({
        label,
        asp: rawAsp,
        rpc,
        aspRegistryAddress: this.profile.deployment.aspRegistry,
        maxTransientRetries: opts.maxTransientRetries,
        retryDelayMs: opts.retryDelayMs,
      });
    }
    return checkLocalApprovalStatus({
      label,
      asp: rawAsp,
      rpc,
      aspRegistryAddress: this.profile.deployment.aspRegistry,
    });
  }

  // ---------------------------------------------------------------------------
  // Keystore & Deposit context flows (F3, F9, F13 deposit)

  async isKeystoreRegistered(): Promise<boolean> {
    const { session } = this.assertWritable('isKeystoreRegistered', 'any-writable');
    return session.isKeystoreRegistered();
  }

  async registerKeystore(): Promise<{ alreadyRegistered: boolean; txHashes: Hash[] }> {
    const { session } = this.assertWritable('registerKeystore', 'deposit');
    await this.assertExitIsolation();
    if (await session.isKeystoreRegistered()) {
      return { alreadyRegistered: true, txHashes: [] };
    }
    const receipts = await session.registerKeystore();
    return { alreadyRegistered: false, txHashes: receipts.map((r) => r.txHash as Hash) };
  }

  async deposit(args: { amount: bigint; tokenId?: Address }): Promise<DepositResult> {
    const { session } = this.assertWritable('deposit', 'deposit');
    await this.assertExitIsolation();
    const tokenId = args.tokenId ?? (NATIVE_ASSET_ADDRESS as Address);
    const prepared = await session.prepareDeposit({
      tokenId,
      value: bigintToHex(args.amount),
    });
    const receipt = await session.executeDeposit(prepared);
    if (!receipt.status) {
      throw new TwofoldCoreError(`deposit transaction reverted: ${receipt.txHash}`);
    }
    return {
      txHash: receipt.txHash as Hash,
      commitment: prepared.pendingNote.commitment as Hash,
      label: prepared.pendingNote.label as Hex,
      value: BigInt(prepared.pendingNote.value),
      tokenId,
    };
  }

  async ragequit(args: { commitment: Hash }): Promise<RagequitResult> {
    const { session } = this.assertWritable('ragequit', 'deposit');
    await this.assertExitIsolation();
    const receipt = await session.rageQuit({ commitment: args.commitment });
    if (!receipt.status) {
      throw new TwofoldCoreError(`ragequit transaction reverted: ${receipt.txHash}`);
    }
    return {
      txHash: receipt.txHash as Hash,
      commitment: args.commitment,
    };
  }

  // ---------------------------------------------------------------------------
  // Yield (native BNB, local math — zero amount-bearing upstream reads)

  async yieldPreviewRedeem(shares: bigint, shareToken?: Address): Promise<bigint> {
    const { rpc } = this.assertWritable('yieldPreviewRedeem', 'any-writable');
    const vault = shareToken ?? this.profile.yieldNative?.share;
    if (!vault) throw new TwofoldCoreError('no native yield deployment configured in chain profile');
    const state = await readVaultMathState(rpc, vault);
    return erc4626PreviewRedeem(shares, state);
  }

  async yieldQuote(sharesValue: bigint): Promise<{ underlyingNeeded: bigint; totalShares: bigint }> {
    const { rpc } = this.assertWritable('yieldQuote', 'any-writable');
    const y = this.profile.yieldNative;
    if (!y) throw new TwofoldCoreError('no native yield deployment configured in chain profile');
    const [state, feeBps] = await Promise.all([
      readVaultMathState(rpc, y.share),
      readVettingFeeBps(rpc, this.profile.deployment.entrypoint, y.share),
    ]);
    const q = routerQuote(sharesValue, feeBps, state);
    return { underlyingNeeded: q.underlyingNeeded, totalShares: q.total };
  }

  async yieldDeposit(args: { budget: bigint; shareToken?: Address }): Promise<YieldDepositResult> {
    const { session, signer, rpc } = this.assertWritable('yieldDeposit', 'deposit');
    await this.assertExitIsolation();
    const share = args.shareToken ?? this.profile.yieldNative?.share;
    if (!share) throw new TwofoldCoreError('no native yield deployment configured in chain profile');
    const ys = session.yieldFor(share);
    if (!ys) throw new TwofoldCoreError(`SDK session has no yield namespace for ${share}`);
    if (!signer.sendTransaction) {
      throw new TwofoldCoreError('signer.sendTransaction is required for yieldDeposit');
    }

    const isNativeYield = this.profile.yieldNative?.nativeMode !== false;
    const sized = await ys.deposit.sizeSharesForBudget(args.budget);
    const prepared = isNativeYield
      ? await rpc.withNativeYieldDepositAllowanceBypass(share, () =>
          ys.deposit.prepareYieldDeposit({
            value: sized.shares,
            maxUnderlyingIn: sized.maxUnderlyingIn,
          }),
        )
      : await rpc.withErc20YieldDepositAllowanceBypass(
          share,
          this.profile.yieldNative!.underlying,
          this.profile.yieldNative!.router,
          () =>
            ys.deposit.prepareYieldDeposit({
              value: sized.shares,
              maxUnderlyingIn: sized.maxUnderlyingIn,
            }),
        );
    if (isNativeYield && prepared.approvalTxs.length !== 0) {
      throw new TwofoldCoreError('native yield deposit unexpectedly required ERC-20 approval transactions');
    }
    for (const approvalTx of prepared.approvalTxs as Array<{ to: Address; data: Hex; value?: string }>) {
      const approvalHash = await signer.sendTransaction({
        to: approvalTx.to,
        data: approvalTx.data,
        value: BigInt(approvalTx.value ?? '0'),
      });
      const approvalReceipt = await rpc.waitForTransactionReceipt(approvalHash);
      if (!approvalReceipt.status) {
        throw new TwofoldCoreError(`yield approval transaction reverted: ${approvalHash}`);
      }
    }
    const tx = prepared.depositTx as { to: Address; data: Hex; value: string };
    const txHash = await signer.sendTransaction({
      to: tx.to,
      data: tx.data,
      value: BigInt(tx.value),
    });
    const receipt = await rpc.waitForTransactionReceipt(txHash);
    if (!receipt.status) {
      throw new TwofoldCoreError(`yield deposit transaction reverted: ${txHash}`);
    }
    return {
      txHash,
      shareToken: share,
      shares: sized.shares,
      underlyingNeeded: prepared.underlyingNeeded,
      maxUnderlyingIn: prepared.maxUnderlyingIn,
      commitment: prepared.pendingNote.commitment as Hash,
      label: prepared.pendingNote.label as Hex,
    };
  }

  async yieldWithdraw(args: {
    recipient: Address;
    shareAmount: bigint;
    shareToken?: Address;
    inputCommitments?: Hash[];
    extraGas?: boolean;
    maxRelayFeeBps?: number;
    allowHighRelayFee?: boolean;
  }): Promise<YieldWithdrawResult> {
    const { session, relayerInfo, relayerHandle, rpc } = this.assertWritable('yieldWithdraw', 'spend');
    await this.assertExitIsolation();
    const y = this.profile.yieldNative;
    const share = args.shareToken ?? y?.share;
    if (!y || !share) throw new TwofoldCoreError('no native yield deployment configured in chain profile');
    const ys = session.yieldFor(share);
    if (!ys) throw new TwofoldCoreError(`SDK session has no yield namespace for ${share}`);

    const chosenNotes = await this.resolveSpendInputs(share, args.shareAmount, args.inputCommitments);
    const routerRelayer: RelayerInfo<Address> = { ...relayerInfo!, processorAddress: y.router };

    const quote = await relayerHandle.interactor.getWithdrawalQuote(routerRelayer, {
      asset: share,
      commit: true,
      recipient: args.recipient,
      extraGas: args.extraGas ?? false,
      amount: args.shareAmount.toString(),
    });

    // H-01: enforce client-side relay fee cap and exact shareAmount equality BEFORE proving/signing.
    const checkedQuote = assertRelayQuoteAcceptable(quote, {
      expectedAmount: args.shareAmount,
      mode: 'gross-or-net',
      maxRelayFeeBps: args.maxRelayFeeBps,
      defaultMaxRelayFeeBps: this.defaultMaxRelayFeeBps ?? DEFAULT_MAX_RELAY_FEE_BPS,
      allowHighRelayFee: args.allowHighRelayFee,
    });

    const spendNotes =
      checkedQuote.amountSent > args.shareAmount
        ? await this.resolveSpendInputs(share, checkedQuote.amountSent, args.inputCommitments)
        : chosenNotes;

    const prepared = await ys.withdraw.prepareYieldWithdrawRelay({
      inputCommitments: spendNotes.map((n) => n.commitment as Hash),
      amount: checkedQuote.amountSent,
      amountOut: checkedQuote.amountSent,
      recipient: args.recipient,
      signedFeeCommitment: quote.feeCommitment,
    });
    if (args.shareAmount > 0n && (prepared.quotedUnderlyingOut <= 0n || prepared.minUnderlyingOut <= 0n)) {
      throw new TwofoldCoreError('refusing yield withdrawal with zero quoted or minimum underlying output (RT-08)');
    }

    const txHash = (await relayerHandle.interactor.relayWithdrawal(routerRelayer, prepared.relayParams)) as Hash;
    const receipt = await rpc.waitForTransactionReceipt(txHash);
    if (!receipt.status) {
      throw new TwofoldCoreError(`relayed yield withdrawal reverted: ${txHash}`);
    }

    const shape = this.recordSpendShape({
      kind: 'yield-withdraw',
      inputs: chosenNotes.length,
      outputs: Math.max(1, prepared.changePendingNotes.length),
      distinctLabels: countDistinctLabels(chosenNotes),
      txHash,
    });

    return {
      txHash,
      shareToken: share,
      recipient: args.recipient,
      shareAmount: args.shareAmount,
      quotedUnderlyingOut: prepared.quotedUnderlyingOut,
      minUnderlyingOut: prepared.minUnderlyingOut,
      relayerFee: quote.feeAmount,
      shape,
    };
  }

  // ---------------------------------------------------------------------------
  // Spend context flows (F5 transfer, F6 stealth, F7 payment request, F8 withdraw & cold withdraw)

  private async resolveSpendInputs(
    tokenId: Address,
    targetAmount: bigint,
    explicitCommitments?: readonly Hash[],
  ): Promise<Note[]> {
    const all = await this.notes({ tokenId });
    if (explicitCommitments && explicitCommitments.length > 0) {
      const wanted = new Set(explicitCommitments.map((c) => c.toLowerCase()));
      const selected = all.filter((n) => wanted.has(n.commitment.toLowerCase()));
      if (selected.length !== explicitCommitments.length) {
        throw new TwofoldCoreError('one or more requested inputCommitments were not found in wallet notes');
      }
      return selected;
    }
    return selectNotesForSpend(all, tokenId, targetAmount);
  }

  private recordSpendShape(entry: Omit<SpendShapeRecord, 'at' | 'shape'>): SpendShapeRecord {
    const rec = this.shapes.record(entry);
    this.onShapeRecorded?.(rec);
    return rec;
  }

  async transfer(args: {
    to: Address;
    amount: bigint;
    tokenId?: Address;
    inputCommitments?: Hash[];
    maxRelayFeeBps?: number;
    allowHighRelayFee?: boolean;
  }): Promise<TransferResult> {
    const { session } = this.assertWritable('transfer', 'spend');
    await this.assertExitIsolation();
    const tokenId = args.tokenId ?? (NATIVE_ASSET_ADDRESS as Address);
    const inputs = await this.resolveSpendInputs(tokenId, args.amount, args.inputCommitments);

    const prepared = await session.prepareTransfer({
      tokenId,
      amount: bigintToHex(args.amount),
      inputCommitments: inputs.map((n) => n.commitment as Hash),
      recipientDiscoveryData: { evmAddress: args.to },
    });
    const option = prepared.relayOptions[0];
    if (!option) throw new TwofoldCoreError('relayer returned no transfer quote');

    // S6: enforce client-side transfer relay fee cap BEFORE proving/relaying.
    assertRelayQuoteAcceptable(option.selectedQuote.quote, {
      expectedAmount: args.amount,
      mode: 'transfer',
      maxRelayFeeBps: args.maxRelayFeeBps,
      defaultMaxRelayFeeBps: this.defaultMaxRelayFeeBps ?? DEFAULT_MAX_RELAY_FEE_BPS,
      allowHighRelayFee: args.allowHighRelayFee,
    });

    const result = await session.relayTransfer(option);
    if (!result.txReceipt.status) {
      throw new TwofoldCoreError(`relayed transfer reverted: ${result.txReceipt.txHash}`);
    }

    const totalOutputs = countTransferOutputs(result);
    const shape = this.recordSpendShape({
      kind: 'transfer',
      inputs: inputs.length,
      outputs: totalOutputs,
      distinctLabels: countDistinctLabels(inputs),
      txHash: result.txReceipt.txHash as Hash,
    });

    return {
      txHash: result.txReceipt.txHash as Hash,
      amount: args.amount,
      relayerFee: option.selectedQuote.quote.feeAmount,
      shape,
      recipientCommitments: (result.recipientNotes ?? []).map((n) => n.commitment as Hash),
    };
  }

  /**
   * Atomic stealth payment (`relay-and-announce`): derives a fresh one-time stealth address
   * for `recipient`, proves a relayed withdrawal paying that stealth address, and submits it
   * via `RelayerInteractor.relayWithAnnounce` so the withdrawal and ERC-5564 Announcement land
   * atomically in the same transaction.
   *
   * When `bindAnnouncement` is `true`, Twofold fails closed unless:
   *  1. If `expectedBoundProcessor` is provided, `relayerInfo.processorAddress` matches it;
   *  2. The relayer's signed `feeCommitment.data` is a 160-byte PR #10 payload whose trailing
   *     32-byte commitment matches `keccak256(abi.encode(announcement))` (never mutating a
   *     relayer-signed 128-byte commitment or falsely reporting `announcementBound: true`).
   */
  async stealthPay(args: {
    recipient: RecipientIdentifier;
    amount: bigint;
    tokenId?: Address;
    inputCommitments?: Hash[];
    extraGas?: boolean;
    maxRelayFeeBps?: number;
    allowHighRelayFee?: boolean;
    /** Opt-in fail-closed check requiring a PR #10 160-byte relayer-signed announcement commitment. */
    bindAnnouncement?: boolean;
    /** Optional expected PrivacyPoolRelayBound processor address when `bindAnnouncement: true`. */
    expectedBoundProcessor?: Address;
  }): Promise<StealthPayResult & { announcementBound?: boolean; announcementHash?: Hex }> {
    const { session, relayerInfo, relayerHandle } = this.assertWritable('stealthPay', 'spend');
    await this.assertExitIsolation();
    const tokenId = args.tokenId ?? (NATIVE_ASSET_ADDRESS as Address);
    const inputs = await this.resolveSpendInputs(tokenId, args.amount, args.inputCommitments);

    if (
      args.bindAnnouncement &&
      args.expectedBoundProcessor &&
      relayerInfo!.processorAddress.toLowerCase() !== args.expectedBoundProcessor.toLowerCase()
    ) {
      throw new TwofoldCoreError(
        `PR #10 bound stealth payment refused: relayer processor ${relayerInfo!.processorAddress} does not match expected PrivacyPoolRelayBound ${args.expectedBoundProcessor}`,
      );
    }

    const target = deriveStealthPaymentTarget(args.recipient);
    const quote = await relayerHandle.interactor.getWithdrawalQuote(relayerInfo!, {
      asset: tokenId,
      commit: true,
      recipient: target.stealthAddress,
      extraGas: args.extraGas ?? false,
      amount: args.amount.toString(),
    });

    assertRelayQuoteAcceptable(quote, {
      expectedAmount: args.amount,
      mode: 'net',
      maxRelayFeeBps: args.maxRelayFeeBps,
      defaultMaxRelayFeeBps: this.defaultMaxRelayFeeBps ?? DEFAULT_MAX_RELAY_FEE_BPS,
      allowHighRelayFee: args.allowHighRelayFee,
    });

    let announcementBound = false;
    let announcementHash: Hex | undefined;
    if (args.bindAnnouncement) {
      const boundAnn = {
        schemeId: BigInt(target.announcementFields.schemeId),
        stealthAddress: target.stealthAddress,
        ephemeralPubKey: target.announcementFields.ephemeralPubKey,
        metadata: target.announcementFields.metadata,
      };
      const decoded = decodePayoutData(quote.feeCommitment.data as Hex);
      if (!decoded.announcementHash) {
        throw new TwofoldCoreError(
          'PR #10 bound stealth payment refused: relayer returned a legacy 128-byte quote without a signed 160-byte announcement commitment (upgrade relayer to PR #10 or submit directly to PrivacyPoolRelayBound)',
        );
      }
      const expected = encodeBoundPayoutData(decoded.payout, boundAnn);
      const check = checkPr10RelayCall({
        fn: 'relayAndAnnounce',
        proofData: expected.data,
        submittedData: quote.feeCommitment.data as Hex,
        announcement: boundAnn,
      });
      if (!check.accepted) {
        throw new TwofoldCoreError(`PR #10 announcement binding check failed: ${check.detail}`);
      }
      announcementBound = true;
      announcementHash = decoded.announcementHash;
    }

    const receipt: TxReceipt = await relayerHandle.withPendingAnnouncement(
      target.announcementFields,
      () =>
        session.relayWithdraw({
          inputCommitments: inputs.map((n) => n.commitment as Hash),
          amount: bigintToHex(args.amount),
          tokenId,
          recipientAddress: target.stealthAddress,
          selectedQuote: { relayerInfo: relayerInfo!, quote },
          extraGas: args.extraGas ?? false,
        }),
    );

    if (!receipt.status) {
      throw new TwofoldCoreError(`stealth relay-and-announce reverted: ${receipt.txHash}`);
    }

    const totalIn = inputs.reduce((acc, n) => acc + BigInt(n.value), 0n);
    const hasChange = totalIn > BigInt(quote.amountSent);
    const shape = this.recordSpendShape({
      kind: 'stealth',
      inputs: inputs.length,
      outputs: hasChange ? 1 : 1,
      distinctLabels: countDistinctLabels(inputs),
      txHash: receipt.txHash as Hash,
    });

    return {
      txHash: receipt.txHash as Hash,
      stealthAddress: target.stealthAddress,
      ephemeralPubKey: target.announcementFields.ephemeralPubKey,
      metadata: target.announcementFields.metadata,
      schemeId: target.announcementFields.schemeId,
      amount: args.amount,
      relayerFee: quote.feeAmount,
      shape,
      announcementBound,
      ...(announcementHash ? { announcementHash } : {}),
    };
  }

  async scanStealthPayments(args: {
    credentials: ScanCredentials;
    fromBlock?: bigint;
    toBlock?: bigint;
    derivePrivateKey?: { spendingPrivateKey: Hex; viewingPrivateKey?: Hex };
  }): Promise<DiscoveredStealthPayment[]> {
    const { rpc } = this.assertWritable('scanStealthPayments', 'any-writable');
    return scanStealthAnnouncements({
      rpcInteractor: rpc,
      credentials: args.credentials,
      fromBlock: args.fromBlock ?? this.profile.deploymentBlock,
      toBlock: args.toBlock,
      announcerAddress: this.profile.announcerAddress,
      derivePrivateKey: args.derivePrivateKey,
    });
  }

  /**
   * Creates an EIP-712 signed payment request binding the SDK request and the recipient's
   * Keystore viewing key (read locally from the mirror).
   */
  async createSignedPaymentRequest(args: {
    amount: bigint;
    tokenId?: Address;
    expiresInSeconds?: number;
    slots?: number;
    memo?: string;
  }): Promise<SignedPaymentRequest> {
    const { session, mirror, signer } = this.assertWritable('createSignedPaymentRequest', 'any-writable');
    const tokenId = args.tokenId ?? (NATIVE_ASSET_ADDRESS as Address);
    const keystoreViewingKey = await mirror.viewingKey(signer.address);
    const sdkRequest = await session.generatePaymentRequest({
      amount: bigintToHex(args.amount),
      tokenId,
      ...(args.slots !== undefined ? { slots: args.slots } : {}),
    });
    const expiresAtMs =
      args.expiresInSeconds !== undefined ? Date.now() + args.expiresInSeconds * 1000 : undefined;
    return signPaymentRequest({
      signer,
      chainId: this.profile.chainId,
      keystoreAddress: this.profile.deployment.keystore,
      keystoreViewingKey,
      sdkRequest,
      expiresAtMs,
      memo: args.memo,
    });
  }

  /**
   * Verifies a signed payment request's EIP-712 signature and checks the recipient's
   * Keystore registration & viewing key against the local chain mirror.
   */
  async verifyPaymentRequest(signed: SignedPaymentRequest): Promise<VerifiedPaymentRequest> {
    const { mirror } = this.assertWritable('verifyPaymentRequest', 'any-writable');
    return verifySignedPaymentRequest({
      signed,
      expectedChainId: this.profile.chainId,
      expectedKeystoreAddress: this.profile.deployment.keystore,
      mirror,
    });
  }

  /**
   * Verifies the signed payment request against the mirrored Keystore, shows the verified
   * recipient via `onConfirmRecipient` (aborting if it returns false), and pays via relayer.
   */
  async paySignedPaymentRequest(
    signed: SignedPaymentRequest,
    opts: {
      inputCommitments?: Hash[];
      onConfirmRecipient?: (verified: VerifiedPaymentRequest) => boolean | Promise<boolean>;
      maxRelayFeeBps?: number;
      allowHighRelayFee?: boolean;
    } = {},
  ): Promise<TransferResult & { verified: VerifiedPaymentRequest }> {
    const { session } = this.assertWritable('paySignedPaymentRequest', 'spend');
    await this.assertExitIsolation();
    const verified = await this.verifyPaymentRequest(signed);

    if (opts.onConfirmRecipient) {
      const ok = await opts.onConfirmRecipient(verified);
      if (!ok) {
        throw new TwofoldCoreError('payment cancelled by user after inspecting verified recipient');
      }
    }

    const inputs = await this.resolveSpendInputs(verified.tokenId, verified.amount, opts.inputCommitments);
    const prepared = await session.prepareFulfillPaymentRequest({
      paymentRequest: verified.sdkRequest,
      inputCommitments: inputs.map((n) => n.commitment as Hash),
    });
    const option = prepared.relayOptions[0];
    if (!option) {
      throw new TwofoldCoreError('relayer returned no quote for payment request fulfillment');
    }

    // S6: enforce client-side transfer relay fee cap BEFORE proving/relaying.
    assertRelayQuoteAcceptable(option.selectedQuote.quote, {
      expectedAmount: verified.amount,
      mode: 'transfer',
      maxRelayFeeBps: opts.maxRelayFeeBps,
      defaultMaxRelayFeeBps: this.defaultMaxRelayFeeBps ?? DEFAULT_MAX_RELAY_FEE_BPS,
      allowHighRelayFee: opts.allowHighRelayFee,
    });

    const result = await session.relayTransfer(option);
    if (!result.txReceipt.status) {
      throw new TwofoldCoreError(`payment request transfer reverted: ${result.txReceipt.txHash}`);
    }

    const totalOutputs = countTransferOutputs(result);
    const shape = this.recordSpendShape({
      kind: 'payment-request',
      inputs: inputs.length,
      outputs: totalOutputs,
      distinctLabels: countDistinctLabels(inputs),
      txHash: result.txReceipt.txHash as Hash,
    });

    return {
      txHash: result.txReceipt.txHash as Hash,
      amount: verified.amount,
      relayerFee: option.selectedQuote.quote.feeAmount,
      shape,
      recipientCommitments: (result.recipientNotes ?? []).map((n) => n.commitment as Hash),
      verified,
    };
  }

  async withdraw(args: {
    recipient: Address;
    amount: bigint;
    tokenId?: Address;
    inputCommitments?: Hash[];
    extraGas?: boolean;
    maxRelayFeeBps?: number;
    allowHighRelayFee?: boolean;
  }): Promise<WithdrawResult> {
    const { session, relayerInfo, relayerHandle } = this.assertWritable('withdraw', 'spend');
    await this.assertExitIsolation();
    const tokenId = args.tokenId ?? (NATIVE_ASSET_ADDRESS as Address);
    const inputs = await this.resolveSpendInputs(tokenId, args.amount, args.inputCommitments);

    const quote = await relayerHandle.interactor.getWithdrawalQuote(relayerInfo!, {
      asset: tokenId,
      commit: true,
      recipient: args.recipient,
      extraGas: args.extraGas ?? false,
      amount: args.amount.toString(),
    });

    // H-01: enforce client-side relay fee cap BEFORE proving/signing.
    assertRelayQuoteAcceptable(quote, {
      expectedAmount: args.amount,
      mode: 'net',
      maxRelayFeeBps: args.maxRelayFeeBps,
      defaultMaxRelayFeeBps: this.defaultMaxRelayFeeBps ?? DEFAULT_MAX_RELAY_FEE_BPS,
      allowHighRelayFee: args.allowHighRelayFee,
    });

    const receipt = await session.relayWithdraw({
      inputCommitments: inputs.map((n) => n.commitment as Hash),
      amount: bigintToHex(args.amount),
      tokenId,
      recipientAddress: args.recipient,
      selectedQuote: { relayerInfo: relayerInfo!, quote },
      extraGas: args.extraGas ?? false,
    });
    if (!receipt.status) {
      throw new TwofoldCoreError(`relayed withdrawal reverted: ${receipt.txHash}`);
    }

    const shape = this.recordSpendShape({
      kind: 'withdraw',
      inputs: inputs.length,
      outputs: 1,
      distinctLabels: countDistinctLabels(inputs),
      txHash: receipt.txHash as Hash,
    });

    return {
      txHash: receipt.txHash as Hash,
      recipient: args.recipient,
      amount: args.amount,
      relayerFee: quote.feeAmount,
      shape,
    };
  }

  /**
   * Cold register-and-withdraw (G7): an unfunded recipient with no prior Keystore registration
   * signs `SetAuthPolicy` off-chain via EIP-712, and the relayer atomically registers their
   * Keystore entry and relays the withdrawal to `recipient` in one transaction.
   */
  async coldRegisterAndWithdraw(args: {
    recipient: Address;
    amount: bigint;
    tokenId?: Address;
    inputCommitments?: Hash[];
    deadlineSeconds?: number;
    extraGas?: boolean;
    maxRelayFeeBps?: number;
    allowHighRelayFee?: boolean;
  }): Promise<WithdrawResult> {
    const { session, relayerInfo, relayerHandle, signer } = this.assertWritable(
      'coldRegisterAndWithdraw',
      'spend',
    );
    await this.assertExitIsolation();
    const tokenId = args.tokenId ?? (NATIVE_ASSET_ADDRESS as Address);
    const inputs = await this.resolveSpendInputs(tokenId, args.amount, args.inputCommitments);

    const quote = await relayerHandle.interactor.getWithdrawalQuote(relayerInfo!, {
      asset: tokenId,
      commit: true,
      recipient: args.recipient,
      extraGas: args.extraGas ?? false,
      amount: args.amount.toString(),
    });

    // H-01: enforce client-side relay fee cap BEFORE signing SetAuthPolicy or proving.
    assertRelayQuoteAcceptable(quote, {
      expectedAmount: args.amount,
      mode: 'net',
      maxRelayFeeBps: args.maxRelayFeeBps,
      defaultMaxRelayFeeBps: this.defaultMaxRelayFeeBps ?? DEFAULT_MAX_RELAY_FEE_BPS,
      allowHighRelayFee: args.allowHighRelayFee,
    });

    const deadlineSec = BigInt(Math.floor(Date.now() / 1000) + (args.deadlineSeconds ?? 600));
    const deadlineHex = bigintToHex(deadlineSec);
    const typedData = session.buildSetAuthPolicyTypedData(deadlineHex);

    const signature = await signer.signTypedData({
      domain: typedData.domain as never,
      types: typedData.types as never,
      primaryType: typedData.primaryType,
      message: typedData.message as unknown as Record<string, unknown>,
    });

    const receipt = await session.registerAndWithdraw({
      inputCommitments: inputs.map((n) => n.commitment as Hash),
      amount: bigintToHex(args.amount),
      tokenId,
      recipientAddress: args.recipient,
      selectedQuote: { relayerInfo: relayerInfo!, quote },
      extraGas: args.extraGas ?? false,
      signature,
      deadline: deadlineHex,
    });
    if (!receipt.status) {
      throw new TwofoldCoreError(`cold register-and-withdraw reverted: ${receipt.txHash}`);
    }

    const shape = this.recordSpendShape({
      kind: 'cold-register-withdraw',
      inputs: inputs.length,
      outputs: 1,
      distinctLabels: countDistinctLabels(inputs),
      txHash: receipt.txHash as Hash,
    });

    return {
      txHash: receipt.txHash as Hash,
      recipient: args.recipient,
      amount: args.amount,
      relayerFee: quote.feeAmount,
      shape,
    };
  }

  /**
   * Proof-bound private withdraw-and-swap via RelaySwaps (supports both plain native tBNB -> ERC20
   * and yield share unwrap -> ERC20 via `executeUnwrapped`). All `extractGenericSwapParameters`
   * calldata checks run locally inside `SwapLocalRpcInteractor` (0 upstream RPC leaks).
   */
  async withdrawAndSwap(args: {
    recipient: Address;
    amount: bigint;
    outputToken: Address;
    tokenId?: Address;
    inputCommitments?: Hash[];
    dustRecipient?: Address;
    maxRelayFeeBps?: number;
    allowHighRelayFee?: boolean;
  }): Promise<WithdrawAndSwapResult> {
    const { session, relayerInfo } = this.assertWritable('withdrawAndSwap', 'spend');
    await this.assertExitIsolation();
    if (!this.profile.deployment.relaySwaps || this.profile.deployment.relaySwaps === zeroAddress) {
      throw new TwofoldCoreError('RelaySwaps contract is not configured on this chain profile');
    }
    const tokenId = args.tokenId ?? (NATIVE_ASSET_ADDRESS as Address);
    const inputs = await this.resolveSpendInputs(tokenId, args.amount, args.inputCommitments);
    const swapRelayer: RelayerInfo<Address> = {
      ...relayerInfo!,
      processorAddress: this.profile.deployment.relaySwaps,
    };

    const quote = await session.prepareSwapQuote({
      relayerInfo: swapRelayer,
      amount: bigintToHex(args.amount),
      tokenId,
      outputToken: args.outputToken,
      recipientAddress: args.recipient,
      ...(args.dustRecipient ? { dustRecipient: args.dustRecipient } : {}),
    });

    // M2: enforce client-side gross conservation, target allowlist, non-zero minOutputAmount, and fee cap.
    const netAmount = BigInt(quote.netAmount);
    const feeAmount = BigInt(quote.selectedQuote.quote.feeAmount);
    if (netAmount <= 0n || netAmount + feeAmount !== args.amount) {
      throw new RelayQuoteError(
        `relayer swap quote netAmount (${netAmount}) + feeAmount (${feeAmount}) != requested spend (${args.amount})`,
      );
    }
    if (BigInt(quote.minOutputAmount) <= 0n) {
      throw new RelayQuoteError(`relayer swap quote minOutputAmount must be positive, got ${quote.minOutputAmount}`);
    }
    if (
      this.allowedSwapRouters.size > 0 &&
      !this.allowedSwapRouters.has(quote.swapTarget.toLowerCase())
    ) {
      throw new RelayQuoteError(
        `relayer swapTarget ${quote.swapTarget} is not in allowlisted swap routers`,
      );
    }

    assertRelayQuoteAcceptable(quote.selectedQuote.quote, {
      expectedAmount: args.amount,
      mode: 'swap',
      maxRelayFeeBps: args.maxRelayFeeBps,
      defaultMaxRelayFeeBps: this.defaultMaxRelayFeeBps ?? DEFAULT_MAX_RELAY_FEE_BPS,
      allowHighRelayFee: args.allowHighRelayFee,
    });

    const receipt = await session.relayWithdrawAndSwap({
      inputCommitments: inputs.map((n) => n.commitment as Hash),
      amount: quote.netAmount,
      tokenId,
      recipientAddress: args.recipient,
      outputToken: args.outputToken,
      minOutputAmount: quote.minOutputAmount,
      swapCalldata: quote.swapCalldata,
      selectedQuote: quote.selectedQuote,
      swapTarget: quote.swapTarget,
      approvalAddress: quote.approvalAddress,
      ...(args.dustRecipient ? { dustRecipient: args.dustRecipient } : {}),
    } as never);
    if (!receipt.status) {
      throw new TwofoldCoreError(`relayed withdraw-and-swap reverted: ${receipt.txHash}`);
    }

    const shape = this.recordSpendShape({
      kind: 'swap',
      inputs: inputs.length,
      outputs: 1,
      distinctLabels: countDistinctLabels(inputs),
      txHash: receipt.txHash as Hash,
    });

    return {
      txHash: receipt.txHash as Hash,
      recipient: args.recipient,
      tokenIn: tokenId,
      outputToken: args.outputToken,
      netSwapAmount: BigInt(quote.netAmount),
      minOutputAmount: BigInt(quote.minOutputAmount),
      relayerFee: quote.selectedQuote.quote.feeAmount,
      swapTarget: quote.swapTarget as Address,
      dustRecipient: (args.dustRecipient ?? swapRelayer.address) as Address,
      localDecodedCalls: this.swapRpcInteractor?.decodedCount ?? 0,
      shape,
    };
  }

  // ---------------------------------------------------------------------------
  // Mainnet read-only view (F12) & Shape histogram (G8)

  async inspectMainnet(opts?: { quoteProbeAmount?: bigint; includeExitIp?: boolean }): Promise<MainnetReadonlyOverview> {
    return readMainnetOverview({
      context: this.context,
      profile: this.profile.readOnly ? this.profile : undefined,
      quoteProbeAmount: opts?.quoteProbeAmount,
      includeExitIp: opts?.includeExitIp,
    });
  }

  shapeHistogram(): ShapeHistogram {
    return this.shapes.histogram();
  }

  getPublicClient(): PublicClient {
    return this.publicClient;
  }

  getRelayerDetails(): RelayerChainDetails<Address> | undefined {
    return this.relayerDetails;
  }

  async close(wipeStorage = true): Promise<void> {
    await this.context.close(wipeStorage);
  }
}

export async function createTwofoldWallet(options: CreateTwofoldWalletOptions): Promise<TwofoldWallet> {
  return TwofoldWallet.create(options);
}

function countTransferOutputs(result: { recipientNotes?: readonly unknown[]; changePendingNotes?: readonly unknown[]; changeNote?: unknown }): number {
  const recipientCount = result.recipientNotes?.length ?? 1;
  const changeCount = result.changePendingNotes?.length ?? (result.changeNote ? 1 : 1);
  return Math.max(1, recipientCount + changeCount);
}
