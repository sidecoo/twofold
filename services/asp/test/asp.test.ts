import { MerkleService, PoseidonHashService, bigintToHex } from "@0xbow/privacy-pools-v2-sdk";
import { x25519 } from "@noble/curves/ed25519.js";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { IndexStore } from "../src/index-store.js";
import { StateStore } from "../src/state.js";
import { addChunk, depositRows, makeAsp, makeFixture } from "./helpers.js";

const GOOD = "0x1111111111111111111111111111111111111111";
const BAD = "0x2222222222222222222222222222222222222222";

async function rootOf(leaves: string[]): Promise<bigint> {
    const merkle = new MerkleService({ hashService: await PoseidonHashService.create() });
    return BigInt(await merkle.computeRoot(leaves.map((l) => bigintToHex(BigInt(l)))));
}

describe("ASP batches", () => {
    it("decrypts deposits, applies R1-R3, publishes one root per batch, sorts leaves inside a batch", async () => {
        const fx = makeFixture({ DENYLIST: BAD });
        const { asp, index, store, published } = await makeAsp(fx);

        const a = await depositRows(fx, { block: 1010, depositor: GOOD, value: 5000n });
        const b = await depositRows(fx, { block: 1011, depositor: GOOD, value: 6000n });
        const denied = await depositRows(fx, { block: 1012, depositor: BAD, value: 5000n });
        const small = await depositRows(fx, { block: 1013, depositor: GOOD, value: 999n });
        const young = await depositRows(fx, { block: 1090, depositor: GOOD, value: 5000n });
        const stranger = await depositRows(fx, { block: 1014, depositor: GOOD, value: 5000n, encryptTo: ("0x" + Buffer.from(x25519.getPublicKey(randomBytes(32))).toString("hex")) as `0x${string}` });
        addChunk(asp, index, [...a.rows, ...b.rows, ...denied.rows, ...small.rows, ...young.rows, ...stranger.rows], 1095);
        expect(store.state.pending).toHaveLength(5);
        expect(store.state.ignored).toBe(1); // not encrypted to this ASP

        fx.head.value = 1100; // young has 11 confirmations
        const result = await asp.runBatch("2026-12-19T00:00:00.000Z");
        expect(result).toMatchObject({ approved: 2, rejected: 2, deferred: 1 });

        const expected = [a.leaf, b.leaf].sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : 1));
        expect(store.state.leaves).toEqual(expected);
        expect(published).toEqual([await rootOf(expected)]);
        expect(store.state.publishedRoot).toBe((await rootOf(expected)).toString());
        expect(store.state.pending.map((p) => p.leaf)).toEqual([young.leaf]);

        const log = store.log();
        const decisions = log.filter((r) => r.t === "decision");
        expect(decisions.map((d) => `${d.decision}:${d.rule}`).sort()).toEqual(["approved:R1,R2,R3", "approved:R1,R2,R3", "rejected:R2", "rejected:R3"]);
        // leaf hashes only: nothing in the log names a depositor, commitment, label or block
        const text = JSON.stringify(log);
        for (const secret of [GOOD, BAD, a.label, denied.label]) expect(text).not.toContain(secret.toLowerCase().replace(/^0x/, ""));
        expect(text).not.toContain('"depositor"');
        expect(log.find((r) => r.t === "batch")).toMatchObject({ batch: 1, approved: 2, rejected: 2, deferred: 1, leafCount: 2 });

        // the deferred deposit joins the next batch; leaves already published keep their positions
        fx.head.value = 1200;
        await asp.runBatch("2026-12-19T06:00:00.000Z");
        expect(store.state.leaves).toEqual([...expected, young.leaf]);
        expect(published).toHaveLength(2);
        expect(store.state.batchSeq).toBe(2);
    });

    it("an empty batch changes nothing and publishes nothing", async () => {
        const fx = makeFixture();
        const { asp, store, published } = await makeAsp(fx);
        await asp.runBatch("2026-12-19T00:00:00.000Z");
        expect(published).toEqual([]);
        expect(store.state.publishedRoot).toBe("0");
        expect(store.log()).toEqual([]);
    });

    it("restart keeps leaves, root, pending queue and decision log", async () => {
        const fx = makeFixture();
        const first = await makeAsp(fx);
        const a = await depositRows(fx, { block: 1010, depositor: GOOD, value: 5000n });
        const later = await depositRows(fx, { block: 1095, depositor: GOOD, value: 5000n });
        addChunk(first.asp, first.index, [...a.rows, ...later.rows], 1099);
        await first.asp.runBatch("2026-12-19T00:00:00.000Z");
        const before = JSON.parse(JSON.stringify(first.store.state));

        const index = new IndexStore(fx.config.dataDir, fx.config.deployment.deploymentBlock);
        const store = new StateStore(fx.config.dataDir, fx.config.deployment.deploymentBlock);
        expect(store.state).toEqual(before);
        expect(index.cursor).toBe(1099);
        expect(store.state.leaves).toEqual([a.leaf]);
        expect(store.state.pending.map((p) => p.leaf)).toEqual([later.leaf]);
        expect(store.log().filter((r) => r.t === "decision")).toHaveLength(1);
    });

    it("a batch interrupted after the decision but before the commit is finished on restart without double logging", async () => {
        const fx = makeFixture();
        const first = await makeAsp(fx);
        const a = await depositRows(fx, { block: 1010, depositor: GOOD, value: 5000n });
        addChunk(first.asp, first.index, a.rows, 1020);
        // crash window: state holds the in-flight batch, the root is already on chain, the log is written
        const root = await rootOf([a.leaf]);
        const originalCommit = (first.asp as unknown as { commit: (i: unknown) => void }).commit.bind(first.asp);
        (first.asp as unknown as { commit: (i: unknown) => void }).commit = (inflight) => {
            // append the log like commit would, then die before the state is committed
            first.store.append([...(inflight as { decisions: never[] }).decisions, (inflight as { summary: never }).summary]);
            throw new Error("crash");
        };
        await expect(first.asp.runBatch("2026-12-19T00:00:00.000Z")).rejects.toThrow("crash");
        expect(first.store.state.inflight).not.toBeNull();

        const second = await makeAsp(fx);
        (second.asp as unknown as { latestRoot: () => Promise<bigint> }).latestRoot = async () => root;
        await second.asp.finishInflight();
        expect(second.store.state.leaves).toEqual([a.leaf]);
        expect(second.store.state.inflight).toBeNull();
        expect(second.store.log().filter((r) => r.t === "batch")).toHaveLength(1);
        expect(second.store.log().filter((r) => r.t === "decision")).toHaveLength(1);
        void originalCommit;
    });

    it("an in-flight batch whose root never reached the chain is dropped and redone", async () => {
        const fx = makeFixture();
        const first = await makeAsp(fx);
        const a = await depositRows(fx, { block: 1010, depositor: GOOD, value: 5000n });
        addChunk(first.asp, first.index, a.rows, 1020);
        first.asp.publisher = async () => {
            throw new Error("rpc down");
        };
        await expect(first.asp.runBatch("2026-12-19T00:00:00.000Z")).rejects.toThrow("rpc down");
        expect(first.store.state.leaves).toEqual([]);

        const second = await makeAsp(fx);
        await second.asp.runBatch("2026-12-19T06:00:00.000Z");
        expect(second.store.state.leaves).toEqual([a.leaf]);
        expect(second.published).toHaveLength(1);
    });
});
