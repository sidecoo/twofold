// Day-1 end-to-end flow (infra/chain97/flow.ts) with a `--mirror` mode, plus the mirror's own
// end-to-end checks. Runs against a chain-97 anvil fork with our deployment, mock ASP and relayer.
//
//   (default)  the SDK's own wiring: ViemRPCInteractor straight to the RPC
//   --control  default wiring with the upstream recorder in record-only mode: counts the
//              user-specific reads the unmirrored SDK sends (proves the recorder is not vacuous)
//   --mirror   ChainMirror injected with PoolSessionBuilder.withRpcInteractor(); its upstream goes
//              through the recorder in fail-fast mode (any user-specific read fails the run) and
//              through lane L1's egress policy; afterwards:
//                - equivalence: every mirror answer for every note, nullifier and account of the
//                  run (plus absent values) against a direct contract read, and every SDK getLogs
//                  query against a direct one;
//                - verify(): roots recomputed from mirrored leaves = on-chain roots;
//                - a genuine ASP snapshot (built from chain data) verifies; tampered ones are
//                  detected;
//                - the recorder's full request log is re-judged against every user value seen.
//
// Steps 1-8 are the day-1 flow unchanged (register, deposit, approve, relayed transfer, discovery,
// relayed withdrawal, payment request, ragequit). Run record: infra/chain97/.state/<NETWORK>/.
// Usage: RPC_URL=... NETWORK=... ASP_PORT=... RELAYER_PORT=... tsx e2e/flow.ts [--mirror|--control]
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
    PoseidonHashService,
    RelayerInteractor,
    ViemRPCInteractor,
    bigintToHex,
    relayerInfoFromDetails,
    type Address,
    type EventSnapshot,
    type Hash,
    type Hex,
    type IASPDataProvider,
    type IGroth16Prover,
    type IHTTPClient,
    type IRPCInteractor,
    type Note,
    type ProtocolKeys,
    type RelayerChainDetails,
    type RelayerInfo,
} from "@0xbow/privacy-pools-v2-sdk";
import { createPublicClient, createWalletClient, formatEther, http, keccak256, parseEther, toBytes, zeroAddress, type Transport } from "viem";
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
} from "../../../infra/chain97/lib/env.js";
import { createChainMirror, MemoryStore, MirrorVerificationFailed, UpstreamRecorder, viemBlockSource, type Mirror } from "../src/index.js";
import {
    KEYSTORE_ABI,
    KEYSTORE_AUTH_EVENTS_ABI,
    KEYSTORE_EVENTS_ABI,
    POOL_VAULT_ABI,
    POOL_VAULT_DEPOSITED_EVENT_ABI,
    POOL_VAULT_LEAVES_INSERTED_ABI,
    POOL_VAULT_NOTE_EVENT_ABI,
    POOL_VAULT_RAGEQUIT_EVENT_ABI,
    POOL_VAULT_TRANSACTED_EVENT_ABI,
} from "../test/fixtures/sdk-1.1.0-abis.js";

const MODE = process.argv.includes("--mirror") ? "mirror" : process.argv.includes("--control") ? "control" : "default";
const EPOCH_BLOCKS = BigInt(process.env.EPOCH_BLOCKS ?? 1000);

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

const CHAIN_LABEL = IS_FORK ? NETWORK : "bsc-testnet";
const events: FlowEvent[] = [];
const steps: StepRecord[] = [];
const runStarted = Date.now();

function record(kind: EventKind, ref: string, what: string, ms?: number): void {
    events.push({ kind, chain: CHAIN_LABEL, ref, what, at: new Date().toISOString(), ...(ms === undefined ? {} : { ms }) });
}

async function recordTx(hash: string, what: string): Promise<void> {
    const receipt = await publicClient.getTransactionReceipt({ hash: hash as Hex });
    events.push({ kind: "tx", chain: CHAIN_LABEL, ref: hash, what, at: new Date().toISOString(), gasUsed: receipt.gasUsed.toString(), block: receipt.blockNumber.toString() });
}

function log(line: string): void {
    console.log(`[flow:${MODE} +${((Date.now() - runStarted) / 1000).toFixed(1)}s] ${line}`);
}

