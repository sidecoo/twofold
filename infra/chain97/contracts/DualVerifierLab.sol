// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title DualVerifierLab (Chain 97 Experimental "The Day BN254 Breaks" Lab)
 * @notice Experimental educational/verification contract pair deployed ONLY on BSC Testnet (Chain 97).
 *         DISCLAIMER: Uses a SIMULATED broken BN254 verifier and a SIMULATED ECDSA second co-signer —
 *         NOT real BN254 Groth16 verification and NOT Aztec Oxide. Demonstrates on-chain why Privacy Pools v2's
 *         upgradeable dual-verifier architecture stops forged BN254 proofs from draining pool funds.
 */
contract SimulatedBrokenBN254Verifier {
    string public constant DISCLAIMER =
        "SIMULATED BROKEN BN254 VERIFIER (CHAIN 97 LAB) - NOT AZTEC OXIDE";

    /// @notice Always returns true to simulate a cryptographically broken BN254 verifier.
    function verifyProof(bytes calldata) external pure returns (bool) {
        return true;
    }
}

/**
 * @title SingleVerifierLabPool (Pool A — Single Broken BN254 Verifier)
 * @notice Accepts any forged proof accepted by `SimulatedBrokenBN254Verifier` and drains lab tBNB.
 */
contract SingleVerifierLabPool {
    string public constant DISCLAIMER =
        "POOL A (SIMULATED BROKEN SINGLE VERIFIER ON CHAIN 97) - NOT PRODUCTION PRIVACY POOLS";
    uint256 public constant MAX_LAB_WITHDRAW = 0.0002 ether;

    SimulatedBrokenBN254Verifier public immutable bn254Verifier;
    mapping(bytes32 => bool) public spentNullifiers;

    error SingleVerifierLab_ZeroRecipient();
    error SingleVerifierLab_ProofRejected();
    error SingleVerifierLab_NullifierSpent();
    error SingleVerifierLab_AmountOutOfBounds();
    error SingleVerifierLab_InsufficientBalance();
    error SingleVerifierLab_TransferFailed();

    event LabFunded(address indexed sender, uint256 amount);
    event ForgedProofDrained(
        bytes32 indexed nullifierHash,
        address indexed recipient,
        uint256 amount,
        bytes32 proofHash
    );

    constructor(address _bn254Verifier) payable {
        bn254Verifier = SimulatedBrokenBN254Verifier(_bn254Verifier);
    }

    receive() external payable {
        emit LabFunded(msg.sender, msg.value);
    }

    function withdrawWithProof(
        bytes32 nullifierHash,
        address payable recipient,
        uint256 amount,
        bytes calldata proof
    ) external returns (bool) {
        if (recipient == address(0)) revert SingleVerifierLab_ZeroRecipient();
        if (spentNullifiers[nullifierHash]) revert SingleVerifierLab_NullifierSpent();
        if (amount == 0 || amount > MAX_LAB_WITHDRAW) revert SingleVerifierLab_AmountOutOfBounds();
        if (address(this).balance < amount) revert SingleVerifierLab_InsufficientBalance();
        if (!bn254Verifier.verifyProof(proof)) revert SingleVerifierLab_ProofRejected();

        spentNullifiers[nullifierHash] = true;
        emit ForgedProofDrained(nullifierHash, recipient, amount, keccak256(proof));
        (bool ok, ) = recipient.call{value: amount}("");
        if (!ok) revert SingleVerifierLab_TransferFailed();

        return true;
    }
}

/**
 * @title DualVerifierLabPool (Pool B — Simulated BN254 + Independent Second Co-Signer)
 * @notice Requires BOTH `bn254Verifier.verifyProof(proof)` AND a valid EIP-191 signature from
 *         `secondVerifierSigner` over `(chainId, address(this), nullifierHash, recipient, amount, keccak256(proof))`.
 *         Rejects the exact same forged BN254 proof that drains Pool A.
 */
contract DualVerifierLabPool {
    string public constant DISCLAIMER =
        "POOL B (SIMULATED DUAL VERIFIER ON CHAIN 97) - SIMULATED CO-SIGNER, NOT AZTEC OXIDE";
    uint256 public constant MAX_LAB_WITHDRAW = 0.0002 ether;

    SimulatedBrokenBN254Verifier public immutable bn254Verifier;
    address public immutable secondVerifierSigner;
    mapping(bytes32 => bool) public spentNullifiers;

    error DualVerifierLab_ZeroRecipient();
    error DualVerifierLab_PrimaryProofRejected();
    error DualVerifierLab_InvalidSecondVerifierSignature();
    error DualVerifierLab_NullifierSpent();
    error DualVerifierLab_AmountOutOfBounds();
    error DualVerifierLab_InsufficientBalance();
    error DualVerifierLab_TransferFailed();

    event LabFunded(address indexed sender, uint256 amount);
    event DualVerifiedWithdrawal(
        bytes32 indexed nullifierHash,
        address indexed recipient,
        uint256 amount,
        bytes32 proofHash
    );

    constructor(address _bn254Verifier, address _secondVerifierSigner) payable {
        require(_secondVerifierSigner != address(0), "zero second verifier");
        bn254Verifier = SimulatedBrokenBN254Verifier(_bn254Verifier);
        secondVerifierSigner = _secondVerifierSigner;
    }

    receive() external payable {
        emit LabFunded(msg.sender, msg.value);
    }

    function computeCoSignDigest(
        bytes32 nullifierHash,
        address recipient,
        uint256 amount,
        bytes32 proofHash
    ) public view returns (bytes32) {
        bytes32 inner = keccak256(
            abi.encode(block.chainid, address(this), nullifierHash, recipient, amount, proofHash)
        );
        return keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", inner));
    }

    function withdrawWithDualProof(
        bytes32 nullifierHash,
        address payable recipient,
        uint256 amount,
        bytes calldata proof,
        bytes calldata secondVerifierSig
    ) external returns (bool) {
        if (recipient == address(0)) revert DualVerifierLab_ZeroRecipient();
        if (spentNullifiers[nullifierHash]) revert DualVerifierLab_NullifierSpent();
        if (amount == 0 || amount > MAX_LAB_WITHDRAW) revert DualVerifierLab_AmountOutOfBounds();
        if (address(this).balance < amount) revert DualVerifierLab_InsufficientBalance();
        if (!bn254Verifier.verifyProof(proof)) revert DualVerifierLab_PrimaryProofRejected();

        if (secondVerifierSig.length != 65) {
            revert DualVerifierLab_InvalidSecondVerifierSignature();
        }
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(secondVerifierSig.offset)
            s := calldataload(add(secondVerifierSig.offset, 32))
            v := byte(0, calldataload(add(secondVerifierSig.offset, 64)))
        }
        if (v < 27) v += 27;
        // Reject malleable s-values (EIP-2)
        if (
            uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0 ||
            (v != 27 && v != 28)
        ) {
            revert DualVerifierLab_InvalidSecondVerifierSignature();
        }

        bytes32 digest = computeCoSignDigest(nullifierHash, recipient, amount, keccak256(proof));
        address recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0) || recovered != secondVerifierSigner) {
            revert DualVerifierLab_InvalidSecondVerifierSignature();
        }

        spentNullifiers[nullifierHash] = true;
        emit DualVerifiedWithdrawal(nullifierHash, recipient, amount, keccak256(proof));
        (bool ok, ) = recipient.call{value: amount}("");
        if (!ok) revert DualVerifierLab_TransferFailed();

        return true;
    }
}
