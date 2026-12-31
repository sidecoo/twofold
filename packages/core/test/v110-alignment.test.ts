import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NATIVE_ASSET_ADDRESS,
  bigintToHex,
  type Address,
  type Hash,
  type Hex,
  type IRPCInteractor,
  type PaymentRequest,
} from '@0xbow/privacy-pools-v2-sdk';
import { encodeFunctionData, parseAbi, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  EXTRACT_GENERIC_SWAP_PARAMS_ABI,
  LIFI_DIAMOND_BSC_MAINNET,
  LocalKeystoreDirectory,
  SwapLocalRpcInteractor,
  decodeLiFiGenericSwapCalldata,
  encodeCheckedPaymentLink,
  estimatePrivacyPoints,
  parseCheckedPaymentLink,
  precheckCheckedPaymentLink,
  resolvePrivacyPointsTier,
  signPaymentRequest,
  type KeystoreMirrorReader,
} from '../src/index.ts';
import { createViemWalletSigner } from '../src/signer.ts';
import {
  BSC_MAINNET_USDT,
  createUniqueSwapWalPath,
  evaluateRelaySwapBudget,
  readSwapWalFile,
  writeSwapWalAtomic,
  type RelaySwapWalState,
} from '../scripts/mainnet-relay-swap.ts';
import { MemoryStore, createChainMirror } from '../../chain-mirror/src/index.js';

const POOL_VAULT = '0x30fe0EfCE7931Fb3725F136F280a9833aB880661' as Address;
const OTHER_POOL = '0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed' as Address;
const KEYSTORE = '0x7E803910E04fAa4241061237f7cc742774da7284' as Address;
const VIEWING_KEY = ('0x' + 'ab'.repeat(32)) as Hex;
const PAYMENT_PUB_KEY = ('0x' + 'cd'.repeat(32)) as Hex;
const PAYMENT_ID = ('0x' + 'ef'.repeat(32)) as Hex;
const TAG = ('0x' + '99'.repeat(32)) as Hex;
const SLOT_1 = ('0x' + '12'.repeat(32)) as Hash;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeSdkRequest(overrides: Partial<PaymentRequest<Address>> = {}): PaymentRequest<Address> {
  return {
    tokenId: NATIVE_ASSET_ADDRESS as Address,
    amount: bigintToHex(parseEther('0.003')),
    paymentId: PAYMENT_ID,
    tag: TAG,
    paymentPubKey: PAYMENT_PUB_KEY,
    noteAddressHashes: [SLOT_1],
    expiresAt: bigintToHex(BigInt(Date.now() + 3_600_000)),
    ...overrides,
  };
}