async function step<T>(name: string, work: () => Promise<T>, options: { optional?: boolean; detail?: (result: T) => unknown } = {}): Promise<T | undefined> {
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

function summarize(value: unknown): unknown {
    return JSON.parse(
        JSON.stringify(value ?? null, (key, v) => (/private|secret|signature|keys?$/i.test(key) ? undefined : typeof v === "bigint" ? v.toString() : v)),
    );
}

// ---------------------------------------------------------------------------------------------
// Proof timing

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
/** Test harness reads (balances, receipts, direct contract reads for the equivalence check). Never given to the SDK. */
const publicClient = createPublicClient({ chain, transport: http(RPC_URL), pollingInterval: IS_FORK ? 200 : 1_000 });

// The SDK's RPC traffic: through the recorder in control and mirror modes, and through lane L1's
// egress policy in mirror mode.
const recorder = new UpstreamRecorder({ epochBlocks: EPOCH_BLOCKS, failFast: MODE === "mirror" });
const l1Refusals: string[] = [];
let l1Policy: { checkRpc(method: string, params: unknown[]): void } | undefined;

function l1Checked(inner: Transport): Transport {
    return ((opts: Parameters<Transport>[0]) => {
        const t = inner(opts);
        return {
            ...t,
            request: async (args: { method: string; params?: unknown }) => {
                l1Policy?.checkRpc(args.method, (args.params as unknown[]) ?? []);
                return t.request(args as never);
            },
        };
    }) as unknown as Transport;
}

const sdkTransport = MODE === "default" ? http(RPC_URL) : recorder.transport(MODE === "mirror" ? l1Checked(http(RPC_URL)) : http(RPC_URL));
const sdkClient = createPublicClient({ chain, transport: sdkTransport, pollingInterval: IS_FORK ? 200 : 1_000 });

/** ASP HTTP requests the SDK makes: path class and query parameter names only (no values). */
const aspRequests: string[] = [];
function recordingHttpClient(inner: IHTTPClient): IHTTPClient {
    const note = (url: string) => {
        try {
            const u = new URL(url);
            if (u.origin === new URL(ASP_URL).origin) aspRequests.push(`${u.pathname}${[...u.searchParams.keys()].length ? `?${[...u.searchParams.keys()].join("&")}` : ""}`);
        } catch {
            // not a URL
        }
    };
    return {
        get: (url, options) => {
            note(url);
            return inner.get(url, options);
        },
        post: (url, body, options) => {
            note(url);
            return inner.post(url, body, options);
        },
        ...("getBinary" in inner ? { getBinary: (inner as { getBinary: (...a: unknown[]) => unknown }).getBinary.bind(inner) } : {}),
    } as IHTTPClient;
}
const sdkHttp = recordingHttpClient(new HTTPClient());

let mirror: Mirror | undefined;
const mirrorLog: string[] = [];

async function rpc(method: string, params: unknown[]): Promise<unknown> {
    const res = await fetch(RPC_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const body = (await res.json()) as { result?: unknown; error?: { message: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
}

async function settleFinality(): Promise<void> {
    const target = await publicClient.getBlockNumber();
    if (IS_FORK) {
        await rpc("anvil_mine", ["0x46"]);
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
    const res = await fetch(`${ASP_URL}/admin/approve-label`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label }) });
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

function aspProvider(): HttpASPDataProvider {
    return new HttpASPDataProvider({ aspUrl: ASP_URL, chainId: deployment.chainId, entrypointAddress: deployment.contracts.entrypoint, httpClient: sdkHttp });
}

async function setupMirror(): Promise<Mirror> {
    // Lane L1's egress policy, if that package is present (it is a parallel lane).
    try {
        const mod = (await import(/* @vite-ignore */ "../../nym-transport/src/egress.ts" as string)) as {
            createEgressPolicy(o: object): { checkRpc(method: string, params: unknown[]): void };
        };
        l1Policy = mod.createEgressPolicy({ mode: "strict", epochBlocks: EPOCH_BLOCKS, onRefusal: (what: string, reason: string) => l1Refusals.push(`${what}: ${reason}`) });
        log("L1 egress policy (strict) checks every upstream request");
    } catch (error) {
        log(`L1 egress policy not loaded (${error instanceof Error ? error.message : String(error)}); recorder only`);
    }
    // Upstream: a plain ViemRPCInteractor, no minFromBlock (it would raise aligned fromBlocks to the deploy block).
    const upstream = new ViemRPCInteractor({ publicClient: sdkClient as never, chunkSize: LOGS_CHUNK });
    const m = await createChainMirror({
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
        upstream,
        asp: aspProvider(),
        store: new MemoryStore(),
        blocks: viemBlockSource(sdkClient as never),
        logger: (line) => mirrorLog.push(`${new Date().toISOString()} ${line}`),
    });
    await m.sync();
    return m;
}

// ---------------------------------------------------------------------------------------------
// Accounts and sessions

interface Actor {
    name: string;
    address: Address;
    keys: ProtocolKeys;
    wallet: ReturnType<typeof createWalletClient>;
}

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
    const derived = new CryptoService().deriveKeysFromSignature({ signature, signerAddress: address, revocableKeyIndex: "0x0" as Hex, addressHash });
    const keys: ProtocolKeys = {
        privateNullifyingKey: derived.privateNullifyingKey,
        privateRevocableKey: derived.privateRevocableKey,
        viewingPrivateKey: derived.viewingPrivateKey,
        viewingPublicKey: derived.viewingPublicKey,
        revocableKeyIndex: "0x0" as Hex,
    } as ProtocolKeys;
    const wallet = createWalletClient({ account, chain, transport: http(RPC_URL) });
    recorder.addSensitive(address, keys.viewingPublicKey as string);
    return { name, address, keys, wallet };
}

function session(who: Actor, relayer: RelayerInfo) {
    const rpcInteractor: IRPCInteractor =
        MODE === "mirror"
            ? mirror!.rpcInteractor()
            : new ViemRPCInteractor({ publicClient: sdkClient as never, chunkSize: LOGS_CHUNK, minFromBlock: BigInt(deployment.deploymentBlock) });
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
    if (MODE === "mirror") {
        // The ASP comes in as a provider (the builder refuses aspUrl next to one): note events are
        // answered by the mirror, the event snapshot is checked against the chain.
        return PoolSessionBuilder.fromConfig(base)
            .withRpcInteractor(rpcInteractor)
            .withHttpClient(sdkHttp)
            .withAspDataProvider(mirror!.aspDataProvider(aspProvider()))
            .withGroth16Prover(prover)
            .create();
    }
    return PoolSessionBuilder.fromConfig({ ...base, aspUrl: ASP_URL })
        .withRpcInteractor(rpcInteractor)
        .withHttpClient(sdkHttp)
        .withGroth16Prover(prover)
        .create();
}

type Session = Awaited<ReturnType<typeof session>>;

/** Registers every commitment and nullifier a session holds as values that must never leave upstream. */
const hasher = PoseidonHashService.create();
const knownNotes = new Map<string, { commitment: Hash; owner: Actor }>();
async function track(s: Session, owner: Actor): Promise<void> {
    const h = await hasher;
    for (const n of (await s.exportAccount()).notes as Note[]) {
        if (knownNotes.has(n.commitment)) continue;
        knownNotes.set(n.commitment, { commitment: n.commitment, owner });
        recorder.addSensitive(BigInt(n.commitment), BigInt(h.hash([owner.keys.privateNullifyingKey as Hex, n.commitment])));
    }
}

async function discover(s: Session, fromBlock: Hex, want: (n: Note) => boolean): Promise<Note> {
    await settleFinality();
    for (let attempt = 0; attempt < 10; attempt++) {
        const discovered = await s.discoverNotes({ fromBlock });
        const known = (await s.exportAccount()).notes as Note[];
        const found = [...discovered, ...known].find(want);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 1_000));
    }
    const known = (await s.exportAccount()).notes.map((n) => `${n.status}:${formatEther(BigInt(n.value))}`);
    throw new Error(`note not discovered; session knows [${known.join(", ")}]`);
}

