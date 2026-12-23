import type { EventSnapshot } from "@0xbow/privacy-pools-v2-sdk";
import { describe, expect, it } from "vitest";
import { MirrorVerificationFailed } from "../src/errors.js";
import { createHasher } from "../src/hash.js";
import { PoolState } from "../src/state.js";

async function buildValidSnapshot(): Promise<EventSnapshot> {
    const hasher = await createHasher();
    const depCommitment = 111111n;
    const depTs = 1766100000n;
    const depLeaf = hasher.commitmentLeaf(depCommitment, depTs);

    const outCommitment = 222222n;
    const spentNullifier = 333333n;
    const txTs = 1766100600n;
    const outLeaf = hasher.commitmentLeaf(outCommitment, txTs);
    const nullLeaf = hasher.nullifierLeaf(spentNullifier, txTs);

    const tree = hasher.tree();
    tree.insertMany([depLeaf]);
    const root1 = tree.root;
    tree.insertMany([outLeaf, nullLeaf]);
    const root2 = tree.root;

    return {
        chainId: "0x38",
        snapshotBlockNumber: "0x100",
        generatedAt: "2026-12-23T16:00:00.000Z",
        deposits: [
            {
                txHash: "0x1111111111111111111111111111111111111111111111111111111111111111",
                logIndex: 0,
                depositAddress: "0x0000000000000000000000000000000000000001",
                outputCommitment: `0x${depCommitment.toString(16)}`,
                depositedValue: "0x470de4df820000",
                fee: "0x0",
                blockNumber: "0x64",
                blockTimestamp: depTs.toString(),
                asset: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
            },
        ],
        transacts: [
            {
                txHash: "0x2222222222222222222222222222222222222222222222222222222222222222",
                logIndex: 1,
                outputCommitments: [`0x${outCommitment.toString(16)}`],
                nullifierHashes: [`0x${spentNullifier.toString(16)}`],
                caller: "0x0000000000000000000000000000000000000002",
                withdrawnValue: "0x4679e8d3f20000",
                encryptedPayload: null,
                blockNumber: "0xc8",
                blockTimestamp: txTs.toString(),
                asset: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
            },
        ],
        ragequits: [],
        leaves: [
            { leaf: `0x${depLeaf.toString(16)}`, leafIndex: "0x0", root: `0x${root1.toString(16)}`, blockNumber: "0x64", blockTimestamp: depTs.toString(), eventType: "LeavesInserted" },
            { leaf: `0x${outLeaf.toString(16)}`, leafIndex: "0x1", root: `0x${root2.toString(16)}`, blockNumber: "0xc8", blockTimestamp: txTs.toString(), eventType: "LeavesInserted" },
            { leaf: `0x${nullLeaf.toString(16)}`, leafIndex: "0x2", root: `0x${root2.toString(16)}`, blockNumber: "0xc8", blockTimestamp: txTs.toString(), eventType: "LeavesInserted" },
        ],
        keystoreLeaves: [],
    } as EventSnapshot;
}

describe("PoolState.seedFromSnapshot cryptographic leaf bijection", () => {
    it("accepts a snapshot whose deposits/transacts/ragequits form a 100% bijection with verified LeanIMT leaves", async () => {
        const hasher = await createHasher();
        const snap = await buildValidSnapshot();
        const pool = new PoolState(hasher);
        pool.seedFromSnapshot(snap);
        expect(pool.tree.size).toBe(3);
        expect(pool.commitments.has(111111n)).toBe(true);
        expect(pool.commitments.has(222222n)).toBe(true);
        expect(pool.nullifiers.has(333333n)).toBe(true);
    });

    it("rejects (fail-closed) a snapshot where ASP fabricates a fake spent nullifier", async () => {
        const hasher = await createHasher();
        const snap = await buildValidSnapshot();
        snap.transacts[0]!.nullifierHashes.push("0xdeadbeef");
        const pool = new PoolState(hasher);
        expect(() => pool.seedFromSnapshot(snap)).toThrow(MirrorVerificationFailed);
    });

    it("rejects (fail-closed) a snapshot where ASP omits a real spent nullifier", async () => {
        const hasher = await createHasher();
        const snap = await buildValidSnapshot();
        snap.transacts[0]!.nullifierHashes = [];
        const pool = new PoolState(hasher);
        expect(() => pool.seedFromSnapshot(snap)).toThrow(MirrorVerificationFailed);
    });
});
