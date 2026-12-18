// Epoch alignment. Every block range the mirror sends out starts on a multiple of `epochBlocks` and
// either ends one block before a multiple of it or is open-ended ("latest"). A request therefore says
// "which public epochs", never "where this client stopped syncing".

/** Largest multiple of `epoch` that is ≤ `block`. */
export function alignDown(block: bigint, epoch: bigint): bigint {
    return block - (block % epoch);
}

/** Last block of the epoch that contains `block`. */
export function epochEnd(block: bigint, epoch: bigint): bigint {
    return alignDown(block, epoch) + epoch - 1n;
}

export interface AlignedRange {
    fromBlock: bigint;
    /** `undefined` = open-ended ("latest"); otherwise `toBlock + 1` is a multiple of the epoch. */
    toBlock: bigint | undefined;
}

/**
 * Splits `[from, to]` into epoch-aligned request ranges of at most `chunkBlocks` blocks (a multiple
 * of `epoch`). A range whose aligned end lies beyond `head` is sent open-ended: public RPCs reject a
 * numeric `toBlock` above their head (publicnode: "block range extends beyond current head block"),
 * and a numeric head would leak the exact block this client synced to.
 */
export function alignedRanges(from: bigint, to: bigint, head: bigint, epoch: bigint, chunkBlocks: bigint): AlignedRange[] {
    if (epoch <= 0n) throw new RangeError("epoch must be > 0");
    if (chunkBlocks < epoch || chunkBlocks % epoch !== 0n) throw new RangeError("chunkBlocks must be a positive multiple of the epoch");
    const out: AlignedRange[] = [];
    if (to < from) return out;
    for (let start = alignDown(from, epoch); start <= to; start += chunkBlocks) {
        const end = start + chunkBlocks - 1n;
        // The chunk is trimmed to the epoch that contains `to`; anything past the head goes open-ended.
        const needed = epochEnd(to, epoch) < end ? epochEnd(to, epoch) : end;
        out.push({ fromBlock: start, toBlock: needed > head ? undefined : needed });
        if (needed > head) break;
    }
    return out;
}

export function isAlignedStart(block: bigint, epoch: bigint): boolean {
    return block % epoch === 0n;
}

export function isAlignedEnd(block: bigint, epoch: bigint): boolean {
    return (block + 1n) % epoch === 0n;
}
