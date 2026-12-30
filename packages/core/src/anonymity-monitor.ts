// Zero-extra-RPC Effective Anonymity Set Monitor (k_nom vs k_eff).
//
// Grounded in:
// - Buterin, Illum, Nadler, Schär & Soleimani (2023/2024), "Blockchain Privacy and Regulatory Compliance" (SSRN 4563364)
// - Béres, Seres, Benczúr & Quintyne-Collins (IEEE EuroS&P Workshops 2021, arXiv:2005.14051)
// - Wu, McTighe, Wang, Seres, Bax et al. (2022), "Tutela" (arXiv:2201.06811)
// - Cross-Chain Tornado Cash Analysis on Ethereum, BSC & Polygon (2025, arXiv:2510.09433)
//
// Consumes ONLY bulk public events already mirrored locally by `@twofold/chain-mirror` or
// fetched via a single public ASP EventSnapshot — emits ZERO targeted RPC queries.
import type { Hex } from 'viem';

export interface MirrorDepositEvent {
  readonly commitment: bigint | Hex;
  readonly asset: string;
  readonly value: bigint;
  readonly timestamp: bigint;
  readonly blockNumber: bigint;
}

export interface MirrorTransactEvent {
  readonly asset: string;
  readonly withdrawnValue: bigint;
  readonly timestamp: bigint;
  readonly blockNumber: bigint;
  readonly caller?: string;
  /** Number of output commitments in this Transacted event (optional; used for in-pool transfer diagnostics). */
  readonly outputCommitmentsCount?: number;
  /** Explicit override when the caller already knows whether this transact is an in-pool transfer. */
  readonly isInPoolTransfer?: boolean;
}

export interface MirrorRagequitEvent {
  readonly commitment: bigint | Hex;
  readonly asset: string;
  readonly value: bigint;
  readonly timestamp: bigint;
  readonly blockNumber: bigint;
}

export interface AnonymityMonitorInput {
  readonly deposits: readonly MirrorDepositEvent[];
  readonly transacts: readonly MirrorTransactEvent[];
  readonly ragequits: readonly MirrorRagequitEvent[];
  /** Window (seconds) used to detect isolated single-deposit ASP approval batches (default 600s = 10 min). */
  readonly singleDepositWindowSec?: number;
  /** Short FIFO window (seconds) after deposit where an immediate withdrawal links deposit -> spend (default 600s). */
  readonly fifoWindowSec?: number;
  /** Tolerance in bps for matching withdrawal gross amount to a unique deposit amount (default 50 bps = 0.5%). */
  readonly exactAmountToleranceBps?: number;
  /**
   * Relayer EOA addresses that submit in-pool transfers directly to `PoolVault.transact()`
   * (collecting only a small relayer fee as `withdrawnValue > 0`, unlike withdrawals which route
   * through `PrivacyPoolRelay` / `PPRouter` / `RelaySwaps`).
   */
  readonly relayerTransferCallers?: readonly string[];
}

/** Known Privacy Pools v2 Relayer EOAs on BSC Mainnet (56) and BSC Testnet (97). */
export const DEFAULT_RELAYER_TRANSFER_CALLERS: readonly string[] = [
  '0x9e2f1b234953f46c6091636290e9035618ea3c07', // 0xbow v2.fastrelay.xyz BSC Mainnet Relayer EOA
  '0xf9feb8c612428a989bd67e4ed19beca3d01dd51c', // Twofold BSC Testnet (Chain 97) Relayer EOA
];

const NATIVE_ASSET_LOWER = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
/** Pure-fee upper bounds for direct PoolVault.transact() relayed in-pool transfers (0.002 BNB / 0.5 ERC-20). */
const NATIVE_RELAY_FEE_CAP_WEI = 2_000_000_000_000_000n;
const TOKEN_RELAY_FEE_CAP_WEI = 500_000_000_000_000_000n;

