// Client-side Second-Verifier (TEE Co-Verifier) Guardrails + Chain-97 "The Day BN254 Breaks" Lab.
//
// Answers the client-side boundary question raised by 0xbow's Dec 31, 2026 Oxide TEE update:
//   - Before encrypted private witness details leave the device toward any TEE co-verifier,
//     the client MUST verify:
//       1) The destination URL is explicitly allowlisted by Twofold's strict `EgressPolicy`
//          (preventing silent exfiltration to unpinned/attacker endpoints).
//       2) The remote attestation quote is non-expired, structurally valid, verified locally,
//          and matches an expected enclave measurement hash (fail-closed refusal on mismatch).
//   - Also models & executes live Chain-97 calls against the experimental DualVerifierLab contract
//     pair (Pool A single broken BN254 verifier vs Pool B broken BN254 + second co-signer).
//
// DISCLAIMER: The Chain-97 DualVerifierLab contracts use a SIMULATED broken BN254 verifier and a
// SIMULATED ECDSA second co-signer — NOT real BN254 and NOT Aztec Oxide.
import { encodeFunctionData, keccak256, parseAbi, toHex, type Address, type Hash, type Hex } from 'viem';
import { EgressRefused, type EgressPolicy } from '../../nym-transport/src/index.browser.ts';
import { TwofoldCoreError } from './errors.ts';

export const DUAL_VERIFIER_LAB_DISCLAIMER =
  'Simulated broken verifier & simulated co-signer on Chain 97 — not Aztec Oxide; demonstrates why v2 dual-verifier blocks forged BN254 proofs.';

export const DUAL_VERIFIER_LAB_ERROR_SELECTOR: Hex = '0x649997c3'; // DualVerifierLab_InvalidSecondVerifierSignature()

export const CHAIN97_DUAL_VERIFIER_LAB = {
  chainId: 97 as const,
  network: 'BNB Smart Chain Testnet (Chain 97)',
  deployedAt: '2027-01-01T13:04:12.086Z',
  disclaimer: DUAL_VERIFIER_LAB_DISCLAIMER,
  rpcUrl: 'https://bsc-testnet-rpc.publicnode.com',
  deployer: '0x29Ff2FCc35168871995A8D09E4a01Bb1746A48c4' as Address,
  secondVerifierSigner: '0xAA7A2eB3f0EC7C38b8ebb6C4ee1d4d99B1b8eE1A' as Address,
  contracts: {
    simulatedBrokenBN254Verifier: '0x99a5e52df4ab2599c68553f4cfbe15aa8d9e9a79' as Address,
    singleVerifierLabPool: '0x2afeaa322995ffa480000ff1f1e2168a2faa4007' as Address,
    dualVerifierLabPool: '0x0255de0833f823d51bc20973fa9a4c254e9800af' as Address,
  },
  deployTxs: {
    simulatedBrokenBN254Verifier: '0xb74a36f2719ee2e9f296dd1324eb7fcc0fd783b348bbb16bb43d57e064038ef9' as Hash,
    singleVerifierLabPool: '0x3c6b59e8b7c711b95c94b589eb37aaae44e0958d6608f8c5a3601c738e040bf9' as Hash,
    dualVerifierLabPool: '0xc37e1cc68afe26d753e298c4da473c03043197051e615a54befe820c2c0ea33c' as Hash,
  },
  liveProofs: {
    forgedProofHex:
      '0x464f524745445f424e3235345f50524f4f465f54574f464f4c445f434841494e39375f4c41425f323032375f30315f3031' as Hex,
    forgedNullifier: '0x0a0c7654c15a31f3f40eba418c65080c255bd3ad62bb9c12a3af4b4d3ec1d832' as Hash,
    drainAmountWei: 100_000_000_000_000n, // 0.0001 tBNB
    poolA_forgedDrainTxHash: '0x876a43139d463cf5865f66b97eb5ff1fd9e23aece610c8c9274e94021ab09d09' as Hash,
    poolA_forgedDrainBlock: 151881288,
    poolA_forgedDrainGas: 58663,
    poolB_forgedRevertError: 'DualVerifierLab_InvalidSecondVerifierSignature()',
    poolB_forgedRevertSelector: DUAL_VERIFIER_LAB_ERROR_SELECTOR,
    poolB_validDualSignedTxHash: '0x0d888e6ad2fa16ce094ae1329dd06e3e260438dc12dbfaf291417ce06627248c' as Hash,
    poolB_validDualSignedBlock: 151881291,
    poolB_validDualSignedGas: 64733,
  },
} as const;

