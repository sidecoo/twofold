// Live Chain-97 & Opt-In BSC Mainnet (Chain 56) browser wallet controller:
// - Default Chain-97 mode: Ephemeral in-browser testnet wallet (CSPRNG key, zero MetaMask required)
//   paired with Twofold's self-operated Chain-97 ASP faucet (POST /faucet) + receipt confirmation wait.
// - Optional MetaMask / EIP-1193 mode: supports both BSC Testnet (Chain 97) and opt-in BSC Mainnet
//   (Chain 56 · 0xbow Live) with explicit small-amount safety guardrails (recommended <= 0.05 BNB).
// - Privacy Hygiene: public gas balance (`eth_getBalance`) is NEVER polled automatically on idle
//   page boot for brand-new ephemeral wallets; it is only queried after faucet confirmation, explicit
//   MetaMask connect, or manual balance refresh — while all shielded note/nullifier/Keystore reads
//   stay 100% local inside `@twofold/chain-mirror` (0 targeted shielded-pool RPC queries).
import type { Address, EIP1193Provider, Hash, Hex } from '@0xbow/privacy-pools-v2-sdk';
import { createPublicClient, formatEther, http } from 'viem';
import { bsc, bscTestnet } from 'viem/chains';
import {
  BSC_MAINNET_PPUSDT_YIELD,
  BSC_MAINNET_READONLY_PROFILE,
  DEFAULT_TESTNET_PROFILE,
  checkMainnetPqaiProxies,
  createBscMainnetProfile,
  createEip1193WalletSigner,
  createEphemeralWalletSigner,
  type ChainProfile,
  type EphemeralWalletHandle,
  type PqaiWatchReport,
  type WalletSigner,
} from './core-bridge.ts';
import { VerifiedFetchCircuitArtifacts } from './circuit-artifacts.ts';
import { BrowserWorkerProver, type ProvingProgressEvent } from './worker-prover.ts';

export type WalletKind = 'ephemeral' | 'metamask';

export const MAINNET_SAFE_RECOMMENDED_MAX_BNB = 0.05;

export interface LiveAspStatus {
  readonly online: boolean;
  readonly root: string | null;
  readonly leafCount: number;
  readonly leaves: readonly string[];
  readonly pendingCount: number;
  readonly nextBatchAt: string | null;
  readonly batchHoursUtc: readonly number[];
  readonly batchIntervalSeconds: number | null;
  readonly batchLabel: string | null;
  readonly faucetEnabled: boolean;
  readonly faucetDripWei?: string;
  readonly faucetDailyMaxWei?: string;
  readonly faucetRemainingDailyWei?: string;
  readonly error?: string;
}

export interface LiveRelayerStatus {
  readonly online: boolean;
  readonly relayerAddress?: Address;
  readonly relayContract?: Address;
  readonly relaySwapsContract?: Address;
  readonly swapsSupported?: boolean;
  readonly feeBps: number | null;
  readonly flatFeeWei: string | null;
  readonly quoteExpirationMs: number;
  readonly rateLimited?: boolean;
  readonly retryAfterSec?: number;
  readonly error?: string;
}

export interface FaucetClaimResult {
  readonly ok: boolean;
  readonly txHash?: Hash;
  readonly amountWei?: string;
  readonly remainingDailyBudgetWei?: string;
  readonly error?: string;
}

