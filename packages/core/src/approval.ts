import {
  MerkleService,
  PoseidonHashService,
  bigintToHex,
  type Address,
  type Hex,
  type IASPDataProvider,
  type IRPCInteractor,
} from '@0xbow/privacy-pools-v2-sdk';
import { parseAbi } from 'viem';
import { ApprovalVerificationError } from './errors.ts';

const ASP_REGISTRY_ROOT_ABI = parseAbi([
  'function latestASPRoot() view returns (uint256)',
]);

export interface VerifiedAssociationSet {
  readonly onchainRoot: bigint;
  readonly aspRoot: bigint;
  readonly computedRoot: bigint;
  readonly leaves: readonly bigint[];
  readonly setSize: number;
  readonly rootVerified: true;
}

export interface LocalApprovalResult {
  readonly label: Hex;
  readonly leaf: bigint;
  readonly approved: boolean;
  readonly onchainRoot: bigint;
  readonly setSize: number;
  readonly rootVerified: true;
}

let cachedHash: Promise<PoseidonHashService> | undefined;
function getHashService(): Promise<PoseidonHashService> {
  cachedHash ??= PoseidonHashService.create();
  return cachedHash;
}

/**
 * Computes the association-set leaf for a deposit label, matching the SDK and Twofold ASP:
 * `Poseidon([label])`.
 */
export async function computeApprovalLeaf(label: Hex): Promise<bigint> {
  const hash = await getHashService();
  return BigInt(hash.hash([label]));
}

/**
 * Downloads the full public association set from the ASP (root + leaves), recomputes the
 * LeanIMT root locally, and verifies it against `ASPRegistry.latestASPRoot()` on chain.
 * Never queries `/labels/:n/status`.
 */
export async function fetchVerifiedAssociationSet(args: {
  asp: Pick<IASPDataProvider, 'getRoot' | 'getLeaves'>;
  rpc: IRPCInteractor;
  aspRegistryAddress: Address;
}): Promise<VerifiedAssociationSet> {
  const [aspRootHex, leavesHex, onchainRootRaw, hash] = await Promise.all([
    args.asp.getRoot(),
    args.asp.getLeaves(),
    args.rpc.readContract({
      address: args.aspRegistryAddress,
      abi: ASP_REGISTRY_ROOT_ABI as never,
      functionName: 'latestASPRoot',
    }) as Promise<bigint>,
    getHashService(),
  ]);

  const onchainRoot = BigInt(onchainRootRaw);
  const aspRoot = BigInt(aspRootHex);
  const leaves = leavesHex.map((l) => BigInt(l));

  let computedRoot = 0n;
  if (leaves.length > 0) {
    const merkle = new MerkleService({ hashService: hash });
    const proof = await merkle.generateMerkleProof(
      leaves.map((l) => bigintToHex(l)),
      bigintToHex(leaves[0]!),
    );
    computedRoot = BigInt(proof.root);
  }

  if (aspRoot !== onchainRoot) {
    throw new ApprovalVerificationError(
      `ASP served root 0x${aspRoot.toString(16)} disagrees with on-chain ASPRegistry.latestASPRoot() 0x${onchainRoot.toString(16)}`,
    );
  }
  if (computedRoot !== onchainRoot) {
    throw new ApprovalVerificationError(
      `recomputed association-set root 0x${computedRoot.toString(16)} from ${leaves.length} leaves disagrees with on-chain root 0x${onchainRoot.toString(16)}`,
    );
  }

  return {
    onchainRoot,
    aspRoot,
    computedRoot,
    leaves,
    setSize: leaves.length,
    rootVerified: true,
  };
}

/**
 * Checks whether `label` is approved in the root-verified association set, completely locally.
 * Never calls `GET /labels/:n/status`.
 */
export async function checkLocalApprovalStatus(args: {
  label: Hex;
  asp: Pick<IASPDataProvider, 'getRoot' | 'getLeaves'>;
  rpc: IRPCInteractor;
  aspRegistryAddress: Address;
}): Promise<LocalApprovalResult> {
  const [set, leaf] = await Promise.all([
    fetchVerifiedAssociationSet({
      asp: args.asp,
      rpc: args.rpc,
      aspRegistryAddress: args.aspRegistryAddress,
    }),
    computeApprovalLeaf(args.label),
  ]);

  const approved = set.leaves.includes(leaf);
  return {
    label: args.label,
    leaf,
    approved,
    onchainRoot: set.onchainRoot,
    setSize: set.setSize,
    rootVerified: true,
  };
}
