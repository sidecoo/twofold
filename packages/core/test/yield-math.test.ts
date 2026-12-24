import { describe, expect, it } from 'vitest';
import { parseAbi, toFunctionSelector, type Hex } from 'viem';
import type { Address, IRPCInteractor, ReadContractParams } from '@0xbow/privacy-pools-v2-sdk';
import {
  LOCAL_YIELD_SELECTORS,
  SUPPLY_ROUNDING_BUFFER,
  YieldLocalRpcInteractor,
  calcVettingFee,
  erc4626PreviewDeposit,
  erc4626PreviewMint,
  erc4626PreviewRedeem,
  erc4626PreviewWithdraw,
  mulDivCeil,
  mulDivFloor,
  routerQuote,
  routerQuoteWithdraw,
  zapQuoteBuy,
  type VaultMathState,
} from '../src/yield-math.ts';

const VAULT = '0x3406996c6D760B6725cd13D769B3ff168Ccdfa37' as Address;
const ROUTER = '0xBa0Add24bcc1cE96d00cC2239Dac973455eE90aC' as Address;
const ZAP = '0x3d930f5c6cD0F1A834574A74a5b8D303915ce03B' as Address;
const ENTRYPOINT = '0x03Fd87856Ee08E65852182877f667586E392bF6B' as Address;
const ATOKEN = '0x1111111111111111111111111111111111111111' as Address;

describe('yield local math (exact ERC-4626 + FeeCalculator + Zap + PPRouter rounding)', () => {
  it('matches floor and ceil mulDiv boundary cases', () => {
    expect(mulDivFloor(7n, 3n, 4n)).toBe(5n);
    expect(mulDivCeil(7n, 3n, 4n)).toBe(6n);
    expect(mulDivCeil(8n, 3n, 4n)).toBe(6n);
    expect(mulDivCeil(0n, 100n, 7n)).toBe(0n);
  });

  it('matches 1:1 native-mode vault (offset 0, 18-decimal aToken)', () => {
    const state: VaultMathState = { totalAssets: 10n ** 18n, totalSupply: 10n ** 18n, decimalsOffset: 0 };
    const x = 50_000_000_000_000_000n; // 0.05 BNB
    expect(erc4626PreviewDeposit(x, state)).toBe(x);
    expect(erc4626PreviewRedeem(x, state)).toBe(x);
    expect(erc4626PreviewMint(x, state)).toBe(x);
    expect(erc4626PreviewWithdraw(x, state)).toBe(x);
    expect(zapQuoteBuy(x, state)).toBe(x + SUPPLY_ROUNDING_BUFFER);
  });

  it('rounds asymmetrically when exchange rate drifts above 1:1 (accrued yield)', () => {
    // 1.0731... assets per share; offset = 12 (6-decimal USDC -> 18-decimal ppUSDC)
    const state: VaultMathState = {
      totalAssets: 1_073_123_456n,
      totalSupply: 1_000_000_000_000_000_000_000n,
      decimalsOffset: 12,
    };
    const shares = 123_456_789_012_345_678n;
    const redeemFloor = erc4626PreviewRedeem(shares, state);
    const mintCeil = erc4626PreviewMint(shares, state);
    expect(mintCeil).toBeGreaterThanOrEqual(redeemFloor);
    expect(mintCeil - redeemFloor).toBeLessThanOrEqual(1n);

    // PPRouter.quote with 25 bps vetting fee
    const fee = calcVettingFee(shares, 25n);
    expect(fee).toBe((shares * 25n) / 10_000n);
    const q = routerQuote(shares, 25n, state);
    expect(q.total).toBe(shares + fee);
    expect(q.underlyingNeeded).toBe(erc4626PreviewMint(q.total, state) + 2n);
    expect(routerQuoteWithdraw(shares, state)).toBe(redeemFloor);
  });
});

