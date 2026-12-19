import { describe, expect, it } from 'vitest';
import {
  NATIVE_ASSET_ADDRESS,
  type Address,
  type Hash,
  type Hex,
  type IRPCInteractor,
} from '@0xbow/privacy-pools-v2-sdk';
import { encodeFunctionData, parseEther } from 'viem';

import {
  EXTRACT_GENERIC_SWAP_PARAMS_ABI,
  MOCK_ROUTER_ABI,
  SwapLocalRpcInteractor,
  createChain97MockSwapQuoteProvider,
  createEphemeralWalletSigner,
  decodeMockRouterCalldata,
  decodeReceiptFragment,
  deriveTwofoldKeys,
  encodeReceiptFragment,
  exportPaymentReceipt,
  verifyPaymentReceipt,
} from '../src/index.ts';

const MOCK_ROUTER = '0xB9a446881fcdcEe02ac9d39FC329711d88b03D21' as Address;
const UNREGISTERED_ROUTER = '0x9999999999999999999999999999999999999999' as Address;
const MOCK_ERC20 = '0x6cA31Eaa68aEf09994a9Ae35d23cF02e70290c76' as Address;
const MOCK_WETH9 = '0x183406eDf08C98A672E7E35428dbEA411F3313c7' as Address;
const RECIPIENT = '0xFf0F77B92F662e071b7Da4d8e13aA412e94e6820' as Address;
const POOL_VAULT = '0x30fe0EfCE7931Fb3725F136F280a9833aB880661' as Address;

describe('SwapLocalRpcInteractor & Chain97MockSwapQuoteProvider', () => {
  it('decodes swapETHToERC20, swapERC20ToERC20, and swapERC20ToETH locally with 0 upstream RPC calls', async () => {
    let upstreamCalls = 0;
    const inner: IRPCInteractor = {
      async readContract() {
        upstreamCalls += 1;
        throw new Error('UserSpecificReadRefused: must never reach upstream for registered MockRouter');
      },
      async getBlockNumber() { return '0x1'; },
      async getFinalizedBlockNumber() { return { status: 'finalized', blockNumber: '0x1' } as const; },
      async waitForTransactionReceipt() { throw new Error('unused'); },
      async getLogs() { return []; },
      async getLogsPaginated() { return []; },
    };

    const swapRpc = new SwapLocalRpcInteractor(inner, [MOCK_ROUTER]);
    const provider = createChain97MockSwapQuoteProvider({ mockRouterAddress: MOCK_ROUTER });

    // 1. Native tBNB -> MockERC20
    const nativeQuote = await provider.getSwapQuote({
      fromChainId: 97,
      toChainId: 97,
      fromToken: NATIVE_ASSET_ADDRESS as Address,
      toToken: MOCK_ERC20,
      amount: `0x${parseEther('0.01').toString(16)}` as Hex,
      amountType: 'from',
      fromAddress: POOL_VAULT,
      toAddress: RECIPIENT,
    });
    const decodedNative = (await swapRpc.readContract({
      address: MOCK_ROUTER,
      abi: EXTRACT_GENERIC_SWAP_PARAMS_ABI as never,
      functionName: 'extractGenericSwapParameters',
      args: [nativeQuote.transactionData],
    })) as readonly [Address, bigint, Address, Address, bigint];

    expect(decodedNative[0].toLowerCase()).toBe(NATIVE_ASSET_ADDRESS.toLowerCase());
    expect(decodedNative[2].toLowerCase()).toBe(RECIPIENT.toLowerCase());
    expect(decodedNative[3].toLowerCase()).toBe(MOCK_ERC20.toLowerCase());

    // 2. Unwrapped MockWETH9 -> MockERC20 (yield executeUnwrapped path)
    const erc20Quote = await provider.getSwapQuote({
      fromChainId: 97,
      toChainId: 97,
      fromToken: MOCK_WETH9,
      toToken: MOCK_ERC20,
      amount: `0x${parseEther('0.02').toString(16)}` as Hex,
      amountType: 'from',
      fromAddress: POOL_VAULT,
      toAddress: RECIPIENT,
    });
    const decodedErc20 = (await swapRpc.readContract({
      address: MOCK_ROUTER,
      abi: EXTRACT_GENERIC_SWAP_PARAMS_ABI as never,
      functionName: 'extractGenericSwapParameters',
      args: [erc20Quote.transactionData],
    })) as readonly [Address, bigint, Address, Address, bigint];

    expect(decodedErc20[0].toLowerCase()).toBe(MOCK_WETH9.toLowerCase());
    expect(decodedErc20[2].toLowerCase()).toBe(RECIPIENT.toLowerCase());
    expect(decodedErc20[3].toLowerCase()).toBe(MOCK_ERC20.toLowerCase());

    // 3. Direct helper decode of swapERC20ToETH
    const erc20ToEthData = encodeFunctionData({
      abi: MOCK_ROUTER_ABI,
      functionName: 'swapERC20ToETH',
      args: [MOCK_ERC20, parseEther('0.005'), RECIPIENT],
    });
    const decodedToEth = decodeMockRouterCalldata(erc20ToEthData);
    expect(decodedToEth.fn).toBe('swapERC20ToETH');
    expect(decodedToEth.receiver.toLowerCase()).toBe(RECIPIENT.toLowerCase());
    expect(decodedToEth.receivingAssetId.toLowerCase()).toBe(NATIVE_ASSET_ADDRESS.toLowerCase());

    expect(upstreamCalls).toBe(0);
    expect(swapRpc.decodedCount).toBe(2);
  });

  it('forwards unregistered router targets to inner RPC interactor so MirrorRPCInteractor refuses them', async () => {
    let forwarded = false;
    const inner: IRPCInteractor = {
      async readContract() {
        forwarded = true;
        throw new Error('UserSpecificReadRefused');
      },
      async getBlockNumber() { return '0x1'; },
      async getFinalizedBlockNumber() { return { status: 'finalized', blockNumber: '0x1' } as const; },
      async waitForTransactionReceipt() { throw new Error('unused'); },
      async getLogs() { return []; },
      async getLogsPaginated() { return []; },
    };

    const swapRpc = new SwapLocalRpcInteractor(inner, [MOCK_ROUTER]);
    const data = encodeFunctionData({
      abi: MOCK_ROUTER_ABI,
      functionName: 'swapETHToERC20',
      args: [MOCK_ERC20, RECIPIENT],
    });

    await expect(
      swapRpc.readContract({
        address: UNREGISTERED_ROUTER,
        abi: EXTRACT_GENERIC_SWAP_PARAMS_ABI as never,
        functionName: 'extractGenericSwapParameters',
        args: [data],
      }),
    ).rejects.toThrow('UserSpecificReadRefused');
    expect(forwarded).toBe(true);
    expect(swapRpc.decodedCount).toBe(0);
  });
});