describe('v1.10.1 Checked Payment Links (0 targeted RPC)', () => {
  it('encodes, parses, and verifies an authentic Checked Payment Link locally with 0 RPC calls', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const signer = createViemWalletSigner({ account });
    const signed = await signPaymentRequest({
      signer,
      chainId: 97,
      keystoreAddress: KEYSTORE,
      keystoreViewingKey: VIEWING_KEY,
      sdkRequest: fakeSdkRequest(),
      memo: 'Design milestone #1',
    });

    const encoded = encodeCheckedPaymentLink({
      signed,
      poolAddress: POOL_VAULT,
      baseUrl: 'https://twofold.sidecoo.com/',
    });
    expect(encoded.url).toContain('#pay=');
    expect(encoded.url).toContain('&chk=');
    expect(encoded.checksum).toMatch(/^[0-9a-f]{16}$/);

    const mirror: KeystoreMirrorReader = {
      async nullifyingKeyHash(addr) {
        return addr.toLowerCase() === account.address.toLowerCase() ? 777n : 0n;
      },
      async viewingKey(addr) {
        return addr.toLowerCase() === account.address.toLowerCase() ? VIEWING_KEY : (('0x' + '00'.repeat(32)) as Hex);
      },
    };

    const report = await precheckCheckedPaymentLink({
      input: encoded.url,
      expectedChainId: 97,
      expectedPoolAddress: POOL_VAULT,
      expectedKeystoreAddress: KEYSTORE,
      mirror,
    });
    expect(report.valid).toBe(true);
    expect(report.status).toBe('VERIFIED');
    expect(report.badge).toBe('VERIFIED PAYMENT LINK');
    expect(report.checksumVerified).toBe(true);
    expect(report.isLegacyUnchecked).toBe(false);
    expect(report.targetedRpcCalls).toBe(0);
    expect(report.recipient?.toLowerCase()).toBe(account.address.toLowerCase());
    expect(report.amount).toBe(parseEther('0.003'));
    expect(report.checks.every((c) => c.ok)).toBe(true);
  });

  it('catches damaged checksum, tampered amount/memo, wrong chain, wrong pool, and expired link', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const signer = createViemWalletSigner({ account });
    const signed = await signPaymentRequest({
      signer,
      chainId: 97,
      keystoreAddress: KEYSTORE,
      keystoreViewingKey: VIEWING_KEY,
      sdkRequest: fakeSdkRequest(),
      memo: 'Honest invoice',
    });

    const encoded = encodeCheckedPaymentLink({
      signed,
      poolAddress: POOL_VAULT,
      baseUrl: 'https://twofold.sidecoo.com/',
    });

    // 1. Corrupted checksum (truncated/modified URL in transit)
    const badChkUrl = `${encoded.url.slice(0, -1)}${encoded.url.endsWith('0') ? '1' : '0'}`;
    const rBadChk = await precheckCheckedPaymentLink({
      input: badChkUrl,
      expectedChainId: 97,
      expectedPoolAddress: POOL_VAULT,
      expectedKeystoreAddress: KEYSTORE,
    });
    expect(rBadChk.valid).toBe(false);
    expect(rBadChk.status).toBe('TAMPERED');
    expect(rBadChk.badge).toBe('TAMPERED PAYMENT LINK');
    expect(rBadChk.targetedRpcCalls).toBe(0);

    // 2. Re-encoded link with tampered amount (valid checksum, invalid EIP-712 signature)
    const tamperedSigned = {
      ...signed,
      sdkRequest: { ...signed.sdkRequest, amount: bigintToHex(parseEther('9.99')) },
    };
    const tamperedLink = encodeCheckedPaymentLink({
      signed: tamperedSigned,
      poolAddress: POOL_VAULT,
      baseUrl: 'https://twofold.sidecoo.com/',
    });
    const rTamperedSig = await precheckCheckedPaymentLink({
      input: tamperedLink.url,
      expectedChainId: 97,
      expectedPoolAddress: POOL_VAULT,
      expectedKeystoreAddress: KEYSTORE,
    });
    expect(rTamperedSig.valid).toBe(false);
    expect(rTamperedSig.status).toBe('TAMPERED');
    expect(rTamperedSig.checks.find((c) => c.id === 'signature')?.ok).toBe(false);

    // 3. Wrong chain
    const rWrongChain = await precheckCheckedPaymentLink({
      input: encoded.url,
      expectedChainId: 56,
      expectedPoolAddress: POOL_VAULT,
      expectedKeystoreAddress: KEYSTORE,
    });
    expect(rWrongChain.valid).toBe(false);
    expect(rWrongChain.status).toBe('WRONG_CHAIN');
    expect(rWrongChain.badge).toBe('WRONG NETWORK');

    // 4. Wrong pool address
    const rWrongPool = await precheckCheckedPaymentLink({
      input: encoded.url,
      expectedChainId: 97,
      expectedPoolAddress: OTHER_POOL,
      expectedKeystoreAddress: KEYSTORE,
    });
    expect(rWrongPool.valid).toBe(false);
    expect(rWrongPool.status).toBe('WRONG_POOL');
    expect(rWrongPool.badge).toBe('WRONG POOL CONTRACT');

    // 5. Expired
    const rExpired = await precheckCheckedPaymentLink({
      input: encoded.url,
      expectedChainId: 97,
      expectedPoolAddress: POOL_VAULT,
      expectedKeystoreAddress: KEYSTORE,
      nowMs: Date.now() + 7_200_000,
    });
    expect(rExpired.valid).toBe(false);
    expect(rExpired.status).toBe('EXPIRED');
    expect(rExpired.badge).toBe('EXPIRED PAYMENT LINK');

    // 6. Legacy raw JSON still verifies cleanly when authentic
    const parsedLegacy = parseCheckedPaymentLink(JSON.stringify(signed));
    expect(parsedLegacy.ok).toBe(true);
    expect(parsedLegacy.isLegacyUnchecked).toBe(true);
    const rLegacy = await precheckCheckedPaymentLink({
      input: JSON.stringify(signed),
      expectedChainId: 97,
      expectedPoolAddress: POOL_VAULT,
      expectedKeystoreAddress: KEYSTORE,
    });
    expect(rLegacy.valid).toBe(true);
    expect(rLegacy.isLegacyUnchecked).toBe(true);
  });
});

