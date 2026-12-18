import {
  CryptoService,
  type Address,
  type Hash,
  type Hex,
  type IWalletInteractor,
  type ProtocolKeys,
  type WalletInteractorConfig,
} from '@0xbow/privacy-pools-v2-sdk';
import { keccak256, toBytes, type Account, type PublicClient, type WalletClient } from 'viem';

export interface TypedDataDomain {
  name?: string;
  version?: string;
  chainId?: number;
  verifyingContract?: Address;
  salt?: Hex;
}

export interface TypedDataParams {
  domain: TypedDataDomain;
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

/**
 * Environment-agnostic wallet signer (works with browser EIP-1193 wallets, viem accounts, or hardware signers).
 * In a spend-only or read-only context, `sendTransaction` and `walletInteractor` are optional because the
 * wallet never broadcasts transactions from its own address.
 */
export interface WalletSigner {
  readonly address: Address;
  signTypedData(params: TypedDataParams): Promise<Hex>;
  sendTransaction?(tx: { to: Address; data: Hex; value?: bigint }): Promise<Hash>;
  readonly walletInteractor?: IWalletInteractor;
  readonly walletInteractorConfig?: WalletInteractorConfig;
}

export const KEY_DERIVATION_TYPES = {
  KeyDerivation: [
    { name: 'purpose', type: 'string' },
    { name: 'addressHash', type: 'bytes32' },
  ],
} as const;

/**
 * Deterministic Privacy Pools v2 protocol key derivation from an EIP-712 signature.
 * Matches Twofold's canonical key-derivation domain and payload.
 */
export async function deriveTwofoldKeys(signer: Pick<WalletSigner, 'address' | 'signTypedData'>, chainId: number): Promise<ProtocolKeys> {
  const addressHash = keccak256(toBytes(signer.address)) as Hex;
  const signature = await signer.signTypedData({
    domain: { name: 'Twofold', version: '1', chainId },
    types: KEY_DERIVATION_TYPES,
    primaryType: 'KeyDerivation',
    message: { purpose: 'Privacy Pools v2 account keys', addressHash },
  });
  const derived = new CryptoService().deriveKeysFromSignature({
    signature,
    signerAddress: signer.address,
    revocableKeyIndex: '0x0' as Hex,
    addressHash,
  });
  return {
    privateNullifyingKey: derived.privateNullifyingKey,
    privateRevocableKey: derived.privateRevocableKey,
    viewingPrivateKey: derived.viewingPrivateKey,
    viewingPublicKey: derived.viewingPublicKey,
    revocableKeyIndex: '0x0' as Hex,
  } as ProtocolKeys;
}

/**
 * Wraps a viem WalletClient (and optional Account) into a cross-environment WalletSigner.
 * Pass `walletClient` only for contexts that send transactions (`deposit` / `ragequit`).
 */
export function createViemWalletSigner(args: {
  account: Account;
  walletClient?: WalletClient;
  publicClient?: PublicClient;
}): WalletSigner {
  const { account, walletClient } = args;
  const address = account.address as Address;
  return {
    address,
    async signTypedData(params: TypedDataParams): Promise<Hex> {
      if (walletClient) {
        return (await walletClient.signTypedData({
          account,
          domain: params.domain,
          types: params.types,
          primaryType: params.primaryType,
          message: params.message,
        } as never)) as Hex;
      }
      if (!account.signTypedData) {
        throw new Error('account does not support signTypedData without a WalletClient');
      }
      return (await account.signTypedData({
        domain: params.domain,
        types: params.types,
        primaryType: params.primaryType,
        message: params.message,
      } as never)) as Hex;
    },
    ...(walletClient
      ? {
          async sendTransaction(tx: { to: Address; data: Hex; value?: bigint }): Promise<Hash> {
            return (await walletClient.sendTransaction({
              account,
              chain: walletClient.chain ?? null,
              to: tx.to,
              data: tx.data,
              value: tx.value ?? 0n,
            })) as Hash;
          },
          walletInteractorConfig: {
            type: 'viem' as const,
            walletClient: walletClient as never,
          },
        }
      : {}),
  };
}
