import {
  AddressSchema,
  HttpASPDataProvider,
  NATIVE_ASSET_ADDRESS,
  RelayerInteractor,
  ViemRPCInteractor,
  relayerInfoFromDetails,
  type Address,
  type Hex,
  type RelayerChainDetails,
  type WithdrawalRelayerQuote,
} from '@0xbow/privacy-pools-v2-sdk';
import { createPublicClient, parseAbi, parseEther } from 'viem';
import { bsc } from 'viem/chains';
import type { TunnelContext } from '../../nym-transport/src/index.browser.ts';
import { SILENT_LOGGER } from './logger.ts';
import { BSC_MAINNET_READONLY_PROFILE, type ChainProfile } from './profiles.ts';

const POOL_STATS_ABI = parseAbi([
  'function currentRootIndex() view returns (uint256)',
  'function rootHistorySize() view returns (uint256)',
]);

const ASP_REGISTRY_ABI = parseAbi([
  'function latestASPRoot() view returns (uint256)',
]);

const ENTRYPOINT_ASSET_ABI = parseAbi([
  'function assets(address _asset) view returns ((bool enabled, uint256 minAmount, uint256 vettingFeeBPS, uint256 maxRelayFee))',
]);

/** Fixed public burn/demo address used solely for a read-only illustrative quote (no funds move). */
const QUOTE_PROBE_RECIPIENT = '0x000000000000000000000000000000000000dEaD' as Address;

export interface MainnetReadonlyOverview {
  readonly chainId: 56;
  readonly readOnly: true;
  readonly fetchedAt: string;
  readonly exitIp?: string;
  readonly blockNumber: bigint;
  readonly asp: {
    readonly url: string;
    readonly root: Hex;
    readonly onchainRoot: bigint;
    readonly rootsMatch: boolean;
    readonly approvedSetSize: number;
    readonly publicKey: Hex;
  };
  readonly pool: {
    readonly poolVault: Address;
    readonly entrypoint: Address;
    readonly currentRootIndex: bigint;
    readonly rootHistorySize: bigint;
    readonly nativeAsset: {
      readonly enabled: boolean;
      readonly minAmount: bigint;
      readonly vettingFeeBps: bigint;
      readonly maxRelayFee: bigint;
    };
  };
  readonly relayer: {
    readonly url: string;
    readonly address: Address;
    readonly relayContract: Address;
    readonly supportedAssets: number;
    readonly sampleQuote?: {
      readonly probeAmountWei: bigint;
      readonly feeAmount: string;
      readonly amountSent: string;
      readonly expiresAt?: number;
    };
    readonly sampleQuoteError?: string;
  };
}

export interface MainnetOverviewOptions {
  readonly context: TunnelContext;
  readonly profile?: ChainProfile;
  /** Optional illustrative withdrawal quote probe amount (default 0.05 BNB). Read-only, never relays. */
  readonly quoteProbeAmount?: bigint;
  /** Whether to also query exit IP via the tunnel context. Default true. */
  readonly includeExitIp?: boolean;
}

/**
 * Reads live state from 0xbow's BNB Smart Chain mainnet Privacy Pools v2 deployment
 * (ASP approved-set size & root, relayer details & sample quote, on-chain pool stats)
 * exclusively through `context` (Nym mixnet). Strictly read-only: no keys, no transactions, no funds.
 */
