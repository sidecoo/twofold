// In-memory chain that emits PoolVault / Keystore logs exactly as the contracts do (same event
// order, leaf hashes and roots) and serves them over JSON-RPC, so the real SDK ViemRPCInteractor
// can sit on top of it. Used by the mirror unit tests; the e2e runs against the real contracts.
import {
    custom,
    decodeFunctionData,
    encodeAbiParameters,
    encodeEventTopics,
    encodeFunctionResult,
    keccak256,
    numberToHex,
    parseAbi,
    toHex,
    type Abi,
    type AbiEvent,
    type Hex,
} from "viem";

import { KEYSTORE_EVENTS, POOL_EVENTS } from "../src/abi.js";
import { createHasher, rootOf, type Hasher } from "../src/hash.js";

export const POOL = "0x4e824723d59eb8392b577dc5114da4ddb46d59fe" as const;
export const KEYSTORE = "0xe00207ff03b227002fa45e2bb35a96c0e86a1d11" as const;
export const OTHER = "0x55649e01b5df198d18d95b5cc5051630cfd45564" as const;

const READ_ABI = parseAbi([
    "function commitments(uint256) view returns (uint256)",
    "function spentNullifiers(uint256) view returns (uint256)",
    "function nullifyingKeys(address) view returns (uint256)",
    "function viewingKeys(address) view returns (bytes32)",
    "function currentRootIndex() view returns (uint32)",
    "function roots(uint256) view returns (uint256)",
    "function currentRoot() view returns (uint256)",
    "function latestASPRoot() view returns (uint256)",
    "function rootHistorySize() view returns (uint32)",
    "function isKnownRoot(uint256) view returns (bool)",
]);

export interface RpcLog {
    address: string;
    topics: Hex[];
    data: Hex;
    blockNumber: bigint;
    transactionHash: Hex;
    logIndex: number;
}

const ROOT_HISTORY = 64;

export class FakeChain {
    head: bigint;
    readonly logs: RpcLog[] = [];
    readonly timestamps = new Map<bigint, bigint>();
    readonly commitments = new Map<bigint, bigint>();
    readonly nullifiers = new Map<bigint, bigint>();
    readonly nullifyingKeys = new Map<string, bigint>();
    readonly viewingKeys = new Map<string, Hex>();
    private readonly authDigests = new Map<string, bigint>();
    private poolTree;
    private ksTree;
    private poolRoots: bigint[] = [];
    private txCount = 0;
    /** requests seen, for assertions */
    readonly requests: { method: string; params: unknown[] }[] = [];
    /** test hooks */
    hideLogsAfter?: bigint;
    lieAboutTimestamp?: (block: bigint, t: bigint) => bigint;

    private constructor(
        readonly hasher: Hasher,
        start: bigint,
    ) {
        this.head = start;
        this.poolTree = hasher.tree();
        this.ksTree = hasher.tree();
    }

    static async create(start = 1_000_500n): Promise<FakeChain> {
        return new FakeChain(await createHasher(), start);
    }

    /** Mines `n` empty blocks. */
    mine(n = 1): void {
        for (let i = 0; i < n; i++) this.newBlock();
    }

    private newBlock(): bigint {
        this.head += 1n;
        this.timestamps.set(this.head, 1_700_000_000n + this.head * 3n);
        return this.head;
    }

    private tx(): Hex {
        return keccak256(toHex(`tx-${++this.txCount}`));
    }

    private emit(address: string, events: readonly AbiEvent[], name: string, args: Record<string, unknown>, block: bigint, txHash: Hex): void {
        const event = events.find((e) => e.name === name)!;
        const topics = encodeEventTopics({ abi: [event] as Abi, eventName: name, args } as never) as Hex[];
        const nonIndexed = event.inputs.filter((i) => !i.indexed);
        const data = encodeAbiParameters(nonIndexed, nonIndexed.map((i) => args[i.name!]));
        const logIndex = this.logs.filter((l) => l.blockNumber === block).length;
        this.logs.push({ address, topics, data, blockNumber: block, transactionHash: txHash, logIndex });
    }

