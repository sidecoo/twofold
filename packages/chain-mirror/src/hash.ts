// Poseidon and LeanIMT exactly as the contracts and the SDK compute them: the SDK's own
// PoseidonHashService (circomlibjs) and @zk-kit/lean-imt, the library the SDK's MerkleService uses.
import { PoseidonHashService } from "@0xbow/privacy-pools-v2-sdk";
import { LeanIMT } from "@zk-kit/lean-imt";

import { COMMITMENT_LEAF_TAG, NULLIFIER_LEAF_TAG } from "./abi.js";

const toHex = (v: bigint) => `0x${v.toString(16)}` as `0x${string}`;

export interface Hasher {
    /** Poseidon over 1..n field elements (PoseidonT(n+1) on chain). */
    hash(inputs: readonly bigint[]): bigint;
    /** State-tree leaf of a commitment: Poseidon(COMMITMENT_LEAF_TAG, c, t) (PoolVault). */
    commitmentLeaf(commitment: bigint, timestamp: bigint): bigint;
    /** State-tree leaf of a spent nullifier: Poseidon(NULLIFIER_LEAF_TAG, n, t) (PoolVault). */
    nullifierLeaf(nullifier: bigint, timestamp: bigint): bigint;
    /** Keystore auth leaf: Poseidon(uint160(account), nullifyingKeyHash, authDigest) (Keystore). */
    authLeaf(account: string, nullifyingKeyHash: bigint, authDigest: bigint): bigint;
    /** A fresh LeanIMT with the contracts' node hash (PoseidonT3). */
    tree(leaves?: bigint[]): LeanIMT<bigint>;
}

let shared: Promise<Hasher> | undefined;

/** One Poseidon instance per process (building it takes ~100 ms). */
export function createHasher(): Promise<Hasher> {
    shared ??= PoseidonHashService.create().then((service): Hasher => {
        const hash = (inputs: readonly bigint[]) => BigInt(service.hash(inputs.map(toHex)));
        const node = (a: bigint, b: bigint) => hash([a, b]);
        return {
            hash,
            commitmentLeaf: (c, t) => hash([COMMITMENT_LEAF_TAG, c, t]),
            nullifierLeaf: (n, t) => hash([NULLIFIER_LEAF_TAG, n, t]),
            authLeaf: (account, nk, digest) => hash([BigInt(account), nk, digest]),
            tree: (leaves) => new LeanIMT<bigint>(node, leaves),
        };
    });
    return shared;
}

/** LeanIMT has no root for an empty tree; the contracts read 0 there. */
export function rootOf(tree: LeanIMT<bigint>): bigint {
    return tree.size === 0 ? 0n : tree.root;
}
