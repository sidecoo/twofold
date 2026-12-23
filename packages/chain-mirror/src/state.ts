// State derived from the mirrored PoolVault and Keystore logs, rebuilt exactly as the contracts
// build it, with every step checked against what the chain itself committed to:
//
// PoolVault (PoolVault.sol deposit / transact / ragequit)
//   - each LeavesInserted starts at the current tree size and its `_root` equals the LeanIMT root
//     we compute after inserting its leaves;
//   - each LeavesInserted is explained by the Deposited / Transacted / Ragequit that follows it in
//     the same transaction: leaves = Poseidon(COMMITMENT_LEAF_TAG, c, t) for the new commitments,
//     then Poseidon(NULLIFIER_LEAF_TAG, n, t) for the spent nullifiers, t = block timestamp;
//   - commitments(c) = t of the block that inserted c, spentNullifiers(n) = t of the block that
//     spent n (both 0 when absent), exactly the mappings the contract writes.
// Keystore (Keystore.sol _setAuthPolicy / updateAuthPolicy / setViewingKey)
//   - LeafInserted / LeafUpdated indexes and roots as above, each preceded by its RootSuperseded;
//   - AuthPolicySet(a, nk, d) explains the LeafInserted before it: leaf = Poseidon(a, nk, d);
//   - AuthPolicyUpdated(a, d0, d1) explains the LeafUpdated before it (old and new leaf);
//   - ViewingKeySet(a, old, new) chains: `old` equals the key we hold for `a` (0 first time).
// Any mismatch throws MirrorVerificationFailed; nothing is half-applied (callers rebuild).
import type { EventSnapshot } from "@0xbow/privacy-pools-v2-sdk";
import type { Hex } from "viem";
import type { LeanIMT } from "@zk-kit/lean-imt";

import { KEYSTORE_EVENTS, POOL_EVENTS } from "./abi.js";
import { MirrorVerificationFailed } from "./errors.js";
import { rootOf, type Hasher } from "./hash.js";
import { decodeRawLog, type RawLog } from "./logs.js";
import { parseSnapshotTimestamp } from "./snapshot.js";

export const ZERO_BYTES32 = `0x${"0".repeat(64)}` as Hex;

export interface Stamp {
    timestamp: bigint;
    blockNumber: bigint;
    transactionHash: Hex;
}

export interface LeafBatch {
    blockNumber: bigint;
    transactionHash: Hex;
    startIndex: number;
    leaves: bigint[];
    root: bigint;
}

export interface DepositRecord extends Stamp {
    commitment: bigint;
    asset: Hex;
    value: bigint;
    caller: Hex;
}
export interface TransactRecord extends Stamp {
    outputCommitments: bigint[];
    nullifierHashes: bigint[];
    asset: Hex;
    withdrawnValue: bigint;
    caller: Hex;
}
export interface RagequitRecord extends Stamp {
    ragequitter: Hex;
    asset: Hex;
    value: bigint;
    commitment: bigint;
    nullifierHash: bigint;
    label: bigint;
}

/** The leaves a pool event inserted, paired with what they must hash from. */
interface LeafCheck {
    leaf: bigint;
    kind: "commitment" | "nullifier";
    value: bigint;
}

type PoolEvent =
    | { kind: "leaves"; log: RawLog; startIndex: number; leaves: bigint[]; root: bigint }
    | { kind: "deposit"; log: RawLog; commitment: bigint; asset: Hex; value: bigint; caller: Hex }
    | { kind: "transact"; log: RawLog; outputs: bigint[]; nullifiers: bigint[]; asset: Hex; withdrawn: bigint; caller: Hex }
    | { kind: "ragequit"; log: RawLog; ragequitter: Hex; asset: Hex; value: bigint; commitment: bigint; nullifier: bigint; label: bigint }
    | { kind: "note"; log: RawLog }
    | { kind: "unexpected"; log: RawLog; name: string };

