// Upstream recorder: judges every JSON-RPC request that leaves through the mirror's upstream.
//
// It wraps a viem transport, so it sees the wire requests (method + params), not the SDK calls.
// A request is a violation when it is
//   - an eth_call of a "local" or "user" selector (commitments, spentNullifiers, nullifyingKeys,
//     viewingKeys, owner allowance, note amounts, swap calldata) or of an unknown selector with
//     arguments;
//   - an eth_getLogs without `address`, with topic filters beyond topic0, with a block hash, or
//     with a range that is not epoch-aligned (fromBlock % E = 0; toBlock "latest" or ≡ E-1);
//   - any other method than block number / chain id / block by number / receipts;
//   - any request whose params contain a registered user value (commitment, nullifier, owner or
//     recipient address, viewing key), whatever the method.
// Receipt reads by hash are the listed submission exception (SPEC G4) and are reported apart.
import type { Hex, Transport } from "viem";

import { isAlignedEnd, isAlignedStart } from "./epoch.js";
import { ChainMirrorError } from "./errors.js";
import { classifyRead, ruleOf } from "./policy.js";

export type Verdict = "global" | "bulk" | "submission" | "violation";

export interface RecordedRequest {
    seq: number;
    method: string;
    verdict: Verdict;
    reason?: string;
    /** short, value-free description (selector name, address, range) */
    what: string;
    params: unknown[];
}

export class UpstreamPrivacyViolation extends ChainMirrorError {
    constructor(message: string) {
        super("UpstreamPrivacyViolation", message);
    }
}

const GLOBAL_METHODS = new Set(["eth_blockNumber", "eth_chainId", "net_version", "eth_getBlockByNumber"]);
const SUBMISSION_METHODS = new Set(["eth_getTransactionReceipt", "eth_getTransactionByHash"]);

function normalizeValue(v: string | bigint): string[] {
    if (typeof v === "bigint") {
        const minimal = v.toString(16);
        return minimal.length >= 16 ? [minimal.padStart(64, "0"), minimal] : [minimal.padStart(64, "0")];
    }
    const h = v.toLowerCase().replace(/^0x/, "");
    if (h.length === 40) return [h];
    const minimal = h.replace(/^0+/, "");
    return minimal.length >= 16 ? [h.padStart(64, "0"), minimal] : [h.padStart(64, "0")];
}

const stringify = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `0x${x.toString(16)}` : x)).toLowerCase();

export function judgeRequest(method: string, params: unknown[], epochBlocks: bigint, sensitive: ReadonlySet<string>): { verdict: Verdict; reason?: string; what: string } {
    let verdict: Verdict;
    let reason: string | undefined;
    let what: string = method;
    if (method === "eth_call") {
        const call = (params[0] ?? {}) as { to?: string; data?: string; input?: string };
        const data = (call.data ?? call.input ?? "0x").toLowerCase();
        const selector = data.slice(0, 10) as Hex;
        const cls = classifyRead(selector, data.length > 10);
        const name = ruleOf(selector)?.signature ?? selector;
        what = `eth_call ${name} @${call.to ?? "?"}`;
        verdict = cls === "global" ? "global" : "violation";
        if (cls === "local") reason = `targeted read ${name}`;
        if (cls === "user") reason = `wallet-derived read ${name}`;
    } else if (method === "eth_getLogs") {
        const f = (params[0] ?? {}) as { address?: unknown; topics?: unknown[]; fromBlock?: string; toBlock?: string; blockHash?: string };
        what = `eth_getLogs @${Array.isArray(f.address) ? f.address.join(",") : String(f.address)} ${f.fromBlock}..${f.toBlock ?? "latest"}`;
        verdict = "bulk";
        if (!f.address || (Array.isArray(f.address) && f.address.length === 0)) reason = "eth_getLogs without address";
        else if (f.blockHash) reason = "eth_getLogs by block hash";
        else if (f.topics && f.topics.slice(1).some((t) => t !== null && t !== undefined)) reason = "eth_getLogs with topic filters beyond topic0";
        else if (!f.fromBlock || !/^0x[0-9a-f]+$/i.test(f.fromBlock) || !isAlignedStart(BigInt(f.fromBlock), epochBlocks)) reason = `fromBlock ${f.fromBlock} not epoch-aligned`;
        else if (f.toBlock !== undefined && f.toBlock !== "latest" && !(/^0x[0-9a-f]+$/i.test(f.toBlock) && isAlignedEnd(BigInt(f.toBlock), epochBlocks)))
            reason = `toBlock ${f.toBlock} not epoch-aligned`;
        if (reason) verdict = "violation";
    } else if (GLOBAL_METHODS.has(method)) {
        verdict = "global";
    } else if (SUBMISSION_METHODS.has(method)) {
        verdict = "submission";
    } else {
        verdict = "violation";
        reason = `method ${method} is not a bulk or global read`;
    }
    if (sensitive.size) {
        const text = stringify(params);
        for (const value of sensitive) {
            if (text.includes(value)) {
                verdict = "violation";
                reason = `request carries a registered user value (${method})`;
                break;
            }
        }
    }
    return { verdict, reason, what };
}

