// Runtime settings for the Twofold ASP. Everything comes from the environment; key material comes
// from files whose paths are given by environment variables (never from the environment itself).
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { Address, Hex } from "viem";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export type BatchMode = "scheduled" | "demo" | "testnet-fast" | "manual";

export interface Deployment {
    network: string;
    chainId: number;
    deploymentBlock: number;
    contracts: {
        aspRegistry: Address;
        poolVault: Address;
        entrypoint: Address;
        keystore: Address;
    };
}

export interface Config {
    network: string;
    isFork: boolean;
    rpcUrl: string;
    host: string;
    port: number;
    dataDir: string;
    deployment: Deployment;
    aspKeyFile: string;
    postmanKeyFile: string;
    epochBlocks: number;
    batchMode: BatchMode;
    /** UTC hours of the scheduled batches (mode `scheduled`). */
    batchUtcHours: number[];
    /** Seconds between batches in mode `demo`. */
    demoIntervalSeconds: number;
    minConfirmations: number;
    /** The indexer stays this many blocks behind the head. */
    indexConfirmations: number;
    indexIntervalMs: number;
    logsChunk: number;
    denylist: string[];
    adminEnabled: boolean;
    adminToken?: string;
    adminWaitMs: number;
    trustProxy: boolean;
    trustedProxyCidrs: string[];
    faucetEnabled: boolean;
    faucetKeyFile?: string;
    faucetDripWei: bigint;
    faucetDailyMaxWei: bigint;
    faucetCooldownMs: number;
    globalRateBurst: number;
    globalRatePerSec: number;
}

const DEFAULT_TRUSTED_PROXY_CIDRS = ["127.0.0.0/8", "::1/128", "172.16.0.0/12", "10.0.0.0/8", "192.168.0.0/16"];

function isLoopbackHost(host: string): boolean {
    const h = host.trim().toLowerCase();
    return h === "127.0.0.1" || h === "::1" || h === "localhost";
}

function readAdminToken(env: NodeJS.ProcessEnv): string | undefined {
    if (env.ADMIN_TOKEN_FILE) {
        const raw = readFileSync(env.ADMIN_TOKEN_FILE, "utf8").trim();
        if (!raw) throw new Error("ADMIN_TOKEN_FILE is empty");
        return raw;
    }
    const direct = env.ADMIN_TOKEN?.trim();
    return direct ? direct : undefined;
}

function int(name: string, fallback: number, env: NodeJS.ProcessEnv): number {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
    return value;
}

function bigIntEnv(name: string, fallback: bigint, env: NodeJS.ProcessEnv): bigint {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    if (!/^\d+$/.test(raw.trim())) throw new Error(`${name} must be a non-negative integer wei string`);
    return BigInt(raw.trim());
}