/**
 * Classifies whether a `PoolVault.Transacted` event is an in-pool private transfer rather than
 * a public withdrawal/swap. In Privacy Pools v2:
 *  - Self-relayed in-pool transfers emit `withdrawnValue === 0n`.
 *  - Relayed in-pool transfers are called directly by the Relayer EOA on `PoolVault.transact()`
 *    (not via `PrivacyPoolRelay` / `PPRouter` / `RelaySwaps`) with `withdrawnValue` equal solely
 *    to the relayer's fee (e.g. ~0.000025–0.00005 BNB or ~0.02–0.035 ppUSDT).
 */
export function isInPoolTransferEvent(
  t: MirrorTransactEvent,
  relayerCallers: ReadonlySet<string>,
): boolean {
  if (t.isInPoolTransfer !== undefined) return t.isInPoolTransfer;
  if (t.withdrawnValue === 0n) return true;
  if (t.caller && relayerCallers.has(t.caller.toLowerCase())) {
    const cap = t.asset.toLowerCase() === NATIVE_ASSET_LOWER ? NATIVE_RELAY_FEE_CAP_WEI : TOKEN_RELAY_FEE_CAP_WEI;
    if (t.withdrawnValue <= cap) {
      return true;
    }
  }
  return false;
}

export interface AssetAnonymityMetrics {
  readonly asset: string;
  readonly symbol: string;
  readonly kNominal: number;
  readonly kEffective: number;
  readonly entropyNominalBits: number;
  readonly entropyEffectiveBits: number;
  readonly erosionPct: number;
  readonly heuristics: {
    readonly ragequitExits: number;
    readonly singleDepositBatches: number;
    readonly fifoShortWindowMatches: number;
    readonly exactAmountMatches: number;
    readonly compromisedUniqueDeposits: number;
  };
  readonly withdrawals: number;
  readonly inPoolTransfers: number;
}

export interface AnonymityMonitorReport {
  readonly targetedRpcCalls: 0;
  readonly totalDeposits: number;
  readonly totalWithdrawals: number;
  readonly totalInPoolTransfers: number;
  readonly totalRagequits: number;
  readonly overallKNominal: number;
  readonly overallKEffective: number;
  readonly overallEntropyNominalBits: number;
  readonly overallEntropyEffectiveBits: number;
  readonly overallErosionPct: number;
  readonly singleRelayerSharePct: number;
  readonly dominantRelayer: string | null;
  readonly byAsset: readonly AssetAnonymityMetrics[];
}

const KNOWN_BSC_SYMBOLS: Record<string, string> = {
  '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee': 'BNB',
  '0x6c17be9c864254ca4b2d36223f31ade94b4d64c2': 'ppUSDT',
  '0xc5f0f7b66764f6ec8c8dff7ba683102295e16409': 'FDUSD',
  '0x55d398326f99059ff775485246999027b3197955': 'USDT',
  '0xce24439f2d9c6a2289f741120fe202248b666666': 'U',
};

function symbolOf(asset: string): string {
  const key = asset.toLowerCase();
  return KNOWN_BSC_SYMBOLS[key] ?? `${asset.slice(0, 6)}…${asset.slice(-4)}`;
}

function log2Safe(k: number): number {
  if (k <= 1) return 0;
  return Number(Math.log2(k).toFixed(2));
}

function toBigIntKey(c: bigint | Hex): string {
  try {
    return BigInt(c).toString();
  } catch {
    return String(c).toLowerCase();
  }
}

/**
 * Computes Nominal (k_nom) vs Effective (k_eff) Anonymity Set metrics strictly locally
 * from mirrored public events with zero targeted RPC calls.
 */
