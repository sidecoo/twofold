import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { COMMITMENT_LEAF_TAG as SDK_COMMITMENT_LEAF_TAG, LIFI_EXECUTOR_SCREENING_ABI, PP_ROUTER_ABI, PP_YIELD_TOKEN_ABI } from "@0xbow/privacy-pools-v2-sdk";
import {
    ASP_REGISTRY_ABI,
    ENTRYPOINT_ABI,
    ERC20_ABI,
    KEYSTORE_ABI,
    CALLDATA_VERIFICATION_EXTRACT_MAIN_ABI,
    CALLDATA_VERIFICATION_EXTRACT_SWAP_ABI,
    POOL_VAULT_ABI,
    RELAY_SWAPS_APPROVED_ROUTERS_ABI,
    RELAY_SWAPS_APPROVED_ZAPS_ABI,
    RELAY_SWAPS_ROUTING_TYPEHASH_ABI,
} from "./fixtures/sdk-1.1.0-abis.js";
import { toEventSelector, toFunctionSelector, type Abi, type AbiFunction } from "viem";
import { describe, expect, it } from "vitest";

import { COMMITMENT_LEAF_TAG, KEYSTORE_EVENTS, LOCAL_READ_ABI, POOL_EVENTS, POOL_ROOT_ABI, KEYSTORE_ROOT_ABI, SELECTORS } from "../src/abi.js";

describe("constants", () => {
    it("COMMITMENT_LEAF_TAG equals the SDK's", () => {
        expect(BigInt(SDK_COMMITMENT_LEAF_TAG)).toBe(COMMITMENT_LEAF_TAG);
    });
});
import { alignedRanges, alignDown, epochEnd } from "../src/epoch.js";
import { classifyRead, ruleOf } from "../src/policy.js";

const CONTRACTS_OUT = join(import.meta.dirname, "../../../../vendor/privacy-pools-v2-monorepo/packages/contracts/out");

describe("epoch alignment", () => {
    it("aligns down and finds epoch ends", () => {
        expect(alignDown(149_155_471n, 1000n)).toBe(149_155_000n);
        expect(epochEnd(149_155_471n, 1000n)).toBe(149_155_999n);
        expect(alignDown(2000n, 1000n)).toBe(2000n);
    });

    it("splits a range into aligned chunks, open-ended past the head", () => {
        expect(alignedRanges(1_500n, 25_300n, 30_000n, 1000n, 10_000n)).toEqual([
            { fromBlock: 1_000n, toBlock: 10_999n },
            { fromBlock: 11_000n, toBlock: 20_999n },
            { fromBlock: 21_000n, toBlock: 25_999n },
        ]);
        expect(alignedRanges(1_500n, 25_300n, 25_300n, 1000n, 10_000n)).toEqual([
            { fromBlock: 1_000n, toBlock: 10_999n },
            { fromBlock: 11_000n, toBlock: 20_999n },
            { fromBlock: 21_000n, toBlock: undefined },
        ]);
        expect(alignedRanges(5n, 4n, 10n, 1000n, 10_000n)).toEqual([]);
        for (const r of alignedRanges(123_456n, 456_789n, 456_789n, 500n, 10_000n)) {
            expect(r.fromBlock % 500n).toBe(0n);
            if (r.toBlock !== undefined) expect((r.toBlock + 1n) % 500n).toBe(0n);
            if (r.toBlock !== undefined) expect(r.toBlock - r.fromBlock).toBeLessThanOrEqual(10_000n);
        }
    });

    it("rejects a chunk that is not a multiple of the epoch", () => {
        expect(() => alignedRanges(0n, 10n, 10n, 1000n, 1500n)).toThrow();
    });
});

