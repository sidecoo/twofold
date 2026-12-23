// 0xbow PR #10 (audit finding L-A / deviation INTL-06(a)):
// Full ERC-5564 announcement binding inside `TransactParams.data` via the proof context.
//
// No ZK circuit, verifier, or PoolVault change is required because `TransactParams.data`
// is already committed inside the Groth16 proof context (`keccak256(abi.encode(transactParams, noteData))`).
// - Plain payout data: `abi.encode(PayoutRouting)` (128 bytes — 4 static words)
// - Bound payout data: `abi.encode(PayoutRouting, keccak256(abi.encode(Announcement)))` (160 bytes)
// - `relayAndAnnounce` verifies `announcementHash == keccak256(abi.encode(announcement))`
//   and reverts with `PrivacyPoolRelay_AnnouncementNotBound()` on any field mutation.
// - `relay`, `registerAndRelay`, and `relayBatch` reject data longer than 128 bytes with
//   `PrivacyPoolRelay_AnnouncementRequired()`, preventing an attacker from skipping the announcement.
import type { Address, Hex } from 'viem';
import { decodeAbiParameters, encodeAbiParameters, keccak256, toFunctionSelector } from 'viem';

export const PAYOUT_ROUTING_LENGTH = 128;
export const BOUND_PAYOUT_ROUTING_LENGTH = 160;

export const PR10_ERROR_SIGNATURES = {
  recipientMismatch: 'PrivacyPoolRelay_AnnouncementRecipientMismatch()',
  announcementNotBound: 'PrivacyPoolRelay_AnnouncementNotBound()',
  announcementRequired: 'PrivacyPoolRelay_AnnouncementRequired()',
  proofContextMismatch: 'PoolVault_ProofContextMismatch()',
} as const;

export const PR10_ERROR_SELECTORS = {
  recipientMismatch: toFunctionSelector(PR10_ERROR_SIGNATURES.recipientMismatch),
  announcementNotBound: toFunctionSelector(PR10_ERROR_SIGNATURES.announcementNotBound),
  announcementRequired: toFunctionSelector(PR10_ERROR_SIGNATURES.announcementRequired),
  proofContextMismatch: toFunctionSelector(PR10_ERROR_SIGNATURES.proofContextMismatch),
} as const;

export interface PayoutRouting {
  readonly recipient: Address;
  readonly feeRecipient: Address;
  readonly feeAmount: bigint;
  readonly nativeGas: bigint;
}

export interface BoundAnnouncement {
  readonly schemeId: bigint;
  readonly stealthAddress: Address;
  readonly ephemeralPubKey: Hex;
  readonly metadata: Hex;
}

export type RelayEntryFunction = 'relay' | 'registerAndRelay' | 'relayBatch' | 'relayAndAnnounce';

const PAYOUT_ROUTING_TUPLE = {
  type: 'tuple',
  components: [
    { name: 'recipient', type: 'address' },
    { name: 'feeRecipient', type: 'address' },
    { name: 'feeAmount', type: 'uint256' },
    { name: 'nativeGas', type: 'uint256' },
  ],
} as const;

const ANNOUNCEMENT_TUPLE = {
  type: 'tuple',
  components: [
    { name: 'schemeId', type: 'uint256' },
    { name: 'stealthAddress', type: 'address' },
    { name: 'ephemeralPubKey', type: 'bytes' },
    { name: 'metadata', type: 'bytes' },
  ],
} as const;

/** Byte length of a `0x`-prefixed hex string. */
export function hexByteLength(hex: Hex): number {
  if (!hex.startsWith('0x') || hex.length % 2 !== 0) {
    throw new Error(`Invalid hex string: ${hex}`);
  }
  return (hex.length - 2) / 2;
}

/**
 * Computes `keccak256(abi.encode(Announcement))` matching Solidity's
 * `keccak256(abi.encode(_announcement))` in 0xbow PR #10 byte-for-byte.
 */
