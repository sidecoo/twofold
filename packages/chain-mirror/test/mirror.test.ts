import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
    createEvmKeystoreInteractor,
    createEvmPoolVaultInteractor,
    ViemRPCInteractor,
    type EventSnapshot,
    type IASPDataProvider,
    type IRPCInteractor,
} from "@0xbow/privacy-pools-v2-sdk";
import {
    ERC20_ABI,
    KEYSTORE_ABI,
    KEYSTORE_AUTH_EVENTS_ABI,
    KEYSTORE_EVENTS_ABI,
    POOL_VAULT_ABI,
    POOL_VAULT_ALL_EVENTS_ABI,
    POOL_VAULT_DEPOSITED_EVENT_ABI,
    POOL_VAULT_EVENTS_ABI,
    POOL_VAULT_LEAVES_INSERTED_ABI,
    POOL_VAULT_NOTE_EVENT_ABI,
    POOL_VAULT_RAGEQUIT_EVENT_ABI,
    POOL_VAULT_TRANSACTED_EVENT_ABI,
} from "./fixtures/sdk-1.1.0-abis.js";
import { indexedDB as fakeIndexedDB } from "fake-indexeddb";
import { createPublicClient, keccak256, parseAbi, toHex, type Abi, type Hex, type Transport } from "viem";
import { beforeAll, describe, expect, it } from "vitest";

import { createChainMirror, viemBlockSource, type Mirror } from "../src/mirror.js";
import { MirrorNotSynced, MirrorVerificationFailed, UserSpecificReadRefused } from "../src/errors.js";
import { UpstreamRecorder } from "../src/recorder.js";
import { FileStore, IndexedDBStore, MemoryStore, type MirrorStore } from "../src/store.js";
import { FakeChain, KEYSTORE, OTHER, POOL } from "./fake-chain.js";

const E = 100n;
const START = 1_000_437n;
const DEPLOY = START + 1n;
const ALICE = "0xa11ce00000000000000000000000000000000a11" as Hex;
const BOB = "0xb0b0000000000000000000000000000000000b0b" as Hex;
const CAROL = "0xca401000000000000000000000000000000ca401" as Hex;
const vk = (s: string) => keccak256(toHex(s));
const field = (s: string) => BigInt(keccak256(toHex(s))) >> 8n;

// Lane L1's egress policy (packages/nym-transport): every upstream request of the mirror must pass it too.
interface EgressPolicy {
    checkRpc(method: string, params: unknown[]): void;
}
const L1_EGRESS = "../../nym-transport/src/egress.ts";
let l1Policy: EgressPolicy;
const l1Refusals: string[] = [];
beforeAll(async () => {
    const mod = (await import(/* @vite-ignore */ L1_EGRESS)) as { createEgressPolicy(o: object): EgressPolicy };
    l1Policy = mod.createEgressPolicy({ mode: "strict", epochBlocks: E, onRefusal: (what: string, reason: string) => l1Refusals.push(`${what}: ${reason}`) });
});
function l1Checked(inner: Transport): Transport {
    return ((opts: Parameters<Transport>[0]) => {
        const t = inner(opts);
        return {
            ...t,
            request: async (args: { method: string; params?: unknown }) => {
                l1Policy.checkRpc(args.method, (args.params as unknown[]) ?? []);
                return t.request(args as never);
            },
        };
    }) as unknown as Transport;
}

interface Rig {
    chain: FakeChain;
    recorder: UpstreamRecorder;
    upstream: IRPCInteractor;
    direct: IRPCInteractor;
    mirror: Mirror;
    commitments: bigint[];
    nullifiers: bigint[];
}

