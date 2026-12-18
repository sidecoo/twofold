import { type Address, type IRPCInteractor } from '@0xbow/privacy-pools-v2-sdk';
import { parseAbi } from 'viem';
import { describe, expect, it, vi } from 'vitest';

import {
  EgressRefused,
  MemoryRouteLog,
  createDirectTestBackend,
  createTunnelContext,
} from '../../nym-transport/src/index.browser.ts';
import {
  DEFAULT_MAX_RELAY_FEE_BPS,
  ExitIpCollisionError,
  RelayQuoteError,
  ShapeTracker,
  TwofoldWallet,
  YieldLocalRpcInteractor,
  YieldMathError,
  createBscTestnetProfile,
  createProfileEgressPolicy,
  createTwofoldWallet,
  erc4626PreviewRedeem,
  readVaultMathState,
} from '../src/index.ts';

const VAULT = '0x1111111111111111111111111111111111111111' as Address;
const ROUTER = '0x2222222222222222222222222222222222222222' as Address;
const ZAP = '0x3333333333333333333333333333333333333333' as Address;
const ENTRYPOINT = '0x03Fd87856Ee08E65852182877f667586E392bF6B' as Address;
const OWNER = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Address;

const TEST_PROFILE = createBscTestnetProfile({
  rpcUrl: 'https://rpc.example.test',
  aspUrl: 'https://asp.example.test',
  relayerUrl: 'https://relayer.example.test',
  deployment: {
    poolVault: '0x4e824723d59eB8392B577dc5114da4ddB46D59Fe',
    entrypoint: ENTRYPOINT,
    keystore: '0xe00207ff03b227002fA45e2BB35A96C0e86A1D11',
    aspRegistry: '0x7cfc35B82FEe38726a1469FAd8766576F4Ce8AB2',
    privacyPoolRelay: '0xE3577ad752a752D910FDf157A483BCe0043E1729',
  },
  deploymentBlock: 1000n,
});

describe('RT-07: createProfileEgressPolicy removes relayer host from deposit role', () => {
  it('refuses relayer host in deposit role while allowing it in spend role', () => {
    const depPolicy = createProfileEgressPolicy(TEST_PROFILE, 'deposit');
    expect(() => depPolicy.checkHttp('relayer.example.test', '/v1/details/evm/97')).toThrow(EgressRefused);
    expect(() => depPolicy.checkHttp('asp.example.test', '/association-set/root')).not.toThrow();

    const spendPolicy = createProfileEgressPolicy(TEST_PROFILE, 'spend');
    expect(() => spendPolicy.checkHttp('relayer.example.test', '/v1/details/evm/97')).not.toThrow();
  });

  it('refuses eth_sendRawTransaction in readonly role', () => {
    const roPolicy = createProfileEgressPolicy(TEST_PROFILE, 'readonly');
    expect(() => roPolicy.checkRpc('eth_sendRawTransaction', ['0x01'])).toThrow(EgressRefused);
  });
});

describe('RT-08: YieldLocalRpcInteractor scopes allowance bypass and guards zero-quote manipulation', () => {
  const ERC20_ABI = parseAbi(['function allowance(address,address) view returns (uint256)']);

  it('forwards ppShare.allowance(owner, entrypoint) to inner RPC outside yieldDeposit(), and only returns MAX_UINT256 inside scoped bypass', async () => {
    const innerCalls: string[] = [];
    const inner: IRPCInteractor = {
      readContract: async (p) => {
        innerCalls.push(`${p.functionName}@${p.address}`);
        return 42n;
      },
      getBlockNumber: async () => '0x1',
      getFinalizedBlockNumber: async () => ({ status: 'finalized', blockNumber: '0x1' }),
      waitForTransactionReceipt: async () => {
        throw new Error('unused');
      },
      getLogs: async () => [],
      getLogsPaginated: async () => [],
    };
    const rpc = new YieldLocalRpcInteractor(inner, [{ vault: VAULT, router: ROUTER, zap: ZAP, entrypoint: ENTRYPOINT }]);

    // Direct ERC-20 ppShare deposit path (outside yieldDeposit) must NOT get spoofed MAX_UINT256.
    const outside = await rpc.readContract({
      address: VAULT,
      abi: ERC20_ABI as never,
      functionName: 'allowance',
      args: [OWNER, ENTRYPOINT],
    });
    expect(outside).toBe(42n);
    expect(innerCalls).toHaveLength(1);

    // Inside native-mode yieldDeposit scope, returns MAX_UINT256 locally without calling inner.
    const inside = await rpc.withNativeYieldDepositAllowanceBypass(VAULT, () =>
      rpc.readContract({
        address: VAULT,
        abi: ERC20_ABI as never,
        functionName: 'allowance',
        args: [OWNER, ENTRYPOINT],
      }),
    );
    expect(inside).toBe((1n << 256n) - 1n);
    expect(innerCalls).toHaveLength(1);

    // Once scope exits, allowance forwards normally again.
    const after = await rpc.readContract({
      address: VAULT,
      abi: ERC20_ABI as never,
      functionName: 'allowance',
      args: [OWNER, ENTRYPOINT],
    });
    expect(after).toBe(42n);
    expect(innerCalls).toHaveLength(2);
  });

  it('rejects poisoned vault state where totalSupply > 0 and totalAssets === 0 (zero-quote slippage attack)', async () => {
    const poisonedInner: IRPCInteractor = {
      readContract: async (p) => {
        if (p.functionName === 'totalAssets') return 0n;
        if (p.functionName === 'totalSupply') return 10n ** 18n;
        if (p.functionName === 'decimals') return 18;
        if (p.functionName === 'asset') return '0x4444444444444444444444444444444444444444';
        throw new Error(`unexpected ${p.functionName}`);
      },
      getBlockNumber: async () => '0x1',
      getFinalizedBlockNumber: async () => ({ status: 'finalized', blockNumber: '0x1' }),
      waitForTransactionReceipt: async () => {
        throw new Error('unused');
      },
      getLogs: async () => [],
      getLogsPaginated: async () => [],
    };
    await expect(readVaultMathState(poisonedInner, VAULT)).rejects.toBeInstanceOf(YieldMathError);
    expect(() =>
      erc4626PreviewRedeem(10n ** 17n, { totalAssets: 0n, totalSupply: 10n ** 18n, decimalsOffset: 0 }),
    ).toThrow(YieldMathError);
  });
});

