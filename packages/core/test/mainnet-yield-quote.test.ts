import { describe, expect, it } from 'vitest';
import { BSC_MAINNET_PPUSDT_YIELD, createBscMainnetProfile } from '../src/profiles.ts';
import { evaluateMainnetYieldStealthQuote } from '../src/mainnet-yield-quote.ts';

describe('BSC Mainnet ppUSDT yield & stealth pre-flight fee guard', () => {
  it('configures official 0xbow BSC Mainnet ppUSDT ERC-20 yield deployment on mainnet profile', () => {
    const profile = createBscMainnetProfile();
    expect(profile.chainId).toBe(56);
    expect(profile.yieldNative?.share).toBe('0x6C17bE9c864254CA4b2d36223f31AdE94B4d64c2');
    expect(profile.yieldNative?.underlying).toBe('0x55d398326f99059fF775485246999027B3197955');
    expect(profile.yieldNative?.router).toBe('0x9929Ad2Edc2E0B5D59C3f5b2910812D0c8b84E16');
    expect(profile.yieldNative?.nativeMode).toBe(false);
    expect(BSC_MAINNET_PPUSDT_YIELD.underlyingSymbol).toBe('USDT');
  });

  it('passes budget guard when live 0.05 gwei gas + 0xbow relayer fees stay well under $1.00', () => {
    const q = evaluateMainnetYieldStealthQuote({
      gasPriceWei: 50_000_000n, // 0.05 gwei
      bnbPriceUsd: 650,
      yieldWithdrawFeeWei: 33_059_368_677_480_409n, // ~0.0331 ppUSDT
      stealthWithdrawFeeWei: 33_059_368_677_480_409n, // ~0.0331 ppUSDT
      stealthAsset: 'ppUSDT',
      includeKeystoreSetup: true,
      maxNetCostUsd: 1.0,
    });
    expect(q.withinBudget).toBe(true);
    expect(q.totalEstimatedNetCostUsd).toBeLessThan(0.2);
    expect(q.yieldWithdrawRelayerFeeUsd).toBeCloseTo(0.0331, 3);
    expect(q.stealthWithdrawRelayerFeeUsd).toBeCloseTo(0.0331, 3);
  });

  it('fails closed when quoted relayer fee or gas exceeds the $1.00 net cost cap', () => {
    const q = evaluateMainnetYieldStealthQuote({
      gasPriceWei: 50_000_000n,
      bnbPriceUsd: 650,
      yieldWithdrawFeeWei: 750_000_000_000_000_000n, // $0.75
      stealthWithdrawFeeWei: 500_000_000_000_000_000n, // $0.50
      stealthAsset: 'ppUSDT',
      maxNetCostUsd: 1.0,
    });
    expect(q.withinBudget).toBe(false);
    expect(q.totalEstimatedNetCostUsd).toBeGreaterThan(1.0);
  });
});
