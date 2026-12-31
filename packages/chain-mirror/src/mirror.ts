// The chain mirror: bulk, epoch-aligned copies of the PoolVault and Keystore event logs, verified
// against the on-chain roots, from which the SDK's per-note and per-account reads are answered on
// the device. See INTERFACES.md §L2 and docs/verify/L2-MIRROR.md.
import {
    decodeNoteData,
    type Address,
    type DecodedEventLog,
    type EventSnapshot,
    type GetLogsParams,
    type Hash,
    type IASPDataProvider,
    type IRPCInteractor,
    type NoteEvent,
} from "@0xbow/privacy-pools-v2-sdk";
import { numberToHex, toEventSelector, type AbiEvent, type Hex } from "viem";

import { KEYSTORE_EVENTS, KEYSTORE_ROOT_ABI, KEYSTORE_TOPICS, POOL_EVENTS, POOL_ROOT_ABI, POOL_TOPICS } from "./abi.js";
import { alignDown, alignedRanges, type AlignedRange } from "./epoch.js";
import { ChainMirrorError, MirrorConfigError, MirrorNotSynced, MirrorVerificationFailed } from "./errors.js";
import { createHasher, type Hasher } from "./hash.js";
import { MirrorRPCInteractor } from "./interactor.js";
import { answerLogs, encodeRawLog, sameRawLog, sliceByBlock, type RawLog } from "./logs.js";
import { buildSnapshot, checkSnapshot, snapshotTimestamps } from "./snapshot.js";
import { KeystoreState, planPoolTimestamps, PoolState, timestampExplains, ZERO_BYTES32 } from "./state.js";
import type { MirrorStore, StoredLog, StoredMirror } from "./store.js";

export interface MirrorDeployment {
    poolVault: Address;
    entrypoint: Address;
    keystore: Address;
    aspRegistry: Address;
    relay: Address;
}

/** Block headers for commitment-leaf timestamps (`Poseidon(TAG, c, t)`). */
export interface BlockTimestampSource {
    getBlockTimestamp(blockNumber: bigint): Promise<bigint>;
}

/** A `BlockTimestampSource` over a viem public client (`eth_getBlockByNumber`). */
export function viemBlockSource(client: { getBlock(args: { blockNumber: bigint }): Promise<{ timestamp: bigint }> }): BlockTimestampSource {
    return { getBlockTimestamp: async (blockNumber) => (await client.getBlock({ blockNumber })).timestamp };
}

export interface MirrorOptions {
    chainId: number;
    deployment: MirrorDeployment;
    deploymentBlock: bigint;
    /** public epoch size; every block range sent out is aligned to it */
    epochBlocks: bigint;
    /** bulk-only source: logs by contract and epoch, global getters, block number, receipts */
    upstream: IRPCInteractor;
    /** optional ASP: its event snapshot supplies block timestamps and is checked against the chain */
    asp?: IASPDataProvider;
    store: MirrorStore;
    /**
     * Block timestamps for pool events not covered by the ASP snapshot. `IRPCInteractor` has no
     * block read, so this is needed whenever the pool has events after the snapshot block
     * (extension of the INTERFACES.md options; see docs/verify/L2-MIRROR.md).
     */
    blocks?: BlockTimestampSource;
    /** largest `eth_getLogs` range the upstream accepts (default 10,000 blocks; publicnode) */
    maxLogRange?: bigint;
    /** user-derived reads (policy class "user") that may still go upstream, by selector */
    allowUpstreamSelectors?: readonly Hex[];
    /** sync on demand when a read needs newer data (default true); false = throw MirrorNotSynced */
    autoSync?: boolean;
    /** how many times an absence proof retries while the chain keeps moving (default 5) */
    absenceProofAttempts?: number;
    /**
     * When true, seeds historical state trees up to the ASP EventSnapshot's `snapshotBlockNumber`
     * (verified immediately against on-chain `PoolVault` & `Keystore` roots) and syncs only
     * subsequent epoch-aligned blocks from RPC. Required on mainnet deployments with >10M blocks
     * where public RPCs disallow archive `eth_getLogs`. Default false (full genesis-to-head sync).
     */
    seedFromSnapshot?: boolean;
    /** Optional pre-fetched public ASP EventSnapshot (still root-verified against on-chain PoolVault & Keystore via upstream). */
    preloadedSnapshot?: EventSnapshot;
    /** operational log lines (counts and block ranges only, never note values or addresses) */
    logger?: (line: string) => void;
}

export interface ChainMirror {
    sync(opts?: { toBlock?: bigint }): Promise<{ syncedTo: bigint }>;
    /** pass to PoolSessionBuilder.withRpcInteractor() */
    rpcInteractor(): IRPCInteractor;
    /** recompute state and keystore roots from mirrored leaves and compare with the on-chain root getters; throws on mismatch */
    verify(): Promise<void>;
}

export interface LocalKeystoreRegistration {
    readonly address: Address;
    readonly registered: boolean;
    readonly hasAuthPolicy: boolean;
    readonly hasViewingKey: boolean;
    readonly viewingKey: Hex;
    readonly syncedTo: bigint;
    readonly targetedRpcCalls: 0;
}

const UPSTREAM_ATTEMPTS = 3;

