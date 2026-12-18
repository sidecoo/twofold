import type { Address, Hex, PaymentRequest } from '@0xbow/privacy-pools-v2-sdk';
import { keccak256, toBytes, verifyTypedData } from 'viem';
import { InvalidPaymentRequestError } from './errors.ts';
import type { WalletSigner } from './signer.ts';

const ZERO_BYTES32 = ('0x' + '00'.repeat(32)) as Hex;

export const PAYMENT_REQUEST_EIP712_TYPES = {
  PaymentRequest: [
    { name: 'recipient', type: 'address' },
    { name: 'tokenId', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'paymentIdHash', type: 'bytes32' },
    { name: 'tagHash', type: 'bytes32' },
    { name: 'paymentPubKey', type: 'bytes32' },
    { name: 'noteAddressHashesHash', type: 'bytes32' },
    { name: 'keystoreViewingKey', type: 'bytes32' },
    { name: 'expiresAtMs', type: 'uint256' },
    { name: 'memo', type: 'string' },
  ],
} as const;

export interface KeystoreMirrorReader {
  nullifyingKeyHash(account: string): Promise<bigint>;
  viewingKey(account: string): Promise<Hex>;
}

/**
 * EIP-712 signed wrapper around a Privacy Pools v2 SDK PaymentRequest.
 * Binds every field of the SDK PaymentRequest (including paymentPubKey, tag, paymentId,
 * all noteAddressHashes slots, amount, tokenId, expiry) and the recipient's on-chain
 * Keystore viewing key to the recipient's EOA signature.
 */
export interface SignedPaymentRequest {
  readonly version: 1;
  readonly chainId: number;
  readonly keystoreAddress: Address;
  readonly recipient: Address;
  readonly keystoreViewingKey: Hex;
  readonly expiresAtMs: number;
  readonly memo: string;
  readonly sdkRequest: PaymentRequest<Address>;
  readonly signature: Hex;
}

export interface VerifiedPaymentRequest {
  readonly recipient: Address;
  readonly chainId: number;
  readonly tokenId: Address;
  readonly amount: bigint;
  readonly paymentId: Hex;
  readonly expiresAtMs: number;
  readonly memo: string;
  readonly keystoreViewingKey: Hex;
  readonly keystoreNullifyingKeyHash: bigint;
  readonly sdkRequest: PaymentRequest<Address>;
}

function buildDomain(chainId: number, keystoreAddress: Address) {
  return {
    name: 'TwofoldPaymentRequest',
    version: '1',
    chainId,
    verifyingContract: keystoreAddress,
  } as const;
}

function normalizeBytes32(hex: string, field: string): Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    throw new InvalidPaymentRequestError(`${field} must be a 32-byte hex string`);
  }
  return hex.toLowerCase() as Hex;
}

function hashSlots(slots: readonly Hex[]): Hex {
  if (!Array.isArray(slots) || slots.length === 0) {
    throw new InvalidPaymentRequestError('payment request must carry at least one noteAddressHash slot');
  }
  return keccak256(toBytes(slots.map((s) => s.toLowerCase()).join(','))) as Hex;
}

function buildTypedMessage(args: {
  recipient: Address;
  sdkRequest: PaymentRequest<Address>;
  keystoreViewingKey: Hex;
  expiresAtMs: number;
  memo: string;
}) {
  const req = args.sdkRequest;
  if (!req.paymentPubKey) {
    throw new InvalidPaymentRequestError('SDK payment request is missing paymentPubKey');
  }
  if (!req.paymentId || !req.tag) {
    throw new InvalidPaymentRequestError('SDK payment request is missing paymentId or tag');
  }
  const sdkExpiryMs = req.expiresAt ? Number(BigInt(req.expiresAt)) : 0;
  const effectiveExpiryMs =
    args.expiresAtMs > 0 && sdkExpiryMs > 0
      ? Math.min(args.expiresAtMs, sdkExpiryMs)
      : args.expiresAtMs || sdkExpiryMs;

  return {
    recipient: args.recipient,
    tokenId: req.tokenId,
    amount: BigInt(req.amount),
    paymentIdHash: keccak256(toBytes(req.paymentId.toLowerCase())) as Hex,
    tagHash: keccak256(toBytes(req.tag.toLowerCase())) as Hex,
    paymentPubKey: normalizeBytes32(req.paymentPubKey, 'paymentPubKey'),
    noteAddressHashesHash: hashSlots(req.noteAddressHashes),
    keystoreViewingKey: normalizeBytes32(args.keystoreViewingKey, 'keystoreViewingKey'),
    expiresAtMs: BigInt(effectiveExpiryMs),
    memo: args.memo,
  };
}

