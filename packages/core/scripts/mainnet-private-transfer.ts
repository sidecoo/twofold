#!/usr/bin/env node
/**
 * BSC Mainnet (Chain 56) & Testnet (Chain 97) 0xbow Privacy Pools v2 In-Pool Private Transfer Runner.
 *
 * Key safety guarantees:
 *   1. Strictly sequential tunnel contexts: every wallet context closes (`close(true)`) inside `finally`
 *      before the next context is created (zero `ContextBusy` collisions).
 *   2. Crash-safe WAL state persisted OUTSIDE the repository (default `~/.twofold-state/`, mode 0600,
 *      timestamped, never overwrites existing files) BEFORE any deposit or transfer executes — including
 *      Bob's private key, payment request + encrypted storage snapshot, deposit label/commitment/txHash,
 *      and optional fresh recovery recipient keypair. Supports `--resume <state-file>` across interruptions
 *      and long ASP waits (`--wait-asp-minutes <N>`, default 60).
 *   3. Full principal recovery: dynamically withdraws Bob's full balance minus relayer fee AND recovers
 *      Alice's remaining shielded change to an independent `--return-to` recipient (auto-generated fresh
 *      address by default; never defaults to Alice's depositor address). Budget check accounts for both
 *      fees/gas and any unrecovered pool balance.
 *   4. Honest evidence & fee guardrails: enforces `assertRelayQuoteAcceptable` on transfers and withdrawals,
 *      retries transient ASP-vs-RPC root lags, records actual `transportMode` (`nym` vs `direct` without
 *      claiming simulated IPs as Nym), and computes `targetedPoolRpcLeaks` directly from the route logs.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NATIVE_ASSET_ADDRESS,
  NoteStatus,
  bigintToHex,
  type Address,
  type Hash,
  type Hex,
  type ICircuitArtifacts,
  type IStorageService,
  type Note,
  type PaymentRequest,
} from '@0xbow/privacy-pools-v2-sdk';
import {
  createPublicClient,
  createWalletClient,
  formatEther,
  http,
  parseAbi,
  parseEther,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bsc, bscTestnet } from 'viem/chains';
import { createDirectTestBackend, createTunnelContext, MemoryRouteLog } from '../../nym-transport/src/index.ts';
import {
  BSC_MAINNET_READONLY_PROFILE,
  assertRelayQuoteAcceptable,
  computeAnonymityReportFromSnapshot,
  countTargetedPoolReads,
  createBscMainnetProfile,
  createBscTestnetProfile,
  createProfileEgressPolicy,
  createTwofoldWallet,
  createViemWalletSigner,
  exportPaymentReceipt,
  isTransientAspRootMismatch,
  verifyPaymentReceipt,
  type ChainProfile,
  type RawPublicEventSnapshot,
} from '../src/index.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');

const ENTRYPOINT_ABI = parseAbi([
  'function assets(address) view returns ((bool enabled, uint256 minAmount, uint256 vettingFeeBPS, uint256 maxRelayFee))',
]);

/** Serializable IStorageService so Bob's payment-request metadata survives `--resume` across processes. */
export class SerializableMemoryStorage implements IStorageService {
  private readonly store: Map<string, unknown>;

  constructor(initial?: Record<string, unknown>) {
    this.store = new Map(Object.entries(initial ?? {}));
  }

  async get<T>(key: string): Promise<T | null> {
    return (this.store.has(key) ? (this.store.get(key) as T) : null);
  }

  async set<T>(key: string, value: T): Promise<void> {
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async clear(): Promise<void> {
    this.store.clear();
  }

  toRecord(): Record<string, unknown> {
    return Object.fromEntries(this.store.entries());
  }
}

export interface TransferWalState {
  version: 1;
  createdAt: string;
  updatedAt: string;
  chainId: 56 | 97;
  transportMode: 'nym' | 'direct';
  rpcUrl: string;
  aspUrl: string;
  relayerUrl: string;
  depositBnb: string;
  transferBnb: string;
  requestedWithdrawBnb: string | null;
  skipAliceChange: boolean;
  aliceAddress: Address;
  bobAddress: Address;
  /** Stored ONLY in protected off-repo WAL file (mode 0600); never printed or emitted into evidence JSON. */
  bobPrivateKey: Hex;
  returnRecipient: Address;
  /** Present only when an independent fresh recovery keypair was auto-generated for this run. */
  returnPrivateKey?: Hex;
  status:
    | 'initialized'
    | 'keystore_ready'
    | 'deposited'
    | 'asp_approved'
    | 'bob_request_ready'
    | 'transferred'
    | 'bob_withdrawn'
    | 'completed';
  keystoreRegistration?: { alreadyRegistered: boolean; txHashes: Hash[] };
  deposit?: {
    txHash: Hash;
    commitment: Hash;
    label: Hex;
    valueWei: string;
  };
  aspApprovedSetSize?: number;
  bobPaymentRequest?: PaymentRequest<Address>;
  bobStorageSnapshot?: Record<string, unknown>;
  transfer?: {
    txHash: Hash;
    amountWei: string;
    relayerFeeWei: string;
  };
  bobWithdraw?: {
    txHash: Hash;
    recipient: Address;
    amountWei: string;
    relayerFeeWei: string;
    shape: unknown;
    bobDiscoveredCommitment: Hex;
    remainingBobPoolWei: string;
  };
  aliceChangeWithdraw?: {
    skipped?: boolean;
    reason?: string;
    txHash?: Hash;
    recipient?: Address;
    amountWei?: string;
    relayerFeeWei?: string;
    shape?: unknown;
    remainingAlicePoolWei: string;
  };
  receipt?: unknown;
  receiptVerification?: unknown;
  outPath: string;
}

export function createUniqueWalPath(stateDir: string, chainId: 56 | 97): string {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(stateDir, 0o700);
  } catch {
    /* chmod is best-effort on Windows NTFS */
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = randomBytes(4).toString('hex');
  return join(stateDir, `twofold-transfer-chain${chainId}-${stamp}-${suffix}.json`);
}

export function writeWalAtomic(filePath: string, state: TransferWalState): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  state.updatedAt = new Date().toISOString();
  const payload = JSON.stringify(state, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n';
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    /* best-effort on Windows */
  }
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* best-effort on Windows */
  }
}

