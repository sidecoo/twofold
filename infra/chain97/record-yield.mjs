// Extends deployments/<network>.json with the `swaps` and `yield` sections from deploy-yield.sh:
// addresses (from the forge console lines), every broadcast transaction with its gas, and the two
// approveZap calls. Usage: see deploy-yield.sh.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
    options: {
        deployment: { type: "string" },
        "swaps-log": { type: "string" },
        "yield-log": { type: "string" },
        "swaps-broadcast": { type: "string" },
        "yield-broadcast": { type: "string" },
        "approve-zap": { type: "string" },
        seconds: { type: "string" },
    },
});

const pickFrom = (text, key) => {
    const m = new RegExp(`\\b${key} (0x[0-9a-fA-F]{40})`).exec(text);
    if (!m) throw new Error(`forge output has no "${key} 0x..." line`);
    return m[1];
};
const swapsLog = readFileSync(args["swaps-log"], "utf8");
const yieldLog = readFileSync(args["yield-log"], "utf8");

function txsOf(path) {
    const p = existsSync(path) ? path : join(dirname(path), "run-latest.json");
    const b = JSON.parse(readFileSync(p, "utf8"));
    const receipts = new Map(b.receipts.map((r) => [r.transactionHash, r]));
    return b.transactions.map((t) => {
        const r = receipts.get(t.hash);
        return {
            hash: t.hash,
            what: t.contractName ? `${t.transactionType} ${t.contractName}` : `${t.transactionType} ${t.function ?? ""}`.trim(),
            to: t.contractAddress ?? t.transaction?.to ?? null,
            block: r ? Number(BigInt(r.blockNumber)) : null,
            gasUsed: r ? Number(BigInt(r.gasUsed)) : null,
            status: r ? (BigInt(r.status) === 1n ? "success" : "reverted") : "unknown",
        };
    });
}

const swapsTxs = txsOf(args["swaps-broadcast"]);
const yieldTxs = txsOf(args["yield-broadcast"]);
const zapTxs = readFileSync(args["approve-zap"], "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
        const [key, zap, ...rest] = line.split(" ");
        const r = JSON.parse(rest.join(" "));
        return {
            hash: r.transactionHash,
            what: `CALL RelaySwaps.approveZap(${key} ${zap})`,
            to: r.to,
            block: Number(BigInt(r.blockNumber)),
            gasUsed: Number(BigInt(r.gasUsed)),
            status: r.status === "0x1" || r.status === 1 || r.status === "success" ? "success" : "reverted",
        };
    });
const all = [...swapsTxs, ...yieldTxs, ...zapTxs];
if (all.some((t) => t.status !== "success")) throw new Error(`a transaction did not succeed: ${JSON.stringify(all)}`);
const sum = (txs) => txs.reduce((s, t) => s + (t.gasUsed ?? 0), 0);

const d = JSON.parse(readFileSync(args.deployment, "utf8"));
d.swaps = {
    relaySwaps: pickFrom(swapsLog, "RELAYSWAPS"),
    mockRouter: pickFrom(swapsLog, "MOCKROUTER"),
    mockErc20: pickFrom(swapsLog, "MOCKERC20"),
    mockExecutor: pickFrom(swapsLog, "MOCKEXECUTOR"),
    mockErc20Proxy: pickFrom(swapsLog, "MOCKERC20PROXY"),
    script: "packages/swaps/contracts/script/DeployE2ELocalSwaps.s.sol:runLocal()",
    totalGasUsed: sum(swapsTxs),
    transactions: swapsTxs,
};
d.yield = {
    // Twofold stack: native mode, ppWETH over MockWETH9 (wrapped BNB), mock Aave pool.
    native: {
        share: pickFrom(yieldLog, "NATIVEYIELDTOKEN"),
        zap: pickFrom(yieldLog, "NATIVEYIELDZAP"),
        router: pickFrom(yieldLog, "NATIVEPPROUTER"),
        underlying: pickFrom(yieldLog, "NATIVEYIELDUNDERLYING"),
        shareDecimals: 18,
        underlyingDecimals: 18,
        underlyingSymbol: "WBNB (MockWETH9)",
    },
    // Upstream also deploys a token-mode stack in the same script (unchanged); Twofold does not use it.
    token: {
        share: pickFrom(yieldLog, "PPYIELDTOKEN"),
        zap: pickFrom(yieldLog, "PPYIELDZAP"),
        router: pickFrom(yieldLog, "PPROUTER"),
        underlying: pickFrom(yieldLog, "YIELDUNDERLYING"),
        shareDecimals: 18,
        underlyingDecimals: 6,
        underlyingSymbol: "yUSDC",
    },
    simulated: "MockAavePool: no market yield; share rate moves only by donation",
    script: "packages/contracts/script/DeployE2ELocalYield.s.sol:run()",
    deploySeconds: Number(args.seconds),
    totalGasUsed: sum(yieldTxs) + sum(zapTxs),
    transactions: [...yieldTxs, ...zapTxs],
};
writeFileSync(args.deployment, JSON.stringify(d, null, 2) + "\n");
console.log(`extended ${args.deployment}: swaps ${swapsTxs.length} txs / ${sum(swapsTxs)} gas, yield ${yieldTxs.length + zapTxs.length} txs / ${d.yield.totalGasUsed} gas`);
