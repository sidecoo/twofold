// Live Chain-97 browser wallet controller:
// - Default mode: Ephemeral in-browser testnet wallet (CSPRNG key, zero MetaMask required)
//   paired with Twofold's self-operated Chain-97 ASP faucet (POST /faucet).
// - Optional mode: MetaMask / EIP-1193 browser wallet (auto switches to Chain 97).
// - Strict lifecycle hygiene: Clear Session / pagehide wipes ephemeral key, circuit artifact buffers,
//   and terminates the dedicated Groth16 Web Worker.
import type { Address, EIP1193Provider, Hex } from '@0xbow/privacy-pools-v2-sdk';
import { createPublicClient, formatEther, http } from 'viem';
import { bscTestnet } from 'viem/chains';
import {
  DEFAULT_TESTNET_PROFILE,
  createEip1193WalletSigner,
  createEphemeralWalletSigner,
  type EphemeralWalletHandle,
  type WalletSigner,
} from './core-bridge.ts';
import { VerifiedFetchCircuitArtifacts } from './circuit-artifacts.ts';
import { BrowserWorkerProver, type ProvingProgressEvent } from './worker-prover.ts';

export type WalletKind = 'ephemeral' | 'metamask';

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
  readonly error?: string;
}

export interface LiveRelayerStatus {
  readonly online: boolean;
  readonly feeBps: number | null;
  readonly flatFeeWei: string | null;
  readonly quoteExpirationMs: number;
  readonly error?: string;
}

export interface FaucetClaimResult {
  readonly ok: boolean;
  readonly txHash?: Hex;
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
  const ephemeral = createEphemeralWalletSigner({
    chainId: DEFAULT_TESTNET_PROFILE.chainId,
    rpcUrl: DEFAULT_TESTNET_PROFILE.rpcUrl,
  });
  const artifacts = new VerifiedFetchCircuitArtifacts('/circuits');
  const prover = new BrowserWorkerProver({ onProgress: opts?.onProgress });

  return {
    kind: 'ephemeral',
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

/** Connects an EIP-1193 browser wallet (e.g. MetaMask) and switches to BSC Testnet (chain 97). */
export async function connectMetaMaskBrowserSession(opts?: {
  onProgress?: (ev: ProvingProgressEvent) => void;
}): Promise<BrowserWalletSession> {
  const eth = (globalThis as unknown as { ethereum?: EIP1193Provider }).ethereum;
  if (!eth) {
    throw new Error('No EIP-1193 browser wallet detected. Use the built-in Ephemeral Testnet Wallet or install MetaMask.');
  }

  const accounts = (await eth.request({ method: 'eth_requestAccounts' })) as string[];
  const address = accounts?.[0] as Address | undefined;
  if (!address) {
    throw new Error('Wallet connection returned no account address.');
  }

  try {
    await eth.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: '0x61' }],
    });
  } catch (err) {
    const code = (err as { code?: number })?.code;
    if (code === 4902) {
      await eth.request({
        method: 'wallet_addEthereumChain',
        params: [
          {
            chainId: '0x61',
            chainName: 'BNB Smart Chain Testnet',
            nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
            rpcUrls: [DEFAULT_TESTNET_PROFILE.rpcUrl],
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
    chainId: DEFAULT_TESTNET_PROFILE.chainId,
  });
  const artifacts = new VerifiedFetchCircuitArtifacts('/circuits');
  const prover = new BrowserWorkerProver({ onProgress: opts?.onProgress });

  return {
    kind: 'metamask',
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

/** Fetches the live approved LeanIMT deposit leaf list from Twofold ASP (`/association-set/leaves`). */
export async function fetchLiveAspLeaves(aspUrl = DEFAULT_TESTNET_PROFILE.aspUrl): Promise<string[]> {
  const base = aspUrl.replace(/\/$/, '');
  try {
    const res = await fetch(`${base}/association-set/leaves`, { cache: 'no-store' });
    if (!res.ok) return [];
    const json = (await res.json()) as { leaves?: Array<string | number> };
    return Array.isArray(json.leaves) ? json.leaves.map((l) => String(l)) : [];
  } catch {
    return [];
  }
}

/** Fetches live ASP health, rules, batch countdown, leaves, and latest root from Twofold ASP. */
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
      faucet?: { enabled: boolean; dripWei?: string };
    };
    const rootJson: { root?: string | null; leafCount?: number; leaves?: number } = rootRes.ok
      ? ((await rootRes.json()) as { root?: string; leafCount?: number; leaves?: number })
      : { root: health.published?.root ?? null, leafCount: health.published?.leaves ?? health.leaves ?? rules.approvedCount ?? 0 };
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

/** Fetches live relayer fee details from Twofold Relayer (`/v1/details/evm/97`). */
export async function fetchLiveRelayerStatus(relayerUrl = DEFAULT_TESTNET_PROFILE.relayerUrl): Promise<LiveRelayerStatus> {
  const base = relayerUrl.replace(/\/$/, '');
  try {
    const res = await fetch(`${base}/v1/details/evm/97`, { cache: 'no-store' });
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
      feeBPS?: number;
      feeBps?: number;
      flatFeeWei?: string;
      quoteExpirationMs?: number;
    };
    return {
      online: true,
      feeBps: json.feeBPS ?? json.feeBps ?? null,
      flatFeeWei: json.flatFeeWei ?? null,
      quoteExpirationMs: json.quoteExpirationMs ?? 120_000,
    };
  } catch (err) {
    return {
      online: false,
      feeBps: null,
      flatFeeWei: null,
      quoteExpirationMs: 120_000,
      error: err instanceof Error ? err.message : String(err),
    };
  }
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
      txHash?: Hex;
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

/** Reads public tBNB & mUSD balances on Chain 97 for the connected browser wallet. */
export async function readChain97PublicBalances(address: Address): Promise<{
  tBnb: string;
  mUsd: string;
}> {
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
    tBnb: Number(formatEther(nativeBal)).toFixed(4),
    mUsd: Number(formatEther(mUsdBal)).toFixed(4),
  };
}
