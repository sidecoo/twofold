// Local swap calldata verification (SwapLocalRpcInteractor) + Chain-97 MockRouter quote provider.
//
// In default `@0xbow/privacy-pools-v2-sdk@1.1.0` wiring, `EvmSwapChainAdapter.extractEmbeddedRecipient()`
// sends an `eth_call` to `swapTarget.extractGenericSwapParameters(swapCalldata)` whose argument
// contains the user's swap recipient and amount. `MirrorRPCInteractor` rightly refuses that read
// (`UserSpecificReadRefused`). `SwapLocalRpcInteractor` decodes allowlisted local `MockRouter`
// calldata completely locally with 0 upstream RPC calls while continuing to fail closed for any
// unregistered swap target.
import {
  NATIVE_ASSET_ADDRESS,
  type Address,
  type DecodedEventLog,
  type FinalizedBlockResult,
  type GetLogsParams,
  type Hex as SdkHex,
  type IRPCInteractor,
  type ISwapQuoteProvider,
  type ReadContractParams,
  type SwapQuoteRequest,
  type SwapQuoteResult,
  type SwapStatusRequest,
  type SwapStatusResult,
  type TxReceipt,
} from '@0xbow/privacy-pools-v2-sdk';
import {
  decodeAbiParameters,
  encodeFunctionData,
  getAbiItem,
  toFunctionSelector,
  type Abi,
  type AbiFunction,
  type Hex,
} from 'viem';

export const MOCK_ROUTER_ABI = [
  {
    name: 'swapETHToERC20',
    type: 'function',
    stateMutability: 'payable',
    inputs: [
      { name: '_outputToken', type: 'address' },
      { name: '_recipient', type: 'address' },
    ],
    outputs: [],
  },
  {
    name: 'swapERC20ToERC20',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: '_inputToken', type: 'address' },
      { name: '_outputToken', type: 'address' },
      { name: '_amount', type: 'uint256' },
      { name: '_recipient', type: 'address' },
    ],
    outputs: [],
  },
  {
    name: 'swapERC20ToETH',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: '_inputToken', type: 'address' },
      { name: '_amount', type: 'uint256' },
      { name: '_recipient', type: 'address' },
    ],
    outputs: [],
  },
] as const;

const SEL_SWAP_ETH_TO_ERC20 = toFunctionSelector('function swapETHToERC20(address,address)').toLowerCase();
const SEL_SWAP_ERC20_TO_ERC20 = toFunctionSelector('function swapERC20ToERC20(address,address,uint256,address)').toLowerCase();
const SEL_SWAP_ERC20_TO_ETH = toFunctionSelector('function swapERC20ToETH(address,uint256,address)').toLowerCase();
export const SELECTOR_EXTRACT_GENERIC_SWAP_PARAMS = toFunctionSelector(
  'function extractGenericSwapParameters(bytes)',
).toLowerCase();

/** Canonical LiFi Diamond router approved on 0xbow BSC Mainnet RelaySwaps (0xd039…60a8). */
export const LIFI_DIAMOND_BSC_MAINNET = '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE' as Address;

const LIFI_SWAP_DATA_TUPLE = {
  type: 'tuple',
  components: [
    { name: 'callTo', type: 'address' },
    { name: 'approveTo', type: 'address' },
    { name: 'sendingAssetId', type: 'address' },
    { name: 'receivingAssetId', type: 'address' },
    { name: 'fromAmount', type: 'uint256' },
    { name: 'callData', type: 'bytes' },
    { name: 'requiresDeposit', type: 'bool' },
  ],
} as const;

const LIFI_SWAP_DATA_ARRAY = {
  type: 'tuple[]',
  components: LIFI_SWAP_DATA_TUPLE.components,
} as const;

const LIFI_SINGLE_SWAP_SELECTORS = new Map<string, string>([
  [
    toFunctionSelector(
      'function swapTokensSingleV3ERC20ToERC20(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool))',
    ).toLowerCase(),
    'swapTokensSingleV3ERC20ToERC20',
  ],
  [
    toFunctionSelector(
      'function swapTokensSingleV3ERC20ToNative(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool))',
    ).toLowerCase(),
    'swapTokensSingleV3ERC20ToNative',
  ],
  [
    toFunctionSelector(
      'function swapTokensSingleV3NativeToERC20(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool))',
    ).toLowerCase(),
    'swapTokensSingleV3NativeToERC20',
  ],
]);

