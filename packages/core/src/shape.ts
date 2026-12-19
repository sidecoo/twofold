import { NoteStatus, type Address, type Hash, type Note } from '@0xbow/privacy-pools-v2-sdk';
import { InsufficientBalanceError } from './errors.ts';

export type SpendFlowKind =
  | 'transfer'
  | 'stealth'
  | 'payment-request'
  | 'withdraw'
  | 'cold-register-withdraw'
  | 'yield-withdraw'
  | 'swap';

export interface SpendShapeRecord {
  readonly at: string;
  readonly kind: SpendFlowKind;
  readonly inputs: number;
  readonly outputs: number;
  /** Circuit shape label, e.g. "1x1", "1x2", "2x1", "2x2". */
  readonly shape: string;
  /** Number of distinct deposit labels among the spent input notes. */
  readonly distinctLabels: number;
  readonly txHash?: Hash;
}

export interface ShapeHistogram {
  readonly totalSpends: number;
  /** Counts keyed by circuit shape ("1x1", "1x2", "2x1", "2x2", ...). */
  readonly byShape: Record<string, number>;
  /** Counts keyed by spend flow kind. */
  readonly byKind: Record<string, number>;
  /** Number of spends whose inputs all share a single label (G8 policy). */
  readonly singleLabelSpends: number;
  /** Fraction [0, 1] of spends with single-label inputs (1 when totalSpends === 0). */
  readonly singleLabelShare: number;
  readonly records: readonly SpendShapeRecord[];
}

export function formatShape(inputs: number, outputs: number): string {
  return `${inputs}x${outputs}`;
}

export class ShapeTracker {
  private readonly records: SpendShapeRecord[] = [];

  constructor(initial: readonly SpendShapeRecord[] = []) {
    this.records.push(...initial);
  }

  record(entry: Omit<SpendShapeRecord, 'at' | 'shape'> & { at?: string }): SpendShapeRecord {
    const rec: SpendShapeRecord = {
      at: entry.at ?? new Date().toISOString(),
      kind: entry.kind,
      inputs: entry.inputs,
      outputs: entry.outputs,
      shape: formatShape(entry.inputs, entry.outputs),
      distinctLabels: entry.distinctLabels,
      ...(entry.txHash ? { txHash: entry.txHash } : {}),
    };
    this.records.push(rec);
    return rec;
  }

  histogram(): ShapeHistogram {
    const byShape: Record<string, number> = {};
    const byKind: Record<string, number> = {};
    let singleLabelSpends = 0;
    for (const r of this.records) {
      byShape[r.shape] = (byShape[r.shape] ?? 0) + 1;
      byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
      if (r.distinctLabels <= 1) singleLabelSpends += 1;
    }
    const totalSpends = this.records.length;
    return {
      totalSpends,
      byShape,
      byKind,
      singleLabelSpends,
      singleLabelShare: totalSpends === 0 ? 1 : singleLabelSpends / totalSpends,
      records: this.records.slice(),
    };
  }
}

/**
 * G8 shape-policy note selection:
 *   1. Prefer a single ACTIVE note that covers `targetAmount` (smallest covering note first -> 1x1 or 1x2).
 *   2. Otherwise prefer the smallest set of ACTIVE notes sharing ONE label (single-label input policy).
 *   3. Only merge across labels if no single label holds enough active value.
 */
export function selectNotesForSpend(
  notes: readonly Note[],
  tokenId: Address,
  targetAmount: bigint,
): Note[] {
  const token = tokenId.toLowerCase();
  const active = notes
    .filter((n) => n.status === NoteStatus.ACTIVE && String(n.tokenId).toLowerCase() === token && BigInt(n.value) > 0n)
    .sort((a, b) => (BigInt(a.value) < BigInt(b.value) ? -1 : BigInt(a.value) > BigInt(b.value) ? 1 : 0));

  if (active.length === 0) {
    throw new InsufficientBalanceError(`no ACTIVE notes for token ${tokenId}`);
  }

  // 1. Exact or smallest single note >= targetAmount
  const single = active.find((n) => BigInt(n.value) >= targetAmount);
  if (single) return [single];

  // 2. Group by label and look for the smallest single-label combination covering targetAmount
  const byLabel = new Map<string, Note[]>();
  for (const n of active) {
    const key = String(n.label).toLowerCase();
    const list = byLabel.get(key) ?? [];
    list.push(n);
    byLabel.set(key, list);
  }

  let bestSameLabel: Note[] | undefined;
  for (const group of byLabel.values()) {
    const desc = group.slice().sort((a, b) => (BigInt(b.value) > BigInt(a.value) ? 1 : -1));
    const chosen: Note[] = [];
    let sum = 0n;
    for (const n of desc) {
      chosen.push(n);
      sum += BigInt(n.value);
      if (sum >= targetAmount) break;
    }
    if (sum >= targetAmount) {
      if (!bestSameLabel || chosen.length < bestSameLabel.length) {
        bestSameLabel = chosen;
      }
    }
  }
  if (bestSameLabel) return bestSameLabel;

  // 3. Cross-label fallback: fewest largest notes covering targetAmount
  const descAll = active.slice().sort((a, b) => (BigInt(b.value) > BigInt(a.value) ? 1 : -1));
  const chosen: Note[] = [];
  let sum = 0n;
  for (const n of descAll) {
    chosen.push(n);
    sum += BigInt(n.value);
    if (sum >= targetAmount) return chosen;
  }

  throw new InsufficientBalanceError(
    `insufficient ACTIVE balance for ${tokenId}: have ${sum.toString()}, need ${targetAmount.toString()}`,
  );
}

export function countDistinctLabels(notes: readonly Note[]): number {
  return new Set(notes.map((n) => String(n.label).toLowerCase())).size;
}
