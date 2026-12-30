// Public views of the index: the event snapshot and the note-events pages.
import { matchEntrypointDeposit } from "./asp.js";
import type { Config } from "./config.js";
import type { IndexStore, Row } from "./index-store.js";

type Kind<K extends Row["k"]> = Extract<Row, { k: K }>;

/** Largest multiple of `epoch` that is <= `block`. */
export function floorToEpoch(block: number, epoch: number): number {
    return Math.floor(block / epoch) * epoch;
}

/**
 * The snapshot covers everything up to `snapshotBlockNumber` and nothing past it. The block is the
 * indexed head rounded down to an epoch (never below the deployment block, which is trivially
 * covered: nothing exists before the contracts do).
 */
export function snapshotBlock(config: Config, index: IndexStore): number {
    const aligned = floorToEpoch(index.cursor, config.epochBlocks);
    return Math.max(aligned, config.deployment.deploymentBlock);
}

export function buildSnapshot(config: Config, index: IndexStore): Record<string, unknown> {
    const upTo = snapshotBlock(config, index);
    const rows = index.rows.filter((r) => r.b <= upTo);
    const ts = (b: number): string => String(index.timestampOf(b));
    const iso = (b: number): string => new Date(index.timestampOf(b) * 1000).toISOString();

    const rowsByTx = new Map<string, Row[]>();
    const typeByTx = new Map<string, string>();
    for (const r of rows) {
        const list = rowsByTx.get(r.tx);
        if (list) list.push(r);
        else rowsByTx.set(r.tx, [r]);
        if (r.k === "deposit") typeByTx.set(r.tx, "deposit");
        if (r.k === "transact" && !typeByTx.has(r.tx)) typeByTx.set(r.tx, "transact");
        if (r.k === "ragequit") typeByTx.set(r.tx, "ragequit");
    }

    const deposits = rows.filter((r): r is Kind<"deposit"> => r.k === "deposit").map((r) => {
        const sameTx = [...(rowsByTx.get(r.tx) ?? [])].sort((a, b) => a.li - b.li);
        const entry = matchEntrypointDeposit(sameTx, r);
        return {
            txHash: r.tx,
            logIndex: r.li,
            depositAddress: entry?.depositor ?? r.caller,
            outputCommitment: r.commitment,
            depositedValue: r.value,
            fee: entry?.fee ?? "0",
            blockNumber: String(r.b),
            blockTimestamp: ts(r.b),
            asset: r.asset,
        };
    });
    const transacts = rows.filter((r): r is Kind<"transact"> => r.k === "transact").map((r) => ({
        txHash: r.tx,
        logIndex: r.li,
        outputCommitments: r.commitments,
        nullifierHashes: r.nullifiers,
        caller: r.caller,
        withdrawnValue: r.withdrawn,
        encryptedPayload: null,
        blockNumber: String(r.b),
        blockTimestamp: ts(r.b),
        asset: r.asset,
    }));
    const ragequits = rows.filter((r): r is Kind<"ragequit"> => r.k === "ragequit").map((r) => ({
        txHash: r.tx,
        logIndex: r.li,
        ragequitter: r.ragequitter,
        withdrawnValue: r.value,
        commitment: r.commitment,
        nullifierHash: r.nullifier,
        label: r.label,
        blockNumber: String(r.b),
        blockTimestamp: ts(r.b),
        asset: r.asset,
    }));
    const leaves = rows
        .filter((r): r is Kind<"leaves"> => r.k === "leaves")
        .flatMap((r) =>
            r.leaves.map((leaf, i) => ({
                leaf,
                leafIndex: (BigInt(r.start) + BigInt(i)).toString(),
                root: r.root,
                blockNumber: String(r.b),
                blockTimestamp: ts(r.b),
                eventType: typeByTx.get(r.tx) ?? "leaf",
            })),
        );
    const keystoreLeaves = rows.filter((r): r is Kind<"kleaf"> => r.k === "kleaf").map((r) => ({
        leaf: r.leaf,
        leafIndex: r.index,
        root: r.root,
        blockNumber: String(r.b),
        blockTimestamp: iso(r.b),
        eventType: r.updated ? "LeafUpdated" : "LeafInserted",
    }));

    const notes = buildNoteEvents(index, undefined, upTo).events;

    return {
        chainId: String(config.deployment.chainId),
        snapshotBlockNumber: String(upTo),
        generatedAt: new Date().toISOString(),
        deposits,
        transacts,
        ragequits,
        leaves,
        keystoreLeaves,
        notes,
    };
}

export interface NoteEventsPage {
    events: { blockNumber: string; txHash: string; hint: string; ephemeralPubKey: string; encryptedPayload: string }[];
    lastSyncedBlock: string;
}

/** Note events with `since <= block <= until` (either bound may be absent). */
export function buildNoteEvents(index: IndexStore, since?: number, until?: number): NoteEventsPage {
    const events: NoteEventsPage["events"] = [];
    for (const r of index.rows) {
        if (r.k !== "note") continue;
        if (since !== undefined && r.b < since) continue;
        if (until !== undefined && r.b > until) continue;
        const hex = r.data.slice(2);
        if (hex.length <= 64) continue; // too short to hold a payload after the 32-byte public key
        events.push({
            blockNumber: String(r.b),
            txHash: r.tx,
            hint: r.hint,
            ephemeralPubKey: `0x${hex.slice(0, 64)}`,
            encryptedPayload: `0x${hex.slice(64)}`,
        });
    }
    return { events, lastSyncedBlock: `0x${index.cursor.toString(16)}` };
}