async function populate(chain: FakeChain) {
    const c = ["c1", "c2", "c3", "c4", "c5"].map(field);
    const n = ["n1", "n2", "n3"].map(field);
    chain.register(ALICE, field("nkA"), field("dA"), vk("vkA"));
    chain.mine(40);
    chain.register(BOB, field("nkB"), field("dB"), vk("vkB"));
    chain.deposit(c[0]!);
    chain.mine(130); // crosses epoch boundaries
    chain.deposit(c[1]!);
    chain.transact([c[2]!, c[3]!], [n[0]!]);
    chain.transact([c[4]!], [n[1]!], true); // second transact in the same block
    chain.mine(7);
    chain.updateAuth(ALICE, field("dA2"));
    chain.ragequit(c[1]!, n[2]!, field("label"));
    chain.mine(3);
    return { commitments: c, nullifiers: n };
}

async function rig(opts: { store?: MirrorStore; asp?: IASPDataProvider; blocks?: boolean; chain?: FakeChain } = {}): Promise<Rig> {
    const chain = opts.chain ?? (await FakeChain.create(START));
    const values = opts.chain ? { commitments: [], nullifiers: [] } : await populate(chain);
    const recorder = new UpstreamRecorder({ epochBlocks: E, failFast: true });
    recorder.addSensitive(...values.commitments, ...values.nullifiers, ALICE, BOB, CAROL, vk("vkA"), vk("vkB"));
    const client = createPublicClient({ transport: recorder.transport(l1Checked(chain.transport())) });
    const upstream = new ViemRPCInteractor({ publicClient: client as never });
    const direct = new ViemRPCInteractor({ publicClient: createPublicClient({ transport: chain.transport() }) as never });
    const mirror = await createChainMirror({
        chainId: 97,
        deployment: { poolVault: POOL, keystore: KEYSTORE, entrypoint: OTHER, aspRegistry: OTHER, relay: OTHER },
        deploymentBlock: DEPLOY,
        epochBlocks: E,
        upstream,
        store: opts.store ?? new MemoryStore(),
        ...(opts.blocks === false ? {} : { blocks: viemBlockSource(client as never) }),
        ...(opts.asp ? { asp: opts.asp } : {}),
        maxLogRange: 1000n,
    });
    return { chain, recorder, upstream, direct, mirror, ...values };
}

function snapshotAsp(snapshot: EventSnapshot): IASPDataProvider {
    const no = () => Promise.reject(new Error("not served"));
    return { getRoot: no, getLeaves: no, getLabelStatus: no, getASPPublicKey: no, getEventSnapshot: async () => structuredClone(snapshot), getNoteEvents: no } as IASPDataProvider;
}

const SDK_POOL_EVENT_ABIS = [
    POOL_VAULT_LEAVES_INSERTED_ABI,
    POOL_VAULT_NOTE_EVENT_ABI,
    POOL_VAULT_TRANSACTED_EVENT_ABI,
    POOL_VAULT_DEPOSITED_EVENT_ABI,
    POOL_VAULT_RAGEQUIT_EVENT_ABI,
    POOL_VAULT_ALL_EVENTS_ABI,
    POOL_VAULT_EVENTS_ABI,
] as const;
const SDK_KEYSTORE_EVENT_ABIS = [KEYSTORE_EVENTS_ABI, KEYSTORE_AUTH_EVENTS_ABI] as const;