describe.skipIf(!existsSync(CONTRACTS_OUT))("ABI fragments match the forge artifacts", () => {
    const artifact = (name: string) => JSON.parse(readFileSync(join(CONTRACTS_OUT, `${name}.sol`, `${name}.json`), "utf8")).abi as Abi;

    it("PoolVault events and getters", () => {
        const abi = artifact("PoolVault");
        const topics = new Set(abi.filter((e) => e.type === "event").map((e) => toEventSelector(e)));
        for (const e of POOL_EVENTS.filter((e) => e.name !== "LeafInserted" && e.name !== "LeafUpdated")) expect(topics.has(toEventSelector(e))).toBe(true);
        const selectors = new Set(abi.filter((e): e is AbiFunction => e.type === "function").map((f) => toFunctionSelector(f)));
        for (const f of [...POOL_ROOT_ABI]) expect(selectors.has(toFunctionSelector(f))).toBe(true);
        expect(selectors.has(SELECTORS.commitments)).toBe(true);
        expect(selectors.has(SELECTORS.spentNullifiers)).toBe(true);
    });

    it("Keystore events and getters", () => {
        const abi = artifact("Keystore");
        const topics = new Set(abi.filter((e) => e.type === "event").map((e) => toEventSelector(e)));
        for (const e of KEYSTORE_EVENTS) expect(topics.has(toEventSelector(e))).toBe(true);
        const selectors = new Set(abi.filter((e): e is AbiFunction => e.type === "function").map((f) => toFunctionSelector(f)));
        for (const f of [...KEYSTORE_ROOT_ABI]) expect(selectors.has(toFunctionSelector(f))).toBe(true);
        expect(selectors.has(SELECTORS.nullifyingKeys)).toBe(true);
        expect(selectors.has(SELECTORS.viewingKeys)).toBe(true);
    });

    it("the four local reads have the outputs the contracts declare", () => {
        const pool = artifact("PoolVault");
        const keystore = artifact("Keystore");
        for (const f of LOCAL_READ_ABI) {
            const abi = f.name === "commitments" || f.name === "spentNullifiers" ? pool : keystore;
            const onchain = abi.find((e): e is AbiFunction => e.type === "function" && e.name === f.name)!;
            expect(onchain.outputs.map((o) => o.type)).toEqual(f.outputs.map((o) => o.type));
            expect(onchain.inputs.map((o) => o.type)).toEqual(f.inputs.map((o) => o.type));
        }
    });
});

describe("read policy covers every function the SDK reads", () => {
    const sdkReadAbis: [string, Abi][] = [
        ["POOL_VAULT_ABI", POOL_VAULT_ABI as Abi],
        ["KEYSTORE_ABI", KEYSTORE_ABI as Abi],
        ["ENTRYPOINT_ABI", ENTRYPOINT_ABI as Abi],
        ["ASP_REGISTRY_ABI", ASP_REGISTRY_ABI as Abi],
        ["ERC20_ABI", ERC20_ABI as Abi],
        ["PP_ROUTER_ABI", PP_ROUTER_ABI as Abi],
        ["PP_YIELD_TOKEN_ABI", PP_YIELD_TOKEN_ABI as Abi],
        ["RELAY_SWAPS_APPROVED_ROUTERS_ABI", RELAY_SWAPS_APPROVED_ROUTERS_ABI as Abi],
        ["RELAY_SWAPS_APPROVED_ZAPS_ABI", RELAY_SWAPS_APPROVED_ZAPS_ABI as Abi],
        ["RELAY_SWAPS_ROUTING_TYPEHASH_ABI", RELAY_SWAPS_ROUTING_TYPEHASH_ABI as Abi],
        ["LIFI_EXECUTOR_SCREENING_ABI", LIFI_EXECUTOR_SCREENING_ABI as Abi],
        ["CALLDATA_VERIFICATION_EXTRACT_MAIN_ABI", CALLDATA_VERIFICATION_EXTRACT_MAIN_ABI as Abi],
        ["CALLDATA_VERIFICATION_EXTRACT_SWAP_ABI", CALLDATA_VERIFICATION_EXTRACT_SWAP_ABI as Abi],
    ];
    for (const [name, abi] of sdkReadAbis) {
        it(`${name}: every view function has an explicit rule`, () => {
            const views = abi.filter((e): e is AbiFunction => e.type === "function" && (e.stateMutability === "view" || e.stateMutability === "pure"));
            for (const f of views) {
                const selector = toFunctionSelector(f);
                expect(ruleOf(selector), `${name}.${f.name}`).toBeDefined();
            }
        });
    }

    it("classifies the targeted reads as local and owner/amount reads as user", () => {
        expect(classifyRead(SELECTORS.commitments, true)).toBe("local");
        expect(classifyRead(SELECTORS.spentNullifiers, true)).toBe("local");
        expect(classifyRead(SELECTORS.nullifyingKeys, true)).toBe("local");
        expect(classifyRead(SELECTORS.viewingKeys, true)).toBe("local");
        expect(classifyRead(toFunctionSelector("function allowance(address,address)"), true)).toBe("user");
        expect(classifyRead(toFunctionSelector("function previewRedeem(uint256)"), true)).toBe("user");
        expect(classifyRead(toFunctionSelector("function assets(address)"), true)).toBe("global");
        expect(classifyRead(toFunctionSelector("function somethingNew(bytes32)"), true)).toBe("user");
        expect(classifyRead(toFunctionSelector("function somethingNew()"), false)).toBe("global");
    });
});