export class UpstreamRecorder {
    readonly requests: RecordedRequest[] = [];
    private readonly sensitive = new Set<string>();
    private seq = 0;

    constructor(readonly options: { epochBlocks: bigint; failFast?: boolean }) {}

    /** Registers values that must never appear in an upstream request (bigints as field elements, hex addresses/keys). */
    addSensitive(...values: (string | bigint)[]): void {
        for (const v of values) for (const n of normalizeValue(v)) this.sensitive.add(n);
    }

    get sensitiveCount(): number {
        return this.sensitive.size;
    }

    check(method: string, params: unknown[]): RecordedRequest {
        const judged = judgeRequest(method, params, this.options.epochBlocks, this.sensitive);
        const record: RecordedRequest = { seq: ++this.seq, method, params, ...judged };
        this.requests.push(record);
        if (record.verdict === "violation" && this.options.failFast) {
            throw new UpstreamPrivacyViolation(`upstream request #${record.seq} refused: ${record.reason} (${record.what})`);
        }
        return record;
    }

    /** Re-judges every recorded request against the final set of user values. */
    recheck(): RecordedRequest[] {
        return this.requests
            .map((r) => ({ ...r, ...judgeRequest(r.method, r.params, this.options.epochBlocks, this.sensitive) }))
            .filter((r) => r.verdict === "violation");
    }

    violations(): RecordedRequest[] {
        return this.requests.filter((r) => r.verdict === "violation");
    }

    /** Counts by verdict and by value-free description (no params). */
    summary(): { byVerdict: Record<string, number>; byWhat: Record<string, number> } {
        const byVerdict: Record<string, number> = {};
        const byWhat: Record<string, number> = {};
        for (const r of this.requests) {
            byVerdict[r.verdict] = (byVerdict[r.verdict] ?? 0) + 1;
            const key = r.method === "eth_getLogs" ? r.what.replace(/ 0x[0-9a-f]+\.\.(0x[0-9a-f]+|latest)$/i, " <aligned range>") : r.what;
            byWhat[`${r.verdict} ${key}`] = (byWhat[`${r.verdict} ${key}`] ?? 0) + 1;
        }
        return { byVerdict, byWhat };
    }

    /** Wraps a viem transport: every request is judged before it is sent. */
    transport(inner: Transport): Transport {
        return ((opts: Parameters<Transport>[0]) => {
            const t = inner(opts);
            return {
                ...t,
                request: async (args: { method: string; params?: unknown }) => {
                    this.check(args.method, (args.params as unknown[]) ?? []);
                    return t.request(args as never);
                },
            };
        }) as unknown as Transport;
    }
}
