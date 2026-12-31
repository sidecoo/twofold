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

// ---------------------------------------------------------------------------
// Checked Payment Links (Privacy Pools v1.10.1 alignment)
//
// Encodes an EIP-712 SignedPaymentRequest together with explicit chainId, poolAddress,
// keystoreAddress, amount, expiry, and a 16-hex keccak256 integrity checksum into a
// hash-fragment URL (`#pay=<base64url>&chk=<16hex>`). All prechecks execute 100% locally
// with 0 targeted RPC calls, catching link truncation, copy-paste corruption, chain/pool
// mismatches, expired links, and tampered payloads before opening or paying.

export const CHECKED_PAYMENT_LINK_VERSION = 2 as const;

export interface CheckedPaymentLinkEnvelope {
  readonly v: typeof CHECKED_PAYMENT_LINK_VERSION;
  readonly chainId: number;
  readonly poolAddress: Address;
  readonly keystoreAddress: Address;
  readonly signed: SignedPaymentRequest;
}

export interface EncodedCheckedPaymentLink {
  readonly url: string;
  readonly fragment: string;
  readonly payload: string;
  readonly checksum: string;
}

export interface PaymentLinkCheckItem {
  readonly id: 'format' | 'checksum' | 'chain' | 'contracts' | 'amount-expiry' | 'signature' | 'keystore';
  readonly label: string;
  readonly ok: boolean;
  readonly detail: string;
}

export type CheckedPaymentLinkStatus =
  | 'VERIFIED'
  | 'TAMPERED'
  | 'EXPIRED'
  | 'WRONG_CHAIN'
  | 'WRONG_POOL'
  | 'MALFORMED';

export interface CheckedPaymentLinkReport {
  readonly valid: boolean;
  readonly status: CheckedPaymentLinkStatus;
  readonly badge:
    | 'VERIFIED PAYMENT LINK'
    | 'TAMPERED PAYMENT LINK'
    | 'EXPIRED PAYMENT LINK'
    | 'WRONG NETWORK'
    | 'WRONG POOL CONTRACT'
    | 'DAMAGED PAYMENT LINK';
  readonly summary: string;
  readonly targetedRpcCalls: 0;
  readonly isLegacyUnchecked: boolean;
  readonly checksumVerified: boolean;
  readonly checks: readonly PaymentLinkCheckItem[];
  readonly chainId?: number;
  readonly poolAddress?: Address;
  readonly keystoreAddress?: Address;
  readonly recipient?: Address;
  readonly tokenId?: Address;
  readonly amount?: bigint;
  readonly expiresAtMs?: number;
  readonly memo?: string;
  readonly signed?: SignedPaymentRequest;
}

function toBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const b64 = typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(encoded: string): string {
  const cleaned = encoded.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(cleaned)) {
    throw new InvalidPaymentRequestError('payment link payload contains invalid base64url characters');
  }
  const padded = cleaned.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (cleaned.length % 4)) % 4);
  if (typeof atob === 'function') {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  }
  return Buffer.from(padded, 'base64').toString('utf8');
}

/** Computes a deterministic 16-hex integrity checksum over the encoded payment link payload. */
export function computePaymentLinkChecksum(encodedPayload: string): string {
  return keccak256(toBytes(`twofold-paylink-v2:${encodedPayload}`)).slice(2, 18).toLowerCase();
}

/**
 * Encodes an EIP-712 SignedPaymentRequest as a hash-fragment Checked Payment Link
 * (`#pay=<base64url>&chk=<16hex>`). Hash fragments never leave the browser to any server.
 */
