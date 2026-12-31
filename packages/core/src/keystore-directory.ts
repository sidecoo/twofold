// 0-RPC Local Keystore Registration Directory (aligned with Privacy Pools v1.10.0 / v1.10.1).
//
// Detects whether a recipient EVM address already has a registered Keystore viewing key
// strictly from locally mirrored / session-known Keystore state — issuing ZERO targeted
// `Keystore.nullifyingKeys(addr)` (0x696f0061) or `Keystore.viewingKeys(addr)` (0x03bb850a)
// RPC calls as the user types a recipient address.
import type { Address, Hex } from 'viem';

const ZERO_BYTES32 = ('0x' + '00'.repeat(32)) as Hex;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export type KeystoreEntrySource = 'mirror' | 'session' | 'known-deployment';

export interface LocalKeystoreEntry {
  readonly address: Address;
  readonly hasAuthPolicy: boolean;
  readonly hasViewingKey: boolean;
  readonly viewingKey: Hex;
  readonly source: KeystoreEntrySource;
}

export type KeystoreLookupStatus = 'invalid' | 'registered' | 'auth-only' | 'unregistered';

export interface KeystoreLookupResult {
  readonly status: KeystoreLookupStatus;
  readonly address: string;
  readonly hasAuthPolicy: boolean;
  readonly hasViewingKey: boolean;
  readonly viewingKey?: Hex;
  readonly source?: KeystoreEntrySource;
  readonly targetedRpcCalls: 0;
  readonly canDirectTransfer: boolean;
  readonly headline: string;
  readonly detail: string;
  readonly recommendedAction: 'direct-transfer' | 'cold-or-payment-link' | 'fix-address';
}

export interface MirrorKeystoreSnapshotLike {
  listMirroredKeystoreAccounts(): ReadonlyArray<{
    readonly address: Address;
    readonly hasAuthPolicy: boolean;
    readonly hasViewingKey: boolean;
    readonly viewingKey: Hex;
  }>;
}

export function isValidEvmAddress(raw: string): raw is Address {
  return EVM_ADDRESS_RE.test(raw.trim());
}

/**
 * Pure in-memory local Keystore registration index. Every `lookup()` is synchronous and
 * guaranteed to emit 0 network / RPC requests for the queried recipient address.
 */
export class LocalKeystoreDirectory {
  private readonly entries = new Map<string, LocalKeystoreEntry>();

  constructor(initial: readonly LocalKeystoreEntry[] = []) {
    for (const entry of initial) {
      this.upsert(entry);
    }
  }

  upsert(entry: LocalKeystoreEntry): void {
    if (!isValidEvmAddress(entry.address)) return;
    const key = entry.address.toLowerCase();
    const prev = this.entries.get(key);
    const hasAuthPolicy = Boolean(prev?.hasAuthPolicy || entry.hasAuthPolicy);
    const vkLower = (entry.viewingKey ?? ZERO_BYTES32).toLowerCase() as Hex;
    const hasNewVk = entry.hasViewingKey && vkLower !== ZERO_BYTES32;
    const hasViewingKey = hasNewVk || Boolean(prev?.hasViewingKey);
    const viewingKey = hasNewVk ? vkLower : (prev?.viewingKey ?? ZERO_BYTES32);
    const source: KeystoreEntrySource =
      entry.source === 'mirror'
        ? 'mirror'
        : prev?.source === 'mirror'
          ? 'mirror'
          : entry.source;
    this.entries.set(key, {
      address: entry.address,
      hasAuthPolicy,
      hasViewingKey,
      viewingKey,
      source,
    });
  }

  markRegistered(
    address: Address,
    opts: {
      hasAuthPolicy?: boolean;
      hasViewingKey?: boolean;
      viewingKey?: Hex;
      source?: KeystoreEntrySource;
    } = {},
  ): void {
    this.upsert({
      address,
      hasAuthPolicy: opts.hasAuthPolicy ?? true,
      hasViewingKey: opts.hasViewingKey ?? true,
      viewingKey: opts.viewingKey ?? (('0x' + '01'.repeat(32)) as Hex),
      source: opts.source ?? 'session',
    });
  }

  /** Merges all registered accounts discovered by a synced `@twofold/chain-mirror` Mirror (0 RPC). */
  syncFromMirror(mirror: MirrorKeystoreSnapshotLike): number {
    const list = mirror.listMirroredKeystoreAccounts();
    for (const item of list) {
      this.upsert({
        address: item.address,
        hasAuthPolicy: item.hasAuthPolicy,
        hasViewingKey: item.hasViewingKey,
        viewingKey: item.viewingKey,
        source: 'mirror',
      });
    }
    return list.length;
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * Synchronous 0-RPC lookup for any recipient address typed into Flow 2.
   * Mirrors Privacy Pools v1.10.0 instant unregistered-recipient detection while strictly
   * avoiding any targeted RPC query for the typed address.
   */
  lookup(rawAddress: string): KeystoreLookupResult {
    const trimmed = rawAddress.trim();
    if (!isValidEvmAddress(trimmed)) {
      return {
        status: 'invalid',
        address: trimmed,
        hasAuthPolicy: false,
        hasViewingKey: false,
        targetedRpcCalls: 0,
        canDirectTransfer: false,
        headline: 'Enter a valid 20-byte EVM address (0x + 40 hex chars)',
        detail: 'Local Keystore Mirror check runs on-device as soon as a valid address is entered (0 targeted RPC calls).',
        recommendedAction: 'fix-address',
      };
    }

    const entry = this.entries.get(trimmed.toLowerCase());
    if (entry?.hasViewingKey) {
      return {
        status: 'registered',
        address: trimmed,
        hasAuthPolicy: entry.hasAuthPolicy,
        hasViewingKey: true,
        viewingKey: entry.viewingKey,
        source: entry.source,
        targetedRpcCalls: 0,
        canDirectTransfer: true,
        headline: 'Registered in Local Keystore Mirror (0 RPC) — ready for direct in-pool transfer',
        detail: `Viewing key found locally (${entry.source === 'mirror' ? 'synced Chain Mirror' : entry.source === 'session' ? 'active session' : 'verified deployment index'}). Direct shielded transfer will succeed without querying the RPC for this address.`,
        recommendedAction: 'direct-transfer',
      };
    }

    if (entry?.hasAuthPolicy) {
      return {
        status: 'auth-only',
        address: trimmed,
        hasAuthPolicy: true,
        hasViewingKey: false,
        source: entry.source,
        targetedRpcCalls: 0,
        canDirectTransfer: false,
        headline: 'Auth policy found, no viewing key in Local Keystore Mirror (0 RPC)',
        detail:
          'Direct in-pool transfer requires a Keystore viewing key. Ask the recipient to set a viewing key, generate a Checked Payment Link, or receive via gasless Cold Register-and-Withdraw.',
        recommendedAction: 'cold-or-payment-link',
      };
    }

    return {
      status: 'unregistered',
      address: trimmed,
      hasAuthPolicy: false,
      hasViewingKey: false,
      targetedRpcCalls: 0,
      canDirectTransfer: false,
      headline: 'Unregistered in Local Keystore Mirror (0 targeted RPC) — use Cold Claim or Checked Payment Link',
      detail:
        'This address has no viewing key in your synced Local Keystore Mirror. Direct in-pool transfer would fail with RecipientViewingKeyUnregistered. Ask the recipient to generate a Checked Payment Link (EIP-712) or route a gasless Cold Register-and-Withdraw instead.',
      recommendedAction: 'cold-or-payment-link',
    };
  }
}