describe("ChainMirror on a fake chain", () => {
    let r: Rig;
    beforeAll(async () => {
        r = await rig();
        await r.mirror.sync();
    });

    it("answers the four targeted reads exactly as the contracts do", async () => {
        const local = r.mirror.rpcInteractor();
        const absent = [field("never-1"), field("never-2")];
        for (const c of [...r.commitments, ...absent]) {
            const q = { address: POOL, abi: POOL_VAULT_ABI, functionName: "commitments", args: [c] } as const;
            expect(await local.readContract(q)).toStrictEqual(await r.direct.readContract(q));
        }
        for (const n of [...r.nullifiers, ...absent]) {
            const q = { address: POOL, abi: POOL_VAULT_ABI, functionName: "spentNullifiers", args: [n] } as const;
            expect(await local.readContract(q)).toStrictEqual(await r.direct.readContract(q));
        }
        for (const a of [ALICE, BOB, CAROL]) {
            for (const functionName of ["nullifyingKeys", "viewingKeys"] as const) {
                const q = { address: KEYSTORE, abi: KEYSTORE_ABI, functionName, args: [a] } as const;
                expect(await local.readContract(q)).toStrictEqual(await r.direct.readContract(q));
            }
        }
        expect(await local.readContract({ address: POOL, abi: POOL_VAULT_ABI, functionName: "commitments", args: [r.commitments[0]!] })).not.toBe(0n);
    });

    it("answers every SDK getLogs query on the pool and keystore locally and identically", async () => {
        const local = r.mirror.rpcInteractor();
        const head = r.chain.head;
        const ranges: [bigint | undefined, bigint | undefined][] = [
            [undefined, undefined],
            [DEPLOY, head],
            [DEPLOY + 41n, DEPLOY + 41n],
            [DEPLOY + 50n, DEPLOY + 150n],
            [head - 5n, head],
        ];
        for (const [address, abis] of [
            [POOL, SDK_POOL_EVENT_ABIS],
            [KEYSTORE, SDK_KEYSTORE_EVENT_ABIS],
        ] as const) {
            for (const events of abis) {
                expect(r.mirror.isMirroredQuery(address, events as never)).toBe(true);
                for (const [fromBlock, toBlock] of ranges) {
                    const q = { address, events: events as never, fromBlock: fromBlock ?? DEPLOY, toBlock };
                    const before = r.recorder.requests.filter((x) => x.method === "eth_getLogs").length;
                    expect(await local.getLogsPaginated(q)).toStrictEqual(await r.direct.getLogsPaginated(q));
                    expect(await local.getLogs(q)).toStrictEqual(await r.direct.getLogs(q));
                    expect(r.recorder.requests.filter((x) => x.method === "eth_getLogs").length).toBe(before);
                }
            }
        }
    });

    it("drives the SDK's own interactors to the same results", async () => {
        const make = (rpc: IRPCInteractor) => ({
            vault: createEvmPoolVaultInteractor({ rpcInteractor: rpc, contractAddress: POOL, deploymentBlock: DEPLOY }),
            keystore: createEvmKeystoreInteractor({ rpcInteractor: rpc, contractAddress: KEYSTORE, deploymentBlock: DEPLOY }),
        });
        const m = make(r.mirror.rpcInteractor());
        const d = make(r.direct);
        expect(await m.vault.getStateLeaves()).toStrictEqual(await d.vault.getStateLeaves());
        expect(await m.keystore.getKeystoreLeaves()).toStrictEqual(await d.keystore.getKeystoreLeaves());
        for (const a of [ALICE, BOB, CAROL]) {
            expect(await m.keystore.getCurrentAuthorizerDigest(a)).toStrictEqual(await d.keystore.getCurrentAuthorizerDigest(a));
            expect(await m.keystore.getNullifyingKeyHash(a)).toStrictEqual(await d.keystore.getNullifyingKeyHash(a));
            expect(await m.keystore.getViewingKey(a)).toStrictEqual(await d.keystore.getViewingKey(a));
        }
        for (const c of r.commitments) expect(await m.vault.getCommitmentTimestamp(bigintHex(c))).toStrictEqual(await d.vault.getCommitmentTimestamp(bigintHex(c)));
        expect(await m.vault.getNoteEvents()).toStrictEqual(await d.vault.getNoteEvents());
        expect(await m.vault.getDepositedEvents()).toStrictEqual(await d.vault.getDepositedEvents());
        expect(await m.vault.getTransactedEvents()).toStrictEqual(await d.vault.getTransactedEvents());
        expect(await m.vault.getRagequitEvents()).toStrictEqual(await d.vault.getRagequitEvents());
        const rqBlock = (await d.vault.getRagequitEvents())[0]!.blockNumber;
        expect(await m.vault.getRagequitEvents(rqBlock, rqBlock)).toStrictEqual(await d.vault.getRagequitEvents(rqBlock, rqBlock));
    });

    it("answers the SDK's ASP note-events query from the mirror, as the chain adapter parses it", async () => {
        const direct = createEvmPoolVaultInteractor({ rpcInteractor: r.direct, contractAddress: POOL, deploymentBlock: DEPLOY });
        const inner = snapshotAsp(await r.mirror.exportSnapshot());
        let innerNoteEvents = 0;
        const counting = new Proxy(inner, { get: (t, p) => (p === "getNoteEvents" ? () => (innerNoteEvents++, t.getNoteEvents()) : Reflect.get(t, p)) });
        const provider = r.mirror.aspDataProvider(counting);
        for (const [from, to] of [
            [DEPLOY, r.chain.head],
            [DEPLOY + 40n, DEPLOY + 175n],
        ] as const) {
            const local = await provider.getNoteEvents(bigintHex(from), bigintHex(to));
            expect(local.events).toStrictEqual(await direct.getNoteEvents(bigintHex(from), bigintHex(to)));
            expect(BigInt(local.lastSyncedBlock)).toBe(to);
        }
        expect(innerNoteEvents).toBe(0);
    });

    it("sent nothing user-specific upstream, and only aligned bulk ranges", () => {
        expect(l1Refusals).toEqual([]);
        expect(r.recorder.violations()).toEqual([]);
        expect(r.recorder.recheck()).toEqual([]);
        const logs = r.recorder.requests.filter((x) => x.method === "eth_getLogs");
        expect(logs.length).toBeGreaterThan(0);
        expect(r.recorder.requests.some((x) => x.what.includes("commitments") || x.what.includes("nullifyingKeys"))).toBe(false);
    });

    it("verify() passes and matches the on-chain roots", async () => {
        await r.mirror.verify();
        expect(r.mirror.roots()).toEqual({ pool: r.chain.poolRoot(), keystore: r.chain.keystoreRoot() });
    });

    it("follows new blocks on demand", async () => {
        const c = field("late");
        r.chain.mine(20);
        r.chain.deposit(c);
        r.recorder.addSensitive(c);
        const q = { address: POOL, abi: POOL_VAULT_ABI, functionName: "commitments", args: [c] } as const;
        expect(await r.mirror.rpcInteractor().readContract(q)).toStrictEqual(await r.direct.readContract(q));
        expect(r.recorder.violations()).toEqual([]);
    });

    it("refuses wallet-derived reads it cannot answer and never sends a targeted read elsewhere", async () => {
        const local = r.mirror.rpcInteractor();
        await expect(local.readContract({ address: OTHER, abi: ERC20_ABI, functionName: "allowance", args: [ALICE, POOL] })).rejects.toBeInstanceOf(UserSpecificReadRefused);
        await expect(local.readContract({ address: OTHER, abi: POOL_VAULT_ABI, functionName: "commitments", args: [1n] })).rejects.toBeInstanceOf(UserSpecificReadRefused);
        expect(r.recorder.violations()).toEqual([]);
    });

    it("sends logs of other contracts upstream in aligned ranges", async () => {
        const upgraded = parseAbi(["event Upgraded(address indexed implementation)"]);
        const local = r.mirror.rpcInteractor();
        expect(await local.getLogsPaginated({ address: OTHER, events: upgraded as never, fromBlock: DEPLOY + 3n, toBlock: r.chain.head - 2n })).toEqual([]);
        expect(await local.getLogs({ address: POOL, events: upgraded as never, fromBlock: DEPLOY + 3n })).toEqual([]);
        expect(r.recorder.violations()).toEqual([]);
    });
});

