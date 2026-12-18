// End-to-end private flow on BSC testnet (chain 97) with the published Privacy Pools v2 SDK
// (@0xbow/privacy-pools-v2-sdk 1.1.0) against our own deployment, relayer and ASP.
//
//   1. Alice and Bob register their keystores (keys derived from an EIP-712 signature)
//   2. Alice deposits native BNB                                   (deposit proof)
//   3. the ASP approves Alice's deposit label (root published on-chain)
//   4. Alice sends part of the note to Bob inside the pool, through the relayer (transact proof)
//   5. a fresh Bob session finds the note with his viewing key
//   6. Bob withdraws through the relayer to a fresh address; Bob's address sends nothing (transact proof)
//   7. extra: Bob issues a payment request, Alice pays it, Bob finds the payment by its tag
//   8. extra: Alice ragequits an unapproved deposit                (ragequit proof)
//
// Every step, proof and transaction is timed; the run is written to .state/<NETWORK>/flow-<time>.json.
// Usage: RPC_URL=... NETWORK=anvil-fork-97|bsc-testnet ./node_modules/.bin/tsx flow.ts [--no-mirror]
//   default (mirror mode): inject @twofold/chain-mirror (packages/chain-mirror) with PoolSessionBuilder.withRpcInteractor():
//             note, nullifier and Keystore reads are answered locally, the RPC sees only epoch-aligned bulk
//             reads (EPOCH_BLOCKS, default 10000); the mirror is verified against the on-chain roots at the end.
//   --no-mirror  run with the SDK's default ViemRPCInteractor (control mode).
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
    AddressSchema,
    CryptoService,
    Groth16Prover,
    HTTPClient,
    HttpASPDataProvider,
    NATIVE_ASSET_ADDRESS,
    NoteStatus,
    PoolSessionBuilder,
    RelayerInteractor,
    ViemRPCInteractor,
    bigintToHex,
    relayerInfoFromDetails,
    type Address,
    type Hash,
    type Hex,
    type IGroth16Prover,
    type IRPCInteractor,
    type Note,
    type ProtocolKeys,
    type RelayerChainDetails,
    type RelayerInfo,
} from "@0xbow/privacy-pools-v2-sdk";
import { createPublicClient, createWalletClient, formatEther, http, keccak256, parseEther, toBytes, zeroAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

import {
    ASP_URL,
    CIRCUITS_DIR,
    IS_FORK,
    LOGS_CHUNK,
    NETWORK,
    RELAYER_URL,
    RPC_URL,
    STATE_DIR,
    loadDeployment,
    readKey,
} from "./lib/env.js";

const MIRROR = !process.argv.includes("--no-mirror");
const EPOCH_BLOCKS = BigInt(process.env.EPOCH_BLOCKS ?? 10_000);
type ChainMirrorModule = typeof import("../../packages/chain-mirror/src/index.js");
let mirror: Awaited<ReturnType<ChainMirrorModule["createChainMirror"]>> | undefined;

const DEPOSIT = parseEther(process.env.DEPOSIT_BNB ?? (IS_FORK ? "0.1" : "0.01"));
const SEND_TO_BOB = (DEPOSIT * 40n) / 100n;
const WITHDRAW = (SEND_TO_BOB * 3n) / 4n; // the rest of Bob's note covers the relayer fee and stays shielded
const REQUEST = DEPOSIT / 10n;
const RAGEQUIT = DEPOSIT / 20n;

// ---------------------------------------------------------------------------------------------
// Run record

type EventKind = "tx" | "proof" | "test" | "benchmark";
interface FlowEvent {
    kind: EventKind;
    chain: string;
    ref: string;
    what: string;
    at: string;
    ms?: number;
    gasUsed?: string;
    block?: string;
}
interface StepRecord {
    step: string;
    ok: boolean;
    ms: number;
    detail?: unknown;
    error?: string;
}

const CHAIN_LABEL = IS_FORK ? "anvil-fork-97" : "bsc-testnet";
const events: FlowEvent[] = [];
const steps: StepRecord[] = [];
const runStarted = Date.now();

function record(kind: EventKind, ref: string, what: string, ms?: number): void {
    events.push({ kind, chain: CHAIN_LABEL, ref, what, at: new Date().toISOString(), ...(ms === undefined ? {} : { ms }) });
}

/** Records a mined transaction with its block and gas (fetched from the receipt). */
async function recordTx(hash: string, what: string): Promise<void> {
    const receipt = await publicClient.getTransactionReceipt({ hash: hash as Hex });
    events.push({
        kind: "tx",
        chain: CHAIN_LABEL,
        ref: hash,
        what,
        at: new Date().toISOString(),
        gasUsed: receipt.gasUsed.toString(),
        block: receipt.blockNumber.toString(),
    });
}

function log(line: string): void {
    console.log(`[flow +${((Date.now() - runStarted) / 1000).toFixed(1)}s] ${line}`);
}

/**
 * Runs and times one step. `detail` picks what goes into the run record (default: the result);
 * anything that holds sessions or keys must pass a `detail` that leaves them out.
 */
async function step<T>(
    name: string,
    work: () => Promise<T>,
    options: { optional?: boolean; detail?: (result: T) => unknown } = {},
): Promise<T | undefined> {
    const started = Date.now();
    prover.label = name;
    log(`>> ${name}`);
    try {
        const result = await work();
        const ms = Date.now() - started;
        steps.push({ step: name, ok: true, ms, detail: summarize(options.detail ? options.detail(result) : result) });
        log(`<< ${name} ok in ${(ms / 1000).toFixed(1)}s`);
        return result;
    } catch (error) {
        const ms = Date.now() - started;
        const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        steps.push({ step: name, ok: false, ms, error: message });
        log(`!! ${name} failed after ${(ms / 1000).toFixed(1)}s: ${message}`);
        if (!options.optional) throw error;
        return undefined;
    }
}

/** JSON-safe copy; drops anything secret-looking as a second line of defence. */
function summarize(value: unknown): unknown {
    return JSON.parse(
        JSON.stringify(value ?? null, (key, v) =>
            /private|secret|signature|keys?$/i.test(key) ? undefined : typeof v === "bigint" ? v.toString() : v,
        ),
    );
}

// ---------------------------------------------------------------------------------------------
// Proof timing: wraps the SDK's snarkjs prover; the circuit is identified by its wasm size.

class TimedProver implements IGroth16Prover {
    label = "setup";
    private readonly inner = new Groth16Prover();
    private readonly circuitByWasmSize = new Map<number, string>();

    constructor(circuitsDir: string) {
        for (const name of readdirSync(circuitsDir)) {
            try {
                this.circuitByWasmSize.set(statSync(join(circuitsDir, name, `${name}_js`, `${name}.wasm`)).size, name);
            } catch {
                // not a circuit directory
            }
        }
    }

    async fullProve(...args: Parameters<IGroth16Prover["fullProve"]>) {
        const circuit = this.circuitByWasmSize.get(args[1].byteLength) ?? `unknown(${args[1].byteLength}B)`;
        const started = Date.now();
        const result = await this.inner.fullProve(...args);
        const ms = Date.now() - started;
        record("proof", circuit, `Groth16 fullProve ${circuit} during "${this.label}"`, ms);
        log(`   proof ${circuit} ${(ms / 1000).toFixed(2)}s`);
        return result;
    }

    async verify(...args: Parameters<IGroth16Prover["verify"]>) {
        const started = Date.now();
        const ok = await this.inner.verify(...args);
        record("benchmark", "groth16-verify", `local Groth16 verify during "${this.label}" -> ${ok}`, Date.now() - started);
        return ok;
    }
}

const prover = new TimedProver(CIRCUITS_DIR);

// ---------------------------------------------------------------------------------------------
// Chain, relayer and ASP plumbing

const deployment = loadDeployment();
const chain = { ...bscTestnet, rpcUrls: { default: { http: [RPC_URL] } } };
const publicClient = createPublicClient({ chain, transport: http(RPC_URL), pollingInterval: IS_FORK ? 200 : 1_000 });

async function rpc(method: string, params: unknown[]): Promise<unknown> {
    const res = await fetch(RPC_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
}

/** Note discovery only settles SPENT/EXITED at or below the `finalized` block. */
async function settleFinality(): Promise<void> {
    const target = await publicClient.getBlockNumber();
    if (IS_FORK) {
        await rpc("anvil_mine", ["0x46"]); // anvil reports finalized = latest - 64
        return;
    }
    for (let i = 0; i < 120; i++) {
        const finalized = await publicClient.getBlock({ blockTag: "finalized" });
        if (finalized.number >= target) return;
        await new Promise((r) => setTimeout(r, 1_000));
    }
    throw new Error(`block ${target} not finalized after 120s`);
}

async function approveLabel(label: Hex): Promise<{ root: Hex; txId?: string; published: boolean }> {
    const res = await fetch(`${ASP_URL}/admin/approve-label`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`ASP approve-label -> ${res.status}: ${text}`);
    return JSON.parse(text);
}

async function loadRelayer(): Promise<{ info: RelayerInfo; interactor: RelayerInteractor }> {
    const res = await fetch(`${RELAYER_URL}/v1/details/evm/${deployment.chainId}`);
    if (!res.ok) throw new Error(`relayer details -> ${res.status}`);
    const details = (await res.json()) as RelayerChainDetails;
    if (details.contracts.relay.toLowerCase() !== deployment.contracts.privacyPoolRelay.toLowerCase()) {
        throw new Error(`relayer serves relay ${details.contracts.relay}, deployment has ${deployment.contracts.privacyPoolRelay}`);
    }
    const info = relayerInfoFromDetails({ url: RELAYER_URL, name: "twofold-chain97" }, details);
    const interactor = new RelayerInteractor({ relayers: [info], httpClient: new HTTPClient(), addressSchema: AddressSchema });
    return { info, interactor };
}

// ---------------------------------------------------------------------------------------------
// Accounts and sessions

interface Actor {
    name: string;
    address: Address;
    keys: ProtocolKeys;
    wallet: ReturnType<typeof createWalletClient>;
}

/** Protocol keys from an EIP-712 signature, as a wallet would derive them (deterministic per EOA). */
async function actor(name: string, keyName: string): Promise<Actor> {
    const account = privateKeyToAccount(readKey(keyName));
    const address = account.address as Address;
    const addressHash = keccak256(toBytes(address)) as Hex;
    const signature = (await account.signTypedData({
        domain: { name: "Twofold", version: "1", chainId: deployment.chainId },
        types: { KeyDerivation: [{ name: "purpose", type: "string" }, { name: "addressHash", type: "bytes32" }] },
        primaryType: "KeyDerivation",
        message: { purpose: "Privacy Pools v2 account keys", addressHash },
    })) as Hex;
    const derived = new CryptoService().deriveKeysFromSignature({
        signature,
        signerAddress: address,
        revocableKeyIndex: "0x0" as Hex,
        addressHash,
    });
    const keys: ProtocolKeys = {
        privateNullifyingKey: derived.privateNullifyingKey,
        privateRevocableKey: derived.privateRevocableKey,
        viewingPrivateKey: derived.viewingPrivateKey,
        viewingPublicKey: derived.viewingPublicKey,
        revocableKeyIndex: "0x0" as Hex,
    } as ProtocolKeys;
    const wallet = createWalletClient({ account, chain, transport: http(RPC_URL) });
    return { name, address, keys, wallet };
}

function aspProvider(): HttpASPDataProvider {
    return new HttpASPDataProvider({ aspUrl: ASP_URL, chainId: deployment.chainId, entrypointAddress: deployment.contracts.entrypoint, httpClient: new HTTPClient() });
}

/** --mirror: one chain mirror for the run, its upstream a plain ViemRPCInteractor (no minFromBlock: it would unalign ranges). */
async function startMirror(): Promise<void> {
    const { createChainMirror, MemoryStore, viemBlockSource } = (await import("../../packages/chain-mirror/src/index.js")) as ChainMirrorModule;
    mirror = await createChainMirror({
        chainId: deployment.chainId,
        deployment: {
            poolVault: deployment.contracts.poolVault,
            entrypoint: deployment.contracts.entrypoint,
            keystore: deployment.contracts.keystore,
            aspRegistry: deployment.contracts.aspRegistry,
            relay: deployment.contracts.privacyPoolRelay,
        },
        deploymentBlock: BigInt(deployment.deploymentBlock),
        epochBlocks: EPOCH_BLOCKS,
        upstream: new ViemRPCInteractor({ publicClient: publicClient as never, chunkSize: LOGS_CHUNK }),
        asp: aspProvider(),
        store: new MemoryStore(),
        blocks: viemBlockSource(publicClient as never),
    });
    await mirror.sync();
}

function session(who: Actor, relayer: RelayerInfo) {
    const base = {
        chainId: deployment.chainId,
        rpcUrl: RPC_URL,
        ownerAddress: who.address,
        deployment: {
            poolAddress: deployment.contracts.poolVault,
            entrypointAddress: deployment.contracts.entrypoint,
            keystoreAddress: deployment.contracts.keystore,
            aspRegistryAddress: deployment.contracts.aspRegistry,
            relaySwapsAddress: zeroAddress as Address,
        },
        deploymentBlock: bigintToHex(BigInt(deployment.deploymentBlock)),
        relayers: [relayer],
        protocolKeys: who.keys,
        circuitArtifactsDir: CIRCUITS_DIR,
        walletInteractor: { type: "viem" as const, walletClient: who.wallet as never },
    };
    if (mirror) {
        // The builder refuses aspUrl next to an ASP provider; the mirror's provider answers note events locally.
        return PoolSessionBuilder.fromConfig(base)
            .withRpcInteractor(mirror.rpcInteractor())
            .withAspDataProvider(mirror.aspDataProvider(aspProvider()))
            .withGroth16Prover(prover)
            .create();
    }
    const rpcInteractor: IRPCInteractor = new ViemRPCInteractor({
        publicClient: publicClient as never,
        chunkSize: LOGS_CHUNK,
        minFromBlock: BigInt(deployment.deploymentBlock),
    });
    return PoolSessionBuilder.fromConfig({ ...base, aspUrl: ASP_URL })
        .withRpcInteractor(rpcInteractor)
        .withGroth16Prover(prover)
        .create();
}

type Session = Awaited<ReturnType<typeof session>>;

async function discover(s: Session, fromBlock: Hex, want: (n: Note) => boolean): Promise<Note> {
    await settleFinality();
    for (let attempt = 0; attempt < 10; attempt++) {
        const discovered = await s.discoverNotes({ fromBlock });
        const known = (await s.exportAccount()).notes as Note[];
        const found = [...discovered, ...known].find(want);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 1_000));
    }
    const known = (await s.exportAccount()).notes.map((n) => `${n.commitment.slice(0, 10)}:${n.status}:${formatEther(BigInt(n.value))}`);
    throw new Error(`note not discovered; session knows [${known.join(", ")}]`);
}

