// Yield flow on chain 97 (native-mode stack from deploy-yield.sh) with the published Privacy Pools v2
// SDK (@0xbow/privacy-pools-v2-sdk 1.1.0), our own deployment, relayer and mock ASP.
//
//   1. Alice registers her keystore
//   2. Alice yield-deposits native BNB: the router wraps msg.value into mock WBNB, supplies it to the
//      mock Aave pool, mints ppWETH shares and shields them                        (deposit proof)
//   3. the ASP approves the deposit label (root published on-chain)
//   4. Alice's session finds the note ACTIVE; its value in BNB is read at the live share rate
//   5. Alice withdraws through the relayer back to native BNB at a fresh address: the relayer submits
//      PPRouter.withdrawToUnderlying, the router redeems the shares, unwraps and pays BNB   (transact proof)
//   6. the spent note is SPENT after finality and a rescan
//
// Every request the SDK sends to the ASP is recorded, to answer whether the two yield feeds
// (ppusdc-rate-history, yield-deposits) are needed for these flows. Every tx and proof is timed; the
// run is written to .state/<NETWORK>/yield-flow-<time>.json.
// Usage: RPC_URL=... NETWORK=anvil-fork-97-l4 ./node_modules/.bin/tsx yield-flow.ts
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
    AddressSchema,
    CryptoService,
    Groth16Prover,
    HTTPClient,
    NoteStatus,
    PoolSessionBuilder,
    RelayerInteractor,
    ViemRPCInteractor,
    bigintToHex,
    relayerInfoFromDetails,
    type Address,
    type Hex,
    type IGroth16Prover,
    type Note,
    type ProtocolKeys,
    type RelayerChainDetails,
    type RelayerInfo,
    type YieldDeployment,
} from "@0xbow/privacy-pools-v2-sdk";
import { createPublicClient, createWalletClient, formatEther, http, keccak256, parseEther, toBytes } from "viem";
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
    type Deployment,
} from "./lib/env.js";

// ---------------------------------------------------------------------------------------------
// Run record