export class Mirror implements ChainMirror {
    readonly options: Required<Pick<MirrorOptions, "autoSync" | "absenceProofAttempts" | "maxLogRange">> & MirrorOptions;
    readonly pool: Address;
    readonly keystore: Address;
    private readonly chunkBlocks: bigint;
    private readonly key: string;
    private hasher!: Hasher;
    private poolState!: PoolState;
    private keystoreState!: KeystoreState;
    private poolLogs: RawLog[] = [];
    private keystoreLogs: RawLog[] = [];
    private readonly timestamps = new Map<bigint, bigint>();
    private readonly localAuthHints = new Map<string, { nullifyingKeyHash: bigint; authDigest: bigint }>();
    private synced: bigint;
    private loaded?: Promise<void>;
    private queue: Promise<unknown> = Promise.resolve();
    private snapshot?: EventSnapshot;
    private seededSnapshot?: EventSnapshot;
    private seededBlock?: bigint;
    private seededPoolLeaves: bigint[] = [];
    private seededPoolRoot = 0n;
    private seededKeystoreLeaves: bigint[] = [];
    private seededKeystoreRoot = 0n;
    private snapshotTs = new Map<bigint, bigint>();
    private snapshotAttempted = false;
    private snapshotChecked = false;
    private aspTrusted = true;
    /** Disagreements between the ASP and the chain (sticky: verify() throws while any exist). */
    readonly findings: string[] = [];
    private interactor?: MirrorRPCInteractor;

    private constructor(options: MirrorOptions) {
        if (options.epochBlocks <= 0n) throw new MirrorConfigError("epochBlocks must be > 0");
        const maxLogRange = options.maxLogRange ?? 10_000n;
        if (options.epochBlocks > maxLogRange) throw new MirrorConfigError("epochBlocks must not exceed maxLogRange");
        this.options = { autoSync: true, absenceProofAttempts: 5, maxLogRange, ...options };
        this.pool = options.deployment.poolVault.toLowerCase() as Address;
        this.keystore = options.deployment.keystore.toLowerCase() as Address;
        this.chunkBlocks = (maxLogRange / options.epochBlocks) * options.epochBlocks;
        this.synced = options.deploymentBlock - 1n;
        this.key = JSON.stringify({
            chainId: options.chainId,
            pool: this.pool,
            keystore: this.keystore,
            deploymentBlock: options.deploymentBlock.toString(),
            epochBlocks: options.epochBlocks.toString(),
        });
    }

    static async create(options: MirrorOptions): Promise<Mirror> {
        const mirror = new Mirror(options);
        mirror.hasher = await createHasher();
        mirror.poolState = new PoolState(mirror.hasher);
        mirror.keystoreState = new KeystoreState(mirror.hasher);
        return mirror;
    }

    get syncedTo(): bigint {
        return this.synced;
    }

    get epochBlocks(): bigint {
        return this.options.epochBlocks;
    }

    /** Current mirrored roots (state tree, keystore tree). */
    roots(): { pool: bigint; keystore: bigint } {
        return { pool: this.poolState.root, keystore: this.keystoreState.root };
    }

    /** Zero-extra-RPC view of mirrored pool events for local anonymity-set analytics. */
    getMirroredPoolEvents(): {
        deposits: readonly import("./state.js").DepositRecord[];
        transacts: readonly import("./state.js").TransactRecord[];
        ragequits: readonly import("./state.js").RagequitRecord[];
        syncedTo: bigint;
    } {
        return {
            deposits: this.poolState.deposits,
            transacts: this.poolState.transacts,
            ragequits: this.poolState.ragequits,
            syncedTo: this.synced,
        };
    }

    /**
     * Strictly synchronous 0-RPC inspection of whether an account is registered in the
     * already-synced local Keystore mirror (never emits `Keystore.nullifyingKeys` or
     * `Keystore.viewingKeys` RPC calls).
     */
    inspectLocalKeystoreRegistration(account: string): LocalKeystoreRegistration {
        const addr = account.toLowerCase();
        const directNk = this.keystoreState.nullifyingKeys.get(addr);
        let hasAuthPolicy = directNk !== undefined && directNk !== 0n;
        if (!hasAuthPolicy) {
            const hint = this.localAuthHints.get(addr);
            if (hint) {
                const expectedLeaf = this.hasher.authLeaf(addr, hint.nullifyingKeyHash, hint.authDigest);
                if (this.keystoreState.hasLeaf(expectedLeaf)) {
                    hasAuthPolicy = true;
                }
            }
        }
        const vk = this.keystoreState.viewingKeys.get(addr) ?? ZERO_BYTES32;
        const hasViewingKey = vk.toLowerCase() !== ZERO_BYTES32;
        return {
            address: addr as Address,
            registered: hasAuthPolicy || hasViewingKey,
            hasAuthPolicy,
            hasViewingKey,
            viewingKey: vk,
            syncedTo: this.synced,
            targetedRpcCalls: 0,
        };
    }

    /**
     * Lists every account currently present in the local mirrored Keystore state (0 RPC calls).
     */
    listMirroredKeystoreAccounts(): ReadonlyArray<{
        readonly address: Address;
        readonly hasAuthPolicy: boolean;
        readonly hasViewingKey: boolean;
        readonly viewingKey: Hex;
    }> {
        const seen = new Set<string>([
            ...this.keystoreState.nullifyingKeys.keys(),
            ...this.keystoreState.viewingKeys.keys(),
            ...this.localAuthHints.keys(),
        ]);
        const out: Array<{
            readonly address: Address;
            readonly hasAuthPolicy: boolean;
            readonly hasViewingKey: boolean;
            readonly viewingKey: Hex;
        }> = [];
        for (const addr of seen) {
            const info = this.inspectLocalKeystoreRegistration(addr);
            if (info.registered) {
                out.push({
                    address: info.address,
                    hasAuthPolicy: info.hasAuthPolicy,
                    hasViewingKey: info.hasViewingKey,
                    viewingKey: info.viewingKey,
                });
            }
        }
        return out;
    }

    rpcInteractor(): IRPCInteractor {
        this.interactor ??= new MirrorRPCInteractor(this);
        return this.interactor;
    }

    // ------------------------------------------------------------------------------------------
    // sync

