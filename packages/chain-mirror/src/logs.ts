// Raw log form the mirror stores, and the conversions around it.
//
// The mirror keeps each event as its raw (topics, data) pair, so a local answer to the SDK's
// `getLogs` is decoded by the same viem code path (`parseEventLogs` with the caller's own ABI) that
// `ViemRPCInteractor.getLogs` runs on an RPC response: same args object, same event name.
import {
    decodeEventLog,
    encodeAbiParameters,
    encodeEventTopics,
    numberToHex,
    parseEventLogs,
    toEventSelector,
    type Abi,
    type AbiEvent,
    type Hex,
    type Log,
} from "viem";

import type { DecodedEventLog } from "@0xbow/privacy-pools-v2-sdk";

export interface RawLog {
    blockNumber: bigint;
    transactionHash: Hex;
    topics: [Hex, ...Hex[]];
    data: Hex;
}

/**
 * Re-encodes a log decoded by an `IRPCInteractor` (event name + named args) into its raw form.
 * Lossless for the Privacy Pools events: every indexed parameter is a static type, and Solidity
 * emits canonical ABI encodings.
 */
export function encodeRawLog(events: readonly AbiEvent[], log: DecodedEventLog): RawLog {
    const event = events.find((e) => e.name === log.eventName);
    if (!event) throw new Error(`log ${log.transactionHash} has event ${String(log.eventName)} outside the mirrored ABI`);
    const args = log.args as Record<string, unknown>;
    for (const input of event.inputs) {
        if (!input.name || !(input.name in args)) throw new Error(`log ${log.transactionHash} ${event.name} is missing argument ${input.name}`);
        if (input.indexed && (input.type === "string" || input.type === "bytes" || input.type.endsWith("]") || input.type === "tuple")) {
            throw new Error(`indexed dynamic parameter ${event.name}.${input.name} cannot be re-encoded`);
        }
    }
    const topics = encodeEventTopics({ abi: [event] as Abi, eventName: event.name, args } as never) as Hex[];
    const nonIndexed = event.inputs.filter((i) => !i.indexed);
    const data = encodeAbiParameters(nonIndexed, nonIndexed.map((i) => args[i.name!]));
    if (!log.blockNumber || !log.transactionHash) throw new Error(`log of ${event.name} has no block number or tx hash`);
    return { blockNumber: BigInt(log.blockNumber), transactionHash: log.transactionHash as Hex, topics: topics as [Hex, ...Hex[]], data };
}

/** Decodes a stored log with the mirror's own ABI (internal state building). */
export function decodeRawLog(events: readonly AbiEvent[], log: RawLog): { eventName: string; args: Record<string, unknown> } {
    const decoded = decodeEventLog({ abi: events as Abi, topics: log.topics, data: log.data, strict: true });
    return { eventName: decoded.eventName as unknown as string, args: decoded.args as unknown as Record<string, unknown> };
}

/**
 * The local answer to `IRPCInteractor.getLogs` for `events`: the same decode viem's `getLogs`
 * applies to an RPC response (`parseEventLogs`, non-strict), mapped to the SDK's
 * `DecodedEventLog` shape exactly as `ViemRPCInteractor.getLogs` maps it.
 */
export function answerLogs(events: readonly AbiEvent[], logs: readonly RawLog[], address: Hex): DecodedEventLog[] {
    const wanted = new Set(events.map((e) => toEventSelector(e)));
    const candidates = logs
        .filter((l) => wanted.has(l.topics[0]))
        .map(
            (l, i) =>
                ({
                    address,
                    blockHash: null,
                    blockNumber: l.blockNumber,
                    data: l.data,
                    logIndex: i,
                    transactionHash: l.transactionHash,
                    transactionIndex: null,
                    removed: false,
                    topics: l.topics,
                }) as unknown as Log,
        );
    const parsed = parseEventLogs({ abi: events as Abi, logs: candidates, strict: false });
    return parsed.map((log) => ({
        eventName: log.eventName as string,
        args: log.args as Record<string, unknown>,
        blockNumber: numberToHex(log.blockNumber!),
        transactionHash: log.transactionHash!,
    }));
}

/** First index in `logs` (sorted by block) whose block is ≥ `block`. */
export function lowerBound(logs: readonly RawLog[], block: bigint): number {
    let lo = 0;
    let hi = logs.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (logs[mid]!.blockNumber < block) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/** Logs with `from ≤ block ≤ to` (either bound optional). */
export function sliceByBlock(logs: readonly RawLog[], from: bigint | undefined, to: bigint | undefined): RawLog[] {
    const start = from === undefined ? 0 : lowerBound(logs, from);
    const end = to === undefined ? logs.length : lowerBound(logs, to + 1n);
    return logs.slice(start, end);
}

export function sameRawLog(a: RawLog, b: RawLog): boolean {
    return (
        a.blockNumber === b.blockNumber &&
        a.transactionHash.toLowerCase() === b.transactionHash.toLowerCase() &&
        a.data.toLowerCase() === b.data.toLowerCase() &&
        a.topics.length === b.topics.length &&
        a.topics.every((t, i) => t.toLowerCase() === b.topics[i]!.toLowerCase())
    );
}
