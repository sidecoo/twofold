// Rules v1 (SPEC 10.1). One place so /rules and the batch evaluation cannot drift apart.
import type { Config } from "./config.js";
import type { PendingEntry } from "./state.js";

export const RULES_VERSION = "v1";

export interface RuleInfo {
    id: string;
    text: string;
}

export function ruleList(config: Config): RuleInfo[] {
    return [
        { id: "R1", text: `The deposit has at least ${config.minConfirmations} confirmations when the batch runs.` },
        { id: "R2", text: "The depositor address is not on the published denylist." },
        { id: "R3", text: "The deposited amount is at least the pool minimum for its asset." },
    ];
}

export type Verdict = { kind: "defer" } | { kind: "approve" } | { kind: "reject"; rule: "R2" | "R3" };

/**
 * @param head Chain head at batch time.
 * @param minAmount Pool minimum for the entry's asset.
 */
export function evaluate(entry: PendingEntry, config: Config, head: number, minAmount: bigint): Verdict {
    if (head - entry.block + 1 < config.minConfirmations) return { kind: "defer" };
    if (config.denylist.includes(entry.depositor.toLowerCase())) return { kind: "reject", rule: "R2" };
    if (BigInt(entry.value) < minAmount) return { kind: "reject", rule: "R3" };
    return { kind: "approve" };
}
