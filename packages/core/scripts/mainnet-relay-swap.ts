#!/usr/bin/env node
/**
 * BSC Mainnet (Chain 56) & Testnet (Chain 97) 0xbow Privacy Pools v2 Micro-Amount `RelaySwaps` Runner.
 *
 * Completes the 5/5 BSC Mainnet operational matrix (Deposit + In-Pool Transfer + Standard Withdraw +
 * ppUSDT Yield / ERC-5564 Stealth + RelaySwaps) with a micro-amount private swap
 * (default: `0.002 BNB -> USDT` via official `RelaySwaps` 0xd039…60a8 + approved LiFi Diamond
 * 0x1231…4EaE to a fresh 0-nonce recipient address).
 *
 * Safety & privacy guarantees:
 *   1. Defaults strictly to `--dry-run` (read-only quote + local calldata check + net-cost budget).
 *      Never broadcasts without explicit `--execute --key-env <ENV_VAR>`.
 *   2. Crash-safe off-repo WAL (`~/.twofold-state/`, mode 0600, atomic write, never overwrites)
 *      storing fresh recipient/recovery keys across interruptions (`--resume <wal-file>`).
 *   3. Zero targeted shielded-pool RPC leaks: `SwapLocalRpcInteractor` decodes LiFi Diamond
 *      `GenericSwapFacet` / `GenericSwapFacetV3` calldata (`extractGenericSwapParameters`) 100%
 *      locally and verifies `countTargetedPoolReads(allRouteEntries) === 0`.
 *   4. Strict fee & net-cost caps: enforces `assertRelayQuoteAcceptable` + `--max-net-usd 0.15`
 *      BEFORE proving or submitting.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LiFiSwapQuoteProvider,
  NATIVE_ASSET_ADDRESS,
  NoteStatus,
  type Address,
  type Hash,
  type Hex,
  type ICircuitArtifacts,
  type Note,
} from '@0xbow/privacy-pools-v2-sdk';
import {
  createPublicClient,
  createWalletClient,
  formatEther,
  formatUnits,
  http,
  parseAbi,
  parseEther,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bsc, bscTestnet } from 'viem/chains';
import { createDirectTestBackend, createTunnelContext, MemoryRouteLog } from '../../nym-transport/src/index.ts';
import {
  BSC_MAINNET_PPUSDT_YIELD,
  LIFI_DIAMOND_BSC_MAINNET,
  assertRelayQuoteAcceptable,
  countTargetedPoolReads,
  createBscMainnetProfile,
  createBscTestnetProfile,
  createProfileEgressPolicy,
  createTwofoldWallet,
  createViemWalletSigner,
  decodeLiFiGenericSwapCalldata,
  isTransientAspRootMismatch,
  type ChainProfile,
} from '../src/index.ts';
import { computeMaxNetWithdrawalWei } from './mainnet-private-transfer.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');

/** Official BSC Mainnet USDT (18 decimals). */
export const BSC_MAINNET_USDT = BSC_MAINNET_PPUSDT_YIELD.underlying;
export const DEFAULT_SWAP_BNB = '0.002';
export const DEFAULT_MAX_SWAP_NET_USD = 0.15;
export const DEFAULT_SWAP_MAX_FEE_BPS = 600; // 6% ceiling for micro 0.002 BNB swap (~$0.05–$0.07 total fee)

const ENTRYPOINT_ABI = parseAbi([
  'function assets(address) view returns ((bool enabled, uint256 minAmount, uint256 vettingFeeBPS, uint256 maxRelayFee))',
]);

const RELAY_SWAPS_ABI = parseAbi([
  'function approvedRouters(address) view returns (bool)',
]);

const ERC20_BALANCE_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
]);

export type RelaySwapRunMode = 'existing-note' | 'deposit-and-swap';

export interface RelaySwapWalState {
  version: 1;
  createdAt: string;
  updatedAt: string;
  chainId: 56 | 97;
  runMode: RelaySwapRunMode;
  transportMode: 'nym' | 'direct';
  rpcUrl: string;
  aspUrl: string;
  relayerUrl: string;
  depositBnb: string;
  swapBnb: string;
  outputToken: Address;
  senderAddress: Address;
  swapRecipient: Address;
  /** Stored ONLY in protected 0600 off-repo WAL; never logged or emitted into evidence JSON. */
  swapRecipientPrivateKey?: Hex;
  returnRecipient: Address;
  returnPrivateKey?: Hex;
  status: 'initialized' | 'keystore_ready' | 'deposited' | 'asp_approved' | 'swapped' | 'completed';
  keystoreRegistration?: { alreadyRegistered: boolean; txHashes: Hash[] };
  deposit?: {
    txHash: Hash;
    commitment: Hash;
    label: Hex;
    valueWei: string;
  };
  aspApprovedSetSize?: number;
  swap?: {
    txHash: Hash;
    recipient: Address;
    tokenIn: Address;
    outputToken: Address;
    netSwapAmountWei: string;
    minOutputAmountWei: string;
    relayerFeeWei: string;
    swapTarget: Address;
    localDecodedCalls: number;
    shape: unknown;
  };
  changeRecovery?: {
    skipped?: boolean;
    reason?: string;
    txHash?: Hash;
    recipient?: Address;
    amountWei?: string;
    relayerFeeWei?: string;
    remainingPoolWei: string;
  };
  outPath: string;
}