describe("absence is proved, never assumed", () => {
    it("throws MirrorNotSynced when the upstream hides logs (root mismatch)", async () => {
        const r = await rig();
        const hidden = field("hidden");
        r.chain.mine(2);
        r.chain.hideLogsAfter = r.chain.head;
        r.chain.deposit(hidden);
        const q = { address: POOL, abi: POOL_VAULT_ABI, functionName: "commitments", args: [hidden] } as const;
        await expect(r.mirror.rpcInteractor().readContract(q)).rejects.toBeInstanceOf(MirrorNotSynced);
        await expect(r.mirror.verify()).rejects.toBeInstanceOf(MirrorVerificationFailed);
        // Present values stay answerable.
        expect(await r.mirror.rpcInteractor().readContract({ ...q, args: [r.commitments[0]!] })).not.toBe(0n);
    });

    it("rejects block timestamps that do not explain the leaves", async () => {
        const r = await rig();
        r.chain.lieAboutTimestamp = (_b, t) => t + 1n;
        await expect(r.mirror.sync()).rejects.toBeInstanceOf(MirrorVerificationFailed);
    });

    it("with autoSync off, refuses to answer from a stale mirror", async () => {
        const chain = await FakeChain.create(START);
        await populate(chain);
        const client = createPublicClient({ transport: chain.transport() });
        const mirror = await createChainMirror({
            chainId: 97,
            deployment: { poolVault: POOL, keystore: KEYSTORE, entrypoint: OTHER, aspRegistry: OTHER, relay: OTHER },
            deploymentBlock: DEPLOY,
            epochBlocks: E,
            upstream: new ViemRPCInteractor({ publicClient: client as never }),
            store: new MemoryStore(),
            blocks: viemBlockSource(client as never),
            autoSync: false,
        });
        await expect(mirror.rpcInteractor().readContract({ address: POOL, abi: POOL_VAULT_ABI, functionName: "commitments", args: [1n] })).rejects.toBeInstanceOf(MirrorNotSynced);
        await mirror.sync();
        expect(await mirror.rpcInteractor().readContract({ address: POOL, abi: POOL_VAULT_ABI, functionName: "commitments", args: [1n] })).toBe(0n);
    });
});

