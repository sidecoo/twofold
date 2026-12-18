import { describe, expect, it } from "vitest";
import type { PublicClient } from "viem";

import { Asp } from "../src/asp.js";
import { loadConfig } from "../src/config.js";
import { IndexStore, type Row } from "../src/index-store.js";
import { Indexer } from "../src/indexer.js";
import { Scheduler } from "../src/schedule.js";
import { AspServer, extractSourceIp } from "../src/server.js";
import { StateStore } from "../src/state.js";
import { addChunk, depositRows, makeAsp, makeFixture, stubClient } from "./helpers.js";

const CLEAN = "0x1111111111111111111111111111111111111111";
const SANCTIONED = "0x2222222222222222222222222222222222222222";
const TEST_TOKEN = "test-admin-secret-token-32-bytes";

describe("RT-05 & RT-13: ASP config defaults, reorg rollback, admin lockdown, and Docker proxy CIDRs", () => {
    it("defaults INDEX_CONFIRMATIONS to 15 and EPOCH_BLOCKS to 10000", () => {
        const fx = makeFixture();
        const defaultCfg = loadConfig({
            NETWORK: "anvil-test",
            DEPLOYMENT_FILE: `${fx.dataDir}/deployment.json`,
            DATA_DIR: `${fx.dataDir}/default-state`,
            ASP_KEY_FILE: fx.aspKeyFile,
            POSTMAN_KEY_FILE: fx.config.postmanKeyFile,
        });
        expect(defaultCfg.indexConfirmations).toBe(15);
        expect(defaultCfg.epochBlocks).toBe(10_000);
    });

    it("refuses ADMIN_ENABLED=1 without token, on non-loopback host, or in NODE_ENV=production", () => {
        const fx = makeFixture();
        const baseEnv = {
            NETWORK: "anvil-test",
            DEPLOYMENT_FILE: `${fx.dataDir}/deployment.json`,
            DATA_DIR: `${fx.dataDir}/admin-check`,
            ASP_KEY_FILE: fx.aspKeyFile,
            POSTMAN_KEY_FILE: fx.config.postmanKeyFile,
            ADMIN_ENABLED: "1",
        };
        expect(() => loadConfig({ ...baseEnv, ASP_HOST: "127.0.0.1" })).toThrow(/ADMIN_TOKEN/);
        expect(() => loadConfig({ ...baseEnv, ASP_HOST: "0.0.0.0", ADMIN_TOKEN: TEST_TOKEN })).toThrow(/loopback/);
        expect(() => loadConfig({ ...baseEnv, ASP_HOST: "127.0.0.1", ADMIN_TOKEN: TEST_TOKEN, NODE_ENV: "production" })).toThrow(/production/);
        const ok = loadConfig({ ...baseEnv, ASP_HOST: "127.0.0.1", ADMIN_TOKEN: TEST_TOKEN });
        expect(ok.adminEnabled).toBe(true);
        expect(ok.adminToken).toBe(TEST_TOKEN);
    });

    it("enforces Bearer token and rejects proxied requests on /admin/* endpoints", async () => {
        const fx = makeFixture({ ASP_HOST: "127.0.0.1", ADMIN_ENABLED: "1", ADMIN_TOKEN: TEST_TOKEN });
        const { asp, index } = await makeAsp(fx);
        const indexer = new Indexer(fx.config, stubClient(fx), index, () => {});
        const scheduler = new Scheduler(fx.config, asp, indexer, () => {});
        const server = new AspServer(fx.config, asp, indexer, scheduler, () => {});
        await server.listen();
        const base = `http://127.0.0.1:${server.port}`;
        try {
            // Missing token -> 401
            expect((await fetch(`${base}/admin/state`)).status).toBe(401);
            // Wrong token -> 401
            expect((await fetch(`${base}/admin/state`, { headers: { authorization: "Bearer wrong-token-000000" } })).status).toBe(401);
            // Proxied request even with valid token -> 403
            expect(
                (
                    await fetch(`${base}/admin/state`, {
                        headers: { authorization: `Bearer ${TEST_TOKEN}`, "x-forwarded-for": "203.0.113.5" },
                    })
                ).status,
            ).toBe(403);
            expect(
                (
                    await fetch(`${base}/admin/state`, {
                        headers: { authorization: `Bearer ${TEST_TOKEN}`, "cf-connecting-ip": "203.0.113.5" },
                    })
                ).status,
            ).toBe(403);
            // Direct loopback with valid Bearer token -> 200
            const ok = await fetch(`${base}/admin/state`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
            expect(ok.status).toBe(200);
        } finally {
            await server.close();
        }
    });

    it("detects blockHash mismatch on chain reorg and rolls back persisted chunks + pending deposits", async () => {
        const fx = makeFixture({ INDEX_CONFIRMATIONS: "0", LOGS_CHUNK: "10" });
        const { asp, index, store } = await makeAsp(fx);
        let chainVersion = 1;
        const fakeClient = {
            getBlockNumber: async () => 1015n,
            getLogs: async () => [],
            getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
                timestamp: 1_700_000_000n + blockNumber,
                hash: `0x${(chainVersion === 1 ? "aa" : "bb").repeat(31)}${blockNumber.toString(16).padStart(2, "0").slice(-2)}`,
            }),
        } as unknown as PublicClient;

        const reorgs: number[] = [];
        const indexer = new Indexer(fx.config, fakeClient, index, (c) => asp.onChunk(c), (cur) => {
            reorgs.push(cur);
            asp.onReorg(cur);
        });
        await indexer.sync();
        expect(index.cursor).toBe(1015);
        expect(index.headBlockHash).toContain("aa");

        // Inject a pending deposit at block 1012 that will be orphaned by reorg.
        store.state.pending.push({ leaf: "999", block: 1012, depositor: CLEAN, asset: "0x0", value: "5000" });
        store.state.processedBlock = 1015;
        store.save();

        // Simulate chain reorg changing block hashes.
        chainVersion = 2;
        await indexer.sync();
        expect(reorgs.length).toBeGreaterThan(0);
        expect(index.headBlockHash).toContain("bb");
        expect(store.state.pending).toEqual([]);
    });

    it("extractSourceIp honours Docker bridge CIDRs and CF-Connecting-IP while ignoring untrusted peers", () => {
        const cidrs = ["127.0.0.0/8", "::1/128", "172.16.0.0/12", "10.0.0.0/8"];
        // Docker bridge peer (IPv4-mapped IPv6) with XFF
        expect(extractSourceIp("::ffff:172.18.0.1", { "x-forwarded-for": "198.51.100.1, 203.0.113.42" }, true, cidrs)).toBe("203.0.113.42");
        // Cloudflare Tunnel via Docker bridge with CF-Connecting-IP
        expect(extractSourceIp("172.17.0.1", { "cf-connecting-ip": "198.51.100.88", "x-forwarded-for": "1.2.3.4" }, true, cidrs)).toBe("198.51.100.88");
        // Untrusted external peer attempting XFF spoofing -> ignored, returns peer
        expect(extractSourceIp("203.0.113.99", { "x-forwarded-for": "127.0.0.1" }, true, cidrs)).toBe("203.0.113.99");
    });
});

