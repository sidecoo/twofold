// Privacy Pools v2 selective-disclosure compliance receipt export and 4-step local verification
// aligned with `docs.privacypools.com/recipes/receipt-export-and-audit.md`.
//
// Privacy hardening (step 4): instead of issuing a targeted `PoolVault.commitments(commitment)`
// eth_call (which leaks to the RPC provider which payment the auditor is inspecting and is blocked
// by Twofold's EgressPolicy), step 4 verifies commitment inclusion strictly against the local
// chain mirror or a bulk public event-snapshot commitment set.
import { PoseidonHashService, bigintToHex, type Address, type Hash, type Hex } from '@0xbow/privacy-pools-v2-sdk';

export const RECEIPT_TYPE = 'privacy-pools-v2-payment-receipt' as const;
export const RECEIPT_VERSION = '1' as const;

export interface PaymentReceiptV1 {
  readonly type: typeof RECEIPT_TYPE;
  readonly version: typeof RECEIPT_VERSION;
  readonly pool: {
    readonly chainId: number;
    readonly poolAddress: Address;
    readonly tokenId: Address;
  };
  readonly payment: {
    readonly fromSenderWallet?: Address;
    readonly toRecipientWallet: Address;
    readonly amount: Hex;
    readonly amountFormatted: string;
    readonly txHash: Hash;
    readonly explorerUrl?: string;
    readonly memo?: string;
  };
  readonly note: {
    readonly commitment: Hex;
    readonly value: Hex;
    readonly tokenId: Address;
    readonly label: Hex;
    readonly ownerAddress: Address;
    readonly noteSecret: Hex;
    readonly noteAddressHash: Hex;
  };
  readonly verification: {
    readonly commitmentFormula: readonly [string, string, string];
    readonly onChainCheck: string;
  };
}

export interface ReceiptMirrorLookup {
  /** Returns non-zero commitment insertion timestamp if present in local mirror/snapshot, else 0n. */
  commitmentTimestamp(commitment: bigint): bigint | Promise<bigint>;
}

