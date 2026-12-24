import type { Address } from '@0xbow/privacy-pools-v2-sdk';
import { formatEther } from 'viem';
import { BSC_MAINNET_PPUSDT_YIELD } from './profiles.ts';

export interface MainnetYieldStealthQuoteInput {
  readonly gasPriceWei: bigint;
  readonly bnbPriceUsd: number;
  readonly yieldWithdrawFeeWei: bigint;
  readonly stealthWithdrawFeeWei: bigint;
  readonly stealthAsset: 'ppUSDT' | 'BNB';
  readonly includeKeystoreSetup?: boolean;
  readonly maxNetCostUsd?: number;
}

export interface MainnetYieldStealthQuoteSummary {
  readonly chainId: 56;
  readonly ppUsdtToken: Address;
  readonly ppRouter: Address;
  readonly gasPriceGwei: number;
  readonly estimatedGasUnits: bigint;
  readonly estimatedGasBnb: string;
  readonly estimatedGasUsd: number;
  readonly yieldWithdrawRelayerFeeUsd: number;
  readonly stealthWithdrawRelayerFeeUsd: number;
  readonly totalEstimatedNetCostUsd: number;
  readonly maxNetCostUsd: number;
  readonly withinBudget: boolean;
}

/** Conservative gas budget for ERC-20 approve + PPRouter.deposit (and optional 2 Keystore txs). */
export const MAINNET_APPROVE_GAS = 55_000n;
export const MAINNET_YIELD_DEPOSIT_GAS = 780_000n;
export const MAINNET_KEYSTORE_SETUP_GAS = 260_000n;
export const DEFAULT_MAX_MAINNET_NET_COST_USD = 1.0;

/**
 * Pure, deterministic pre-flight net-fee calculator for a BSC Mainnet 0xbow
 * `ppUSDT` yield deposit/withdraw + ERC-5564 stealth withdrawal round-trip.
 * Enforces `totalEstimatedNetCostUsd <= maxNetCostUsd` (default $1.00) BEFORE broadcasting.
 */
export function evaluateMainnetYieldStealthQuote(
  input: MainnetYieldStealthQuoteInput,
): MainnetYieldStealthQuoteSummary {
  if (input.gasPriceWei < 0n) throw new Error('gasPriceWei must be non-negative');
  if (!Number.isFinite(input.bnbPriceUsd) || input.bnbPriceUsd <= 0) {
    throw new Error('bnbPriceUsd must be a positive finite number');
  }
  const maxNetCostUsd = input.maxNetCostUsd ?? DEFAULT_MAX_MAINNET_NET_COST_USD;
  if (!Number.isFinite(maxNetCostUsd) || maxNetCostUsd <= 0) {
    throw new Error('maxNetCostUsd must be positive');
  }

  const estimatedGasUnits =
    MAINNET_APPROVE_GAS +
    MAINNET_YIELD_DEPOSIT_GAS +
    (input.includeKeystoreSetup ? MAINNET_KEYSTORE_SETUP_GAS : 0n);

  const gasCostWei = estimatedGasUnits * input.gasPriceWei;
  const gasBnbNum = Number(formatEther(gasCostWei));
  const estimatedGasUsd = Number((gasBnbNum * input.bnbPriceUsd).toFixed(4));

  // ppUSDT is 18-decimal USDT-pegged yield share (~1.00 USD/share).
  const yieldWithdrawRelayerFeeUsd = Number(Number(formatEther(input.yieldWithdrawFeeWei)).toFixed(4));
  const stealthWithdrawRelayerFeeUsd =
    input.stealthAsset === 'ppUSDT'
      ? Number(Number(formatEther(input.stealthWithdrawFeeWei)).toFixed(4))
      : Number((Number(formatEther(input.stealthWithdrawFeeWei)) * input.bnbPriceUsd).toFixed(4));

  const totalEstimatedNetCostUsd = Number(
    (estimatedGasUsd + yieldWithdrawRelayerFeeUsd + stealthWithdrawRelayerFeeUsd).toFixed(4),
  );

  return {
    chainId: 56,
    ppUsdtToken: BSC_MAINNET_PPUSDT_YIELD.share,
    ppRouter: BSC_MAINNET_PPUSDT_YIELD.router,
    gasPriceGwei: Number((Number(input.gasPriceWei) / 1e9).toFixed(4)),
    estimatedGasUnits,
    estimatedGasBnb: formatEther(gasCostWei),
    estimatedGasUsd,
    yieldWithdrawRelayerFeeUsd,
    stealthWithdrawRelayerFeeUsd,
    totalEstimatedNetCostUsd,
    maxNetCostUsd,
    withinBudget: totalEstimatedNetCostUsd <= maxNetCostUsd,
  };
}
