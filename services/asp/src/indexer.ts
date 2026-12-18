// Reads pool, entrypoint, registry and keystore events from the RPC into the persistent index.
import { decodeEventLog, type Address, type Log, type PublicClient } from "viem";

import { ASP_REGISTRY_EVENTS, ENTRYPOINT_EVENTS, KEYSTORE_EVENTS, POOL_VAULT_EVENTS } from "./abis.js";
import type { Config } from "./config.js";
import type { ChunkRecord, IndexStore, Row } from "./index-store.js";

type Abi = typeof POOL_VAULT_EVENTS | typeof ENTRYPOINT_EVENTS | typeof ASP_REGISTRY_EVENTS | typeof KEYSTORE_EVENTS;

export class Indexer {
    private readonly abiByAddress = new Map<string, Abi>();
    private readonly addresses: Address[];
    private timer: NodeJS.Timeout | undefined;
    private syncing: Promise<void> | undefined;
    /** Set by `sync` so `/health` can show it; never contains request data. */
    head = 0;
    lastError: string | undefined;

    constructor(
        private readonly config: Config,
        private readonly client: PublicClient,
        readonly store: IndexStore,
        /** Called after each chunk is persisted. */
        private readonly onChunk: (chunk: ChunkRecord) => void,
        /** Called when a block-hash mismatch triggers a reorg rollback. */
        private readonly onReorg?: (newCursor: number) => void,
    ) {
        const c = config.deployment.contracts;
        this.abiByAddress.set(c.poolVault.toLowerCase(), POOL_VAULT_EVENTS);
        this.abiByAddress.set(c.entrypoint.toLowerCase(), ENTRYPOINT_EVENTS);
        this.abiByAddress.set(c.aspRegistry.toLowerCase(), ASP_REGISTRY_EVENTS);
        this.abiByAddress.set(c.keystore.toLowerCase(), KEYSTORE_EVENTS);
        this.addresses = [c.poolVault, c.entrypoint, c.aspRegistry, c.keystore];
    }

    /** Syncs until the index is `indexConfirmations` behind the head. Concurrent calls share one run. */
    sync(): Promise<void> {
        this.syncing ??= this.run().finally(() => {
            this.syncing = undefined;
        });
        return this.syncing;
    }

    start(): void {
        const tick = (): void => {
            this.sync()
                .then(() => {
                    this.lastError = undefined;
                })
                .catch((error: unknown) => {
                    this.lastError = error instanceof Error ? error.message : String(error);
                    console.error(`[asp] index sync failed: ${this.lastError}`);
                })
                .finally(() => {
                    this.timer = setTimeout(tick, this.config.indexIntervalMs);
                });
        };
        tick();
    }

    stop(): void {
        if (this.timer) clearTimeout(this.timer);
    }

    private async run(): Promise<void> {
        this.head = Number(await this.client.getBlockNumber());
        await this.checkChainContinuity();
        const target = this.head - this.config.indexConfirmations;
        while (this.store.cursor < target) {
            const from = this.store.cursor + 1;
            const to = Math.min(target, from + this.config.logsChunk - 1);
            const logs = await this.client.getLogs({
                address: this.addresses,
                fromBlock: BigInt(from),
                toBlock: BigInt(to),
            });
            const rows = this.decodeLogs(logs);
            const ts: Record<string, number> = {};
            let headBlockHash: string | undefined;
            const blocks = [...new Set([...rows.map((r) => r.b), to])];
            for (let i = 0; i < blocks.length; i += 8) {
                await Promise.all(
                    blocks.slice(i, i + 8).map(async (b) => {
                        const block = await this.client.getBlock({ blockNumber: BigInt(b) });
                        if (rows.some((r) => r.b === b)) ts[String(b)] = Number(block.timestamp);
                        if (b === to && typeof block.hash === "string") headBlockHash = block.hash.toLowerCase();
                    }),
                );
            }
            const chunk: ChunkRecord = { from, to, rows, ts, ...(headBlockHash ? { headBlockHash } : {}) };
            this.store.append(chunk);
            this.onChunk(chunk);
        }
    }