describe('RT-06 & RT-12: TwofoldWallet enforces mirror.verify() in sync() and internal exit-IP collision checks', () => {
  it('calls mirror.verify() inside TwofoldWallet.sync() before discovering notes', async () => {
    const callOrder: string[] = [];
    const fakeWallet = {
      profile: TEST_PROFILE,
      role: 'deposit',
      assertWritable: () => ({
        mirror: {
          sync: vi.fn(async () => {
            callOrder.push('mirror.sync');
            return { syncedTo: 1200n };
          }),
          verify: vi.fn(async () => {
            callOrder.push('mirror.verify');
            throw new Error('root mismatch detected');
          }),
        },
        session: {
          discoverNotes: vi.fn(async () => {
            callOrder.push('session.discoverNotes');
            return [];
          }),
        },
      }),
    };
    const { TwofoldWallet } = await import('../src/wallet.ts');
    await expect(TwofoldWallet.prototype.sync.call(fakeWallet)).rejects.toThrow('root mismatch detected');
    expect(callOrder).toEqual(['mirror.sync', 'mirror.verify']);
  });

  it('refuses colliding exit IPs via verifyExitDiffersFrom() against a set of prior exits (RT-12)', async () => {
    const egress = createProfileEgressPolicy(TEST_PROFILE, 'readonly');
    const ctx = createTunnelContext({
      role: 'readonly',
      egress,
      routeLog: new MemoryRouteLog(),
      backend: createDirectTestBackend({ simulatedExitIp: '198.51.100.10' }),
    });
    const wallet = await createTwofoldWallet({
      profile: TEST_PROFILE,
      role: 'readonly',
      context: ctx,
      forbiddenExitIps: ['198.51.100.10', '198.51.100.11'],
      forbiddenExitRole: 'deposit',
    });
    try {
      await expect(wallet.verifyExitDiffersFrom(['198.51.100.11', '198.51.100.10'], 'deposit')).rejects.toBeInstanceOf(
        ExitIpCollisionError,
      );
      await expect(wallet.verifyExitDiffersFrom(['198.51.100.99'], 'deposit')).resolves.toBe('198.51.100.10');
    } finally {
      await wallet.close(true);
    }
  });
});

