import type { Address } from '@0xbow/privacy-pools-v2-sdk';
import { CANONICAL_ANNOUNCER_ADDRESS } from '@0xbow/privacy-pools-v2-sdk/stealth';
import { zeroAddress } from 'viem';

/** Public epoch size shared across L1 egress policy, L2 chain mirror, and L3 ASP. */
export const EPOCH_BLOCKS = 10_000n;

export type ChainProfileId = 'bsc-testnet' | 'bsc-mainnet-readonly' | 'bsc-mainnet';

export interface CoreDeploymentAddresses {
  poolVault: Address;
  entrypoint: Address;
  keystore: Address;
  aspRegistry: Address;
  privacyPoolRelay: Address;
  relaySwaps?: Address;
  announcer?: Address;
}

export interface NativeYieldConfig {
  share: Address;
  zap: Address;
  router: Address;
  underlying: Address;
  shareDecimals: number;
  underlyingDecimals: number;
  underlyingSymbol?: string;
  /** True for native gas-token yield deposits (e.g. BNB -> ppWETH on testnet); false for ERC-20 yield (e.g. USDT -> ppUSDT on BSC Mainnet). Defaults to true. */
  nativeMode?: boolean;
}

/** Official 0xbow BSC Mainnet (Chain 56) ppUSDT Aave v3 yield deployment (from v2.fastrelay.xyz/v1/details/evm/56). */
export const BSC_MAINNET_PPUSDT_YIELD: NativeYieldConfig = {
  share: '0x6C17bE9c864254CA4b2d36223f31AdE94B4d64c2' as Address,
  underlying: '0x55d398326f99059fF775485246999027B3197955' as Address,
  router: '0x9929Ad2Edc2E0B5D59C3f5b2910812D0c8b84E16' as Address,
  zap: '0xc0FBB5D5936a6f089C1B30Ff0Fd0BEAd27b9F766' as Address,
  shareDecimals: 18,
  underlyingDecimals: 18,
  underlyingSymbol: 'USDT',
  nativeMode: false,
};

export interface SwapTestnetConfig {
  mockRouter: Address;
  outputToken: Address;
  outputSymbol?: string;
  outputDecimals?: number;
}

export interface ChainProfile {
  readonly id: ChainProfileId;
  readonly chainId: number;
  readonly name: string;
  readonly readOnly: boolean;
  readonly rpcUrl: string;
  readonly fallbackRpcUrls?: readonly string[];
  readonly aspUrl: string;
  readonly relayerUrl: string;
  readonly fallbackRelayerUrls?: readonly string[];
  readonly deployment: CoreDeploymentAddresses;
  readonly deploymentBlock: bigint;
  readonly epochBlocks: bigint;
  /** Seed historical state trees from the root-verified ASP EventSnapshot (required on mainnet without archive logs). */
  readonly seedFromSnapshot?: boolean;
  readonly yieldNative?: NativeYieldConfig;
  readonly swaps?: SwapTestnetConfig;
  readonly announcerAddress: Address;
}

/**
 * 0xbow Privacy Pools v2 deployment on BNB Smart Chain mainnet (chain 56).
 * Strictly read-only in Twofold: no keys are used and no funds move.
 */