async function noteOf(s: Session, commitment: Hash): Promise<Note | undefined> {
    return (await s.exportAccount()).notes.find((n) => n.commitment === commitment) as Note | undefined;
}

const bnb = (wei: bigint | Hex) => `${formatEther(BigInt(wei))} BNB`;

// ---------------------------------------------------------------------------------------------
// Mirror checks (after the flow)

const EQUIVALENCE: { reads: number; mismatches: string[]; logQueries: number; logMismatches: string[] } = { reads: 0, mismatches: [], logQueries: 0, logMismatches: [] };

async function equivalence(m: Mirror, actors: Actor[], extraAccounts: Address[]): Promise<void> {
    const direct = new ViemRPCInteractor({ publicClient: publicClient as never });
    const local = m.rpcInteractor();
    const h = await hasher;
    const pool = deployment.contracts.poolVault;
    const keystore = deployment.contracts.keystore;
    const deployBlock = BigInt(deployment.deploymentBlock);
    const head = await publicClient.getBlockNumber();

    // Every commitment and nullifier on chain in the run, every note any session held, and absent values.
    const deposited = await direct.getLogsPaginated({ address: pool, events: POOL_VAULT_DEPOSITED_EVENT_ABI as never, fromBlock: deployBlock, toBlock: head });
    const transacted = await direct.getLogsPaginated({ address: pool, events: POOL_VAULT_TRANSACTED_EVENT_ABI as never, fromBlock: deployBlock, toBlock: head });
    const ragequits = await direct.getLogsPaginated({ address: pool, events: POOL_VAULT_RAGEQUIT_EVENT_ABI as never, fromBlock: deployBlock, toBlock: head });
    const commitments = new Set<bigint>();
    const nullifiers = new Set<bigint>();
    for (const l of deposited) commitments.add(l.args.outputCommitment as bigint);
    for (const l of transacted) {
        for (const c of l.args.outputCommitments as bigint[]) commitments.add(c);
        for (const n of l.args.nullifierHashes as bigint[]) nullifiers.add(n);
    }
    for (const l of ragequits) nullifiers.add(l.args.nullifierHash as bigint);
    for (const { commitment, owner } of knownNotes.values()) {
        commitments.add(BigInt(commitment));
        nullifiers.add(BigInt(h.hash([owner.keys.privateNullifyingKey as Hex, commitment])));
    }
    for (let i = 0; i < 3; i++) {
        commitments.add(BigInt(keccak256(toBytes(`absent-commitment-${i}-${runStarted}`))) >> 4n);
        nullifiers.add(BigInt(keccak256(toBytes(`absent-nullifier-${i}-${runStarted}`))) >> 4n);
    }
    const compare = async (label: string, q: { address: Address; abi: unknown; functionName: string; args: unknown[] }) => {
        const [a, b] = await Promise.all([local.readContract(q as never), direct.readContract(q as never)]);
        EQUIVALENCE.reads++;
        if (typeof a !== typeof b || a !== b) EQUIVALENCE.mismatches.push(`${label}: mirror ${String(a)} vs chain ${String(b)}`);
    };
    for (const c of commitments) await compare("commitments", { address: pool, abi: POOL_VAULT_ABI, functionName: "commitments", args: [c] });
    for (const n of nullifiers) await compare("spentNullifiers", { address: pool, abi: POOL_VAULT_ABI, functionName: "spentNullifiers", args: [n] });
    for (const a of [...actors.map((x) => x.address), ...extraAccounts]) {
        await compare("nullifyingKeys", { address: keystore, abi: KEYSTORE_ABI, functionName: "nullifyingKeys", args: [a] });
        await compare("viewingKeys", { address: keystore, abi: KEYSTORE_ABI, functionName: "viewingKeys", args: [a] });
    }

    // Every SDK getLogs query shape: full range, each event block alone, and open-ended.
    const blocks = new Set<bigint>([...deposited, ...transacted, ...ragequits].map((l) => BigInt(l.blockNumber)));
    const queries: { address: Address; events: unknown; fromBlock: bigint; toBlock?: bigint }[] = [];
    for (const [address, abis] of [
        [pool, [POOL_VAULT_LEAVES_INSERTED_ABI, POOL_VAULT_NOTE_EVENT_ABI, POOL_VAULT_TRANSACTED_EVENT_ABI, POOL_VAULT_DEPOSITED_EVENT_ABI, POOL_VAULT_RAGEQUIT_EVENT_ABI]],
        [keystore, [KEYSTORE_EVENTS_ABI, KEYSTORE_AUTH_EVENTS_ABI]],
    ] as const) {
        for (const events of abis) {
            queries.push({ address, events, fromBlock: deployBlock, toBlock: head });
            for (const b of blocks) queries.push({ address, events, fromBlock: b, toBlock: b });
        }
    }
    for (const q of queries) {
        const [a, b] = await Promise.all([local.getLogsPaginated(q as never), direct.getLogsPaginated(q as never)]);
        EQUIVALENCE.logQueries++;
        const sa = JSON.stringify(a, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));
        const sb = JSON.stringify(b, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));
        if (sa !== sb) EQUIVALENCE.logMismatches.push(`getLogs ${q.address.slice(0, 8)} ${q.fromBlock}..${q.toBlock}: ${a.length} vs ${b.length} logs`);
    }
    log(`equivalence: ${EQUIVALENCE.reads} reads (${commitments.size} commitments, ${nullifiers.size} nullifiers, ${actors.length + extraAccounts.length} accounts), ${EQUIVALENCE.logQueries} getLogs queries; mismatches ${EQUIVALENCE.mismatches.length + EQUIVALENCE.logMismatches.length}`);
    if (EQUIVALENCE.mismatches.length || EQUIVALENCE.logMismatches.length) {
        throw new Error(`mirror answers differ from the chain: ${[...EQUIVALENCE.mismatches, ...EQUIVALENCE.logMismatches].slice(0, 5).join("; ")}`);
    }
}

