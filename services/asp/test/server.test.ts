import { HTTPClient, HttpASPDataProvider } from "@0xbow/privacy-pools-v2-sdk";
import { describe, expect, it } from "vitest";

import { Indexer } from "../src/indexer.js";
import { Scheduler } from "../src/schedule.js";
import { AspServer } from "../src/server.js";
import { addChunk, depositRows, makeAsp, makeFixture, stubClient } from "./helpers.js";

const GOOD = "0x1111111111111111111111111111111111111111";
const ENTRYPOINT = "0x03Fd87856Ee08E65852182877f667586E392bF6B";

async function boot(extra: Record<string, string> = {}) {
    const fx = makeFixture({ ASP_HOST: "127.0.0.1", ...extra });
    const { asp, index, store, published } = await makeAsp(fx);
    const indexer = new Indexer(fx.config, stubClient(fx), index, () => {});
    const scheduler = new Scheduler(fx.config, asp, indexer, () => {});
    const server = new AspServer(fx.config, asp, indexer, scheduler, () => {});
    await server.listen();
    const base = `http://127.0.0.1:${server.port}`;
    return { fx, asp, index, store, published, server, base, close: () => server.close() };
}

describe("ASP HTTP surface", () => {
    it("serves root, leaves, public key, rules, decisions, health", async () => {
        const t = await boot();
        const a = await depositRows(t.fx, { block: 1010, depositor: GOOD, value: 5000n });
        addChunk(t.asp, t.index, a.rows, 1020);
        await t.asp.runBatch("2026-12-19T00:00:00.000Z");

        const get = async (path: string) => (await fetch(`${t.base}${path}`)).json() as Promise<any>;
        expect((await get(`/association-set/root?chainId=97&entrypoint=${ENTRYPOINT}`)).root).toBe(t.store.state.publishedRoot);
        expect((await get("/association-set/leaves")).leaves).toEqual([a.leaf]);
        expect((await get("/public-key")).publicKey).toBe(t.fx.aspPublicKey);
        const rules = await get("/rules");
        expect(rules).toMatchObject({ version: "v1", epochBlocks: 100, parameters: { minConfirmations: 15 }, batch: { mode: "manual", demo: false } });
        expect(rules.rules.map((r: { id: string }) => r.id)).toEqual(["R1", "R2", "R3"]);
        const decisions = await get("/decisions");
        expect(decisions.decisions).toEqual([{ batch: 1, batchTime: "2026-12-19T00:00:00.000Z", leaf: a.leaf, decision: "approved", rule: "R1,R2,R3" }]);
        expect((await get("/health")).status).toBe("ok");
        await t.close();
    });

    it("/labels/:n/status is 404, unknown routes and POSTs are 404, wrong chain or entrypoint is refused", async () => {
        const t = await boot();
        expect((await fetch(`${t.base}/labels/12345/status`)).status).toBe(404);
        expect((await fetch(`${t.base}/nope`)).status).toBe(404);
        expect((await fetch(`${t.base}/association-set/root`, { method: "POST" })).status).toBe(404);
        expect((await fetch(`${t.base}/admin/state`)).status).toBe(404); // admin is off by default
        expect((await fetch(`${t.base}/98/public/note-events`)).status).toBe(404);
        expect((await fetch(`${t.base}/association-set/root?chainId=1`)).status).toBe(400);
        expect((await fetch(`${t.base}/association-set/root?entrypoint=0x0000000000000000000000000000000000000001`)).status).toBe(400);
        await t.close();
    });

    it("note-events: 400 unless since and until are since a multiple of the epoch size and until+1 a multiple (inclusive whole epochs)", async () => {
        const t = await boot();
        const base = `${t.base}/97/public/note-events`;
        expect((await fetch(`${base}?since=1000&until=1099`)).status).toBe(200);
        expect((await fetch(`${base}?since=1001&until=1099`)).status).toBe(400);
        expect((await fetch(`${base}?since=1000&until=1100`)).status).toBe(400);
        expect((await fetch(`${base}?since=abc`)).status).toBe(400);
        expect((await fetch(`${base}?since=-100`)).status).toBe(400);
        expect((await fetch(`${base}`)).status).toBe(200); // no bounds: nothing narrower than the whole stream
        await t.close();
    });

    it("note-events and the snapshot parse with the SDK's own provider", async () => {
        const t = await boot();
        const noteData = "0x" + "11".repeat(32) + "22".repeat(80);
        const rows = [
            { k: "note" as const, b: 1050, li: 0, tx: "0x" + "aa".repeat(32), hint: "0x" + "cd".repeat(32), data: noteData },
            { k: "note" as const, b: 1250, li: 0, tx: "0x" + "bb".repeat(32), hint: "0x" + "ce".repeat(32), data: noteData },
            { k: "deposit" as const, b: 1050, li: 1, tx: "0x" + "aa".repeat(32), commitment: "123456789", asset: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", value: "5000", caller: ENTRYPOINT },
            { k: "leaves" as const, b: 1050, li: 2, tx: "0x" + "aa".repeat(32), leaves: ["77", "78"], root: "99", start: "4" },
            { k: "ragequit" as const, b: 1050, li: 3, tx: "0x" + "cc".repeat(32), ragequitter: GOOD, asset: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", value: "1", commitment: "5", nullifier: "6", label: "7" },
            { k: "transact" as const, b: 1050, li: 4, tx: "0x" + "dd".repeat(32), commitments: ["8", "9"], nullifiers: ["10", "11"], asset: "0x0000000000000000000000000000000000000000", withdrawn: "0", caller: GOOD },
            { k: "kleaf" as const, b: 1050, li: 5, tx: "0x" + "ee".repeat(32), leaf: "12", root: "13", index: "0", updated: false },
        ];
        addChunk(t.asp, t.index, rows, 1299);
        const provider = new HttpASPDataProvider({ aspUrl: t.base, chainId: 97, entrypointAddress: ENTRYPOINT, httpClient: new HTTPClient() });

        const notes = await provider.getNoteEvents("0x3e8" as `0x${string}`, "0x44b" as `0x${string}`); // 1000..1100
        expect(notes.events).toHaveLength(1);
        expect(notes.events[0]).toMatchObject({ ephemeralPubKey: "0x" + "11".repeat(32) });
        expect(BigInt(notes.lastSyncedBlock)).toBe(1299n);

        const snapshot = await provider.getEventSnapshot();
        expect(BigInt(snapshot.snapshotBlockNumber)).toBe(1200n); // indexed 1299, epoch 100
        expect(snapshot.drops).toBeUndefined();
        expect(snapshot.deposits).toHaveLength(1);
        expect(snapshot.transacts).toHaveLength(1);
        expect(snapshot.ragequits).toHaveLength(1);
        expect(snapshot.leaves.map((l) => BigInt(l.leafIndex!))).toEqual([4n, 5n]);
        expect(snapshot.keystoreLeaves).toHaveLength(1);
        expect(await provider.getASPPublicKey()).toBe(t.fx.aspPublicKey);
        expect(BigInt(await provider.getRoot())).toBe(0n);
        await t.close();
    });

    it("the access log holds time, route class and source address, never queries; one proxy hop is honoured", async () => {
        const t = await boot({ TRUST_PROXY: "1" });
        await fetch(`${t.base}/97/public/note-events?since=1000&until=1099`, { headers: { "x-forwarded-for": "198.51.100.9, 203.0.113.7" } });
        const { readFileSync } = await import("node:fs");
        const lines = readFileSync(`${t.fx.config.dataDir}/access.log`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
        const last = lines.at(-1);
        expect(last.route).toBe("note-events");
        expect(last.ip).toBe("203.0.113.7"); // the rightmost entry: what the one trusted proxy saw
        expect(Object.keys(last).sort()).toEqual(["ip", "route", "t"]);
        expect(JSON.stringify(last)).not.toContain("since");
        await t.close();
    });
});
