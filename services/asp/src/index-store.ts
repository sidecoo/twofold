// Persistent index of the pool's public events (chain 97). Append-only JSONL: one line per synced
// chunk, with `headBlockHash` per chunk for reorg detection and rollback. A torn last line (crash
// mid-write) is ignored on load and re-synced.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Row =
    | { k: "note"; b: number; li: number; tx: string; hint: string; data: string }
    | { k: "deposit"; b: number; li: number; tx: string; commitment: string; asset: string; value: string; caller: string }
    | { k: "entry"; b: number; li: number; tx: string; asset: string; depositor: string; value: string; fee: string }
    | { k: "transact"; b: number; li: number; tx: string; commitments: string[]; nullifiers: string[]; asset: string; withdrawn: string; caller: string }
    | { k: "ragequit"; b: number; li: number; tx: string; ragequitter: string; asset: string; value: string; commitment: string; nullifier: string; label: string }
    | { k: "leaves"; b: number; li: number; tx: string; leaves: string[]; root: string; start: string }
    | { k: "kleaf"; b: number; li: number; tx: string; leaf: string; root: string; index: string; updated: boolean }
    | { k: "label"; b: number; li: number; tx: string; ciphertext: string };

export interface ChunkRecord {
    from: number;
    to: number;
    rows: Row[];
    /** Block timestamps (unix seconds) for the blocks that carry rows. */
    ts: Record<string, number>;
    /** Hash of block `to` at the time this chunk was indexed, used to detect chain reorganisations. */
    headBlockHash?: string;
}

export class IndexStore {
    readonly rows: Row[] = [];
    readonly timestamps = new Map<number, number>();
    /** Rows by transaction hash, for the deposit / registry join. */
    readonly byTx = new Map<string, Row[]>();
    /** Highest block fully indexed, or `start - 1` when nothing is. */
    cursor: number;
    /** Block hash of `cursor` from the latest chunk (undefined when empty or legacy chunk). */
    headBlockHash: string | undefined;
    private readonly chunks: ChunkRecord[] = [];
    private readonly deploymentBlock: number;
    private readonly file: string;

    constructor(dataDir: string, deploymentBlock: number) {
        mkdirSync(dataDir, { recursive: true });
        this.file = join(dataDir, "events.jsonl");
        this.deploymentBlock = deploymentBlock;
        this.cursor = deploymentBlock - 1;
        if (existsSync(this.file)) this.load();
    }

    private load(): void {
        const text = readFileSync(this.file, "utf8");
        for (const line of text.split("\n")) {
            if (!line) continue;
            let chunk: ChunkRecord;
            try {
                chunk = JSON.parse(line) as ChunkRecord;
            } catch {
                break; // torn tail: stop, the next sync re-reads from the cursor
            }
            if (chunk.from !== this.cursor + 1) continue;
            this.apply(chunk);
        }
    }

    private apply(chunk: ChunkRecord): void {
        this.chunks.push(chunk);
        for (const row of chunk.rows) {
            this.rows.push(row);
            const list = this.byTx.get(row.tx);
            if (list) list.push(row);
            else this.byTx.set(row.tx, [row]);
        }
        for (const [block, ts] of Object.entries(chunk.ts)) this.timestamps.set(Number(block), ts);
        this.cursor = chunk.to;
        this.headBlockHash = chunk.headBlockHash;
    }

    append(chunk: ChunkRecord): void {
        appendFileSync(this.file, JSON.stringify(chunk) + "\n");
        this.apply(chunk);
    }

    /**
     * Drops the most recently appended chunk (e.g. after a detected reorg), rebuilds in-memory
     * indexes and atomically rewrites `events.jsonl`. Returns the new cursor.
     */
    rollbackLastChunk(): number {
        if (this.chunks.length === 0) return this.cursor;
        const surviving = this.chunks.slice(0, -1);
        this.chunks.length = 0;
        this.rows.length = 0;
        this.timestamps.clear();
        this.byTx.clear();
        this.cursor = this.deploymentBlock - 1;
        this.headBlockHash = undefined;
        for (const chunk of surviving) this.apply(chunk);
        const tmp = `${this.file}.tmp`;
        writeFileSync(tmp, surviving.map((c) => JSON.stringify(c)).join("\n") + (surviving.length ? "\n" : ""));
        renameSync(tmp, this.file);
        return this.cursor;
    }

    timestampOf(block: number): number {
        return this.timestamps.get(block) ?? 0;
    }
}