export function computeAnnouncementHash(announcement: BoundAnnouncement): Hex {
  const encoded = encodeAbiParameters([ANNOUNCEMENT_TUPLE], [
    {
      schemeId: announcement.schemeId,
      stealthAddress: announcement.stealthAddress,
      ephemeralPubKey: announcement.ephemeralPubKey,
      metadata: announcement.metadata,
    },
  ]);
  return keccak256(encoded);
}

/** Encodes the 128-byte plain `abi.encode(PayoutRouting)` form. */
export function encodePlainPayoutData(payout: PayoutRouting): Hex {
  return encodeAbiParameters([PAYOUT_ROUTING_TUPLE], [
    {
      recipient: payout.recipient,
      feeRecipient: payout.feeRecipient,
      feeAmount: payout.feeAmount,
      nativeGas: payout.nativeGas,
    },
  ]);
}

/**
 * Encodes the 160-byte PR #10 bound form:
 * `abi.encode(PayoutRouting, keccak256(abi.encode(Announcement)))`.
 */
export function encodeBoundPayoutData(
  payout: PayoutRouting,
  announcement: BoundAnnouncement,
): { readonly data: Hex; readonly announcementHash: Hex } {
  const announcementHash = computeAnnouncementHash(announcement);
  const data = encodeAbiParameters([PAYOUT_ROUTING_TUPLE, { type: 'bytes32' }], [
    {
      recipient: payout.recipient,
      feeRecipient: payout.feeRecipient,
      feeAmount: payout.feeAmount,
      nativeGas: payout.nativeGas,
    },
    announcementHash,
  ]);
  return { data, announcementHash };
}

export interface DecodedPayoutData {
  readonly mode: 'plain' | 'bound';
  readonly byteLength: number;
  readonly payout: PayoutRouting;
  readonly announcementHash?: Hex;
}

/** Decodes either the 128-byte plain or 160-byte PR #10 bound `TransactParams.data`. */
export function decodePayoutData(data: Hex): DecodedPayoutData {
  const len = hexByteLength(data);
  if (len === PAYOUT_ROUTING_LENGTH) {
    const [raw] = decodeAbiParameters([PAYOUT_ROUTING_TUPLE], data);
    return {
      mode: 'plain',
      byteLength: len,
      payout: {
        recipient: raw.recipient,
        feeRecipient: raw.feeRecipient,
        feeAmount: raw.feeAmount,
        nativeGas: raw.nativeGas,
      },
    };
  }
  if (len === BOUND_PAYOUT_ROUTING_LENGTH) {
    const [raw, announcementHash] = decodeAbiParameters([PAYOUT_ROUTING_TUPLE, { type: 'bytes32' }], data);
    return {
      mode: 'bound',
      byteLength: len,
      payout: {
        recipient: raw.recipient,
        feeRecipient: raw.feeRecipient,
        feeAmount: raw.feeAmount,
        nativeGas: raw.nativeGas,
      },
      announcementHash,
    };
  }
  throw new Error(
    `${PR10_ERROR_SIGNATURES.announcementRequired}: invalid payout data length ${len} (expected ${PAYOUT_ROUTING_LENGTH} or ${BOUND_PAYOUT_ROUTING_LENGTH})`,
  );
}

export interface RelayCheckOutcome {
  readonly accepted: boolean;
  readonly errorName?: keyof typeof PR10_ERROR_SIGNATURES;
  readonly errorSignature?: string;
  readonly errorSelector?: Hex;
  readonly detail: string;
}

/**
 * Deterministic mirror of the patched PR #10 `PrivacyPoolRelay` on-chain guards.
 * Checks `proofData` (what the Groth16 proof context committed to) against `submittedData`,
 * the entry function, and the submitted ERC-5564 announcement.
 */