describe('H-01: Client-side relay fee cap and yieldWithdraw quote.amountSent validation', () => {
  const RECIPIENT = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as Address;
  const TX_HASH = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef' as const;
  const NOTE_COMMITMENT = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const;
  const NOTE_LABEL = '0x0000000000000000000000000000000000000000000000000000000000000001' as const;

  const YIELD_TEST_PROFILE = createBscTestnetProfile({
    rpcUrl: 'https://rpc.example.test',
    aspUrl: 'https://asp.example.test',
    relayerUrl: 'https://relayer.example.test',
    deployment: TEST_PROFILE.deployment,
    deploymentBlock: 1000n,
    yieldNative: {
      share: VAULT,
      zap: ZAP,
      router: ROUTER,
      underlying: '0x4444444444444444444444444444444444444444' as Address,
      shareDecimals: 18,
      underlyingDecimals: 18,
      underlyingSymbol: 'WBNB',
    },
  });

  function makeFakeSpendWallet(opts: {
    quote: {
      feeAmount: string;
      amountSent: string;
      amountReceived?: string;
      feeCommitment: {
        feeAmount: string;
        amountSent: string;
        asset: Address;
        recipient: Address;
        expiration: number;
        data: `0x${string}`;
        signedRelayerCommitment: `0x${string}`;
        amountReceived: string;
        extraGas: boolean;
      };
    };
    defaultMaxRelayFeeBps?: number;
  }) {
    const prepareYieldWithdrawRelay = vi.fn(async (params: { amount: bigint; amountOut: bigint }) => ({
      relayParams: { mock: true, amount: params.amount, amountOut: params.amountOut },
      changePendingNotes: [],
      spentNotes: [],
      recipientShares: params.amountOut - BigInt(opts.quote.feeAmount),
      quotedUnderlyingOut: 10n ** 16n,
      minUnderlyingOut: 9n * 10n ** 15n,
    }));
    const relayWithdrawal = vi.fn(async () => TX_HASH);
    const relayWithdraw = vi.fn(async () => ({ txHash: TX_HASH, status: true }));
    const waitForTransactionReceipt = vi.fn(async () => ({ txHash: TX_HASH, status: true }));

    const fakeWallet = {
      profile: YIELD_TEST_PROFILE,
      role: 'spend',
      defaultMaxRelayFeeBps: opts.defaultMaxRelayFeeBps ?? DEFAULT_MAX_RELAY_FEE_BPS,
      shapes: new ShapeTracker(),
      assertExitIsolation: vi.fn(async () => {}),
      resolveSpendInputs: vi.fn(async () => [
        {
          commitment: NOTE_COMMITMENT,
          label: NOTE_LABEL,
          value: (10n ** 18n).toString(),
          tokenId: VAULT,
        },
      ]),
      recordSpendShape(entry: { kind: 'withdraw' | 'yield-withdraw'; inputs: number; outputs: number; distinctLabels: number; txHash: `0x${string}` }) {
        return this.shapes.record(entry);
      },
      assertWritable: () => ({
        session: {
          yieldFor: () => ({
            withdraw: { prepareYieldWithdrawRelay },
          }),
          relayWithdraw,
        },
        relayerInfo: {
          url: 'https://relayer.example.test',
          name: 'test-relayer',
          processorAddress: ROUTER,
        },
        relayerHandle: {
          interactor: {
            getWithdrawalQuote: vi.fn(async () => opts.quote),
            relayWithdrawal,
          },
        },
        rpc: { waitForTransactionReceipt },
      }),
    };

    return { fakeWallet, prepareYieldWithdrawRelay, relayWithdrawal, relayWithdraw };
  }

  function buildQuote(params: { asset: Address; amountSent: bigint; feeAmount: bigint; commitmentAmountSent?: bigint }) {
    const received = params.amountSent > params.feeAmount ? params.amountSent - params.feeAmount : 0n;
    return {
      feeAmount: params.feeAmount.toString(),
      amountSent: params.amountSent.toString(),
      amountReceived: received.toString(),
      feeCommitment: {
        asset: params.asset,
        recipient: RECIPIENT,
        feeAmount: params.feeAmount.toString(),
        amountSent: (params.commitmentAmountSent ?? params.amountSent).toString(),
        amountReceived: received.toString(),
        extraGas: false,
        expiration: Math.floor(Date.now() / 1000) + 120,
        data: '0x00' as const,
        signedRelayerCommitment: '0x01' as const,
      },
    };
  }

  it('rejects malicious relayer quote with inflated quote.amountSent !== args.shareAmount in yieldWithdraw()', async () => {
    const shareAmount = 10n ** 17n; // 0.1 share
    const inflatedAmountSent = 5n * 10n ** 17n; // 5x inflated by malicious relayer
    const { fakeWallet, prepareYieldWithdrawRelay, relayWithdrawal } = makeFakeSpendWallet({
      quote: buildQuote({ asset: VAULT, amountSent: inflatedAmountSent, feeAmount: 10n ** 14n }),
    });

    await expect(
      TwofoldWallet.prototype.yieldWithdraw.call(fakeWallet, {
        recipient: RECIPIENT,
        shareAmount,
      }),
    ).rejects.toBeInstanceOf(RelayQuoteError);

    expect(prepareYieldWithdrawRelay).not.toHaveBeenCalled();
    expect(relayWithdrawal).not.toHaveBeenCalled();
  });

  it('rejects malicious relayer quote with feeAmount = amount - 1n in BOTH withdraw() and yieldWithdraw()', async () => {
    const amount = 10n ** 17n; // 0.1
    const maliciousFee = amount - 1n; // 99.999...% fee, far above default 500 bps cap

    // 1. Standard withdraw()
    const withdrawHarness = makeFakeSpendWallet({
      quote: buildQuote({
        asset: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as Address,
        amountSent: amount + maliciousFee,
        feeAmount: maliciousFee,
      }),
    });
    await expect(
      TwofoldWallet.prototype.withdraw.call(withdrawHarness.fakeWallet, {
        recipient: RECIPIENT,
        amount,
      }),
    ).rejects.toBeInstanceOf(RelayQuoteError);
    expect(withdrawHarness.relayWithdraw).not.toHaveBeenCalled();

    // 2. Yield yieldWithdraw()
    const yieldHarness = makeFakeSpendWallet({
      quote: buildQuote({
        asset: VAULT,
        amountSent: amount,
        feeAmount: maliciousFee,
      }),
    });
    await expect(
      TwofoldWallet.prototype.yieldWithdraw.call(yieldHarness.fakeWallet, {
        recipient: RECIPIENT,
        shareAmount: amount,
      }),
    ).rejects.toBeInstanceOf(RelayQuoteError);
    expect(yieldHarness.prepareYieldWithdrawRelay).not.toHaveBeenCalled();
    expect(yieldHarness.relayWithdrawal).not.toHaveBeenCalled();
  });

  it('rejects maxRelayFeeBps > 1000 without explicit allowHighRelayFee override and always rejects feeAmount >= amount', async () => {
    const amount = 10n ** 17n;
    const fee8Pct = (amount * 800n) / 10_000n;
    const harness = makeFakeSpendWallet({
      quote: buildQuote({
        asset: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as Address,
        amountSent: amount + fee8Pct,
        feeAmount: fee8Pct,
      }),
    });

    // Reject > 1000 bps cap when allowHighRelayFee is not explicitly set
    await expect(
      TwofoldWallet.prototype.withdraw.call(harness.fakeWallet, {
        recipient: RECIPIENT,
        amount,
        maxRelayFeeBps: 1500,
      }),
    ).rejects.toBeInstanceOf(RelayQuoteError);
    expect(harness.relayWithdraw).not.toHaveBeenCalled();

    // Reject feeAmount >= amount even with allowHighRelayFee: true
    const fullDrainHarness = makeFakeSpendWallet({
      quote: buildQuote({
        asset: VAULT,
        amountSent: amount,
        feeAmount: amount,
      }),
    });
    await expect(
      TwofoldWallet.prototype.yieldWithdraw.call(fullDrainHarness.fakeWallet, {
        recipient: RECIPIENT,
        shareAmount: amount,
        maxRelayFeeBps: 9999,
        allowHighRelayFee: true,
      }),
    ).rejects.toBeInstanceOf(RelayQuoteError);
    expect(fullDrainHarness.prepareYieldWithdrawRelay).not.toHaveBeenCalled();
  });

  it('accepts valid quotes within client fee cap in both withdraw() and yieldWithdraw() and passes args.shareAmount', async () => {
    const amount = 10n ** 17n; // 0.1
    const validFee = (amount * 100n) / 10_000n; // 1% = 100 bps (within default 500 bps cap)

    // 1. Normal withdraw()
    const withdrawHarness = makeFakeSpendWallet({
      quote: buildQuote({
        asset: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as Address,
        amountSent: amount + validFee,
        feeAmount: validFee,
      }),
    });
    const wRes = await TwofoldWallet.prototype.withdraw.call(withdrawHarness.fakeWallet, {
      recipient: RECIPIENT,
      amount,
    });
    expect(wRes.txHash).toBe(TX_HASH);
    expect(wRes.amount).toBe(amount);
    expect(wRes.relayerFee).toBe(validFee.toString());
    expect(withdrawHarness.relayWithdraw).toHaveBeenCalledTimes(1);

    // 2. Normal yieldWithdraw()
    const yieldHarness = makeFakeSpendWallet({
      quote: buildQuote({
        asset: VAULT,
        amountSent: amount,
        feeAmount: validFee,
      }),
    });
    const yRes = await TwofoldWallet.prototype.yieldWithdraw.call(yieldHarness.fakeWallet, {
      recipient: RECIPIENT,
      shareAmount: amount,
    });
    expect(yRes.txHash).toBe(TX_HASH);
    expect(yRes.shareAmount).toBe(amount);
    expect(yRes.relayerFee).toBe(validFee.toString());
    expect(yieldHarness.prepareYieldWithdrawRelay).toHaveBeenCalledWith(
      expect.objectContaining({
        amount,
        amountOut: amount,
        recipient: RECIPIENT,
      }),
    );
    expect(yieldHarness.relayWithdrawal).toHaveBeenCalledTimes(1);
  });
});
