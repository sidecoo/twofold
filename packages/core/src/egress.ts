import {
  createEgressPolicy,
  type ContextRole,
  type EgressPolicy,
  type EgressPolicyOptions,
} from '../../nym-transport/src/index.browser.ts';
import type { ChainProfile } from './profiles.ts';

function hostOf(url: string): string {
  return new URL(url).hostname;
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
