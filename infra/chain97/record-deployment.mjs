// Turns a `forge script DeployE2ELocal.s.sol --sig runLocal()` run into deployments/<network>.json:
// contract addresses (from the script's console lines), the deploy block (first receipt) and every
// broadcast transaction with its gas. Usage: see deploy.sh.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
    options: {
        log: { type: "string" },
        broadcast: { type: "string" },
        out: { type: "string" },
        network: { type: "string" },
        "chain-id": { type: "string" },
        seconds: { type: "string" },
    },
});

const log = readFileSync(args.log, "utf8");
const pick = (key) => {
    const m = new RegExp(`\\b${key} (0x[0-9a-fA-F]{40})`).exec(log);
    if (!m) throw new Error(`forge output has no "${key} 0x..." line`);
    return m[1];
};

// forge names the broadcast file after the entry function; fall back to run-latest.json.
const broadcastPath = existsSync(args.broadcast) ? args.broadcast : join(dirname(args.broadcast), "run-latest.json");
const broadcast = JSON.parse(readFileSync(broadcastPath, "utf8"));
const receipts = new Map(broadcast.receipts.map((r) => [r.transactionHash, r]));
const txs = broadcast.transactions.map((t) => {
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
const blocks = txs.map((t) => t.block).filter((b) => b !== null);

const record = {
    network: args.network,
    chainId: Number(args["chain-id"]),
    deploymentBlock: Math.min(...blocks),
    lastDeployBlock: Math.max(...blocks),
    deployedAt: new Date().toISOString(),
    deploySeconds: Number(args.seconds),
    deployer: pick("POSTMAN"),
    postman: pick("POSTMAN"),
    contracts: {
        accessRouter: pick("ACCESSROUTER"),
        keystore: pick("KEYSTORE"),
        aspRegistry: pick("ASPREGISTRY"),
        poolVault: pick("POOLVAULT"),
        entrypoint: pick("ENTRYPOINT"),
        privacyPoolRelay: pick("PRIVACYPOOLRELAY"),
        erc5564Announcer: "0x55649E01B5Df198D18D95b5cc5051630cfD45564",
        poseidonT3: "0x3333333C0A88F9BE4fd23ed0536F9B6c427e3B93",
        poseidonT4: "0x4443338EF595F44e0121df4C21102677B142ECF0",
    },
    source: {
        repo: "0xbow-io/privacy-pools-v2-monorepo",
        script: "packages/contracts/script/DeployE2ELocal.s.sol:runLocal()",
    },
    totalGasUsed: txs.reduce((sum, t) => sum + (t.gasUsed ?? 0), 0),
    transactions: txs,
};

if (txs.some((t) => t.status !== "success")) throw new Error(`a deploy transaction did not succeed: ${JSON.stringify(txs)}`);
writeFileSync(args.out, JSON.stringify(record, null, 2) + "\n");
console.log(`wrote ${args.out}: ${txs.length} txs, blocks ${record.deploymentBlock}..${record.lastDeployBlock}, gas ${record.totalGasUsed}`);
