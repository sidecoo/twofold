// Shared runtime settings for the chain-97 TypeScript entry points (asp.ts, flow.ts).
// Mirrors common.sh: everything is driven by RPC_URL and NETWORK, keys come from KEYS_FILE.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { Address, Hex } from "viem";

export const CHAIN97_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(CHAIN97_DIR, "../..");

export const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8545";
export const NETWORK = process.env.NETWORK ?? "anvil-fork-97";
export const IS_FORK = NETWORK.startsWith("anvil");
export const KEYS_FILE = process.env.KEYS_FILE ?? resolve(REPO_ROOT, "../secrets/chain97-keys.env");
export const PP_MONOREPO = process.env.PP_MONOREPO ?? resolve(REPO_ROOT, "../vendor/privacy-pools-v2-monorepo");
export const CIRCUITS_DIR = process.env.CIRCUITS_DIR ?? join(PP_MONOREPO, "packages/circuits/build");
export const ASP_PORT = Number(process.env.ASP_PORT ?? 3001);
export const RELAYER_PORT = Number(process.env.RELAYER_PORT ?? 3000);
export const ASP_URL = process.env.ASP_URL ?? `http://127.0.0.1:${ASP_PORT}`;
export const RELAYER_URL = process.env.RELAYER_URL ?? `http://127.0.0.1:${RELAYER_PORT}`;
/** eth_getLogs block range per request: publicnode serves 10,000, thirdweb 1,000. */
export const LOGS_CHUNK = BigInt(process.env.LOGS_CHUNK ?? 10_000);
export const STATE_DIR = join(CHAIN97_DIR, ".state", NETWORK);

export interface Deployment {
    network: string;
    chainId: number;
    deploymentBlock: number;
    deployer: Address;
    postman: Address;
    contracts: {
        accessRouter: Address;
        keystore: Address;
        aspRegistry: Address;
        poolVault: Address;
        entrypoint: Address;
        privacyPoolRelay: Address;
    };
}

export function loadDeployment(): Deployment {
    const path = join(CHAIN97_DIR, "deployments", `${NETWORK}.json`);
    if (!existsSync(path)) throw new Error(`no deployment record at ${path}; run deploy.sh first`);
    return JSON.parse(readFileSync(path, "utf8")) as Deployment;
}

/** One value from KEYS_FILE. Private keys never leave the process that asked for them. */
export function readKey(name: string): Hex {
    const line = readFileSync(KEYS_FILE, "utf8")
        .split(/\r?\n/)
        .find((l) => l.startsWith(`${name}=`));
    if (!line) throw new Error(`${name} missing from KEYS_FILE`);
    return line.slice(name.length + 1).trim() as Hex;
}