export interface ReceiptVerificationStep {
  readonly step: 1 | 2 | 3 | 4;
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface ReceiptVerificationResult {
  readonly valid: boolean;
  readonly computedNoteAddressHash?: Hex;
  readonly computedPrecommitment?: Hex;
  readonly computedCommitment?: Hex;
  readonly commitmentTimestamp?: bigint;
  readonly targetedRpcCalls: 0;
  readonly steps: readonly ReceiptVerificationStep[];
}

let cachedHashService: Promise<PoseidonHashService> | undefined;
function getHash(): Promise<PoseidonHashService> {
  cachedHashService ??= PoseidonHashService.create();
  return cachedHashService;
}

function isHexString(value: unknown, bytes?: number): value is Hex {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return false;
  if (bytes !== undefined && value.length !== 2 + bytes * 2) return false;
  return true;
}

function isEvmAddress(value: unknown): value is Address {
  return isHexString(value, 20);
}

/**
 * Constructs a portable `privacy-pools-v2-payment-receipt` v1 JSON object for single-payment
 * selective disclosure without exposing the sender's or recipient's viewing key.
 */
export async function exportPaymentReceipt(args: {
  readonly chainId: number;
  readonly poolAddress: Address;
  readonly tokenId: Address;
  readonly fromSenderWallet?: Address;
  readonly toRecipientWallet: Address;
  readonly valueWei: bigint;
  readonly amountFormatted: string;
  readonly txHash: Hash;
  readonly explorerUrl?: string;
  readonly memo?: string;
  readonly label: Hex;
  readonly noteSecret: Hex;
}): Promise<PaymentReceiptV1> {
  const hash = await getHash();
  const valueHex = bigintToHex(args.valueWei);
  const noteAddressHash = hash.hash([args.toRecipientWallet, args.noteSecret]);
  const precommitment = hash.hash([noteAddressHash, args.tokenId, valueHex, '0x0']);
  const commitment = hash.hash([precommitment, args.label]);

  return {
    type: RECEIPT_TYPE,
    version: RECEIPT_VERSION,
    pool: {
      chainId: args.chainId,
      poolAddress: args.poolAddress,
      tokenId: args.tokenId,
    },
    payment: {
      ...(args.fromSenderWallet ? { fromSenderWallet: args.fromSenderWallet } : {}),
      toRecipientWallet: args.toRecipientWallet,
      amount: valueHex,
      amountFormatted: args.amountFormatted,
      txHash: args.txHash,
      ...(args.explorerUrl ? { explorerUrl: args.explorerUrl } : {}),
      ...(args.memo ? { memo: args.memo } : {}),
    },
    note: {
      commitment,
      value: valueHex,
      tokenId: args.tokenId,
      label: args.label,
      ownerAddress: args.toRecipientWallet,
      noteSecret: args.noteSecret,
      noteAddressHash,
    },
    verification: {
      commitmentFormula: [
        'noteAddressHash = Poseidon(note.ownerAddress, note.noteSecret)',
        'precommitment   = Poseidon(noteAddressHash, note.tokenId, note.value, 0x0)',
        'commitment      = Poseidon(precommitment, note.label)',
      ],
      onChainCheck: 'Verified locally against mirrored PoolVault state-tree commitments (0 targeted RPC calls)',
    },
  };
}

/**
 * Runs all 4 client-side selective-disclosure checks without touching any viewing key and without
 * sending any targeted `PoolVault.commitments(c)` RPC call upstream.
 */
export async function verifyPaymentReceipt(
  raw: unknown,
  lookup: ReceiptMirrorLookup,
): Promise<ReceiptVerificationResult> {
  const steps: ReceiptVerificationStep[] = [];

  // Step 1: Schema & structural checks
  const r = raw as Partial<PaymentReceiptV1> | null;
  const shapeOk =
    Boolean(r && typeof r === 'object') &&
    r?.type === RECEIPT_TYPE &&
    r?.version === RECEIPT_VERSION &&
    typeof r?.pool?.chainId === 'number' &&
    Number.isInteger(r.pool.chainId) &&
    isEvmAddress(r?.pool?.poolAddress) &&
    isEvmAddress(r?.pool?.tokenId) &&
    isEvmAddress(r?.payment?.toRecipientWallet) &&
    isHexString(r?.payment?.amount) &&
    isHexString(r?.payment?.txHash, 32) &&
    isHexString(r?.note?.commitment) &&
    isHexString(r?.note?.value) &&
    isEvmAddress(r?.note?.tokenId) &&
    isHexString(r?.note?.label) &&
    isEvmAddress(r?.note?.ownerAddress) &&
    isHexString(r?.note?.noteSecret) &&
    isHexString(r?.note?.noteAddressHash) &&
    r.note.ownerAddress.toLowerCase() === r.payment.toRecipientWallet.toLowerCase() &&
    r.note.tokenId.toLowerCase() === r.pool.tokenId.toLowerCase() &&
    BigInt(r.note.value) === BigInt(r.payment.amount);

  steps.push({
    step: 1,
    name: 'Receipt Schema & Field Consistency',
    ok: shapeOk,
    detail: shapeOk
      ? `Valid ${RECEIPT_TYPE} v${RECEIPT_VERSION} on chain ${r!.pool!.chainId}`
      : 'Receipt failed schema validation or payment/note field consistency check',
  });
  if (!shapeOk) {
    return { valid: false, targetedRpcCalls: 0, steps };
  }

  const receipt = r as PaymentReceiptV1;
  const hash = await getHash();

  // Step 2: Recompute noteAddressHash locally
  const computedNAH = hash.hash([receipt.note.ownerAddress, receipt.note.noteSecret]);
  const nahOk = BigInt(computedNAH) === BigInt(receipt.note.noteAddressHash);
  steps.push({
    step: 2,
    name: 'Local Poseidon(ownerAddress, noteSecret) -> noteAddressHash',
    ok: nahOk,
    detail: nahOk
      ? `Matched ${computedNAH}`
      : `Mismatch: expected ${receipt.note.noteAddressHash}, computed ${computedNAH}`,
  });

  // Step 3: Recompute precommitment and commitment locally
  const computedPre = hash.hash([computedNAH, receipt.note.tokenId, receipt.note.value, '0x0']);
  const computedCommitment = hash.hash([computedPre, receipt.note.label]);
  const commitOk = BigInt(computedCommitment) === BigInt(receipt.note.commitment);
  steps.push({
    step: 3,
    name: 'Local Poseidon(precommitment, label) -> commitment',
    ok: commitOk,
    detail: commitOk
      ? `Matched ${computedCommitment}`
      : `Mismatch: expected ${receipt.note.commitment}, computed ${computedCommitment}`,
  });

  // Step 4: Mirror / snapshot inclusion check (0 targeted RPC reads)
  let ts = 0n;
  let onChainOk = false;
  let step4Detail = '';
  try {
    ts = await lookup.commitmentTimestamp(BigInt(computedCommitment));
    onChainOk = ts > 0n;
    step4Detail = onChainOk
      ? `Present in mirrored PoolVault state tree (timestamp ${ts.toString()}, 0 targeted RPC calls)`
      : 'Commitment not found in mirrored PoolVault state tree';
  } catch (err) {
    step4Detail = `Mirror lookup error: ${err instanceof Error ? err.message : String(err)}`;
  }
  steps.push({
    step: 4,
    name: 'Mirrored State-Tree Commitment Inclusion (0 RPC Leaks)',
    ok: onChainOk,
    detail: step4Detail,
  });

  return {
    valid: shapeOk && nahOk && commitOk && onChainOk,
    computedNoteAddressHash: computedNAH,
    computedPrecommitment: computedPre,
    computedCommitment,
    commitmentTimestamp: ts,
    targetedRpcCalls: 0,
    steps,
  };
}

/** Encodes a receipt as URL-safe base64url for hash-fragment sharing (`/verify#receipt=...`). */
export function encodeReceiptFragment(receipt: PaymentReceiptV1): string {
  const bytes = new TextEncoder().encode(JSON.stringify(receipt));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Decodes a base64url receipt fragment back into a parsed JSON object. */
export function decodeReceiptFragment(encoded: string): unknown {
  const clean = encoded.trim().replace(/^#?receipt=/, '');
  const padded = clean.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (clean.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}
