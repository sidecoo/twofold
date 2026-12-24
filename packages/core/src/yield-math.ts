// Local computation of ERC-4626 (PPYieldToken), PPYieldTokenZap and PPRouter amount-bearing views.
// Every value is derived exclusively from argument-free global contract reads (totalAssets,
// totalSupply, decimals, asset, VAULT, ENTRYPOINT) plus the manifest-allowed public config read
// Entrypoint.assets(vault). No amount ever leaves the device in an eth_call.
//
// Rounding matches OpenZeppelin ERC4626 + FeeCalculator.sol + PPYieldTokenZap.sol + PPRouter.sol:
//   - previewDeposit(assets)   = mulDivFloor(assets, totalSupply + 10^offset, totalAssets + 1)
//   - previewMint(shares)      = mulDivCeil(shares, totalAssets + 1, totalSupply + 10^offset)
//   - previewRedeem(shares)    = mulDivFloor(shares, totalAssets + 1, totalSupply + 10^offset)
//   - previewWithdraw(assets)  = mulDivCeil(assets, totalSupply + 10^offset, totalAssets + 1)
//   - FeeCalculator.calcFee(v, bps) = (v * bps) / 10_000 (floor)
//   - PPYieldTokenZap.quoteBuy(shares) = previewMint(shares) + 2 (_SUPPLY_ROUNDING_BUFFER)
//   - PPRouter.quote(value) = [quoteBuy(value + fee), value + fee]
//   - PPRouter.quoteWithdraw(shares) = previewRedeem(shares)
import {
  type Address,
  type DecodedEventLog,
  type FinalizedBlockResult,
  type GetLogsParams,
  type Hex as SdkHex,
  type IRPCInteractor,
  type ReadContractParams,
  type TxReceipt,
} from '@0xbow/privacy-pools-v2-sdk';
import { getAbiItem, parseAbi, toFunctionSelector, type Abi, type AbiFunction, type Hex } from 'viem';
import { YieldMathError } from './errors.ts';

/** FeeCalculator.MAX_FEE_BPS = 10_000. */
export const MAX_FEE_BPS = 10_000n;
/** PPYieldTokenZap._SUPPLY_ROUNDING_BUFFER = 2 wei. */
export const SUPPLY_ROUNDING_BUFFER = 2n;

export function mulDivFloor(x: bigint, y: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new YieldMathError('mulDivFloor: non-positive denominator');
  if (x < 0n || y < 0n) throw new YieldMathError('mulDivFloor: negative operand');
  return (x * y) / denominator;
}

export function mulDivCeil(x: bigint, y: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new YieldMathError('mulDivCeil: non-positive denominator');
  if (x < 0n || y < 0n) throw new YieldMathError('mulDivCeil: negative operand');
  const prod = x * y;
  if (prod === 0n) return 0n;
  return (prod + denominator - 1n) / denominator;
}

export interface VaultMathState {
  totalAssets: bigint;
  totalSupply: bigint;
  /** ERC-4626 decimals offset: PPYieldToken fixes this to `18 - aToken.decimals()` = `vault.decimals() - asset.decimals()`. */
  decimalsOffset: number;
}

export function calcVettingFee(value: bigint, vettingFeeBps: bigint): bigint {
  if (value < 0n || vettingFeeBps < 0n) throw new YieldMathError('calcVettingFee: negative operand');
  return (value * vettingFeeBps) / MAX_FEE_BPS;
}

function virtualShares(decimalsOffset: number): bigint {
  if (!Number.isInteger(decimalsOffset) || decimalsOffset < 0 || decimalsOffset > 18) {
    throw new YieldMathError(`invalid ERC-4626 decimalsOffset: ${decimalsOffset}`);
  }
  return 10n ** BigInt(decimalsOffset);
}

export function erc4626PreviewDeposit(assets: bigint, s: VaultMathState): bigint {
  return mulDivFloor(assets, s.totalSupply + virtualShares(s.decimalsOffset), s.totalAssets + 1n);
}

export function erc4626PreviewMint(shares: bigint, s: VaultMathState): bigint {
  return mulDivCeil(shares, s.totalAssets + 1n, s.totalSupply + virtualShares(s.decimalsOffset));
}

export function erc4626PreviewRedeem(shares: bigint, s: VaultMathState): bigint {
  if (shares > 0n && s.totalSupply > 0n && s.totalAssets === 0n) {
    throw new YieldMathError('vault state invariant violated: positive totalSupply with zero totalAssets');
  }
  return mulDivFloor(shares, s.totalAssets + 1n, s.totalSupply + virtualShares(s.decimalsOffset));
}

export function erc4626PreviewWithdraw(assets: bigint, s: VaultMathState): bigint {
  return mulDivCeil(assets, s.totalSupply + virtualShares(s.decimalsOffset), s.totalAssets + 1n);
}