describe("RT-09: multi-deposit same-tx Entrypoint.Deposited pairing blocks R2 denylist bypass", () => {
    it("attributes each PoolVault.Deposited to its own Entrypoint.Deposited and rejects sanctioned deposit in a batched tx", async () => {
        const fx = makeFixture({ DENYLIST: SANCTIONED });
        const { asp, index, store } = await makeAsp(fx);

        const cleanDep = await depositRows(fx, { block: 1010, depositor: CLEAN, value: 5000n });
        const badDep = await depositRows(fx, { block: 1010, depositor: SANCTIONED, value: 9000n });

        // Combine both deposits into a single multicall transaction hash (clean first, sanctioned second).
        const sharedTx = "0x" + "de".repeat(32);
        const combined: Row[] = [
            ...cleanDep.rows.map((r, i) => ({ ...r, tx: sharedTx, li: i + 1 })),
            ...badDep.rows.map((r, i) => ({ ...r, tx: sharedTx, li: i + 10 })),
        ];
        addChunk(asp, index, combined, 1020);
        fx.head.value = 1100;

        const res = await asp.runBatch("2026-12-19T00:00:00.000Z");
        expect(res.approved).toBe(1);
        expect(res.rejected).toBe(1);
        expect(store.state.leaves).toEqual([cleanDep.leaf]);
        const rejectedDecision = store.log().find((r) => r.t === "decision" && r.decision === "rejected");
        expect(rejectedDecision).toMatchObject({ leaf: badDep.leaf, rule: "R2" });
    });

    it("variant: rejects sanctioned deposit even when both deposits have identical amounts in one tx", async () => {
        const fx = makeFixture({ DENYLIST: SANCTIONED });
        const { asp, index, store } = await makeAsp(fx);

        const cleanDep = await depositRows(fx, { block: 1010, depositor: CLEAN, value: 5000n });
        const badDep = await depositRows(fx, { block: 1010, depositor: SANCTIONED, value: 5000n });
        const sharedTx = "0x" + "ef".repeat(32);
        const combined: Row[] = [
            ...cleanDep.rows.map((r, i) => ({ ...r, tx: sharedTx, li: i + 1 })),
            ...badDep.rows.map((r, i) => ({ ...r, tx: sharedTx, li: i + 10 })),
        ];
        addChunk(asp, index, combined, 1020);
        fx.head.value = 1100;

        const res = await asp.runBatch("2026-12-19T00:00:00.000Z");
        expect(res.approved).toBe(1);
        expect(res.rejected).toBe(1);
        expect(store.state.leaves).toEqual([cleanDep.leaf]);
    });
});