function decodePool(log: RawLog): PoolEvent {
    const { eventName, args } = decodeRawLog(POOL_EVENTS, log);
    switch (eventName) {
        case "LeavesInserted":
            return {
                kind: "leaves",
                log,
                startIndex: Number(args._startIndex as bigint),
                leaves: (args._newLeaves as bigint[]).slice(),
                root: args._root as bigint,
            };
        case "Deposited":
            return {
                kind: "deposit",
                log,
                commitment: args.outputCommitment as bigint,
                asset: args.asset as Hex,
                value: args.depositedValue as bigint,
                caller: args.caller as Hex,
            };
        case "Transacted":
            return {
                kind: "transact",
                log,
                outputs: (args.outputCommitments as bigint[]).slice(),
                nullifiers: (args.nullifierHashes as bigint[]).slice(),
                asset: args.asset as Hex,
                withdrawn: args.withdrawnValue as bigint,
                caller: args.caller as Hex,
            };
        case "Ragequit":
            return {
                kind: "ragequit",
                log,
                ragequitter: args.ragequitter as Hex,
                asset: args.asset as Hex,
                value: args.value as bigint,
                commitment: args.commitment as bigint,
                nullifier: args.nullifierHash as bigint,
                label: args.label as bigint,
            };
        case "Note":
            return { kind: "note", log };
        default:
            return { kind: "unexpected", log, name: eventName };
    }
}

const txKey = (h: Hex) => h.toLowerCase();

/**
 * Pairs every pool event that inserts leaves with its LeavesInserted (FIFO per transaction) and
 * returns, per block, the (leaf, kind, value) triples whose hashes depend on the block timestamp.
 * Pure: used to pick and check a block's timestamp before anything is applied.
 */
export function planPoolTimestamps(logs: readonly RawLog[]): Map<bigint, LeafCheck[]> {
    const out = new Map<bigint, LeafCheck[]>();
    const open = new Map<string, bigint[][]>();
    for (const log of logs) {
        const ev = decodePool(log);
        const key = txKey(log.transactionHash);
        if (ev.kind === "leaves") {
            const q = open.get(key) ?? [];
            q.push(ev.leaves);
            open.set(key, q);
            continue;
        }
        let expected: { kind: LeafCheck["kind"]; value: bigint }[];
        if (ev.kind === "deposit") expected = [{ kind: "commitment", value: ev.commitment }];
        else if (ev.kind === "transact")
            expected = [
                ...ev.outputs.map((value) => ({ kind: "commitment" as const, value })),
                ...ev.nullifiers.map((value) => ({ kind: "nullifier" as const, value })),
            ];
        else if (ev.kind === "ragequit") expected = [{ kind: "nullifier", value: ev.nullifier }];
        else continue;
        const leaves = open.get(key)?.shift();
        if (!leaves || leaves.length !== expected.length) continue; // apply() reports the pairing error
        const checks = out.get(log.blockNumber) ?? [];
        expected.forEach((e, i) => checks.push({ leaf: leaves[i]!, kind: e.kind, value: e.value }));
        out.set(log.blockNumber, checks);
    }
    return out;
}

export function timestampExplains(hasher: Hasher, checks: readonly LeafCheck[], t: bigint): boolean {
    return checks.every((c) =>
        c.kind === "commitment" ? hasher.commitmentLeaf(c.value, t) === c.leaf : hasher.nullifierLeaf(c.value, t) === c.leaf,
    );
}

export class PoolState {
    readonly tree: LeanIMT<bigint>;
    /** Root after each LeavesInserted, oldest first (the contract keeps the last `rootHistorySize`). */
    readonly roots: bigint[] = [];
    readonly commitments = new Map<bigint, Stamp>();
    readonly nullifiers = new Map<bigint, Stamp>();
    readonly batches: LeafBatch[] = [];
    readonly deposits: DepositRecord[] = [];
    readonly transacts: TransactRecord[] = [];
    readonly ragequits: RagequitRecord[] = [];
    seededFromSnapshot = false;

    constructor(private readonly hasher: Hasher) {
        this.tree = hasher.tree();
    }

    get root(): bigint {
        return rootOf(this.tree);
    }