    sync(opts?: { toBlock?: bigint }): Promise<{ syncedTo: bigint }> {
        return this.exclusive(async () => {
            await this.ensureLoaded();
            await this.syncInner(opts?.toBlock);
            return { syncedTo: this.synced };
        });
    }

    private exclusive<T>(work: () => Promise<T>): Promise<T> {
        const run = this.queue.then(work, work);
        this.queue = run.catch(() => undefined);
        return run;
    }

    private log(line: string): void {
        this.options.logger?.(line);
    }

    private async head(): Promise<bigint> {
        return this.upstreamCall("eth_blockNumber", async () => BigInt(await this.options.upstream.getBlockNumber()));
    }

    private async upstreamCall<T>(what: string, work: () => Promise<T>): Promise<T> {
        let last: unknown;
        for (let attempt = 1; attempt <= UPSTREAM_ATTEMPTS; attempt++) {
            try {
                return await work();
            } catch (error) {
                last = error;
                if (attempt < UPSTREAM_ATTEMPTS) await new Promise((r) => setTimeout(r, 300 * attempt));
            }
        }
        throw new MirrorNotSynced(`upstream ${what} failed: ${last instanceof Error ? last.message : String(last)}`, { cause: last });
    }

    private async syncInner(target?: bigint): Promise<void> {
        const head = await this.head();
        const to = target === undefined || target > head ? head : target;
        if (to <= this.synced) return;
        await this.loadSnapshotOnce();
        if (to <= this.synced) return;
        const from = this.synced + 1n;
        const ranges = alignedRanges(from, to, head, this.options.epochBlocks, this.chunkBlocks);
        let poolCount = 0;
        let keystoreCount = 0;
        for (const range of ranges) {
            const [poolLogs, keystoreLogs] = await Promise.all([
                this.fetchRaw(this.pool, POOL_EVENTS, range, head),
                this.fetchRaw(this.keystore, KEYSTORE_EVENTS, range, head),
            ]);
            const end = range.toBlock === undefined || range.toBlock > to ? to : range.toBlock;
            this.checkOverlap(range.fromBlock, poolLogs, keystoreLogs);
            const keep = (l: RawLog) => l.blockNumber > this.synced && l.blockNumber <= end && l.blockNumber >= this.options.deploymentBlock;
            const newPool = poolLogs.filter(keep);
            const newKeystore = keystoreLogs.filter(keep);
            await this.applyNew(newPool, newKeystore);
            poolCount += newPool.length;
            keystoreCount += newKeystore.length;
            this.synced = end;
        }
        this.log(`synced ${from}..${to}: ${ranges.length} range(s), ${poolCount} pool log(s), ${keystoreCount} keystore log(s)`);
        await this.persist();
        await this.checkSnapshotIfReady();
    }

    /** Re-fetched logs of already mirrored blocks must equal the stored ones (else: reorg or a lying upstream). */
    private checkOverlap(rangeStart: bigint, poolLogs: RawLog[], keystoreLogs: RawLog[]): void {
        const minBlock = this.seededBlock !== undefined ? this.seededBlock + 1n : this.options.deploymentBlock;
        const effectiveStart = rangeStart < minBlock ? minBlock : rangeStart;
        if (effectiveStart > this.synced) return;
        const same = (fetched: RawLog[], stored: RawLog[]) => {
            const a = fetched.filter((l) => l.blockNumber <= this.synced && l.blockNumber >= effectiveStart);
            const b = sliceByBlock(stored, effectiveStart, this.synced);
            return a.length === b.length && a.every((l, i) => sameRawLog(l, b[i]!));
        };
        if (same(poolLogs, this.poolLogs) && same(keystoreLogs, this.keystoreLogs)) return;
        // Roll back to the start of this range and rebuild; the fetched logs are then applied as new.
        this.log(`mirrored logs changed at or after block ${effectiveStart} (reorg?); rebuilding from ${effectiveStart - 1n}`);
        const cut = (logs: RawLog[]) => logs.filter((l) => l.blockNumber < effectiveStart);
        for (const block of [...this.timestamps.keys()]) if (block >= effectiveStart) this.timestamps.delete(block);
        this.rebuild(cut(this.poolLogs), cut(this.keystoreLogs));
        this.synced = effectiveStart - 1n < minBlock - 1n ? minBlock - 1n : effectiveStart - 1n;
    }

    /** Fetches every mirrored event of `address` in an aligned range, as raw logs. */
    private async fetchRaw(address: Address, events: readonly AbiEvent[], range: AlignedRange, head: bigint): Promise<RawLog[]> {
        const decoded = await this.fetchAligned(address, events, range, head);
        try {
            return decoded.map((log) => encodeRawLog(events, log));
        } catch (error) {
            throw new MirrorVerificationFailed("upstream returned a log the mirror cannot re-encode", [error instanceof Error ? error.message : String(error)]);
        }
    }

    /**
     * `upstream.getLogs` over one aligned range. A provider size cap splits the range at epoch
     * boundaries (never below one epoch); other failures retry, then raise MirrorNotSynced.
     */
    async fetchAligned(address: Address, events: readonly AbiEvent[], range: AlignedRange, head: bigint): Promise<DecodedEventLog[]> {
        const E = this.options.epochBlocks;
        try {
            return await this.upstreamOnce(address, events, range);
        } catch (error) {
            if (!isProviderLimit(error)) {
                return this.upstreamCall("eth_getLogs", () => this.upstreamOnce(address, events, range));
            }
            const end = range.toBlock ?? head;
            if (end - range.fromBlock + 1n <= E) throw new MirrorNotSynced(`upstream refuses even one epoch of logs at ${range.fromBlock}`, { cause: error });
            const epochs = (end - range.fromBlock + 1n + E - 1n) / E;
            const mid = range.fromBlock + (epochs / 2n) * E;
            const left = await this.fetchAligned(address, events, { fromBlock: range.fromBlock, toBlock: mid - 1n }, head);
            const right = await this.fetchAligned(address, events, { fromBlock: mid, toBlock: range.toBlock }, head);
            return [...left, ...right];
        }
    }