describe("ASP snapshot", () => {
    let genuine: EventSnapshot;
    let chain: FakeChain;
    beforeAll(async () => {
        const r = await rig();
        await r.mirror.sync();
        genuine = await r.mirror.exportSnapshot(r.chain.head - 2n);
        chain = r.chain;
    });

    it("a genuine snapshot verifies and supplies the timestamps", async () => {
        const r = await rig({ asp: snapshotAsp(genuine), chain });
        await r.mirror.sync();
        await r.mirror.verify();
        expect(r.mirror.findings).toEqual([]);
        expect(r.recorder.requests.filter((x) => x.method === "eth_getBlockByNumber" && x.params[0] !== "finalized")).toHaveLength(0);
        await expect(r.mirror.aspDataProvider(snapshotAsp(genuine)).getEventSnapshot()).resolves.toBeDefined();
    });

    const tamper: [string, (s: EventSnapshot) => void][] = [
        ["a shifted deposit timestamp", (s) => (s.deposits[0]!.blockTimestamp = String(BigInt(s.deposits[0]!.blockTimestamp!) + 1n))],
        ["a dropped deposit row", (s) => s.deposits.pop()],
        ["a changed leaf", (s) => (s.leaves[1]!.leaf = `0x${(BigInt(s.leaves[1]!.leaf!) + 1n).toString(16)}`)],
        ["an invented transact", (s) => s.transacts.push({ ...s.transacts[0]!, txHash: keccak256("0x99"), outputCommitments: ["0x1234"] })],
        ["a wrong ragequit label", (s) => (s.ragequits[0]!.label = "0x1")],
        ["a dropped keystore leaf", (s) => s.keystoreLeaves.pop()],
    ];
    for (const [what, edit] of tamper) {
        it(`detects ${what}`, async () => {
            const bad = structuredClone(genuine);
            edit(bad);
            const r = await rig({ asp: snapshotAsp(bad), chain });
            await r.mirror.sync();
            await expect(r.mirror.verify()).rejects.toBeInstanceOf(MirrorVerificationFailed);
            expect(r.mirror.findings.length).toBeGreaterThan(0);
            await expect(r.mirror.aspDataProvider(snapshotAsp(bad)).getEventSnapshot()).rejects.toBeInstanceOf(MirrorVerificationFailed);
        });
    }
});