export function encodeCheckedPaymentLink(args: {
  readonly signed: SignedPaymentRequest;
  readonly poolAddress: Address;
  readonly baseUrl?: string;
}): EncodedCheckedPaymentLink {
  const envelope: CheckedPaymentLinkEnvelope = {
    v: CHECKED_PAYMENT_LINK_VERSION,
    chainId: args.signed.chainId,
    poolAddress: args.poolAddress,
    keystoreAddress: args.signed.keystoreAddress,
    signed: args.signed,
  };
  const payload = toBase64Url(JSON.stringify(envelope));
  const checksum = computePaymentLinkChecksum(payload);
  const fragment = `#pay=${payload}&chk=${checksum}`;
  const base = args.baseUrl ? args.baseUrl.replace(/#.*$/, '') : '';
  return {
    url: `${base}${fragment}`,
    fragment,
    payload,
    checksum,
  };
}

export interface ParsedCheckedPaymentLink {
  readonly ok: boolean;
  readonly error?: string;
  readonly isLegacyUnchecked: boolean;
  readonly checksumPresent: boolean;
  readonly checksumMatch: boolean;
  readonly expectedChecksum?: string;
  readonly providedChecksum?: string;
  readonly chainId?: number;
  readonly poolAddress?: Address;
  readonly keystoreAddress?: Address;
  readonly signed?: SignedPaymentRequest;
}

/**
 * Parses a Checked Payment Link URL, `#pay=...&chk=...` fragment, legacy unchecked `#pay=...`
 * fragment, or raw SignedPaymentRequest JSON without throwing on damaged inputs.
 */
export function parseCheckedPaymentLink(rawInput: string): ParsedCheckedPaymentLink {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: 'Payment link is empty.',
      isLegacyUnchecked: false,
      checksumPresent: false,
      checksumMatch: false,
    };
  }

  // Raw JSON fallback (supports pasted SignedPaymentRequest JSON backups)
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Partial<CheckedPaymentLinkEnvelope & SignedPaymentRequest>;
      if (obj && obj.v === CHECKED_PAYMENT_LINK_VERSION && obj.signed) {
        return {
          ok: true,
          isLegacyUnchecked: true,
          checksumPresent: false,
          checksumMatch: true,
          chainId: obj.chainId ?? obj.signed.chainId,
          poolAddress: obj.poolAddress,
          keystoreAddress: obj.keystoreAddress ?? obj.signed.keystoreAddress,
          signed: obj.signed,
        };
      }
      if (obj && obj.version === 1 && obj.sdkRequest && obj.signature && obj.recipient) {
        const signed = obj as SignedPaymentRequest;
        return {
          ok: true,
          isLegacyUnchecked: true,
          checksumPresent: false,
          checksumMatch: true,
          chainId: signed.chainId,
          keystoreAddress: signed.keystoreAddress,
          signed,
        };
      }
      return {
        ok: false,
        error: 'JSON does not match a Twofold SignedPaymentRequest or CheckedPaymentLink envelope.',
        isLegacyUnchecked: true,
        checksumPresent: false,
        checksumMatch: false,
      };
    } catch (err) {
      return {
        ok: false,
        error: `Malformed JSON payment request: ${err instanceof Error ? err.message : String(err)}`,
        isLegacyUnchecked: true,
        checksumPresent: false,
        checksumMatch: false,
      };
    }
  }

  // Extract fragment or query-like parameters (`#pay=...&chk=...` or `pay=...&chk=...`)
  let paramStr = trimmed;
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx >= 0) {
    paramStr = trimmed.slice(hashIdx + 1);
  } else {
    const qIdx = trimmed.indexOf('?');
    if (qIdx >= 0) paramStr = trimmed.slice(qIdx + 1);
  }

  const params = new URLSearchParams(paramStr);
  const payload = params.get('pay');
  const providedChecksum = params.get('chk')?.trim().toLowerCase() || undefined;

  if (!payload) {
    return {
      ok: false,
      error: 'Link is missing the `pay=` payload parameter (link may have been truncated).',
      isLegacyUnchecked: false,
      checksumPresent: Boolean(providedChecksum),
      checksumMatch: false,
      providedChecksum,
    };
  }

  const expectedChecksum = computePaymentLinkChecksum(payload);
  const checksumPresent = providedChecksum !== undefined;
  const checksumMatch = !checksumPresent || providedChecksum === expectedChecksum;

  let decodedJson: string;
  try {
    decodedJson = fromBase64Url(payload);
  } catch (err) {
    return {
      ok: false,
      error: `Payment link payload is corrupted or truncated: ${err instanceof Error ? err.message : String(err)}`,
      isLegacyUnchecked: !checksumPresent,
      checksumPresent,
      checksumMatch: false,
      expectedChecksum,
      providedChecksum,
    };
  }

  try {
    const parsed = JSON.parse(decodedJson) as Partial<CheckedPaymentLinkEnvelope & SignedPaymentRequest>;
    if (parsed && parsed.v === CHECKED_PAYMENT_LINK_VERSION && parsed.signed) {
      return {
        ok: true,
        isLegacyUnchecked: !checksumPresent,
        checksumPresent,
        checksumMatch,
        expectedChecksum,
        providedChecksum,
        chainId: parsed.chainId,
        poolAddress: parsed.poolAddress,
        keystoreAddress: parsed.keystoreAddress,
        signed: parsed.signed,
      };
    }
    if (parsed && parsed.version === 1 && parsed.sdkRequest && parsed.signature) {
      const signed = parsed as SignedPaymentRequest;
      return {
        ok: true,
        isLegacyUnchecked: !checksumPresent,
        checksumPresent,
        checksumMatch,
        expectedChecksum,
        providedChecksum,
        chainId: signed.chainId,
        keystoreAddress: signed.keystoreAddress,
        signed,
      };
    }
    return {
      ok: false,
      error: 'Decoded payment link envelope is missing required fields (version, signed request, or signature).',
      isLegacyUnchecked: !checksumPresent,
      checksumPresent,
      checksumMatch,
      expectedChecksum,
      providedChecksum,
    };
  } catch (err) {
    return {
      ok: false,
      error: `Payment link JSON was truncated or damaged: ${err instanceof Error ? err.message : String(err)}`,
      isLegacyUnchecked: !checksumPresent,
      checksumPresent,
      checksumMatch: false,
      expectedChecksum,
      providedChecksum,
    };
  }
}