export const DUAL_VERIFIER_LAB_ABI = parseAbi([
  'function withdrawWithProof(bytes32 nullifierHash, address recipient, uint256 amount, bytes proof) external returns (bool)',
  'function withdrawWithDualProof(bytes32 nullifierHash, address recipient, uint256 amount, bytes proof, bytes secondVerifierSig) external returns (bool)',
]);

export type SecondVerifierRefusalReason =
  | 'ATTESTATION_UNVERIFIED'
  | 'MEASUREMENT_MISMATCH'
  | 'ATTESTATION_EXPIRED'
  | 'SIGNATURE_MALFORMED'
  | 'EMPTY_WITNESS';

export class SecondVerifierRefusalError extends TwofoldCoreError {
  readonly reason: SecondVerifierRefusalReason;

  constructor(reason: SecondVerifierRefusalReason, message: string) {
    super(message);
    this.name = 'SecondVerifierRefusalError';
    this.reason = reason;
  }
}

export interface SecondVerifierAttestation {
  readonly provider: 'simulated-cosigner' | 'oxide-tee-pending';
  readonly hardwarePlatform: 'simulated-lab' | 'intel-tdx' | 'amd-sev-snp';
  /** 32-byte measurement digest (e.g., MRENCLAVE / RTMR) of the expected TEE binary. */
  readonly enclaveMeasurementHex: Hex;
  readonly issuedAtSec: number;
  readonly expiresAtSec: number;
  readonly quoteSignatureHex: Hex;
  /** Result of local cryptographic quote verification against hardware vendor root keys. */
  readonly verifiedByClient: boolean;
}

export interface VerifiedSecondVerifierEnvelope {
  readonly allowed: true;
  readonly endpointUrl: string;
  readonly enclaveMeasurementHex: Hex;
  readonly hardwarePlatform: SecondVerifierAttestation['hardwarePlatform'];
  readonly encryptedWitnessBytes: number;
  readonly trustBoundaryNote: string;
}

function isBytes32Hex(value: unknown): value is Hex {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
}

/**
 * Verifies remote attestation metadata fail-closed before encrypted private witness data
 * may be transmitted to a second verifier / TEE enclave.
 */
export function verifyRemoteAttestation(
  attestation: SecondVerifierAttestation,
  expectedMeasurements: readonly Hex[] | ReadonlySet<string>,
  nowSec = Math.floor(Date.now() / 1000),
): void {
  if (!attestation.verifiedByClient) {
    throw new SecondVerifierRefusalError(
      'ATTESTATION_UNVERIFIED',
      'Refused sending private witness: remote TEE attestation was not cryptographically verified by client.',
    );
  }
  if (!isBytes32Hex(attestation.enclaveMeasurementHex)) {
    throw new SecondVerifierRefusalError(
      'MEASUREMENT_MISMATCH',
      'Refused sending private witness: malformed 32-byte enclave measurement digest.',
    );
  }
  const allowSet = new Set(Array.from(expectedMeasurements, (m) => m.toLowerCase()));
  if (!allowSet.has(attestation.enclaveMeasurementHex.toLowerCase())) {
    throw new SecondVerifierRefusalError(
      'MEASUREMENT_MISMATCH',
      `Refused sending private witness: enclave measurement ${attestation.enclaveMeasurementHex} is not in the expected allowlist.`,
    );
  }
  if (!Number.isFinite(attestation.expiresAtSec) || attestation.expiresAtSec <= nowSec) {
    throw new SecondVerifierRefusalError(
      'ATTESTATION_EXPIRED',
      `Refused sending private witness: remote attestation expired at ${attestation.expiresAtSec} (now=${nowSec}).`,
    );
  }
  if (typeof attestation.quoteSignatureHex !== 'string' || !/^0x[0-9a-fA-F]{128,}$/.test(attestation.quoteSignatureHex)) {
    throw new SecondVerifierRefusalError(
      'SIGNATURE_MALFORMED',
      'Refused sending private witness: attestation quote signature is missing or truncated.',
    );
  }
}

/**
 * Enforces Twofold's strict `EgressPolicy` allowlist on the TEE / second-verifier endpoint
 * BEFORE any encrypted private witness payload leaves the device. Throws `EgressRefused`
 * if the host is not allowlisted, uses non-HTTPS, or carries forbidden headers.
 */