describe("stores", () => {
    it("FileStore persists, resumes from the last epoch, and catches an edited file", async () => {
        const dir = mkdtempSync(join(tmpdir(), "chain-mirror-"));
        const path = join(dir, "mirror.json");
        const a = await rig({ store: new FileStore(path) });
        await a.mirror.sync();
        const b = await rig({ store: new FileStore(path), chain: a.chain });
        await b.mirror.sync(); // nothing new: no request
        expect(b.recorder.requests.filter((x) => x.method === "eth_getLogs")).toHaveLength(0);
        a.chain.mine(1);
        await b.mirror.sync();
        const fetched = b.recorder.requests.filter((x) => x.method === "eth_getLogs");
        expect(fetched.length).toBe(2); // pool + keystore, last epoch only
        expect(b.mirror.roots()).toEqual(a.mirror.roots());
        const stored = JSON.parse(readFileSync(path, "utf8"));
        stored.pool[0].data = `0x${"00".repeat(96)}`;
        writeFileSync(path, JSON.stringify(stored));
        const c = await rig({ store: new FileStore(path), chain: a.chain });
        await expect(c.mirror.sync()).rejects.toBeInstanceOf(MirrorVerificationFailed);
    });

    it("IndexedDBStore round-trips", async () => {
        const store = new IndexedDBStore("twofold-mirror-test", "mirror", fakeIndexedDB);
        const a = await rig({ store });
        await a.mirror.sync();
        const loaded = await store.load();
        expect(loaded?.syncedTo).toBe(a.mirror.syncedTo.toString());
        await store.clear();
        expect(await store.load()).toBeUndefined();
    });
});

describe("reorgs", () => {
    it("rebuilds when the last epoch changes under it", async () => {
        const r = await rig();
        await r.mirror.sync();
        // Same history up to the last pool tx; there, a different deposit replaces the ragequit at the same height.
        const fresh2 = await FakeChain.create(START);
        const c = ["c1", "c2", "c3", "c4", "c5"].map(field);
        const n = ["n1", "n2", "n3"].map(field);
        fresh2.register(ALICE, field("nkA"), field("dA"), vk("vkA"));
        fresh2.mine(40);
        fresh2.register(BOB, field("nkB"), field("dB"), vk("vkB"));
        fresh2.deposit(c[0]!);
        fresh2.mine(130);
        fresh2.deposit(c[1]!);
        fresh2.transact([c[2]!, c[3]!], [n[0]!]);
        fresh2.transact([c[4]!], [n[1]!], true);
        fresh2.mine(7);
        fresh2.updateAuth(ALICE, field("dA2"));
        fresh2.deposit(field("replacement"));
        fresh2.mine(3);
        const mirror2Upstream = new ViemRPCInteractor({ publicClient: createPublicClient({ transport: fresh2.transport() }) as never });
        // Swap the chain under the same mirror: same head, different last block.
        (r.mirror.options as { upstream: IRPCInteractor }).upstream = mirror2Upstream;
        (r.mirror.options as { blocks: unknown }).blocks = viemBlockSource(createPublicClient({ transport: fresh2.transport() }) as never);
        fresh2.mine(1);
        await r.mirror.sync();
        await r.mirror.verify();
        expect(r.mirror.roots()).toEqual({ pool: fresh2.poolRoot(), keystore: fresh2.keystoreRoot() });
        const q = { address: POOL, abi: POOL_VAULT_ABI, functionName: "spentNullifiers", args: [n[2]!] } as const;
        expect(await r.mirror.rpcInteractor().readContract(q)).toBe(0n);
    });
});

function bigintHex(v: bigint): Hex {
    return `0x${v.toString(16)}` as Hex;
}

void ({} as Abi);
