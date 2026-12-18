// ASP event snapshots (`GET /:chainId/public/event-snapshot/payload`, parsed by the SDK into
// `EventSnapshot`) checked row by row against the mirrored chain data, and built from it.
//
// The snapshot is the ASP's word; the mirror's data is the chain's word, verified against the
// on-chain roots. A snapshot that disagrees (a row the chain does not have, a different leaf,
// root, block or timestamp, or a missing row the ASP did not report as dropped) is tampered.
import { bigintToHex, type EventSnapshot } from "@0xbow/privacy-pools-v2-sdk";
import type { Hex } from "viem";

import type { KeystoreState, PoolState } from "./state.js";

/** `blockTimestamp` is unix seconds as a string on some rows and ISO-8601 on others. */
export function parseSnapshotTimestamp(value: string | null | undefined): bigint | undefined {
    if (value === null || value === undefined) return undefined;
    if (/^\d+$/.test(value)) return BigInt(value);
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? BigInt(Math.floor(ms / 1000)) : undefined;
}

/** block → timestamp from every snapshot row that carries both (candidates only; leaf hashes decide). */
export function snapshotTimestamps(snapshot: EventSnapshot): Map<bigint, bigint> {
    const out = new Map<bigint, bigint>();
    const rows: { blockNumber: Hex | null; blockTimestamp: string | null }[] = [
        ...snapshot.deposits,
        ...snapshot.transacts,
        ...snapshot.ragequits,
        ...snapshot.leaves,
    ];
    for (const row of rows) {
        const t = parseSnapshotTimestamp(row.blockTimestamp);
        if (row.blockNumber === null || t === undefined) continue;
        out.set(BigInt(row.blockNumber), t);
    }
    return out;
}

