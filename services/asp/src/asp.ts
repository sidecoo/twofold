// ASP core: decrypts deposit payloads, applies rules R1-R3 per batch, publishes one root per batch.
import {
    CryptoService,
    MerkleService,
    NoteComputationService,
    PoseidonHashService,
    bigintToHex,
    utils,
    type Hex,
} from "@0xbow/privacy-pools-v2-sdk";
import { x25519 } from "@noble/curves/ed25519.js";
import {
    createPublicClient,
    createWalletClient,
    defineChain,
    encodeFunctionData,
    http,
    stringToHex,
    type Address,
    type Hex as ViemHex,
    type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { ASP_REGISTRY_FUNCTIONS, ENTRYPOINT_FUNCTIONS } from "./abis.js";
import { readSecretFile, type Config } from "./config.js";
import type { ChunkRecord, IndexStore, Row } from "./index-store.js";
import { evaluate } from "./rules.js";
import type { BatchRecord, DecisionRecord, Inflight, PendingEntry, StateStore } from "./state.js";

const PLACEHOLDER_CID = stringToHex("twofold-asp-v1");

export interface BatchResult {
    batch: number;
    approved: number;
    rejected: number;
    deferred: number;
    root: string;
    txId?: string;
    leaves: string[];
}

export class Asp {
    readonly publicKey: Hex;
    private readonly aspPrivateKey: Hex;
    private readonly cryptoService = new CryptoService();
    private notes!: NoteComputationService;
    private merkle!: MerkleService;
    private hash!: PoseidonHashService;
    private readonly account;
    private readonly wallet;
    private queue: Promise<unknown> = Promise.resolve();
    private readonly minAmounts = new Map<string, { value: bigint; fetchedAt: number }>();
    /** TTL for cached `Entrypoint.assets(asset).minAmount` reads (default 60s). */
    minAmountTtlMs = 60_000;
    /** Sends the root update; replaceable so tests can run without a chain. */
    publisher: (root: bigint, onTxHash?: (hash: string) => void) => Promise<string> = (root, onTxHash) =>
        this.publish(root, onTxHash);

    constructor(
        private readonly config: Config,
        readonly client: PublicClient,
        readonly index: IndexStore,
        readonly store: StateStore,
        private readonly log: (line: string) => void,
    ) {
        this.aspPrivateKey = readSecretFile(config.aspKeyFile, ["ASP_PRIVATE_KEY", "ASP_X25519_PRIVATE_KEY"]);
        this.publicKey = ("0x" + Buffer.from(x25519.getPublicKey(Buffer.from(this.aspPrivateKey.slice(2), "hex"))).toString("hex")) as Hex;
        this.account = privateKeyToAccount(readSecretFile(config.postmanKeyFile, ["POSTMAN_PRIVATE_KEY", "DEPLOYER_PRIVATE_KEY"]));
        const chain = defineChain({
            id: config.deployment.chainId,
            name: `twofold-asp-${config.deployment.chainId}`,
            nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
            rpcUrls: { default: { http: [config.rpcUrl] } },
        });
        this.wallet = createWalletClient({ account: this.account, chain, transport: http(config.rpcUrl) });
    }

    static async create(
        config: Config,
        index: IndexStore,
        store: StateStore,
        log: (line: string) => void,
        client: PublicClient = createPublicClient({ transport: http(config.rpcUrl) }) as PublicClient,
    ): Promise<Asp> {
        const asp = new Asp(config, client, index, store, log);
        asp.hash = await PoseidonHashService.create();
        asp.merkle = new MerkleService({ hashService: asp.hash });
        asp.notes = new NoteComputationService({ hashService: asp.hash, cryptoService: asp.cryptoService });
        return asp;
    }

    get postman(): Address {
        return this.account.address;
    }

    // ---- ingest ------------------------------------------------------------------------------

    /** Re-queues label events the state has not seen (after a restart or a new chunk). */
    ingestPending(fresh?: Row[]): void {
        const from = this.store.state.processedBlock;
        const to = this.index.cursor;
        if (to <= from) return;
        const source = fresh ?? this.index.rows;
        const labels = source.filter((r): r is Extract<Row, { k: "label" }> => r.k === "label" && r.b > from && r.b <= to);
        for (const label of labels) this.ingestLabel(label);
        this.store.state.processedBlock = to;
        this.store.save();
    }

    onChunk(chunk: ChunkRecord): void {
        this.ingestPending(chunk.from === this.store.state.processedBlock + 1 ? chunk.rows : undefined);
    }

    /** Rewinds uncommitted pending deposits after an indexer reorg rollback. */
    onReorg(newCursor: number): void {
        const state = this.store.state;
        state.processedBlock = Math.min(state.processedBlock, newCursor);
        state.pending = state.pending.filter((p) => p.block <= newCursor);
        this.store.save();
    }

    private ingestLabel(label: Extract<Row, { k: "label" }>): void {
        const state = this.store.state;
        let payload;
        try {
            payload = utils.decodeASPCipherText(label.ciphertext as Hex, { aspPrivateKey: this.aspPrivateKey }, { cryptoService: this.cryptoService });
        } catch {
            state.ignored += 1; // not encrypted to this ASP, or not a deposit payload
            return;
        }
        const precommitment = this.notes.computePrecommitment(payload.noteAddressHash, payload.tokenId as Hex, payload.value);
        const labelValue = this.notes.computeLabel(precommitment, payload.depositSecret);
        const commitment = BigInt(
            this.notes.computeFullCommitment({ noteAddressHash: payload.noteAddressHash, tokenId: payload.tokenId as Hex, value: payload.value, label: labelValue }),
        );
        // The same transaction must hold the pool Deposited event for exactly this commitment.
        const sameTx = [...(this.index.byTx.get(label.tx) ?? [])].sort((a, b) => a.li - b.li);
        const deposit = sameTx.find(
            (r): r is Extract<Row, { k: "deposit" }> => r.k === "deposit" && BigInt(r.commitment) === commitment,
        );
        if (!deposit) {
            state.ignored += 1;
            return;
        }
        // Pair each PoolVault.Deposited in sameTx with its exact Entrypoint.Deposited (never `.find()` the first entry).
        const entry = matchEntrypointDeposit(sameTx, deposit);
        const leaf = BigInt(this.hash.hash([labelValue])).toString();
        if (state.leaves.includes(leaf) || state.pending.some((p) => p.leaf === leaf)) return;
        state.pending.push({
            leaf,
            block: label.b,
            depositor: entry?.depositor ?? deposit.caller,
            asset: deposit.asset,
            value: deposit.value,
        });
    }

    /** Leaf of a deposit label, as the SDK computes it for the association set. */
    leafOf(label: Hex): string {
        return BigInt(this.hash.hash([label])).toString();
    }

    // ---- batches -----------------------------------------------------------------------------

    /**
     * Runs one batch. Serialised: a second call waits for the first.
     * @param slot Public time the batch is stamped with.
     * @param only When set, only these pending leaves may be approved (test harness path).
     */
    runBatch(slot: string, only?: Set<string>): Promise<BatchResult> {
        const run = this.queue.then(() => this.batch(slot, only));
        this.queue = run.catch(() => undefined);
        return run;
    }

    private async minAmount(asset: string): Promise<bigint> {
        const key = asset.toLowerCase();
        const cached = this.minAmounts.get(key);
        if (cached !== undefined && Date.now() - cached.fetchedAt < this.minAmountTtlMs) return cached.value;
        const config = (await this.client.readContract({
            address: this.config.deployment.contracts.entrypoint,
            abi: ENTRYPOINT_FUNCTIONS,
            functionName: "assets",
            args: [asset as Address],
        })) as { enabled: boolean; minAmount: bigint };
        // A disabled asset cannot have been deposited; treat it as an impossible minimum.
        const value = config.enabled ? config.minAmount : 2n ** 256n;
        this.minAmounts.set(key, { value, fetchedAt: Date.now() });
        return value;
    }

    async minAmounts_(): Promise<Record<string, string>> {
        const out: Record<string, string> = {};
        for (const [asset, entry] of this.minAmounts) out[asset] = entry.value.toString();
        return out;
    }

    private async batch(slot: string, only?: Set<string>): Promise<BatchResult> {
        await this.finishInflight();
        const state = this.store.state;
        const head = Number(await this.client.getBlockNumber());
        const approvedEntries: PendingEntry[] = [];
        const rejected: { entry: PendingEntry; rule: string }[] = [];
        const deferred: PendingEntry[] = [];
        for (const entry of state.pending) {
            if (only && !only.has(entry.leaf)) {
                deferred.push(entry);
                continue;
            }
            const verdict = evaluate(entry, this.config, head, await this.minAmount(entry.asset));
            if (verdict.kind === "approve") approvedEntries.push(entry);
            else if (verdict.kind === "reject") rejected.push({ entry, rule: verdict.rule });
            else deferred.push(entry);
        }
        // Order inside a batch carries no deposit order: sort by leaf value.
        const newLeaves = approvedEntries.map((e) => e.leaf).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
        const batch = state.batchSeq + 1;
        const all = [...state.leaves, ...newLeaves];
        const root = all.length === 0 ? 0n : BigInt(await this.merkle.computeRoot(all.map((l) => bigintToHex(BigInt(l)))));
        const demo = this.config.batchMode === "demo";
        const decisions: DecisionRecord[] = [
            ...newLeaves.map((leaf): DecisionRecord => ({ t: "decision", batch, batchTime: slot, leaf, decision: "approved", rule: "R1,R2,R3" })),
            ...rejected
                .map((r) => ({ t: "decision", batch, batchTime: slot, leaf: r.entry.leaf, decision: "rejected", rule: r.rule }) as DecisionRecord)
                .sort((a, b) => (BigInt(a.leaf) < BigInt(b.leaf) ? -1 : 1)),
        ];
        const summary: BatchRecord = {
            t: "batch",
            batch,
            batchTime: slot,
            approved: newLeaves.length,
            rejected: rejected.length,
            deferred: deferred.length,
            ignored: state.ignored,
            leafCount: all.length,
            root: root.toString(),
            demo,
        };
        if (decisions.length === 0 && newLeaves.length === 0) {
            // Nothing decided: no record, no root change. The slot still counts as run.
            state.lastSlot = slot;
            this.store.save();
            return { batch: state.batchSeq, approved: 0, rejected: 0, deferred: deferred.length, root: state.publishedRoot, leaves: [] };
        }
        state.inflight = { batch, batchTime: slot, slot, publish: newLeaves.length > 0, newLeaves, root: root.toString(), decisions, summary };
        this.store.save();
        const txId = await this.finishInflight();
        return {
            batch,
            approved: newLeaves.length,
            rejected: rejected.length,
            deferred: deferred.length,
            root: root.toString(),
            txId,
            leaves: newLeaves,
        };
    }

    /** Publishes (if needed) and commits the in-flight batch; also recovers one left by a crash. */
    async finishInflight(): Promise<string | undefined> {
        const state = this.store.state;
        const inflight = state.inflight;
        if (!inflight) return undefined;
        if (inflight.publish) {
            const onChain = await this.latestRoot();
            if (onChain !== BigInt(inflight.root)) {
                if (inflight.txId !== undefined) {
                    // Published in a previous run but the chain does not show it: start over.
                    state.inflight = null;
                    this.store.save();
                    return undefined;
                }
                inflight.txId = await this.publisher(BigInt(inflight.root), (hash) => {
                    inflight.txId = hash;
                    this.store.save();
                });
                this.store.save();
            }
        }
        const txId = inflight.txId;
        this.commit(inflight);
        return txId;
    }

    private commit(inflight: Inflight): void {
        const state = this.store.state;
        if (!this.store.hasBatch(inflight.batch)) this.store.append([...inflight.decisions, inflight.summary]);
        const decided = new Set(inflight.decisions.map((d) => d.leaf));
        state.leaves = [...state.leaves, ...inflight.newLeaves];
        state.pending = state.pending.filter((p) => !decided.has(p.leaf));
        if (inflight.publish) state.publishedRoot = inflight.root;
        state.batchSeq = inflight.batch;
        state.lastSlot = inflight.slot;
        state.inflight = null;
        this.store.save();
        this.log(`batch ${inflight.batch}: approved ${inflight.summary.approved}, rejected ${inflight.summary.rejected}, deferred ${inflight.summary.deferred}`);
    }

    async latestRoot(): Promise<bigint | null> {
        try {
            return (await this.client.readContract({
                address: this.config.deployment.contracts.aspRegistry,
                abi: ASP_REGISTRY_FUNCTIONS,
                functionName: "latestASPRoot",
            })) as bigint;
        } catch (error) {
            // Only map explicit contract-level empty-root reverts to null; rethrow RPC/network errors
            // so `finishInflight()` never discards an already-mined batch on transient RPC failures.
            if (isEmptyRegistryRevert(error)) return null;
            throw error;
        }
    }

    private async publish(root: bigint, onTxHash?: (hash: string) => void): Promise<string> {
        const data = encodeFunctionData({ abi: ASP_REGISTRY_FUNCTIONS, functionName: "updateASPRoot", args: [root, PLACEHOLDER_CID] });
        const gasPrice = this.config.isFork ? undefined : await this.publicGasPrice();
        const hash = await this.wallet.sendTransaction({
            account: this.account,
            chain: this.wallet.chain,
            to: this.config.deployment.contracts.aspRegistry,
            data,
            value: 0n,
            ...(gasPrice === undefined ? {} : { type: "legacy" as const, gasPrice }),
        });
        onTxHash?.(hash);
        const receipt = await this.client.waitForTransactionReceipt({ hash: hash as ViemHex, timeout: 120_000 });
        if (receipt.status !== "success") throw new Error(`updateASPRoot reverted (tx ${hash})`);
        return hash;
    }

    /** chain 97 validators want at least 0.1 gwei; node estimates can say less. */
    private async publicGasPrice(): Promise<bigint> {
        const quoted = await this.client.getGasPrice();
        const floor = 100_000_000n;
        return quoted > floor ? quoted : floor;
    }

    /** Startup check: the state's root must be the root the registry holds (or the registry is empty). */
    async verifyAgainstChain(): Promise<{ ok: boolean; detail: string }> {
        const onChain = await this.latestRoot();
        const mine = BigInt(this.store.state.publishedRoot);
        if (onChain === null) return { ok: mine === 0n, detail: mine === 0n ? "registry empty, set empty" : "registry empty but state has a root" };
        return { ok: onChain === mine, detail: onChain === mine ? "state root equals registry root" : "state root differs from registry root" };
    }
}

/**
 * Pairs a `PoolVault.Deposited` row with its exact `Entrypoint.Deposited` row in the same tx.
 * Uses 1-to-1 positional pairing by logIndex order (filtered by asset) plus net-value validation
 * (`entry.value - entry.fee === deposit.value`), preventing multi-deposit txs from inheriting an
 * earlier clean depositor's identity (RT-09).
 */
export function matchEntrypointDeposit(
    sameTxSorted: readonly Row[],
    deposit: Extract<Row, { k: "deposit" }>,
): Extract<Row, { k: "entry" }> | undefined {
    const assetLow = deposit.asset.toLowerCase();
    const deposits = sameTxSorted.filter(
        (r): r is Extract<Row, { k: "deposit" }> => r.k === "deposit" && r.asset.toLowerCase() === assetLow,
    );
    const entries = sameTxSorted.filter(
        (r): r is Extract<Row, { k: "entry" }> => r.k === "entry" && r.asset.toLowerCase() === assetLow,
    );
    if (entries.length === 0) return undefined;

    const depIdx = deposits.findIndex((d) => d.li === deposit.li && d.commitment === deposit.commitment);
    const netMatches = (e: Extract<Row, { k: "entry" }>, d: Extract<Row, { k: "deposit" }>) => {
        try {
            const ev = BigInt(e.value);
            const ef = BigInt(e.fee);
            const dv = BigInt(d.value);
            return ev - ef === dv || ev === dv;
        } catch {
            return false;
        }
    };

    // Fast path: 1-to-1 positional match with consistent net amount.
    if (depIdx >= 0 && depIdx < entries.length && netMatches(entries[depIdx]!, deposit)) {
        return entries[depIdx];
    }

    // Greedy 1-to-1 matching in logIndex order so each Entrypoint.Deposited is claimed at most once.
    const used = new Set<number>();
    const paired = new Map<number, Extract<Row, { k: "entry" }>>();
    for (let i = 0; i < deposits.length; i++) {
        const d = deposits[i]!;
        let bestIdx = -1;
        let bestDist = Infinity;
        for (let j = 0; j < entries.length; j++) {
            if (used.has(j)) continue;
            if (!netMatches(entries[j]!, d)) continue;
            const dist = Math.abs(entries[j]!.li - d.li);
            if (dist < bestDist) {
                bestDist = dist;
                bestIdx = j;
            }
        }
        if (bestIdx >= 0) {
            used.add(bestIdx);
            paired.set(i, entries[bestIdx]!);
        }
    }
    if (depIdx >= 0 && paired.has(depIdx)) return paired.get(depIdx);
    if (depIdx >= 0 && entries.length === deposits.length) return entries[depIdx];
    return undefined;
}

function isEmptyRegistryRevert(error: unknown): boolean {
    let cur: unknown = error;
    for (let depth = 0; depth < 4 && cur; depth++) {
        if (typeof cur === "object" && cur !== null) {
            const name = (cur as { name?: string }).name ?? "";
            const msg = (cur as { shortMessage?: string; message?: string }).shortMessage ?? (cur as { message?: string }).message ?? "";
            if (
                name === "ContractFunctionRevertedError" ||
                /execution reverted|no root|empty|NoRoots|out of bounds|panic code 0x32/i.test(msg)
            ) {
                return true;
            }
            cur = (cur as { cause?: unknown }).cause;
        } else {
            break;
        }
    }
    return false;
}
