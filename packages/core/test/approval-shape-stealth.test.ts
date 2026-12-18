import { describe, expect, it } from 'vitest';
import {
  MerkleService,
  NATIVE_ASSET_ADDRESS,
  NoteStatus,
  PoseidonHashService,
  bigintToHex,
  type Address,
  type Hex,
  type IRelayerInteractor,
  type IRPCInteractor,
  type Note,
  type RelayerInfo,
  type StealthAnnouncementFields,
  type WithdrawalRelayParams,
} from '@0xbow/privacy-pools-v2-sdk';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from 'viem';
import { checkLocalApprovalStatus, computeApprovalLeaf } from '../src/approval.ts';
import { ApprovalVerificationError, InsufficientBalanceError } from '../src/errors.ts';
import { ShapeTracker, selectNotesForSpend } from '../src/shape.ts';
import { createStealthRelayerInteractor, deriveStealthPaymentTarget } from '../src/stealth.ts';

const ASP_REGISTRY = '0x7cfc35B82FEe38726a1469FAd8766576F4Ce8AB2' as Address;

describe('local approval status (never calls /labels/:n/status)', () => {
  it('checks membership locally against a root-verified leaf set and rejects tampered roots', async () => {
    const hash = await PoseidonHashService.create();
    const label1 = '0x1234' as Hex;
    const label2 = '0x5678' as Hex;
    const unapprovedLabel = '0x9999' as Hex;
    const leaf1 = await computeApprovalLeaf(label1);
    const leaf2 = await computeApprovalLeaf(label2);
    const leaves = [bigintToHex(leaf1), bigintToHex(leaf2)];
    const merkle = new MerkleService({ hashService: hash });
    const rootHex = (await merkle.generateMerkleProof(leaves, leaves[0]!)).root;
    const onchainRoot = BigInt(rootHex);

    const asp = {
      async getRoot() {
        return rootHex;
      },
      async getLeaves() {
        return leaves;
      },
    };
    const rpc = {
      async readContract() {
        return onchainRoot;
      },
    } as unknown as IRPCInteractor;

    const r1 = await checkLocalApprovalStatus({ label: label1, asp, rpc, aspRegistryAddress: ASP_REGISTRY });
    expect(r1.approved).toBe(true);
    expect(r1.setSize).toBe(2);
    expect(r1.rootVerified).toBe(true);

    const r3 = await checkLocalApprovalStatus({ label: unapprovedLabel, asp, rpc, aspRegistryAddress: ASP_REGISTRY });
    expect(r3.approved).toBe(false);

    // Tampered leaf set must be rejected (computed root != on-chain root)
    const tamperedAsp = {
      async getRoot() {
        return rootHex;
      },
      async getLeaves() {
        return [bigintToHex(leaf1)]; // missing leaf2!
      },
    };
    await expect(
      checkLocalApprovalStatus({ label: label1, asp: tamperedAsp, rpc, aspRegistryAddress: ASP_REGISTRY }),
    ).rejects.toBeInstanceOf(ApprovalVerificationError);
  });
});

