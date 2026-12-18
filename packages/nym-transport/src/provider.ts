import type { EIP1193Provider } from 'viem';
import type { TunnelContext } from './types.ts';

export const CHAIN_BSC = 56;
export const CHAIN_BSC_TESTNET = 97;
export const CHAIN_OPBNB_TESTNET = 5611;

/** Public endpoints that accepted Nym exits (day 1, 2026-12-18; opBNB: see docs/verify/L1-TRANSPORT.md). */
export const DEFAULT_RPC_URLS: Record<number, string[]> = {
  [CHAIN_BSC_TESTNET]: ['https://bsc-testnet-rpc.publicnode.com', 'https://97.rpc.thirdweb.com'],
  [CHAIN_OPBNB_TESTNET]: ['https://opbnb-testnet-rpc.bnbchain.org'],
  [CHAIN_BSC]: ['https://bsc-rpc.publicnode.com'],
};

export interface NymProviderOptions {
  chainId: number;
  /** One URL or an ordered list (failover on transport errors only). Default: DEFAULT_RPC_URLS[chainId]. */
  rpcUrl?: string | string[];
  /** Use a context whose egress policy is `createEgressPolicy({ mode: 'dapp' })`. */
  context: TunnelContext;
}

class ProviderRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'ProviderRpcError';
    this.code = code;
    this.data = data;
  }
}

const READ_ONLY_CHAINS = new Set([CHAIN_BSC]);
const NO_KEYS = /^(personal_|eth_sign|eth_sendTransaction$|wallet_|eth_signTypedData)/;

/**
 * An EIP-1193 provider for BSC testnet (97), opBNB testnet (5611) and BSC mainnet (56, read-only)
 * whose every request goes through a Nym tunnel context. It holds no keys: `eth_sendRawTransaction`
 * relays a transaction the dApp signed, `eth_accounts` is empty, signing methods answer 4200.
 */
export function createNymProvider(opts: NymProviderOptions): EIP1193Provider {
  const urls = ([] as string[]).concat(opts.rpcUrl ?? DEFAULT_RPC_URLS[opts.chainId] ?? []);
  if (urls.length === 0) throw new Error(`no RPC URL for chain ${opts.chainId}`);
  const expectedHex = '0x' + opts.chainId.toString(16);
  const transports = urls.map((u) => opts.context.viemTransport(u)({ retryCount: 0 } as never) as { request: (a: { method: string; params?: unknown }) => Promise<unknown> });
  // Track eth_chainId verification independently per transport so a failover RPC cannot serve the wrong chain.
  const checked = urls.map(() => false);

  const classifyError = (e: unknown): ProviderRpcError | null => {
    const err = e as { name?: string; code?: number; message?: string; data?: unknown; details?: string; cause?: unknown };
    for (let c: unknown = err, i = 0; c && i < 5; c = (c as { cause?: unknown }).cause, i++) {
      const n = (c as { name?: string }).name;
      if (n === 'EgressRefused' || n === 'TunnelNotReady') return new ProviderRpcError(4200, String((c as Error).message));
    }
    if (typeof err.code === 'number' && /RpcRequestError$|RpcError$|Error$/.test(err.name ?? '') && !/^(HttpRequestError|TimeoutError|WebSocketRequestError)$/.test(err.name ?? '')) {
      return new ProviderRpcError(err.code ?? -32603, err.details ?? err.message ?? 'rpc error', err.data);
    }
    return null;
  };

  const call = async (method: string, params: unknown): Promise<unknown> => {
    let last: unknown;
    for (let i = 0; i < transports.length; i++) {
      const t = transports[i]!;
      try {
        if (!checked[i]) {
          const id = (await t.request({ method: 'eth_chainId', params: [] })) as string;
          if (BigInt(id) !== BigInt(expectedHex)) {
            throw new ProviderRpcError(-32603, `endpoint is chain ${BigInt(id)}, expected ${opts.chainId}`);
          }
          checked[i] = true;
          if (method === 'eth_chainId') return id;
        }
        return await t.request({ method, params });
      } catch (e) {
        if (e instanceof ProviderRpcError) {
          // Wrong chain on primary should not silently succeed on a broken endpoint unless another valid endpoint exists;
          // if only one endpoint is configured, surface the exact mismatch error.
          if (transports.length === 1 || !/endpoint is chain /.test(e.message)) throw e;
          last = e;
          continue;
        }
        const terminal = classifyError(e);
        if (terminal) throw terminal;
        last = e;
      }
    }
    throw new ProviderRpcError(-32603, `all RPC endpoints failed: ${String((last as Error)?.message ?? last).slice(0, 200)}`);
  };

  const provider = {
    async request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
      if (method === 'eth_accounts') return [];
      if (method === 'eth_requestAccounts') throw new ProviderRpcError(4100, 'this provider holds no accounts');
      if (method === 'wallet_switchEthereumChain') throw new ProviderRpcError(4902, 'chain is fixed for this provider');
      if (NO_KEYS.test(method)) throw new ProviderRpcError(4200, `${method} needs a key; sign elsewhere and send the raw transaction`);
      if (READ_ONLY_CHAINS.has(opts.chainId) && method === 'eth_sendRawTransaction') throw new ProviderRpcError(4200, 'read-only: no transactions on this chain');
      return call(method, params ?? []);
    },
    on() { return provider; },
    removeListener() { return provider; },
  };
  return provider as unknown as EIP1193Provider;
}