describe("RT-10: latestRoot() preserves inflight on RPC errors and minAmount refreshes after TTL", () => {
    it("rethrows RPC timeout in latestRoot() so finishInflight() does not discard a mined batch", async () => {
        const fx = makeFixture();
        const index = new IndexStore(fx.config.dataDir, fx.config.deployment.deploymentBlock);
        const store = new StateStore(fx.config.dataDir, fx.config.deployment.deploymentBlock);
        let latestRootMode: "empty" | "timeout" | "mined" = "empty";
        let minedRoot = 0n;
        const client = {
            getBlockNumber: async () => BigInt(fx.head.value),
            readContract: async (args: { functionName: string }) => {
                if (args.functionName === "assets") return { enabled: true, minAmount: fx.minAmount.value };
                if (latestRootMode === "empty") throw new Error("execution reverted: no root");
                if (latestRootMode === "timeout") throw new Error("HTTP request failed: ETIMEDOUT");
                return minedRoot;
            },
        } as unknown as PublicClient;

        const asp = await Asp.create(fx.config, index, store, () => {}, client);
        const dep = await depositRows(fx, { block: 1010, depositor: CLEAN, value: 5000n });
        addChunk(asp, index, dep.rows, 1020);

        // Simulate crash right after tx broadcast (txId saved, root mined on chain).
        asp.publisher = async (root, onTxHash) => {
            minedRoot = root;
            onTxHash?.(`0x${"12".repeat(32)}`);
            throw new Error("process killed before commit");
        };
        await expect(asp.runBatch("2026-12-19T00:00:00.000Z")).rejects.toThrow("process killed");
        expect(store.state.inflight?.txId).toBe(`0x${"12".repeat(32)}`);

        // On restart, transient RPC timeout must NOT drop state.inflight!
        latestRootMode = "timeout";
        await expect(asp.finishInflight()).rejects.toThrow("ETIMEDOUT");
        expect(store.state.inflight).not.toBeNull();
        expect(store.state.leaves).toEqual([]);

        // Once RPC recovers and reports the mined root, finishInflight commits cleanly.
        latestRootMode = "mined";
        await asp.finishInflight();
        expect(store.state.inflight).toBeNull();
        expect(store.state.leaves).toEqual([dep.leaf]);
    });

    it("refreshes Entrypoint.assets(asset).minAmount after TTL expires", async () => {
        const fx = makeFixture();
        const { asp, index } = await makeAsp(fx);
        asp.minAmountTtlMs = 0; // force expiry on next batch

        const d1 = await depositRows(fx, { block: 1010, depositor: CLEAN, value: 5000n });
        addChunk(asp, index, d1.rows, 1020);
        fx.minAmount.value = 1000n;
        const r1 = await asp.runBatch("2026-12-19T00:00:00.000Z");
        expect(r1.approved).toBe(1);

        // On-chain minAmount is raised to 10_000; new 5_000 deposit must now be rejected under R3.
        fx.minAmount.value = 10_000n;
        const d2 = await depositRows(fx, { block: 1025, depositor: CLEAN, value: 5000n });
        addChunk(asp, index, d2.rows, 1030);
        const r2 = await asp.runBatch("2026-12-19T06:00:00.000Z");
        expect(r2.rejected).toBe(1);
    });
});