export function checkPr10RelayCall(args: {
  readonly fn: RelayEntryFunction;
  readonly proofData: Hex;
  readonly submittedData?: Hex;
  readonly announcement?: BoundAnnouncement;
}): RelayCheckOutcome {
  const submittedData = args.submittedData ?? args.proofData;
  const submittedLen = hexByteLength(submittedData);

  // 1. Contract entry guards run before `PoolVault.transact()` proof verification.
  if (args.fn !== 'relayAndAnnounce') {
    if (submittedLen > PAYOUT_ROUTING_LENGTH) {
      return {
        accepted: false,
        errorName: 'announcementRequired',
        errorSignature: PR10_ERROR_SIGNATURES.announcementRequired,
        errorSelector: PR10_ERROR_SELECTORS.announcementRequired,
        detail: `${args.fn}() rejects ${submittedLen}-byte bound payout data; a proof committing to an announcement cannot skip ERC-5564 publication.`,
      };
    }
  } else {
    if (!args.announcement) {
      return {
        accepted: false,
        errorName: 'announcementRequired',
        errorSignature: PR10_ERROR_SIGNATURES.announcementRequired,
        errorSelector: PR10_ERROR_SELECTORS.announcementRequired,
        detail: 'relayAndAnnounce() requires an ERC-5564 announcement struct.',
      };
    }
    if (submittedLen < PAYOUT_ROUTING_LENGTH) {
      return {
        accepted: false,
        errorName: 'announcementRequired',
        errorSignature: PR10_ERROR_SIGNATURES.announcementRequired,
        errorSelector: PR10_ERROR_SELECTORS.announcementRequired,
        detail: `Payout data length ${submittedLen} is shorter than 128-byte PayoutRouting.`,
      };
    }
    const [payout] = decodeAbiParameters([PAYOUT_ROUTING_TUPLE], `0x${submittedData.slice(2, 2 + PAYOUT_ROUTING_LENGTH * 2)}` as Hex);
    if (args.announcement.stealthAddress.toLowerCase() !== payout.recipient.toLowerCase()) {
      return {
        accepted: false,
        errorName: 'recipientMismatch',
        errorSignature: PR10_ERROR_SIGNATURES.recipientMismatch,
        errorSelector: PR10_ERROR_SELECTORS.recipientMismatch,
        detail: `Announcement stealthAddress ${args.announcement.stealthAddress} != PayoutRouting.recipient ${payout.recipient}.`,
      };
    }
    if (submittedLen !== PAYOUT_ROUTING_LENGTH) {
      if (submittedLen !== BOUND_PAYOUT_ROUTING_LENGTH) {
        return {
          accepted: false,
          errorName: 'announcementRequired',
          errorSignature: PR10_ERROR_SIGNATURES.announcementRequired,
          errorSelector: PR10_ERROR_SELECTORS.announcementRequired,
          detail: `Unsupported payout data length ${submittedLen} (expected 128 plain or 160 bound).`,
        };
      }
      const [, committedHash] = decodeAbiParameters([PAYOUT_ROUTING_TUPLE, { type: 'bytes32' }], submittedData);
      const actualHash = computeAnnouncementHash(args.announcement);
      if (committedHash.toLowerCase() !== actualHash.toLowerCase()) {
        return {
          accepted: false,
          errorName: 'announcementNotBound',
          errorSignature: PR10_ERROR_SIGNATURES.announcementNotBound,
          errorSelector: PR10_ERROR_SELECTORS.announcementNotBound,
          detail: `Committed announcement hash ${committedHash.slice(0, 14)}… != keccak256(abi.encode(submitted)) ${actualHash.slice(0, 14)}….`,
        };
      }
    }
  }

  // 2. PoolVault.transact() enforces Groth16 proof context covers `transactParams.data`.
  if (submittedData.toLowerCase() !== args.proofData.toLowerCase()) {
    return {
      accepted: false,
      errorName: 'proofContextMismatch',
      errorSignature: PR10_ERROR_SIGNATURES.proofContextMismatch,
      errorSelector: PR10_ERROR_SELECTORS.proofContextMismatch,
      detail: 'Attacker stripped or replaced the 32-byte commitment inside TransactParams.data, invalidating the Groth16 proof context.',
    };
  }

  return {
    accepted: true,
    detail:
      submittedLen === BOUND_PAYOUT_ROUTING_LENGTH
        ? 'Bound 160-byte announcement hash verified against proof context; funds transferred and authentic ERC-5564 Announcement emitted.'
        : 'Plain 128-byte payout accepted (legacy backward-compatible mode).',
  };
}

