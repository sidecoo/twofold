// SDK 1.2.0 / PrivacyPoolRelay `MAX_BATCH = 10` withdrawal batch planner.
//
// In Privacy Pools v2 (`PrivacyPoolRelay._MAX_BATCH = 10`, strictly below `PoolVault.rootHistorySize = 16`),
// a single `relayBatch()` call can atomically bundle up to 10 proofs sharing one pre-batch state root,
// asset, recipient, and feeRecipient. When a user holds many small notes exceeding a single circuit's
// max inputs (default 2 in browser Web Worker `transact_2x1`/`2x2`, up to 5 on full desktop circuits),
// this planner splits the spend into single-label-first proofs grouped into `<= MAX_BATCH` atomic waves.
import { NoteStatus, type Address, type Hash, type Note } from '@0xbow/privacy-pools-v2-sdk';
import { InsufficientBalanceError } from './errors.ts';
import { countDistinctLabels, formatShape } from './shape.ts';

/** Matches `PrivacyPoolRelay._MAX_BATCH` (strictly below `PoolVault.rootHistorySize = 16`). */
export const MAX_RELAY_BATCH = 10;
export const POOL_ROOT_HISTORY_SIZE = 16;

export interface BatchProofSlice {
  readonly sliceIndex: number;
  readonly inputCommitments: readonly Hash[];
  readonly labelCount: number;
  readonly grossInWei: bigint;
  readonly withdrawOutWei: bigint;
  readonly changeOutWei: bigint;
  readonly shape: string;
}

export interface RelayBatchWave {
  readonly waveIndex: number;
  readonly slices: readonly BatchProofSlice[];
  readonly totalWithdrawWei: bigint;
  readonly totalChangeWei: bigint;
  readonly estimatedFeeWei: bigint;
  readonly netRecipientWei: bigint;
  readonly usesRelayBatch: boolean;
}

export interface BatchWithdrawalPlan {
  readonly tokenId: Address;
  readonly targetAmountWei: bigint;
  readonly maxInputsPerProof: number;
  readonly maxBatchSize: number;
  readonly totalSelectedNotes: number;
  readonly distinctLabels: number;
  readonly totalProofs: number;
  readonly waves: readonly RelayBatchWave[];
  readonly estimatedSingleTxGasSavedPct: number;
  readonly sdk120Compatible: true;
  readonly warnings: readonly string[];
}

export interface PlanBatchWithdrawalOptions {
  readonly notes: readonly Note[];
  readonly tokenId: Address;
  readonly targetAmountWei: bigint;
  /** Max inputs per Groth16 circuit (browser prover supports 2; full desktop prover supports up to 5). */
  readonly maxInputsPerProof?: number;
  /** Relayer fee rate in bps (default 10 bps = 0.1%, matching 0xbow mainnet & Twofold testnet). */
  readonly relayerFeeBps?: number;
  /** Fixed gas fee component per proof slice in wei (default 21,000 wei). */
  readonly fixedFeeWei?: bigint;
}

/**
 * Plans a multi-note withdrawal compatible with `PrivacyPoolRelay.relayBatch()` (`MAX_BATCH = 10`)
 * and SDK 1.2.0 cheaper batched payouts.
 *
 * Strategy:
 * 1. Prefer notes sharing the fewest distinct ASP deposit labels (G8 anti-linkage).
 * 2. Pack selected notes into circuits of at most `maxInputsPerProof` inputs (default 2).
 * 3. Group proof slices into atomic `relayBatch` waves of at most `MAX_RELAY_BATCH = 10` proofs
 *    so every proof inside a wave stays safely inside `PoolVault.rootHistorySize = 16`.
 */