    private upstreamOnce(address: Address, events: readonly AbiEvent[], range: AlignedRange): Promise<DecodedEventLog[]> {
        return this.options.upstream.getLogs({
            address,
            events: events as unknown as GetLogsParams["events"],
            fromBlock: range.fromBlock,
            ...(range.toBlock === undefined ? {} : { toBlock: range.toBlock }),
        });
    }

    /** Resolves the timestamps new pool logs need, then applies both contracts' logs atomically. */
    private async applyNew(newPool: RawLog[], newKeystore: RawLog[]): Promise<void> {
        if (newPool.length) await this.resolveTimestamps(newPool);
        try {
            this.poolState.apply(newPool, (b) => this.timestamps.get(b));
            this.keystoreState.apply(newKeystore);
        } catch (error) {
            this.rebuild(this.poolLogs, this.keystoreLogs);
            throw error;
        }
        this.poolLogs.push(...newPool);
        this.keystoreLogs.push(...newKeystore);
    }

    private async resolveTimestamps(logs: RawLog[]): Promise<void> {
        const plan = planPoolTimestamps(logs);
        const pending = [...plan.entries()].filter(([block]) => !this.timestamps.has(block));
        const resolveOne = async ([block, checks]: (typeof pending)[number]) => {
            const fromAsp = this.aspTrusted ? this.snapshotTs.get(block) : undefined;
            if (fromAsp !== undefined && timestampExplains(this.hasher, checks, fromAsp)) {
                this.timestamps.set(block, fromAsp);
                return;
            }
            if (fromAsp !== undefined) this.recordFinding(`ASP snapshot timestamp for block ${block} does not match the leaves the chain inserted`);
            if (!this.options.blocks) {
                throw new MirrorNotSynced(`block ${block} needs a timestamp and no BlockTimestampSource is configured`);
            }
            const t = await this.upstreamCall("eth_getBlockByNumber", () => this.options.blocks!.getBlockTimestamp(block));
            if (!timestampExplains(this.hasher, checks, t)) {
                throw new MirrorVerificationFailed("leaves do not hash from the block timestamp", [`block ${block}`]);
            }
            this.timestamps.set(block, t);
        };
        for (let i = 0; i < pending.length; i += 4) await Promise.all(pending.slice(i, i + 4).map(resolveOne));
    }

    /** Resets the derived state and re-applies `poolLogs` / `keystoreLogs` (throws if they do not verify). */
    private rebuild(poolLogs: RawLog[], keystoreLogs: RawLog[]): void {
        const pool = new PoolState(this.hasher);
        const keystore = new KeystoreState(this.hasher);
        if (this.seededSnapshot) {
            pool.seedFromSnapshot(this.seededSnapshot);
            keystore.seedFromSnapshot(this.seededSnapshot);
        }
        pool.apply(poolLogs, (b) => this.timestamps.get(b));
        keystore.apply(keystoreLogs);
        this.poolState = pool;
        this.keystoreState = keystore;
        this.poolLogs = poolLogs.slice();
        this.keystoreLogs = keystoreLogs.slice();
    }

    // ------------------------------------------------------------------------------------------
    // persistence

    private ensureLoaded(): Promise<void> {
        this.loaded ??= (async () => {
            const stored = await this.options.store.load();
            if (!stored) return;
            if (stored.version !== 1 || stored.key !== this.key) {
                this.log("store belongs to another deployment or format; ignoring it");
                return;
            }
            const toRaw = (l: StoredLog): RawLog => ({ blockNumber: BigInt(l.b), transactionHash: l.h, topics: l.topics as RawLog["topics"], data: l.data });
            for (const [b, t] of Object.entries(stored.timestamps)) this.timestamps.set(BigInt(b), BigInt(t));
            try {
                this.rebuild(stored.pool.map(toRaw), stored.keystore.map(toRaw));
            } catch (error) {
                this.timestamps.clear();
                this.rebuild([], []);
                throw new MirrorVerificationFailed(
                    "stored mirror data failed verification; clear the store",
                    error instanceof MirrorVerificationFailed ? [...error.findings] : [String(error)],
                );
            }
            this.synced = BigInt(stored.syncedTo);
            this.log(`loaded store: synced to ${this.synced}, ${this.poolLogs.length} pool log(s), ${this.keystoreLogs.length} keystore log(s)`);
        })();
        return this.loaded;
    }

    private async persist(): Promise<void> {
        // Snapshot-seeded mirrors hold only post-snapshot tail logs; persisting partial tail logs
        // under v1 genesis-only StoredMirror would fail on reload. Re-seed cleanly from verified
        // snapshot on next cold start instead.
        if (this.seededSnapshot) return;
        const toStored = (l: RawLog): StoredLog => ({ b: l.blockNumber.toString(), h: l.transactionHash, topics: l.topics, data: l.data });
        const state: StoredMirror = {
            version: 1,
            key: this.key,
            syncedTo: this.synced.toString(),
            pool: this.poolLogs.map(toStored),
            keystore: this.keystoreLogs.map(toStored),
            timestamps: Object.fromEntries([...this.timestamps].map(([b, t]) => [b.toString(), t.toString()])),
        };
        await this.options.store.save(state);
    }

    // ------------------------------------------------------------------------------------------
    // ASP snapshot

