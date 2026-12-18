// Test fixtures: throwaway keys (under S2-wallet/secrets, outside the repo), a stub chain client and
// synthetic pool events with real ASP ciphertexts.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
    CryptoService,
    NATIVE_ASSET_ADDRESS,
    NoteComputationService,
    PoseidonHashService,
    utils,
    type Hex,
} from "@0xbow/privacy-pools-v2-sdk";
import { x25519 } from "@noble/curves/ed25519.js";
import type { PublicClient } from "viem";

import { Asp } from "../src/asp.js";
import { loadConfig, type Config } from "../src/config.js";
import { IndexStore, type Row } from "../src/index-store.js";
import { StateStore } from "../src/state.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const SECRETS_DIR = resolve(HERE, "../../../../secrets/l3-asp");

export const DEPLOYMENT = {
    network: "test",
    chainId: 97,
    deploymentBlock: 1000,
    contracts: {
        aspRegistry: "0x7cfc35B82FEe38726a1469FAd8766576F4Ce8AB2",
        poolVault: "0x4e824723d59eB8392B577dc5114da4ddB46D59Fe",
        entrypoint: "0x03Fd87856Ee08E65852182877f667586E392bF6B",
        keystore: "0xe00207ff03b227002fA45e2BB35A96C0e86A1D11",
    },
};

export interface Fixture {
    config: Config;
    dataDir: string;
    aspPublicKey: Hex;
    aspKeyFile: string;
    head: { value: number };
    minAmount: { value: bigint };
}

/** Throwaway keys + a temp data dir. The postman key is a fresh random key (publishing is stubbed). */
export function makeFixture(extraEnv: Record<string, string> = {}): Fixture {
    mkdirSync(SECRETS_DIR, { recursive: true });
    const dataDir = mkdtempSync(join(SECRETS_DIR, "run-"));
    const priv = randomBytes(32);
    const aspKeyFile = join(dataDir, "asp.key");
    writeFileSync(aspKeyFile, `ASP_PRIVATE_KEY=0x${priv.toString("hex")}\n`);
    const postmanKeyFile = join(dataDir, "postman.key");
    writeFileSync(postmanKeyFile, `POSTMAN_PRIVATE_KEY=0x${randomBytes(32).toString("hex")}\n`);
    const deploymentFile = join(dataDir, "deployment.json");
    writeFileSync(deploymentFile, JSON.stringify(DEPLOYMENT));
    const config = loadConfig({
        NETWORK: "anvil-test",
        DEPLOYMENT_FILE: deploymentFile,
        DATA_DIR: join(dataDir, "state"),
        ASP_KEY_FILE: aspKeyFile,
        POSTMAN_KEY_FILE: postmanKeyFile,
        ASP_PORT: "0",
        BATCH_MODE: "manual",
        EPOCH_BLOCKS: "100",
        MIN_CONFIRMATIONS: "15",
        ...extraEnv,
    });
    return {
        config,
        dataDir,
        aspPublicKey: ("0x" + Buffer.from(x25519.getPublicKey(priv)).toString("hex")) as Hex,
        aspKeyFile,
        head: { value: 1100 },
        minAmount: { value: 1000n },
    };
}

export function stubClient(fx: Fixture): PublicClient {
    return {
        getBlockNumber: async () => BigInt(fx.head.value),
        readContract: async (args: { functionName: string }) =>
            args.functionName === "assets" ? { enabled: true, minAmount: fx.minAmount.value } : (() => { throw new Error("no root"); })(),
        getBlock: async () => ({ timestamp: 1_700_000_000n }),
        getGasPrice: async () => 100_000_000n,
    } as unknown as PublicClient;
}

export async function makeAsp(fx: Fixture): Promise<{ asp: Asp; index: IndexStore; store: StateStore; published: bigint[] }> {
    const index = new IndexStore(fx.config.dataDir, fx.config.deployment.deploymentBlock);
    const store = new StateStore(fx.config.dataDir, fx.config.deployment.deploymentBlock);
    const asp = await Asp.create(fx.config, index, store, () => {}, stubClient(fx));
    const published: bigint[] = [];
    asp.publisher = async (root) => {
        published.push(root);
        return `0x${"ab".repeat(32)}`;
    };
    return { asp, index, store, published };
}

let txCounter = 0;

/** Rows of one deposit: label + pool Deposited + entrypoint Deposited, all in one transaction. */
export async function depositRows(
    fx: Fixture,
    options: { block: number; depositor: string; value: bigint; encryptTo?: Hex },
): Promise<{ rows: Row[]; label: Hex; leaf: string }> {
    const crypto = new CryptoService();
    const hash = await PoseidonHashService.create();
    const notes = new NoteComputationService({ hashService: hash, cryptoService: crypto });
    const noteAddressHash = hash.hash([("0x" + randomBytes(31).toString("hex")) as Hex]);
    const value = ("0x" + options.value.toString(16)) as Hex;
    const depositSecret = crypto.generateSecret();
    const payload = { noteAddressHash, tokenId: NATIVE_ASSET_ADDRESS, value, depositSecret, metadata: "0x0" as Hex };
    const ciphertext = utils.encodeASPCipherText(payload, { aspPublicKey: options.encryptTo ?? fx.aspPublicKey }, { cryptoService: crypto });
    const precommitment = notes.computePrecommitment(noteAddressHash, NATIVE_ASSET_ADDRESS as Hex, value);
    const label = notes.computeLabel(precommitment, depositSecret);
    const commitment = BigInt(notes.computeFullCommitment({ noteAddressHash, tokenId: NATIVE_ASSET_ADDRESS as Hex, value, label }));
    const tx = `0x${(++txCounter).toString(16).padStart(64, "0")}`;
    const base = { b: options.block, tx };
    return {
        label,
        leaf: BigInt(hash.hash([label])).toString(),
        rows: [
            { k: "entry", ...base, li: 1, asset: NATIVE_ASSET_ADDRESS, depositor: options.depositor, value: options.value.toString(), fee: "0" },
            { k: "deposit", ...base, li: 2, commitment: commitment.toString(), asset: NATIVE_ASSET_ADDRESS, value: options.value.toString(), caller: fx.config.deployment.contracts.entrypoint },
            { k: "label", ...base, li: 3, ciphertext },
        ],
    };
}

/** Appends a synthetic chunk to the index and lets the ASP queue its labels. */
export function addChunk(asp: Asp, index: IndexStore, rows: Row[], to: number): void {
    const ts: Record<string, number> = {};
    for (const r of rows) ts[String(r.b)] = 1_700_000_000 + r.b;
    const chunk = { from: index.cursor + 1, to, rows, ts };
    index.append(chunk);
    asp.onChunk(chunk);
}