export function computeEffectiveAnonymitySet(input: AnonymityMonitorInput): AnonymityMonitorReport {
  const singleWindow = BigInt(input.singleDepositWindowSec ?? 600);
  const fifoWindow = BigInt(input.fifoWindowSec ?? 600);
  const tolBps = BigInt(input.exactAmountToleranceBps ?? 50);
  const relayerCallers = new Set(
    (input.relayerTransferCallers ?? DEFAULT_RELAYER_TRANSFER_CALLERS).map((a) => a.toLowerCase()),
  );

  // Group events by asset address (lowercased).
  const assets = new Set<string>();
  for (const d of input.deposits) assets.add(d.asset.toLowerCase());
  for (const t of input.transacts) assets.add(t.asset.toLowerCase());
  for (const r of input.ragequits) assets.add(r.asset.toLowerCase());

  const byAsset: AssetAnonymityMetrics[] = [];
  let totalWithdrawals = 0;
  let totalInPoolTransfers = 0;
  let totalCompromised = 0;

  // Track single-relayer concentration across public withdrawals (excluding relayed in-pool transfers).
  const callerCounts = new Map<string, number>();
  let withdrawalsWithCaller = 0;
  for (const t of input.transacts) {
    if (isInPoolTransferEvent(t, relayerCallers)) {
      totalInPoolTransfers += 1;
    } else {
      totalWithdrawals += 1;
      if (t.caller) {
        const c = t.caller.toLowerCase();
        callerCounts.set(c, (callerCounts.get(c) ?? 0) + 1);
        withdrawalsWithCaller += 1;
      }
    }
  }

  let dominantRelayer: string | null = null;
  let maxCallerCount = 0;
  for (const [caller, count] of callerCounts) {
    if (count > maxCallerCount) {
      maxCallerCount = count;
      dominantRelayer = caller;
    }
  }
  const singleRelayerSharePct =
    withdrawalsWithCaller > 0 ? Number(((maxCallerCount / withdrawalsWithCaller) * 100).toFixed(1)) : 0;

  for (const asset of assets) {
    const deps = input.deposits
      .filter((d) => d.asset.toLowerCase() === asset)
      .slice()
      .sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : Number(a.blockNumber - b.blockNumber)));
    const txs = input.transacts.filter((t) => t.asset.toLowerCase() === asset);
    const transfers = txs.filter((t) => isInPoolTransferEvent(t, relayerCallers));
    const withdrawals = txs.filter((t) => !isInPoolTransferEvent(t, relayerCallers));
    const rqs = input.ragequits.filter((r) => r.asset.toLowerCase() === asset);

    const rqSet = new Set(rqs.map((r) => toBigIntKey(r.commitment)));
    const compromisedIndices = new Set<number>();

    let ragequitExits = 0;
    let singleDepositBatches = 0;
    let fifoShortWindowMatches = 0;
    let exactAmountMatches = 0;

    // Value frequency map for unique-denomination fingerprinting (Tutela).
    const valueFreq = new Map<bigint, number>();
    for (const d of deps) {
      valueFreq.set(d.value, (valueFreq.get(d.value) ?? 0) + 1);
    }

    for (let i = 0; i < deps.length; i++) {
      const d = deps[i]!;
      const cKey = toBigIntKey(d.commitment);

      // Heuristic 1: Public ragequit exit removes commitment from anonymity set.
      if (rqSet.has(cKey)) {
        ragequitExits += 1;
        compromisedIndices.add(i);
      }

      // Heuristic 2: Isolated single-deposit ASP approval batch (no neighbor deposit within singleWindow).
      const prevTs = i > 0 ? deps[i - 1]!.timestamp : undefined;
      const nextTs = i + 1 < deps.length ? deps[i + 1]!.timestamp : undefined;
      const nearPrev = prevTs !== undefined && d.timestamp - prevTs <= singleWindow;
      const nearNext = nextTs !== undefined && nextTs - d.timestamp <= singleWindow;
      if (!nearPrev && !nearNext) {
        singleDepositBatches += 1;
        compromisedIndices.add(i);
      }

      // Heuristic 3: FIFO short-window withdrawal (arXiv:2510.09433) within [t_dep, t_dep + fifoWindow].
      const hasFifo = withdrawals.some(
        (w) => w.timestamp >= d.timestamp && w.timestamp - d.timestamp <= fifoWindow,
      );
      if (hasFifo) {
        fifoShortWindowMatches += 1;
        compromisedIndices.add(i);
      }

      // Heuristic 4: Exact unique-amount round-trip pairing (Tutela / Quesnelle).
      if (d.value > 0n && (valueFreq.get(d.value) ?? 0) === 1) {
        const tol = (d.value * tolBps) / 10_000n;
        const matchedW = withdrawals.some(
          (w) =>
            w.timestamp >= d.timestamp &&
            w.withdrawnValue <= d.value &&
            d.value - w.withdrawnValue <= tol,
        );
        if (matchedW) {
          exactAmountMatches += 1;
          compromisedIndices.add(i);
        }
      }
    }

    const kNominal = deps.length;
    const kEffective = kNominal === 0 ? 0 : Math.max(1, kNominal - compromisedIndices.size);
    const erosionPct = kNominal === 0 ? 0 : Number((((kNominal - kEffective) / kNominal) * 100).toFixed(1));
    totalCompromised += compromisedIndices.size;

    byAsset.push({
      asset,
      symbol: symbolOf(asset),
      kNominal,
      kEffective,
      entropyNominalBits: log2Safe(kNominal),
      entropyEffectiveBits: log2Safe(kEffective),
      erosionPct,
      heuristics: {
        ragequitExits,
        singleDepositBatches,
        fifoShortWindowMatches,
        exactAmountMatches,
        compromisedUniqueDeposits: compromisedIndices.size,
      },
      withdrawals: withdrawals.length,
      inPoolTransfers: transfers.length,
    });
  }

  byAsset.sort((a, b) => b.kNominal - a.kNominal);

  const overallKNominal = input.deposits.length;
  const overallKEffective = overallKNominal === 0 ? 0 : Math.max(1, overallKNominal - totalCompromised);
  const overallErosionPct =
    overallKNominal === 0 ? 0 : Number((((overallKNominal - overallKEffective) / overallKNominal) * 100).toFixed(1));

  return {
    targetedRpcCalls: 0,
    totalDeposits: input.deposits.length,
    totalWithdrawals,
    totalInPoolTransfers,
    totalRagequits: input.ragequits.length,
    overallKNominal,
    overallKEffective,
    overallEntropyNominalBits: log2Safe(overallKNominal),
    overallEntropyEffectiveBits: log2Safe(overallKEffective),
    overallErosionPct,
    singleRelayerSharePct,
    dominantRelayer,
    byAsset,
  };
}