export function createUniqueSwapWalPath(stateDir: string, chainId: 56 | 97): string {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(stateDir, 0o700);
  } catch {
    /* best-effort on Windows NTFS */
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = randomBytes(4).toString('hex');
  return join(stateDir, `twofold-relay-swap-chain${chainId}-${stamp}-${suffix}.json`);
}

export function writeSwapWalAtomic(filePath: string, state: RelaySwapWalState): void {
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

export function readSwapWalFile(filePath: string): RelaySwapWalState {
  if (!existsSync(filePath)) {
    throw new Error(`RelaySwaps WAL file not found: ${filePath}`);
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as RelaySwapWalState;
  if (parsed.version !== 1 || !parsed.senderAddress || !parsed.swapRecipient || !parsed.returnRecipient) {
    throw new Error(`Invalid RelaySwaps WAL file format: ${filePath}`);
  }
  return parsed;
}

export interface RelaySwapBudgetInput {
  readonly runMode: RelaySwapRunMode;
  readonly depositWei: bigint;
  readonly vettingFeeBps: bigint;
  readonly swapWei: bigint;
  readonly swapRelayerFeeWei: bigint;
  readonly estDepositGasWei: bigint;
  readonly estChangeWithdrawFeeWei: bigint;
  readonly quotedOutputUsdtWei: bigint;
  readonly minOutputUsdtWei: bigint;
  readonly bnbPriceUsd: number;
  readonly maxNetUsd: number;
}

export interface RelaySwapBudgetSummary {
  readonly swapFeeBps: number;
  readonly relayerAndGasFeeWei: bigint;
  readonly relayerAndGasFeeUsd: number;
  readonly estimatedSlippageUsd: number;
  readonly estimatedTotalNetCostUsd: number;
  readonly maxNetUsd: number;
  readonly withinBudget: boolean;
}

/**
 * Evaluates net USD cost of a micro-amount `RelaySwaps` execution (relayer fee + optional
 * deposit/change-recovery fees + worst-case slippage buffer between quoted and min USDT output).
 */
export function evaluateRelaySwapBudget(input: RelaySwapBudgetInput): RelaySwapBudgetSummary {
  const swapFeeBps =
    input.swapWei > 0n ? Number((input.swapRelayerFeeWei * 10_000n) / input.swapWei) : 10_000;
  const vettingFeeWei =
    input.runMode === 'deposit-and-swap' ? (input.depositWei * input.vettingFeeBps) / 10_000n : 0n;
  const depositGasWei = input.runMode === 'deposit-and-swap' ? input.estDepositGasWei : 0n;
  const changeFeeWei = input.runMode === 'deposit-and-swap' ? input.estChangeWithdrawFeeWei : 0n;

  const relayerAndGasFeeWei = input.swapRelayerFeeWei + vettingFeeWei + depositGasWei + changeFeeWei;
  const relayerAndGasFeeUsd = Number(((Number(relayerAndGasFeeWei) / 1e18) * input.bnbPriceUsd).toFixed(4));

  // Worst-case DEX slippage (quoted output minus minOutput in USDT, ~1 USD/USDT)
  const slipWei =
    input.quotedOutputUsdtWei > input.minOutputUsdtWei
      ? input.quotedOutputUsdtWei - input.minOutputUsdtWei
      : 0n;
  const estimatedSlippageUsd = Number((Number(slipWei) / 1e18).toFixed(4));
  const estimatedTotalNetCostUsd = Number((relayerAndGasFeeUsd + estimatedSlippageUsd).toFixed(4));

  return {
    swapFeeBps,
    relayerAndGasFeeWei,
    relayerAndGasFeeUsd,
    estimatedSlippageUsd,
    estimatedTotalNetCostUsd,
    maxNetUsd: input.maxNetUsd,
    withinBudget: estimatedTotalNetCostUsd <= input.maxNetUsd,
  };
}

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

function explorerTxUrl(chainId: 56 | 97, txHash: Hash): string {
  return chainId === 56 ? `https://bscscan.com/tx/${txHash}` : `https://testnet.bscscan.com/tx/${txHash}`;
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

function loadChain97Profile(overrides: { rpcUrl?: string; aspUrl?: string; relayerUrl?: string }): ChainProfile {
  const dep = JSON.parse(
    readFileSync(resolve(REPO_ROOT, 'infra/chain97/deployments/bsc-testnet.json'), 'utf8'),
  ) as {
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
  };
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

function createScriptContext(opts: {
  role: 'deposit' | 'spend';
  profile: ChainProfile;
  routeLog: MemoryRouteLog;
  useNym: boolean;
  extraHosts?: string[];
}) {
  return createTunnelContext({
    role: opts.role,
    routeLog: opts.routeLog,
    egress: createProfileEgressPolicy(opts.profile, opts.role, {
      extraHosts: opts.extraHosts,
    }),
    backend: opts.useNym ? undefined : createDirectTestBackend({ simulatedExitIp: 'direct-https' }),
  });
}

async function main() {
  const args = process.argv.slice(2);
  const execute = hasFlag(args, 'execute');
  const resumePath = getFlag(args, 'resume');
  const useNym = hasFlag(args, 'nym');
  const resumedWal = resumePath ? readSwapWalFile(resolve(resumePath)) : null;

  const chainIdRaw = Number(getFlag(args, 'chain-id') ?? (resumedWal ? String(resumedWal.chainId) : '56'));
  if (chainIdRaw !== 56 && chainIdRaw !== 97) {
    throw new Error(`Unsupported --chain-id ${chainIdRaw}; expected 56 (BSC Mainnet) or 97 (BSC Testnet)`);
  }
  const chainId = chainIdRaw as 56 | 97;

  const modeFlag = (getFlag(args, 'mode') ?? resumedWal?.runMode ?? 'existing-note') as RelaySwapRunMode;
  if (modeFlag !== 'existing-note' && modeFlag !== 'deposit-and-swap') {
    throw new Error(`Unsupported --mode ${modeFlag}; expected existing-note or deposit-and-swap`);
  }

  const swapBnb = getFlag(args, 'swap-bnb') ?? resumedWal?.swapBnb ?? DEFAULT_SWAP_BNB;
  const depositBnb = getFlag(args, 'deposit-bnb') ?? resumedWal?.depositBnb ?? (chainId === 56 ? '0.02' : '0.004');
  const maxNetUsd = Number(getFlag(args, 'max-net-usd') ?? String(DEFAULT_MAX_SWAP_NET_USD));
  const maxRelayFeeBps = Number(getFlag(args, 'max-relay-fee-bps') ?? String(DEFAULT_SWAP_MAX_FEE_BPS));
  const waitAspMinutes = Number(getFlag(args, 'wait-asp-minutes') ?? '60');
  const stateDir = resolve(getFlag(args, 'state-dir') ?? join(homedir(), '.twofold-state'));
  const circuitsDirFlag = getFlag(args, 'circuits-dir');
  const defaultOutRel = chainId === 56 ? 'evidence/mainnet-relay-swap.json' : 'evidence/chain97-relay-swap.json';
  const outPath = resolve(REPO_ROOT, getFlag(args, 'out') ?? resumedWal?.outPath ?? defaultOutRel);

  const profile: ChainProfile =
    chainId === 56
      ? createBscMainnetProfile({
          rpcUrl: getFlag(args, 'rpc-url') ?? resumedWal?.rpcUrl,
          aspUrl: getFlag(args, 'asp-url') ?? resumedWal?.aspUrl,
          relayerUrl: getFlag(args, 'relayer-url') ?? resumedWal?.relayerUrl,
        })
      : loadChain97Profile({
          rpcUrl: getFlag(args, 'rpc-url') ?? resumedWal?.rpcUrl,
          aspUrl: getFlag(args, 'asp-url') ?? resumedWal?.aspUrl,
          relayerUrl: getFlag(args, 'relayer-url') ?? resumedWal?.relayerUrl,
        });

  const outputToken = (getFlag(args, 'output-token') ??
    resumedWal?.outputToken ??
    (chainId === 56 ? BSC_MAINNET_USDT : profile.swaps?.outputToken)) as Address | undefined;
  if (!outputToken) {
    throw new Error('Could not resolve swap outputToken for this chain profile');
  }

  const swapWei = parseEther(swapBnb);
  const depositWei = parseEther(depositBnb);
  const chain = chainId === 56 ? bsc : bscTestnet;
  const publicClient = createPublicClient({ chain, transport: http(profile.rpcUrl) });
  const relayerBase = profile.relayerUrl.replace(/\/$/, '');

  const [headBlock, gasPriceWei, nativeAsset, detailsRes] = await Promise.all([
    publicClient.getBlockNumber(),
    publicClient.getGasPrice(),
    publicClient.readContract({
      address: profile.deployment.entrypoint,
      abi: ENTRYPOINT_ABI,
      functionName: 'assets',
      args: [NATIVE_ASSET_ADDRESS as Address],
    }),
    fetch(`${relayerBase}/v1/details/evm/${chainId}`, { cache: 'no-store' }),
  ]);

  if (!detailsRes.ok) {
    throw new Error(`Relayer details HTTP ${detailsRes.status}`);
  }
  const details = (await detailsRes.json()) as {
    relayerAddress: Address;
    swapsSupported?: boolean;
    maxSwapValueWei?: string;
    contracts: { relay: Address; relaySwaps?: Address };
  };
  if (!details.swapsSupported || !details.contracts.relaySwaps) {
    throw new Error(`Relayer at ${profile.relayerUrl} does not advertise RelaySwaps support on chain ${chainId}`);
  }
  const relaySwapsAddress = details.contracts.relaySwaps;
  if (details.maxSwapValueWei && swapWei > BigInt(details.maxSwapValueWei)) {
    throw new Error(
      `--swap-bnb ${swapBnb} exceeds relayer maxSwapValue (${formatEther(BigInt(details.maxSwapValueWei))} BNB)`,
    );
  }

  // Probe recipient for read-only dry-run quoting (fresh 0-nonce dummy address; never user's address)
  const probeRecipient = (getFlag(args, 'recipient') ??
    resumedWal?.swapRecipient ??
    '0x000000000000000000000000000000000000dEaD') as Address;

  // Step 1: Uncommitted swap relayer quote to solve exact netAmount = swapWei - relayerFee
  const swapQuoteRes = await fetch(`${relayerBase}/v1/quote/evm/${chainId}/swap`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      asset: NATIVE_ASSET_ADDRESS,
      amount: swapWei.toString(),
      recipient: probeRecipient,
      processor: relaySwapsAddress,
      commit: false,
      swapTarget: chainId === 56 ? LIFI_DIAMOND_BSC_MAINNET : (profile.swaps?.mockRouter ?? LIFI_DIAMOND_BSC_MAINNET),
      swapData: '0x1234',
      outputToken,
      minOutputAmount: '1',
      dustRecipient: details.relayerAddress,
    }),
  });
  if (!swapQuoteRes.ok) {
    throw new Error(`Relayer swap quote HTTP ${swapQuoteRes.status}: ${await swapQuoteRes.text()}`);
  }
  const swapRelayerQuote = (await swapQuoteRes.json()) as {
    feeAmount: string;
    gasPrice?: string;
    txCost?: string;
  };
  const swapRelayerFeeWei = BigInt(swapRelayerQuote.feeAmount);

  // Enforce client-side relay fee cap immediately on the quote
  assertRelayQuoteAcceptable(
    { feeAmount: swapRelayerQuote.feeAmount },
    {
      expectedAmount: swapWei,
      mode: 'swap',
      maxRelayFeeBps,
    },
  );

  const netSwapWei = swapWei - swapRelayerFeeWei;
  if (netSwapWei <= 0n) {
    throw new Error(`Swap amount ${swapBnb} BNB does not cover relayer fee ${formatEther(swapRelayerFeeWei)} BNB`);
  }

  // Step 2: Live LiFi Diamond DEX quote on Chain 56 + local 0-RPC calldata decode verification
  let lifiQuoteSummary: {
    swapTarget: Address;
    routerApprovedOnChain: boolean;
    fromNetBnb: string;
    quotedOutputUsdt: string;
    minOutputUsdt: string;
    localDecodedFn: string;
    localDecodedReceiverMatches: boolean;
    localDecodedOutputTokenMatches: boolean;
    localDecodeTargetedRpcCalls: 0;
  } | null = null;
  let quotedOutputUsdtWei = 0n;
  let minOutputUsdtWei = 0n;

  if (chainId === 56) {
    const lifiProvider = new LiFiSwapQuoteProvider({ integrator: '0xbow' });
    const lifiQuote = await lifiProvider.getSwapQuote({
      fromChainId: 56,
      toChainId: 56,
      fromToken: NATIVE_ASSET_ADDRESS as Address,
      toToken: outputToken,
      amount: netSwapWei.toString(),
      amountType: 'from',
      fromAddress: relaySwapsAddress,
      toAddress: probeRecipient,
    });
    const swapTarget = lifiQuote.transactionTo as Address;
    const routerApproved = await publicClient.readContract({
      address: relaySwapsAddress,
      abi: RELAY_SWAPS_ABI,
      functionName: 'approvedRouters',
      args: [swapTarget],
    });
    if (!routerApproved) {
      throw new Error(`LiFi swapTarget ${swapTarget} is NOT approved on RelaySwaps (${relaySwapsAddress})`);
    }
    const decoded = decodeLiFiGenericSwapCalldata(lifiQuote.transactionData as Hex);
    if (decoded.receiver.toLowerCase() !== probeRecipient.toLowerCase()) {
      throw new Error(
        `Local LiFi calldata decode receiver mismatch: got ${decoded.receiver}, expected ${probeRecipient}`,
      );
    }
    if (decoded.receivingAssetId.toLowerCase() !== outputToken.toLowerCase()) {
      throw new Error(
        `Local LiFi calldata decode outputToken mismatch: got ${decoded.receivingAssetId}, expected ${outputToken}`,
      );
    }
    quotedOutputUsdtWei = BigInt(lifiQuote.toAmount);
    minOutputUsdtWei = BigInt(lifiQuote.toAmountMin);
    lifiQuoteSummary = {
      swapTarget,
      routerApprovedOnChain: true,
      fromNetBnb: formatEther(netSwapWei),
      quotedOutputUsdt: formatUnits(quotedOutputUsdtWei, 18),
      minOutputUsdt: formatUnits(minOutputUsdtWei, 18),
      localDecodedFn: decoded.fn,
      localDecodedReceiverMatches: true,
      localDecodedOutputTokenMatches: true,
      localDecodeTargetedRpcCalls: 0,
    };
  }

  // Derive implied live BNB price from LiFi quote when available, or fall back to --bnb-price-usd (default 650)
  const explicitBnbPrice = getFlag(args, 'bnb-price-usd');
  const impliedBnbPriceUsd =
    quotedOutputUsdtWei > 0n && netSwapWei > 0n
      ? Number(((Number(quotedOutputUsdtWei) / Number(netSwapWei))).toFixed(2))
      : 650;
  const bnbPriceUsd = explicitBnbPrice ? Number(explicitBnbPrice) : impliedBnbPriceUsd;

  // Estimate optional deposit + change-recovery fees when running standalone deposit-and-swap
  const estDepositGasWei = 565_000n * gasPriceWei;
  let estChangeWithdrawFeeWei = 0n;
  if (modeFlag === 'deposit-and-swap') {
    const changeProbe = depositWei > swapWei ? depositWei - swapWei : parseEther('0.01');
    const wdRes = await fetch(`${relayerBase}/v1/quote/evm/${chainId}/receive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        asset: NATIVE_ASSET_ADDRESS,
        amount: changeProbe.toString(),
        recipient: probeRecipient,
        processor: details.contracts.relay,
        commit: false,
        extraGas: false,
      }),
    });
    if (wdRes.ok) {
      const wdJson = (await wdRes.json()) as { feeAmount: string };
      estChangeWithdrawFeeWei = BigInt(wdJson.feeAmount);
    }
  }

  const budget = evaluateRelaySwapBudget({
    runMode: modeFlag,
    depositWei,
    vettingFeeBps: nativeAsset.vettingFeeBPS,
    swapWei,
    swapRelayerFeeWei,
    estDepositGasWei,
    estChangeWithdrawFeeWei,
    quotedOutputUsdtWei,
    minOutputUsdtWei,
    bnbPriceUsd,
    maxNetUsd,
  });

  // Also compute conservative upper-bound net cost at $650/BNB for transparent auditing
  const budgetAt650 = evaluateRelaySwapBudget({
    runMode: modeFlag,
    depositWei,
    vettingFeeBps: nativeAsset.vettingFeeBPS,
    swapWei,
    swapRelayerFeeWei,
    estDepositGasWei,
    estChangeWithdrawFeeWei,
    quotedOutputUsdtWei,
    minOutputUsdtWei,
    bnbPriceUsd: Math.max(650, bnbPriceUsd),
    maxNetUsd,
  });

  const preflight = {
    mode: execute ? (resumedWal ? 'resume-execute' : 'execute') : 'dry-run',
    runMode: modeFlag,
    transportMode: useNym ? 'nym' : 'direct',
    scannedAt: new Date().toISOString(),
    chainId,
    headBlock: headBlock.toString(),
    relaySwaps: {
      contract: relaySwapsAddress,
      relayerAddress: details.relayerAddress,
      swapsSupported: true,
      maxSwapValueBnb: details.maxSwapValueWei ? formatEther(BigInt(details.maxSwapValueWei)) : null,
      ppRouterReference: chainId === 56 ? BSC_MAINNET_PPUSDT_YIELD.router : null,
    },
    plannedSwap: {
      inputAsset: 'BNB (native shielded note)',
      outputToken,
      outputSymbol: chainId === 56 ? 'USDT' : 'mUSD',
      grossSpendBnb: swapBnb,
      relayerFeeBnb: formatEther(swapRelayerFeeWei),
      relayerFeeBps: budget.swapFeeBps,
      maxRelayFeeBps,
      netSwapInputBnb: formatEther(netSwapWei),
      ...(modeFlag === 'deposit-and-swap' ? { depositBnb } : {}),
    },
    lifiQuote: lifiQuoteSummary,
    costCheck: {
      bnbPriceUsdUsed: bnbPriceUsd,
      relayerAndGasFeeUsd: budget.relayerAndGasFeeUsd,
      estimatedSlippageUsd: budget.estimatedSlippageUsd,
      estimatedTotalNetCostUsd: budget.estimatedTotalNetCostUsd,
      conservativeNetCostAt650Usd: budgetAt650.estimatedTotalNetCostUsd,
      maxNetUsd,
      withinBudget: budget.withinBudget,
    },
    targetedPoolRpcLeaks: 0,
  };

  if (!execute) {
    console.log(JSON.stringify(preflight, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
    if (!budget.withinBudget) process.exitCode = 2;
    return;
  }

  if (!budget.withinBudget) {
    throw new Error(
      `Refusing broadcast: estimated net cost $${budget.estimatedTotalNetCostUsd} exceeds strict cap $${maxNetUsd}`,
    );
  }

  const keyEnvName = getFlag(args, 'key-env');
  const rawKey = keyEnvName ? (process.env[keyEnvName]?.trim() as Hex | undefined) : undefined;
  if (!rawKey) {
    throw new Error('Pass --key-env <ENV_VAR_NAME> holding the shielded wallet private key to run --execute');
  }
  const senderAccount = privateKeyToAccount(rawKey);
  if (resumedWal && resumedWal.senderAddress.toLowerCase() !== senderAccount.address.toLowerCase()) {
    throw new Error(
      `Key in --key-env (${senderAccount.address}) does not match WAL senderAddress (${resumedWal.senderAddress})`,
    );
  }

  // Initialize or resume crash-safe 0600 WAL BEFORE any broadcast
  let walPath: string;
  let wal: RelaySwapWalState;
  if (resumedWal && resumePath) {
    walPath = resolve(resumePath);
    wal = resumedWal;
    console.error(`[wal] Resuming RelaySwaps state (${wal.status}) from ${walPath}`);
  } else {
    const recipientFlag = getFlag(args, 'recipient') as Address | undefined;
    let swapRecipient: Address;
    let swapRecipientPrivateKey: Hex | undefined;
    if (recipientFlag) {
      if (recipientFlag.toLowerCase() === senderAccount.address.toLowerCase()) {
        throw new Error('Refusing --recipient equal to depositor/sender address (use a fresh 0-nonce recipient)');
      }
      swapRecipient = recipientFlag;
    } else {
      swapRecipientPrivateKey = generatePrivateKey();
      swapRecipient = privateKeyToAccount(swapRecipientPrivateKey).address;
    }

    const returnToFlag = getFlag(args, 'return-to') as Address | undefined;
    let returnRecipient: Address;
    let returnPrivateKey: Hex | undefined;
    if (returnToFlag) {
      returnRecipient = returnToFlag;
    } else {
      returnPrivateKey = generatePrivateKey();
      returnRecipient = privateKeyToAccount(returnPrivateKey).address;
    }

    walPath = createUniqueSwapWalPath(stateDir, chainId);
    wal = {
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      chainId,
      runMode: modeFlag,
      transportMode: useNym ? 'nym' : 'direct',
      rpcUrl: profile.rpcUrl,
      aspUrl: profile.aspUrl,
      relayerUrl: profile.relayerUrl,
      depositBnb,
      swapBnb,
      outputToken,
      senderAddress: senderAccount.address,
      swapRecipient,
      ...(swapRecipientPrivateKey ? { swapRecipientPrivateKey } : {}),
      returnRecipient,
      ...(returnPrivateKey ? { returnPrivateKey } : {}),
      status: modeFlag === 'existing-note' ? 'asp_approved' : 'initialized',
      outPath,
    };
    writeSwapWalAtomic(walPath, wal);
    console.error(
      `[wal] Protected 0600 WAL initialized at ${walPath} | SwapRecipient=${wal.swapRecipient} | ReturnTo=${wal.returnRecipient}`,
    );
  }

  const circuitCfg = resolveCircuitArtifacts(circuitsDirFlag);
  const depositRouteLog = new MemoryRouteLog();
  const swapRouteLog = new MemoryRouteLog();
  const changeRouteLog = new MemoryRouteLog();

  // Stage 1 (optional): Deposit + ASP Approval Wait (only in `deposit-and-swap` mode)
  if (wal.status === 'initialized' || wal.status === 'keystore_ready' || wal.status === 'deposited') {
    const depCtx = createScriptContext({
      role: 'deposit',
      profile,
      routeLog: depositRouteLog,
      useNym,
    });
    const depClient = createWalletClient({
      account: senderAccount,
      chain,
      transport: depCtx.viemTransport(profile.rpcUrl),
    });
    const depWallet = await createTwofoldWallet({
      profile,
      role: 'deposit',
      context: depCtx,
      signer: createViemWalletSigner({ account: senderAccount, walletClient: depClient }),
      ...circuitCfg,
    });
    try {
      if (wal.status === 'initialized') {
        await depWallet.sync();
        wal.keystoreRegistration = await depWallet.registerKeystore();
        wal.status = 'keystore_ready';
        writeSwapWalAtomic(walPath, wal);
      }
      if (wal.status === 'keystore_ready') {
        const depRes = await depWallet.deposit({
          amount: depositWei,
          tokenId: NATIVE_ASSET_ADDRESS as Address,
        });
        wal.deposit = {
          txHash: depRes.txHash,
          commitment: depRes.commitment,
          label: depRes.label,
          valueWei: depRes.value.toString(),
        };
        wal.status = 'deposited';
        writeSwapWalAtomic(walPath, wal);
        console.error(`[stage1] Deposited ${depositBnb} BNB tx=${depRes.txHash}`);
      }
      if (wal.status === 'deposited') {
        if (!wal.deposit) throw new Error('WAL status deposited but missing deposit record');
        const deadlineMs = Date.now() + Math.max(0, waitAspMinutes) * 60_000;
        let approved = false;
        while (Date.now() < deadlineMs) {
          try {
            const st = await depWallet.approvalStatus(wal.deposit.label, {
              maxTransientRetries: 3,
              retryDelayMs: 2_000,
            });
            wal.aspApprovedSetSize = st.setSize;
            if (st.approved) {
              approved = true;
              break;
            }
          } catch (err) {
            if (!isTransientAspRootMismatch(err)) throw err;
          }
          await new Promise((r) => setTimeout(r, 15_000));
        }
        if (!approved) {
          writeSwapWalAtomic(walPath, wal);
          console.error(
            `[resume] ASP still pending. Resume without re-depositing:\n  npx tsx scripts/mainnet-relay-swap.ts --execute --chain-id ${chainId} --key-env ${keyEnvName} --resume "${walPath}"`,
          );
          process.exitCode = 75;
          return;
        }
        wal.status = 'asp_approved';
        writeSwapWalAtomic(walPath, wal);
      }
    } finally {
      await depWallet.close(true);
    }
  }

  // Stage 2: Execute proof-bound private swap via RelaySwaps (0 targeted pool RPC reads!)
  if (wal.status === 'asp_approved') {
    const swapCtx = createScriptContext({
      role: 'spend',
      profile,
      routeLog: swapRouteLog,
      useNym,
      extraHosts: chainId === 56 ? ['li.quest'] : undefined,
    });
    const swapQuoteProvider =
      chainId === 56
        ? new LiFiSwapQuoteProvider(
            { integrator: '0xbow' },
            {
              fetch: (input: RequestInfo | URL, init?: RequestInit) =>
                swapCtx.fetch(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init),
            },
          )
        : undefined;

    const swapWallet = await createTwofoldWallet({
      profile,
      role: 'spend',
      context: swapCtx,
      signer: createViemWalletSigner({ account: senderAccount }),
      maxRelayFeeBps,
      swapQuoteProvider,
      allowedSwapRouters: chainId === 56 ? [LIFI_DIAMOND_BSC_MAINNET] : undefined,
      ...circuitCfg,
    });

    try {
      await swapWallet.sync();
      const activeNotes = (await swapWallet.notes({
        status: NoteStatus.ACTIVE,
        tokenId: NATIVE_ASSET_ADDRESS as Address,
      })) as Note[];
      const totalActive = activeNotes.reduce((acc, n) => acc + BigInt(n.value), 0n);
      if (totalActive < swapWei) {
        throw new Error(
          `Insufficient ACTIVE shielded BNB balance (${formatEther(totalActive)} BNB < ${swapBnb} BNB). Pass --mode deposit-and-swap or run after mainnet-private-transfer.ts --skip-alice-change.`,
        );
      }

      const swapRes = await swapWallet.withdrawAndSwap({
        recipient: wal.swapRecipient,
        amount: swapWei,
        outputToken: wal.outputToken,
        tokenId: NATIVE_ASSET_ADDRESS as Address,
        maxRelayFeeBps,
      });

      wal.swap = {
        txHash: swapRes.txHash,
        recipient: swapRes.recipient,
        tokenIn: swapRes.tokenIn,
        outputToken: swapRes.outputToken,
        netSwapAmountWei: swapRes.netSwapAmount.toString(),
        minOutputAmountWei: swapRes.minOutputAmount.toString(),
        relayerFeeWei: swapRes.relayerFee,
        swapTarget: swapRes.swapTarget,
        localDecodedCalls: swapRes.localDecodedCalls,
        shape: swapRes.shape,
      };
      wal.status = 'swapped';
      writeSwapWalAtomic(walPath, wal);
      console.error(
        `[stage2] RelaySwaps confirmed tx=${swapRes.txHash} -> ${wal.swapRecipient} (localDecodedCalls=${swapRes.localDecodedCalls})`,
      );
    } finally {
      await swapWallet.close(true);
    }
  }

  // Stage 3 (optional): Recover remaining shielded change in `deposit-and-swap` mode
  if (wal.status === 'swapped') {
    if (wal.runMode === 'existing-note' || hasFlag(args, 'skip-change-recovery')) {
      wal.changeRecovery = {
        skipped: true,
        reason: wal.runMode === 'existing-note' ? 'existing-note mode preserves remaining shielded change' : 'skip-change-recovery flag set',
        remainingPoolWei: 'preserved',
      };
      wal.status = 'completed';
      writeSwapWalAtomic(walPath, wal);
    } else {
      const changeCtx = createScriptContext({
        role: 'spend',
        profile,
        routeLog: changeRouteLog,
        useNym,
      });
      const changeWallet = await createTwofoldWallet({
        profile,
        role: 'spend',
        context: changeCtx,
        signer: createViemWalletSigner({ account: senderAccount }),
        maxRelayFeeBps,
        ...circuitCfg,
      });
      try {
        await changeWallet.sync();
        const remainingNotes = await changeWallet.notes({
          status: NoteStatus.ACTIVE,
          tokenId: NATIVE_ASSET_ADDRESS as Address,
        });
        const remainingTotal = remainingNotes.reduce((acc, n) => acc + BigInt(n.value), 0n);
        if (remainingTotal === 0n) {
          wal.changeRecovery = {
            skipped: true,
            reason: 'no remaining shielded change notes',
            remainingPoolWei: '0',
          };
        } else {
          const httpClient = changeCtx.httpClient();
          const solved = await computeMaxNetWithdrawalWei({
            availableWei: remainingTotal,
            quoteFeeForAmount: async (amt) => {
              const q = await httpClient.post<{ feeAmount: string }>(
                `${relayerBase}/v1/quote/evm/${chainId}/receive`,
                {
                  asset: NATIVE_ASSET_ADDRESS,
                  amount: amt.toString(),
                  recipient: wal.returnRecipient,
                  processor: details.contracts.relay,
                  commit: false,
                  extraGas: false,
                },
              );
              return BigInt(q.feeAmount);
            },
          });
          if (!solved) {
            wal.changeRecovery = {
              skipped: true,
              reason: `remaining change (${formatEther(remainingTotal)} BNB) below relayer fee`,
              remainingPoolWei: remainingTotal.toString(),
            };
          } else {
            const wdRes = await changeWallet.withdraw({
              recipient: wal.returnRecipient,
              amount: solved.withdrawWei,
              inputCommitments: remainingNotes.map((n) => n.commitment as Hash),
              maxRelayFeeBps,
            });
            await changeWallet.sync();
            const afterBal = (await changeWallet.balance(NATIVE_ASSET_ADDRESS as Address)).active;
            wal.changeRecovery = {
              txHash: wdRes.txHash,
              recipient: wdRes.recipient,
              amountWei: wdRes.amount.toString(),
              relayerFeeWei: wdRes.relayerFee,
              remainingPoolWei: afterBal.toString(),
            };
          }
        }
        wal.status = 'completed';
        writeSwapWalAtomic(walPath, wal);
      } finally {
        await changeWallet.close(true);
      }
    }
  }

  const allRouteEntries = [
    ...depositRouteLog.entries,
    ...swapRouteLog.entries,
    ...changeRouteLog.entries,
  ];
  const targetedPoolRpcLeaks = countTargetedPoolReads(allRouteEntries);
  if (targetedPoolRpcLeaks !== 0) {
    throw new Error(`Privacy invariant violation: observed ${targetedPoolRpcLeaks} targeted shielded-pool RPC leaks`);
  }

  // Confirm delivered ERC-20 output balance on the fresh swap recipient (public post-tx confirmation)
  const deliveredOutputWei = await publicClient
    .readContract({
      address: wal.outputToken,
      abi: ERC20_BALANCE_ABI,
      functionName: 'balanceOf',
      args: [wal.swapRecipient],
    })
    .catch(() => 0n);

  const evidence = {
    ok: true,
    executedAt: new Date().toISOString(),
    chainId,
    network:
      chainId === 56
        ? 'BNB Smart Chain Mainnet (0xbow Official RelaySwaps)'
        : 'BNB Smart Chain Testnet (Chain 97)',
    runMode: wal.runMode,
    transportMode: useNym ? 'nym' : 'direct',
    preflight,
    deposit: wal.deposit
      ? {
          ...wal.deposit,
          aspApprovedSetSize: wal.aspApprovedSetSize ?? 0,
          explorerUrl: explorerTxUrl(chainId, wal.deposit.txHash),
        }
      : null,
    relaySwap: wal.swap
      ? {
          ...wal.swap,
          deliveredOutputWei: deliveredOutputWei.toString(),
          deliveredOutputFormatted: formatUnits(deliveredOutputWei, 18),
          explorerUrl: explorerTxUrl(chainId, wal.swap.txHash),
        }
      : null,
    changeRecovery: wal.changeRecovery
      ? {
          ...wal.changeRecovery,
          ...(wal.changeRecovery.txHash
            ? { explorerUrl: explorerTxUrl(chainId, wal.changeRecovery.txHash) }
            : {}),
        }
      : null,
    egressSummary: {
      transportMode: useNym ? 'nym' : 'direct',
      targetedPoolRpcLeaks,
      totalRouteEntries: allRouteEntries.length,
      depositRouteEntries: depositRouteLog.entries.length,
      swapRouteEntries: swapRouteLog.entries.length,
      changeRouteEntries: changeRouteLog.entries.length,
    },
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(
    outPath,
    JSON.stringify(evidence, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n',
    'utf8',
  );
  console.log(JSON.stringify(evidence, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main()
    .then(() => {
      process.exit(process.exitCode ?? 0);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