export type IntL06aAttackId =
  | 'honest'
  | 'swap-ephemeral-key'
  | 'swap-metadata'
  | 'swap-scheme'
  | 'skip-announcement'
  | 'strip-commitment';

export interface IntL06aSimulationResult {
  readonly attack: IntL06aAttackId;
  readonly title: string;
  readonly description: string;
  readonly committedHash: Hex;
  readonly submittedHash: Hex | null;
  readonly boundDataBytes: number;
  readonly upstreamOutcome: {
    readonly accepted: boolean;
    readonly receiverCanScan: boolean;
    readonly fundsLocked: boolean;
    readonly summary: string;
  };
  readonly twofoldPr10Outcome: RelayCheckOutcome & {
    readonly receiverCanScan: boolean;
    readonly fundsLocked: boolean;
    readonly nullifierSpent: boolean;
  };
}

/** Valid compressed secp256k1 generator point G used as a well-formed wrong ephemeral key. */
export const WRONG_EPHEMERAL_PUBKEY: Hex =
  '0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

const DEFAULT_LAB_PAYOUT: PayoutRouting = {
  recipient: '0xF236126F35184De906A7Cdeb00432a682F8352F4',
  feeRecipient: '0x9e2f1B234953F46c6091636290E9035618EA3C07',
  feeAmount: 80_800_000_000_000n,
  nativeGas: 0n,
};

const DEFAULT_LAB_ANNOUNCEMENT: BoundAnnouncement = {
  schemeId: 1n,
  stealthAddress: '0xF236126F35184De906A7Cdeb00432a682F8352F4',
  ephemeralPubKey: '0x0379cc9a6af9d816bc02cdad69aea1eb9f55b43e5fa0331e86f99c3698442d555d',
  metadata: '0xc1',
};

/**
 * Interactive side-by-side simulation of 0xbow audit finding L-A / INTL-06(a)
 * comparing Upstream PrivacyPoolRelay (address-only check) vs Twofold PR #10 bound relay.
 */
