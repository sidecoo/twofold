// Probes eth_getLogs range limits of public chain-97 RPCs and checks that the SDK's
// ViemRPCInteractor pages through a multi-chunk range with the chunk size we configure.
// Usage: ./node_modules/.bin/tsx probe-getlogs.ts   (read-only, no keys)
import { ViemRPCInteractor } from "@0xbow/privacy-pools-v2-sdk";
import { createPublicClient, http, parseAbiItem, toHex } from "viem";

const ANNOUNCER = "0x55649E01B5Df198D18D95b5cc5051630cfD45564";
const ANNOUNCEMENT = parseAbiItem(
    "event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)",
);
const RPCS: { url: string; chunk: bigint }[] = [
    { url: "https://bsc-testnet-rpc.publicnode.com", chunk: 10_000n },
    { url: "https://97.rpc.thirdweb.com", chunk: 1_000n },
    { url: "https://data-seed-prebsc-1-s1.bnbchain.org:8545", chunk: 1_000n },
];

async function rawGetLogs(url: string, from: bigint, to: bigint): Promise<string> {
    const started = Date.now();
    const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "eth_getLogs",
            params: [{ address: ANNOUNCER, fromBlock: toHex(from), toBlock: toHex(to) }],
        }),
    });
    const body = (await res.json()) as { result?: unknown[]; error?: { code: number; message: string } };
    const ms = Date.now() - started;
    return body.error ? `error ${body.error.code} "${body.error.message.slice(0, 90)}" (${ms} ms)` : `ok ${body.result?.length ?? 0} logs (${ms} ms)`;
}

async function main(): Promise<void> {
    for (const { url, chunk } of RPCS) {
        const client = createPublicClient({ transport: http(url) });
        let head: bigint;
        try {
            head = await client.getBlockNumber();
        } catch (error) {
            console.log(`${url}: eth_blockNumber failed: ${(error as Error).message.split("\n")[0]}`);
            continue;
        }
        console.log(`\n${url} head ${head}`);
        for (const span of [1_000n, 1_001n, 10_000n, 10_001n]) {
            console.log(`  raw eth_getLogs ${span} blocks: ${await rawGetLogs(url, head - span + 1n, head)}`);
        }
        const interactor = new ViemRPCInteractor({ publicClient: client as never, chunkSize: chunk });
        const span = chunk * 2n + chunk / 2n;
        const started = Date.now();
        try {
            const logs = await interactor.getLogsPaginated({
                address: ANNOUNCER,
                events: [ANNOUNCEMENT as unknown as Record<string, unknown>],
                fromBlock: head - span,
                toBlock: head,
            });
            console.log(`  SDK getLogsPaginated ${span} blocks, chunk ${chunk}: ok ${logs.length} logs in ${Date.now() - started} ms`);
        } catch (error) {
            console.log(`  SDK getLogsPaginated ${span} blocks, chunk ${chunk}: FAILED after ${Date.now() - started} ms: ${(error as Error).message.split("\n")[0]}`);
        }
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
