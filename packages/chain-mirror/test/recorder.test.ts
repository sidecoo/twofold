import { encodeFunctionData, parseAbi } from "viem";
import { describe, expect, it } from "vitest";

import { judgeRequest, UpstreamPrivacyViolation, UpstreamRecorder } from "../src/recorder.js";

const E = 1000n;
const none = new Set<string>();
const abi = parseAbi([
    "function commitments(uint256) view returns (uint256)",
    "function nullifyingKeys(address) view returns (uint256)",
    "function viewingKeys(address) view returns (bytes32)",
    "function roots(uint256) view returns (uint256)",
    "function currentRootIndex() view returns (uint32)",
    "function allowance(address,address) view returns (uint256)",
    "function mystery(bytes32) view returns (uint256)",
]);
const call = (data: `0x${string}`) => [{ to: "0x4e824723d59eb8392b577dc5114da4ddb46d59fe", data }, "latest"];
const alice = "0x1111111111111111111111111111111111111111";

describe("judgeRequest", () => {
    it("flags targeted reads", () => {
        expect(judgeRequest("eth_call", call(encodeFunctionData({ abi, functionName: "commitments", args: [123n] })), E, none).verdict).toBe("violation");
        expect(judgeRequest("eth_call", call(encodeFunctionData({ abi, functionName: "nullifyingKeys", args: [alice] })), E, none).verdict).toBe("violation");
        expect(judgeRequest("eth_call", call(encodeFunctionData({ abi, functionName: "viewingKeys", args: [alice] })), E, none).verdict).toBe("violation");
        expect(judgeRequest("eth_call", call(encodeFunctionData({ abi, functionName: "allowance", args: [alice, alice] })), E, none).verdict).toBe("violation");
        expect(judgeRequest("eth_call", call(encodeFunctionData({ abi, functionName: "mystery", args: [`0x${"12".repeat(32)}`] })), E, none).verdict).toBe("violation");
    });

    it("lets global getters through", () => {
        expect(judgeRequest("eth_call", call(encodeFunctionData({ abi, functionName: "roots", args: [5n] })), E, none).verdict).toBe("global");
        expect(judgeRequest("eth_call", call(encodeFunctionData({ abi, functionName: "currentRootIndex" })), E, none).verdict).toBe("global");
        expect(judgeRequest("eth_blockNumber", [], E, none).verdict).toBe("global");
        expect(judgeRequest("eth_getBlockByNumber", ["0x10", false], E, none).verdict).toBe("global");
    });

    it("accepts only epoch-aligned, address-scoped, topic0-only log reads", () => {
        const ok = { address: "0x4e824723d59eb8392b577dc5114da4ddb46d59fe", fromBlock: "0x3e8", toBlock: "0x7cf", topics: [["0xaa", "0xbb"]] };
        expect(judgeRequest("eth_getLogs", [ok], E, none).verdict).toBe("bulk");
        expect(judgeRequest("eth_getLogs", [{ ...ok, toBlock: "latest" }], E, none).verdict).toBe("bulk");
        expect(judgeRequest("eth_getLogs", [{ ...ok, fromBlock: "0x3e9" }], E, none).verdict).toBe("violation");
        expect(judgeRequest("eth_getLogs", [{ ...ok, toBlock: "0x7d0" }], E, none).verdict).toBe("violation");
        expect(judgeRequest("eth_getLogs", [{ ...ok, address: undefined }], E, none).verdict).toBe("violation");
        expect(judgeRequest("eth_getLogs", [{ ...ok, topics: [["0xaa"], "0x00000000000000000000000011111111111111111111111111111111111111111"] }], E, none).verdict).toBe("violation");
        expect(judgeRequest("eth_getLogs", [{ ...ok, blockHash: "0x01" }], E, none).verdict).toBe("violation");
    });

    it("tags receipts as the submission exception and refuses account methods", () => {
        expect(judgeRequest("eth_getTransactionReceipt", ["0xab"], E, none).verdict).toBe("submission");
        expect(judgeRequest("eth_getBalance", [alice, "latest"], E, none).verdict).toBe("violation");
        expect(judgeRequest("eth_getTransactionCount", [alice, "latest"], E, none).verdict).toBe("violation");
    });
});

describe("UpstreamRecorder", () => {
    it("catches a registered user value anywhere in a request", () => {
        const recorder = new UpstreamRecorder({ epochBlocks: E });
        const commitment = 0x1d2c3b4a5968778695a4b3c2d1e0f0e1d2c3b4a5968778695a4b3c2d1e0f0e1n;
        recorder.addSensitive(commitment, alice);
        const global = recorder.check("eth_call", call(encodeFunctionData({ abi, functionName: "roots", args: [commitment] })));
        expect(global.verdict).toBe("violation");
        const bulk = recorder.check("eth_getLogs", [{ address: alice, fromBlock: "0x0", toBlock: "latest" }]);
        expect(bulk.verdict).toBe("violation");
        expect(recorder.violations()).toHaveLength(2);
    });

    it("rechecks earlier requests against values registered later", () => {
        const recorder = new UpstreamRecorder({ epochBlocks: E });
        recorder.check("eth_call", call(encodeFunctionData({ abi, functionName: "roots", args: [0xabcdef0123456789abcdefn] })));
        expect(recorder.violations()).toHaveLength(0);
        recorder.addSensitive(0xabcdef0123456789abcdefn);
        expect(recorder.recheck()).toHaveLength(1);
    });

    it("fails fast when asked to", () => {
        const recorder = new UpstreamRecorder({ epochBlocks: E, failFast: true });
        expect(() => recorder.check("eth_call", call(encodeFunctionData({ abi, functionName: "commitments", args: [1n] })))).toThrow(UpstreamPrivacyViolation);
    });
});