    /**
     * Seeds historical PoolVault state from a root-verified ASP EventSnapshot so chains with
     * tens of millions of blocks (e.g. BSC Mainnet) can start mirroring from `snapshotBlockNumber`
     * without requiring archive `eth_getLogs`. Callers MUST verify `this.root` against the chain.
     */
    seedFromSnapshot(snapshot: EventSnapshot): void {
        if (this.tree.size > 0 || this.batches.length > 0) {
            this.fail("cannot seed a non-empty PoolState from snapshot");
        }
        const drops = (snapshot.drops ?? {}) as Record<string, unknown>;
        for (const [category, flag] of Object.entries(drops)) {
            if (flag) this.fail(`snapshot declares dropped ${category}; incomplete snapshot rejected`);
        }

        const sortedLeaves = [...snapshot.leaves]
            .filter((r) => r.leafIndex !== null && r.leafIndex !== undefined && r.leaf !== null && r.leaf !== undefined)
            .sort((a, b) => Number(BigInt(a.leafIndex!) - BigInt(b.leafIndex!)));

        // Group consecutive leaves by (blockNumber, root) to preserve batch structure and verify tree roots.
        let i = 0;
        while (i < sortedLeaves.length) {
            const first = sortedLeaves[i]!;
            const startIndex = Number(BigInt(first.leafIndex!));
            if (startIndex !== this.tree.size) {
                this.fail(`snapshot leaf gap at index ${startIndex}, expected ${this.tree.size}`);
            }
            const batchBlock = first.blockNumber !== null && first.blockNumber !== undefined ? BigInt(first.blockNumber) : 0n;
            const batchRoot = first.root !== null && first.root !== undefined ? BigInt(first.root) : undefined;
            const group: bigint[] = [];
            while (i < sortedLeaves.length) {
                const cur = sortedLeaves[i]!;
                const curBlock = cur.blockNumber !== null && cur.blockNumber !== undefined ? BigInt(cur.blockNumber) : 0n;
                const curRoot = cur.root !== null && cur.root !== undefined ? BigInt(cur.root) : undefined;
                if (curBlock !== batchBlock || curRoot !== batchRoot) break;
                if (Number(BigInt(cur.leafIndex!)) !== startIndex + group.length) break;
                group.push(BigInt(cur.leaf!));
                i++;
            }
            this.tree.insertMany(group);
            if (batchRoot !== undefined && this.root !== batchRoot) {
                this.fail(`snapshot pool leaf batch at index ${startIndex} root mismatch`);
            }
            const r = this.root;
            this.roots.push(r);
            this.batches.push({
                blockNumber: batchBlock,
                transactionHash: ZERO_BYTES32,
                startIndex,
                leaves: group,
                root: r,
            });
        }

        // Cryptographic bijection proof: every deposit commitment, transact output/nullifier, and
        // ragequit nullifier MUST hash to a leaf in the on-chain verified state LeanIMT, and the
        // union of explained leaves MUST equal tree.size (neither fabrication nor omission possible).
        const leafSet = new Set<bigint>(this.tree.leaves);
        const accountedLeaves = new Set<bigint>();
        const claimLeaf = (leaf: bigint, label: string) => {
            if (!leafSet.has(leaf)) {
                this.fail(`snapshot ${label} does not hash to any leaf in the verified state tree`);
            }
            accountedLeaves.add(leaf);
        };

        for (const row of snapshot.deposits) {
            if (!row.outputCommitment || !row.blockNumber) {
                this.fail("snapshot deposit row is missing outputCommitment or blockNumber");
            }
            const c = BigInt(row.outputCommitment);
            const t = parseSnapshotTimestamp(row.blockTimestamp);
            if (t === undefined) this.fail(`snapshot deposit ${row.txHash ?? "unknown"} is missing valid blockTimestamp`);
            claimLeaf(this.hasher.commitmentLeaf(c, t), `deposit commitment (${row.txHash ?? "unknown"})`);
            const stamp: Stamp = {
                timestamp: t,
                blockNumber: BigInt(row.blockNumber),
                transactionHash: (row.txHash ?? ZERO_BYTES32) as Hex,
            };
            if (!this.commitments.has(c)) this.commitments.set(c, stamp);
            this.deposits.push({
                ...stamp,
                commitment: c,
                asset: (row.asset ?? "0x0000000000000000000000000000000000000000") as Hex,
                value: row.depositedValue ? BigInt(row.depositedValue) : 0n,
                caller: (row.depositAddress ?? "0x0000000000000000000000000000000000000000") as Hex,
            });
        }

        for (const row of snapshot.transacts) {
            if (!row.blockNumber) this.fail("snapshot transact row is missing blockNumber");
            const t = parseSnapshotTimestamp(row.blockTimestamp);
            if (t === undefined) this.fail(`snapshot transact ${row.txHash ?? "unknown"} is missing valid blockTimestamp`);
            const stamp: Stamp = {
                timestamp: t,
                blockNumber: BigInt(row.blockNumber),
                transactionHash: (row.txHash ?? ZERO_BYTES32) as Hex,
            };
            const outs = (row.outputCommitments ?? []).map((x) => BigInt(x));
            const nulls = (row.nullifierHashes ?? []).map((x) => BigInt(x));
            for (const c of outs) {
                if (c === 0n) continue;
                claimLeaf(this.hasher.commitmentLeaf(c, t), `transact output commitment (${row.txHash ?? "unknown"})`);
                if (!this.commitments.has(c)) this.commitments.set(c, stamp);
            }
            for (const n of nulls) {
                claimLeaf(this.hasher.nullifierLeaf(n, t), `transact nullifier (${row.txHash ?? "unknown"})`);
                if (!this.nullifiers.has(n)) this.nullifiers.set(n, stamp);
            }
            this.transacts.push({
                ...stamp,
                outputCommitments: outs,
                nullifierHashes: nulls,
                asset: (row.asset ?? "0x0000000000000000000000000000000000000000") as Hex,
                withdrawnValue: row.withdrawnValue ? BigInt(row.withdrawnValue) : 0n,
                caller: (row.caller ?? "0x0000000000000000000000000000000000000000") as Hex,
            });
        }

        for (const row of snapshot.ragequits) {
            if (!row.commitment || !row.nullifierHash || !row.blockNumber) {
                this.fail("snapshot ragequit row is missing commitment, nullifierHash, or blockNumber");
            }
            const t = parseSnapshotTimestamp(row.blockTimestamp);
            if (t === undefined) this.fail(`snapshot ragequit ${row.txHash ?? "unknown"} is missing valid blockTimestamp`);
            const stamp: Stamp = {
                timestamp: t,
                blockNumber: BigInt(row.blockNumber),
                transactionHash: (row.txHash ?? ZERO_BYTES32) as Hex,
            };
            const n = BigInt(row.nullifierHash);
            claimLeaf(this.hasher.nullifierLeaf(n, t), `ragequit nullifier (${row.txHash ?? "unknown"})`);
            if (!this.nullifiers.has(n)) this.nullifiers.set(n, stamp);
            this.ragequits.push({
                ...stamp,
                ragequitter: (row.ragequitter ?? "0x0000000000000000000000000000000000000000") as Hex,
                asset: (row.asset ?? "0x0000000000000000000000000000000000000000") as Hex,
                value: row.withdrawnValue ? BigInt(row.withdrawnValue) : 0n,
                commitment: BigInt(row.commitment),
                nullifierHash: n,
                label: row.label ? BigInt(row.label) : 0n,
            });
        }

        if (accountedLeaves.size !== this.tree.size) {
            this.fail(
                `snapshot leaf bijection failed: ${accountedLeaves.size} explained leaves vs ${this.tree.size} verified state-tree leaves (omitted deposit/transact/ragequit)`,
            );
        }
        this.seededFromSnapshot = true;
    }