    private async loadSnapshotOnce(): Promise<void> {
        if (this.snapshotAttempted || !this.options.asp) return;
        this.snapshotAttempted = true;
        try {
            this.snapshot = this.options.preloadedSnapshot ?? (await this.options.asp!.getEventSnapshot());
            this.snapshotTs = snapshotTimestamps(this.snapshot);
            const snapBlock = BigInt(this.snapshot.snapshotBlockNumber);
            this.log(`ASP snapshot at block ${snapBlock}: ${this.snapshotTs.size} block timestamp(s)`);
            if (this.options.seedFromSnapshot && this.poolState.tree.size === 0 && this.keystoreState.tree.size === 0) {
                const pool = new PoolState(this.hasher);
                const keystore = new KeystoreState(this.hasher);
                pool.seedFromSnapshot(this.snapshot);
                keystore.seedFromSnapshot(this.snapshot);
                // Cryptographically verify the seeded snapshot roots against on-chain contracts immediately.
                const up = this.options.upstream;
                const [poolKnown, ksOnchain] = await Promise.all([
                    this.upstreamCall("eth_call", () =>
                        up.readContract({
                            address: this.pool,
                            abi: POOL_ROOT_ABI as never,
                            functionName: "isKnownRoot",
                            args: [pool.root],
                        }),
                    ) as Promise<boolean>,
                    this.onchainKeystoreRoot(),
                ]);
                if (!poolKnown) {
                    throw new MirrorVerificationFailed("seeded ASP snapshot pool root is not a known on-chain root", [
                        `snapshotRoot=${hex(pool.root)}`,
                    ]);
                }
                // Keystore may have advanced after snapBlock; if equal now, great, else verify() after tail sync checks exact equality.
                this.seededSnapshot = this.snapshot;
                this.seededBlock = snapBlock;
                this.seededPoolLeaves = pool.tree.leaves.slice();
                this.seededPoolRoot = pool.root;
                this.seededKeystoreLeaves = keystore.tree.leaves.slice();
                this.seededKeystoreRoot = keystore.root;
                this.poolState = pool;
                this.keystoreState = keystore;
                for (const [b, t] of this.snapshotTs) this.timestamps.set(b, t);
                this.synced = snapBlock;
                this.snapshotChecked = true;
                this.log(
                    `seeded mirror from verified snapshot at block ${snapBlock}: ${pool.tree.size} pool leaves, ${keystore.tree.size} keystore leaves (ksCurrent=${keystore.root === ksOnchain})`,
                );
            }
        } catch (error) {
            if (error instanceof MirrorVerificationFailed) throw error;
            if (this.options.seedFromSnapshot) {
                throw new MirrorNotSynced(
                    `seedFromSnapshot enabled but ASP event snapshot failed: ${error instanceof Error ? error.message : String(error)}`,
                    { cause: error },
                );
            }
            this.log(`ASP snapshot unavailable (${error instanceof Error ? error.name : "error"}); using block headers`);
        }
    }

    private async checkSnapshotIfReady(): Promise<void> {
        if (!this.snapshot || this.snapshotChecked) return;
        if (BigInt(this.snapshot.snapshotBlockNumber) > this.synced) return;
        this.snapshotChecked = true;
        const findings = this.checkAgainstChain(this.snapshot);
        for (const f of findings) this.recordFinding(f);
    }

    private checkAgainstChain(snapshot: EventSnapshot): string[] {
        return checkSnapshot(snapshot, {
            chainId: this.options.chainId,
            pool: this.poolState,
            keystore: this.keystoreState,
            timestamps: this.timestamps,
            syncedTo: this.synced,
            entrypoint: this.options.deployment.entrypoint,
        });
    }

    private recordFinding(finding: string): void {
        this.aspTrusted = false;
        if (!this.findings.includes(finding)) this.findings.push(finding);
        // The log line drops values (commitments, nullifiers): logs carry no note fields.
        this.log(`ASP disagrees with the chain: ${finding.replace(/0x[0-9a-fA-F]{12,}/g, "0x…")}`);
    }

    /** Checks an ASP snapshot against the chain (syncing first); throws MirrorVerificationFailed if it is tampered. */
    async assertSnapshot(snapshot: EventSnapshot): Promise<void> {
        await this.sync();
        const findings = await this.exclusive(async () => this.checkAgainstChain(snapshot));
        if (findings.length) {
            for (const f of findings) this.recordFinding(f);
            throw new MirrorVerificationFailed("ASP event snapshot disagrees with the chain", findings);
        }
    }

    /** The mirrored chain data as an ASP-style event snapshot (default: up to the synced block). */
    async exportSnapshot(toBlock?: bigint): Promise<EventSnapshot> {
        await this.sync();
        return this.exclusive(async () =>
            buildSnapshot(
                { chainId: this.options.chainId, pool: this.poolState, keystore: this.keystoreState, timestamps: this.timestamps, syncedTo: this.synced },
                toBlock ?? this.synced,
            ),
        );
    }

