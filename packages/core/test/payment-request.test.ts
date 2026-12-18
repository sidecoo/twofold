import { describe, expect, it } from 'vitest';
import {
  NATIVE_ASSET_ADDRESS,
  bigintToHex,
  type Address,
  type Hash,
  type Hex,
  type PaymentRequest,
} from '@0xbow/privacy-pools-v2-sdk';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { InvalidPaymentRequestError } from '../src/errors.ts';
import {
  signPaymentRequest,
  verifySignedPaymentRequest,
  type KeystoreMirrorReader,
} from '../src/payment-request.ts';
import { createViemWalletSigner } from '../src/signer.ts';

const KEYSTORE = '0xe00207ff03b227002fA45e2BB35A96C0e86A1D11' as Address;
const VIEWING_KEY = ('0x' + 'ab'.repeat(32)) as Hex;
const PAYMENT_PUB_KEY = ('0x' + 'cd'.repeat(32)) as Hex;
const PAYMENT_ID = ('0x' + 'ef'.repeat(32)) as Hex;
const TAG = ('0x' + '99'.repeat(32)) as Hex;
const SLOT_1 = ('0x' + '12'.repeat(32)) as Hash;
const SLOT_2 = ('0x' + '34'.repeat(32)) as Hash;

function fakeSdkRequest(overrides: Partial<PaymentRequest<Address>> = {}): PaymentRequest<Address> {
  return {
    tokenId: NATIVE_ASSET_ADDRESS as Address,
    amount: bigintToHex(10_000_000_000_000_000n),
    paymentId: PAYMENT_ID,
    tag: TAG,
    paymentPubKey: PAYMENT_PUB_KEY,
    noteAddressHashes: [SLOT_1, SLOT_2],
    expiresAt: bigintToHex(BigInt(Date.now() + 3_600_000)),
    ...overrides,
  };
}

describe('EIP-712 signed payment requests verified against mirrored Keystore', () => {
  it('signs and verifies cleanly when Keystore state matches', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const signer = createViemWalletSigner({ account });
    const signed = await signPaymentRequest({
      signer,
      chainId: 97,
      keystoreAddress: KEYSTORE,
      keystoreViewingKey: VIEWING_KEY,
      sdkRequest: fakeSdkRequest(),
      memo: 'invoice #42',
    });

    const mirror: KeystoreMirrorReader = {
      async nullifyingKeyHash(addr) {
        return addr.toLowerCase() === account.address.toLowerCase() ? 123456n : 0n;
      },
      async viewingKey(addr) {
        return addr.toLowerCase() === account.address.toLowerCase() ? VIEWING_KEY : (('0x' + '00'.repeat(32)) as Hex);
      },
    };

    const verified = await verifySignedPaymentRequest({
      signed,
      expectedChainId: 97,
      expectedKeystoreAddress: KEYSTORE,
      mirror,
    });
    expect(verified.recipient.toLowerCase()).toBe(account.address.toLowerCase());
    expect(verified.amount).toBe(10_000_000_000_000_000n);
    expect(verified.memo).toBe('invoice #42');
    expect(verified.keystoreNullifyingKeyHash).toBe(123456n);
  });

  it('rejects tampered amount, tampered paymentPubKey, tampered noteAddressHashes, wrong signer, expired request, and unregistered/mismatched Keystore', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const attacker = privateKeyToAccount(generatePrivateKey());
    const signer = createViemWalletSigner({ account });
    const signed = await signPaymentRequest({
      signer,
      chainId: 97,
      keystoreAddress: KEYSTORE,
      keystoreViewingKey: VIEWING_KEY,
      sdkRequest: fakeSdkRequest(),
    });

    const validMirror: KeystoreMirrorReader = {
      async nullifyingKeyHash() {
        return 999n;
      },
      async viewingKey() {
        return VIEWING_KEY;
      },
    };

    // 1. Tampered amount
    const tamperedAmount = {
      ...signed,
      sdkRequest: fakeSdkRequest({ amount: bigintToHex(99_000_000_000_000_000n) }),
    };
    await expect(
      verifySignedPaymentRequest({ signed: tamperedAmount, expectedChainId: 97, expectedKeystoreAddress: KEYSTORE, mirror: validMirror }),
    ).rejects.toBeInstanceOf(InvalidPaymentRequestError);

    // 2. Tampered paymentPubKey (attacker trying to redirect decryption)
    const tamperedPubKey = {
      ...signed,
      sdkRequest: fakeSdkRequest({ paymentPubKey: ('0x' + '11'.repeat(32)) as Hex }),
    };
    await expect(
      verifySignedPaymentRequest({ signed: tamperedPubKey, expectedChainId: 97, expectedKeystoreAddress: KEYSTORE, mirror: validMirror }),
    ).rejects.toBeInstanceOf(InvalidPaymentRequestError);

    // 3. Tampered noteAddressHashes (attacker replacing recipient slot)
    const tamperedSlot = {
      ...signed,
      sdkRequest: fakeSdkRequest({ noteAddressHashes: [('0x' + '77'.repeat(32)) as Hash, SLOT_2] }),
    };
    await expect(
      verifySignedPaymentRequest({ signed: tamperedSlot, expectedChainId: 97, expectedKeystoreAddress: KEYSTORE, mirror: validMirror }),
    ).rejects.toBeInstanceOf(InvalidPaymentRequestError);

    // 4. Recipient replaced with attacker
    await expect(
      verifySignedPaymentRequest({
        signed: { ...signed, recipient: attacker.address as Address },
        expectedChainId: 97,
        expectedKeystoreAddress: KEYSTORE,
        mirror: validMirror,
      }),
    ).rejects.toBeInstanceOf(InvalidPaymentRequestError);

    // 5. Expired
    await expect(
      verifySignedPaymentRequest({
        signed,
        expectedChainId: 97,
        expectedKeystoreAddress: KEYSTORE,
        mirror: validMirror,
        nowMs: Date.now() + 7_200_000,
      }),
    ).rejects.toBeInstanceOf(InvalidPaymentRequestError);

    // 6. Unregistered Keystore
    const unregisteredMirror: KeystoreMirrorReader = {
      async nullifyingKeyHash() {
        return 0n;
      },
      async viewingKey() {
        return VIEWING_KEY;
      },
    };
    await expect(
      verifySignedPaymentRequest({ signed, expectedChainId: 97, expectedKeystoreAddress: KEYSTORE, mirror: unregisteredMirror }),
    ).rejects.toBeInstanceOf(InvalidPaymentRequestError);

    // 7. Mirrored viewing key disagrees with signed viewing key
    const rotatedMirror: KeystoreMirrorReader = {
      async nullifyingKeyHash() {
        return 999n;
      },
      async viewingKey() {
        return ('0x' + '22'.repeat(32)) as Hex;
      },
    };
    await expect(
      verifySignedPaymentRequest({ signed, expectedChainId: 97, expectedKeystoreAddress: KEYSTORE, mirror: rotatedMirror }),
    ).rejects.toBeInstanceOf(InvalidPaymentRequestError);
  });
});