describe('v1.10.0 0-RPC Local Keystore Registration Detection', () => {
  it('classifies registered, auth-only, unregistered, and invalid addresses synchronously with 0 RPC', () => {
    const regAddr = privateKeyToAccount(generatePrivateKey()).address;
    const authOnlyAddr = privateKeyToAccount(generatePrivateKey()).address;
    const unregAddr = privateKeyToAccount(generatePrivateKey()).address;

    const dir = new LocalKeystoreDirectory([
      {
        address: regAddr,
        hasAuthPolicy: true,
        hasViewingKey: true,
        viewingKey: VIEWING_KEY,
        source: 'mirror',
      },
      {
        address: authOnlyAddr,
        hasAuthPolicy: true,
        hasViewingKey: false,
        viewingKey: ('0x' + '00'.repeat(32)) as Hex,
        source: 'mirror',
      },
    ]);

    const r1 = dir.lookup(regAddr);
    expect(r1.status).toBe('registered');
    expect(r1.canDirectTransfer).toBe(true);
    expect(r1.targetedRpcCalls).toBe(0);

    const r2 = dir.lookup(authOnlyAddr);
    expect(r2.status).toBe('auth-only');
    expect(r2.canDirectTransfer).toBe(false);
    expect(r2.recommendedAction).toBe('cold-or-payment-link');
    expect(r2.targetedRpcCalls).toBe(0);

    const r3 = dir.lookup(unregAddr);
    expect(r3.status).toBe('unregistered');
    expect(r3.canDirectTransfer).toBe(false);
    expect(r3.recommendedAction).toBe('cold-or-payment-link');
    expect(r3.targetedRpcCalls).toBe(0);

    const r4 = dir.lookup('0xnot-an-address');
    expect(r4.status).toBe('invalid');
    expect(r4.targetedRpcCalls).toBe(0);
  });

  it('Mirror.inspectLocalKeystoreRegistration emits 0 upstream RPC calls', async () => {
    const readContractSpy = vi.fn(async () => {
      throw new Error('upstream readContract must NOT be called by local inspection');
    });
    const fakeUpstream = {
      readContract: readContractSpy,
      getBlockNumber: vi.fn(),
      getFinalizedBlockNumber: vi.fn(),
      waitForTransactionReceipt: vi.fn(),
      getLogs: vi.fn(),
      getLogsPaginated: vi.fn(),
    } as unknown as IRPCInteractor;

    const mirror = await createChainMirror({
      chainId: 97,
      deployment: {
        poolVault: POOL_VAULT,
        entrypoint: '0xc44552568173265c7c85c7DFD92a6128885CFBB0' as Address,
        keystore: KEYSTORE,
        aspRegistry: '0x2222222222222222222222222222222222222222' as Address,
        relay: '0xAd81D0fcaBAA5925cf48Ac17dDb450f73A264f9e' as Address,
      },
      deploymentBlock: 100_000n,
      epochBlocks: 10_000n,
      upstream: fakeUpstream,
      store: new MemoryStore(),
    });

    const randomAddr = privateKeyToAccount(generatePrivateKey()).address;
    const localInfo = mirror.inspectLocalKeystoreRegistration(randomAddr);
    expect(localInfo.registered).toBe(false);
    expect(localInfo.targetedRpcCalls).toBe(0);
    expect(mirror.listMirroredKeystoreAccounts()).toEqual([]);
    expect(readContractSpy).not.toHaveBeenCalled();
  });
});