    /**
     * An `IASPDataProvider` for `PoolSessionBuilder.withAspDataProvider()` that keeps the SDK's
     * ASP traffic free of per-client cursors and checks what it trusts: note events are answered
     * from the mirror (the request with this client's `since` / `until` never leaves), and the
     * event snapshot is checked against the chain before the SDK sees it. Everything else
     * (root, leaves, public key, yield feeds) is the ASP's.
     */
    aspDataProvider(inner: IASPDataProvider): IASPDataProvider {
        return new Proxy(inner, {
            get: (target, prop, receiver) => {
                if (prop === "getNoteEvents") return (from?: Hex, to?: Hex) => this.noteEvents(from, to);
                if (prop === "getEventSnapshot")
                    return async () => {
                        if (this.options.preloadedSnapshot) {
                            await this.sync();
                            return this.exportSnapshot(BigInt(this.options.preloadedSnapshot.snapshotBlockNumber));
                        }
                        const snapshot = await target.getEventSnapshot();
                        await this.assertSnapshot(snapshot);
                        return this.exportSnapshot(BigInt(snapshot.snapshotBlockNumber));
                    };
                const value = Reflect.get(target, prop, receiver);
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
    }

    /**
     * Note events in `[from, to]` from the mirror, parsed as `EvmPoolVaultChainAdapter` parses them.
     *
     * Trust boundary: `PoolVault`'s state root commits cryptographically to every commitment and
     * nullifier (enforced via exact Poseidon leaf bijection in `PoolState.seedFromSnapshot()`),
     * whereas encrypted `Note` ciphertext logs are not committed to the state root. In snapshot-seeded
     * mode, an ASP omitting a historical `Note` row can delay note discovery (availability/DoS) but
     * can never forge balances, hide spent nullifiers, or cause fund loss.
     */
    async noteEvents(from?: Hex, to?: Hex): Promise<{ events: NoteEvent[]; lastSyncedBlock: Hex }> {
        const fromBlock = from === undefined ? undefined : BigInt(from);
        const toBlock = to === undefined ? undefined : BigInt(to);
        const logs = await this.getLogsLocal({
            address: this.pool,
            events: POOL_EVENTS.filter((e) => e.name === "Note") as unknown as GetLogsParams["events"],
            fromBlock,
            toBlock,
        });
        const events: NoteEvent[] = [];
        const last = toBlock === undefined ? this.synced : toBlock < this.synced ? toBlock : this.synced;
        const seededNotes = (
            this.seededSnapshot as
                | (EventSnapshot & {
                      notes?: readonly {
                          blockNumber: string;
                          txHash: string;
                          hint: string;
                          ephemeralPubKey: string;
                          encryptedPayload: string;
                      }[];
                  })
                | undefined
        )?.notes;
        if (seededNotes && this.seededBlock !== undefined && (fromBlock === undefined || fromBlock <= this.seededBlock)) {
            for (const n of seededNotes) {
                const bn = BigInt(n.blockNumber);
                if (fromBlock !== undefined && bn < fromBlock) continue;
                if (bn > last) continue;
                events.push({
                    blockNumber: numberToHex(bn),
                    txHash: n.txHash as Hash,
                    hint: n.hint as Hex,
                    ephemeralPubKey: n.ephemeralPubKey as Hex,
                    encryptedPayload: n.encryptedPayload as Hex,
                });
            }
        }
        for (const log of logs) {
            const args = log.args as { hint?: Hex; data?: Hex };
            if (typeof args.hint !== "string" || typeof args.data !== "string") continue;
            try {
                const { ephemeralPubKey, encryptedPayload } = decodeNoteData(args.data);
                events.push({ blockNumber: log.blockNumber, txHash: log.transactionHash as Hash, hint: args.hint, ephemeralPubKey, encryptedPayload });
            } catch {
                // undecodable note data: skipped, as the SDK's adapter does
            }
        }
        return { events, lastSyncedBlock: numberToHex(last) };
    }

    // ------------------------------------------------------------------------------------------
    // verify

    async verify(): Promise<void> {
        await this.sync();
        await this.exclusive(async () => {
            // 1. Recompute both trees from the stored leaves alone (catches in-memory or store edits).
            const pool = new PoolState(this.hasher);
            const keystore = new KeystoreState(this.hasher);
            if (this.seededSnapshot) {
                pool.seedFromSnapshot(this.seededSnapshot);
                keystore.seedFromSnapshot(this.seededSnapshot);
            }
            pool.apply(this.poolLogs, (b) => this.timestamps.get(b));
            keystore.apply(this.keystoreLogs);
            if (pool.root !== this.poolState.root || keystore.root !== this.keystoreState.root) {
                throw new MirrorVerificationFailed("mirror state differs from its own logs");
            }
        });
        // 2. Compare with the on-chain root getters (resync while the chain moves).
        let last = "";
        for (let attempt = 0; attempt < this.options.absenceProofAttempts; attempt++) {
            const poolRoot = this.poolState.root;
            const poolCount = this.poolState.roots.length;
            const keystoreMine = this.keystoreState.root;
            const [poolCheck, keystoreRoot] = await Promise.all([this.poolRootIsCurrent(poolRoot, poolCount), this.onchainKeystoreRoot()]);
            if (poolCheck.current && keystoreRoot === keystoreMine) {
                last = "";
                break;
            }
            const parts: string[] = [];
            if (!poolCheck.current) parts.push(`pool: ${poolCheck.detail}`);
            if (keystoreRoot !== keystoreMine) parts.push(`keystore root on chain ${hex(keystoreRoot)}, mirrored ${hex(keystoreMine)}`);
            last = `${parts.join("; ")} (mirror at block ${this.synced})`;
            await this.sync();
        }
        if (last) throw new MirrorVerificationFailed("mirrored roots do not match the chain", [last]);
        // 3. The ASP snapshot, if one was used.
        if (this.snapshot) {
            const findings = await this.exclusive(async () => this.checkAgainstChain(this.snapshot!));
            for (const f of findings) this.recordFinding(f);
        }
        if (this.findings.length) throw new MirrorVerificationFailed("ASP data disagrees with the chain", this.findings);
    }

    private rootHistorySize?: bigint;

    /**
     * Whether `root`, the mirrored root after `count` LeavesInserted events, is the PoolVault's
     * current root. Queries `currentRootIndex()` and `roots(index)` so buffer wrap-around (including
     * `count === 0` after `rootHistorySize` updates) can never pass as current.
     */
    async poolRootIsCurrent(root: bigint, count: number): Promise<{ current: boolean; detail: string }> {
        const up = this.options.upstream;
        const read = (functionName: "currentRootIndex" | "roots" | "rootHistorySize" | "isKnownRoot", args?: unknown[]) =>
            this.upstreamCall("eth_call", () => up.readContract({ address: this.pool, abi: POOL_ROOT_ABI as never, functionName, ...(args ? { args } : {}) }));
        this.rootHistorySize ??= BigInt((await read("rootHistorySize")) as number | bigint);
        const size = this.rootHistorySize;
        const index = BigInt((await read("currentRootIndex")) as number | bigint);
        if (!this.poolState.seededFromSnapshot) {
            const expected = (size - 1n + BigInt(count)) % size;
            if (index !== expected) return { current: false, detail: `root index on chain ${index}, mirrored ${expected} after ${count} root update(s)` };
        }
        const onchainRoot = BigInt((await read("roots", [index])) as bigint);
        if (count === 0) {
            return onchainRoot === 0n
                ? { current: true, detail: "" }
                : { current: false, detail: `on-chain root at index ${index} is non-zero (${hex(onchainRoot)}), mirror has 0 updates` };
        }
        if (onchainRoot !== root) {
            return { current: false, detail: `on-chain root at index ${index} is ${hex(onchainRoot)}, mirrored ${hex(root)}` };
        }
        const known = (await read("isKnownRoot", [root])) as boolean;
        return known ? { current: true, detail: "" } : { current: false, detail: `mirrored root ${hex(root)} is not a known root on chain` };
    }

    async onchainKeystoreRoot(): Promise<bigint> {
        const up = this.options.upstream;
        return BigInt(
            (await this.upstreamCall("eth_call", () =>
                up.readContract({ address: this.keystore, abi: KEYSTORE_ROOT_ABI as never, functionName: "currentRoot" }),
            )) as bigint,
        );
    }

    // ------------------------------------------------------------------------------------------
    // local answers (used by MirrorRPCInteractor)

    /** Syncs so that the mirror covers `block` (default: the current head). */
    async ensureSynced(block?: bigint): Promise<void> {
        await this.ensureLoaded();
        if (block !== undefined && block <= this.synced) return;
        if (this.options.autoSync) {
            // A `block` beyond the upstream head syncs to the head: nothing more exists yet.
            await this.sync(block === undefined ? undefined : { toBlock: block });
            return;
        }
        await this.ensureLoaded();
        const want = block ?? (await this.head());
        if (this.synced < want) throw new MirrorNotSynced(`mirror synced to ${this.synced}, read needs ${want}`);
    }

    /**
     * Answers a mapping read: the stored value if the mirror has it (definitive), else 0 only once
     * the mirrored tree root equals the on-chain root, i.e. the mirror holds every leaf the chain
     * holds right now. Throws MirrorNotSynced rather than answer "absent" from missing data.
     */
    private async answerMapping<T>(tree: "pool" | "keystore", lookup: () => T | undefined, zero: T): Promise<T> {
        await this.ensureLoaded();
        const known = lookup();
        if (known !== undefined) return known;
        for (let attempt = 0; attempt < this.options.absenceProofAttempts; attempt++) {
            await this.ensureSynced();
            const found = lookup();
            if (found !== undefined) return found;
            let proven: boolean;
            if (tree === "pool") {
                proven = (await this.poolRootIsCurrent(this.poolState.root, this.poolState.roots.length)).current;
            } else {
                const mine = this.keystoreState.root;
                proven = (await this.onchainKeystoreRoot()) === mine;
            }
            if (proven) return lookup() ?? zero;
            if (!this.options.autoSync) break;
        }
        throw new MirrorNotSynced(`cannot prove absence: the ${tree === "pool" ? "PoolVault" : "Keystore"} root on chain differs from the mirrored root`);
    }

    /** PoolVault.commitments(c): block timestamp of the insertion, 0 if never inserted. */
    commitmentTimestamp(commitment: bigint): Promise<bigint> {
        return this.answerMapping("pool", () => this.poolState.commitments.get(commitment)?.timestamp, 0n);
    }

    /** PoolVault.spentNullifiers(n): block timestamp of the spend, 0 if unspent. */
    nullifierTimestamp(nullifier: bigint): Promise<bigint> {
        return this.answerMapping("pool", () => this.poolState.nullifiers.get(nullifier)?.timestamp, 0n);
    }

    /**
     * Registers the wallet's own locally derived Keystore credentials so snapshot-seeded mirrors
     * can prove `nullifyingKeys(account)` against the root-verified Keystore LeanIMT with zero
     * targeted RPC calls.
     */
    registerLocalAuthHint(account: string, privateNullifyingKey: bigint, privateRevocableKey: bigint): void {
        const nullifyingKeyHash = this.hasher.hash([privateNullifyingKey]);
        const authDigest = this.hasher.hash([0n, privateRevocableKey]);
        this.localAuthHints.set(account.toLowerCase(), { nullifyingKeyHash, authDigest });
    }

    /** Keystore.nullifyingKeys(a), 0 if the account never registered. */
    nullifyingKeyHash(account: string): Promise<bigint> {
        const addr = account.toLowerCase();
        return this.answerMapping(
            "keystore",
            () => {
                const direct = this.keystoreState.nullifyingKeys.get(addr);
                if (direct !== undefined) return direct;
                const hint = this.localAuthHints.get(addr);
                if (hint) {
                    const expectedLeaf = this.hasher.authLeaf(addr, hint.nullifyingKeyHash, hint.authDigest);
                    if (this.keystoreState.hasLeaf(expectedLeaf)) {
                        return hint.nullifyingKeyHash;
                    }
                }
                return undefined;
            },
            0n,
        );
    }

    /**
     * Keystore.viewingKeys(a) as viem decodes bytes32 (lowercase hex), zero bytes32 if never set.
     *
     * Unlike write-once mappings (`commitments`, `spentNullifiers`, `nullifyingKeys`), a viewing key
     * can be rotated on chain (`ViewingKeySet(account, old, new)`). Therefore this method always syncs
     * to the latest head and verifies the Keystore root before returning the latest mirrored value.
     *
     * Trust boundary: `Keystore.currentRoot()` commits only to `AuthPolicySet`/`AuthPolicyUpdated`
     * leaves and does not commit to `ViewingKeySet` logs. A hostile RPC that fabricates a valid
     * `ViewingKeySet` chain cannot be detected by `currentRoot()` alone; high-assurance stealth
     * payments must verify EIP-712 signed payment requests or cross-check across independent RPCs.
     */
    async viewingKey(account: string): Promise<Hex> {
        await this.ensureLoaded();
        const addr = account.toLowerCase();
        for (let attempt = 0; attempt < this.options.absenceProofAttempts; attempt++) {
            await this.ensureSynced();
            const mine = this.keystoreState.root;
            if ((await this.onchainKeystoreRoot()) === mine) {
                return this.keystoreState.viewingKeys.get(addr) ?? ZERO_BYTES32;
            }
            if (!this.options.autoSync) break;
        }
        throw new MirrorNotSynced("cannot prove viewingKey freshness: the Keystore root on chain differs from the mirrored root");
    }

    /** True if `events` are all mirrored for `address` (so a getLogs can be answered locally). */
    isMirroredQuery(address: string, events: readonly AbiEvent[]): boolean {
        const addr = address.toLowerCase();
        const topics = addr === this.pool ? POOL_TOPICS : addr === this.keystore ? KEYSTORE_TOPICS : undefined;
        if (!topics || events.length === 0) return false;
        return events.every((e) => e.type === "event" && topics.has(toEventSelector(e)));
    }

    /** Local `getLogs` / `getLogsPaginated` for a mirrored contract. */
    async getLogsLocal(params: GetLogsParams): Promise<DecodedEventLog[]> {
        await this.ensureSynced(params.toBlock);
        const addr = params.address.toLowerCase();
        return this.exclusive(async () => {
            const logs = addr === this.pool ? this.poolLogs : this.keystoreLogs;
            const to = params.toBlock === undefined || params.toBlock > this.synced ? this.synced : params.toBlock;
            const decoded = answerLogs(params.events as unknown as AbiEvent[], sliceByBlock(logs, params.fromBlock, to), params.address as Hex);
            if (
                this.seededBlock !== undefined &&
                (params.fromBlock === undefined || params.fromBlock <= this.seededBlock) &&
                to >= this.seededBlock
            ) {
                const names = new Set((params.events as unknown as AbiEvent[]).map((e) => e.name));
                const synthetic: DecodedEventLog[] = [];
                const seededBlockHex = numberToHex(this.seededBlock);
                if (addr === this.pool && names.has("LeavesInserted") && this.seededPoolLeaves.length > 0) {
                    synthetic.push({
                        blockNumber: seededBlockHex,
                        transactionHash: ZERO_BYTES32 as Hash,
                        eventName: "LeavesInserted",
                        args: {
                            _newLeaves: this.seededPoolLeaves.slice(),
                            _root: this.seededPoolRoot,
                            _startIndex: 0n,
                        },
                    });
                } else if (addr === this.keystore && names.has("LeafInserted") && this.seededKeystoreLeaves.length > 0) {
                    for (let i = 0; i < this.seededKeystoreLeaves.length; i++) {
                        synthetic.push({
                            blockNumber: seededBlockHex,
                            transactionHash: ZERO_BYTES32 as Hash,
                            eventName: "LeafInserted",
                            args: {
                                _newLeaf: this.seededKeystoreLeaves[i]!,
                                _root: this.seededKeystoreRoot,
                                _leafIndex: BigInt(i),
                            },
                        });
                    }
                }
                if (synthetic.length > 0) return [...synthetic, ...decoded];
            }
            return decoded;
        });
    }

    /** `getLogs` for a contract the mirror does not mirror: sent upstream in aligned ranges, trimmed locally. */
    async getLogsPassthrough(params: GetLogsParams): Promise<DecodedEventLog[]> {
        const head = await this.head();
        const from = params.fromBlock ?? 0n;
        const to = params.toBlock ?? head;
        const out: DecodedEventLog[] = [];
        for (const range of alignedRanges(from, to, head, this.options.epochBlocks, this.chunkBlocks)) {
            const logs = await this.fetchAligned(params.address as Address, params.events as unknown as AbiEvent[], range, head);
            for (const log of logs) {
                const b = BigInt(log.blockNumber);
                if (b >= from && b <= to) out.push(log);
            }
        }
        return out;
    }
}

function hex(v: bigint): string {
    return `0x${v.toString(16).slice(0, 10)}…`;
}

/** Provider response-size / range caps (viem LimitExceededRpcError -32005, InvalidParamsRpcError -32602) preserved on `.cause`. */
function isProviderLimit(error: unknown): boolean {
    const cause = (error as { cause?: { code?: number; message?: string; details?: string } } | null)?.cause;
    if (cause?.code === -32005 || cause?.code === -32602) return true;
    const msg = `${error instanceof Error ? error.message : ""} ${cause?.message ?? ""} ${cause?.details ?? ""}`;
    return /maximum allowed number of requested blocks|exceed maximum block range|query returned more than|limit exceeded/i.test(msg);
}

export async function createChainMirror(options: MirrorOptions): Promise<Mirror> {
    return Mirror.create(options);
}

export { ChainMirrorError, alignDown };