export interface SpendPrivacyAdvisory {
  readonly riskLevel: 'low' | 'medium' | 'high';
  readonly projectedKEffective: number;
  readonly targetKEffective: number;
  readonly reasons: readonly string[];
  readonly recommendation: string;
}

/**
 * Pre-spend effective anonymity advisory shown before withdrawal/swap.
 * Warns when full-amount exit, short hold duration, or non-standard amount would collapse k_eff -> 1.
 */
export function evaluateSpendPrivacyAdvisory(args: {
  readonly poolKEffective: number;
  readonly holdDurationSec: number;
  readonly withdrawFraction: number;
  readonly isStandardDenomination: boolean;
}): SpendPrivacyAdvisory {
  const reasons: string[] = [];
  let projected = Math.max(1, args.poolKEffective);

  if (args.withdrawFraction >= 0.95) {
    reasons.push('Full-balance exit (≥ 95%) enables exact-amount round-trip linking (Tutela / arXiv:2510.09433).');
    projected = 1;
  }
  if (args.holdDurationSec < 600) {
    reasons.push(`Hold duration (${args.holdDurationSec}s < 600s) falls inside the FIFO short-window heuristic.`);
    projected = Math.min(projected, Math.max(1, Math.floor(projected / 4)));
  }
  if (!args.isStandardDenomination) {
    reasons.push('Non-standard withdrawal amount reduces denomination bucket overlap.');
    projected = Math.min(projected, Math.max(1, Math.floor(projected / 2)));
  }

  const targetKEffective = Math.max(8, Math.min(args.poolKEffective, 16));
  const riskLevel: SpendPrivacyAdvisory['riskLevel'] =
    projected <= 2 ? 'high' : projected < 8 ? 'medium' : 'low';

  const recommendation =
    riskLevel === 'low'
      ? `Projected k_eff ≈ ${projected} (entropy ${log2Safe(projected)} bits). Keep recipient address fresh and route through Nym spend context.`
      : `Withdrawing now collapses effective anonymity to k_eff ≈ ${projected}. Wait for ≥ 2 additional deposits in the next ASP batch and switch to a partial standard-bucket withdrawal (e.g. 75%) to raise k_eff ≥ ${targetKEffective}.`;

  return {
    riskLevel,
    projectedKEffective: projected,
    targetKEffective,
    reasons,
    recommendation,
  };
}

