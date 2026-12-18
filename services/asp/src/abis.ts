import { parseAbi } from "viem";

export const POOL_VAULT_EVENTS = parseAbi([
    "event LeavesInserted(uint256[] _newLeaves, uint256 _root, uint256 _startIndex)",
    "event Note(bytes32 indexed hint, bytes data)",
    "event Deposited(uint256 outputCommitment, address indexed asset, uint256 depositedValue, address indexed caller)",
    "event Transacted(uint256[] outputCommitments, uint256[] nullifierHashes, address indexed asset, uint256 withdrawnValue, address indexed caller)",
    "event Ragequit(address indexed ragequitter, address indexed asset, uint256 value, uint256 commitment, uint256 nullifierHash, uint256 label)",
]);

export const ENTRYPOINT_EVENTS = parseAbi([
    "event Deposited(address indexed _asset, address indexed _depositor, uint256 _value, uint256 _fee)",
]);

export const ASP_REGISTRY_EVENTS = parseAbi(["event LabelRegistered(bytes _ciphertext)"]);

export const KEYSTORE_EVENTS = parseAbi([
    "event LeafInserted(uint256 _newLeaf, uint256 _root, uint256 _leafIndex)",
    "event LeafUpdated(uint256 _newLeaf, uint256 _root, uint256 _leafIndex)",
]);

export const ASP_REGISTRY_FUNCTIONS = parseAbi([
    "function updateASPRoot(uint256 aspRoot, bytes ipfsCID)",
    "function latestASPRoot() view returns (uint256)",
]);

export const ENTRYPOINT_FUNCTIONS = parseAbi([
    "function assets(address _asset) view returns ((bool enabled, uint256 minAmount, uint256 vettingFeeBPS, uint256 maxRelayFee))",
]);