describe('Selective-disclosure compliance receipt (4-step mirror verification)', () => {
  it('exports, fragment-encodes, verifies with 0 RPC calls, and rejects every tamper vector', async () => {
    const receipt = await exportPaymentReceipt({
      chainId: 97,
      poolAddress: POOL_VAULT,
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      toRecipientWallet: RECIPIENT,
      valueWei: parseEther('0.04'),
      amountFormatted: '0.04 tBNB',
      txHash: '0xcb6f1e0236e1684246abc66d4553c4edacafcea2c1465efb8beb386a9ee8a635' as Hash,
      label: '0x1f529bedcc8fac70742c2679ed70778674f57a7d4a7ef70b7a21c776a85ee174' as Hex,
      noteSecret: '0x00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff' as Hex,
      memo: 'Contractor invoice #402',
    });

    const knownCommitments = new Map<bigint, bigint>([[BigInt(receipt.note.commitment), 1797677352n]]);
    const mirrorLookup = {
      commitmentTimestamp(c: bigint) {
        return knownCommitments.get(c) ?? 0n;
      },
    };

    // Round-trip via base64url URL fragment
    const fragment = encodeReceiptFragment(receipt);
    const decoded = decodeReceiptFragment(`#receipt=${fragment}`);
    const okRes = await verifyPaymentReceipt(decoded, mirrorLookup);
    expect(okRes.valid).toBe(true);
    expect(okRes.targetedRpcCalls).toBe(0);
    expect(okRes.steps.every((s) => s.ok)).toBe(true);

    // Tamper 1: alter amount -> fails step 1 consistency
    const tamperedAmt = { ...receipt, payment: { ...receipt.payment, amount: '0x1' as Hex } };
    const amtRes = await verifyPaymentReceipt(tamperedAmt, mirrorLookup);
    expect(amtRes.valid).toBe(false);
    expect(amtRes.steps[0]!.ok).toBe(false);

    // Tamper 2: alter noteSecret -> fails step 2 & step 3
    const tamperedSecret = {
      ...receipt,
      note: { ...receipt.note, noteSecret: '0x00112233445566778899aabbccddeeff00112233445566778899aabbccddeefe' as Hex },
    };
    const secRes = await verifyPaymentReceipt(tamperedSecret, mirrorLookup);
    expect(secRes.valid).toBe(false);
    expect(secRes.steps[1]!.ok).toBe(false);

    // Tamper 3: commitment absent from mirrored state tree -> fails step 4
    const emptyMirror = { commitmentTimestamp: () => 0n };
    const missRes = await verifyPaymentReceipt(receipt, emptyMirror);
    expect(missRes.valid).toBe(false);
    expect(missRes.steps[2]!.ok).toBe(true);
    expect(missRes.steps[3]!.ok).toBe(false);
  });
});

describe('createEphemeralWalletSigner', () => {
  it('derives deterministic Privacy Pools v2 keys and wipes private key on demand', async () => {
    const handle = createEphemeralWalletSigner({
      chainId: 97,
      rpcUrl: 'https://bsc-testnet-rpc.publicnode.com',
      allowBroadcast: false,
    });
    expect(handle.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(handle.exportPrivateKey()).toMatch(/^0x[0-9a-fA-F]{64}$/);
    const keys = await deriveTwofoldKeys(handle.signer, 97);
    expect(keys.viewingPublicKey).toMatch(/^0x[0-9a-fA-F]{64}$/);
    handle.wipe();
    expect(handle.exportPrivateKey()).toBeNull();
    expect(handle.signer.sendTransaction).toBeUndefined();
    await expect(
      handle.signer.signTypedData({
        domain: { name: 'TwofoldTest', version: '1', chainId: 97 },
        types: { Ping: [{ name: 'v', type: 'string' }] },
        primaryType: 'Ping',
        message: { v: 'after-wipe' },
      }),
    ).rejects.toThrow(/wiped/);

    const broadcastHandle = createEphemeralWalletSigner({
      chainId: 97,
      rpcUrl: 'https://bsc-testnet-rpc.publicnode.com',
      allowBroadcast: true,
    });
    broadcastHandle.wipe();
    await expect(
      broadcastHandle.signer.sendTransaction!({
        to: RECIPIENT,
        data: '0x',
        value: 0n,
      }),
    ).rejects.toThrow(/wiped/);
  });
});
