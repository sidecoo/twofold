// ON-DEMAND LIVE TEST through the real Nym mixnet (not run in default `npm test`).
// Exercises:
//   1. Mainnet read-only view against 0xbow's live BNB Chain mainnet ASP, relayer & RPC through Nym;
//   2. EIP-1193 Nym provider against BSC testnet (chain 97) through Nym.
// Strictly read-only: no keys, no funds.
import { describe, expect, it } from 'vitest';
import {
  CHAIN_BSC_TESTNET,
  MemoryRouteLog,
  createEgressPolicy,
  createNymProvider,
  createTunnelContext,
} from '../../nym-transport/src/index.ts';
import {
  BSC_MAINNET_READONLY_PROFILE,
  createProfileEgressPolicy,
  createTwofoldWallet,
} from '../src/index.ts';

describe('live through Nym (on-demand)', () => {
  it('reads 0xbow BNB mainnet ASP, relayer details/quote, and pool stats through Nym (zero funds)', async () => {
    const routeLog = new MemoryRouteLog();
    const ctx = createTunnelContext({
      role: 'readonly',
      routeLog,
      egress: createProfileEgressPolicy(BSC_MAINNET_READONLY_PROFILE, 'readonly'),
    });
    try {
      const wallet = await createTwofoldWallet({
        profile: BSC_MAINNET_READONLY_PROFILE,
        role: 'readonly',
        context: ctx,
      });
      const overview = await wallet.inspectMainnet();
      expect(overview.chainId).toBe(56);
      expect(overview.readOnly).toBe(true);
      expect(overview.blockNumber).toBeGreaterThan(140_000_000n);
      expect(overview.asp.approvedSetSize).toBeGreaterThan(0);
      expect(overview.asp.rootsMatch).toBe(true);
      expect(overview.pool.nativeAsset.enabled).toBe(true);
      expect(overview.relayer.relayContract.toLowerCase()).toBe(
        BSC_MAINNET_READONLY_PROFILE.deployment.privacyPoolRelay.toLowerCase(),
      );
      expect(routeLog.entries.length).toBeGreaterThan(0);
    } finally {
      await ctx.close(true);
    }
  });

  it('answers eth_chainId and eth_blockNumber on BSC testnet via createNymProvider', async () => {
    const routeLog = new MemoryRouteLog();
    const ctx = createTunnelContext({
      role: 'readonly',
      routeLog,
      egress: createEgressPolicy({ mode: 'dapp', role: 'readonly', epochBlocks: 10_000n }),
    });
    try {
      await ctx.ready();
      const provider = createNymProvider({ chainId: CHAIN_BSC_TESTNET, context: ctx });
      const chainId = await provider.request({ method: 'eth_chainId' });
      const block = await provider.request({ method: 'eth_blockNumber' });
      expect(chainId).toBe('0x61');
      expect(BigInt(String(block))).toBeGreaterThan(0n);
    } finally {
      await ctx.close(true);
    }
  });
});