const reqHex = (a: string | null | undefined, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
const reqNum = (a: Hex | string | null | undefined, b: bigint) => {
    if (a === null || a === undefined || a === "") return false;
    try {
        return BigInt(a) === b;
    } catch {
        return false;
    }
};
const isValidNonZeroAddress = (a: string | null | undefined) =>
    typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && a.toLowerCase() !== "0x0000000000000000000000000000000000000000";

export interface SnapshotCheckInput {
    chainId: number;
    pool: PoolState;
    keystore: KeystoreState;
    /** block → timestamp the mirror verified */
    timestamps: ReadonlyMap<bigint, bigint>;
    syncedTo: bigint;
    /** optional Entrypoint address; when a deposit's PoolVault caller is Entrypoint, ASP depositAddress may be the EOA depositor */
    entrypoint?: Hex;
}

/** Findings (empty = consistent). The mirror must be synced to at least the snapshot block. */
export function checkSnapshot(snapshot: EventSnapshot, input: SnapshotCheckInput): string[] {
    const { pool, keystore, timestamps } = input;
    const entrypointLower = input.entrypoint?.toLowerCase();
    const findings: string[] = [];
    const add = (s: string) => {
        if (findings.length < 50) findings.push(s);
    };
    if (snapshot.chainId === null || snapshot.chainId === undefined || BigInt(snapshot.chainId) !== BigInt(input.chainId)) {
        add(`snapshot chain ${String(snapshot.chainId)} is not ${input.chainId}`);
    }
    if (snapshot.snapshotBlockNumber === null || snapshot.snapshotBlockNumber === undefined) {
        add("snapshot is missing snapshotBlockNumber");
        return findings;
    }
    const S = BigInt(snapshot.snapshotBlockNumber);
    if (S > input.syncedTo) add(`snapshot block ${S} is ahead of the mirrored chain (${input.syncedTo})`);
    const upTo = <T extends { blockNumber: bigint }>(xs: readonly T[]) => xs.filter((x) => x.blockNumber <= S);

    // Reject any snapshot declaring dropped rows: incomplete snapshots must never bypass completeness checks.
    const drops = (snapshot.drops ?? {}) as Record<string, unknown>;
    for (const [category, flag] of Object.entries(drops)) {
        if (flag) add(`snapshot declares dropped ${category}; incomplete snapshots are rejected`);
    }

    const tsOk = (row: { blockTimestamp: string | null }, block: bigint, requirePresent = true) => {
        const claimed = parseSnapshotTimestamp(row.blockTimestamp);
        const actual = timestamps.get(block);
        if (actual === undefined) return true;
        if (claimed === undefined) return !requirePresent;
        return claimed === actual;
    };

    // State-tree leaves (bijection by leafIndex; null required fields are findings)
    const leafRows = new Set<number>();
    for (const row of snapshot.leaves) {
        if (row.leafIndex === null || row.leafIndex === undefined || row.leaf === null || row.leaf === undefined) {
            add("snapshot leaf row is missing leafIndex or leaf");
            continue;
        }
        const index = Number(BigInt(row.leafIndex));
        if (leafRows.has(index)) {
            add(`snapshot contains duplicate state leaf index ${index}`);
            continue;
        }
        leafRows.add(index);
        const batch = pool.batches.find((b) => index >= b.startIndex && index < b.startIndex + b.leaves.length);
        if (!batch || batch.blockNumber > S) {
            add(`snapshot leaf ${index} is not on chain at block ${S}`);
            continue;
        }
        if (!reqNum(row.leaf, batch.leaves[index - batch.startIndex]!)) add(`snapshot leaf ${index} differs from the chain`);
        if (!reqNum(row.root, batch.root)) add(`snapshot root for leaf ${index} differs from the chain`);
        if (!reqNum(row.blockNumber, batch.blockNumber)) add(`snapshot block for leaf ${index} differs from the chain`);
        if (!tsOk(row, batch.blockNumber)) add(`snapshot timestamp for leaf ${index} differs from the chain`);
    }
    const chainLeaves = upTo(pool.batches).reduce((n, b) => n + b.leaves.length, 0);
    if (leafRows.size !== chainLeaves || snapshot.leaves.length !== chainLeaves) {
        add(`snapshot has ${leafRows.size} unique (${snapshot.leaves.length} total) state leaves, chain has ${chainLeaves} by block ${S}`);
    }

    // Deposits (bijection by outputCommitment + economic & attribution fields)
    const deposits = upTo(pool.deposits);
    const seenDeposits = new Set<bigint>();
    for (const row of snapshot.deposits) {
        if (row.outputCommitment === null || row.outputCommitment === undefined) {
            add("snapshot deposit row is missing outputCommitment");
            continue;
        }
        const c = BigInt(row.outputCommitment);
        if (seenDeposits.has(c)) {
            add(`snapshot contains duplicate deposit ${bigintToHex(c)}`);
            continue;
        }
        seenDeposits.add(c);
        const d = deposits.find((x) => x.commitment === c);
        if (!d) {
            add(`snapshot deposit ${bigintToHex(c)} is not on chain at block ${S}`);
            continue;
        }
        if (!reqNum(row.blockNumber, d.blockNumber) || !reqHex(row.txHash, d.transactionHash)) {
            add(`snapshot deposit ${bigintToHex(c)} block/tx differs`);
        }
        if (!reqNum(row.depositedValue, d.value)) add(`snapshot deposit ${bigintToHex(c)} depositedValue differs`);
        if (!reqHex(row.asset, d.asset)) add(`snapshot deposit ${bigintToHex(c)} asset differs`);
        const isViaEntrypoint = entrypointLower !== undefined && d.caller.toLowerCase() === entrypointLower;
        if (isViaEntrypoint) {
            if (!isValidNonZeroAddress(row.depositAddress)) add(`snapshot deposit ${bigintToHex(c)} depositAddress is missing or invalid`);
        } else if (!reqHex(row.depositAddress, d.caller)) {
            add(`snapshot deposit ${bigintToHex(c)} depositAddress differs`);
        }
        if (!tsOk(row, d.blockNumber)) add(`snapshot deposit ${bigintToHex(c)} timestamp differs`);
    }
    if (seenDeposits.size !== deposits.length || snapshot.deposits.length !== deposits.length) {
        add(`snapshot has ${seenDeposits.size} unique (${snapshot.deposits.length} total) deposits, chain has ${deposits.length} by block ${S}`);
    }

    // Transacts (bijection by index in chain transacts + economic & caller fields)
    const transacts = upTo(pool.transacts);
    const matchedTransacts = new Set<number>();
    for (const row of snapshot.transacts) {
        if (!Array.isArray(row.outputCommitments) || !Array.isArray(row.nullifierHashes)) {
            add("snapshot transact row is missing outputCommitments or nullifierHashes");
            continue;
        }
        const outs = row.outputCommitments.map((x) => BigInt(x));
        const nulls = row.nullifierHashes.map((x) => BigInt(x));
        const matchIdx = transacts.findIndex(
            (x, idx) =>
                !matchedTransacts.has(idx) &&
                reqHex(row.txHash, x.transactionHash) &&
                x.outputCommitments.length === outs.length &&
                x.outputCommitments.every((c, i) => c === outs[i]) &&
                x.nullifierHashes.length === nulls.length &&
                x.nullifierHashes.every((n, i) => n === nulls[i]),
        );
        if (matchIdx === -1) {
            add(`snapshot transact ${row.txHash ?? "?"} is duplicated or does not match a transact on chain at block ${S}`);
            continue;
        }
        matchedTransacts.add(matchIdx);
        const t = transacts[matchIdx]!;
        if (!reqNum(row.blockNumber, t.blockNumber)) add(`snapshot transact ${row.txHash ?? "?"} block differs`);
        if (!reqNum(row.withdrawnValue, t.withdrawnValue)) add(`snapshot transact ${row.txHash ?? "?"} withdrawnValue differs`);
        if (!reqHex(row.asset, t.asset)) add(`snapshot transact ${row.txHash ?? "?"} asset differs`);
        if (!reqHex(row.caller, t.caller)) add(`snapshot transact ${row.txHash ?? "?"} caller differs`);
        if (!tsOk(row, t.blockNumber)) add(`snapshot transact ${row.txHash ?? "?"} timestamp differs`);
    }
    if (matchedTransacts.size !== transacts.length || snapshot.transacts.length !== transacts.length) {
        add(`snapshot has ${matchedTransacts.size} unique (${snapshot.transacts.length} total) transacts, chain has ${transacts.length} by block ${S}`);
    }

    // Ragequits (bijection by commitment + economic & attribution fields)
    const ragequits = upTo(pool.ragequits);
    const seenRagequits = new Set<bigint>();
    for (const row of snapshot.ragequits) {
        if (row.commitment === null || row.commitment === undefined) {
            add("snapshot ragequit row is missing commitment");
            continue;
        }
        const c = BigInt(row.commitment);
        if (seenRagequits.has(c)) {
            add(`snapshot contains duplicate ragequit ${bigintToHex(c)}`);
            continue;
        }
        seenRagequits.add(c);
        const r = ragequits.find((x) => x.commitment === c);
        if (!r) {
            add(`snapshot ragequit of ${bigintToHex(c)} is not on chain at block ${S}`);
            continue;
        }
        if (!reqNum(row.nullifierHash, r.nullifierHash) || !reqNum(row.label, r.label)) {
            add(`snapshot ragequit of ${bigintToHex(c)} nullifier/label differs`);
        }
        if (!reqNum(row.blockNumber, r.blockNumber) || !reqHex(row.txHash, r.transactionHash)) {
            add(`snapshot ragequit of ${bigintToHex(c)} block/tx differs`);
        }
        if (!reqNum(row.withdrawnValue, r.value)) add(`snapshot ragequit of ${bigintToHex(c)} withdrawnValue differs`);
        if (!reqHex(row.asset, r.asset)) add(`snapshot ragequit of ${bigintToHex(c)} asset differs`);
        if (!reqHex(row.ragequitter, r.ragequitter)) add(`snapshot ragequit of ${bigintToHex(c)} ragequitter differs`);
        if (!tsOk(row, r.blockNumber)) add(`snapshot ragequit of ${bigintToHex(c)} timestamp differs`);
    }
    if (seenRagequits.size !== ragequits.length || snapshot.ragequits.length !== ragequits.length) {
        add(`snapshot has ${seenRagequits.size} unique (${snapshot.ragequits.length} total) ragequits, chain has ${ragequits.length} by block ${S}`);
    }

    // Keystore leaves (bijection by index in chain ksEvents; null required fields are findings)
    const ksEvents = upTo(keystore.leafEvents);
    const matchedKs = new Set<number>();
    for (const row of snapshot.keystoreLeaves) {
        if (row.leafIndex === null || row.leafIndex === undefined || row.leaf === null || row.leaf === undefined) {
            add("snapshot keystore leaf row is missing leafIndex or leaf");
            continue;
        }
        const index = Number(BigInt(row.leafIndex));
        const leaf = BigInt(row.leaf);
        const matchIdx = ksEvents.findIndex(
            (e, idx) =>
                !matchedKs.has(idx) &&
                e.index === index &&
                e.leaf === leaf &&
                reqNum(row.root, e.root) &&
                reqNum(row.blockNumber, e.blockNumber),
        );
        if (matchIdx === -1) {
            add(`snapshot keystore leaf ${index} is duplicated or does not match a keystore event on chain at block ${S}`);
            continue;
        }
        matchedKs.add(matchIdx);
    }
    if (matchedKs.size !== ksEvents.length || snapshot.keystoreLeaves.length !== ksEvents.length) {
        add(`snapshot has ${matchedKs.size} unique (${snapshot.keystoreLeaves.length} total) keystore leaf events, chain has ${ksEvents.length} by block ${S}`);
    }
    return findings;
}

/** A snapshot of the mirrored chain data up to `toBlock`, in the SDK's parsed `EventSnapshot` shape. */
export function buildSnapshot(input: SnapshotCheckInput, toBlock: bigint): EventSnapshot {
    const { pool, keystore, timestamps } = input;
    const ts = (b: bigint) => (timestamps.get(b) ?? null)?.toString() ?? null;
    const upTo = <T extends { blockNumber: bigint }>(xs: readonly T[]) => xs.filter((x) => x.blockNumber <= toBlock);
    return {
        chainId: bigintToHex(BigInt(input.chainId)),
        snapshotBlockNumber: bigintToHex(toBlock),
        generatedAt: new Date().toISOString(),
        deposits: upTo(pool.deposits).map((d) => ({
            txHash: d.transactionHash,
            logIndex: null,
            depositAddress: d.caller,
            outputCommitment: bigintToHex(d.commitment),
            depositedValue: bigintToHex(d.value),
            fee: null,
            blockNumber: bigintToHex(d.blockNumber),
            blockTimestamp: ts(d.blockNumber),
            asset: d.asset,
        })),
        transacts: upTo(pool.transacts).map((t) => ({
            txHash: t.transactionHash,
            logIndex: null,
            outputCommitments: t.outputCommitments.map((c) => bigintToHex(c)),
            nullifierHashes: t.nullifierHashes.map((n) => bigintToHex(n)),
            caller: t.caller,
            withdrawnValue: bigintToHex(t.withdrawnValue),
            encryptedPayload: null,
            blockNumber: bigintToHex(t.blockNumber),
            blockTimestamp: ts(t.blockNumber),
            asset: t.asset,
        })),
        ragequits: upTo(pool.ragequits).map((r) => ({
            txHash: r.transactionHash,
            logIndex: null,
            ragequitter: r.ragequitter,
            withdrawnValue: bigintToHex(r.value),
            commitment: bigintToHex(r.commitment),
            nullifierHash: bigintToHex(r.nullifierHash),
            label: bigintToHex(r.label),
            blockNumber: bigintToHex(r.blockNumber),
            blockTimestamp: ts(r.blockNumber),
            asset: r.asset,
        })),
        leaves: upTo(pool.batches).flatMap((b) =>
            b.leaves.map((leaf, i) => ({
                leaf: bigintToHex(leaf),
                leafIndex: bigintToHex(BigInt(b.startIndex + i)),
                root: bigintToHex(b.root),
                blockNumber: bigintToHex(b.blockNumber),
                blockTimestamp: ts(b.blockNumber),
                eventType: "LeavesInserted",
            })),
        ),
        keystoreLeaves: upTo(keystore.leafEvents).map((e) => ({
            leaf: bigintToHex(e.leaf),
            leafIndex: bigintToHex(BigInt(e.index)),
            root: bigintToHex(e.root),
            blockNumber: bigintToHex(e.blockNumber),
            blockTimestamp: null,
            eventType: e.type,
        })),
    } as EventSnapshot;
}