export async function signPaymentRequest(args: {
  signer: Pick<WalletSigner, 'address' | 'signTypedData'>;
  chainId: number;
  keystoreAddress: Address;
  keystoreViewingKey: Hex;
  sdkRequest: PaymentRequest<Address>;
  expiresAtMs?: number;
  memo?: string;
}): Promise<SignedPaymentRequest> {
  const memo = args.memo ?? '';
  const keystoreViewingKey = normalizeBytes32(args.keystoreViewingKey, 'keystoreViewingKey');
  if (keystoreViewingKey === ZERO_BYTES32) {
    throw new InvalidPaymentRequestError('recipient has no viewing key registered in Keystore');
  }
  const sdkExpiryMs = args.sdkRequest.expiresAt ? Number(BigInt(args.sdkRequest.expiresAt)) : 0;
  const expiresAtMs = args.expiresAtMs ?? sdkExpiryMs;

  const message = buildTypedMessage({
    recipient: args.signer.address,
    sdkRequest: args.sdkRequest,
    keystoreViewingKey,
    expiresAtMs,
    memo,
  });
  const signature = await args.signer.signTypedData({
    domain: buildDomain(args.chainId, args.keystoreAddress),
    types: PAYMENT_REQUEST_EIP712_TYPES,
    primaryType: 'PaymentRequest',
    message,
  });
  return {
    version: 1,
    chainId: args.chainId,
    keystoreAddress: args.keystoreAddress,
    recipient: args.signer.address,
    keystoreViewingKey,
    expiresAtMs: Number(message.expiresAtMs),
    memo,
    sdkRequest: args.sdkRequest,
    signature,
  };
}

/**
 * Verifies a signed payment request against:
 *   1. Chain id & keystore contract binding;
 *   2. Expiration timestamp (ms);
 *   3. EIP-712 signature by `signed.recipient` over every SDK field including noteAddressHashes;
 *   4. On-chain Keystore state read locally from the chain mirror (nullifying key registered,
 *      viewing key registered and equal to the signed `keystoreViewingKey`).
 */
export async function verifySignedPaymentRequest(args: {
  signed: SignedPaymentRequest;
  expectedChainId: number;
  expectedKeystoreAddress: Address;
  mirror: KeystoreMirrorReader;
  nowMs?: number;
}): Promise<VerifiedPaymentRequest> {
  const { signed, expectedChainId, expectedKeystoreAddress, mirror } = args;
  if (signed.version !== 1) {
    throw new InvalidPaymentRequestError(`unsupported payment request version: ${String(signed.version)}`);
  }
  if (signed.chainId !== expectedChainId) {
    throw new InvalidPaymentRequestError(
      `payment request chainId ${signed.chainId} does not match wallet chainId ${expectedChainId}`,
    );
  }
  if (signed.keystoreAddress.toLowerCase() !== expectedKeystoreAddress.toLowerCase()) {
    throw new InvalidPaymentRequestError('payment request keystore address does not match deployment');
  }

  const message = buildTypedMessage({
    recipient: signed.recipient,
    sdkRequest: signed.sdkRequest,
    keystoreViewingKey: signed.keystoreViewingKey,
    expiresAtMs: signed.expiresAtMs ?? 0,
    memo: signed.memo ?? '',
  });

  if (message.amount <= 0n) {
    throw new InvalidPaymentRequestError('payment request amount must be > 0');
  }

  const nowMs = args.nowMs ?? Date.now();
  if (message.expiresAtMs > 0n && BigInt(nowMs) >= message.expiresAtMs) {
    throw new InvalidPaymentRequestError(`payment request expired at ${message.expiresAtMs.toString()}`);
  }

  // Verify the EIP-712 signature recovers to `signed.recipient`.
  const sigValid = await verifyTypedData({
    address: signed.recipient,
    domain: buildDomain(signed.chainId, signed.keystoreAddress),
    types: PAYMENT_REQUEST_EIP712_TYPES,
    primaryType: 'PaymentRequest',
    message,
    signature: signed.signature,
  });
  if (!sigValid) {
    throw new InvalidPaymentRequestError('EIP-712 signature on payment request is invalid');
  }

  // Verify against local Keystore state from the chain mirror (zero upstream targeted reads).
  const [nkHash, vkOnChain] = await Promise.all([
    mirror.nullifyingKeyHash(signed.recipient),
    mirror.viewingKey(signed.recipient),
  ]);
  if (nkHash === 0n) {
    throw new InvalidPaymentRequestError(`recipient ${signed.recipient} has no registered Keystore auth policy`);
  }
  if (vkOnChain.toLowerCase() === ZERO_BYTES32) {
    throw new InvalidPaymentRequestError(`recipient ${signed.recipient} has no viewing key in Keystore`);
  }
  if (vkOnChain.toLowerCase() !== message.keystoreViewingKey.toLowerCase()) {
    throw new InvalidPaymentRequestError(
      'payment request keystoreViewingKey does not match the recipient viewing key in the mirrored Keystore',
    );
  }

  return {
    recipient: signed.recipient,
    chainId: signed.chainId,
    tokenId: message.tokenId,
    amount: message.amount,
    paymentId: signed.sdkRequest.paymentId,
    expiresAtMs: Number(message.expiresAtMs),
    memo: message.memo,
    keystoreViewingKey: vkOnChain,
    keystoreNullifyingKeyHash: nkHash,
    sdkRequest: signed.sdkRequest,
  };
}