    /**
     * Applies logs (sorted by block, then log index) of one or more whole blocks.
     * `timestampOf(block)` must be defined for every block that carries a deposit, transact or
     * ragequit; the leaf hashes check it.
     */
    apply(logs: readonly RawLog[], timestampOf: (block: bigint) => bigint | undefined): void {
        const open = new Map<string, LeafBatch[]>();
        let currentBlock: bigint | undefined;
        const closeBlock = () => {
            for (const [tx, q] of open) {
                if (q.length) this.fail(`tx ${tx} inserted ${q.reduce((n, b) => n + b.leaves.length, 0)} leaves no event explains`);
            }
            open.clear();
        };
        for (const log of logs) {
            if (currentBlock !== undefined && log.blockNumber !== currentBlock) closeBlock();
            currentBlock = log.blockNumber;
            const ev = decodePool(log);
            const key = txKey(log.transactionHash);
            switch (ev.kind) {
                case "leaves": {
                    if (ev.startIndex !== this.tree.size) this.fail(`LeavesInserted at index ${ev.startIndex}, tree has ${this.tree.size} leaves (tx ${key})`);
                    if (ev.leaves.length === 0) this.fail(`empty LeavesInserted (tx ${key})`);
                    this.tree.insertMany(ev.leaves);
                    if (this.root !== ev.root) this.fail(`LeavesInserted root mismatch at index ${ev.startIndex} (tx ${key})`);
                    const batch: LeafBatch = {
                        blockNumber: log.blockNumber,
                        transactionHash: log.transactionHash,
                        startIndex: ev.startIndex,
                        leaves: ev.leaves,
                        root: ev.root,
                    };
                    this.roots.push(ev.root);
                    this.batches.push(batch);
                    const q = open.get(key) ?? [];
                    q.push(batch);
                    open.set(key, q);
                    break;
                }
                case "deposit":
                case "transact":
                case "ragequit": {
                    const batch = open.get(key)?.shift();
                    if (!batch) this.fail(`${ev.kind} in tx ${key} without a preceding LeavesInserted`);
                    const t = timestampOf(log.blockNumber);
                    if (t === undefined) this.fail(`no timestamp for block ${log.blockNumber}`);
                    const stamp: Stamp = { timestamp: t!, blockNumber: log.blockNumber, transactionHash: log.transactionHash };
                    if (ev.kind === "deposit") {
                        this.expectLeaves(batch!, [this.hasher.commitmentLeaf(ev.commitment, t!)], key);
                        this.addCommitment(ev.commitment, stamp);
                        this.deposits.push({ ...stamp, commitment: ev.commitment, asset: ev.asset, value: ev.value, caller: ev.caller });
                    } else if (ev.kind === "transact") {
                        this.expectLeaves(
                            batch!,
                            [...ev.outputs.map((c) => this.hasher.commitmentLeaf(c, t!)), ...ev.nullifiers.map((n) => this.hasher.nullifierLeaf(n, t!))],
                            key,
                        );
                        for (const c of ev.outputs) this.addCommitment(c, stamp);
                        for (const n of ev.nullifiers) this.addNullifier(n, stamp);
                        this.transacts.push({
                            ...stamp,
                            outputCommitments: ev.outputs,
                            nullifierHashes: ev.nullifiers,
                            asset: ev.asset,
                            withdrawnValue: ev.withdrawn,
                            caller: ev.caller,
                        });
                    } else {
                        this.expectLeaves(batch!, [this.hasher.nullifierLeaf(ev.nullifier, t!)], key);
                        if (!this.commitments.has(ev.commitment)) this.fail(`ragequit of unknown commitment (tx ${key})`);
                        this.addNullifier(ev.nullifier, stamp);
                        this.ragequits.push({
                            ...stamp,
                            ragequitter: ev.ragequitter,
                            asset: ev.asset,
                            value: ev.value,
                            commitment: ev.commitment,
                            nullifierHash: ev.nullifier,
                            label: ev.label,
                        });
                    }
                    break;
                }
                case "note":
                    break;
                case "unexpected":
                    this.fail(`PoolVault emitted ${ev.name}, which the pool never emits (tx ${key})`);
            }
        }
        closeBlock();
    }