export function readWalFile(filePath: string): TransferWalState {
  if (!existsSync(filePath)) {
    throw new Error(`WAL state file not found: ${filePath}`);
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as TransferWalState;
  if (parsed.version !== 1 || !parsed.bobPrivateKey || !parsed.aliceAddress || !parsed.returnRecipient) {
    throw new Error(`Invalid WAL state file format: ${filePath}`);
  }
  return parsed;
}

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

interface RelayerDetailsResponse {
  id: number;
  name: string;
  relayerAddress: Address;
  swapsSupported?: boolean;
  destinationCallsSupported?: boolean;
  maxSwapValueWei?: string;
  contracts: {
    entrypoint: Address;
    poolVault: Address;
    relay: Address;
    relaySwaps?: Address;
  };
  assets: Array<{
    address: Address;
    ticker: string;
    fixedFeeAmount: string;
    feeBPS?: string;
  }>;
}

interface QuoteReceiveResponse {
  feeAmount: string;
  amountSent: string;
  gasPrice?: string;
  txCost?: string;
}

interface QuoteTransferResponse {
  feeAmount: string;
  gasPrice?: string;
  txCost?: string;
}

function loadChain97Deployment() {
  const p = resolve(REPO_ROOT, 'infra/chain97/deployments/bsc-testnet.json');
  return JSON.parse(readFileSync(p, 'utf8')) as {
    deploymentBlock: number;
    contracts: {
      poolVault: Address;
      entrypoint: Address;
      keystore: Address;
      aspRegistry: Address;
      privacyPoolRelay: Address;
      erc5564Announcer: Address;
    };
    swaps?: { relaySwaps: Address; mockRouter: Address; mockErc20: Address };
    yield?: { native: { share: Address; zap: Address; router: Address; underlying: Address } };
  };
}

function buildProfile(chainId: 56 | 97, overrides: { rpcUrl?: string; aspUrl?: string; relayerUrl?: string }): ChainProfile {
  if (chainId === 56) {
    return createBscMainnetProfile(overrides);
  }
  const dep = loadChain97Deployment();
  return createBscTestnetProfile({
    rpcUrl: overrides.rpcUrl ?? 'https://bsc-testnet-rpc.publicnode.com',
    aspUrl: overrides.aspUrl ?? 'https://twofold-asp.sidecoo.com',
    relayerUrl: overrides.relayerUrl ?? 'https://twofold-relay.sidecoo.com',
    deployment: {
      poolVault: dep.contracts.poolVault,
      entrypoint: dep.contracts.entrypoint,
      keystore: dep.contracts.keystore,
      aspRegistry: dep.contracts.aspRegistry,
      privacyPoolRelay: dep.contracts.privacyPoolRelay,
      relaySwaps: dep.swaps?.relaySwaps,
      announcer: dep.contracts.erc5564Announcer,
    },
    deploymentBlock: dep.deploymentBlock,
    seedFromSnapshot: true,
    yieldNative: dep.yield?.native
      ? {
          share: dep.yield.native.share,
          zap: dep.yield.native.zap,
          router: dep.yield.native.router,
          underlying: dep.yield.native.underlying,
          shareDecimals: 18,
          underlyingDecimals: 18,
          underlyingSymbol: 'WBNB',
          nativeMode: true,
        }
      : undefined,
    swaps: dep.swaps
      ? {
          mockRouter: dep.swaps.mockRouter,
          outputToken: dep.swaps.mockErc20,
          outputSymbol: 'mUSD',
          outputDecimals: 18,
        }
      : undefined,
  });
}

function explorerTxUrl(chainId: 56 | 97, txHash: Hash): string {
  return chainId === 56 ? `https://bscscan.com/tx/${txHash}` : `https://testnet.bscscan.com/tx/${txHash}`;
}

async function rescanPool(profile: ChainProfile) {
  const chain = profile.chainId === 56 ? bsc : bscTestnet;
  const publicClient = createPublicClient({ chain, transport: http(profile.rpcUrl) });
  const [headBlock, gasPriceWei, nativeAsset, snapshotRes, detailsRes] = await Promise.all([
    publicClient.getBlockNumber(),
    publicClient.getGasPrice(),
    publicClient.readContract({
      address: profile.deployment.entrypoint,
      abi: ENTRYPOINT_ABI,
      functionName: 'assets',
      args: [NATIVE_ASSET_ADDRESS as Address],
    }),
    fetch(`${profile.aspUrl.replace(/\/$/, '')}/${profile.chainId}/public/event-snapshot/payload`, { cache: 'no-store' }),
    fetch(`${profile.relayerUrl.replace(/\/$/, '')}/v1/details/evm/${profile.chainId}`, { cache: 'no-store' }),
  ]);

  if (!snapshotRes.ok) {
    throw new Error(`ASP snapshot HTTP ${snapshotRes.status}`);
  }
  if (!detailsRes.ok) {
    throw new Error(`Relayer details HTTP ${detailsRes.status}`);
  }

  const snapshot = (await snapshotRes.json()) as RawPublicEventSnapshot & {
    hasMore?: boolean;
    leaves?: unknown[];
    transacts?: Array<{ caller?: string | null; asset?: string | null; withdrawnValue?: string | null }>;
  };
  const details = (await detailsRes.json()) as RelayerDetailsResponse;

  const anonymity = computeAnonymityReportFromSnapshot(snapshot, {
    relayerTransferCallers: [details.relayerAddress],
  });

  const relaySwapsAddr = details.contracts.relaySwaps?.toLowerCase();
  const relaySwapsTxCount = relaySwapsAddr
    ? (snapshot.transacts ?? []).filter((t) => (t.caller ?? '').toLowerCase() === relaySwapsAddr).length
    : 0;

  return {
    headBlock,
    gasPriceWei,
    nativeAsset,
    snapshot,
    details,
    anonymity,
    relaySwapsStatus: {
      swapsSupported: Boolean(details.swapsSupported),
      destinationCallsSupported: Boolean(details.destinationCallsSupported),
      relaySwapsAddress: details.contracts.relaySwaps ?? null,
      maxSwapValueBnb: details.maxSwapValueWei ? formatEther(BigInt(details.maxSwapValueWei)) : null,
      historicalMainnetSwapCount: relaySwapsTxCount,
    },
  };
}

async function fetchRelayerQuotes(
  relayerUrl: string,
  chainId: 56 | 97,
  relayProcessor: Address,
  bobWithdrawProbeWei: bigint,
  aliceChangeProbeWei: bigint,
) {
  const base = relayerUrl.replace(/\/$/, '');
  const dummyRecipient = '0x000000000000000000000000000000000000dEaD' as Address;

  const postReceive = async (amountWei: bigint): Promise<QuoteReceiveResponse> => {
    const res = await fetch(`${base}/v1/quote/evm/${chainId}/receive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        asset: NATIVE_ASSET_ADDRESS,
        amount: amountWei.toString(),
        recipient: dummyRecipient,
        processor: relayProcessor,
        commit: false,
        extraGas: false,
      }),
    });
    if (!res.ok) {
      throw new Error(`Relayer withdraw quote HTTP ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as QuoteReceiveResponse;
  };

  const transferRes = await fetch(`${base}/v1/quote/evm/${chainId}/transfer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      asset: NATIVE_ASSET_ADDRESS,
      commit: false,
    }),
  });
  if (!transferRes.ok) {
    throw new Error(`Relayer transfer quote HTTP ${transferRes.status}: ${await transferRes.text()}`);
  }
  const transferQuote = (await transferRes.json()) as QuoteTransferResponse;
  const bobWithdrawQuote = await postReceive(bobWithdrawProbeWei);
  const aliceChangeQuote = aliceChangeProbeWei > 0n ? await postReceive(aliceChangeProbeWei) : null;

  return { transferQuote, bobWithdrawQuote, aliceChangeQuote };
}

/**
 * Dynamically solves the largest net withdrawal `amount` such that `amount + relayerFee(amount) <= availableWei`
 * (with a tiny 1% fee gas-drift buffer so the subsequent committed quote never exceeds the note balance).
 */
export async function computeMaxNetWithdrawalWei(args: {
  availableWei: bigint;
  quoteFeeForAmount: (amountWei: bigint) => Promise<bigint>;
  minBufferWei?: bigint;
}): Promise<{ withdrawWei: bigint; quotedFeeWei: bigint; expectedDustWei: bigint } | null> {
  const { availableWei, quoteFeeForAmount } = args;
  if (availableWei <= 0n) return null;

  const fee1 = await quoteFeeForAmount(availableWei);
  if (fee1 >= availableWei) return null;

  let candidate = availableWei - fee1;
  const fee2 = await quoteFeeForAmount(candidate);
  const buffer = args.minBufferWei ?? (fee2 / 100n > 100_000n ? fee2 / 100n : 100_000n);
  if (candidate + fee2 + buffer > availableWei) {
    candidate = availableWei - fee2 - buffer;
  }
  if (candidate <= 0n) return null;
  const expectedDustWei = availableWei - candidate - fee2;
  return {
    withdrawWei: candidate,
    quotedFeeWei: fee2,
    expectedDustWei: expectedDustWei > 0n ? expectedDustWei : 0n,
  };
}

export interface NetCostBudgetInput {
  depositWei: bigint;
  vettingFeeBps: bigint;
  transferWei: bigint;
  requestedWithdrawWei: bigint | null;
  skipAliceChange: boolean;
  estDepositGasWei: bigint;
  estTransferFeeWei: bigint;
  estBobWithdrawFeeWei: bigint;
  estAliceChangeWithdrawFeeWei: bigint;
  bnbPriceUsd: number;
  maxNetUsd: number;
}

export function evaluateFullTransferBudget(input: NetCostBudgetInput) {
  const vettingFeeWei = (input.depositWei * input.vettingFeeBps) / 10_000n;
  const netDepositedWei = input.depositWei - vettingFeeWei;
  const aliceChangeAfterTransferWei =
    netDepositedWei > input.transferWei + input.estTransferFeeWei
      ? netDepositedWei - input.transferWei - input.estTransferFeeWei
      : 0n;

  // Unrecovered Bob balance if caller manually forced a smaller fixed --withdraw-bnb
  let unrecoveredBobWei = 0n;
  if (input.requestedWithdrawWei !== null) {
    const bobTotalUsed = input.requestedWithdrawWei + input.estBobWithdrawFeeWei;
    unrecoveredBobWei = input.transferWei > bobTotalUsed ? input.transferWei - bobTotalUsed : 0n;
  }

  // Unrecovered Alice change if caller opted out OR change is smaller than withdrawal fee
  const canRecoverAliceChange =
    !input.skipAliceChange && aliceChangeAfterTransferWei > input.estAliceChangeWithdrawFeeWei;
  const aliceWithdrawFeeUsedWei = canRecoverAliceChange ? input.estAliceChangeWithdrawFeeWei : 0n;
  const unrecoveredAliceWei = canRecoverAliceChange ? 0n : aliceChangeAfterTransferWei;

  const totalFeesAndGasWei =
    input.estDepositGasWei +
    vettingFeeWei +
    input.estTransferFeeWei +
    input.estBobWithdrawFeeWei +
    aliceWithdrawFeeUsedWei;
  const totalUnrecoveredPoolWei = unrecoveredBobWei + unrecoveredAliceWei;
  const totalNetLossWei = totalFeesAndGasWei + totalUnrecoveredPoolWei;

  const toUsd = (wei: bigint) => Number(((Number(wei) / 1e18) * input.bnbPriceUsd).toFixed(4));
  const estimatedFeesAndGasUsd = toUsd(totalFeesAndGasWei);
  const estimatedUnrecoveredPoolUsd = toUsd(totalUnrecoveredPoolWei);
  const estimatedTotalNetCostUsd = toUsd(totalNetLossWei);

  return {
    vettingFeeWei,
    aliceChangeAfterTransferWei,
    canRecoverAliceChange,
    totalFeesAndGasWei,
    totalUnrecoveredPoolWei,
    totalNetLossWei,
    estimatedFeesAndGasUsd,
    estimatedUnrecoveredPoolUsd,
    estimatedTotalNetCostUsd,
    withinBudget: estimatedTotalNetCostUsd <= input.maxNetUsd,
  };
}

function resolveCircuitArtifacts(explicitDir?: string): {
  circuitArtifactsDir?: string;
  circuitArtifacts?: ICircuitArtifacts;
} {
  const candidates = [
    explicitDir ? resolve(explicitDir) : undefined,
    process.env.TWOFOLD_CIRCUITS_DIR ? resolve(process.env.TWOFOLD_CIRCUITS_DIR) : undefined,
    resolve(REPO_ROOT, '../vendor/privacy-pools-v2-monorepo/packages/circuits/build'),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    if (existsSync(join(dir, 'deposit', 'deposit_js', 'deposit.wasm'))) {
      return { circuitArtifactsDir: dir };
    }
  }

  // Fallback to staged apps/web/public/circuits (supports chunked .part zkeys)
  const webCircuits = resolve(REPO_ROOT, 'apps/web/public/circuits');
  const manifestPath = join(webCircuits, 'manifest.json');
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      circuits: Record<
        string,
        { wasm: { path: string }; vkey: { path: string }; zkey: { chunks: Array<{ path: string }> } }
      >;
    };
    const artifacts: ICircuitArtifacts = {
      async getWasm(name: string) {
        const entry = manifest.circuits[name];
        if (!entry) throw new Error(`Unknown circuit wasm: ${name}`);
        return new Uint8Array(readFileSync(join(webCircuits, entry.wasm.path)));
      },
      async getProvingKey(name: string) {
        const entry = manifest.circuits[name];
        if (!entry) throw new Error(`Unknown circuit zkey: ${name}`);
        const bufs = entry.zkey.chunks.map((c) => readFileSync(join(webCircuits, c.path)));
        return new Uint8Array(Buffer.concat(bufs));
      },
      async getVerificationKey(name: string) {
        const entry = manifest.circuits[name];
        if (!entry) throw new Error(`Unknown circuit vkey: ${name}`);
        return new Uint8Array(readFileSync(join(webCircuits, entry.vkey.path)));
      },
    };
    return { circuitArtifacts: artifacts };
  }

  throw new Error(
    'No local circuit artifacts found. Pass --circuits-dir <dir> or set TWOFOLD_CIRCUITS_DIR (or run npm run stage:circuits in apps/web).',
  );
}

function createScriptContext(opts: {
  role: 'deposit' | 'spend';
  profile: ChainProfile;
  routeLog: MemoryRouteLog;
  useNym: boolean;
}) {
  return createTunnelContext({
    role: opts.role,
    routeLog: opts.routeLog,
    egress: createProfileEgressPolicy(opts.profile, opts.role),
    backend: opts.useNym ? undefined : createDirectTestBackend({ simulatedExitIp: 'direct-https' }),
  });
}

async function main() {
  const args = process.argv.slice(2);
  const execute = hasFlag(args, 'execute');
  const resumePath = getFlag(args, 'resume');
  const useNym = hasFlag(args, 'nym');
  const allowReturnToDepositor = hasFlag(args, 'allow-return-to-depositor');
  const skipAliceChange = hasFlag(args, 'skip-alice-change');

  const resumedWal = resumePath ? readWalFile(resolve(resumePath)) : null;
  const chainIdRaw = Number(getFlag(args, 'chain-id') ?? (resumedWal ? String(resumedWal.chainId) : '56'));
  if (chainIdRaw !== 56 && chainIdRaw !== 97) {
    throw new Error(`Unsupported --chain-id ${chainIdRaw}; expected 56 (BSC Mainnet) or 97 (BSC Testnet)`);
  }
  const chainId = chainIdRaw as 56 | 97;

  const maxNetUsd = Number(getFlag(args, 'max-net-usd') ?? (chainId === 56 ? '0.20' : '0.35'));
  const bnbPriceUsd = Number(getFlag(args, 'bnb-price-usd') ?? '650');
  const maxRelayFeeBps = Number(getFlag(args, 'max-relay-fee-bps') ?? '500');
  const waitAspMinutes = Number(getFlag(args, 'wait-asp-minutes') ?? '60');

  const depositBnb = getFlag(args, 'deposit-bnb') ?? resumedWal?.depositBnb ?? (chainId === 56 ? '0.02' : '0.004');
  const transferBnb = getFlag(args, 'transfer-bnb') ?? resumedWal?.transferBnb ?? (chainId === 56 ? '0.015' : '0.003');
  const withdrawBnbFlag = getFlag(args, 'withdraw-bnb') ?? resumedWal?.requestedWithdrawBnb ?? undefined;

  const profile = buildProfile(chainId, {
    rpcUrl: getFlag(args, 'rpc-url') ?? resumedWal?.rpcUrl,
    aspUrl: getFlag(args, 'asp-url') ?? resumedWal?.aspUrl,
    relayerUrl: getFlag(args, 'relayer-url') ?? resumedWal?.relayerUrl,
  });

  const defaultOutRel = chainId === 56 ? 'evidence/mainnet-inpool-transfer.json' : 'evidence/chain97-inpool-transfer.json';
  const outPath = resolve(REPO_ROOT, getFlag(args, 'out') ?? resumedWal?.outPath ?? defaultOutRel);
  const stateDir = resolve(getFlag(args, 'state-dir') ?? join(homedir(), '.twofold-state'));
  const circuitsDirFlag = getFlag(args, 'circuits-dir');
  const walletAddrFlag = getFlag(args, 'wallet') as Address | undefined;
  const returnToFlag = getFlag(args, 'return-to') as Address | undefined;

  const rescan = await rescanPool(profile);
  const depositWei = parseEther(depositBnb);
  const transferWei = parseEther(transferBnb);
  const requestedWithdrawWei = withdrawBnbFlag ? parseEther(withdrawBnbFlag) : null;

  if (depositWei < rescan.nativeAsset.minAmount) {
    throw new Error(
      `--deposit-bnb ${depositBnb} is below pool minimum (${formatEther(rescan.nativeAsset.minAmount)} BNB)`,
    );
  }
  if (transferWei >= depositWei) {
    throw new Error('Require transferBnb < depositBnb to cover relayer fees cleanly.');
  }
  if (requestedWithdrawWei !== null && requestedWithdrawWei >= transferWei) {
    throw new Error('Require withdrawBnb < transferBnb to cover withdrawal relayer fee cleanly.');
  }

  const estBobProbeWei = requestedWithdrawWei ?? (transferWei * 95n) / 100n;
  const estAliceChangeProbeWei = depositWei > transferWei ? ((depositWei - transferWei) * 90n) / 100n : 0n;
  const { transferQuote, bobWithdrawQuote, aliceChangeQuote } = await fetchRelayerQuotes(
    profile.relayerUrl,
    chainId,
    rescan.details.contracts.relay,
    estBobProbeWei,
    estAliceChangeProbeWei,
  );

  // Deposit tx (~565k gas) + optional Keystore setup (~250k gas)
  const estDepositGasWei = 815_000n * rescan.gasPriceWei;
  const estTransferFeeWei = BigInt(transferQuote.feeAmount);
  const estBobWithdrawFeeWei = BigInt(bobWithdrawQuote.feeAmount);
  const estAliceChangeWithdrawFeeWei = aliceChangeQuote ? BigInt(aliceChangeQuote.feeAmount) : estBobWithdrawFeeWei;

  const budget = evaluateFullTransferBudget({
    depositWei,
    vettingFeeBps: rescan.nativeAsset.vettingFeeBPS,
    transferWei,
    requestedWithdrawWei,
    skipAliceChange,
    estDepositGasWei,
    estTransferFeeWei,
    estBobWithdrawFeeWei,
    estAliceChangeWithdrawFeeWei,
    bnbPriceUsd,
    maxNetUsd,
  });

  const keyEnvName = getFlag(args, 'key-env');
  const rawKey = keyEnvName ? (process.env[keyEnvName]?.trim() as Hex | undefined) : undefined;
  const inspectAddr = rawKey ? privateKeyToAccount(rawKey).address : (resumedWal?.aliceAddress ?? walletAddrFlag);

  let walletCheck: { address: Address; bnb: string; sufficientForDeposit: boolean } | undefined;
  if (inspectAddr) {
    const chain = chainId === 56 ? bsc : bscTestnet;
    const publicClient = createPublicClient({ chain, transport: http(profile.rpcUrl) });
    const bal = await publicClient.getBalance({ address: inspectAddr });
    walletCheck = {
      address: inspectAddr,
      bnb: formatEther(bal),
      sufficientForDeposit: resumedWal?.deposit !== undefined || bal >= depositWei + estDepositGasWei,
    };
  }

  const preflight = {
    mode: execute ? (resumedWal ? 'resume-execute' : 'execute') : 'dry-run',
    transportMode: useNym ? 'nym' : 'direct',
    scannedAt: new Date().toISOString(),
    chainId,
    headBlock: rescan.headBlock.toString(),
    snapshotBlock: rescan.anonymity.snapshotBlock.toString(),
    snapshotHasMore: Boolean(rescan.snapshot.hasMore),
    poolStats: {
      totalDeposits: rescan.anonymity.totalDeposits,
      totalWithdrawals: rescan.anonymity.totalWithdrawals,
      totalInPoolTransfers: rescan.anonymity.totalInPoolTransfers,
      totalRagequits: rescan.anonymity.totalRagequits,
      overallKNominal: rescan.anonymity.overallKNominal,
      overallKEffective: rescan.anonymity.overallKEffective,
      overallErosionPct: rescan.anonymity.overallErosionPct,
      byAsset: rescan.anonymity.byAsset.map((a) => ({
        symbol: a.symbol,
        kNominal: a.kNominal,
        kEffective: a.kEffective,
        withdrawals: a.withdrawals,
        inPoolTransfers: a.inPoolTransfers,
      })),
    },
    relaySwaps: rescan.relaySwapsStatus,
    nativeEntrypoint: {
      enabled: rescan.nativeAsset.enabled,
      minAmountBnb: formatEther(rescan.nativeAsset.minAmount),
      vettingFeeBps: rescan.nativeAsset.vettingFeeBPS.toString(),
    },
    plannedFlow: {
      depositBnb,
      transferBnb,
      withdrawMode: requestedWithdrawWei !== null ? `fixed:${withdrawBnbFlag}` : 'dynamic-full-balance',
      recoverAliceChange: !skipAliceChange,
      estimatedTransferRelayerFeeBnb: formatEther(estTransferFeeWei),
      estimatedBobWithdrawRelayerFeeBnb: formatEther(estBobWithdrawFeeWei),
      estimatedAliceChangeWithdrawFeeBnb: formatEther(estAliceChangeWithdrawFeeWei),
      estimatedFeesAndGasBnb: formatEther(budget.totalFeesAndGasWei),
      estimatedFeesAndGasUsd: budget.estimatedFeesAndGasUsd,
      estimatedUnrecoveredPoolBnb: formatEther(budget.totalUnrecoveredPoolWei),
      estimatedUnrecoveredPoolUsd: budget.estimatedUnrecoveredPoolUsd,
      estimatedTotalNetCostBnb: formatEther(budget.totalNetLossWei),
      estimatedTotalNetCostUsd: budget.estimatedTotalNetCostUsd,
      maxNetUsd,
      withinBudget: budget.withinBudget,
    },
    ...(walletCheck ? { walletCheck } : {}),
  };

  if (!execute) {
    console.log(JSON.stringify(preflight, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
    if (!budget.withinBudget) process.exitCode = 2;
    return;
  }

  if (!budget.withinBudget) {
    throw new Error(
      `Refusing broadcast: estimated total net cost $${budget.estimatedTotalNetCostUsd} (fees $${budget.estimatedFeesAndGasUsd} + unrecovered pool $${budget.estimatedUnrecoveredPoolUsd}) exceeds cap $${maxNetUsd}`,
    );
  }
  if (!rawKey) {
    throw new Error('Pass --key-env <ENV_VAR_NAME> holding Alice private key to run --execute');
  }

  const aliceAccount = privateKeyToAccount(rawKey);
  if (resumedWal && resumedWal.aliceAddress.toLowerCase() !== aliceAccount.address.toLowerCase()) {
    throw new Error(
      `Key in --key-env (${aliceAccount.address}) does not match WAL aliceAddress (${resumedWal.aliceAddress})`,
    );
  }
  if (!resumedWal?.deposit && walletCheck && !walletCheck.sufficientForDeposit) {
    throw new Error(
      `Insufficient BNB balance on ${walletCheck.address}: have ${walletCheck.bnb} BNB, need >= ${depositBnb} BNB + gas`,
    );
  }

  // Initialize or resume WAL state BEFORE any on-chain broadcast.
  let walPath: string;
  let wal: TransferWalState;
  if (resumedWal && resumePath) {
    walPath = resolve(resumePath);
    wal = resumedWal;
    console.error(`[wal] Resuming state (${wal.status}) from ${walPath}`);
  } else {
    const bobPrivateKey = generatePrivateKey();
    const bobAccount = privateKeyToAccount(bobPrivateKey);

    let returnRecipient: Address;
    let returnPrivateKey: Hex | undefined;
    if (returnToFlag) {
      if (returnToFlag.toLowerCase() === aliceAccount.address.toLowerCase() && !allowReturnToDepositor) {
        throw new Error(
          'Refusing --return-to equal to Alice depositor address (breaks deposit-to-withdrawal unlinkability). Pass a fresh --return-to address, omit --return-to to auto-generate one, or pass --allow-return-to-depositor.',
        );
      }
      returnRecipient = returnToFlag;
    } else {
      returnPrivateKey = generatePrivateKey();
      returnRecipient = privateKeyToAccount(returnPrivateKey).address;
    }

    walPath = createUniqueWalPath(stateDir, chainId);
    wal = {
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      chainId,
      transportMode: useNym ? 'nym' : 'direct',
      rpcUrl: profile.rpcUrl,
      aspUrl: profile.aspUrl,
      relayerUrl: profile.relayerUrl,
      depositBnb,
      transferBnb,
      requestedWithdrawBnb: withdrawBnbFlag ?? null,
      skipAliceChange,
      aliceAddress: aliceAccount.address,
      bobAddress: bobAccount.address,
      bobPrivateKey,
      returnRecipient,
      ...(returnPrivateKey ? { returnPrivateKey } : {}),
      status: 'initialized',
      outPath,
    };
    writeWalAtomic(walPath, wal);
    console.error(
      `[wal] Protected WAL initialized (0600) at ${walPath} | Bob=${wal.bobAddress} | ReturnTo=${wal.returnRecipient}`,
    );
  }

  const bobAccount = privateKeyToAccount(wal.bobPrivateKey);
  const bobStorage = new SerializableMemoryStorage(wal.bobStorageSnapshot);
  const circuitCfg = resolveCircuitArtifacts(circuitsDirFlag);

  let interruptRequested = false;
  const onSignal = () => {
    interruptRequested = true;
    console.error(`\n[wal] Interrupt signal received — finishing current step safely. State saved at: ${walPath}`);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const depositRouteLog = new MemoryRouteLog();
  const bobPrepRouteLog = new MemoryRouteLog();
  const spendRouteLog = new MemoryRouteLog();
  const bobWithdrawRouteLog = new MemoryRouteLog();
  const aliceChangeRouteLog = new MemoryRouteLog();
  const chain = chainId === 56 ? bsc : bscTestnet;

  try {
    // -------------------------------------------------------------------------
    // STAGE 1: Alice Deposit + ASP Approval Wait (Deposit Context ONLY)
    // -------------------------------------------------------------------------
    if (
      wal.status === 'initialized' ||
      wal.status === 'keystore_ready' ||
      wal.status === 'deposited'
    ) {
      const aliceDepositCtx = createScriptContext({
        role: 'deposit',
        profile,
        routeLog: depositRouteLog,
        useNym,
      });
      const aliceDepositClient = createWalletClient({
        account: aliceAccount,
        chain,
        transport: aliceDepositCtx.viemTransport(profile.rpcUrl),
      });
      const aliceDepositWallet = await createTwofoldWallet({
        profile,
        role: 'deposit',
        context: aliceDepositCtx,
        signer: createViemWalletSigner({ account: aliceAccount, walletClient: aliceDepositClient }),
        ...circuitCfg,
      });

      try {
        if (wal.status === 'initialized') {
          await aliceDepositWallet.sync();
          wal.keystoreRegistration = await aliceDepositWallet.registerKeystore();
          wal.status = 'keystore_ready';
          writeWalAtomic(walPath, wal);
        }

        if (wal.status === 'keystore_ready') {
          const depositRes = await aliceDepositWallet.deposit({
            amount: depositWei,
            tokenId: NATIVE_ASSET_ADDRESS as Address,
          });
          wal.deposit = {
            txHash: depositRes.txHash,
            commitment: depositRes.commitment,
            label: depositRes.label,
            valueWei: depositRes.value.toString(),
          };
          wal.status = 'deposited';
          writeWalAtomic(walPath, wal);
          console.error(`[stage1] Deposited ${depositBnb} BNB tx=${depositRes.txHash} label=${depositRes.label}`);
        }

        if (wal.status === 'deposited') {
          if (!wal.deposit) throw new Error('WAL status is deposited but deposit record is missing');
          const deadlineMs = Date.now() + Math.max(0, waitAspMinutes) * 60_000;
          let approved = false;
          let attempt = 0;

          while (!interruptRequested) {
            attempt += 1;
            try {
              const status = await aliceDepositWallet.approvalStatus(wal.deposit.label, {
                maxTransientRetries: 3,
                retryDelayMs: 2_000,
              });
              wal.aspApprovedSetSize = status.setSize;
              if (status.approved) {
                approved = true;
                break;
              }
              console.error(
                `[stage1] ASP pending (poll ${attempt}, setSize=${status.setSize}, label=${wal.deposit.label.slice(0, 14)}...)`,
              );
            } catch (err) {
              if (isTransientAspRootMismatch(err)) {
                console.error(`[stage1] Transient ASP-vs-RPC root lag (poll ${attempt}), retrying: ${(err as Error).message}`);
              } else {
                throw err;
              }
            }

            if (Date.now() >= deadlineMs || interruptRequested) {
              break;
            }
            const remaining = deadlineMs - Date.now();
            await new Promise((r) => setTimeout(r, Math.min(15_000, Math.max(1_000, remaining))));
          }

          if (!approved) {
            writeWalAtomic(walPath, wal);
            console.error(
              `[stage1] ASP has not approved label ${wal.deposit.label} yet (${interruptRequested ? 'interrupted' : `waited ${waitAspMinutes}m`}).`,
            );
            console.error(
              `[resume] No funds lost; resume without re-depositing using:\n  npx tsx scripts/mainnet-private-transfer.ts --execute --chain-id ${chainId} --key-env ${keyEnvName} --resume "${walPath}"`,
            );
            process.exitCode = 75; // EX_TEMPFAIL: waiting on ASP
            return;
          }

          wal.status = 'asp_approved';
          writeWalAtomic(walPath, wal);
          console.error(`[stage1] ASP approved! setSize=${wal.aspApprovedSetSize}`);
        }
      } finally {
        await aliceDepositWallet.close(true);
      }
    }

    if (interruptRequested) {
      console.error(`[resume] Stopped cleanly after Stage 1. Resume with --resume "${walPath}"`);
      process.exitCode = 75;
      return;
    }

    // -------------------------------------------------------------------------
    // STAGE 2: Bob Generates Off-Chain Payment Request (Fresh Spend Context)
    // -------------------------------------------------------------------------
    if (wal.status === 'asp_approved') {
      const bobPrepCtx = createScriptContext({
        role: 'spend',
        profile,
        routeLog: bobPrepRouteLog,
        useNym,
      });
      const bobPrepWallet = await createTwofoldWallet({
        profile,
        role: 'spend',
        context: bobPrepCtx,
        signer: createViemWalletSigner({ account: bobAccount }),
        storage: bobStorage,
        ...circuitCfg,
      });
      try {
        await bobPrepWallet.sync();
        const paymentReq = await bobPrepWallet.session!.generatePaymentRequest({
          amount: bigintToHex(transferWei),
          tokenId: NATIVE_ASSET_ADDRESS as Address,
        });
        wal.bobPaymentRequest = paymentReq;
        wal.bobStorageSnapshot = bobStorage.toRecord();
        wal.status = 'bob_request_ready';
        writeWalAtomic(walPath, wal);
        console.error(`[stage2] Bob payment request persisted in WAL (${wal.bobAddress})`);
      } finally {
        await bobPrepWallet.close(true);
      }
    }

    if (interruptRequested) {
      console.error(`[resume] Stopped cleanly after Stage 2. Resume with --resume "${walPath}"`);
      process.exitCode = 75;
      return;
    }

    // -------------------------------------------------------------------------
    // STAGE 3: Alice Executes Relayed In-Pool Private Transfer (Alice Spend Context)
    // -------------------------------------------------------------------------
    if (wal.status === 'bob_request_ready') {
      if (!wal.bobPaymentRequest) throw new Error('WAL missing bobPaymentRequest');
      const aliceSpendCtx = createScriptContext({
        role: 'spend',
        profile,
        routeLog: spendRouteLog,
        useNym,
      });
      const aliceSpendWallet = await createTwofoldWallet({
        profile,
        role: 'spend',
        context: aliceSpendCtx,
        signer: createViemWalletSigner({ account: aliceAccount }),
        maxRelayFeeBps,
        ...circuitCfg,
      });
      try {
        await aliceSpendWallet.sync();
        const activeNotes = await aliceSpendWallet.notes({
          status: NoteStatus.ACTIVE,
          tokenId: NATIVE_ASSET_ADDRESS as Address,
        });
        const inputNote = activeNotes.find((n) => BigInt(n.value) >= transferWei);
        if (!inputNote) {
          throw new Error(`Alice has no ACTIVE note >= ${transferBnb} BNB after ASP approval`);
        }
        const prepared = await aliceSpendWallet.session!.prepareFulfillPaymentRequest({
          paymentRequest: wal.bobPaymentRequest,
          inputCommitments: [inputNote.commitment as Hash],
        });
        const option = prepared.relayOptions[0];
        if (!option) throw new Error('Relayer returned no option for in-pool transfer');

        // S6: Enforce client-side fee cap BEFORE Groth16 proof generation & relay submission.
        assertRelayQuoteAcceptable(option.selectedQuote.quote, {
          expectedAmount: transferWei,
          mode: 'transfer',
          maxRelayFeeBps,
        });

        const transferOutcome = await aliceSpendWallet.session!.relayTransfer(option);
        if (!transferOutcome.txReceipt.status) {
          throw new Error(`In-pool transfer reverted: ${transferOutcome.txReceipt.txHash}`);
        }
        wal.transfer = {
          txHash: transferOutcome.txReceipt.txHash as Hash,
          amountWei: transferWei.toString(),
          relayerFeeWei: option.selectedQuote.quote.feeAmount,
        };
        wal.status = 'transferred';
        writeWalAtomic(walPath, wal);
        console.error(`[stage3] In-pool transfer confirmed tx=${wal.transfer.txHash}`);
      } finally {
        await aliceSpendWallet.close(true);
      }
    }

    if (interruptRequested) {
      console.error(`[resume] Stopped cleanly after Stage 3. Resume with --resume "${walPath}"`);
      process.exitCode = 75;
      return;
    }

    // -------------------------------------------------------------------------
    // STAGE 4: Bob Discovers Note, Exports Receipt, & Withdraws Full Balance (Bob Spend Context)
    // -------------------------------------------------------------------------
    if (wal.status === 'transferred') {
      if (!wal.transfer) throw new Error('WAL missing transfer record');
      const bobWithdrawCtx = createScriptContext({
        role: 'spend',
        profile,
        routeLog: bobWithdrawRouteLog,
        useNym,
      });
      const bobWithdrawWallet = await createTwofoldWallet({
        profile,
        role: 'spend',
        context: bobWithdrawCtx,
        signer: createViemWalletSigner({ account: bobAccount }),
        storage: bobStorage,
        maxRelayFeeBps,
        ...circuitCfg,
      });
      try {
        let bobNote: Note | undefined;
        for (let i = 0; i < 10; i += 1) {
          await bobWithdrawWallet.sync();
          const notes = await bobWithdrawWallet.notes({
            status: NoteStatus.ACTIVE,
            tokenId: NATIVE_ASSET_ADDRESS as Address,
          });
          bobNote = notes.find((n) => BigInt(n.value) === transferWei) ?? notes[0];
          if (bobNote) break;
          await new Promise((r) => setTimeout(r, 4_000));
        }
        if (!bobNote) {
          throw new Error('Bob did not discover transferred ACTIVE note after syncing Local Chain Mirror');
        }

        const rawNote = bobNote as unknown as {
          commitment: Hex;
          label: Hex;
          noteSecret?: Hex;
          secret?: Hex;
        };
        const noteSecret = rawNote.noteSecret ?? rawNote.secret;
        const receipt = noteSecret
          ? await exportPaymentReceipt({
              chainId,
              poolAddress: profile.deployment.poolVault,
              tokenId: NATIVE_ASSET_ADDRESS as Address,
              toRecipientWallet: bobAccount.address,
              valueWei: BigInt(bobNote.value),
              amountFormatted: `${formatEther(BigInt(bobNote.value))} ${chainId === 56 ? 'BNB' : 'tBNB'}`,
              txHash: wal.transfer.txHash,
              explorerUrl: explorerTxUrl(chainId, wal.transfer.txHash),
              memo: `Twofold Chain-${chainId} In-Pool Private Transfer (Alice -> Bob)`,
              label: rawNote.label,
              noteSecret,
            })
          : null;

        const receiptVerification = receipt
          ? await verifyPaymentReceipt(receipt, {
              commitmentTimestamp: (c) => bobWithdrawWallet.mirror!.commitmentTimestamp(c),
            })
          : null;

        const httpClient = bobWithdrawCtx.httpClient();
        const relayerBase = profile.relayerUrl.replace(/\/$/, '');
        const relayProcessor = rescan.details.contracts.relay;
        const bobAvailableWei = BigInt(bobNote.value);

        let bobWithdrawAmountWei: bigint;
        if (requestedWithdrawWei !== null) {
          bobWithdrawAmountWei = requestedWithdrawWei;
        } else {
          const solved = await computeMaxNetWithdrawalWei({
            availableWei: bobAvailableWei,
            quoteFeeForAmount: async (amt) => {
              const q = await httpClient.post<QuoteReceiveResponse>(
                `${relayerBase}/v1/quote/evm/${chainId}/receive`,
                {
                  asset: NATIVE_ASSET_ADDRESS,
                  amount: amt.toString(),
                  recipient: wal.returnRecipient,
                  processor: relayProcessor,
                  commit: false,
                  extraGas: false,
                },
              );
              return BigInt(q.feeAmount);
            },
          });
          if (!solved) {
            throw new Error(`Bob note (${formatEther(bobAvailableWei)} BNB) is too small to cover withdrawal fee`);
          }
          bobWithdrawAmountWei = solved.withdrawWei;
        }

        const coldWithdraw = await bobWithdrawWallet.coldRegisterAndWithdraw({
          recipient: wal.returnRecipient,
          amount: bobWithdrawAmountWei,
          inputCommitments: [bobNote.commitment as Hash],
          maxRelayFeeBps,
        });

        await bobWithdrawWallet.sync();
        const remainingBob = (await bobWithdrawWallet.balance(NATIVE_ASSET_ADDRESS as Address)).active;
        wal.bobStorageSnapshot = bobStorage.toRecord();
        wal.bobWithdraw = {
          txHash: coldWithdraw.txHash,
          recipient: coldWithdraw.recipient,
          amountWei: coldWithdraw.amount.toString(),
          relayerFeeWei: coldWithdraw.relayerFee,
          shape: coldWithdraw.shape,
          bobDiscoveredCommitment: bobNote.commitment as Hex,
          remainingBobPoolWei: remainingBob.toString(),
        };
        wal.receipt = receipt;
        wal.receiptVerification = receiptVerification;
        wal.status = 'bob_withdrawn';
        writeWalAtomic(walPath, wal);
        console.error(
          `[stage4] Bob withdrew ${formatEther(coldWithdraw.amount)} BNB (remaining dust ${formatEther(remainingBob)} BNB) tx=${coldWithdraw.txHash}`,
        );
      } finally {
        await bobWithdrawWallet.close(true);
      }
    }

    // -------------------------------------------------------------------------
    // STAGE 5: Alice Recovers Remaining Change Note(s) to Return Recipient
    // -------------------------------------------------------------------------
    if (wal.status === 'bob_withdrawn') {
      if (wal.skipAliceChange) {
        wal.aliceChangeWithdraw = {
          skipped: true,
          reason: 'skip-alice-change flag set',
          remainingAlicePoolWei: 'unknown',
        };
        wal.status = 'completed';
        writeWalAtomic(walPath, wal);
      } else {
        const aliceChangeCtx = createScriptContext({
          role: 'spend',
          profile,
          routeLog: aliceChangeRouteLog,
          useNym,
        });
        const aliceChangeWallet = await createTwofoldWallet({
          profile,
          role: 'spend',
          context: aliceChangeCtx,
          signer: createViemWalletSigner({ account: aliceAccount }),
          maxRelayFeeBps,
          ...circuitCfg,
        });
        try {
          await aliceChangeWallet.sync();
          const aliceActiveNotes = await aliceChangeWallet.notes({
            status: NoteStatus.ACTIVE,
            tokenId: NATIVE_ASSET_ADDRESS as Address,
          });
          const aliceChangeTotal = aliceActiveNotes.reduce((acc, n) => acc + BigInt(n.value), 0n);

          if (aliceChangeTotal === 0n) {
            wal.aliceChangeWithdraw = {
              skipped: true,
              reason: 'no remaining Alice active notes',
              remainingAlicePoolWei: '0',
            };
          } else {
            const httpClient = aliceChangeCtx.httpClient();
            const relayerBase = profile.relayerUrl.replace(/\/$/, '');
            const relayProcessor = rescan.details.contracts.relay;
            const solved = await computeMaxNetWithdrawalWei({
              availableWei: aliceChangeTotal,
              quoteFeeForAmount: async (amt) => {
                const q = await httpClient.post<QuoteReceiveResponse>(
                  `${relayerBase}/v1/quote/evm/${chainId}/receive`,
                  {
                    asset: NATIVE_ASSET_ADDRESS,
                    amount: amt.toString(),
                    recipient: wal.returnRecipient,
                    processor: relayProcessor,
                    commit: false,
                    extraGas: false,
                  },
                );
                return BigInt(q.feeAmount);
              },
            });
            if (!solved) {
              wal.aliceChangeWithdraw = {
                skipped: true,
                reason: `remaining Alice change (${formatEther(aliceChangeTotal)} BNB) is below relayer fee`,
                remainingAlicePoolWei: aliceChangeTotal.toString(),
              };
            } else {
              // On tiny testnet change sweeps (< 0.002 tBNB), fixed gas fee may exceed 500 bps while total USD < $0.08.
              const impliedBps = Number((solved.quotedFeeWei * 10_000n) / solved.withdrawWei);
              const allowSweepOverride = chainId === 97 && impliedBps > maxRelayFeeBps && impliedBps <= 3000;
              const aliceWd = await aliceChangeWallet.withdraw({
                recipient: wal.returnRecipient,
                amount: solved.withdrawWei,
                inputCommitments: aliceActiveNotes.map((n) => n.commitment as Hash),
                maxRelayFeeBps: allowSweepOverride ? 3000 : maxRelayFeeBps,
                allowHighRelayFee: allowSweepOverride,
              });
              await aliceChangeWallet.sync();
              const remainingAlice = (await aliceChangeWallet.balance(NATIVE_ASSET_ADDRESS as Address)).active;
              wal.aliceChangeWithdraw = {
                txHash: aliceWd.txHash,
                recipient: aliceWd.recipient,
                amountWei: aliceWd.amount.toString(),
                relayerFeeWei: aliceWd.relayerFee,
                shape: aliceWd.shape,
                remainingAlicePoolWei: remainingAlice.toString(),
              };
              console.error(
                `[stage5] Alice change recovered ${formatEther(aliceWd.amount)} BNB (remaining dust ${formatEther(remainingAlice)} BNB) tx=${aliceWd.txHash}`,
              );
            }
          }
          wal.status = 'completed';
          writeWalAtomic(walPath, wal);
        } finally {
          await aliceChangeWallet.close(true);
        }
      }
    }

    const allRouteEntries = [
      ...depositRouteLog.entries,
      ...bobPrepRouteLog.entries,
      ...spendRouteLog.entries,
      ...bobWithdrawRouteLog.entries,
      ...aliceChangeRouteLog.entries,
    ];
    const targetedPoolRpcLeaks = countTargetedPoolReads(allRouteEntries);

    const evidence = {
      ok: true,
      disclosure:
        'Deliberately disclosed demonstration evidence containing the Bob note preimage for public /verify verification; do not publish production user receipts.',
      executedAt: new Date().toISOString(),
      chainId,
      network:
        chainId === 56
          ? 'BNB Smart Chain Mainnet (0xbow Official Pool)'
          : 'BNB Smart Chain Testnet (Chain 97)',
      transportMode: useNym ? 'nym' : 'direct',
      nymUsed: useNym,
      preflight,
      keystoreRegistration: wal.keystoreRegistration,
      deposit: wal.deposit
        ? {
            txHash: wal.deposit.txHash,
            commitment: wal.deposit.commitment,
            label: wal.deposit.label,
            valueWei: wal.deposit.valueWei,
            aspApprovedSetSize: wal.aspApprovedSetSize ?? 0,
            explorerUrl: explorerTxUrl(chainId, wal.deposit.txHash),
          }
        : null,
      inPoolTransfer: wal.transfer
        ? {
            txHash: wal.transfer.txHash,
            bobColdAddress: wal.bobAddress,
            amountWei: wal.transfer.amountWei,
            relayerFeeWei: wal.transfer.relayerFeeWei,
            bobDiscoveredCommitment: wal.bobWithdraw?.bobDiscoveredCommitment ?? null,
            explorerUrl: explorerTxUrl(chainId, wal.transfer.txHash),
          }
        : null,
      coldRegisterAndWithdraw: wal.bobWithdraw
        ? {
            txHash: wal.bobWithdraw.txHash,
            recipient: wal.bobWithdraw.recipient,
            amountWei: wal.bobWithdraw.amountWei,
            relayerFeeWei: wal.bobWithdraw.relayerFeeWei,
            shape: wal.bobWithdraw.shape,
            remainingBobPoolWei: wal.bobWithdraw.remainingBobPoolWei,
            explorerUrl: explorerTxUrl(chainId, wal.bobWithdraw.txHash),
          }
        : null,
      aliceChangeRecovery: wal.aliceChangeWithdraw
        ? {
            ...wal.aliceChangeWithdraw,
            ...(wal.aliceChangeWithdraw.txHash
              ? { explorerUrl: explorerTxUrl(chainId, wal.aliceChangeWithdraw.txHash) }
              : {}),
          }
        : null,
      egressSummary: {
        transportMode: useNym ? 'nym' : 'direct',
        targetedPoolRpcLeaks,
        totalRouteEntries: allRouteEntries.length,
        depositRouteEntries: depositRouteLog.entries.length,
        bobPrepRouteEntries: bobPrepRouteLog.entries.length,
        spendRouteEntries: spendRouteLog.entries.length,
        bobWithdrawRouteEntries: bobWithdrawRouteLog.entries.length,
        aliceChangeRouteEntries: aliceChangeRouteLog.entries.length,
      },
      receipt: wal.receipt ?? null,
      receiptVerification: wal.receiptVerification ?? null,
    };

    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(
      outPath,
      JSON.stringify(evidence, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n',
      'utf8',
    );
    console.log(JSON.stringify(evidence, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main()
    .then(() => {
      // Explicitly exit so snarkjs/ffjavascript worker threads never keep the CLI alive after completion or timeout.
      process.exit(process.exitCode ?? 0);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