export function planBatchWithdrawal(opts: PlanBatchWithdrawalOptions): BatchWithdrawalPlan {
  const maxInputs = Math.max(1, Math.min(5, opts.maxInputsPerProof ?? 2));
  const feeBps = BigInt(opts.relayerFeeBps ?? 10);
  const fixedFee = opts.fixedFeeWei ?? 21_000n;

  if (opts.targetAmountWei <= 0n) {
    throw new InsufficientBalanceError('batch withdrawal targetAmountWei must be positive');
  }

  const tokenLower = opts.tokenId.toLowerCase();
  const active = opts.notes
    .filter((n) => n.status === NoteStatus.ACTIVE && String(n.tokenId).toLowerCase() === tokenLower && BigInt(n.value) > 0n);

  const totalAvailable = active.reduce((acc, n) => acc + BigInt(n.value), 0n);
  if (totalAvailable < opts.targetAmountWei) {
    throw new InsufficientBalanceError(
      `insufficient active balance for batch withdrawal: need ${opts.targetAmountWei}, have ${totalAvailable}`,
    );
  }

  // Group by label, largest group total first, then largest notes first inside each label.
  const byLabel = new Map<string, Note[]>();
  for (const n of active) {
    const key = String(n.label).toLowerCase();
    const arr = byLabel.get(key) ?? [];
    arr.push(n);
    byLabel.set(key, arr);
  }
  const orderedGroups = [...byLabel.values()]
    .map((group) => {
      const sorted = [...group].sort((a, b) => (BigInt(b.value) > BigInt(a.value) ? 1 : -1));
      const sum = sorted.reduce((acc, n) => acc + BigInt(n.value), 0n);
      return { notes: sorted, sum };
    })
    .sort((a, b) => (b.sum > a.sum ? 1 : -1));

  // If a single label covers targetAmountWei, pick the smallest-count covering label first.
  const singleLabelCover = orderedGroups
    .filter((g) => g.sum >= opts.targetAmountWei)
    .sort((a, b) => a.notes.length - b.notes.length)[0];

  const pool = singleLabelCover ? singleLabelCover.notes : orderedGroups.flatMap((g) => g.notes);

  const chosen: Note[] = [];
  let acc = 0n;
  for (const n of pool) {
    chosen.push(n);
    acc += BigInt(n.value);
    if (acc >= opts.targetAmountWei) break;
  }

  // Pack chosen notes into circuit slices of size `<= maxInputs`.
  const slices: BatchProofSlice[] = [];
  let remainingTarget = opts.targetAmountWei;
  for (let i = 0; i < chosen.length; i += maxInputs) {
    const chunk = chosen.slice(i, i + maxInputs);
    const grossInWei = chunk.reduce((s, n) => s + BigInt(n.value), 0n);
    const withdrawOutWei = remainingTarget >= grossInWei ? grossInWei : remainingTarget;
    const changeOutWei = grossInWei - withdrawOutWei;
    remainingTarget -= withdrawOutWei;
    slices.push({
      sliceIndex: slices.length,
      inputCommitments: chunk.map((n) => n.commitment as Hash),
      labelCount: countDistinctLabels(chunk),
      grossInWei,
      withdrawOutWei,
      changeOutWei,
      shape: formatShape(chunk.length, 1),
    });
  }

  // Group slices into atomic `relayBatch` waves of at most `MAX_RELAY_BATCH = 10`.
  const waves: RelayBatchWave[] = [];
  for (let i = 0; i < slices.length; i += MAX_RELAY_BATCH) {
    const waveSlices = slices.slice(i, i + MAX_RELAY_BATCH);
    const totalWithdrawWei = waveSlices.reduce((s, sl) => s + sl.withdrawOutWei, 0n);
    const totalChangeWei = waveSlices.reduce((s, sl) => s + sl.changeOutWei, 0n);
    const bpsFee = (totalWithdrawWei * feeBps) / 10_000n;
    // Batched payout shares one distribution transfer + one tx intrinsic cost across all slices in the wave.
    const estimatedFeeWei = bpsFee + fixedFee;
    const netRecipientWei = totalWithdrawWei > estimatedFeeWei ? totalWithdrawWei - estimatedFeeWei : 0n;
    waves.push({
      waveIndex: waves.length,
      slices: waveSlices,
      totalWithdrawWei,
      totalChangeWei,
      estimatedFeeWei,
      netRecipientWei,
      usesRelayBatch: waveSlices.length > 1,
    });
  }

  const warnings: string[] = [];
  const distinctLabels = countDistinctLabels(chosen);
  if (distinctLabels > 1) {
    warnings.push(
      `Spend merges ${distinctLabels} distinct deposit labels across ${chosen.length} notes; keep separate withdrawals if those deposits must not be linked.`,
    );
  }
  if (waves.length > 1) {
    warnings.push(
      `${slices.length} proofs exceed PrivacyPoolRelay.MAX_BATCH (${MAX_RELAY_BATCH}); split into ${waves.length} sequential relayBatch waves so each wave stays below PoolVault.rootHistorySize (${POOL_ROOT_HISTORY_SIZE}).`,
    );
  }

  // Rough payout/tx overhead savings from batching (>1 proof per wave saves ~18-24% overhead per extra proof).
  const multiProofCount = waves.reduce((n, w) => n + (w.slices.length > 1 ? w.slices.length - 1 : 0), 0);
  const estimatedSingleTxGasSavedPct =
    slices.length <= 1 ? 0 : Math.min(28, Math.round((multiProofCount / slices.length) * 24));

  return {
    tokenId: opts.tokenId,
    targetAmountWei: opts.targetAmountWei,
    maxInputsPerProof: maxInputs,
    maxBatchSize: MAX_RELAY_BATCH,
    totalSelectedNotes: chosen.length,
    distinctLabels,
    totalProofs: slices.length,
    waves,
    estimatedSingleTxGasSavedPct,
    sdk120Compatible: true,
    warnings,
  };
}