export function zapQuoteBuy(shares: bigint, s: VaultMathState): bigint {
  return erc4626PreviewMint(shares, s) + SUPPLY_ROUNDING_BUFFER;
}

export function routerQuote(value: bigint, vettingFeeBps: bigint, s: VaultMathState): { underlyingNeeded: bigint; total: bigint } {
  const total = value + calcVettingFee(value, vettingFeeBps);
  const underlyingNeeded = zapQuoteBuy(total, s);
  return { underlyingNeeded, total };
}

export function routerQuoteWithdraw(shares: bigint, s: VaultMathState): bigint {
  return erc4626PreviewRedeem(shares, s);
}

// Global, argument-free ABIs (and Entrypoint.assets(address), which is in the egress manifest).
const GLOBAL_VAULT_ABI = parseAbi([
  'function totalAssets() view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function asset() view returns (address)',
]);

const GLOBAL_ROUTER_ABI = parseAbi([
  'function VAULT() view returns (address)',
  'function ENTRYPOINT() view returns (address)',
]);

const ENTRYPOINT_ASSETS_ABI = parseAbi([
  'function assets(address _asset) view returns ((bool enabled, uint256 minAmount, uint256 vettingFeeBPS, uint256 maxRelayFee))',
]);

const SELECTOR_PREVIEW_DEPOSIT = toFunctionSelector('function previewDeposit(uint256)').toLowerCase();
const SELECTOR_PREVIEW_MINT = toFunctionSelector('function previewMint(uint256)').toLowerCase();
const SELECTOR_PREVIEW_REDEEM = toFunctionSelector('function previewRedeem(uint256)').toLowerCase();
const SELECTOR_PREVIEW_WITHDRAW = toFunctionSelector('function previewWithdraw(uint256)').toLowerCase();
const SELECTOR_QUOTE = toFunctionSelector('function quote(uint256)').toLowerCase();
const SELECTOR_QUOTE_WITHDRAW = toFunctionSelector('function quoteWithdraw(uint256)').toLowerCase();
const SELECTOR_QUOTE_BUY = toFunctionSelector('function quoteBuy(uint256)').toLowerCase();
const SELECTOR_ALLOWANCE = toFunctionSelector('function allowance(address,address)').toLowerCase();
const MAX_UINT256 = (1n << 256n) - 1n;

export const LOCAL_YIELD_SELECTORS: ReadonlySet<string> = new Set([
  SELECTOR_PREVIEW_DEPOSIT,
  SELECTOR_PREVIEW_MINT,
  SELECTOR_PREVIEW_REDEEM,
  SELECTOR_PREVIEW_WITHDRAW,
  SELECTOR_QUOTE,
  SELECTOR_QUOTE_WITHDRAW,
  SELECTOR_QUOTE_BUY,
]);

export interface YieldContractsConfig {
  vault: Address;
  router: Address;
  zap: Address;
  entrypoint: Address;
}

/**
 * Fetches live global vault math state via argument-free reads only.
 */
export async function readVaultMathState(rpc: IRPCInteractor, vault: Address): Promise<VaultMathState> {
  const [totalAssets, totalSupply, shareDecimals, aToken] = await Promise.all([
    rpc.readContract({ address: vault, abi: GLOBAL_VAULT_ABI as never, functionName: 'totalAssets' }) as Promise<bigint>,
    rpc.readContract({ address: vault, abi: GLOBAL_VAULT_ABI as never, functionName: 'totalSupply' }) as Promise<bigint>,
    rpc.readContract({ address: vault, abi: GLOBAL_VAULT_ABI as never, functionName: 'decimals' }) as Promise<number | bigint>,
    rpc.readContract({ address: vault, abi: GLOBAL_VAULT_ABI as never, functionName: 'asset' }) as Promise<Address>,
  ]);
  const aTokenDecimals = (await rpc.readContract({
    address: aToken,
    abi: GLOBAL_VAULT_ABI as never,
    functionName: 'decimals',
  })) as number | bigint;
  const decimalsOffset = Number(shareDecimals) - Number(aTokenDecimals);
  if (!Number.isInteger(decimalsOffset) || decimalsOffset < 0 || decimalsOffset > 18) {
    throw new YieldMathError(`invalid vault decimalsOffset (${decimalsOffset})`);
  }
  const assets = BigInt(totalAssets);
  const supply = BigInt(totalSupply);
  if (assets < 0n || supply < 0n) {
    throw new YieldMathError('vault returned negative totalAssets or totalSupply');
  }
  if (supply > 0n && assets === 0n) {
    throw new YieldMathError('vault state invariant violated: positive totalSupply with zero totalAssets (refusing zero-quote slippage)');
  }
  return {
    totalAssets: assets,
    totalSupply: supply,
    decimalsOffset,
  };
}