export interface RawPublicEventSnapshot {
  readonly snapshotBlockNumber?: string | number | null;
  readonly generatedAt?: string | null;
  readonly deposits?: readonly {
    readonly outputCommitment?: string | null;
    readonly asset?: string | null;
    readonly depositedValue?: string | null;
    readonly blockTimestamp?: string | null;
    readonly blockNumber?: string | null;
  }[];
  readonly transacts?: readonly {
    readonly asset?: string | null;
    readonly withdrawnValue?: string | null;
    readonly blockTimestamp?: string | null;
    readonly blockNumber?: string | null;
    readonly caller?: string | null;
    readonly outputCommitments?: readonly string[] | null;
  }[];
  readonly ragequits?: readonly {
    readonly commitment?: string | null;
    readonly asset?: string | null;
    readonly withdrawnValue?: string | null;
    readonly blockTimestamp?: string | null;
    readonly blockNumber?: string | null;
  }[];
}

function parseSnapshotSec(raw: string | null | undefined): bigint {
  if (!raw) return 0n;
  if (/^\d+$/.test(raw)) return BigInt(raw);
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? BigInt(Math.floor(ms / 1000)) : 0n;
}

function parseSnapshotBigInt(raw: string | number | null | undefined): bigint {
  if (raw === null || raw === undefined || raw === '') return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

/**
 * Computes the complete Effective Anonymity Report directly from a bulk public ASP
 * `EventSnapshot` payload (`GET /:chainId/public/event-snapshot/payload`) with zero targeted RPC calls.
 */
export function computeAnonymityReportFromSnapshot(
  snapshot: RawPublicEventSnapshot,
  opts?: Pick<
    AnonymityMonitorInput,
    'singleDepositWindowSec' | 'fifoWindowSec' | 'exactAmountToleranceBps' | 'relayerTransferCallers'
  >,
): AnonymityMonitorReport & { snapshotBlock: bigint; generatedAt: string | null } {
  const deposits: MirrorDepositEvent[] = (snapshot.deposits ?? [])
    .filter((d) => Boolean(d.outputCommitment && d.asset))
    .map((d) => ({
      commitment: parseSnapshotBigInt(d.outputCommitment),
      asset: d.asset!,
      value: parseSnapshotBigInt(d.depositedValue),
      timestamp: parseSnapshotSec(d.blockTimestamp),
      blockNumber: parseSnapshotBigInt(d.blockNumber),
    }));

  const transacts: MirrorTransactEvent[] = (snapshot.transacts ?? [])
    .filter((t) => Boolean(t.asset))
    .map((t) => ({
      asset: t.asset!,
      withdrawnValue: parseSnapshotBigInt(t.withdrawnValue),
      timestamp: parseSnapshotSec(t.blockTimestamp),
      blockNumber: parseSnapshotBigInt(t.blockNumber),
      caller: t.caller ?? undefined,
      outputCommitmentsCount: Array.isArray(t.outputCommitments) ? t.outputCommitments.length : undefined,
    }));

  const ragequits: MirrorRagequitEvent[] = (snapshot.ragequits ?? [])
    .filter((r) => Boolean(r.commitment && r.asset))
    .map((r) => ({
      commitment: parseSnapshotBigInt(r.commitment),
      asset: r.asset!,
      value: parseSnapshotBigInt(r.withdrawnValue),
      timestamp: parseSnapshotSec(r.blockTimestamp),
      blockNumber: parseSnapshotBigInt(r.blockNumber),
    }));

  const report = computeEffectiveAnonymitySet({
    deposits,
    transacts,
    ragequits,
    ...opts,
  });

  return {
    ...report,
    snapshotBlock: parseSnapshotBigInt(snapshot.snapshotBlockNumber),
    generatedAt: snapshot.generatedAt ?? null,
  };
}