export const BSC_MAINNET_READONLY_PROFILE: ChainProfile = {
  id: 'bsc-mainnet-readonly',
  chainId: 56,
  name: 'BNB Smart Chain Mainnet (read-only)',
  readOnly: true,
  rpcUrl: 'https://bsc-rpc.publicnode.com',
  aspUrl: 'https://api-v2.0xbow.io',
  relayerUrl: 'https://v2.fastrelay.xyz',
  fallbackRelayerUrls: ['https://v2-tor.fastrelay.xyz'],
  deployment: {
    entrypoint: '0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3' as Address,
    poolVault: '0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed' as Address,
    privacyPoolRelay: '0x01a8Fa4dbb60187aD8d3c3d08E7Fb8C14198A461' as Address,
    aspRegistry: '0x259C0BEa1d783c202509BD3b2688d23b8AEf58B0' as Address,
    keystore: '0x6E463391c79b7e1A88eF26E0B023f9A6C9938a71' as Address,
    relaySwaps: '0xd0395c08DD8eA7671a7A65bDca8E473e8E8260a8' as Address,
    announcer: CANONICAL_ANNOUNCER_ADDRESS as Address,
  },
  deploymentBlock: 119_401_450n,
  epochBlocks: EPOCH_BLOCKS,
  seedFromSnapshot: true,
  yieldNative: BSC_MAINNET_PPUSDT_YIELD,
  announcerAddress: CANONICAL_ANNOUNCER_ADDRESS as Address,
};

/**
 * Writable profile for 0xbow's authorized BNB Smart Chain mainnet deployment (chain 56).
 * Uses verified ASP snapshot seeding + epoch-aligned tail sync (`epochBlocks = 5000n`) so
 * public non-archive RPCs work with 0 targeted RPC queries over Nym mixnet.
 */
export function createBscMainnetProfile(overrides: {
  rpcUrl?: string;
  fallbackRpcUrls?: readonly string[];
  aspUrl?: string;
  relayerUrl?: string;
  epochBlocks?: bigint;
} = {}): ChainProfile {
  return {
    ...BSC_MAINNET_READONLY_PROFILE,
    id: 'bsc-mainnet',
    name: 'BNB Smart Chain Mainnet (chain 56 · 0xbow Live)',
    readOnly: false,
    rpcUrl: overrides.rpcUrl ?? BSC_MAINNET_READONLY_PROFILE.rpcUrl,
    fallbackRpcUrls: overrides.fallbackRpcUrls ?? ['https://bsc-dataseed.bnbchain.org'],
    aspUrl: overrides.aspUrl ?? BSC_MAINNET_READONLY_PROFILE.aspUrl,
    relayerUrl: overrides.relayerUrl ?? BSC_MAINNET_READONLY_PROFILE.relayerUrl,
    epochBlocks: overrides.epochBlocks ?? 5_000n,
    seedFromSnapshot: true,
  };
}

export interface BscTestnetProfileOverrides {
  rpcUrl?: string;
  fallbackRpcUrls?: readonly string[];
  aspUrl: string;
  relayerUrl: string;
  deployment: CoreDeploymentAddresses;
  deploymentBlock: bigint | number;
  epochBlocks?: bigint;
  seedFromSnapshot?: boolean;
  yieldNative?: NativeYieldConfig;
  swaps?: SwapTestnetConfig;
  name?: string;
}

export function createBscTestnetProfile(cfg: BscTestnetProfileOverrides): ChainProfile {
  return {
    id: 'bsc-testnet',
    chainId: 97,
    name: cfg.name ?? 'BNB Smart Chain Testnet (chain 97)',
    readOnly: false,
    rpcUrl: cfg.rpcUrl ?? 'https://bsc-testnet-rpc.publicnode.com',
    fallbackRpcUrls: cfg.fallbackRpcUrls ?? ['https://97.rpc.thirdweb.com'],
    aspUrl: cfg.aspUrl,
    relayerUrl: cfg.relayerUrl,
    deployment: {
      ...cfg.deployment,
      relaySwaps: cfg.deployment.relaySwaps ?? (zeroAddress as Address),
      announcer: cfg.deployment.announcer ?? (CANONICAL_ANNOUNCER_ADDRESS as Address),
    },
    deploymentBlock: BigInt(cfg.deploymentBlock),
    epochBlocks: cfg.epochBlocks ?? EPOCH_BLOCKS,
    seedFromSnapshot: cfg.seedFromSnapshot,
    yieldNative: cfg.yieldNative,
    swaps: cfg.swaps,
    announcerAddress: cfg.deployment.announcer ?? (CANONICAL_ANNOUNCER_ADDRESS as Address),
  };
}
