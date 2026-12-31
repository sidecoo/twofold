// Pure on-device Privacy Points Estimator aligned with 0xbow Privacy Pools v1.10.0 (2026-12-30).
//
// Official public formula published by Privacy Pools v2:
//   - Base rate: 1 point per $1 USD shielded per day (24h).
//   - Early deposit multiplier locked at deposit TVL tier:
//       Under $10M TVL  -> 6x (6 points / $1 / day)  [current v2 tier]
//       $10M to $50M    -> 4x (4 points / $1 / day)
//       $50M to $100M   -> 2x (2 points / $1 / day)
//       Over $100M      -> 1x (1 point  / $1 / day)
//   - Computed strictly on-device from local notes — ZERO external API calls, no balance upload.

export interface PrivacyPointsTier {
  readonly id: 'early-6x' | 'growth-4x' | 'scale-2x' | 'mature-1x';
  readonly maxTvlUsd: number | null;
  readonly multiplier: 6 | 4 | 2 | 1;
  readonly label: string;
}

export const PRIVACY_POINTS_TIERS: readonly PrivacyPointsTier[] = [
  { id: 'early-6x', maxTvlUsd: 10_000_000, multiplier: 6, label: 'Under $10M TVL (6x early rate)' },
  { id: 'growth-4x', maxTvlUsd: 50_000_000, multiplier: 4, label: '$10M–$50M TVL (4x rate)' },
  { id: 'scale-2x', maxTvlUsd: 100_000_000, multiplier: 2, label: '$50M–$100M TVL (2x rate)' },
  { id: 'mature-1x', maxTvlUsd: null, multiplier: 1, label: 'Over $100M TVL (1x base rate)' },
];

export interface PrivacyPointsPositionInput {
  readonly id: string;
  readonly symbol: string;
  /** Token amount in human units (e.g. 0.02 for 0.02 BNB or 100 for 100 ppUSDT). */
  readonly amount: number;
  /** Local reference USD price per 1 token unit (user-supplied or local baseline; 0 external price API calls). */
  readonly usdPrice: number;
  /** Number of days this shielded note has been (or will be) held. */
  readonly daysHeld: number;
  /** Optional locked deposit-day TVL override in USD (defaults to current poolTvlUsd). */
  readonly depositTvlUsd?: number;
}

export interface PrivacyPointsPositionEstimate {
  readonly id: string;
  readonly symbol: string;
  readonly amount: number;
  readonly usdValue: number;
  readonly daysHeld: number;
  readonly multiplier: 6 | 4 | 2 | 1;
  readonly dailyPoints: number;
  readonly estimatedPoints: number;
}

export interface PrivacyPointsEstimate {
  readonly isLocalFormulaEstimate: true;
  readonly externalApiCalls: 0;
  readonly claimable: false;
  readonly currentTier: PrivacyPointsTier;
  readonly totalShieldedUsd: number;
  readonly dailyPointsRate: number;
  readonly totalEstimatedPoints: number;
  readonly positions: readonly PrivacyPointsPositionEstimate[];
  readonly privacyNotice: string;
}

export function resolvePrivacyPointsTier(poolTvlUsd: number): PrivacyPointsTier {
  const safeTvl = Number.isFinite(poolTvlUsd) && poolTvlUsd >= 0 ? poolTvlUsd : 0;
  for (const tier of PRIVACY_POINTS_TIERS) {
    if (tier.maxTvlUsd === null || safeTvl < tier.maxTvlUsd) {
      return tier;
    }
  }
  return PRIVACY_POINTS_TIERS[PRIVACY_POINTS_TIERS.length - 1]!;
}

/**
 * Computes estimated Privacy Pools v2 points strictly locally from user-owned note positions.
 * Emits 0 external API requests and clearly marks the output as a `Local Formula Estimate`.
 */
export function estimatePrivacyPoints(args: {
  readonly positions: readonly PrivacyPointsPositionInput[];
  /** Current v2 protocol TVL in USD (defaults to $4,500,000 -> under $10M -> 6x early tier). */
  readonly poolTvlUsd?: number;
}): PrivacyPointsEstimate {
  const defaultTvl = args.poolTvlUsd ?? 4_500_000;
  const currentTier = resolvePrivacyPointsTier(defaultTvl);

  let totalShieldedUsd = 0;
  let dailyPointsRate = 0;
  let totalEstimatedPoints = 0;
  const positions: PrivacyPointsPositionEstimate[] = [];

  for (const pos of args.positions) {
    const amount = Number.isFinite(pos.amount) && pos.amount > 0 ? pos.amount : 0;
    const usdPrice = Number.isFinite(pos.usdPrice) && pos.usdPrice > 0 ? pos.usdPrice : 0;
    const daysHeld = Number.isFinite(pos.daysHeld) && pos.daysHeld > 0 ? pos.daysHeld : 0;
    const tier =
      pos.depositTvlUsd !== undefined ? resolvePrivacyPointsTier(pos.depositTvlUsd) : currentTier;
    const usdValue = amount * usdPrice;
    const dailyPoints = usdValue * tier.multiplier;
    const estimatedPoints = dailyPoints * daysHeld;

    totalShieldedUsd += usdValue;
    dailyPointsRate += dailyPoints;
    totalEstimatedPoints += estimatedPoints;

    positions.push({
      id: pos.id,
      symbol: pos.symbol,
      amount,
      usdValue: Number(usdValue.toFixed(2)),
      daysHeld,
      multiplier: tier.multiplier,
      dailyPoints: Number(dailyPoints.toFixed(2)),
      estimatedPoints: Number(estimatedPoints.toFixed(2)),
    });
  }

  return {
    isLocalFormulaEstimate: true,
    externalApiCalls: 0,
    claimable: false,
    currentTier,
    totalShieldedUsd: Number(totalShieldedUsd.toFixed(2)),
    dailyPointsRate: Number(dailyPointsRate.toFixed(2)),
    totalEstimatedPoints: Number(totalEstimatedPoints.toFixed(2)),
    positions,
    privacyNotice:
      'Local Formula Estimate computed strictly on-device (0 external API calls). Points cannot be claimed yet and official rates may change. Think before sharing a screenshot — points reflect shielded balance × hold duration.',
  };
}