const LIFI_MULTI_SWAP_SELECTORS = new Map<string, string>([
  [
    toFunctionSelector(
      'function swapTokensGeneric(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool)[])',
    ).toLowerCase(),
    'swapTokensGeneric',
  ],
  [
    toFunctionSelector(
      'function swapTokensMultipleV3ERC20ToERC20(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool)[])',
    ).toLowerCase(),
    'swapTokensMultipleV3ERC20ToERC20',
  ],
  [
    toFunctionSelector(
      'function swapTokensMultipleV3ERC20ToNative(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool)[])',
    ).toLowerCase(),
    'swapTokensMultipleV3ERC20ToNative',
  ],
  [
    toFunctionSelector(
      'function swapTokensMultipleV3NativeToERC20(bytes32,string,string,address,uint256,(address,address,address,address,uint256,bytes,bool)[])',
    ).toLowerCase(),
    'swapTokensMultipleV3NativeToERC20',
  ],
]);

export interface DecodedLiFiGenericSwapCalldata {
  readonly fn: string;
  readonly sendingAssetId: Address;
  readonly amount: bigint;
  readonly receiver: Address;
  readonly receivingAssetId: Address;
  readonly receivingAmount: bigint;
}

/**
 * Pure local equivalent of LiFi Diamond's `CalldataVerificationFacet.extractGenericSwapParameters(bytes)`.
 * Decodes all 7 `GenericSwapFacet` / `GenericSwapFacetV3` selectors completely on-device so
 * `EvmSwapChainAdapter.extractEmbeddedRecipient()` emits 0 targeted RPC calls on BSC Mainnet.
 */
export function decodeLiFiGenericSwapCalldata(data: Hex): DecodedLiFiGenericSwapCalldata {
  if (typeof data !== 'string' || !data.startsWith('0x') || data.length < 10) {
    throw new Error('LiFi swap calldata is missing 4-byte selector');
  }
  const selector = data.slice(0, 10).toLowerCase();
  const payload = `0x${data.slice(10)}` as Hex;

  const singleFn = LIFI_SINGLE_SWAP_SELECTORS.get(selector);
  if (singleFn) {
    const [, , , receiver, minAmountOut, swapData] = decodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'string' },
        { type: 'string' },
        { type: 'address' },
        { type: 'uint256' },
        LIFI_SWAP_DATA_TUPLE,
      ],
      payload,
    );
    return {
      fn: singleFn,
      sendingAssetId: swapData.sendingAssetId as Address,
      amount: swapData.fromAmount,
      receiver: receiver as Address,
      receivingAssetId: swapData.receivingAssetId as Address,
      receivingAmount: minAmountOut,
    };
  }

  const multiFn = LIFI_MULTI_SWAP_SELECTORS.get(selector);
  if (multiFn) {
    const [, , , receiver, minAmountOut, swapDataList] = decodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'string' },
        { type: 'string' },
        { type: 'address' },
        { type: 'uint256' },
        LIFI_SWAP_DATA_ARRAY,
      ],
      payload,
    );
    if (swapDataList.length === 0) {
      throw new Error(`LiFi ${multiFn} calldata has empty swapData array`);
    }
    const first = swapDataList[0]!;
    const last = swapDataList[swapDataList.length - 1]!;
    let totalIn = 0n;
    for (const hop of swapDataList) {
      if (hop.sendingAssetId.toLowerCase() === first.sendingAssetId.toLowerCase()) {
        totalIn += hop.fromAmount;
      }
    }
    return {
      fn: multiFn,
      sendingAssetId: first.sendingAssetId as Address,
      amount: totalIn > 0n ? totalIn : first.fromAmount,
      receiver: receiver as Address,
      receivingAssetId: last.receivingAssetId as Address,
      receivingAmount: minAmountOut,
    };
  }

  throw new Error(`Unsupported LiFi GenericSwap selector: ${selector}`);
}