export function simulateIntL06aAttack(
  attack: IntL06aAttackId,
  custom?: { readonly payout?: PayoutRouting; readonly announcement?: BoundAnnouncement },
): IntL06aSimulationResult {
  const announcement = custom?.announcement ?? DEFAULT_LAB_ANNOUNCEMENT;
  const payout: PayoutRouting = custom?.payout ?? {
    ...DEFAULT_LAB_PAYOUT,
    recipient: announcement.stealthAddress,
  };
  const { data: boundData, announcementHash: committedHash } = encodeBoundPayoutData(payout, announcement);
  const plainData = encodePlainPayoutData(payout);

  let fn: RelayEntryFunction = 'relayAndAnnounce';
  let submittedData: Hex = boundData;
  let submittedAnnouncement: BoundAnnouncement | undefined = announcement;
  let title = 'Honest Bound Stealth Relay';
  let description = 'Relayer submits the exact ERC-5564 announcement committed inside the 160-byte proof context.';

  switch (attack) {
    case 'swap-ephemeral-key':
      title = 'Attack 1: Swap ephemeralPubKey (INTL-06(a) / L-A)';
      description = 'Malicious relayer or mempool front-runner replaces ephemeralPubKey with another valid secp256k1 point while keeping stealthAddress identical.';
      submittedAnnouncement = { ...announcement, ephemeralPubKey: WRONG_EPHEMERAL_PUBKEY };
      break;
    case 'swap-metadata':
      title = 'Attack 2: Corrupt metadata / ERC-5564 View Tag';
      description = 'Relayer flips the 1-byte view tag in metadata so recipient light scanners fast-skip the announcement forever.';
      submittedAnnouncement = { ...announcement, metadata: announcement.metadata === '0x00' ? '0xff' : '0x00' };
      break;
    case 'swap-scheme':
      title = 'Attack 3: Alter ERC-5564 schemeId (1 -> 2)';
      description = 'Relayer mutates schemeId so secp256k1 scheme-1 scanners ignore the event completely.';
      submittedAnnouncement = { ...announcement, schemeId: announcement.schemeId === 1n ? 2n : 1n };
      break;
    case 'skip-announcement':
      title = 'Attack 4: Skip Announcement via plain relay()';
      description = 'Attacker submits the stealth withdrawal proof through plain relay() (or relayBatch()), paying the stealth address with zero Announcement emitted.';
      fn = 'relay';
      submittedAnnouncement = undefined;
      break;
    case 'strip-commitment':
      title = 'Attack 5: Strip 32-Byte Commitment from TransactParams.data';
      description = 'Attacker truncates 160-byte data back to 128-byte plain PayoutRouting before calling relayAndAnnounce with a swapped ephemeral key.';
      submittedData = plainData;
      submittedAnnouncement = { ...announcement, ephemeralPubKey: WRONG_EPHEMERAL_PUBKEY };
      break;
    case 'honest':
    default:
      break;
  }

  const submittedHash = submittedAnnouncement ? computeAnnouncementHash(submittedAnnouncement) : null;
  const pr10 = checkPr10RelayCall({
    fn,
    proofData: boundData,
    submittedData,
    announcement: submittedAnnouncement,
  });

  // Upstream PrivacyPoolRelay (pre-PR #10) only checks `stealthAddress == payout.recipient` and ignores bytes[128..160].
  const upstreamStrippedFailsContext = attack === 'strip-commitment';
  const upstreamAccepted = !upstreamStrippedFailsContext;
  const upstreamReceiverCanScan = attack === 'honest';
  const upstreamFundsLocked = upstreamAccepted && !upstreamReceiverCanScan;

  const upstreamSummary =
    attack === 'honest'
      ? 'ACCEPTED — Stealth address funded and honest announcement emitted.'
      : upstreamStrippedFailsContext
        ? 'REVERTED (PoolVault_ProofContextMismatch) — Truncating data breaks proof context, but attacker never needs to strip on upstream because upstream ignores bytes[128..160] anyway.'
        : attack === 'skip-announcement'
          ? 'ACCEPTED (FUNDS UNDISCOVERABLE TO RECEIVER) — Upstream relay() ignores trailing bytes, pays stealth address, spends nullifier, and emits 0 ERC-5564 Announcements (funds become unrecoverable if sender discards the ephemeral key).'
          : 'ACCEPTED (FUNDS UNDISCOVERABLE / LOCKED IF SENDER DISCARDS KEY) — Upstream only checks stealthAddress == recipient. Nullifier is spent, funds land at stealth address, wrong announcement is emitted, and honest relayer tx reverts.';

  return {
    attack,
    title,
    description,
    committedHash,
    submittedHash,
    boundDataBytes: BOUND_PAYOUT_ROUTING_LENGTH,
    upstreamOutcome: {
      accepted: upstreamAccepted,
      receiverCanScan: upstreamReceiverCanScan,
      fundsLocked: upstreamFundsLocked,
      summary: upstreamSummary,
    },
    twofoldPr10Outcome: {
      ...pr10,
      receiverCanScan: pr10.accepted && attack === 'honest',
      fundsLocked: false,
      nullifierSpent: pr10.accepted,
    },
  };
}