    private insertLeaves(leaves: bigint[], block: bigint, txHash: Hex): void {
        const start = this.poolTree.size;
        this.poolTree.insertMany(leaves);
        this.poolRoots.push(rootOf(this.poolTree));
        this.emit(POOL, POOL_EVENTS, "LeavesInserted", { _newLeaves: leaves, _root: rootOf(this.poolTree), _startIndex: BigInt(start) }, block, txHash);
    }

    private note(block: bigint, txHash: Hex): void {
        this.emit(POOL, POOL_EVENTS, "Note", { hint: keccak256(toHex(`hint-${txHash}`)), data: `0x${"ab".repeat(40)}` }, block, txHash);
    }

    deposit(commitment: bigint, caller: Hex = "0x000000000000000000000000000000000000c0de"): Hex {
        const block = this.newBlock();
        const t = this.timestamps.get(block)!;
        const tx = this.tx();
        this.commitments.set(commitment, t);
        this.insertLeaves([this.hasher.commitmentLeaf(commitment, t)], block, tx);
        this.note(block, tx);
        this.emit(POOL, POOL_EVENTS, "Deposited", { outputCommitment: commitment, asset: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", depositedValue: 10n ** 17n, caller }, block, tx);
        return tx;
    }

    transact(outputs: bigint[], nullifiers: bigint[], sameBlock = false): Hex {
        const block = sameBlock ? this.head : this.newBlock();
        const t = this.timestamps.get(block)!;
        const tx = this.tx();
        for (const c of outputs) this.commitments.set(c, t);
        for (const n of nullifiers) this.nullifiers.set(n, t);
        this.insertLeaves([...outputs.map((c) => this.hasher.commitmentLeaf(c, t)), ...nullifiers.map((n) => this.hasher.nullifierLeaf(n, t))], block, tx);
        for (let i = 0; i < outputs.length; i++) this.note(block, tx);
        this.emit(POOL, POOL_EVENTS, "Transacted", { outputCommitments: outputs, nullifierHashes: nullifiers, asset: "0x0000000000000000000000000000000000000000", withdrawnValue: 0n, caller: "0x000000000000000000000000000000000000beef" }, block, tx);
        return tx;
    }

    ragequit(commitment: bigint, nullifier: bigint, label: bigint): Hex {
        const block = this.newBlock();
        const t = this.timestamps.get(block)!;
        const tx = this.tx();
        this.nullifiers.set(nullifier, t);
        this.insertLeaves([this.hasher.nullifierLeaf(nullifier, t)], block, tx);
        this.emit(POOL, POOL_EVENTS, "Ragequit", { ragequitter: "0x000000000000000000000000000000000000c0de", asset: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", value: 5n, commitment, nullifierHash: nullifier, label }, block, tx);
        return tx;
    }

    register(account: Hex, nk: bigint, digest: bigint, viewingKey: Hex): void {
        const block = this.newBlock();
        const t = this.timestamps.get(block)!;
        const tx = this.tx();
        const leaf = this.hasher.authLeaf(account, nk, digest);
        const oldRoot = rootOf(this.ksTree);
        this.ksTree.insert(leaf);
        const newRoot = rootOf(this.ksTree);
        this.emit(KEYSTORE, KEYSTORE_EVENTS, "RootSuperseded", { _oldRoot: oldRoot, _newRoot: newRoot, _oldRootValidUntil: oldRoot === 0n ? 0n : t + 3600n }, block, tx);
        this.emit(KEYSTORE, KEYSTORE_EVENTS, "LeafInserted", { _newLeaf: leaf, _root: newRoot, _leafIndex: BigInt(this.ksTree.size - 1) }, block, tx);
        this.emit(KEYSTORE, KEYSTORE_EVENTS, "AuthPolicySet", { _account: account, _nullifyingKeyHash: nk, _authDigest: digest }, block, tx);
        this.nullifyingKeys.set(account.toLowerCase(), nk);
        this.authDigests.set(account.toLowerCase(), digest);
        const tx2 = this.tx();
        const old = this.viewingKeys.get(account.toLowerCase()) ?? (`0x${"0".repeat(64)}` as Hex);
        this.emit(KEYSTORE, KEYSTORE_EVENTS, "ViewingKeySet", { _account: account, _oldViewingKey: old, _newViewingKey: viewingKey }, block, tx2);
        this.viewingKeys.set(account.toLowerCase(), viewingKey.toLowerCase() as Hex);
    }

    updateAuth(account: Hex, newDigest: bigint): void {
        const block = this.newBlock();
        const t = this.timestamps.get(block)!;
        const tx = this.tx();
        const nk = this.nullifyingKeys.get(account.toLowerCase())!;
        const oldDigest = this.authDigests.get(account.toLowerCase())!;
        const oldLeaf = this.hasher.authLeaf(account, nk, oldDigest);
        const newLeaf = this.hasher.authLeaf(account, nk, newDigest);
        const index = this.ksTree.indexOf(oldLeaf);
        const oldRoot = rootOf(this.ksTree);
        this.ksTree.update(index, newLeaf);
        const newRoot = rootOf(this.ksTree);
        this.emit(KEYSTORE, KEYSTORE_EVENTS, "RootSuperseded", { _oldRoot: oldRoot, _newRoot: newRoot, _oldRootValidUntil: t + 3600n }, block, tx);
        this.emit(KEYSTORE, KEYSTORE_EVENTS, "LeafUpdated", { _newLeaf: newLeaf, _root: newRoot, _leafIndex: BigInt(index) }, block, tx);
        this.emit(KEYSTORE, KEYSTORE_EVENTS, "AuthPolicyUpdated", { _account: account, _oldAuthDigest: oldDigest, _authDigest: newDigest }, block, tx);
        this.authDigests.set(account.toLowerCase(), newDigest);
    }

    rotateViewingKey(account: Hex, newViewingKey: Hex): void {
        const block = this.newBlock();
        const tx = this.tx();
        const old = this.viewingKeys.get(account.toLowerCase()) ?? (`0x${"0".repeat(64)}` as Hex);
        this.emit(KEYSTORE, KEYSTORE_EVENTS, "ViewingKeySet", { _account: account, _oldViewingKey: old, _newViewingKey: newViewingKey }, block, tx);
        this.viewingKeys.set(account.toLowerCase(), newViewingKey.toLowerCase() as Hex);
    }

    poolRoot(): bigint {
        return rootOf(this.poolTree);
    }

    keystoreRoot(): bigint {
        return rootOf(this.ksTree);
    }

    /** EIP-1193 request handler (subset of JSON-RPC the mirror and the SDK interactor use). */
    async request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
        const p = (params ?? []) as unknown[];
        this.requests.push({ method, params: p });
        switch (method) {
            case "eth_chainId":
                return "0x61";
            case "eth_blockNumber":
                return numberToHex(this.head);
            case "eth_getBlockByNumber": {
                const tag = p[0] as string;
                const n = tag === "latest" || tag === "finalized" ? this.head : BigInt(tag);
                const t = this.timestamps.get(n) ?? 1_700_000_000n + n * 3n;
                const ts = this.lieAboutTimestamp ? this.lieAboutTimestamp(n, t) : t;
                return {
                    number: numberToHex(n),
                    hash: keccak256(toHex(`block-${n}`)),
                    parentHash: keccak256(toHex(`block-${n - 1n}`)),
                    timestamp: numberToHex(ts),
                    nonce: "0x0000000000000000",
                    difficulty: "0x0",
                    gasLimit: "0x1c9c380",
                    gasUsed: "0x0",
                    miner: "0x0000000000000000000000000000000000000000",
                    extraData: "0x",
                    logsBloom: `0x${"0".repeat(512)}`,
                    transactionsRoot: keccak256("0x00"),
                    stateRoot: keccak256("0x01"),
                    receiptsRoot: keccak256("0x02"),
                    sha3Uncles: keccak256("0x03"),
                    size: "0x0",
                    totalDifficulty: "0x0",
                    transactions: [],
                    uncles: [],
                    mixHash: keccak256("0x04"),
                    baseFeePerGas: "0x0",
                };
            }
            case "eth_getLogs": {
                const f = p[0] as { address?: string; fromBlock?: string; toBlock?: string; topics?: (Hex | Hex[] | null)[] };
                const from = f.fromBlock === undefined ? 0n : BigInt(f.fromBlock);
                const to = f.toBlock === undefined || f.toBlock === "latest" ? this.head : BigInt(f.toBlock);
                if (to > this.head) throw Object.assign(new Error("block range extends beyond current head block"), { code: -32602 });
                const t0 = f.topics?.[0];
                const t0s = t0 === undefined || t0 === null ? undefined : new Set((Array.isArray(t0) ? t0 : [t0]).map((x) => x.toLowerCase()));
                const limit = this.hideLogsAfter;
                return this.logs
                    .filter((l) => (!f.address || l.address === f.address.toLowerCase()) && l.blockNumber >= from && l.blockNumber <= to)
                    .filter((l) => !t0s || t0s.has(l.topics[0]!.toLowerCase()))
                    .filter((l) => limit === undefined || l.blockNumber <= limit)
                    .map((l) => ({
                        address: l.address,
                        topics: l.topics,
                        data: l.data,
                        blockNumber: numberToHex(l.blockNumber),
                        transactionHash: l.transactionHash,
                        logIndex: numberToHex(l.logIndex),
                        blockHash: keccak256(toHex(`block-${l.blockNumber}`)),
                        transactionIndex: "0x0",
                        removed: false,
                    }));
            }
            case "eth_call": {
                const call = p[0] as { to: string; data: Hex };
                const { functionName, args } = decodeFunctionData({ abi: READ_ABI, data: call.data });
                const a = (args ?? []) as readonly unknown[];
                const result = (() => {
                    switch (functionName) {
                        case "commitments":
                            return this.commitments.get(a[0] as bigint) ?? 0n;
                        case "spentNullifiers":
                            return this.nullifiers.get(a[0] as bigint) ?? 0n;
                        case "nullifyingKeys":
                            return this.nullifyingKeys.get((a[0] as string).toLowerCase()) ?? 0n;
                        case "viewingKeys":
                            return this.viewingKeys.get((a[0] as string).toLowerCase()) ?? (`0x${"0".repeat(64)}` as Hex);
                        case "currentRootIndex":
                            return this.poolRoots.length === 0 ? ROOT_HISTORY - 1 : (this.poolRoots.length - 1) % ROOT_HISTORY;
                        case "roots": {
                            const i = Number(a[0] as bigint);
                            const len = this.poolRoots.length;
                            for (let k = len - 1; k >= 0 && k > len - 1 - ROOT_HISTORY; k--) if (k % ROOT_HISTORY === i) return this.poolRoots[k]!;
                            return 0n;
                        }
                        case "currentRoot":
                            return rootOf(this.ksTree);
                        case "latestASPRoot":
                            return 0n;
                        case "rootHistorySize":
                            return ROOT_HISTORY;
                        case "isKnownRoot": {
                            const r = a[0] as bigint;
                            return r !== 0n && this.poolRoots.slice(-ROOT_HISTORY).includes(r);
                        }
                    }
                })();
                return encodeFunctionResult({ abi: READ_ABI, functionName, result } as never);
            }
            case "eth_getTransactionReceipt":
                return null;
            default:
                throw new Error(`fake chain: unsupported ${method}`);
        }
    }

    transport() {
        return custom({ request: (args) => this.request(args as never) });
    }
}
