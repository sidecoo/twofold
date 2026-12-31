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

  if (computedRoot !== aspRoot) {
    throw new ApprovalVerificationError(
      `recomputed association-set root 0x${computedRoot.toString(16)} from ${leaves.length} leaves disagrees with ASP root 0x${aspRoot.toString(16)} (on-chain 0x${onchainRoot.toString(16)})`,
    );
  }
  if (aspRoot !== onchainRoot) {
    throw new ApprovalVerificationError(
      `ASP served root 0x${aspRoot.toString(16)} disagrees with on-chain ASPRegistry.latestASPRoot() 0x${onchainRoot.toString(16)}`,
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

/**
 * Returns true when an `ApprovalVerificationError` represents a transient sync lag between
 * the ASP HTTP root (whose leaf list is internally consistent) and the RPC node's
 * `ASPRegistry.latestASPRoot()` (as opposed to a tampered leaf list where `computedRoot !== aspRoot`).
 */
export function isTransientAspRootMismatch(err: unknown): boolean {
  return (
    err instanceof ApprovalVerificationError &&
    err.message.includes('ASP served root') &&
    err.message.includes('disagrees with on-chain ASPRegistry.latestASPRoot()')
  );
}

/**
 * Checks local approval status while retrying transient ASP-vs-RPC root propagation lags.
 * Any internally inconsistent (tampered) leaf list still fails closed immediately without retry.
 */
export async function checkLocalApprovalStatusWithRetry(args: {
  label: Hex;
  asp: Pick<IASPDataProvider, 'getRoot' | 'getLeaves'>;
  rpc: IRPCInteractor;
  aspRegistryAddress: Address;
  maxTransientRetries?: number;
  retryDelayMs?: number;
  onTransientMismatch?: (err: ApprovalVerificationError, attempt: number) => void;
}): Promise<LocalApprovalResult> {
  const maxRetries = Math.max(0, args.maxTransientRetries ?? 3);
  const retryDelayMs = Math.max(0, args.retryDelayMs ?? 2_000);

  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await checkLocalApprovalStatus({
        label: args.label,
        asp: args.asp,
        rpc: args.rpc,
        aspRegistryAddress: args.aspRegistryAddress,
      });
    } catch (err) {
      if (!isTransientAspRootMismatch(err) || attempt === maxRetries) {
        throw err;
      }
      lastErr = err;
      args.onTransientMismatch?.(err as ApprovalVerificationError, attempt + 1);
      if (retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
  }
  throw lastErr;
}
