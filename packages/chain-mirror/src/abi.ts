// ABI fragments of the Privacy Pools v2 contracts the mirror reads, written from the contract
// sources at 0xbow-io/privacy-pools-v2-monorepo c06c4b9:
//   PoolVault.sol / IPoolVault.sol / ITreeUpdates.sol / RootBufferUpgradeable.sol
//   Keystore.sol / IKeystore.sol
// test/abi.test.ts checks every event topic and function selector against the forge artifacts.
import { parseAbi, toEventSelector, toFunctionSelector, type AbiEvent, type Hex } from "viem";

/** Every PoolVault event the mirror stores (LeafInserted / LeafUpdated are never emitted by the pool, kept so a query for them is answered "none" from complete data). */
export const POOL_EVENTS = parseAbi([
    "event LeavesInserted(uint256[] _newLeaves, uint256 _root, uint256 _startIndex)",
    "event LeafInserted(uint256 _newLeaf, uint256 _root, uint256 _leafIndex)",
    "event LeafUpdated(uint256 _newLeaf, uint256 _root, uint256 _leafIndex)",
    "event Note(bytes32 indexed hint, bytes data)",
    "event Deposited(uint256 outputCommitment, address indexed asset, uint256 depositedValue, address indexed caller)",
    "event Transacted(uint256[] outputCommitments, uint256[] nullifierHashes, address indexed asset, uint256 withdrawnValue, address indexed caller)",
    "event Ragequit(address indexed ragequitter, address indexed asset, uint256 value, uint256 commitment, uint256 nullifierHash, uint256 label)",
]);

/** Every Keystore event the mirror stores. */
export const KEYSTORE_EVENTS = parseAbi([
    "event LeafInserted(uint256 _newLeaf, uint256 _root, uint256 _leafIndex)",
    "event LeafUpdated(uint256 _newLeaf, uint256 _root, uint256 _leafIndex)",
    "event AuthPolicySet(address indexed _account, uint256 _nullifyingKeyHash, uint256 _authDigest)",
    "event AuthPolicyUpdated(address indexed _account, uint256 _oldAuthDigest, uint256 _authDigest)",
    "event ViewingKeySet(address indexed _account, bytes32 _oldViewingKey, bytes32 _newViewingKey)",
    "event RootSuperseded(uint256 indexed _oldRoot, uint256 indexed _newRoot, uint256 _oldRootValidUntil)",
]);

/** Global root getters the mirror itself calls upstream (no user-specific argument). */
export const POOL_ROOT_ABI = parseAbi([
    "function currentRootIndex() view returns (uint32)",
    "function roots(uint256) view returns (uint256)",
    "function rootHistorySize() view returns (uint32)",
    "function isKnownRoot(uint256 _root) view returns (bool)",
]);
export const KEYSTORE_ROOT_ABI = parseAbi(["function currentRoot() view returns (uint256)"]);

/** Function fragments of the four user-specific getters the mirror answers locally. */
export const LOCAL_READ_ABI = parseAbi([
    "function commitments(uint256 _commitmentHash) view returns (uint256)",
    "function spentNullifiers(uint256 _nullifierHash) view returns (uint256)",
    "function nullifyingKeys(address _account) view returns (uint256)",
    "function viewingKeys(address _account) view returns (bytes32)",
]);

export const SELECTORS = {
    commitments: toFunctionSelector("function commitments(uint256)"),
    spentNullifiers: toFunctionSelector("function spentNullifiers(uint256)"),
    nullifyingKeys: toFunctionSelector("function nullifyingKeys(address)"),
    viewingKeys: toFunctionSelector("function viewingKeys(address)"),
} as const;

export function topicsOf(events: readonly AbiEvent[]): Set<Hex> {
    return new Set(events.map((e) => toEventSelector(e)));
}

export const POOL_TOPICS = topicsOf(POOL_EVENTS);
export const KEYSTORE_TOPICS = topicsOf(KEYSTORE_EVENTS);

/** Poseidon(utf8 "privacy_pools_note") and Poseidon(utf8 "privacy_pools_nullifier"): `Constants.sol`. */
export const COMMITMENT_LEAF_TAG = 3791694183000795315792098099581407680958131641292811872617553086713867485913n;
export const NULLIFIER_LEAF_TAG = 1480564842420020354887207755615370381236762558448265256256653429412951563031n;