export async function readVettingFeeBps(rpc: IRPCInteractor, entrypoint: Address, asset: Address): Promise<bigint> {
  const cfg = (await rpc.readContract({
    address: entrypoint,
    abi: ENTRYPOINT_ASSETS_ABI as never,
    functionName: 'assets',
    args: [asset],
  })) as { vettingFeeBPS?: bigint } | readonly unknown[];
  if (Array.isArray(cfg)) return BigInt(cfg[2] as bigint);
  return BigInt((cfg as { vettingFeeBPS: bigint }).vettingFeeBPS);
}

function findAbiFunction(params: ReadContractParams): AbiFunction | undefined {
  const abi = params.abi as unknown as Abi;
  const candidates = abi.filter((e): e is AbiFunction => e.type === 'function' && e.name === params.functionName);
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0]!;
  return getAbiItem({ abi, name: params.functionName, args: (params.args ?? []) as unknown[] } as never) as AbiFunction | undefined;
}

/**
 * Wraps `mirror.rpcInteractor()` so every amount-bearing yield read (`previewDeposit`, `previewMint`,
 * `previewRedeem`, `previewWithdraw`, `quote`, `quoteWithdraw`, `quoteBuy`) is answered locally from
 * global reads with the contracts' exact rounding. Nothing carrying a user amount goes upstream.
 */
export class YieldLocalRpcInteractor implements IRPCInteractor {
  private readonly vaults = new Map<string, YieldContractsConfig>();
  private readonly routers = new Map<string, YieldContractsConfig>();
  private readonly zaps = new Map<string, YieldContractsConfig>();
  private readonly routerMetaCache = new Map<string, { vault: Address; entrypoint: Address }>();
  private readonly nativeYieldBypassDepth = new Map<string, number>();
  private readonly erc20UnderlyingBypassDepth = new Map<string, number>();

  constructor(
    private readonly inner: IRPCInteractor,
    yieldDeployments: readonly YieldContractsConfig[] = [],
  ) {
    for (const y of yieldDeployments) {
      this.registerYieldDeployment(y);
    }
  }