    private expectLeaves(batch: LeafBatch, expected: bigint[], tx: string): void {
        if (batch.leaves.length !== expected.length || batch.leaves.some((leaf, i) => leaf !== expected[i])) {
            this.fail(`leaves of tx ${tx} at index ${batch.startIndex} do not hash from its commitments/nullifiers and block timestamp`);
        }
    }

    private addCommitment(c: bigint, stamp: Stamp): void {
        if (c === 0n) this.fail("zero commitment");
        if (this.commitments.has(c)) this.fail(`commitment inserted twice (tx ${stamp.transactionHash})`);
        this.commitments.set(c, stamp);
    }

    private addNullifier(n: bigint, stamp: Stamp): void {
        if (this.nullifiers.has(n)) this.fail(`nullifier spent twice (tx ${stamp.transactionHash})`);
        this.nullifiers.set(n, stamp);
    }

    private fail(finding: string): never {
        throw new MirrorVerificationFailed("PoolVault mirror is inconsistent", [finding]);
    }
}

export interface KeystoreLeafEvent {
    blockNumber: bigint;
    transactionHash: Hex;
    type: "LeafInserted" | "LeafUpdated";
    index: number;
    leaf: bigint;
    root: bigint;
}

export class KeystoreState {
    readonly tree: LeanIMT<bigint>;
    readonly nullifyingKeys = new Map<string, bigint>();
    readonly authDigests = new Map<string, bigint>();
    readonly viewingKeys = new Map<string, Hex>();
    readonly leafEvents: KeystoreLeafEvent[] = [];
    /** `previousRoots[root]` as the contract stores it (validUntil; deleted when a root becomes current again). */
    readonly previousRoots = new Map<bigint, bigint>();
    private readonly leafSet = new Set<bigint>();
    seededFromSnapshot = false;