const TAMPER: { name: string; detected: boolean; findings: string[] }[] = [];

async function snapshotChecks(m: Mirror): Promise<void> {
    const genuine = await m.exportSnapshot();
    const upstream = new ViemRPCInteractor({ publicClient: createPublicClient({ chain, transport: http(RPC_URL) }) as never });
    const fresh = async (snapshot: EventSnapshot) => {
        const fail = () => Promise.reject(new Error("not served in this check"));
        const asp = { getRoot: fail, getLeaves: fail, getLabelStatus: fail, getASPPublicKey: fail, getNoteEvents: fail, getEventSnapshot: async () => structuredClone(snapshot) } as unknown as IASPDataProvider;
        const mm = await createChainMirror({
            ...m.options,
            upstream,
            asp,
            store: new MemoryStore(),
            blocks: viemBlockSource(publicClient as never),
            logger: undefined,
        });
        await mm.sync();
        return mm;
    };
    const good = await fresh(genuine);
    await good.verify();
    if (good.findings.length) throw new Error(`genuine snapshot flagged: ${good.findings.join("; ")}`);
    TAMPER.push({ name: "genuine snapshot", detected: false, findings: [] });
    const cases: [string, (s: EventSnapshot) => void][] = [
        ["deposit timestamp shifted by 1 s", (s) => (s.deposits[0]!.blockTimestamp = String(BigInt(s.deposits[0]!.blockTimestamp!) + 1n))],
        ["deposit row dropped", (s) => void s.deposits.pop()],
        ["state leaf changed", (s) => (s.leaves[0]!.leaf = `0x${(BigInt(s.leaves[0]!.leaf!) ^ 1n).toString(16)}` as Hex)],
        ["transact output commitment replaced", (s) => (s.transacts[0]!.outputCommitments[0] = "0x1234" as Hex)],
        ["ragequit nullifier changed", (s) => (s.ragequits[0]!.nullifierHash = "0x42" as Hex)],
        ["keystore leaf dropped", (s) => void s.keystoreLeaves.pop()],
    ];
    for (const [name, edit] of cases) {
        const bad = structuredClone(genuine);
        edit(bad);
        const mm = await fresh(bad);
        let detected = false;
        try {
            await mm.verify();
        } catch (error) {
            detected = error instanceof MirrorVerificationFailed;
        }
        TAMPER.push({ name, detected, findings: mm.findings.slice(0, 3) });
        if (!detected) throw new Error(`tampered snapshot not detected: ${name}`);
    }
    log(`snapshot: genuine verifies; ${cases.length}/${cases.length} tampered snapshots detected`);
}