/** Reads a deployment record in the shape `infra/chain97/record-deployment.mjs` writes. */
export function loadDeployment(path: string): Deployment {
    if (!existsSync(path)) throw new Error(`no deployment record at ${path}`);
    const raw = JSON.parse(readFileSync(path, "utf8")) as Deployment & { contracts: Record<string, string> };
    for (const key of ["aspRegistry", "poolVault", "entrypoint", "keystore"]) {
        if (!raw.contracts?.[key]) throw new Error(`deployment record lacks contracts.${key}`);
    }
    return raw;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
    const network = env.NETWORK ?? "anvil-fork-97";
    const deploymentFile =
        env.DEPLOYMENT_FILE ?? resolve(PACKAGE_DIR, "../../infra/chain97/deployments", `${network}.json`);
    const aspKeyFile = env.ASP_KEY_FILE;
    const postmanKeyFile = env.POSTMAN_KEY_FILE;
    if (!aspKeyFile) throw new Error("ASP_KEY_FILE is required (path to the ASP x25519 private key file)");
    if (!postmanKeyFile) throw new Error("POSTMAN_KEY_FILE is required (path to the postman private key file)");

    const mode = (env.BATCH_MODE ?? "scheduled") as BatchMode;
    if (!["scheduled", "demo", "testnet-fast", "manual"].includes(mode)) throw new Error("BATCH_MODE must be scheduled, testnet-fast, demo or manual");

    const dataDirRaw = env.DATA_DIR ?? join("data", network);
    const denylist = new Set<string>();
    if (env.DENYLIST_FILE) {
        const parsed = JSON.parse(readFileSync(env.DENYLIST_FILE, "utf8")) as unknown;
        if (!Array.isArray(parsed)) throw new Error("DENYLIST_FILE must hold a JSON array of addresses");
        for (const a of parsed) denylist.add(String(a).toLowerCase());
    }
    for (const a of (env.DENYLIST ?? "").split(",")) if (a.trim()) denylist.add(a.trim().toLowerCase());

    const epochBlocks = int("EPOCH_BLOCKS", 10_000, env);
    if (epochBlocks < 1) throw new Error("EPOCH_BLOCKS must be >= 1");

    const host = env.ASP_HOST ?? "127.0.0.1";
    const adminEnabled = env.ADMIN_ENABLED === "1";
    const adminToken = readAdminToken(env);
    if (adminEnabled) {
        if ((env.NODE_ENV ?? "").toLowerCase() === "production") {
            throw new Error("ADMIN_ENABLED=1 is forbidden when NODE_ENV=production");
        }
        if (!isLoopbackHost(host)) {
            throw new Error(`ADMIN_ENABLED=1 requires a loopback ASP_HOST (got ${host})`);
        }
        if (!adminToken || adminToken.length < 16) {
            throw new Error("ADMIN_ENABLED=1 requires ADMIN_TOKEN or ADMIN_TOKEN_FILE (>= 16 chars)");
        }
    }

    const trustedProxyCidrs = env.TRUSTED_PROXY_CIDRS
        ? env.TRUSTED_PROXY_CIDRS.split(",").map((s) => s.trim()).filter(Boolean)
        : [...DEFAULT_TRUSTED_PROXY_CIDRS];

    const deployment = loadDeployment(deploymentFile);
    const isFork = network.startsWith("anvil");
    const faucetEnabled = env.FAUCET_ENABLED === "1";
    const faucetKeyFile = env.FAUCET_KEY_FILE?.trim() || undefined;
    if (faucetEnabled) {
        if (deployment.chainId !== 97 && !isFork) {
            throw new Error(`FAUCET_ENABLED=1 is allowed only on BSC testnet (chain 97) or local fork (got chain ${deployment.chainId})`);
        }
        if (!faucetKeyFile) {
            throw new Error("FAUCET_ENABLED=1 requires FAUCET_KEY_FILE");
        }
    }

    return {
        network,
        isFork,
        rpcUrl: env.RPC_URL ?? "http://127.0.0.1:8545",
        host,
        port: int("ASP_PORT", 8702, env),
        dataDir: isAbsolute(dataDirRaw) ? dataDirRaw : resolve(process.cwd(), dataDirRaw),
        deployment,
        aspKeyFile,
        postmanKeyFile,
        epochBlocks,
        batchMode: mode,
        batchUtcHours: (env.BATCH_UTC_HOURS ?? "0,6,12,18").split(",").map((h) => Number(h.trim())).sort((a, b) => a - b),
        demoIntervalSeconds: int("DEMO_INTERVAL_SECONDS", 600, env),
        minConfirmations: int("MIN_CONFIRMATIONS", 15, env),
        indexConfirmations: int("INDEX_CONFIRMATIONS", 15, env),
        indexIntervalMs: int("INDEX_INTERVAL_MS", 3000, env),
        logsChunk: int("LOGS_CHUNK", 10_000, env),
        denylist: [...denylist].sort(),
        adminEnabled,
        adminToken,
        adminWaitMs: int("ADMIN_WAIT_MS", 180_000, env),
        trustProxy: env.TRUST_PROXY === "1",
        trustedProxyCidrs,
        faucetEnabled,
        faucetKeyFile,
        faucetDripWei: bigIntEnv("FAUCET_DRIP_WEI", 5_000_000_000_000_000n, env),
        faucetDailyMaxWei: bigIntEnv("FAUCET_DAILY_MAX_WEI", 50_000_000_000_000_000n, env),
        faucetCooldownMs: int("FAUCET_COOLDOWN_MS", 600_000, env),
        globalRateBurst: int("GLOBAL_RATE_BURST", 120, env),
        globalRatePerSec: int("GLOBAL_RATE_PER_SEC", 20, env),
    };
}

/**
 * One secret from a key file. The file is either the bare hex value or a dotenv file holding one of
 * `names`. The value never goes into a log line.
 */
export function readSecretFile(path: string, names: string[]): Hex {
    const text = readFileSync(path, "utf8").trim();
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    for (const line of lines) {
        const eq = line.indexOf("=");
        if (eq > 0 && names.includes(line.slice(0, eq).trim())) return normalizeHex(line.slice(eq + 1).trim());
    }
    if (lines.length === 1 && !lines[0]!.includes("=")) return normalizeHex(lines[0]!);
    throw new Error(`${path}: expected a bare hex key or one of ${names.join(", ")}`);
}

function normalizeHex(value: string): Hex {
    const v = value.replace(/^["']|["']$/g, "");
    const hex = v.startsWith("0x") ? v : `0x${v}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new Error("key must be 32 bytes of hex");
    return hex as Hex;
}