    constructor(private readonly hasher: Hasher) {
        this.tree = hasher.tree();
    }

    hasLeaf(leaf: bigint): boolean {
        return this.leafSet.has(leaf);
    }

    get root(): bigint {
        return rootOf(this.tree);
    }

    seedFromSnapshot(snapshot: EventSnapshot): void {
        if (this.tree.size > 0 || this.leafEvents.length > 0) {
            this.fail("cannot seed a non-empty KeystoreState from snapshot");
        }
        for (const row of snapshot.keystoreLeaves) {
            if (row.leafIndex === null || row.leafIndex === undefined || row.leaf === null || row.leaf === undefined) continue;
            const index = Number(BigInt(row.leafIndex));
            const leaf = BigInt(row.leaf);
            const blockNumber = row.blockNumber !== null && row.blockNumber !== undefined ? BigInt(row.blockNumber) : 0n;
            const isInsert = index === this.tree.size;
            if (isInsert) {
                this.tree.insert(leaf);
                this.leafSet.add(leaf);
            } else if (index < this.tree.size) {
                const prev = this.tree.leaves[index]!;
                this.tree.update(index, leaf);
                this.leafSet.delete(prev);
                this.leafSet.add(leaf);
            } else {
                this.fail(`snapshot keystore leaf index ${index} out of order (tree size ${this.tree.size})`);
            }
            if (row.root !== null && row.root !== undefined && this.root !== BigInt(row.root)) {
                this.fail(`snapshot keystore leaf ${index} root mismatch`);
            }
            this.leafEvents.push({
                blockNumber,
                transactionHash: ZERO_BYTES32,
                type: isInsert ? "LeafInserted" : "LeafUpdated",
                index,
                leaf,
                root: this.root,
            });
        }
        this.seededFromSnapshot = true;
    }