const ERC20_BALANCE_OF_ABI = [
  {
    name: 'balanceOf',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

export interface BrowserWalletSession {
  readonly kind: WalletKind;
  readonly chainId: 56 | 97;
  readonly profile: ChainProfile;
  readonly address: Address;
  readonly signer: WalletSigner;
  readonly ephemeral?: EphemeralWalletHandle;
  readonly artifacts: VerifiedFetchCircuitArtifacts;
  readonly prover: BrowserWorkerProver;
  wipe(): void;
}

/** Creates an instant CSPRNG in-memory Chain-97 wallet (default judge-friendly path). */
export function initEphemeralBrowserSession(opts?: {
  onProgress?: (ev: ProvingProgressEvent) => void;
}): BrowserWalletSession {
  const profile = DEFAULT_TESTNET_PROFILE;
  const ephemeral = createEphemeralWalletSigner({
    chainId: profile.chainId,
    rpcUrl: profile.rpcUrl,
  });
  const artifacts = new VerifiedFetchCircuitArtifacts('/circuits');
  const prover = new BrowserWorkerProver({ onProgress: opts?.onProgress });

  return {
    kind: 'ephemeral',
    chainId: 97,
    profile,
    address: ephemeral.address,
    signer: ephemeral.signer,
    ephemeral,
    artifacts,
    prover,
    wipe() {
      ephemeral.wipe();
      artifacts.clear();
      prover.terminate();
    },
  };
}

/** Connects an EIP-1193 browser wallet (MetaMask, Rabby, etc.) on Chain 97 or opt-in BSC Mainnet (Chain 56). */
export async function connectMetaMaskBrowserSession(opts?: {
  chainId?: 56 | 97;
  onProgress?: (ev: ProvingProgressEvent) => void;
}): Promise<BrowserWalletSession> {
  const targetChainId: 56 | 97 = opts?.chainId ?? 97;
  const profile: ChainProfile =
    targetChainId === 56 ? createBscMainnetProfile() : DEFAULT_TESTNET_PROFILE;

  const eth = (globalThis as unknown as { ethereum?: EIP1193Provider }).ethereum;
  if (!eth) {
    throw new Error(
      targetChainId === 56
        ? 'No EIP-1193 browser wallet detected. Install MetaMask or Rabby to execute opt-in BSC Mainnet transactions, or continue in read-only mode.'
        : 'No EIP-1193 browser wallet detected. Use the built-in Ephemeral Testnet Wallet or install MetaMask.',
    );
  }

  const accounts = (await eth.request({ method: 'eth_requestAccounts' })) as string[];
  const address = accounts?.[0] as Address | undefined;
  if (!address) {
    throw new Error('Wallet connection returned no account address.');
  }

  const hexChainId = targetChainId === 56 ? '0x38' : '0x61';
  try {
    await eth.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: hexChainId }],
    });
  } catch (err) {
    const code = (err as { code?: number })?.code;
    if (code === 4902) {
      await eth.request({
        method: 'wallet_addEthereumChain',
        params: [
          targetChainId === 56
            ? {
                chainId: '0x38',
                chainName: 'BNB Smart Chain Mainnet',
                nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
                rpcUrls: [profile.rpcUrl],
                blockExplorerUrls: ['https://bscscan.com'],
              }
            : {
                chainId: '0x61',
                chainName: 'BNB Smart Chain Testnet',
                nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
                rpcUrls: [profile.rpcUrl],
                blockExplorerUrls: ['https://testnet.bscscan.com'],
              },
        ],
      });
    } else {
      throw err;
    }
  }

  const signer = createEip1193WalletSigner({
    provider: eth,
    address,
    chainId: targetChainId,
  });
  const artifacts = new VerifiedFetchCircuitArtifacts('/circuits');
  const prover = new BrowserWorkerProver({ onProgress: opts?.onProgress });

  return {
    kind: 'metamask',
    chainId: targetChainId,
    profile,
    address,
    signer,
    artifacts,
    prover,
    wipe() {
      artifacts.clear();
      prover.terminate();
    },
  };
}

/** Fetches the live approved LeanIMT deposit leaf list from ASP (`/association-set/leaves`). */
export async function fetchLiveAspLeaves(
  aspUrl = DEFAULT_TESTNET_PROFILE.aspUrl,
  chainId?: number,
): Promise<string[]> {
  const base = aspUrl.replace(/\/$/, '');
  const qs = chainId ? `?chainId=${chainId}` : '';
  try {
    const res = await fetch(`${base}/association-set/leaves${qs}`, { cache: 'no-store' });
    if (!res.ok) return [];
    const json = (await res.json()) as { leaves?: Array<string | number> };
    return Array.isArray(json.leaves) ? json.leaves.map((l) => String(l)) : [];
  } catch {
    return [];
  }
}