    /**
     * Checks that the chain still has the same block hash at `store.cursor`; if a reorg replaced
     * that block, rolls back persisted chunks until continuity is restored.
     */
    private async checkChainContinuity(): Promise<void> {
        let rolledBack = false;
        while (this.store.cursor >= this.config.deployment.deploymentBlock && this.store.headBlockHash) {
            if (this.store.cursor > this.head) {
                this.store.rollbackLastChunk();
                rolledBack = true;
                continue;
            }
            const block = await this.client.getBlock({ blockNumber: BigInt(this.store.cursor) });
            const chainHash = typeof block.hash === "string" ? block.hash.toLowerCase() : undefined;
            if (!chainHash || chainHash === this.store.headBlockHash.toLowerCase()) break;
            this.store.rollbackLastChunk();
            rolledBack = true;
        }
        if (rolledBack) this.onReorg?.(this.store.cursor);
    }

    private decodeLogs(logs: Log[]): Row[] {
        const rows: Row[] = [];
        const sorted = [...logs].sort((a, b) =>
            a.blockNumber === b.blockNumber ? Number(a.logIndex) - Number(b.logIndex) : Number(a.blockNumber! - b.blockNumber!),
        );
        for (const log of sorted) {
            const abi = this.abiByAddress.get(log.address.toLowerCase());
            if (!abi || log.blockNumber === null || log.logIndex === null || log.transactionHash === null) continue;
            let decoded: { eventName: string; args: Record<string, unknown> };
            try {
                decoded = decodeEventLog({ abi, data: log.data, topics: log.topics as [`0x${string}`, ...`0x${string}`[]] }) as never;
            } catch {
                continue; // an event this index does not use
            }
            const base = { b: Number(log.blockNumber), li: Number(log.logIndex), tx: log.transactionHash };
            const a = decoded.args;
            const s = (v: unknown): string => String(v);
            switch (decoded.eventName) {
                case "Note":
                    rows.push({ k: "note", ...base, hint: s(a.hint), data: s(a.data) });
                    break;
                case "Deposited":
                    if (log.address.toLowerCase() === this.config.deployment.contracts.entrypoint.toLowerCase()) {
                        rows.push({ k: "entry", ...base, asset: s(a._asset), depositor: s(a._depositor), value: s(a._value), fee: s(a._fee) });
                    } else {
                        rows.push({ k: "deposit", ...base, commitment: s(a.outputCommitment), asset: s(a.asset), value: s(a.depositedValue), caller: s(a.caller) });
                    }
                    break;
                case "Transacted":
                    rows.push({
                        k: "transact",
                        ...base,
                        commitments: (a.outputCommitments as bigint[]).map(s),
                        nullifiers: (a.nullifierHashes as bigint[]).map(s),
                        asset: s(a.asset),
                        withdrawn: s(a.withdrawnValue),
                        caller: s(a.caller),
                    });
                    break;
                case "Ragequit":
                    rows.push({ k: "ragequit", ...base, ragequitter: s(a.ragequitter), asset: s(a.asset), value: s(a.value), commitment: s(a.commitment), nullifier: s(a.nullifierHash), label: s(a.label) });
                    break;
                case "LeavesInserted":
                    rows.push({ k: "leaves", ...base, leaves: (a._newLeaves as bigint[]).map(s), root: s(a._root), start: s(a._startIndex) });
                    break;
                case "LeafInserted":
                case "LeafUpdated":
                    rows.push({ k: "kleaf", ...base, leaf: s(a._newLeaf), root: s(a._root), index: s(a._leafIndex), updated: decoded.eventName === "LeafUpdated" });
                    break;
                case "LabelRegistered":
                    rows.push({ k: "label", ...base, ciphertext: s(a._ciphertext) });
                    break;
            }
        }
        return rows;
    }
}