export interface DecodedMockSwapCalldata {
  readonly fn: 'swapETHToERC20' | 'swapERC20ToERC20' | 'swapERC20ToETH';
  readonly sendingAssetId: Address;
  readonly amount: bigint;
  readonly receiver: Address;
  readonly receivingAssetId: Address;
  readonly receivingAmount: bigint;
}

/**
 * Pure local equivalent of `MockRouter.extractGenericSwapParameters(bytes)` (MockRouter.sol:172-189).
 * Matches the on-chain tuple `(sendingAssetId, 0, receiver, receivingAssetId, 0)` byte-for-byte
 * without sending the user's swap calldata to any RPC provider.
 */
export function decodeMockRouterCalldata(data: Hex): DecodedMockSwapCalldata {
  if (typeof data !== 'string' || !data.startsWith('0x') || data.length < 10) {
    throw new Error('MockRouter swap calldata is missing 4-byte selector');
  }
  const selector = data.slice(0, 10).toLowerCase();
  const payload = `0x${data.slice(10)}` as Hex;

  if (selector === SEL_SWAP_ERC20_TO_ERC20) {
    const [erc20Input, erc20Output, , erc20Recipient] = decodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'address' }],
      payload,
    );
    return {
      fn: 'swapERC20ToERC20',
      sendingAssetId: erc20Input as Address,
      amount: 0n,
      receiver: erc20Recipient as Address,
      receivingAssetId: erc20Output as Address,
      receivingAmount: 0n,
    };
  }

  if (selector === SEL_SWAP_ERC20_TO_ETH) {
    const [erc20Input, , ethRecipient] = decodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'address' }],
      payload,
    );
    return {
      fn: 'swapERC20ToETH',
      sendingAssetId: erc20Input as Address,
      amount: 0n,
      receiver: ethRecipient as Address,
      receivingAssetId: NATIVE_ASSET_ADDRESS as Address,
      receivingAmount: 0n,
    };
  }

  if (selector === SEL_SWAP_ETH_TO_ERC20) {
    const [outputToken, recipient] = decodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }],
      payload,
    );
    return {
      fn: 'swapETHToERC20',
      sendingAssetId: NATIVE_ASSET_ADDRESS as Address,
      amount: 0n,
      receiver: recipient as Address,
      receivingAssetId: outputToken as Address,
      receivingAmount: 0n,
    };
  }

  throw new Error(`Unsupported MockRouter swap selector: ${selector}`);
}

export const EXTRACT_GENERIC_SWAP_PARAMS_ABI = [
  {
    name: 'extractGenericSwapParameters',
    type: 'function',
    stateMutability: 'pure',
    inputs: [{ name: 'data', type: 'bytes' }],
    outputs: [
      { name: 'sendingAssetId', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'receiver', type: 'address' },
      { name: 'receivingAssetId', type: 'address' },
      { name: 'receivingAmount', type: 'uint256' },
    ],
  },
] as const;

function findAbiFunction(params: ReadContractParams): AbiFunction | undefined {
  if (!Array.isArray(params.abi)) return undefined;
  const abi = params.abi as unknown as Abi;
  const candidates = abi.filter((e): e is AbiFunction => e.type === 'function' && e.name === params.functionName);
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) return undefined;
  return getAbiItem({
    abi,
    name: params.functionName,
    args: (params.args ?? []) as unknown[],
  } as never) as AbiFunction | undefined;
}

/**
 * IRPCInteractor decorator that intercepts `extractGenericSwapParameters(bytes)` ONLY for
 * registered local `MockRouter` or `LiFi Diamond` contracts and answers completely locally
 * (0 upstream RPC reads). Unregistered targets fall through to `inner`, where
 * `MirrorRPCInteractor` refuses them fail-closed.
 */
export class SwapLocalRpcInteractor implements IRPCInteractor {
  private readonly routers: Set<string>;
  private readonly lifiRouters: Set<string>;
  private localDecodedCount = 0;