describe('YieldLocalRpcInteractor', () => {
  it('answers previewDeposit/previewRedeem/quote/quoteWithdraw locally using ONLY global upstream reads', async () => {
    const upstreamCalls: { address: string; functionName: string; args: unknown[]; selector: Hex }[] = [];
    const state = { totalAssets: 2_500_000_000_000_000_000n, totalSupply: 2_310_000_000_000_000_000n };
    const vettingFeeBps = 15n;

    const fakeInner: IRPCInteractor = {
      async readContract(params: ReadContractParams) {
        const fn = (params.abi as readonly { type: string; name?: string }[]).find(
          (i) => i.type === 'function' && i.name === params.functionName,
        );
        const selector = toFunctionSelector(fn as never).toLowerCase() as Hex;
        upstreamCalls.push({ address: params.address, functionName: params.functionName, args: [...(params.args ?? [])], selector });
        // Fail loudly if ANY amount-bearing selector reaches upstream!
        if (LOCAL_YIELD_SELECTORS.has(selector)) {
          throw new Error(`LEAK: amount-bearing selector ${selector} (${params.functionName}) reached upstream`);
        }
        switch (params.functionName) {
          case 'totalAssets':
            return state.totalAssets;
          case 'totalSupply':
            return state.totalSupply;
          case 'decimals':
            return 18;
          case 'asset':
            return ATOKEN;
          case 'VAULT':
            return VAULT;
          case 'ENTRYPOINT':
            return ENTRYPOINT;
          case 'assets':
            return { enabled: true, minAmount: 1n, vettingFeeBPS: vettingFeeBps, maxRelayFee: 0n };
          default:
            throw new Error(`unexpected upstream read: ${params.functionName}`);
        }
      },
      async getBlockNumber() {
        return '0x1';
      },
      async getFinalizedBlockNumber() {
        return { status: 'finalized', blockNumber: '0x1' };
      },
      async waitForTransactionReceipt() {
        throw new Error('unused');
      },
      async getLogs() {
        return [];
      },
      async getLogsPaginated() {
        return [];
      },
    };

    const interactor = new YieldLocalRpcInteractor(fakeInner, [
      { vault: VAULT, router: ROUTER, zap: ZAP, entrypoint: ENTRYPOINT },
    ]);

    const yieldAbi = parseAbi([
      'function previewDeposit(uint256 assets) view returns (uint256)',
      'function previewRedeem(uint256 shares) view returns (uint256)',
      'function quote(uint256 value) view returns (uint256 underlyingNeeded, uint256 total)',
      'function quoteWithdraw(uint256 shares) view returns (uint256)',
    ]);

    const secretAmount = 777_777_777_777_777_777n;
    const expectedState: VaultMathState = { ...state, decimalsOffset: 0 };

    const depShares = await interactor.readContract({
      address: VAULT,
      abi: yieldAbi as never,
      functionName: 'previewDeposit',
      args: [secretAmount],
    });
    expect(depShares).toBe(erc4626PreviewDeposit(secretAmount, expectedState));

    const redeemAssets = await interactor.readContract({
      address: VAULT,
      abi: yieldAbi as never,
      functionName: 'previewRedeem',
      args: [secretAmount],
    });
    expect(redeemAssets).toBe(erc4626PreviewRedeem(secretAmount, expectedState));

    const quoted = (await interactor.readContract({
      address: ROUTER,
      abi: yieldAbi as never,
      functionName: 'quote',
      args: [secretAmount],
    })) as readonly [bigint, bigint];
    const expectedQuote = routerQuote(secretAmount, vettingFeeBps, expectedState);
    expect(quoted[0]).toBe(expectedQuote.underlyingNeeded);
    expect(quoted[1]).toBe(expectedQuote.total);

    const qWithdraw = await interactor.readContract({
      address: ROUTER,
      abi: yieldAbi as never,
      functionName: 'quoteWithdraw',
      args: [secretAmount],
    });
    expect(qWithdraw).toBe(routerQuoteWithdraw(secretAmount, expectedState));

    // Assert zero upstream calls ever carried `secretAmount` or any local yield selector
    for (const c of upstreamCalls) {
      expect(LOCAL_YIELD_SELECTORS.has(c.selector)).toBe(false);
      expect(JSON.stringify(c.args, (_, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain(
        secretAmount.toString(),
      );
    }

    // Native-mode yield deposit triggers a redundant ppShare.allowance(owner, entrypoint) in SDK 1.1.0;
    // YieldLocalRpcInteractor answers it locally ONLY inside the scoped native yield deposit bypass (RT-08).
    const countBefore = upstreamCalls.length;
    const allowanceAbi = parseAbi(['function allowance(address owner, address spender) view returns (uint256)']);
    const allow = await interactor.withNativeYieldDepositAllowanceBypass(VAULT, () =>
      interactor.readContract({
        address: VAULT,
        abi: allowanceAbi as never,
        functionName: 'allowance',
        args: ['0x2222222222222222222222222222222222222222', ENTRYPOINT],
      }),
    );
    expect(allow).toBe((1n << 256n) - 1n);
    expect(upstreamCalls.length).toBe(countBefore);

    // ERC-20 yield deposit (e.g. BSC Mainnet USDT -> ppUSDT via PPRouter) answers both:
    // - ppShare.allowance(owner, entrypoint) -> MAX_UINT256 (PPRouter approves Entrypoint itself)
    // - underlying.allowance(owner, router) -> 0n (forces exact-amount approve without leaking allowance upstream)
    const UNDERLYING = '0x55d398326f99059fF775485246999027B3197955' as Address;
    const [shareAllow, underlyingAllow] = await interactor.withErc20YieldDepositAllowanceBypass(
      VAULT,
      UNDERLYING,
      ROUTER,
      async () => [
        await interactor.readContract({
          address: VAULT,
          abi: allowanceAbi as never,
          functionName: 'allowance',
          args: ['0x2222222222222222222222222222222222222222', ENTRYPOINT],
        }),
        await interactor.readContract({
          address: UNDERLYING,
          abi: allowanceAbi as never,
          functionName: 'allowance',
          args: ['0x2222222222222222222222222222222222222222', ROUTER],
        }),
      ],
    );
    expect(shareAllow).toBe((1n << 256n) - 1n);
    expect(underlyingAllow).toBe(0n);
    expect(upstreamCalls.length).toBe(countBefore);
  });
});