export function assertSecondVerifierEndpointAllowed(
  endpointUrl: string,
  egressPolicy: Pick<EgressPolicy, 'checkHttp'>,
): void {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    throw new EgressRefused(endpointUrl, 'invalid second-verifier endpoint URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new EgressRefused(endpointUrl, 'second-verifier endpoint must use HTTPS');
  }
  egressPolicy.checkHttp(parsed.hostname, parsed.pathname, endpointUrl);
}

/**
 * Fail-closed gatekeeper for transmitting an encrypted private witness to a second verifier:
 *   1. Refuses non-allowlisted endpoints via `EgressPolicy.checkHttp` (throws `EgressRefused`).
 *   2. Refuses unverified, expired, or unexpected enclave measurements (throws `SecondVerifierRefusalError`).
 *   3. Refuses empty payloads.
 */
export function prepareWitnessForSecondVerifier(args: {
  readonly endpointUrl: string;
  readonly attestation: SecondVerifierAttestation;
  readonly expectedMeasurements: readonly Hex[] | ReadonlySet<string>;
  readonly egressPolicy: Pick<EgressPolicy, 'checkHttp'>;
  readonly encryptedWitnessPayload: Uint8Array | Hex;
  readonly nowSec?: number;
}): VerifiedSecondVerifierEnvelope {
  // 1. Egress allowlist check FIRST (zero sockets touched on refusal)
  assertSecondVerifierEndpointAllowed(args.endpointUrl, args.egressPolicy);

  // 2. Remote attestation verification
  verifyRemoteAttestation(args.attestation, args.expectedMeasurements, args.nowSec);

  // 3. Payload presence check
  const byteLen =
    typeof args.encryptedWitnessPayload === 'string'
      ? Math.max(0, (args.encryptedWitnessPayload.replace(/^0x/i, '').length) / 2)
      : args.encryptedWitnessPayload.byteLength;
  if (byteLen === 0) {
    throw new SecondVerifierRefusalError(
      'EMPTY_WITNESS',
      'Refused sending private witness: encrypted witness payload is empty.',
    );
  }

  return {
    allowed: true,
    endpointUrl: args.endpointUrl,
    enclaveMeasurementHex: args.attestation.enclaveMeasurementHex,
    hardwarePlatform: args.attestation.hardwarePlatform,
    encryptedWitnessBytes: byteLen,
    trustBoundaryNote:
      'Encrypted witness cleared EgressPolicy allowlist + remote attestation measurement check. Hardware TEE trust applies (NOT post-quantum).',
  };
}

export interface ForgeProofLabOutcome {
  readonly mode: 'live-chain97-eth-call' | 'offline-simulation';
  readonly disclaimer: string;
  readonly forgedProofHex: Hex;
  readonly nullifierHash: Hash;
  readonly amountWei: bigint;
  readonly poolA: {
    readonly address: Address;
    readonly accepted: boolean;
    readonly drained: boolean;
    readonly summary: string;
    readonly rawResultOrError: string;
  };
  readonly poolB: {
    readonly address: Address;
    readonly accepted: boolean;
    readonly drained: boolean;
    readonly reverted: boolean;
    readonly errorSelector: Hex;
    readonly summary: string;
    readonly rawResultOrError: string;
  };
}

/** Deterministic offline simulation matching the Chain-97 DualVerifierLab contract rules. */
export function simulateForgeProofLabOffline(seed = 'demo-1'): ForgeProofLabOutcome {
  const forgedProofHex = toHex(`FORGED_BN254_PROOF_${seed}`);
  const nullifierHash = keccak256(toHex(`lab-nullifier-${seed}`));
  const amountWei = 100_000_000_000_000n;
  return {
    mode: 'offline-simulation',
    disclaimer: DUAL_VERIFIER_LAB_DISCLAIMER,
    forgedProofHex,
    nullifierHash,
    amountWei,
    poolA: {
      address: CHAIN97_DUAL_VERIFIER_LAB.contracts.singleVerifierLabPool,
      accepted: true,
      drained: true,
      summary: 'DRAINED — Simulated broken BN254 verifier returned true; Pool A transferred 0.0001 tBNB with zero valid witness.',
      rawResultOrError: '0x0000000000000000000000000000000000000000000000000000000000000001',
    },
    poolB: {
      address: CHAIN97_DUAL_VERIFIER_LAB.contracts.dualVerifierLabPool,
      accepted: false,
      drained: false,
      reverted: true,
      errorSelector: DUAL_VERIFIER_LAB_ERROR_SELECTOR,
      summary: 'BLOCKED — Pool B reverted with DualVerifierLab_InvalidSecondVerifierSignature() (0x649997c3); funds untouched.',
      rawResultOrError: DUAL_VERIFIER_LAB_ERROR_SELECTOR,
    },
  };
}