async function noteOf(s: Session, commitment: Hash): Promise<Note | undefined> {
    return (await s.exportAccount()).notes.find((n) => n.commitment === commitment) as Note | undefined;
}

const bnb = (wei: bigint | Hex) => `${formatEther(BigInt(wei))} BNB`;

// ---------------------------------------------------------------------------------------------

async function main(): Promise<void> {
    mkdirSync(STATE_DIR, { recursive: true });
    log(`network ${NETWORK} rpc ${RPC_URL} pool ${deployment.contracts.poolVault} deploy block ${deployment.deploymentBlock}`);
    const fromBlock = bigintToHex(await publicClient.getBlockNumber());

    if (MIRROR) await step("0. mirror: sync from the deploy block", async () => {
        await startMirror();
        return { syncedTo: mirror!.syncedTo, epochBlocks: EPOCH_BLOCKS };
    });

    const setup = await step("setup: relayer discovery, key derivation, sessions", async () => {
        const relayer = await loadRelayer();
        const alice = await actor("alice", "ALICE_PRIVATE_KEY");
        const bob = await actor("bob", "BOB_PRIVATE_KEY");
        const aliceSession = await session(alice, relayer.info);
        const bobSession = await session(bob, relayer.info);
        return { relayer, alice, bob, aliceSession, bobSession };
    }, {
        detail: (r) => ({ relayer: r.relayer.info, alice: r.alice.address, bob: r.bob.address, circuitsDir: CIRCUITS_DIR }),
    });
    const { relayer, alice, bob, aliceSession, bobSession } = setup!;

    // 1. keystores ---------------------------------------------------------------------------
    for (const [who, s] of [[alice, aliceSession], [bob, bobSession]] as const) {
        await step(`1. register keystore: ${who.name}`, async () => {
            if (await s.isKeystoreRegistered()) return { alreadyRegistered: true };
            const receipts = await s.registerKeystore();
            for (const r of receipts) await recordTx(r.txHash, `${who.name} registers keystore (setAuthPolicy + viewing key), sent by ${who.address}`);
            return { txs: receipts.map((r) => r.txHash) };
        });
    }

    // 2. deposit -------------------------------------------------------------------------------
    const deposit = await step("2. Alice deposits native BNB", async () => {
        const prepared = await aliceSession.prepareDeposit({ tokenId: NATIVE_ASSET_ADDRESS as Address, value: bigintToHex(DEPOSIT) });
        const receipt = await aliceSession.executeDeposit(prepared);
        if (!receipt.status) throw new Error(`deposit reverted ${receipt.txHash}`);
        await recordTx(receipt.txHash, `Alice deposits ${bnb(DEPOSIT)} (Entrypoint.deposit, deposit proof)`);
        return { txHash: receipt.txHash, commitment: prepared.pendingNote.commitment, label: prepared.pendingNote.label };
    });
    const depositNote = deposit!;

    // 3. ASP approval --------------------------------------------------------------------------
    await step("3. ASP approves Alice's deposit label", async () => {
        const result = await approveLabel(depositNote.label as Hex);
        if (result.txId) await recordTx(result.txId, "ASP postman publishes the association-set root (ASPRegistry.updateASPRoot)");
        const note = await discover(aliceSession, fromBlock, (n) => n.commitment === depositNote.commitment && n.status === NoteStatus.ACTIVE);
        return { root: result.root, txId: result.txId, noteStatus: note.status };
    });

    // 4. private transfer Alice -> Bob ---------------------------------------------------------
    await step("4. Alice sends BNB to Bob inside the pool (relayed)", async () => {
        const params = {
            tokenId: NATIVE_ASSET_ADDRESS as Address,
            amount: bigintToHex(SEND_TO_BOB),
            inputCommitments: [depositNote.commitment as Hash],
            recipientDiscoveryData: { evmAddress: bob.address },
        };
        const prepared = await aliceSession.prepareTransfer(params);
        const option = prepared.relayOptions[0];
        if (!option) throw new Error("relayer returned no transfer quote");
        const result = await aliceSession.relayTransfer(option);
        if (!result.txReceipt.status) throw new Error(`relayed transfer reverted ${result.txReceipt.txHash}`);
        const tx = await publicClient.getTransaction({ hash: result.txReceipt.txHash });
        await recordTx(result.txReceipt.txHash, `relayer submits Alice's private transfer of ${bnb(SEND_TO_BOB)} to Bob (sender ${tx.from})`);
        return {
            txHash: result.txReceipt.txHash,
            submittedBy: tx.from,
            relayerFee: option.selectedQuote.quote.feeAmount,
            recipientNotes: result.recipientNotes?.map((n) => ({ commitment: n.commitment, value: n.value })),
        };
    });

    // 5. Bob discovers the note with his viewing key -------------------------------------------
    const bobNote = await step("5. Bob (fresh session) discovers the note with his viewing key", async () => {
        const fresh = await session(bob, relayer.info);
        const note = await discover(fresh, fromBlock, (n) => n.status === NoteStatus.ACTIVE && BigInt(n.value) === SEND_TO_BOB);
        return { session: fresh, note };
    }, {
        detail: (r) => ({ commitment: r.note.commitment, value: r.note.value, status: r.note.status, txHash: r.note.txHash }),
    });

    // 6. relayed withdrawal to a fresh address ------------------------------------------------
    await step("6. Bob withdraws through the relayer to a fresh address", async () => {
        const { session: bobFresh, note } = bobNote!;
        const recipient = (process.env.WITHDRAW_TO ?? privateKeyToAccount(generatePrivateKey()).address) as Address;
        const bobNonceBefore = await publicClient.getTransactionCount({ address: bob.address });
        const balanceBefore = await publicClient.getBalance({ address: recipient });
        const quote = await relayer.interactor.getWithdrawalQuote(relayer.info, {
            asset: NATIVE_ASSET_ADDRESS as Address,
            commit: true,
            recipient,
            extraGas: false,
            amount: WITHDRAW.toString(),
        });
        const receipt = await bobFresh.relayWithdraw({
            inputCommitments: [note.commitment],
            amount: bigintToHex(WITHDRAW),
            tokenId: NATIVE_ASSET_ADDRESS as Address,
            recipientAddress: recipient,
            selectedQuote: { relayerInfo: relayer.info, quote },
        });
        if (!receipt.status) throw new Error(`relayed withdrawal reverted ${receipt.txHash}`);
        const tx = await publicClient.getTransaction({ hash: receipt.txHash });
        const received = (await publicClient.getBalance({ address: recipient })) - balanceBefore;
        const bobNonceAfter = await publicClient.getTransactionCount({ address: bob.address });
        await recordTx(receipt.txHash, `relayer submits Bob's withdrawal of ${bnb(WITHDRAW)} to fresh ${recipient} (sender ${tx.from})`);
        if (received !== WITHDRAW) throw new Error(`recipient got ${received}, expected ${WITHDRAW}`);
        if (bobNonceAfter !== bobNonceBefore) throw new Error("Bob's address sent a transaction during the withdrawal");
        if (tx.from.toLowerCase() !== relayer.info.address.toLowerCase()) throw new Error(`withdrawal sent by ${tx.from}, not the relayer`);
        record("test", receipt.txHash, `recipient received exactly ${bnb(received)}; Bob nonce ${bobNonceBefore}->${bobNonceAfter}; tx.from = relayer`);
        return { txHash: receipt.txHash, recipient, received: received.toString(), relayerFee: quote.feeAmount, submittedBy: tx.from, bobNonceBefore, bobNonceAfter };
    });

    // 7. payment request (extra) ----------------------------------------------------------------
    await step(
        "7. payment request: Bob requests, Alice pays, Bob finds it by tag",
        async () => {
            const request = await bobSession.generatePaymentRequest({ amount: bigintToHex(REQUEST), tokenId: NATIVE_ASSET_ADDRESS as Address });
            const change = (await aliceSession.exportAccount()).notes.find(
                (n) => n.status === NoteStatus.ACTIVE && BigInt(n.value) >= REQUEST && n.commitment !== depositNote.commitment,
            );
            if (!change) throw new Error("Alice has no ACTIVE change note to pay with");
            const prepared = await aliceSession.prepareFulfillPaymentRequest({ paymentRequest: request, inputCommitments: [change.commitment] });
            const option = prepared.relayOptions[0];
            const result = option ? await aliceSession.relayTransfer(option) : await aliceSession.executeTransfer(prepared.executeOptions);
            if (!result.txReceipt.status) throw new Error(`payment reverted ${result.txReceipt.txHash}`);
            const tx = await publicClient.getTransaction({ hash: result.txReceipt.txHash });
            await recordTx(result.txReceipt.txHash, `Alice pays Bob's payment request of ${bnb(REQUEST)} (sender ${tx.from})`);
            const found = await discover(bobSession, fromBlock, (n) => n.status === NoteStatus.ACTIVE && BigInt(n.value) === REQUEST);
            record("test", found.commitment, "Bob's requesting session found the payment note by its tag");
            return { txHash: result.txReceipt.txHash, relayed: Boolean(option), submittedBy: tx.from, noteCommitment: found.commitment };
        },
        { optional: true },
    );

    // 8. ragequit (extra) ---------------------------------------------------------------------
    await step(
        "8. ragequit: Alice exits an unapproved deposit without the ASP",
        async () => {
            const prepared = await aliceSession.prepareDeposit({ tokenId: NATIVE_ASSET_ADDRESS as Address, value: bigintToHex(RAGEQUIT) });
            const dep = await aliceSession.executeDeposit(prepared);
            await recordTx(dep.txHash, `Alice deposits ${bnb(RAGEQUIT)} that the ASP never approves`);
            const before = await publicClient.getBalance({ address: alice.address });
            const receipt = await aliceSession.rageQuit({ commitment: prepared.pendingNote.commitment });
            if (!receipt.status) throw new Error(`ragequit reverted ${receipt.txHash}`);
            await recordTx(receipt.txHash, `Alice ragequits ${bnb(RAGEQUIT)} (PoolVault.ragequit, ragequit proof)`);
            const gained = (await publicClient.getBalance({ address: alice.address })) - before;
            await settleFinality();
            await aliceSession.discoverNotes({ fromBlock });
            const status = (await noteOf(aliceSession, prepared.pendingNote.commitment))?.status;
            return { depositTx: dep.txHash, ragequitTx: receipt.txHash, gainedAfterGas: gained.toString(), noteStatus: status };
        },
        { optional: true },
    );

    // Final balances
    await step("summary: shielded balances", async () => {
        const sum = async (s: Session) =>
            (await s.exportAccount()).notes
                .filter((n) => n.status === NoteStatus.ACTIVE)
                .reduce((acc, n) => acc + BigInt(n.value), 0n);
        await settleFinality();
        await aliceSession.discoverNotes({ fromBlock });
        return { aliceActive: bnb(await sum(aliceSession)), bobFreshActive: bobNote ? bnb(await sum(bobNote.session)) : "n/a" };
    }, { optional: true });

    if (mirror) await step("mirror: verify() against the on-chain roots", async () => {
        await mirror!.verify();
        return { syncedTo: mirror!.syncedTo, findings: mirror!.findings };
    });

}

main()
    .catch((error) => {
        process.exitCode = 1;
        log(`FAILED: ${error instanceof Error ? error.stack : String(error)}`);
    })
    .finally(() => {
        const file = join(STATE_DIR, `flow-${new Date(runStarted).toISOString().replace(/[:.]/g, "-")}.json`);
        writeFileSync(
            file,
            JSON.stringify(
                { network: NETWORK, rpcUrl: RPC_URL, deployment: deployment.contracts, startedAt: new Date(runStarted).toISOString(), totalMs: Date.now() - runStarted, steps, events },
                null,
                2,
            ) + "\n",
        );
        log(`run record: ${file}`);
        process.exit(process.exitCode ?? 0);
    });

