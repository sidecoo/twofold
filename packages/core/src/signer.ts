import {
  CryptoService,
  EIP1193WalletInteractor,
  type Address,
  type Hash,
  type Hex,
  type IWalletInteractor,
  type ProtocolKeys,
  type WalletInteractorConfig,
} from '@0xbow/privacy-pools-v2-sdk';
import {
  createWalletClient,
  custom,
  defineChain,
  http,
  keccak256,
  toBytes,
  type Account,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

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

export interface Eip1193ProviderLike {
  request(args: { method: string; params?: readonly unknown[] | Record<string, unknown> }): Promise<unknown>;
}

/**
 * Wraps a browser EIP-1193 wallet provider (MetaMask, Rabby, etc.) using the SDK's
 * `EIP1193WalletInteractor` with active-chain pinning before every transaction.
 */
export function createEip1193WalletSigner(args: {
  provider: Eip1193ProviderLike;
  address: Address;
  chainId: number;
  allowBroadcast?: boolean;
}): WalletSigner {
  const { provider, address, chainId, allowBroadcast = true } = args;
  const chain = defineChain({
    id: chainId,
    name: `twofold-evm-${chainId}`,
    nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
    rpcUrls: { default: { http: [] } },
  });
  const walletClient = createWalletClient({
    account: address,
    chain,
    transport: custom(provider as never),
  });
  const walletInteractor = allowBroadcast
    ? new EIP1193WalletInteractor({ provider: provider as never, expectedChainId: chainId })
    : undefined;

  return {
    address,
    async signTypedData(params: TypedDataParams): Promise<Hex> {
      return (await walletClient.signTypedData({
        account: address,
        domain: params.domain,
        types: params.types,
        primaryType: params.primaryType,
        message: params.message,
      } as never)) as Hex;
    },
    ...(allowBroadcast
      ? {
          async sendTransaction(tx: { to: Address; data: Hex; value?: bigint }): Promise<Hash> {
            return (await walletClient.sendTransaction({
              account: address,
              chain,
              to: tx.to,
              data: tx.data,
              value: tx.value ?? 0n,
            })) as Hash;
          },
          walletInteractor,
        }
      : {}),
  };
}

export interface EphemeralWalletHandle {
  readonly address: Address;
  readonly signer: WalletSigner;
  exportPrivateKey(): Hex | null;
  wipe(): void;
}

/**
 * Creates a fresh CSPRNG in-memory EVM wallet for zero-friction browser testing.
 * When `transport` is a Nym `TunnelContext.viemTransport()`, all RPC calls stay inside the tunnel.
 */
export function createEphemeralWalletSigner(args: {
  chainId: number;
  rpcUrl: string;
  transport?: Transport;
  privateKey?: Hex;
  allowBroadcast?: boolean;
}): EphemeralWalletHandle {
  let key: Hex | null = args.privateKey ?? (generatePrivateKey() as Hex);
  let wiped = false;
  let account: ReturnType<typeof privateKeyToAccount> | null = privateKeyToAccount(key);
  const address = account.address as Address;
  const chain = defineChain({
    id: args.chainId,
    name: `twofold-ephemeral-${args.chainId}`,
    nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
    rpcUrls: { default: { http: [args.rpcUrl] } },
  });
  let walletClient: WalletClient | undefined =
    args.allowBroadcast !== false
      ? createWalletClient({
          account,
          chain,
          transport: args.transport ?? http(args.rpcUrl),
        })
      : undefined;
  let innerSigner: WalletSigner | null = createViemWalletSigner({ account, walletClient });

  const assertAlive = (): WalletSigner => {
    if (wiped || !innerSigner) {
      throw new Error('ephemeral wallet has been wiped');
    }
    return innerSigner;
  };

  const signer: WalletSigner = {
    address,
    signTypedData: async (params) => assertAlive().signTypedData(params),
    ...(walletClient
      ? {
          sendTransaction: async (tx) => {
            const s = assertAlive();
            if (!s.sendTransaction) throw new Error('ephemeral wallet broadcast disabled');
            return s.sendTransaction(tx);
          },
          get walletInteractorConfig() {
            return assertAlive().walletInteractorConfig;
          },
        }
      : {}),
  };

  return {
    address,
    signer,
    exportPrivateKey: () => (wiped ? null : key),
    wipe: () => {
      wiped = true;
      key = null;
      account = null;
      walletClient = undefined;
      innerSigner = null;
    },
  };
}
