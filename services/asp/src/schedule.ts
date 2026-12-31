// Batch slots: fixed UTC times (every 6 h), a labelled 10-minute demo mode, or manual (test harness).
import type { Asp, BatchResult } from "./asp.js";
import type { Config } from "./config.js";
import type { Indexer } from "./indexer.js";

/** The most recent slot at or before `now`. */
export function slotAtOrBefore(config: Config, now: Date): Date {
    if (config.batchMode === "demo" || config.batchMode === "testnet-fast") {
        const step = config.demoIntervalSeconds * 1000;
        return new Date(Math.floor(now.getTime() / step) * step);
    }
    if (config.batchMode === "scheduled") {
        const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
        let best = day - 86_400_000 + config.batchUtcHours.at(-1)! * 3_600_000;
        for (const h of config.batchUtcHours) {
            const t = day + h * 3_600_000;
            if (t <= now.getTime()) best = t;
        }
        return new Date(best);
    }
    // manual: stamped with the minute it ran
    return new Date(Math.floor(now.getTime() / 60_000) * 60_000);
}

export function nextSlot(config: Config, now: Date): Date {
    if (config.batchMode === "demo" || config.batchMode === "testnet-fast") {
        const step = config.demoIntervalSeconds * 1000;
        return new Date((Math.floor(now.getTime() / step) + 1) * step);
    }
    const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    for (const h of config.batchUtcHours) {
        const t = day + h * 3_600_000;
        if (t > now.getTime()) return new Date(t);
    }
    return new Date(day + 86_400_000 + config.batchUtcHours[0]! * 3_600_000);
}

export function currentSlotInfo(config: Config): Record<string, unknown> {
    return config.batchMode === "demo" || config.batchMode === "testnet-fast"
        ? { label: `Testnet fast batches (${config.demoIntervalSeconds / 60} min)` }
        : {};
}

export class Scheduler {
    private timer: NodeJS.Timeout | undefined;
    private stopped = false;

    constructor(
        private readonly config: Config,
        private readonly asp: Asp,
        private readonly indexer: Indexer,
        private readonly log: (line: string) => void,
    ) {}

    /** Runs a batch stamped with the current slot (manual harness and tests). */
    async runNow(only?: Set<string>): Promise<BatchResult> {
        await this.indexer.sync();
        return this.asp.runBatch(slotAtOrBefore(this.config, new Date()).toISOString(), only);
    }

    async start(): Promise<void> {
        if (this.config.batchMode === "manual") return;
        // Catch up one batch if a slot passed while the service was down.
        const due = slotAtOrBefore(this.config, new Date()).toISOString();
        if (this.asp.store.state.lastSlot !== due) await this.fire(due);
        this.arm();
    }

    stop(): void {
        this.stopped = true;
        if (this.timer) clearTimeout(this.timer);
    }

    private arm(): void {
        if (this.stopped) return;
        const at = nextSlot(this.config, new Date());
        // setTimeout caps near 24.8 days; slots are at most a day apart.
        this.timer = setTimeout(() => {
            void this.fire(at.toISOString()).finally(() => this.arm());
        }, Math.max(0, at.getTime() - Date.now()) + 50);
    }

    private async fire(slot: string): Promise<void> {
        try {
            await this.indexer.sync();
            await this.asp.runBatch(slot);
        } catch (error) {
            this.log(`batch ${slot} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
