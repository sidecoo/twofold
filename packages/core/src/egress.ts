import {
  DENIED_SELECTORS,
  createEgressPolicy,
  type ContextRole,
  type EgressPolicy,
  type EgressPolicyOptions,
  type RouteLogEntry,
} from '../../nym-transport/src/index.browser.ts';
import type { ChainProfile } from './profiles.ts';
import { LOCAL_YIELD_SELECTORS } from './yield-math.ts';

function hostOf(url: string): string {
  return new URL(url).hostname;
}

/**
 * Complete set of targeted shielded-pool / keystore / amount-bearing yield RPC selectors
 * that must never leave the device in strict wallet mode.
 */
export const TARGETED_POOL_SELECTORS: ReadonlySet<string> = new Set<string>([
  ...DENIED_SELECTORS,
  ...LOCAL_YIELD_SELECTORS,
  '0xdd62ed3e', // ERC-20 allowance(owner, spender)
  '0x70a08231', // ERC-20 balanceOf(owner) when called through a shielded pool context
]);

/**
 * Computes the true count of targeted shielded-pool RPC or ASP `/labels/:id/status` leaks
 * observed in a `RouteLogEntry[]` list (never a hard-coded zero).
 */
export function countTargetedPoolReads(entries: readonly RouteLogEntry[]): number {
  let leaks = 0;
  for (const e of entries) {
    if (/\/labels\/[^/]+\/status(?:\/|$)/i.test(e.pathClass)) {
      leaks += 1;
      continue;
    }
    if (e.kind === 'rpc') {
      const sel = e.rpcSelector?.toLowerCase();
      if (sel && TARGETED_POOL_SELECTORS.has(sel)) {
        leaks += 1;
        continue;
      }
      if (e.rpcMethod === 'eth_getBalance' && e.ctx === 'spend') {
        leaks += 1;
        continue;
      }
    }
  }
  return leaks;
}

/**
 * Builds the strict wallet EgressPolicy for a given `ChainProfile` and `ContextRole`.
 * Automatically allow-lists the profile's RPC, ASP and relayer hosts and enforces
 * `profile.epochBlocks` alignment on every `eth_getLogs`.
 */
export function createProfileEgressPolicy(
  profile: ChainProfile,
  role: ContextRole,
  extra: Pick<EgressPolicyOptions, 'extraHosts' | 'denyHosts' | 'onRefusal'> = {},
): EgressPolicy {
  const baseHosts = new Set<string>([
    hostOf(profile.rpcUrl),
    hostOf(profile.aspUrl),
    ...(profile.fallbackRpcUrls ?? []).map(hostOf),
  ]);
  const relayerHosts = [
    hostOf(profile.relayerUrl),
    ...(profile.fallbackRelayerUrls ?? []).map(hostOf),
  ];

  // Deposit contexts must never contact the relayer (SPEC G3 / RT-07).
  const hosts = new Set<string>([...baseHosts, ...(extra.extraHosts ?? [])]);
  const denyHosts = new Set<string>(extra.denyHosts ?? []);
  if (role === 'deposit') {
    for (const rh of relayerHosts) {
      if (!baseHosts.has(rh)) {
        hosts.delete(rh);
        denyHosts.add(rh);
      }
    }
  } else {
    for (const rh of relayerHosts) hosts.add(rh);
  }

  return createEgressPolicy({
    mode: 'strict',
    role,
    epochBlocks: profile.epochBlocks,
    extraHosts: [...hosts],
    denyHosts: denyHosts.size > 0 ? [...denyHosts] : undefined,
    onRefusal: extra.onRefusal,
  });
}