  constructor(
    private readonly inner: IRPCInteractor,
    mockRouters: readonly Address[] = [],
    lifiRouters: readonly Address[] = [],
  ) {
    this.routers = new Set(mockRouters.map((a) => a.toLowerCase()));
    this.lifiRouters = new Set(lifiRouters.map((a) => a.toLowerCase()));
  }

  registerMockRouter(router: Address): void {
    this.routers.add(router.toLowerCase());
  }

  registerLiFiRouter(router: Address): void {
    this.lifiRouters.add(router.toLowerCase());
  }

  get decodedCount(): number {
    return this.localDecodedCount;
  }

  async readContract(params: ReadContractParams): Promise<unknown> {
    const fn = findAbiFunction(params);
    if (!fn) return this.inner.readContract(params);
    const selector = toFunctionSelector(fn).toLowerCase();
    const target = params.address.toLowerCase();
    if (selector === SELECTOR_EXTRACT_GENERIC_SWAP_PARAMS && this.routers.has(target)) {
      const rawData = (params.args?.[0] ?? '') as Hex;
      const decoded = decodeMockRouterCalldata(rawData);
      this.localDecodedCount += 1;
      return [
        decoded.sendingAssetId,
        decoded.amount,
        decoded.receiver,
        decoded.receivingAssetId,
        decoded.receivingAmount,
      ] as const;
    }
    if (selector === SELECTOR_EXTRACT_GENERIC_SWAP_PARAMS && this.lifiRouters.has(target)) {
      const rawData = (params.args?.[0] ?? '') as Hex;
      const decoded = decodeLiFiGenericSwapCalldata(rawData);
      this.localDecodedCount += 1;
      return [
        decoded.sendingAssetId,
        decoded.amount,
        decoded.receiver,
        decoded.receivingAssetId,
        decoded.receivingAmount,
      ] as const;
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

function isNativeToken(token: Address): boolean {
  return token.toLowerCase() === NATIVE_ASSET_ADDRESS.toLowerCase();
}

export interface Chain97MockSwapProviderConfig {
  readonly mockRouterAddress: Address;
}

/**
 * Simulated 1:1 BSC Testnet (chain 97) swap quote provider targeting Twofold's deployed
 * `MockRouter` (mint-on-output for `swapETHToERC20` / `swapERC20ToERC20`). Explicitly
 * labeled simulated testnet liquidity — real mainnet deployments use LiFiSwapQuoteProvider.
 */
export function createChain97MockSwapQuoteProvider(cfg: Chain97MockSwapProviderConfig): ISwapQuoteProvider {
  return {
    async getSwapQuote(params: SwapQuoteRequest<Address>): Promise<SwapQuoteResult<Address>> {
      const recipient = params.toAddress ?? params.fromAddress;
      if (params.fromChainId !== params.toChainId) {
        throw new Error(`Chain-97 MockRouter supports same-chain swaps only (${params.fromChainId} -> ${params.toChainId})`);
      }

      const transactionData = isNativeToken(params.fromToken)
        ? encodeFunctionData({
            abi: MOCK_ROUTER_ABI,
            functionName: 'swapETHToERC20',
            args: [params.toToken, recipient],
          })
        : isNativeToken(params.toToken)
          ? encodeFunctionData({
              abi: MOCK_ROUTER_ABI,
              functionName: 'swapERC20ToETH',
              args: [params.fromToken, BigInt(params.amount), recipient],
            })
          : encodeFunctionData({
              abi: MOCK_ROUTER_ABI,
              functionName: 'swapERC20ToERC20',
              args: [params.fromToken, params.toToken, BigInt(params.amount), recipient],
            });

      return {
        fromAmount: params.amount,
        toAmount: params.amount,
        toAmountMin: params.amount,
        approvalAddress: cfg.mockRouterAddress,
        transactionData,
        transactionTo: cfg.mockRouterAddress,
        estimatedDuration: 1,
        fromTokenAddress: params.fromToken,
        toTokenAddress: params.toToken,
        fromChainId: params.fromChainId,
        toChainId: params.toChainId,
      };
    },

    async getSwapStatus(_params: SwapStatusRequest): Promise<SwapStatusResult> {
      return { status: 'DONE' };
    },
  };
}