    apply(logs: readonly RawLog[]): void {
        const inserts = new Map<string, { index: number; leaf: bigint }[]>();
        const updates = new Map<string, { index: number; oldLeaf: bigint; newLeaf: bigint }[]>();
        const superseded = new Map<string, bigint[]>();
        let currentBlock: bigint | undefined;
        const closeBlock = () => {
            for (const [tx, q] of inserts) if (q.length) this.fail(`tx ${tx}: LeafInserted without AuthPolicySet`);
            for (const [tx, q] of updates) if (q.length) this.fail(`tx ${tx}: LeafUpdated without AuthPolicyUpdated`);
            for (const [tx, q] of superseded) if (q.length) this.fail(`tx ${tx}: RootSuperseded without a tree change`);
            inserts.clear();
            updates.clear();
            superseded.clear();
        };
        for (const log of logs) {
            if (currentBlock !== undefined && log.blockNumber !== currentBlock) closeBlock();
            currentBlock = log.blockNumber;
            const key = txKey(log.transactionHash);
            const { eventName, args } = decodeRawLog(KEYSTORE_EVENTS, log);
            switch (eventName) {
                case "RootSuperseded": {
                    const oldRoot = args._oldRoot as bigint;
                    const newRoot = args._newRoot as bigint;
                    if (oldRoot !== this.root) this.fail(`RootSuperseded old root is not the current root (tx ${key})`);
                    if (oldRoot !== 0n) this.previousRoots.set(oldRoot, args._oldRootValidUntil as bigint);
                    this.previousRoots.delete(newRoot);
                    const q = superseded.get(key) ?? [];
                    q.push(newRoot);
                    superseded.set(key, q);
                    break;
                }
                case "LeafInserted":
                case "LeafUpdated": {
                    const index = Number(args._leafIndex as bigint);
                    const leaf = args._newLeaf as bigint;
                    const root = args._root as bigint;
                    if (eventName === "LeafInserted") {
                        if (index !== this.tree.size) this.fail(`LeafInserted at index ${index}, tree has ${this.tree.size} leaves (tx ${key})`);
                        this.tree.insert(leaf);
                        this.leafSet.add(leaf);
                        const q = inserts.get(key) ?? [];
                        q.push({ index, leaf });
                        inserts.set(key, q);
                    } else {
                        if (index >= this.tree.size) this.fail(`LeafUpdated index ${index} out of range (tx ${key})`);
                        const oldLeaf = this.tree.leaves[index]!;
                        this.tree.update(index, leaf);
                        this.leafSet.delete(oldLeaf);
                        this.leafSet.add(leaf);
                        const q = updates.get(key) ?? [];
                        q.push({ index, oldLeaf, newLeaf: leaf });
                        updates.set(key, q);
                    }
                    if (this.root !== root) this.fail(`${eventName} root mismatch at index ${index} (tx ${key})`);
                    const expectedRoot = superseded.get(key)?.shift();
                    if (expectedRoot === undefined || expectedRoot !== root) this.fail(`${eventName} without matching RootSuperseded (tx ${key})`);
                    this.leafEvents.push({ blockNumber: log.blockNumber, transactionHash: log.transactionHash, type: eventName, index, leaf, root });
                    break;
                }
                case "AuthPolicySet": {
                    const account = (args._account as string).toLowerCase();
                    const nk = args._nullifyingKeyHash as bigint;
                    const digest = args._authDigest as bigint;
                    const ins = inserts.get(key)?.shift();
                    if (!ins) this.fail(`AuthPolicySet without LeafInserted (tx ${key})`);
                    if (ins!.leaf !== this.hasher.authLeaf(account, nk, digest)) this.fail(`AuthPolicySet does not hash to its leaf (tx ${key})`);
                    if (nk === 0n) this.fail(`AuthPolicySet with zero nullifying key hash (tx ${key})`);
                    if (this.nullifyingKeys.has(account)) this.fail(`AuthPolicySet twice for one account (tx ${key})`);
                    this.nullifyingKeys.set(account, nk);
                    this.authDigests.set(account, digest);
                    break;
                }
                case "AuthPolicyUpdated": {
                    const account = (args._account as string).toLowerCase();
                    const nk = this.nullifyingKeys.get(account);
                    const upd = updates.get(key)?.shift();
                    if (nk === undefined) this.fail(`AuthPolicyUpdated for an account without a policy (tx ${key})`);
                    if (!upd) this.fail(`AuthPolicyUpdated without LeafUpdated (tx ${key})`);
                    if (upd!.oldLeaf !== this.hasher.authLeaf(account, nk!, args._oldAuthDigest as bigint)) this.fail(`AuthPolicyUpdated old leaf mismatch (tx ${key})`);
                    if (upd!.newLeaf !== this.hasher.authLeaf(account, nk!, args._authDigest as bigint)) this.fail(`AuthPolicyUpdated new leaf mismatch (tx ${key})`);
                    this.authDigests.set(account, args._authDigest as bigint);
                    break;
                }
                case "ViewingKeySet": {
                    const account = (args._account as string).toLowerCase();
                    const previous = this.viewingKeys.get(account) ?? ZERO_BYTES32;
                    if ((args._oldViewingKey as Hex).toLowerCase() !== previous) this.fail(`ViewingKeySet chain broken for an account (tx ${key})`);
                    this.viewingKeys.set(account, (args._newViewingKey as Hex).toLowerCase() as Hex);
                    break;
                }
                default:
                    this.fail(`unexpected Keystore event ${eventName} (tx ${key})`);
            }
        }
        closeBlock();
    }

    private fail(finding: string): never {
        throw new MirrorVerificationFailed("Keystore mirror is inconsistent", [finding]);
    }
}