// ---------------------------------------------------------------------------------------------

async function main(): Promise<void> {
    mkdirSync(STATE_DIR, { recursive: true });
    log(`network ${NETWORK} rpc ${RPC_URL} pool ${deployment.contracts.poolVault} deploy block ${deployment.deploymentBlock} epoch ${EPOCH_BLOCKS}`);
    const fromBlock = bigintToHex(await publicClient.getBlockNumber());

    if (MODE === "mirror") {
        mirror = (await step("0. mirror: initial sync from the deploy block", async () => {
            const m = await setupMirror();
            return m;
        }, { detail: (m) => ({ syncedTo: m.syncedTo, roots: m.roots() }) }))!;
    }

    const setup = await step("setup: relayer discovery, key derivation, sessions", async () => {
        const relayer = await loadRelayer();
        const alice = await actor("alice", "ALICE_PRIVATE_KEY");
        const bob = await actor("bob", "BOB_PRIVATE_KEY");
        const aliceSession = await session(alice, relayer.info);
        const bobSession = await session(bob, relayer.info);
        return { relayer, alice, bob, aliceSession, bobSession };
    }, { detail: (r) => ({ relayer: r.relayer.info, alice: r.alice.address, bob: r.bob.address, circuitsDir: CIRCUITS_DIR, mode: MODE }) });
    const { relayer, alice, bob, aliceSession, bobSession } = setup!;
    const recipients: Address[] = [];

    for (const [who, s] of [[alice, aliceSession], [bob, bobSession]] as const) {
        await step(`1. register keystore: ${who.name}`, async () => {
            if (await s.isKeystoreRegistered()) return { alreadyRegistered: true };
            const receipts = await s.registerKeystore();
            for (const r of receipts) await recordTx(r.txHash, `${who.name} registers keystore (setAuthPolicy + viewing key), sent by ${who.address}`);
            return { txs: receipts.map((r) => r.txHash) };
        });
    }

    const deposit = await step("2. Alice deposits native BNB", async () => {
        const prepared = await aliceSession.prepareDeposit({ tokenId: NATIVE_ASSET_ADDRESS as Address, value: bigintToHex(DEPOSIT) });
        recorder.addSensitive(BigInt(prepared.pendingNote.commitment));
        const receipt = await aliceSession.executeDeposit(prepared);
        if (!receipt.status) throw new Error(`deposit reverted ${receipt.txHash}`);
        await recordTx(receipt.txHash, `Alice deposits ${bnb(DEPOSIT)} (Entrypoint.deposit, deposit proof)`);
        await track(aliceSession, alice);
        return { txHash: receipt.txHash, commitment: prepared.pendingNote.commitment, label: prepared.pendingNote.label };
    });
    const depositNote = deposit!;

    await step("3. ASP approves Alice's deposit label", async () => {
        const result = await approveLabel(depositNote.label as Hex);
        if (result.txId) await recordTx(result.txId, "ASP postman publishes the association-set root (ASPRegistry.updateASPRoot)");
        const note = await discover(aliceSession, fromBlock, (n) => n.commitment === depositNote.commitment && n.status === NoteStatus.ACTIVE);
        return { root: result.root, txId: result.txId, noteStatus: note.status };
    });

    await step("4. Alice sends BNB to Bob inside the pool (relayed)", async () => {
        const params = { tokenId: NATIVE_ASSET_ADDRESS as Address, amount: bigintToHex(SEND_TO_BOB), inputCommitments: [depositNote.commitment as Hash], recipientDiscoveryData: { evmAddress: bob.address } };
        const prepared = await aliceSession.prepareTransfer(params);
        const option = prepared.relayOptions[0];
        if (!option) throw new Error("relayer returned no transfer quote");
        const result = await aliceSession.relayTransfer(option);
        if (!result.txReceipt.status) throw new Error(`relayed transfer reverted ${result.txReceipt.txHash}`);
        const tx = await publicClient.getTransaction({ hash: result.txReceipt.txHash });
        await recordTx(result.txReceipt.txHash, `relayer submits Alice's private transfer of ${bnb(SEND_TO_BOB)} to Bob (sender ${tx.from})`);
        for (const n of result.recipientNotes ?? []) recorder.addSensitive(BigInt(n.commitment));
        await track(aliceSession, alice);
        return { txHash: result.txReceipt.txHash, submittedBy: tx.from, relayerFee: option.selectedQuote.quote.feeAmount, recipientNotes: result.recipientNotes?.length };
    });

    const bobNote = await step("5. Bob (fresh session) discovers the note with his viewing key", async () => {
        const fresh = await session(bob, relayer.info);
        const note = await discover(fresh, fromBlock, (n) => n.status === NoteStatus.ACTIVE && BigInt(n.value) === SEND_TO_BOB);
        await track(fresh, bob);
        return { session: fresh, note };
    }, { detail: (r) => ({ value: r.note.value, status: r.note.status, txHash: r.note.txHash }) });

    await step("6. Bob withdraws through the relayer to a fresh address", async () => {
        const { session: bobFresh, note } = bobNote!;
        const recipient = (process.env.WITHDRAW_TO ?? privateKeyToAccount(generatePrivateKey()).address) as Address;
        recipients.push(recipient);
        recorder.addSensitive(recipient);
        const bobNonceBefore = await publicClient.getTransactionCount({ address: bob.address });
        const balanceBefore = await publicClient.getBalance({ address: recipient });
        const quote = await relayer.interactor.getWithdrawalQuote(relayer.info, { asset: NATIVE_ASSET_ADDRESS as Address, commit: true, recipient, extraGas: false, amount: WITHDRAW.toString() });
        const receipt = await bobFresh.relayWithdraw({ inputCommitments: [note.commitment], amount: bigintToHex(WITHDRAW), tokenId: NATIVE_ASSET_ADDRESS as Address, recipientAddress: recipient, selectedQuote: { relayerInfo: relayer.info, quote } });
        if (!receipt.status) throw new Error(`relayed withdrawal reverted ${receipt.txHash}`);
        const tx = await publicClient.getTransaction({ hash: receipt.txHash });
        const received = (await publicClient.getBalance({ address: recipient })) - balanceBefore;
        const bobNonceAfter = await publicClient.getTransactionCount({ address: bob.address });
        await recordTx(receipt.txHash, `relayer submits Bob's withdrawal of ${bnb(WITHDRAW)} to a fresh address (sender ${tx.from})`);
        if (received !== WITHDRAW) throw new Error(`recipient got ${received}, expected ${WITHDRAW}`);
        if (bobNonceAfter !== bobNonceBefore) throw new Error("Bob's address sent a transaction during the withdrawal");
        if (tx.from.toLowerCase() !== relayer.info.address.toLowerCase()) throw new Error(`withdrawal sent by ${tx.from}, not the relayer`);
        await track(bobFresh, bob);
        record("test", receipt.txHash, `recipient received exactly ${bnb(received)}; Bob nonce ${bobNonceBefore}->${bobNonceAfter}; tx.from = relayer`);
        return { txHash: receipt.txHash, received: received.toString(), relayerFee: quote.feeAmount, submittedBy: tx.from, bobNonceBefore, bobNonceAfter };
    });

    await step("7. payment request: Bob requests, Alice pays, Bob finds it by tag", async () => {
        const request = await bobSession.generatePaymentRequest({ amount: bigintToHex(REQUEST), tokenId: NATIVE_ASSET_ADDRESS as Address });
        const change = (await aliceSession.exportAccount()).notes.find((n) => n.status === NoteStatus.ACTIVE && BigInt(n.value) >= REQUEST && n.commitment !== depositNote.commitment);
        if (!change) throw new Error("Alice has no ACTIVE change note to pay with");
        const prepared = await aliceSession.prepareFulfillPaymentRequest({ paymentRequest: request, inputCommitments: [change.commitment] });
        const option = prepared.relayOptions[0];
        const result = option ? await aliceSession.relayTransfer(option) : await aliceSession.executeTransfer(prepared.executeOptions);
        if (!result.txReceipt.status) throw new Error(`payment reverted ${result.txReceipt.txHash}`);
        const tx = await publicClient.getTransaction({ hash: result.txReceipt.txHash });
        await recordTx(result.txReceipt.txHash, `Alice pays Bob's payment request of ${bnb(REQUEST)} (sender ${tx.from})`);
        await track(aliceSession, alice);
        const found = await discover(bobSession, fromBlock, (n) => n.status === NoteStatus.ACTIVE && BigInt(n.value) === REQUEST);
        await track(bobSession, bob);
        record("test", "payment-request", "Bob's requesting session found the payment note by its tag");
        return { txHash: result.txReceipt.txHash, relayed: Boolean(option), submittedBy: tx.from, found: Boolean(found) };
    }, { optional: true });

    await step("8. ragequit: Alice exits an unapproved deposit without the ASP", async () => {
        const prepared = await aliceSession.prepareDeposit({ tokenId: NATIVE_ASSET_ADDRESS as Address, value: bigintToHex(RAGEQUIT) });
        recorder.addSensitive(BigInt(prepared.pendingNote.commitment));
        const dep = await aliceSession.executeDeposit(prepared);
        await recordTx(dep.txHash, `Alice deposits ${bnb(RAGEQUIT)} that the ASP never approves`);
        await track(aliceSession, alice);
        const before = await publicClient.getBalance({ address: alice.address });
        const receipt = await aliceSession.rageQuit({ commitment: prepared.pendingNote.commitment });
        if (!receipt.status) throw new Error(`ragequit reverted ${receipt.txHash}`);
        await recordTx(receipt.txHash, `Alice ragequits ${bnb(RAGEQUIT)} (PoolVault.ragequit, ragequit proof)`);
        const gained = (await publicClient.getBalance({ address: alice.address })) - before;
        await settleFinality();
        await aliceSession.discoverNotes({ fromBlock });
        const status = (await noteOf(aliceSession, prepared.pendingNote.commitment))?.status;
        return { depositTx: dep.txHash, ragequitTx: receipt.txHash, gainedAfterGas: gained.toString(), noteStatus: status };
    }, { optional: true });

    await step("summary: shielded balances", async () => {
        const sum = async (s: Session) => (await s.exportAccount()).notes.filter((n) => n.status === NoteStatus.ACTIVE).reduce((acc, n) => acc + BigInt(n.value), 0n);
        await settleFinality();
        await aliceSession.discoverNotes({ fromBlock });
        await track(aliceSession, alice);
        await track(bobSession, bob);
        if (bobNote) await track(bobNote.session, bob);
        return { aliceActive: bnb(await sum(aliceSession)), bobFreshActive: bobNote ? bnb(await sum(bobNote.session)) : "n/a" };
    }, { optional: true });

    if (MODE === "mirror") {
        const m = mirror!;
        await step("M1. equivalence: mirror answers vs direct contract reads, every note of the run", () =>
            equivalence(m, [alice, bob], [...recipients, privateKeyToAccount(generatePrivateKey()).address as Address]),
        );
        await step("M2. verify(): mirrored roots = on-chain roots", async () => {
            await m.verify();
            return { syncedTo: m.syncedTo, roots: m.roots(), aspFindings: m.findings };
        });
        await step("M3. ASP snapshot: genuine verifies, tampered ones are detected", () => snapshotChecks(m));
    }
    await step(MODE === "mirror" ? "M4. upstream recorder: no user-specific request left" : "recorder summary", async () => {
        const late = recorder.recheck();
        const summary = recorder.summary();
        const noteEventCursors = aspRequests.filter((r) => r.includes("note-events")).length;
        const out = {
            requests: recorder.requests.length,
            sensitiveValues: recorder.sensitiveCount,
            violations: recorder.violations().length,
            violationsOnRecheck: late.length,
            violationKinds: [...new Set([...recorder.violations(), ...late].map((v) => v.reason))],
            byVerdict: summary.byVerdict,
            byWhat: summary.byWhat,
            l1Refusals,
            aspRequests: Object.fromEntries([...new Set(aspRequests)].map((r) => [r, aspRequests.filter((x) => x === r).length])),
            noteEventCursorsSentToAsp: noteEventCursors,
        };
        if (MODE === "mirror") {
            if (out.violations || out.violationsOnRecheck) throw new Error(`upstream carried user-specific requests: ${out.violationKinds.join("; ")}`);
            if (l1Refusals.length) throw new Error(`L1 egress policy refused: ${l1Refusals.slice(0, 3).join("; ")}`);
            if (noteEventCursors) throw new Error(`${noteEventCursors} note-events request(s) with cursors reached the ASP`);
        }
        log(`recorder: ${out.requests} requests, ${JSON.stringify(out.byVerdict)}, violations ${out.violations} (+${out.violationsOnRecheck} on recheck)`);
        return out;
    });
}

main()
    .catch((error) => {
        process.exitCode = 1;
        log(`FAILED: ${error instanceof Error ? error.stack : String(error)}`);
    })
    .finally(() => {
        const file = join(STATE_DIR, `flow-${MODE}-${new Date(runStarted).toISOString().replace(/[:.]/g, "-")}.json`);
        writeFileSync(
            file,
            JSON.stringify(
                {
                    network: NETWORK,
                    mode: MODE,
                    epochBlocks: EPOCH_BLOCKS.toString(),
                    rpcUrl: RPC_URL,
                    deployment: deployment.contracts,
                    startedAt: new Date(runStarted).toISOString(),
                    totalMs: Date.now() - runStarted,
                    steps,
                    events,
                    equivalence: MODE === "mirror" ? EQUIVALENCE : undefined,
                    tamper: MODE === "mirror" ? TAMPER : undefined,
                    mirrorLog: MODE === "mirror" ? mirrorLog : undefined,
                },
                (_k, v) => (typeof v === "bigint" ? v.toString() : v),
                2,
            ) + "\n",
        );
        log(`run record: ${file}`);
        process.exit(process.exitCode ?? 0);
    });