interface FlowEvent {
    kind: "tx" | "proof" | "test" | "benchmark" | "asp-request";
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
const events: FlowEvent[] = [];
const steps: StepRecord[] = [];
const runStarted = Date.now();

function record(kind: FlowEvent["kind"], ref: string, what: string, ms?: number): void {
    events.push({ kind, ref, what, at: new Date().toISOString(), ...(ms === undefined ? {} : { ms }) });
}
function log(line: string): void {
    console.log(`[yield-flow +${((Date.now() - runStarted) / 1000).toFixed(1)}s] ${line}`);
}
async function recordTx(hash: string, what: string): Promise<void> {
    const receipt = await publicClient.getTransactionReceipt({ hash: hash as Hex });
    events.push({
        kind: "tx",
        ref: hash,
        what,
        at: new Date().toISOString(),
        gasUsed: receipt.gasUsed.toString(),
        block: receipt.blockNumber.toString(),
    });
}
function summarize(value: unknown): unknown {
    return JSON.parse(
        JSON.stringify(value ?? null, (key, v) =>
            /private|secret|signature|keys?$/i.test(key) ? undefined : typeof v === "bigint" ? v.toString() : v,
        ),
    );
}
async function step<T>(name: string, work: () => Promise<T>, detail?: (r: T) => unknown): Promise<T> {
    const started = Date.now();
    prover.label = name;
    log(`>> ${name}`);
    try {
        const result = await work();
        const ms = Date.now() - started;
        steps.push({ step: name, ok: true, ms, detail: summarize(detail ? detail(result) : result) });
        log(`<< ${name} ok in ${(ms / 1000).toFixed(1)}s`);
        return result;
    } catch (error) {
        const ms = Date.now() - started;
        const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        steps.push({ step: name, ok: false, ms, error: message });
        log(`!! ${name} failed after ${(ms / 1000).toFixed(1)}s: ${message}`);
        throw error;
    }
}

// ---------------------------------------------------------------------------------------------
// Proof timing and ASP request recording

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

/** Records the route class of every GET/POST the SDK makes through it (ASP and relayer alike). */
class RecordingHttpClient extends HTTPClient {
    override async get<T>(url: string, options?: Parameters<HTTPClient["get"]>[1]): Promise<T> {
        const route = routeOf(url);
        try {
            const result = await super.get<T>(url, options);
            record("asp-request", route, `GET ${route} -> 200`);
            return result;
        } catch (error) {
            const status = (error as { status?: number }).status ?? "error";
            record("asp-request", route, `GET ${route} -> ${status}`);
            throw error;
        }
    }
}
function routeOf(url: string): string {
    const u = new URL(url);
    return `${u.host}${u.pathname}${u.search ? `?${[...u.searchParams.keys()].join("&")}` : ""}`;
}

// ---------------------------------------------------------------------------------------------
// Chain, relayer and ASP plumbing

const deployment = loadDeployment() as Deployment & {
    swaps?: { relaySwaps: Address };
    yield?: { native: { share: Address; zap: Address; router: Address; underlying: Address; shareDecimals: number; underlyingDecimals: number } };
};
if (!deployment.yield?.native || !deployment.swaps) throw new Error("deployment has no yield section; run deploy-yield.sh first");
const Y = deployment.yield.native;

const BUDGET = parseEther(process.env.YIELD_BUDGET_BNB ?? "0.05");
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

async function approveLabel(label: Hex): Promise<{ root: Hex; txId?: string }> {
    const res = await fetch(`${ASP_URL}/admin/approve-label`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`ASP approve-label -> ${res.status}: ${text}`);
    return JSON.parse(text);
}

const http_ = new RecordingHttpClient();

async function loadRelayer(): Promise<{ info: RelayerInfo; interactor: RelayerInteractor; details: RelayerChainDetails }> {
    const res = await fetch(`${RELAYER_URL}/v1/details/evm/${deployment.chainId}`);
    if (!res.ok) throw new Error(`relayer details -> ${res.status}`);
    const details = (await res.json()) as RelayerChainDetails;
    const info = relayerInfoFromDetails({ url: RELAYER_URL, name: "twofold-chain97-l4" }, details);
    const interactor = new RelayerInteractor({ relayers: [info], httpClient: http_, addressSchema: AddressSchema });
    return { info, interactor, details };
}

// ---------------------------------------------------------------------------------------------
// Account and session

async function actor(keyName: string) {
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
    const keys = {
        privateNullifyingKey: derived.privateNullifyingKey,
        privateRevocableKey: derived.privateRevocableKey,
        viewingPrivateKey: derived.viewingPrivateKey,
        viewingPublicKey: derived.viewingPublicKey,
        revocableKeyIndex: "0x0" as Hex,
    } as ProtocolKeys;
    const wallet = createWalletClient({ account, chain, transport: http(RPC_URL) });
    return { address, keys, wallet };
}

const yieldDeployment: YieldDeployment = {
    ppRouter: Y.router,
    nativeMode: true,
    zap: Y.zap,
    ppUSDC: Y.share,
    ppUSDCDecimals: Y.shareDecimals,
    underlying: Y.underlying,
    underlyingDecimals: Y.underlyingDecimals,
    underlyingSymbol: "WETH",
};

function session(who: Awaited<ReturnType<typeof actor>>, relayer: RelayerInfo) {
    return PoolSessionBuilder.fromConfig({
        chainId: deployment.chainId,
        rpcUrl: RPC_URL,
        ownerAddress: who.address,
        deployment: {
            poolAddress: deployment.contracts.poolVault,
            entrypointAddress: deployment.contracts.entrypoint,
            keystoreAddress: deployment.contracts.keystore,
            aspRegistryAddress: deployment.contracts.aspRegistry,
            relaySwapsAddress: deployment.swaps!.relaySwaps,
        },
        deploymentBlock: bigintToHex(BigInt(deployment.deploymentBlock)),
        aspUrl: ASP_URL,
        relayers: [relayer],
        protocolKeys: who.keys,
        circuitArtifactsDir: CIRCUITS_DIR,
        walletInteractor: { type: "viem", walletClient: who.wallet as never },
    })
        .withHttpClient(http_)
        .withRpcInteractor(
            new ViemRPCInteractor({
                publicClient: publicClient as never,
                chunkSize: LOGS_CHUNK,
                minFromBlock: BigInt(deployment.deploymentBlock),
            }),
        )
        .withGroth16Prover(prover)
        .withYieldDeployments([yieldDeployment])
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

const bnb = (wei: bigint | Hex) => `${formatEther(BigInt(wei))} BNB`;

// ---------------------------------------------------------------------------------------------

async function main(): Promise<void> {
    mkdirSync(STATE_DIR, { recursive: true });
    log(`network ${NETWORK} rpc ${RPC_URL} pool ${deployment.contracts.poolVault} router ${Y.router} share ${Y.share}`);
    const fromBlock = bigintToHex(await publicClient.getBlockNumber());

    const { relayer, alice, aliceSession, yieldSessions } = await step(
        "setup: relayer discovery, key derivation, session with the native yield deployment",
        async () => {
            const relayer = await loadRelayer();
            if (!relayer.details.yield?.some((y) => y.ppToken.toLowerCase() === Y.share.toLowerCase())) {
                throw new Error("relayer /v1/details does not publish the ppWETH wrapper");
            }
            const alice = await actor("ALICE_PRIVATE_KEY");
            const aliceSession = await session(alice, relayer.info);
            const yieldSessions = aliceSession.yieldFor(Y.share);
            if (!yieldSessions) throw new Error("session has no yield namespace for the share");
            return { relayer, alice, aliceSession, yieldSessions };
        },
        (r) => ({ relayer: r.relayer.info, alice: r.alice.address, yieldPublished: r.relayer.details.yield }),
    );

    await step("1. Alice registers her keystore", async () => {
        if (await aliceSession.isKeystoreRegistered()) return { alreadyRegistered: true };
        const receipts = await aliceSession.registerKeystore();
        for (const r of receipts) await recordTx(r.txHash, "Alice registers keystore (setAuthPolicy + viewing key)");
        return { txs: receipts.map((r) => r.txHash) };
    });

    // 2. yield deposit of native BNB --------------------------------------------------------------
    const deposit = await step("2. Alice yield-deposits native BNB (wrap, supply to mock Aave, shield ppWETH)", async () => {
        const sized = await yieldSessions.deposit.sizeSharesForBudget(BUDGET);
        const prepared = await yieldSessions.deposit.prepareYieldDeposit({ value: sized.shares, maxUnderlyingIn: sized.maxUnderlyingIn });
        if (prepared.approvalTxs.length !== 0) throw new Error("native mode should need no approval");
        const balanceBefore = await publicClient.getBalance({ address: alice.address });
        const tx = prepared.depositTx as { to: Address; data: Hex; value: string };
        const hash = await alice.wallet.sendTransaction({ to: tx.to, data: tx.data, value: BigInt(tx.value), chain: null, account: alice.wallet.account! });
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") throw new Error(`yield deposit reverted ${hash}`);
        await recordTx(hash, `Alice yield-deposits up to ${bnb(sized.maxUnderlyingIn)} BNB for ${formatEther(sized.shares)} ppWETH shares (PPRouter native deposit, deposit proof)`);
        const spent = balanceBefore - (await publicClient.getBalance({ address: alice.address }));
        const gasCost = receipt.gasUsed * receipt.effectiveGasPrice;
        return {
            txHash: hash,
            shares: sized.shares.toString(),
            underlyingNeeded: prepared.underlyingNeeded.toString(),
            maxUnderlyingIn: prepared.maxUnderlyingIn.toString(),
            sentValue: tx.value,
            bnbSpentIncludingGas: spent.toString(),
            gasCost: gasCost.toString(),
            commitment: prepared.pendingNote.commitment,
            label: prepared.pendingNote.label,
            value: prepared.pendingNote.value,
        };
    });

    // 3. ASP approval -----------------------------------------------------------------------------
    await step("3. ASP approves the yield deposit label", async () => {
        const result = await approveLabel(deposit.label as Hex);
        if (result.txId) await recordTx(result.txId, "ASP postman publishes the association-set root (ASPRegistry.updateASPRoot)");
        const note = await discover(aliceSession, fromBlock, (n) => n.commitment === deposit.commitment && n.status === NoteStatus.ACTIVE);
        return { root: result.root, noteStatus: note.status };
    });

    // 4. valuation ---------------------------------------------------------------------------------
    const worth = await step("4. value the shielded note in BNB at the live share rate", async () => {
        const underlying = await yieldSessions.token.previewRedeem(BigInt(deposit.value));
        if (underlying <= 0n || underlying > BUDGET) throw new Error(`previewRedeem ${underlying} outside (0, ${BUDGET}]`);
        return { shares: deposit.value, previewRedeem: underlying.toString(), inBnb: bnb(underlying) };
    });

    // 5. relayed yield withdrawal back to native BNB ------------------------------------------------
    const withdrawal = await step("5. Alice withdraws through the relayer back to native BNB at a fresh address", async () => {
        const recipient = privateKeyToAccount(generatePrivateKey()).address as Address;
        const router = { ...relayer.info, processorAddress: Y.router as Address };
        const note = (await aliceSession.exportAccount()).notes.find((n) => n.commitment === deposit.commitment) as Note;
        const quote = await relayer.interactor.getWithdrawalQuote(router, {
            asset: Y.share,
            commit: true,
            recipient,
            extraGas: false,
            amount: ((BigInt(note.value) * 9n) / 10n).toString(),
        });
        const prepared = await yieldSessions.withdraw.prepareYieldWithdrawRelay({
            inputCommitments: [note.commitment],
            amount: BigInt(quote.amountSent),
            amountOut: BigInt(quote.amountSent),
            recipient,
            signedFeeCommitment: quote.feeCommitment,
        });
        const aliceNonceBefore = await publicClient.getTransactionCount({ address: alice.address });
        const balanceBefore = await publicClient.getBalance({ address: recipient });
        const hash = await relayer.interactor.relayWithdrawal(router, prepared.relayParams);
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") throw new Error(`relayed yield withdrawal ${hash} reverted`);
        const tx = await publicClient.getTransaction({ hash });
        const received = (await publicClient.getBalance({ address: recipient })) - balanceBefore;
        const aliceNonceAfter = await publicClient.getTransactionCount({ address: alice.address });
        await recordTx(hash, `relayer submits Alice's yield withdrawal (PPRouter.withdrawToUnderlying) to fresh ${recipient} (sender ${tx.from})`);
        if (received < prepared.minUnderlyingOut) throw new Error(`recipient got ${received} BNB-wei, floor ${prepared.minUnderlyingOut}`);
        if (tx.from.toLowerCase() !== relayer.info.address.toLowerCase()) throw new Error(`withdrawal sent by ${tx.from}, not the relayer`);
        if (aliceNonceAfter !== aliceNonceBefore) throw new Error("Alice's address sent a transaction during the withdrawal");
        // the recipient got native BNB, not wrapped BNB
        const wrapped = await publicClient.readContract({
            address: Y.underlying,
            abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] }],
            functionName: "balanceOf",
            args: [recipient],
        });
        if (wrapped !== 0n) throw new Error(`recipient holds ${wrapped} wrapped BNB; expected native only`);
        record("test", hash, `recipient received ${bnb(received)} native (floor ${bnb(prepared.minUnderlyingOut)}, quote ${bnb(prepared.quotedUnderlyingOut)}); no wrapped BNB; Alice nonce ${aliceNonceBefore}->${aliceNonceAfter}; tx.from = relayer`);
        return {
            txHash: hash,
            recipient,
            received: received.toString(),
            minUnderlyingOut: prepared.minUnderlyingOut.toString(),
            quotedUnderlyingOut: prepared.quotedUnderlyingOut.toString(),
            amountSent: quote.amountSent,
            relayerFee: quote.feeAmount,
            submittedBy: tx.from,
            aliceNonceBefore,
            aliceNonceAfter,
            changeNotes: prepared.changePendingNotes.map((n) => ({ commitment: n.commitment, value: n.value })),
        };
    });

    // 6. spent note --------------------------------------------------------------------------------
    await step("6. the spent yield note is SPENT after finality and a rescan", async () => {
        await settleFinality();
        await aliceSession.discoverNotes({ fromBlock });
        const note = (await aliceSession.exportAccount()).notes.find((n) => n.commitment === deposit.commitment);
        if (note?.status !== NoteStatus.SPENT) throw new Error(`note status ${note?.status}`);
        return { status: note.status };
    });

    log(`worth ${JSON.stringify(worth)} withdrawal received ${withdrawal.received}`);
}

main()
    .catch((error) => {
        process.exitCode = 1;
        log(`FAILED: ${error instanceof Error ? error.stack : String(error)}`);
    })
    .finally(() => {
        const aspRoutes = [...new Set(events.filter((e) => e.kind === "asp-request").map((e) => e.what))].sort();
        const file = join(STATE_DIR, `yield-flow-${new Date(runStarted).toISOString().replace(/[:.]/g, "-")}.json`);
        writeFileSync(
            file,
            JSON.stringify(
                { network: NETWORK, rpcUrl: RPC_URL, deployment: deployment.contracts, yield: Y, startedAt: new Date(runStarted).toISOString(), totalMs: Date.now() - runStarted, steps, aspRoutes, events },
                null,
                2,
            ) + "\n",
        );
        log(`run record: ${file}`);
        process.exit(process.exitCode ?? 0);
    });