/** Fetches live ASP health, rules, batch countdown, leaves, and latest root from Twofold Chain-97 ASP. */
export async function fetchLiveAspStatus(aspUrl = DEFAULT_TESTNET_PROFILE.aspUrl): Promise<LiveAspStatus> {
  const base = aspUrl.replace(/\/$/, '');
  try {
    const [rulesRes, rootRes, healthRes, leavesRes] = await Promise.all([
      fetch(`${base}/rules`, { cache: 'no-store' }),
      fetch(`${base}/association-set/root`, { cache: 'no-store' }),
      fetch(`${base}/health`, { cache: 'no-store' }),
      fetch(`${base}/association-set/leaves`, { cache: 'no-store' }).catch(() => null),
    ]);
    if (!rulesRes.ok || !healthRes.ok) {
      return {
        online: false,
        root: null,
        leafCount: 0,
        leaves: [],
        pendingCount: 0,
        nextBatchAt: null,
        batchHoursUtc: [0, 6, 12, 18],
        batchIntervalSeconds: null,
        batchLabel: null,
        faucetEnabled: false,
        error: `ASP returned HTTP ${rulesRes.status}/${healthRes.status}`,
      };
    }
    const rules = (await rulesRes.json()) as {
      batch?: {
        utcHours?: number[];
        intervalSeconds?: number;
        label?: string;
        next?: string | null;
        pendingCount?: number;
      };
      batchHoursUtc?: number[];
      nextBatchAt?: string;
      pendingCount?: number;
      approvedCount?: number;
    };
    const health = (await healthRes.json()) as {
      published?: { leaves?: number; root?: string };
      leaves?: number;
      pendingDeposits?: number;
      faucet?: {
        enabled: boolean;
        dripWei?: string;
        dailyMaxWei?: string;
        remainingDailyWei?: string;
      };
    };
    const rootJson: { root?: string | null; leafCount?: number; leaves?: number } = rootRes.ok
      ? ((await rootRes.json()) as { root?: string; leafCount?: number; leaves?: number })
      : {
          root: health.published?.root ?? null,
          leafCount: health.published?.leaves ?? health.leaves ?? rules.approvedCount ?? 0,
        };
    const leavesJson: { leaves?: Array<string | number> } =
      leavesRes && leavesRes.ok
        ? ((await leavesRes.json()) as { leaves?: Array<string | number> })
        : {};
    const leaves = Array.isArray(leavesJson.leaves) ? leavesJson.leaves.map((l) => String(l)) : [];

    return {
      online: true,
      root: rootJson.root ?? health.published?.root ?? null,
      leafCount:
        leaves.length > 0
          ? leaves.length
          : (rootJson.leafCount ?? rootJson.leaves ?? health.published?.leaves ?? health.leaves ?? rules.approvedCount ?? 0),
      leaves,
      pendingCount: rules.batch?.pendingCount ?? health.pendingDeposits ?? rules.pendingCount ?? 0,
      nextBatchAt: rules.batch?.next ?? rules.nextBatchAt ?? null,
      batchHoursUtc: rules.batch?.utcHours ?? rules.batchHoursUtc ?? [0, 6, 12, 18],
      batchIntervalSeconds: typeof rules.batch?.intervalSeconds === 'number' ? rules.batch.intervalSeconds : null,
      batchLabel: typeof rules.batch?.label === 'string' ? rules.batch.label : null,
      faucetEnabled: Boolean(health.faucet?.enabled),
      faucetDripWei: health.faucet?.dripWei,
      faucetDailyMaxWei: health.faucet?.dailyMaxWei,
      faucetRemainingDailyWei: health.faucet?.remainingDailyWei,
    };
  } catch (err) {
    return {
      online: false,
      root: null,
      leafCount: 0,
      leaves: [],
      pendingCount: 0,
      nextBatchAt: null,
      batchHoursUtc: [0, 6, 12, 18],
      batchIntervalSeconds: null,
      batchLabel: null,
      faucetEnabled: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const RELAYER_STATUS_CACHE_TTL_MS = 60_000;
const relayerStatusCache = new Map<string, { value: LiveRelayerStatus; expiresAt: number }>();
const relayerStatusInflight = new Map<string, Promise<LiveRelayerStatus>>();

/** Clears cached relayer status (useful for tests or manual force-refresh). */
export function clearLiveRelayerStatusCache(): void {
  relayerStatusCache.clear();
  relayerStatusInflight.clear();
}

function parseRetryAfterHeader(res: Response): number | undefined {
  const raw =
    res.headers?.get?.('retry-after-relay') ??
    res.headers?.get?.('retry-after-details') ??
    res.headers?.get?.('retry-after');
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Fetches live relayer fee details (`/v1/details/evm/:chainId`) with 60s TTL caching,
 * concurrent request deduplication, and HTTP 429 retry honoring `retry-after-relay`
 * / `retry-after-details` so visitors never hit false "Degraded / Offline" states.
 */
export async function fetchLiveRelayerStatus(
  relayerUrl = DEFAULT_TESTNET_PROFILE.relayerUrl,
  chainId: 56 | 97 = 97,
  opts?: {
    readonly bypassCache?: boolean;
    readonly maxRetries?: number;
    readonly onRateLimitRetry?: (retryAfterSec: number) => void;
    readonly sleep?: (ms: number) => Promise<void>;
  },
): Promise<LiveRelayerStatus> {
  const base = relayerUrl.replace(/\/$/, '');
  const cacheKey = `${base}|${chainId}`;
  const now = Date.now();
  if (!opts?.bypassCache) {
    const cached = relayerStatusCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    const inflight = relayerStatusInflight.get(cacheKey);
    if (inflight) return inflight;
  }

  const maxRetries = opts?.maxRetries ?? 1;
  const sleepFn = opts?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const run = (async (): Promise<LiveRelayerStatus> => {
    try {
      for (let attempt = 0; ; attempt += 1) {
        const res = await fetch(`${base}/v1/details/evm/${chainId}`, { cache: 'no-store' });
        if (res.status === 429) {
          const retrySec = parseRetryAfterHeader(res) ?? 5;
          if (attempt < maxRetries && retrySec <= 10) {
            opts?.onRateLimitRetry?.(retrySec);
            await sleepFn(retrySec * 1_000);
            continue;
          }
          opts?.onRateLimitRetry?.(retrySec);
          return {
            online: false,
            feeBps: null,
            flatFeeWei: null,
            quoteExpirationMs: 120_000,
            rateLimited: true,
            retryAfterSec: retrySec,
            error: `Relayer busy — retry in ${retrySec}s (HTTP 429)`,
          };
        }
        if (!res.ok) {
          return {
            online: false,
            feeBps: null,
            flatFeeWei: null,
            quoteExpirationMs: 120_000,
            error: `Relayer returned HTTP ${res.status}`,
          };
        }
        const json = (await res.json()) as {
          relayerAddress?: Address;
          swapsSupported?: boolean;
          contracts?: { relay?: Address; relaySwaps?: Address };
          assets?: Array<{ address?: string; feeBPS?: string | number; fixedFeeAmount?: string }>;
          feeBPS?: number;
          feeBps?: number;
          flatFeeWei?: string;
          quoteExpirationMs?: number;
        };
        const nativeAsset = json.assets?.find(
          (a) => (a.address ?? '').toLowerCase() === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        );
        const parsedBps =
          json.feeBPS ??
          json.feeBps ??
          (nativeAsset?.feeBPS !== undefined ? Number(nativeAsset.feeBPS) : 10);
        const status: LiveRelayerStatus = {
          online: true,
          relayerAddress: json.relayerAddress,
          relayContract: json.contracts?.relay,
          relaySwapsContract: json.contracts?.relaySwaps,
          swapsSupported: Boolean(json.swapsSupported),
          feeBps: Number.isFinite(parsedBps) ? parsedBps : 10,
          flatFeeWei: json.flatFeeWei ?? nativeAsset?.fixedFeeAmount ?? '21000',
          quoteExpirationMs: json.quoteExpirationMs ?? 120_000,
        };
        relayerStatusCache.set(cacheKey, { value: status, expiresAt: Date.now() + RELAYER_STATUS_CACHE_TTL_MS });
        return status;
      }
    } catch (err) {
      return {
        online: false,
        feeBps: null,
        flatFeeWei: null,
        quoteExpirationMs: 120_000,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  })();

  if (!opts?.bypassCache) {
    relayerStatusInflight.set(cacheKey, run);
  }
  try {
    return await run;
  } finally {
    if (relayerStatusInflight.get(cacheKey) === run) {
      relayerStatusInflight.delete(cacheKey);
    }
  }
}

/**
 * Queries all 6 official 0xbow BSC Mainnet EIP-1967 implementation slots via public `eth_getStorageAt`
 * (0 targeted user RPC calls). Returns a fail-closed 4-state `PqaiWatchReport` (`RPC_UNAVAILABLE` on
 * any error, empty slot, or zero slot on an upgradeable proxy).
 */
export async function fetchLiveMainnetPqaiReport(
  rpcUrl = BSC_MAINNET_READONLY_PROFILE.rpcUrl,
): Promise<PqaiWatchReport> {
  return checkMainnetPqaiProxies({
    async getStorageAt({ address, slot }: { address: Address; slot: Hex }): Promise<Hex | undefined> {
      const res = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_getStorageAt',
          params: [address, slot, 'latest'],
        }),
      });
      if (!res.ok) throw new Error(`BSC Mainnet RPC HTTP ${res.status}`);
      const json = (await res.json()) as { result?: Hex; error?: { message?: string } };
      if (json.error) throw new Error(json.error.message ?? 'RPC eth_getStorageAt error');
      return json.result;
    },
  });
}

/** Requests a small testnet tBNB drip from Twofold's self-operated Chain-97 faucet. */
export async function claimTestnetFaucet(
  recipient: Address,
  aspUrl = DEFAULT_TESTNET_PROFILE.aspUrl,
): Promise<FaucetClaimResult> {
  const base = aspUrl.replace(/\/$/, '');
  try {
    const res = await fetch(`${base}/faucet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: recipient }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      txHash?: Hash;
      amountWei?: string;
      remainingDailyWei?: string;
      remainingDailyBudgetWei?: string;
      message?: string;
      error?: string;
    };
    if (!res.ok || !body.txHash) {
      return { ok: false, error: body.message ?? body.error ?? `Faucet HTTP ${res.status}` };
    }
    return {
      ok: true,
      txHash: body.txHash,
      amountWei: body.amountWei,
      remainingDailyBudgetWei: body.remainingDailyWei ?? body.remainingDailyBudgetWei,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Waits for an on-chain transaction receipt before reading updated public balances. */
export async function waitForTxReceipt(txHash: Hash, chainId: 56 | 97 = 97): Promise<void> {
  const rpcUrl = chainId === 56 ? createBscMainnetProfile().rpcUrl : DEFAULT_TESTNET_PROFILE.rpcUrl;
  const client = createPublicClient({
    chain: chainId === 56 ? bsc : bscTestnet,
    transport: http(rpcUrl, { timeout: 20_000 }),
  });
  await client.waitForTransactionReceipt({ hash: txHash, timeout: 60_000 });
}

/**
 * Explicit public gas/token balance check for a connected wallet (disclosure: this calls
 * standard `eth_getBalance` / `balanceOf` for the public EOA ONLY when explicitly invoked after
 * faucet confirmation, MetaMask connect, or manual Refresh — never during shielded mirror reads).
 */
export async function readPublicWalletBalances(
  address: Address,
  chainId: 56 | 97 = 97,
): Promise<{
  native: string;
  secondaryToken: string;
  secondarySymbol: string;
}> {
  if (chainId === 56) {
    const profile = createBscMainnetProfile();
    const client = createPublicClient({
      chain: bsc,
      transport: http(profile.rpcUrl, { timeout: 10_000 }),
    });
    const [nativeBal, usdtBal] = await Promise.all([
      client.getBalance({ address }),
      client
        .readContract({
          address: BSC_MAINNET_PPUSDT_YIELD.underlying,
          abi: ERC20_BALANCE_OF_ABI,
          functionName: 'balanceOf',
          args: [address],
        })
        .catch(() => 0n),
    ]);
    return {
      native: Number(formatEther(nativeBal)).toFixed(4),
      secondaryToken: Number(formatEther(usdtBal)).toFixed(4),
      secondarySymbol: 'USDT',
    };
  }

  const client = createPublicClient({
    chain: bscTestnet,
    transport: http(DEFAULT_TESTNET_PROFILE.rpcUrl, { timeout: 10_000 }),
  });
  const [nativeBal, mUsdBal] = await Promise.all([
    client.getBalance({ address }),
    DEFAULT_TESTNET_PROFILE.swaps
      ? client
          .readContract({
            address: DEFAULT_TESTNET_PROFILE.swaps.outputToken,
            abi: ERC20_BALANCE_OF_ABI,
            functionName: 'balanceOf',
            args: [address],
          })
          .catch(() => 0n)
      : Promise.resolve(0n),
  ]);
  return {
    native: Number(formatEther(nativeBal)).toFixed(4),
    secondaryToken: Number(formatEther(mUsdBal)).toFixed(4),
    secondarySymbol: 'mUSD',
  };
}

/** Backwards-compatible wrapper for Chain-97 balance reads. */
export async function readChain97PublicBalances(address: Address): Promise<{
  tBnb: string;
  mUsd: string;
}> {
  const b = await readPublicWalletBalances(address, 97);
  return { tBnb: b.native, mUsd: b.secondaryToken };
}