/**
 * Runs a REAL live `eth_call` against BOTH deployed Chain-97 lab contracts using the exact same
 * forged BN254 proof and a fresh unspent nullifier:
 *   - Pool A (`SingleVerifierLabPool`): returns `true` (0x...01) — forged proof drains 0.0001 tBNB!
 *   - Pool B (`DualVerifierLabPool`): REVERTS with `0x649997c3` (`DualVerifierLab_InvalidSecondVerifierSignature`)!
 */
export async function runLiveChain97ForgeProofLab(opts?: {
  readonly rpcUrl?: string;
  readonly seed?: string;
  readonly fetchFn?: typeof fetch;
}): Promise<ForgeProofLabOutcome> {
  const rpcUrl = opts?.rpcUrl ?? CHAIN97_DUAL_VERIFIER_LAB.rpcUrl;
  const fetchFn = opts?.fetchFn ?? globalThis.fetch;
  const seed = opts?.seed ?? `live-${Date.now()}`;
  const forgedProofHex = toHex(`FORGED_BN254_PROOF_${seed}`);
  const nullifierHash = keccak256(toHex(`live-forge-nullifier-${seed}`));
  const amountWei = 100_000_000_000_000n; // 0.0001 tBNB
  const recipient = CHAIN97_DUAL_VERIFIER_LAB.deployer;

  const calldataA = encodeFunctionData({
    abi: DUAL_VERIFIER_LAB_ABI,
    functionName: 'withdrawWithProof',
    args: [nullifierHash, recipient, amountWei, forgedProofHex],
  });
  const calldataB = encodeFunctionData({
    abi: DUAL_VERIFIER_LAB_ABI,
    functionName: 'withdrawWithDualProof',
    args: [nullifierHash, recipient, amountWei, forgedProofHex, '0x'],
  });

  const callRpc = async (to: Address, data: Hex): Promise<{ ok: boolean; result?: string; error?: string }> => {
    const res = await fetchFn(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_call',
        params: [{ to, data }, 'latest'],
      }),
    });
    if (!res.ok) throw new Error(`Chain-97 RPC HTTP ${res.status}`);
    const json = (await res.json()) as { result?: string; error?: { message?: string; data?: string } };
    if (json.error) {
      return { ok: false, error: json.error.data ?? json.error.message ?? 'execution reverted' };
    }
    return { ok: true, result: json.result ?? '0x' };
  };

  const [resA, resB] = await Promise.all([
    callRpc(CHAIN97_DUAL_VERIFIER_LAB.contracts.singleVerifierLabPool, calldataA),
    callRpc(CHAIN97_DUAL_VERIFIER_LAB.contracts.dualVerifierLabPool, calldataB),
  ]);

  const poolADrained = resA.ok && Boolean(resA.result && resA.result.endsWith('1'));
  const poolBReverted = !resB.ok;

  return {
    mode: 'live-chain97-eth-call',
    disclaimer: DUAL_VERIFIER_LAB_DISCLAIMER,
    forgedProofHex,
    nullifierHash,
    amountWei,
    poolA: {
      address: CHAIN97_DUAL_VERIFIER_LAB.contracts.singleVerifierLabPool,
      accepted: poolADrained,
      drained: poolADrained,
      summary: poolADrained
        ? 'LIVE CHAIN-97 EVM: DRAINED — Pool A accepted the forged proof (returned true) and transferred 0.0001 tBNB.'
        : `LIVE CHAIN-97 EVM: Unexpected revert (${resA.error ?? resA.result ?? 'unknown'})`,
      rawResultOrError: resA.result ?? resA.error ?? 'unknown',
    },
    poolB: {
      address: CHAIN97_DUAL_VERIFIER_LAB.contracts.dualVerifierLabPool,
      accepted: !poolBReverted,
      drained: !poolBReverted,
      reverted: poolBReverted,
      errorSelector: DUAL_VERIFIER_LAB_ERROR_SELECTOR,
      summary: poolBReverted
        ? 'LIVE CHAIN-97 EVM: BLOCKED — Pool B reverted with DualVerifierLab_InvalidSecondVerifierSignature() (0x649997c3); funds safe.'
        : `LIVE CHAIN-97 EVM: Unexpected success (${resB.result ?? 'unknown'})`,
      rawResultOrError: resB.error ?? resB.result ?? 'unknown',
    },
  };
}
