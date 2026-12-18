// Persistent ASP state: the association set, the pending queue and the decision log.
// asp-state.json is replaced atomically (write temp, rename); decisions.jsonl is append-only.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A deposit seen on chain whose leaf is not decided yet. Holds no label and no commitment. */
export interface PendingEntry {
    leaf: string; // decimal
    block: number;
    depositor: string;
    asset: string;
    value: string; // decimal
}

export interface DecisionRecord {
    t: "decision";
    batch: number;
    batchTime: string;
    leaf: string; // decimal leaf hash only
    decision: "approved" | "rejected";
    rule: string;
}

export interface BatchRecord {
    t: "batch";
    batch: number;
    batchTime: string;
    approved: number;
    rejected: number;
    deferred: number;
    ignored: number;
    leafCount: number;
    root: string; // decimal, root published after this batch
    demo: boolean;
}

export type LogRecord = DecisionRecord | BatchRecord;

export interface Inflight {
    batch: number;
    batchTime: string;
    slot: string;
    /** Set when the batch needs a root update before it is final. */
    publish: boolean;
    newLeaves: string[];
    root: string;
    decisions: DecisionRecord[];
    summary: BatchRecord;
    txId?: string;
}

export interface AspStateFile {
    v: 1;
    leaves: string[];
    publishedRoot: string;
    pending: PendingEntry[];
    /** Label events at or below this block are already queued. */
    processedBlock: number;
    batchSeq: number;
    lastSlot: string | null;
    ignored: number;
    inflight: Inflight | null;
}

export class StateStore {
    state: AspStateFile;
    private readonly stateFile: string;
    private readonly logFile: string;

    constructor(dataDir: string, deploymentBlock: number) {
        mkdirSync(dataDir, { recursive: true });
        this.stateFile = join(dataDir, "asp-state.json");
        this.logFile = join(dataDir, "decisions.jsonl");
        this.state = existsSync(this.stateFile)
            ? (JSON.parse(readFileSync(this.stateFile, "utf8")) as AspStateFile)
            : {
                  v: 1,
                  leaves: [],
                  publishedRoot: "0",
                  pending: [],
                  processedBlock: deploymentBlock - 1,
                  batchSeq: 0,
                  lastSlot: null,
                  ignored: 0,
                  inflight: null,
              };
    }

    save(): void {
        const tmp = `${this.stateFile}.tmp`;
        writeFileSync(tmp, JSON.stringify(this.state));
        renameSync(tmp, this.stateFile);
    }

    log(): LogRecord[] {
        if (!existsSync(this.logFile)) return [];
        const out: LogRecord[] = [];
        for (const line of readFileSync(this.logFile, "utf8").split("\n")) {
            if (!line) continue;
            try {
                out.push(JSON.parse(line) as LogRecord);
            } catch {
                break;
            }
        }
        return out;
    }

    hasBatch(batch: number): boolean {
        return this.log().some((r) => r.t === "batch" && r.batch === batch);
    }

    append(records: LogRecord[]): void {
        appendFileSync(this.logFile, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    }
}
