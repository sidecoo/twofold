import type {
  Address,
  Hash,
  Hex,
  IRelayerInteractor,
  IRPCInteractor,
  RelayerInfo,
  StealthAnnouncementFields,
  WithdrawalRelayParams,
} from '@0xbow/privacy-pools-v2-sdk';
import {
  CANONICAL_ANNOUNCER_ADDRESS,
  deriveStealthAddress,
  deriveStealthPrivateKey,
  generateEphemeralKeyPair,
  resolveRecipient,
  scanAnnouncement,
  toStealthAnnouncementFields,
  type Announcement,
  type RecipientIdentifier,
  type ScanCredentials,
  type StealthDerivation,
} from '@0xbow/privacy-pools-v2-sdk/stealth';
import { parseAbiItem } from 'viem';

export const ERC5564_ANNOUNCEMENT_EVENT = parseAbiItem(
  'event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)',
);

export interface StealthTarget {
  readonly derivation: StealthDerivation;
  readonly stealthAddress: Address;
  readonly announcementFields: StealthAnnouncementFields<Address>;
}

/**
 * Generates a fresh CSPRNG ephemeral keypair and derives a one-time stealth address
 * and ERC-5564 announcement fields for `recipient`.
 */
export function deriveStealthPaymentTarget(recipient: RecipientIdentifier): StealthTarget {
  const meta = resolveRecipient(recipient);
  const ephemeral = generateEphemeralKeyPair(meta.scheme);
  const derivation = deriveStealthAddress(meta, ephemeral, meta.scheme);
  const announcementFields = toStealthAnnouncementFields(derivation) as StealthAnnouncementFields<Address>;
  return {
    derivation,
    stealthAddress: derivation.stealthAddress as Address,
    announcementFields,
  };
}

export interface StealthRelayerHandle {
  readonly interactor: IRelayerInteractor<Address>;
  withPendingAnnouncement<T>(announcement: StealthAnnouncementFields<Address>, work: () => Promise<T>): Promise<T>;
}

/**
 * Thin Proxy wrapper around SDK's IRelayerInteractor that promotes `relayWithdrawal` to
 * `relayWithAnnounce` during an atomic stealth payment call. Every guard, proof,
 * fee-commitment check, receipt wait and note-state persistence inside SDK's
 * `PoolSessionWithdraw.relayWithdraw` stays intact.
 */
export function createStealthRelayerInteractor(inner: IRelayerInteractor<Address>): StealthRelayerHandle {
  let pendingAnnouncement: StealthAnnouncementFields<Address> | undefined;

  const interactor = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'relayWithdrawal') {
        return (relayer: RelayerInfo<Address>, params: WithdrawalRelayParams<Address>): Promise<Hex> => {
          if (pendingAnnouncement) {
            return target.relayWithAnnounce(relayer, {
              ...params,
              announcement: pendingAnnouncement,
            });
          }
          return target.relayWithdrawal(relayer, params);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  return {
    interactor,
    async withPendingAnnouncement<T>(
      announcement: StealthAnnouncementFields<Address>,
      work: () => Promise<T>,
    ): Promise<T> {
      if (pendingAnnouncement) {
        throw new Error('another stealth relay-and-announce operation is already in flight');
      }
      pendingAnnouncement = announcement;
      try {
        return await work();
      } finally {
        pendingAnnouncement = undefined;
      }
    },
  };
}

export interface DiscoveredStealthPayment {
  readonly txHash: Hash;
  readonly blockNumber: bigint;
  readonly schemeId: number;
  readonly stealthAddress: Address;
  readonly caller: Address;
  readonly ephemeralPubKey: Hex;
  readonly metadata: Hex;
  readonly stealthPrivateKey?: Hex;
}

/**
 * Scans the canonical ERC-5564 Announcer through the chain mirror's epoch-aligned
 * passthrough `getLogs` (zero user-specific upstream filters) and matches announcements
 * locally using the recipient's scan credentials.
 */
export async function scanStealthAnnouncements(args: {
  rpcInteractor: IRPCInteractor;
  credentials: ScanCredentials;
  fromBlock: bigint;
  toBlock?: bigint;
  announcerAddress?: Address;
  derivePrivateKey?: { spendingPrivateKey: Hex; viewingPrivateKey?: Hex };
}): Promise<DiscoveredStealthPayment[]> {
  const announcer = args.announcerAddress ?? (CANONICAL_ANNOUNCER_ADDRESS as Address);
  const logs = await args.rpcInteractor.getLogsPaginated({
    address: announcer,
    events: [ERC5564_ANNOUNCEMENT_EVENT] as never,
    fromBlock: args.fromBlock,
    ...(args.toBlock === undefined ? {} : { toBlock: args.toBlock }),
  });

  const matches: DiscoveredStealthPayment[] = [];
  for (const log of logs) {
    const a = log.args as {
      schemeId?: bigint;
      stealthAddress?: Address;
      caller?: Address;
      ephemeralPubKey?: Hex;
      metadata?: Hex;
    };
    if (a.schemeId === undefined || !a.stealthAddress || !a.ephemeralPubKey || !a.metadata) continue;
    const schemeId = Number(a.schemeId);
    if (schemeId !== args.credentials.scheme) continue;
    // View tag is the first byte of metadata (0xXX...).
    if (a.metadata.length < 4) continue;
    const viewTag = Number.parseInt(a.metadata.slice(2, 4), 16);
    const announcement = {
      schemeId,
      stealthAddress: a.stealthAddress.toLowerCase(),
      ephemeralPubKey: a.ephemeralPubKey.toLowerCase(),
      viewTag,
    } as unknown as Announcement;

    const matched = scanAnnouncement(announcement, args.credentials);
    if (!matched) continue;

    let stealthPrivateKey: Hex | undefined;
    if (args.derivePrivateKey) {
      const creds =
        schemeId === 1
          ? {
              scheme: 1 as const,
              spendingPrivateKey: args.derivePrivateKey.spendingPrivateKey as never,
              viewingPrivateKey: (args.derivePrivateKey.viewingPrivateKey ?? args.derivePrivateKey.spendingPrivateKey) as never,
            }
          : {
              scheme: schemeId as never,
              spendingPrivateKey: args.derivePrivateKey.spendingPrivateKey as never,
            };
      stealthPrivateKey = deriveStealthPrivateKey(announcement, creds as never) as unknown as Hex;
    }

    matches.push({
      txHash: log.transactionHash as Hash,
      blockNumber: BigInt(log.blockNumber),
      schemeId,
      stealthAddress: a.stealthAddress,
      caller: (a.caller ?? '0x0000000000000000000000000000000000000000') as Address,
      ephemeralPubKey: a.ephemeralPubKey,
      metadata: a.metadata,
      ...(stealthPrivateKey ? { stealthPrivateKey } : {}),
    });
  }
  return matches;
}