/**
 * Performs complete local precheck of a Checked Payment Link (checksum, chainId, poolAddress,
 * keystoreAddress, positive amount, expiration, EIP-712 cryptographic signature, and optional
 * local Keystore mirror verification) with ZERO targeted RPC calls.
 */
export async function precheckCheckedPaymentLink(args: {
  readonly input: string;
  readonly expectedChainId: number;
  readonly expectedPoolAddress?: Address;
  readonly expectedKeystoreAddress: Address;
  readonly mirror?: KeystoreMirrorReader;
  readonly nowMs?: number;
}): Promise<CheckedPaymentLinkReport> {
  const checks: PaymentLinkCheckItem[] = [];
  const parsed = parseCheckedPaymentLink(args.input);

  if (!parsed.ok || !parsed.signed) {
    const isChecksumDamage = parsed.checksumPresent && !parsed.checksumMatch;
    checks.push({
      id: 'format',
      label: 'Link Envelope & Payload Integrity',
      ok: false,
      detail: parsed.error ?? 'Damaged or unreadable payment link.',
    });
    if (parsed.checksumPresent) {
      checks.push({
        id: 'checksum',
        label: 'Link Integrity Checksum (chk)',
        ok: parsed.checksumMatch,
        detail: parsed.checksumMatch
          ? `Checksum ${parsed.providedChecksum} matches payload.`
          : `Checksum mismatch (provided ${parsed.providedChecksum}, expected ${parsed.expectedChecksum}) — link was truncated or altered in transit.`,
      });
    }
    return {
      valid: false,
      status: isChecksumDamage ? 'TAMPERED' : 'MALFORMED',
      badge: isChecksumDamage ? 'TAMPERED PAYMENT LINK' : 'DAMAGED PAYMENT LINK',
      summary: isChecksumDamage
        ? 'Link checksum failed — the payment link was damaged or modified in transit. Ask the recipient for a fresh link.'
        : `${parsed.error ?? 'Payment link is damaged or incomplete.'} Ask the recipient for a fresh link.`,
      targetedRpcCalls: 0,
      isLegacyUnchecked: parsed.isLegacyUnchecked,
      checksumVerified: false,
      checks,
    };
  }

  checks.push({
    id: 'format',
    label: 'Link Envelope & Payload Structure',
    ok: true,
    detail: parsed.isLegacyUnchecked
      ? 'Decoded legacy / JSON signed request (no URL chk suffix; full EIP-712 signature still enforced).'
      : `Decoded Checked Payment Link v${CHECKED_PAYMENT_LINK_VERSION} envelope locally.`,
  });

  if (parsed.checksumPresent) {
    checks.push({
      id: 'checksum',
      label: 'Link Integrity Checksum (chk)',
      ok: parsed.checksumMatch,
      detail: parsed.checksumMatch
        ? `Checksum ${parsed.providedChecksum} matches canonical payload (0 bytes corrupted).`
        : `Checksum mismatch (got ${parsed.providedChecksum}, expected ${parsed.expectedChecksum}) — link was altered or truncated!`,
    });
  } else {
    checks.push({
      id: 'checksum',
      label: 'Link Integrity Checksum (chk)',
      ok: true,
      detail: 'Legacy link without URL checksum — protected by EIP-712 signature check below.',
    });
  }

  const signed = parsed.signed;
  const envelopeChainId = parsed.chainId ?? signed.chainId;
  const chainMatch =
    envelopeChainId === args.expectedChainId && signed.chainId === args.expectedChainId;
  checks.push({
    id: 'chain',
    label: 'Chain ID Binding',
    ok: chainMatch,
    detail: chainMatch
      ? `Matches active chain ${args.expectedChainId}.`
      : `Link targets chain ${envelopeChainId} (signed ${signed.chainId}), but wallet is on chain ${args.expectedChainId}.`,
  });

  const poolMatch =
    !args.expectedPoolAddress ||
    !parsed.poolAddress ||
    parsed.poolAddress.toLowerCase() === args.expectedPoolAddress.toLowerCase();
  const keystoreMatch =
    signed.keystoreAddress.toLowerCase() === args.expectedKeystoreAddress.toLowerCase() &&
    (!parsed.keystoreAddress ||
      parsed.keystoreAddress.toLowerCase() === args.expectedKeystoreAddress.toLowerCase());
  const contractsMatch = poolMatch && keystoreMatch;
  checks.push({
    id: 'contracts',
    label: 'PoolVault & Keystore Contract Binding',
    ok: contractsMatch,
    detail: contractsMatch
      ? `Bound to PoolVault ${parsed.poolAddress ? `${parsed.poolAddress.slice(0, 10)}…` : '(legacy)'} and Keystore ${signed.keystoreAddress.slice(0, 10)}….`
      : !poolMatch
        ? `Pool contract mismatch: link specifies ${parsed.poolAddress}, expected ${args.expectedPoolAddress}.`
        : `Keystore contract mismatch: link specifies ${signed.keystoreAddress}, expected ${args.expectedKeystoreAddress}.`,
  });

  let message: ReturnType<typeof buildTypedMessage> | null = null;
  let amountOk = false;
  let notExpired = false;
  let amountExpiryDetail = '';
  const nowMs = args.nowMs ?? Date.now();
  try {
    message = buildTypedMessage({
      recipient: signed.recipient,
      sdkRequest: signed.sdkRequest,
      keystoreViewingKey: signed.keystoreViewingKey,
      expiresAtMs: signed.expiresAtMs ?? 0,
      memo: signed.memo ?? '',
    });
    amountOk = message.amount > 0n;
    notExpired = message.expiresAtMs === 0n || BigInt(nowMs) < message.expiresAtMs;
    if (!amountOk) {
      amountExpiryDetail = 'Requested payment amount must be greater than 0.';
    } else if (!notExpired) {
      amountExpiryDetail = `Payment link expired at ${new Date(Number(message.expiresAtMs)).toISOString()}.`;
    } else {
      amountExpiryDetail =
        message.expiresAtMs > 0n
          ? `Amount > 0 and valid until ${new Date(Number(message.expiresAtMs)).toISOString()}.`
          : 'Amount > 0 (no expiry set).';
    }
  } catch (err) {
    amountExpiryDetail = err instanceof Error ? err.message : String(err);
  }
  checks.push({
    id: 'amount-expiry',
    label: 'Amount & Expiry Validity',
    ok: amountOk && notExpired,
    detail: amountExpiryDetail,
  });

  let sigValid = false;
  let sigDetail = 'Skipped — typed payload malformed.';
  if (message) {
    try {
      sigValid = await verifyTypedData({
        address: signed.recipient,
        domain: buildDomain(signed.chainId, signed.keystoreAddress),
        types: PAYMENT_REQUEST_EIP712_TYPES,
        primaryType: 'PaymentRequest',
        message,
        signature: signed.signature,
      });
      sigDetail = sigValid
        ? `Valid EIP-712 signature recovered to ${signed.recipient} (0 targeted RPC).`
        : `EIP-712 signature verification FAILED for ${signed.recipient} — amount, memo, recipient, or note slots were tampered!`;
    } catch (err) {
      sigDetail = `Invalid EIP-712 signature bytes: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  checks.push({
    id: 'signature',
    label: 'EIP-712 Signature Integrity (0 RPC)',
    ok: sigValid,
    detail: sigDetail,
  });

  let keystoreOk = true;
  if (args.mirror && message) {
    const [nkHash, vkOnChain] = await Promise.all([
      args.mirror.nullifyingKeyHash(signed.recipient),
      args.mirror.viewingKey(signed.recipient),
    ]);
    if (nkHash === 0n || vkOnChain.toLowerCase() === ZERO_BYTES32) {
      keystoreOk = false;
      checks.push({
        id: 'keystore',
        label: 'Local Keystore Mirror Match (0 RPC)',
        ok: false,
        detail: `Recipient ${signed.recipient} has no active viewing key in the local Keystore Mirror.`,
      });
    } else if (vkOnChain.toLowerCase() !== message.keystoreViewingKey.toLowerCase()) {
      keystoreOk = false;
      checks.push({
        id: 'keystore',
        label: 'Local Keystore Mirror Match (0 RPC)',
        ok: false,
        detail: 'Signed viewing key disagrees with the recipient viewing key in the Local Keystore Mirror.',
      });
    } else {
      checks.push({
        id: 'keystore',
        label: 'Local Keystore Mirror Match (0 RPC)',
        ok: true,
        detail: 'Recipient auth policy & viewing key match the Local Keystore Mirror (0 targeted RPC).',
      });
    }
  }

  const allOk =
    parsed.checksumMatch && chainMatch && contractsMatch && amountOk && notExpired && sigValid && keystoreOk;

  let status: CheckedPaymentLinkStatus = 'VERIFIED';
  let badge: CheckedPaymentLinkReport['badge'] = 'VERIFIED PAYMENT LINK';
  let summary = `Verified locally (0 targeted RPC): ${signed.recipient} on Chain ${signed.chainId}${message?.memo ? ` · "${message.memo}"` : ''}.`;

  if (!allOk) {
    if (!parsed.checksumMatch || !sigValid || !keystoreOk) {
      status = 'TAMPERED';
      badge = 'TAMPERED PAYMENT LINK';
      summary = !parsed.checksumMatch
        ? 'Link integrity checksum failed — payload was truncated or altered in transit. Ask the recipient for a new link.'
        : !sigValid
          ? 'EIP-712 signature mismatch — amount, recipient, memo, or note slots were tampered. Refusing payment.'
          : 'Recipient Keystore viewing key mismatch against Local Keystore Mirror. Refusing payment.';
    } else if (!chainMatch) {
      status = 'WRONG_CHAIN';
      badge = 'WRONG NETWORK';
      summary = `Link targets Chain ${envelopeChainId}, but active wallet is on Chain ${args.expectedChainId}.`;
    } else if (!contractsMatch) {
      status = 'WRONG_POOL';
      badge = 'WRONG POOL CONTRACT';
      summary = 'Link pool or Keystore contract does not match the active deployment.';
    } else if (!notExpired) {
      status = 'EXPIRED';
      badge = 'EXPIRED PAYMENT LINK';
      summary = 'Payment link has expired — ask the recipient to issue a fresh Checked Payment Link.';
    } else {
      status = 'MALFORMED';
      badge = 'DAMAGED PAYMENT LINK';
      summary = amountExpiryDetail || 'Payment link failed local validation.';
    }
  }

  return {
    valid: allOk,
    status,
    badge,
    summary,
    targetedRpcCalls: 0,
    isLegacyUnchecked: parsed.isLegacyUnchecked,
    checksumVerified: parsed.checksumPresent && parsed.checksumMatch,
    checks,
    chainId: envelopeChainId,
    poolAddress: parsed.poolAddress,
    keystoreAddress: signed.keystoreAddress,
    recipient: signed.recipient,
    tokenId: message?.tokenId,
    amount: message?.amount,
    expiresAtMs: message ? Number(message.expiresAtMs) : undefined,
    memo: message?.memo,
    signed,
  };
}
