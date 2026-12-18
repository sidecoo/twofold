import { ViemRPCInteractor, type EventSnapshot, type IASPDataProvider } from "@0xbow/privacy-pools-v2-sdk";
import { createPublicClient, keccak256, toHex, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import { MirrorVerificationFailed } from "../src/errors.js";
import { createChainMirror, viemBlockSource } from "../src/mirror.js";
import { MemoryStore } from "../src/store.js";
import { KEYSTORE_ABI } from "./fixtures/sdk-1.1.0-abis.js";
import { FakeChain, KEYSTORE, OTHER, POOL } from "./fake-chain.js";

const E = 100n;
const START = 1_000_437n;
const DEPLOY = START + 1n;
const ALICE = "0xa11ce00000000000000000000000000000000a11" as Hex;
const BOB = "0xb0b0000000000000000000000000000000000b0b" as Hex;
const vk = (s: string) => keccak256(toHex(s));
const field = (s: string) => BigInt(keccak256(toHex(s))) >> 8n;

function makeMirror(chain: FakeChain, asp?: IASPDataProvider) {
    const client = createPublicClient({ transport: chain.transport() });
    return createChainMirror({
        chainId: 97,
        deployment: { poolVault: POOL, keystore: KEYSTORE, entrypoint: OTHER, aspRegistry: OTHER, relay: OTHER },
        deploymentBlock: DEPLOY,
        epochBlocks: E,
        upstream: new ViemRPCInteractor({ publicClient: client as never }),
        blocks: viemBlockSource(client as never),
        store: new MemoryStore(),
        ...(asp ? { asp } : {}),
        maxLogRange: 1000n,
    });
}

function snapshotAsp(snapshot: EventSnapshot): IASPDataProvider {
    const no = () => Promise.reject(new Error("not served"));
    return {
        getRoot: no,
        getLeaves: no,
        getLabelStatus: no,
        getASPPublicKey: no,
        getEventSnapshot: async () => structuredClone(snapshot),
        getNoteEvents: no,
    } as IASPDataProvider;
}

describe("RT-01: viewingKey rotation freshness (no stale write-once cache)", () => {
    it("syncs and returns the rotated viewing key after on-chain ViewingKeySet updates", async () => {
        const chain = await FakeChain.create(START);
        chain.register(ALICE, field("nkA"), field("dA"), vk("vk-v1"));
        const mirror = await makeMirror(chain);
        const local = mirror.rpcInteractor();

        const first = await local.readContract({
            address: KEYSTORE,
            abi: KEYSTORE_ABI,
            functionName: "viewingKeys",
            args: [ALICE],
        });
        expect(first).toBe(vk("vk-v1"));

        // Rotate viewing key on chain without changing auth policy / Keystore root.
        chain.rotateViewingKey(ALICE, vk("vk-v2"));
        const rotated = await local.readContract({
            address: KEYSTORE,
            abi: KEYSTORE_ABI,
            functionName: "viewingKeys",
            args: [ALICE],
        });
        expect(rotated).toBe(vk("vk-v2"));

        // Variant: second rotation also reflects immediately.
        chain.rotateViewingKey(ALICE, vk("vk-v3"));
        const rotatedAgain = await local.readContract({
            address: KEYSTORE,
            abi: KEYSTORE_ABI,
            functionName: "viewingKeys",
            args: [ALICE],
        });
        expect(rotatedAgain).toBe(vk("vk-v3"));
    });
});

describe("RT-02: strict ASP checkSnapshot() validation", () => {
    async function setupPopulated() {
        const chain = await FakeChain.create(START);
        chain.register(ALICE, field("nkA"), field("dA"), vk("vkA"));
        chain.register(BOB, field("nkB"), field("dB"), vk("vkB"));
        const c1 = field("c1");
        const c2 = field("c2");
        const c3 = field("c3");
        const n1 = field("n1");
        const n2 = field("n2");
        chain.deposit(c1);
        chain.deposit(c2);
        chain.transact([c3], [n1]);
        chain.ragequit(c2, n2, field("lbl"));
        chain.mine(2);
        const mirror = await makeMirror(chain);
        await mirror.sync();
        const genuine = await mirror.exportSnapshot(chain.head - 1n);
        return { chain, mirror, genuine };
    }

    it("rejects truthy drops flags used to mask omitted events", async () => {
        const { mirror, genuine } = await setupPopulated();
        const tampered = structuredClone(genuine);
        tampered.deposits.pop();
        (tampered as unknown as { drops: Record<string, boolean> }).drops = { deposits: true };
        await expect(mirror.assertSnapshot(tampered)).rejects.toBeInstanceOf(MirrorVerificationFailed);

        // Variant: drops flag set even without removing rows is still rejected as incomplete.
        const flaggedOnly = structuredClone(genuine);
        (flaggedOnly as unknown as { drops: Record<string, boolean> }).drops = { leaves: true };
        await expect(mirror.assertSnapshot(flaggedOnly)).rejects.toBeInstanceOf(MirrorVerificationFailed);
    });

    it("rejects duplicate rows padding array lengths to hide omitted events", async () => {
        const { mirror, genuine } = await setupPopulated();
        const dupDeposit = structuredClone(genuine);
        dupDeposit.deposits = [dupDeposit.deposits[0]!, structuredClone(dupDeposit.deposits[0]!)];
        await expect(mirror.assertSnapshot(dupDeposit)).rejects.toBeInstanceOf(MirrorVerificationFailed);

        const dupKeystore = structuredClone(genuine);
        dupKeystore.keystoreLeaves = [dupKeystore.keystoreLeaves[0]!, structuredClone(dupKeystore.keystoreLeaves[0]!)];
        await expect(mirror.assertSnapshot(dupKeystore)).rejects.toBeInstanceOf(MirrorVerificationFailed);
    });

    it("rejects null required fields (leafIndex, root, txHash, blockNumber)", async () => {
        const { mirror, genuine } = await setupPopulated();
        const nullLeaf = structuredClone(genuine);
        nullLeaf.leaves[0]!.leafIndex = null;
        await expect(mirror.assertSnapshot(nullLeaf)).rejects.toBeInstanceOf(MirrorVerificationFailed);

        const nullRoot = structuredClone(genuine);
        nullRoot.leaves[0]!.root = null;
        await expect(mirror.assertSnapshot(nullRoot)).rejects.toBeInstanceOf(MirrorVerificationFailed);

        const nullTx = structuredClone(genuine);
        nullTx.deposits[0]!.txHash = null;
        await expect(mirror.assertSnapshot(nullTx)).rejects.toBeInstanceOf(MirrorVerificationFailed);
    });

    it("rejects forged economic and attribution fields (depositedValue, asset, depositAddress, withdrawnValue, caller, ragequitter)", async () => {
        const { mirror, genuine } = await setupPopulated();
        const cases: [string, (s: EventSnapshot) => void][] = [
            ["depositedValue", (s) => (s.deposits[0]!.depositedValue = "0x1")],
            ["deposit asset", (s) => (s.deposits[0]!.asset = "0x0000000000000000000000000000000000001234")],
            ["depositAddress", (s) => (s.deposits[0]!.depositAddress = "0x0000000000000000000000000000000000001234")],
            ["transact withdrawnValue", (s) => (s.transacts[0]!.withdrawnValue = "0x999")],
            ["transact caller", (s) => (s.transacts[0]!.caller = "0x0000000000000000000000000000000000001234")],
            ["ragequit withdrawnValue", (s) => (s.ragequits[0]!.withdrawnValue = "0x999")],
            ["ragequit ragequitter", (s) => (s.ragequits[0]!.ragequitter = "0x0000000000000000000000000000000000001234")],
        ];
        for (const [, mutate] of cases) {
            const bad = structuredClone(genuine);
            mutate(bad);
            await expect(mirror.assertSnapshot(bad)).rejects.toBeInstanceOf(MirrorVerificationFailed);
        }
    });

    it("aspDataProvider().getEventSnapshot() returns the verified mirror-built snapshot, stripping unverified ASP fields", async () => {
        const { mirror, genuine } = await setupPopulated();
        const withInjected = structuredClone(genuine);
        (withInjected.transacts[0] as unknown as { encryptedPayload: string }).encryptedPayload = "0xdeadbeef";
        const provider = mirror.aspDataProvider(snapshotAsp(withInjected));
        const returned = await provider.getEventSnapshot();
        expect(returned.transacts[0]!.encryptedPayload).toBeNull();
    });
});

describe("RT-06: poolRootIsCurrent() rejects ring-buffer wrap-around false positives", () => {
    it("returns current: false for (0n, 0) after 64 pool updates wrap currentRootIndex back to 63", async () => {
        const chain = await FakeChain.create(START);
        for (let i = 0; i < 64; i++) {
            chain.deposit(field(`wrap-${i}`));
        }
        const mirror = await makeMirror(chain);
        const res = await mirror.poolRootIsCurrent(0n, 0);
        expect(res.current).toBe(false);
        expect(res.detail).toContain("non-zero");
    });

    it("returns current: false for a stale root after +64 more updates wrap to the same buffer slot", async () => {
        const chain = await FakeChain.create(START);
        chain.deposit(field("initial"));
        const staleRoot = chain.poolRoot();
        for (let i = 0; i < 64; i++) {
            chain.deposit(field(`more-${i}`));
        }
        const mirror = await makeMirror(chain);
        const res = await mirror.poolRootIsCurrent(staleRoot, 1);
        expect(res.current).toBe(false);
    });
});
