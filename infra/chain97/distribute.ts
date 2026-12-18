// Public chain 97: tops RELAYER, ALICE and BOB up to a target balance from DEPLOYER (testnet BNB).
// Re-running is harmless (only the missing part is sent). Targets in BNB, env-overridable:
//   RELAYER_BNB 0.01 (relay gas) · ALICE_BNB 0.03 (0.01 deposit, ragequit deposit, gas) · BOB_BNB 0.002 (registration)
// Refuses to send anything while DEPLOYER holds less than MIN_DEPLOYER_BNB (0.05).
// Usage: NETWORK=bsc-testnet RPC_URL=https://bsc-testnet-rpc.publicnode.com ./node_modules/.bin/tsx distribute.ts
import { createPublicClient, createWalletClient, formatEther, http, parseEther, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

import { RPC_URL, readKey } from "./lib/env.js";

const targets: [string, bigint][] = [
    ["RELAYER", parseEther(process.env.RELAYER_BNB ?? "0.01")],
    ["ALICE", parseEther(process.env.ALICE_BNB ?? "0.03")],
    ["BOB", parseEther(process.env.BOB_BNB ?? "0.002")],
];
const minDeployer = parseEther(process.env.MIN_DEPLOYER_BNB ?? "0.05");
const gasPrice = BigInt(process.env.GAS_PRICE_WEI ?? 100_000_000);

const chain = { ...bscTestnet, rpcUrls: { default: { http: [RPC_URL] } } };
const publicClient = createPublicClient({ chain, transport: http(RPC_URL) });
const deployer = privateKeyToAccount(readKey("DEPLOYER_PRIVATE_KEY"));
const wallet = createWalletClient({ account: deployer, chain, transport: http(RPC_URL) });

async function main(): Promise<void> {
    const have = await publicClient.getBalance({ address: deployer.address });
    console.log(`DEPLOYER ${deployer.address} ${formatEther(have)} BNB`);
    if (have < minDeployer) {
        console.error(`deployer holds less than ${formatEther(minDeployer)} BNB; waiting for testnet BNB`);
        process.exit(2);
    }
    for (const [who, target] of targets) {
        const address = readKey(`${who}_ADDRESS`) as Address;
        const current = await publicClient.getBalance({ address });
        if (current < target) {
            const hash = await wallet.sendTransaction({ to: address, value: target - current, gasPrice });
            const receipt = await publicClient.waitForTransactionReceipt({ hash });
            console.log(`  ${who}: sent ${formatEther(target - current)} BNB, tx ${hash} block ${receipt.blockNumber} ${receipt.status}`);
        }
        console.log(`${who} ${address} ${formatEther(await publicClient.getBalance({ address }))} BNB (target ${formatEther(target)})`);
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