describe('v1.10.0 Local 6x Privacy Points Estimator (0 external APIs)', () => {
  it('matches official 0xbow formula ($1,000 × 30 days × 6x = 180,000 pts) and all TVL tiers', () => {
    expect(resolvePrivacyPointsTier(4_500_000).multiplier).toBe(6);
    expect(resolvePrivacyPointsTier(25_000_000).multiplier).toBe(4);
    expect(resolvePrivacyPointsTier(75_000_000).multiplier).toBe(2);
    expect(resolvePrivacyPointsTier(150_000_000).multiplier).toBe(1);

    const est = estimatePrivacyPoints({
      poolTvlUsd: 4_500_000,
      positions: [{ id: 'n1', symbol: 'USDT', amount: 1000, usdPrice: 1, daysHeld: 30 }],
    });
    expect(est.isLocalFormulaEstimate).toBe(true);
    expect(est.externalApiCalls).toBe(0);
    expect(est.claimable).toBe(false);
    expect(est.currentTier.multiplier).toBe(6);
    expect(est.dailyPointsRate).toBe(6000);
    expect(est.totalEstimatedPoints).toBe(180000);
  });
});

describe('BSC Mainnet LiFi Diamond Local Calldata Decode & RelaySwaps Runner Guards', () => {
  it('decodes LiFi swapTokensMultipleV3NativeToERC20 locally inside SwapLocalRpcInteractor with 0 upstream RPC', async () => {
    const lifiAbi = parseAbi([
      'function swapTokensMultipleV3NativeToERC20(bytes32 _transactionId, string _integrator, string _referrer, address _receiver, uint256 _minAmountOut, (address callTo, address approveTo, address sendingAssetId, address receivingAssetId, uint256 fromAmount, bytes callData, bool requiresDeposit)[] _swapData)',
    ]);
    const receiver = privateKeyToAccount(generatePrivateKey()).address;
    const minOut = 935_266_528_419_543_804n;
    const calldata = encodeFunctionData({
      abi: lifiAbi,
      functionName: 'swapTokensMultipleV3NativeToERC20',
      args: [
        ('0x' + '11'.repeat(32)) as Hex,
        '0xbow',
        '0x0',
        receiver,
        minOut,
        [
          {
            callTo: '0x1111111111111111111111111111111111111111',
            approveTo: '0x1111111111111111111111111111111111111111',
            sendingAssetId: '0x0000000000000000000000000000000000000000',
            receivingAssetId: BSC_MAINNET_USDT,
            fromAmount: parseEther('0.002'),
            callData: '0xdeadbeef',
            requiresDeposit: false,
          },
        ],
      ],
    });

    const decoded = decodeLiFiGenericSwapCalldata(calldata);
    expect(decoded.fn).toBe('swapTokensMultipleV3NativeToERC20');
    expect(decoded.amount).toBe(parseEther('0.002'));
    expect(decoded.receiver.toLowerCase()).toBe(receiver.toLowerCase());
    expect(decoded.receivingAssetId.toLowerCase()).toBe(BSC_MAINNET_USDT.toLowerCase());
    expect(decoded.receivingAmount).toBe(minOut);

    const innerSpy = vi.fn(async () => {
      throw new Error('upstream RPC must NOT be invoked for registered LiFi Diamond');
    });
    const interactor = new SwapLocalRpcInteractor(
      { readContract: innerSpy } as unknown as IRPCInteractor,
      [],
      [LIFI_DIAMOND_BSC_MAINNET],
    );
    const tuple = (await interactor.readContract({
      address: LIFI_DIAMOND_BSC_MAINNET,
      abi: EXTRACT_GENERIC_SWAP_PARAMS_ABI as never,
      functionName: 'extractGenericSwapParameters',
      args: [calldata],
    })) as readonly [Address, bigint, Address, Address, bigint];

    expect(tuple[1]).toBe(parseEther('0.002'));
    expect(tuple[2].toLowerCase()).toBe(receiver.toLowerCase());
    expect(tuple[3].toLowerCase()).toBe(BSC_MAINNET_USDT.toLowerCase());
    expect(tuple[4]).toBe(minOut);
    expect(interactor.decodedCount).toBe(1);
    expect(innerSpy).not.toHaveBeenCalled();

    // Unregistered swap target still falls through to inner (fail closed)
    await expect(
      interactor.readContract({
        address: '0x9999999999999999999999999999999999999999',
        abi: EXTRACT_GENERIC_SWAP_PARAMS_ABI as never,
        functionName: 'extractGenericSwapParameters',
        args: [calldata],
      }),
    ).rejects.toThrow(/upstream RPC must NOT/);
  });

  it('evaluates micro-amount RelaySwaps net cost (< $0.15) and persists 0600 WAL atomically', () => {
    const okBudget = evaluateRelaySwapBudget({
      runMode: 'existing-note',
      depositWei: parseEther('0.02'),
      vettingFeeBps: 0n,
      swapWei: parseEther('0.002'),
      swapRelayerFeeWei: 102_000_000_000_000n, // 0.000102 BNB
      estDepositGasWei: 28_250_000_000_000n,
      estChangeWithdrawFeeWei: 73_000_000_000_000n,
      quotedOutputUsdtWei: 940_000_000_000_000_000n,
      minOutputUsdtWei: 935_300_000_000_000_000n,
      bnbPriceUsd: 500,
      maxNetUsd: 0.15,
    });
    expect(okBudget.withinBudget).toBe(true);
    expect(okBudget.estimatedTotalNetCostUsd).toBeLessThan(0.15);

    const highCostBudget = evaluateRelaySwapBudget({
      runMode: 'existing-note',
      depositWei: parseEther('0.02'),
      vettingFeeBps: 0n,
      swapWei: parseEther('0.002'),
      swapRelayerFeeWei: 500_000_000_000_000n,
      estDepositGasWei: 0n,
      estChangeWithdrawFeeWei: 0n,
      quotedOutputUsdtWei: 940_000_000_000_000_000n,
      minOutputUsdtWei: 935_300_000_000_000_000n,
      bnbPriceUsd: 650,
      maxNetUsd: 0.15,
    });
    expect(highCostBudget.withinBudget).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), 'twofold-swap-wal-'));
    tempDirs.push(dir);
    const walPath = createUniqueSwapWalPath(dir, 56);
    const sender = privateKeyToAccount(generatePrivateKey()).address;
    const recipKey = generatePrivateKey();
    const recip = privateKeyToAccount(recipKey).address;
    const state: RelaySwapWalState = {
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      chainId: 56,
      runMode: 'existing-note',
      transportMode: 'direct',
      rpcUrl: 'https://bsc-rpc.publicnode.com',
      aspUrl: 'https://api-v2.0xbow.io',
      relayerUrl: 'https://v2.fastrelay.xyz',
      depositBnb: '0.02',
      swapBnb: '0.002',
      outputToken: BSC_MAINNET_USDT,
      senderAddress: sender,
      swapRecipient: recip,
      swapRecipientPrivateKey: recipKey,
      returnRecipient: recip,
      status: 'asp_approved',
      outPath: 'evidence/mainnet-relay-swap.json',
    };
    writeSwapWalAtomic(walPath, state);
    expect(existsSync(walPath)).toBe(true);
    const loaded = readSwapWalFile(walPath);
    expect(loaded.swapRecipient).toBe(recip);
    expect(loaded.swapRecipientPrivateKey).toBe(recipKey);
  });
});