describe('G8 shape policy and spend histogram', () => {
  const note = (commitment: string, label: string, value: bigint, status = NoteStatus.ACTIVE): Note =>
    ({
      commitment,
      label,
      value: bigintToHex(value),
      tokenId: NATIVE_ASSET_ADDRESS,
      status,
    }) as unknown as Note;

  it('prefers single note, then same-label combination, before cross-label merge', () => {
    const notes = [
      note('0x1', '0xA', 20n),
      note('0x2', '0xA', 30n),
      note('0x3', '0xB', 40n),
      note('0x4', '0xC', 100n, NoteStatus.PENDING), // ignored: not ACTIVE
    ];

    // 1. Single covering note (smallest >= 25 is 30)
    expect(selectNotesForSpend(notes, NATIVE_ASSET_ADDRESS as Address, 25n).map((n) => n.commitment)).toEqual(['0x2']);

    // 2. Single-label pair (label 0xA has 20 + 30 = 50 >= 45; avoids merging 0xB + 0xA)
    const sameLabel = selectNotesForSpend(notes, NATIVE_ASSET_ADDRESS as Address, 45n);
    expect(new Set(sameLabel.map((n) => n.label)).size).toBe(1);
    expect(sameLabel.map((n) => n.commitment).sort()).toEqual(['0x1', '0x2']);

    // 3. Cross-label fallback when no single label suffices
    const cross = selectNotesForSpend(notes, NATIVE_ASSET_ADDRESS as Address, 65n);
    expect(cross.reduce((a, n) => a + BigInt(n.value), 0n)).toBeGreaterThanOrEqual(65n);

    // 4. Insufficient active balance
    expect(() => selectNotesForSpend(notes, NATIVE_ASSET_ADDRESS as Address, 100n)).toThrow(InsufficientBalanceError);
  });

  it('tracks shape histogram and single-label share', () => {
    const tracker = new ShapeTracker();
    tracker.record({ kind: 'transfer', inputs: 1, outputs: 2, distinctLabels: 1 });
    tracker.record({ kind: 'withdraw', inputs: 1, outputs: 1, distinctLabels: 1 });
    tracker.record({ kind: 'stealth', inputs: 1, outputs: 1, distinctLabels: 1 });
    tracker.record({ kind: 'withdraw', inputs: 2, outputs: 1, distinctLabels: 2 });

    const h = tracker.histogram();
    expect(h.totalSpends).toBe(4);
    expect(h.byShape).toEqual({ '1x2': 1, '1x1': 2, '2x1': 1 });
    expect(h.byKind).toEqual({ transfer: 1, withdraw: 2, stealth: 1 });
    expect(h.singleLabelSpends).toBe(3);
    expect(h.singleLabelShare).toBe(0.75);
  });
});

describe('stealth derivation and relay-and-announce promotion', () => {
  it('derives fresh canonical ERC-5564 stealth addresses and routes relayWithdrawal to relayWithAnnounce', async () => {
    const spendPriv = secp256k1.utils.randomSecretKey();
    const viewPriv = secp256k1.utils.randomSecretKey();
    const spendingPubKey = bytesToHex(secp256k1.getPublicKey(spendPriv, true)) as Hex;
    const viewingPubKey = bytesToHex(secp256k1.getPublicKey(viewPriv, true)) as Hex;

    const a = deriveStealthPaymentTarget({ kind: 'canonical', spendingPubKey: spendingPubKey as never, viewingPubKey: viewingPubKey as never });
    const b = deriveStealthPaymentTarget({ kind: 'canonical', spendingPubKey: spendingPubKey as never, viewingPubKey: viewingPubKey as never });
    expect(a.stealthAddress).not.toBe(b.stealthAddress);
    expect(a.announcementFields.schemeId).toBe('0x1');
    expect(a.announcementFields.stealthAddress.toLowerCase()).toBe(a.stealthAddress.toLowerCase());

    const calls: string[] = [];
    let announced: StealthAnnouncementFields<Address> | undefined;
    const fakeRelayer = {
      async relayWithdrawal() {
        calls.push('relayWithdrawal');
        return '0x11' as Hex;
      },
      async relayWithAnnounce(_r: RelayerInfo<Address>, p: { announcement: StealthAnnouncementFields<Address> }) {
        calls.push('relayWithAnnounce');
        announced = p.announcement;
        return '0x22' as Hex;
      },
    } as unknown as IRelayerInteractor<Address>;

    const handle = createStealthRelayerInteractor(fakeRelayer);
    const dummyRelayer = {} as RelayerInfo<Address>;
    const dummyParams = {} as WithdrawalRelayParams<Address>;

    expect(await handle.interactor.relayWithdrawal(dummyRelayer, dummyParams)).toBe('0x11');
    const stealthTx = await handle.withPendingAnnouncement(a.announcementFields, () =>
      handle.interactor.relayWithdrawal(dummyRelayer, dummyParams),
    );
    expect(stealthTx).toBe('0x22');
    expect(announced).toEqual(a.announcementFields);
    // Reverts back to normal relayWithdrawal after scope exits
    expect(await handle.interactor.relayWithdrawal(dummyRelayer, dummyParams)).toBe('0x11');
    expect(calls).toEqual(['relayWithdrawal', 'relayWithAnnounce', 'relayWithdrawal']);
  });
});