export async function readMainnetOverview(opts: MainnetOverviewOptions): Promise<MainnetReadonlyOverview> {
  const profile = opts.profile ?? BSC_MAINNET_READONLY_PROFILE;
  if (!profile.readOnly || profile.chainId !== 56) {
    throw new Error('readMainnetOverview requires the bsc-mainnet-readonly (chainId 56) profile');
  }

  const httpClient = opts.context.httpClient();
  const publicClient = createPublicClient({
    chain: { ...bsc, rpcUrls: { default: { http: [profile.rpcUrl] } } },
    transport: opts.context.viemTransport(profile.rpcUrl),
  });
  const rpc = new ViemRPCInteractor(
    {
      publicClient: publicClient as never,
      chunkSize: profile.epochBlocks,
    },
    { logger: SILENT_LOGGER },
  );

  const aspProvider = new HttpASPDataProvider(
    {
      aspUrl: profile.aspUrl,
      chainId: profile.chainId,
      entrypointAddress: profile.deployment.entrypoint,
      httpClient,
    },
    { logger: SILENT_LOGGER },
  );

  const [
    exitIp,
    blockHex,
    aspRoot,
    aspLeaves,
    aspPublicKey,
    onchainRootRaw,
    currentRootIndexRaw,
    rootHistorySizeRaw,
    nativeAssetRaw,
    relayerRes,
  ] = await Promise.all([
    opts.includeExitIp === false ? Promise.resolve(undefined) : opts.context.exitIp().catch(() => undefined),
    rpc.getBlockNumber(),
    aspProvider.getRoot(),
    aspProvider.getLeaves(),
    aspProvider.getASPPublicKey(),
    rpc.readContract({
      address: profile.deployment.aspRegistry,
      abi: ASP_REGISTRY_ABI as never,
      functionName: 'latestASPRoot',
    }) as Promise<bigint>,
    rpc.readContract({
      address: profile.deployment.poolVault,
      abi: POOL_STATS_ABI as never,
      functionName: 'currentRootIndex',
    }) as Promise<bigint>,
    rpc.readContract({
      address: profile.deployment.poolVault,
      abi: POOL_STATS_ABI as never,
      functionName: 'rootHistorySize',
    }) as Promise<bigint>,
    rpc.readContract({
      address: profile.deployment.entrypoint,
      abi: ENTRYPOINT_ASSET_ABI as never,
      functionName: 'assets',
      args: [NATIVE_ASSET_ADDRESS],
    }) as Promise<
      | { enabled: boolean; minAmount: bigint; vettingFeeBPS: bigint; maxRelayFee: bigint }
      | readonly [boolean, bigint, bigint, bigint]
    >,
    fetchRelayerDetails(httpClient, profile),
  ]);

  const onchainRoot = BigInt(onchainRootRaw);
  const nativeAsset = Array.isArray(nativeAssetRaw)
    ? {
        enabled: Boolean(nativeAssetRaw[0]),
        minAmount: BigInt(nativeAssetRaw[1] as bigint),
        vettingFeeBps: BigInt(nativeAssetRaw[2] as bigint),
        maxRelayFee: BigInt(nativeAssetRaw[3] as bigint),
      }
    : {
        enabled: Boolean((nativeAssetRaw as { enabled: boolean }).enabled),
        minAmount: BigInt((nativeAssetRaw as { minAmount: bigint }).minAmount),
        vettingFeeBps: BigInt((nativeAssetRaw as { vettingFeeBPS: bigint }).vettingFeeBPS),
        maxRelayFee: BigInt((nativeAssetRaw as { maxRelayFee: bigint }).maxRelayFee),
      };

  const relayerInfo = relayerInfoFromDetails({ url: relayerRes.url, name: '0xbow-bsc-mainnet' }, relayerRes.details);
  const relayerInteractor = new RelayerInteractor(
    { relayers: [relayerInfo], httpClient, addressSchema: AddressSchema },
    { logger: SILENT_LOGGER },
  );

  const probeAmountWei = opts.quoteProbeAmount ?? parseEther('0.05');
  let sampleQuote: MainnetReadonlyOverview['relayer']['sampleQuote'];
  let sampleQuoteError: string | undefined;
  try {
    const q: WithdrawalRelayerQuote<Address> = await relayerInteractor.getWithdrawalQuote(relayerInfo, {
      asset: NATIVE_ASSET_ADDRESS as Address,
      commit: false,
      recipient: QUOTE_PROBE_RECIPIENT,
      extraGas: false,
      amount: probeAmountWei.toString(),
    });
    sampleQuote = {
      probeAmountWei,
      feeAmount: q.feeAmount,
      amountSent: q.amountSent,
      expiresAt: (q as unknown as { expiresAt?: number }).expiresAt,
    };
  } catch (err) {
    sampleQuoteError = err instanceof Error ? err.message : String(err);
  }

  return {
    chainId: 56,
    readOnly: true,
    fetchedAt: new Date().toISOString(),
    ...(exitIp ? { exitIp } : {}),
    blockNumber: BigInt(blockHex),
    asp: {
      url: profile.aspUrl,
      root: aspRoot,
      onchainRoot,
      rootsMatch: BigInt(aspRoot) === onchainRoot,
      approvedSetSize: aspLeaves.length,
      publicKey: aspPublicKey,
    },
    pool: {
      poolVault: profile.deployment.poolVault,
      entrypoint: profile.deployment.entrypoint,
      currentRootIndex: BigInt(currentRootIndexRaw),
      rootHistorySize: BigInt(rootHistorySizeRaw),
      nativeAsset,
    },
    relayer: {
      url: relayerRes.url,
      address: relayerInfo.address,
      relayContract: relayerRes.details.contracts.relay,
      supportedAssets: relayerRes.details.assets?.length ?? 0,
      ...(sampleQuote ? { sampleQuote } : {}),
      ...(sampleQuoteError ? { sampleQuoteError } : {}),
    },
  };
}

async function fetchRelayerDetails(
  httpClient: ReturnType<TunnelContext['httpClient']>,
  profile: ChainProfile,
): Promise<{ url: string; details: RelayerChainDetails<Address> }> {
  const urls = [profile.relayerUrl, ...(profile.fallbackRelayerUrls ?? [])];
  let lastErr: unknown;
  for (const url of urls) {
    try {
      const details = await httpClient.get<RelayerChainDetails<Address>>(
        `${url.replace(/\/$/, '')}/v1/details/evm/${profile.chainId}`,
      );
      return { url, details };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error('no relayer URL configured');
}