  /**
   * Scopes the local `ppShare.allowance(owner, entrypoint) -> MAX_UINT256` bypass strictly to
   * native-mode `yieldDeposit()` preparation (where PPRouter funds and approves Entrypoint itself),
   * so direct ERC-20 `ppShare` deposits still run normal allowance checks (RT-08).
   */
  async withNativeYieldDepositAllowanceBypass<T>(vault: Address, work: () => Promise<T>): Promise<T> {
    const key = vault.toLowerCase();
    this.nativeYieldBypassDepth.set(key, (this.nativeYieldBypassDepth.get(key) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const next = (this.nativeYieldBypassDepth.get(key) ?? 1) - 1;
      if (next <= 0) this.nativeYieldBypassDepth.delete(key);
      else this.nativeYieldBypassDepth.set(key, next);
    }
  }

  /**
   * Scopes zero-targeted-RPC allowance answers strictly to ERC-20 `yieldDeposit()` preparation
   * (e.g. BSC Mainnet `USDT -> ppUSDT` via `PPRouter`):
   * - `ppShare.allowance(owner, entrypoint) -> MAX_UINT256` (PPRouter mints & approves Entrypoint itself)
   * - `underlying.allowance(owner, router) -> 0n` (emits an exact-amount `approve(router, maxUnderlyingIn)` tx without leaking `allowance(owner, router)` upstream)
   */
  async withErc20YieldDepositAllowanceBypass<T>(
    vault: Address,
    underlying: Address,
    router: Address,
    work: () => Promise<T>,
  ): Promise<T> {
    const vKey = vault.toLowerCase();
    const uKey = `${underlying.toLowerCase()}:${router.toLowerCase()}`;
    this.nativeYieldBypassDepth.set(vKey, (this.nativeYieldBypassDepth.get(vKey) ?? 0) + 1);
    this.erc20UnderlyingBypassDepth.set(uKey, (this.erc20UnderlyingBypassDepth.get(uKey) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const vNext = (this.nativeYieldBypassDepth.get(vKey) ?? 1) - 1;
      if (vNext <= 0) this.nativeYieldBypassDepth.delete(vKey);
      else this.nativeYieldBypassDepth.set(vKey, vNext);
      const uNext = (this.erc20UnderlyingBypassDepth.get(uKey) ?? 1) - 1;
      if (uNext <= 0) this.erc20UnderlyingBypassDepth.delete(uKey);
      else this.erc20UnderlyingBypassDepth.set(uKey, uNext);
    }
  }

  registerYieldDeployment(y: YieldContractsConfig): void {
    this.vaults.set(y.vault.toLowerCase(), y);
    this.routers.set(y.router.toLowerCase(), y);
    this.zaps.set(y.zap.toLowerCase(), y);
  }

  private async resolveRouterMeta(router: Address): Promise<{ vault: Address; entrypoint: Address }> {
    const key = router.toLowerCase();
    const known = this.routers.get(key);
    if (known) return { vault: known.vault, entrypoint: known.entrypoint };
    const cached = this.routerMetaCache.get(key);
    if (cached) return cached;
    const [vault, entrypoint] = await Promise.all([
      this.inner.readContract({ address: router, abi: GLOBAL_ROUTER_ABI as never, functionName: 'VAULT' }) as Promise<Address>,
      this.inner.readContract({ address: router, abi: GLOBAL_ROUTER_ABI as never, functionName: 'ENTRYPOINT' }) as Promise<Address>,
    ]);
    const meta = { vault, entrypoint };
    this.routerMetaCache.set(key, meta);
    return meta;
  }

  async readContract(params: ReadContractParams): Promise<unknown> {
    const fn = findAbiFunction(params);
    if (!fn) return this.inner.readContract(params);
    const selector = toFunctionSelector(fn).toLowerCase() as Hex;
    const args = (params.args ?? []) as unknown[];
    const addr = params.address as Address;
    const addrLow = addr.toLowerCase();

    // Only answer ppShare / underlying allowances locally while inside scoped yieldDeposit().
    if (selector === SELECTOR_ALLOWANCE) {
      const cfg = this.vaults.get(addrLow);
      const spender = typeof args[1] === 'string' ? args[1].toLowerCase() : '';
      if (cfg && spender === cfg.entrypoint.toLowerCase() && (this.nativeYieldBypassDepth.get(addrLow) ?? 0) > 0) {
        return MAX_UINT256;
      }
      if (spender && (this.erc20UnderlyingBypassDepth.get(`${addrLow}:${spender}`) ?? 0) > 0) {
        return 0n;
      }
      return this.inner.readContract(params);
    }

    if (!LOCAL_YIELD_SELECTORS.has(selector)) {
      return this.inner.readContract(params);
    }

    const amount = BigInt(args[0] as bigint | string | number);

    if (
      selector === SELECTOR_PREVIEW_DEPOSIT ||
      selector === SELECTOR_PREVIEW_MINT ||
      selector === SELECTOR_PREVIEW_REDEEM ||
      selector === SELECTOR_PREVIEW_WITHDRAW
    ) {
      const state = await readVaultMathState(this.inner, addr);
      if (selector === SELECTOR_PREVIEW_DEPOSIT) return erc4626PreviewDeposit(amount, state);
      if (selector === SELECTOR_PREVIEW_MINT) return erc4626PreviewMint(amount, state);
      if (selector === SELECTOR_PREVIEW_REDEEM) return erc4626PreviewRedeem(amount, state);
      return erc4626PreviewWithdraw(amount, state);
    }

    if (selector === SELECTOR_QUOTE) {
      const meta = await this.resolveRouterMeta(addr);
      const [state, vettingFeeBps] = await Promise.all([
        readVaultMathState(this.inner, meta.vault),
        readVettingFeeBps(this.inner, meta.entrypoint, meta.vault),
      ]);
      const { underlyingNeeded, total } = routerQuote(amount, vettingFeeBps, state);
      return [underlyingNeeded, total] as readonly [bigint, bigint];
    }

    if (selector === SELECTOR_QUOTE_WITHDRAW) {
      const meta = await this.resolveRouterMeta(addr);
      const state = await readVaultMathState(this.inner, meta.vault);
      return routerQuoteWithdraw(amount, state);
    }

    if (selector === SELECTOR_QUOTE_BUY) {
      const cfg = this.zaps.get(addrLow);
      const vault = cfg
        ? cfg.vault
        : ((await this.inner.readContract({
            address: addr,
            abi: GLOBAL_ROUTER_ABI as never,
            functionName: 'VAULT',
          })) as Address);
      const state = await readVaultMathState(this.inner, vault);
      return zapQuoteBuy(amount, state);
    }

    return this.inner.readContract(params);
  }

  getBlockNumber(): Promise<SdkHex> {
    return this.inner.getBlockNumber();
  }

  getFinalizedBlockNumber(): Promise<FinalizedBlockResult> {
    return this.inner.getFinalizedBlockNumber();
  }

  waitForTransactionReceipt(hash: SdkHex): Promise<TxReceipt> {
    return this.inner.waitForTransactionReceipt(hash);
  }

  getLogs(params: GetLogsParams): Promise<DecodedEventLog[]> {
    return this.inner.getLogs(params);
  }

  getLogsPaginated(params: GetLogsParams): Promise<DecodedEventLog[]> {
    return this.inner.getLogsPaginated(params);
  }
}
